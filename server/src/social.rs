//! Friends, blocked accounts, searching for people, invitations and notifications.

use std::time::Duration;

use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::auth::{AuthError, AuthUser};
use crate::rooms::access;
use crate::state::{RoomId, Shared};

type Done = Result<StatusCode, AuthError>;
type Answer = Result<Json<Value>, AuthError>;

const HOUR: Duration = Duration::from_secs(3600);
const MAX_FRIENDS: i64 = 500;

pub fn pair(a: u64, b: u64) -> (u64, u64) {
    (a.min(b), a.max(b))
}

pub async fn friend_ids(state: &Shared, user: u64) -> Result<Vec<u64>, sqlx::Error> {
    let rows: Vec<(u64,)> = sqlx::query_as(
        "SELECT user_hi FROM friendships WHERE user_lo = ? AND accepted_at IS NOT NULL
         UNION ALL
         SELECT user_lo FROM friendships WHERE user_hi = ? AND accepted_at IS NOT NULL",
    )
    .bind(user)
    .bind(user)
    .fetch_all(&state.auth.db)
    .await?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}

pub async fn are_friends(state: &Shared, a: u64, b: u64) -> Result<bool, sqlx::Error> {
    let (lo, hi) = pair(a, b);
    let row: Option<(u64,)> = sqlx::query_as(
        "SELECT user_lo FROM friendships WHERE user_lo = ? AND user_hi = ? AND accepted_at IS NOT NULL",
    )
    .bind(lo)
    .bind(hi)
    .fetch_optional(&state.auth.db)
    .await?;
    Ok(row.is_some())
}

/// Whether either of the two blocked the other.
async fn blocked_between(state: &Shared, a: u64, b: u64) -> Result<bool, sqlx::Error> {
    let row: Option<(u64,)> = sqlx::query_as(
        "SELECT blocker_id FROM blocks
         WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?) LIMIT 1",
    )
    .bind(a)
    .bind(b)
    .bind(b)
    .bind(a)
    .fetch_optional(&state.auth.db)
    .await?;
    Ok(row.is_some())
}

/// Their lists are out of date: the pages load them again.
fn lists_changed(state: &Shared, users: &[u64]) {
    state
        .hub
        .send_all(users, &json!({ "type": "friends-changed" }));
}

/// Someone entered or left a call, which their friends can see.
pub async fn room_changed(state: &Shared, user: u64) {
    if let Ok(friends) = friend_ids(state, user).await {
        lists_changed(state, &friends);
    }
}

// ---------------------------------------------------------------- the friends list

/// GET /api/friends - friends, requests both ways and blocked accounts.
pub async fn list(user: AuthUser, State(state): State<Shared>) -> Answer {
    let db = &state.auth.db;
    type Row = (u64, String, Option<String>, String, bool, bool, u64);
    let rows: Vec<Row> = sqlx::query_as(
        "SELECT u.id, u.display_name, u.avatar_version, u.bio,
                IF(f.user_lo = ?, f.pinned_by_lo, f.pinned_by_hi) = 1,
                f.accepted_at IS NOT NULL, f.requested_by
         FROM friendships f JOIN users u ON u.id = IF(f.user_lo = ?, f.user_hi, f.user_lo)
         WHERE (f.user_lo = ? OR f.user_hi = ?) AND u.is_disabled = 0
         ORDER BY u.display_name, u.id",
    )
    .bind(user.id)
    .bind(user.id)
    .bind(user.id)
    .bind(user.id)
    .fetch_all(db)
    .await?;
    let blocked: Vec<(u64, String, Option<String>)> = sqlx::query_as(
        "SELECT u.id, u.display_name, u.avatar_version FROM blocks b
         JOIN users u ON u.id = b.blocked_id WHERE b.blocker_id = ? ORDER BY u.display_name",
    )
    .bind(user.id)
    .fetch_all(db)
    .await?;
    let rooms = crate::rooms::visible(&state, &user).await?;

    let (mut friends, mut incoming, mut outgoing) = (vec![], vec![], vec![]);
    for (id, name, avatar, bio, pinned, accepted, requested_by) in rows {
        let mut person = json!({ "userId": id, "name": name, "avatar": avatar });
        if !accepted {
            if requested_by == user.id {
                outgoing.push(person)
            } else {
                incoming.push(person)
            }
            continue;
        }
        let status = state.hub.presence(id);
        // Only a room you could join yourself, and nothing about someone who is invisible.
        let room = (status != "offline")
            .then(|| state.rooms_with(id))
            .and_then(|in_rooms| rooms.iter().find(|(r, _)| in_rooms.contains(r)));
        person["bio"] = json!(bio);
        person["pinned"] = json!(pinned);
        person["status"] = json!(status);
        person["room"] = room.map_or(Value::Null, |(id, name)| json!({ "id": id, "name": name }));
        friends.push(person);
    }
    let blocked: Vec<Value> = blocked
        .into_iter()
        .map(|(id, name, avatar)| json!({ "userId": id, "name": name, "avatar": avatar }))
        .collect();
    Ok(Json(
        json!({ "friends": friends, "incoming": incoming, "outgoing": outgoing, "blocked": blocked }),
    ))
}

/// PUT /api/friends/{id} - send a request, or accept the one they sent.
pub async fn add(user: AuthUser, State(state): State<Shared>, Path(id): Path<u64>) -> Answer {
    if id == user.id {
        return Err(AuthError::BadInput("That is your own account"));
    }
    let db = &state.auth.db;
    let (lo, hi) = pair(user.id, id);
    let existing: Option<(u64, bool)> = sqlx::query_as(
        "SELECT requested_by, accepted_at IS NOT NULL FROM friendships WHERE user_lo = ? AND user_hi = ?",
    )
    .bind(lo)
    .bind(hi)
    .fetch_optional(db)
    .await?;
    match existing {
        Some((_, true)) => return Ok(Json(json!({ "state": "friends" }))),
        Some((by, false)) if by == user.id => return Ok(Json(json!({ "state": "requested" }))),
        Some(_) => {
            sqlx::query("UPDATE friendships SET accepted_at = NOW(3) WHERE user_lo = ? AND user_hi = ? AND requested_by = ?")
                .bind(lo)
                .bind(hi)
                .bind(id)
                .execute(db)
                .await?;
            notify(&state, id, "friend-accepted", &user, None).await?;
            lists_changed(&state, &[user.id, id]);
            return Ok(Json(json!({ "state": "friends" })));
        }
        None => {}
    }

    if !state.limits.allow("friend-request", user.id, 30, HOUR) {
        return Err(AuthError::Slow(
            "You sent many friend requests. Try again in an hour",
        ));
    }
    let usable: Option<(u64,)> = sqlx::query_as(
        "SELECT id FROM users WHERE id = ? AND is_disabled = 0 AND approved_at IS NOT NULL",
    )
    .bind(id)
    .fetch_optional(db)
    .await?;
    if usable.is_none() {
        return Err(AuthError::NotFound);
    }
    if blocked_between(&state, user.id, id).await? {
        // The same whoever blocked whom, so nobody learns that they were blocked.
        return Err(AuthError::Forbidden("You can't send this person a request"));
    }
    let (count,): (i64,) =
        sqlx::query_as("SELECT COUNT(*) FROM friendships WHERE user_lo = ? OR user_hi = ?")
            .bind(user.id)
            .bind(user.id)
            .fetch_one(db)
            .await?;
    if count >= MAX_FRIENDS {
        return Err(AuthError::BadInput("Your friends list is full"));
    }
    sqlx::query("INSERT IGNORE INTO friendships (user_lo, user_hi, requested_by) VALUES (?, ?, ?)")
        .bind(lo)
        .bind(hi)
        .bind(user.id)
        .execute(db)
        .await?;
    notify(&state, id, "friend-request", &user, None).await?;
    lists_changed(&state, &[user.id, id]);
    Ok(Json(json!({ "state": "requested" })))
}

#[derive(Deserialize)]
pub struct Pin {
    pinned: bool,
}

/// PATCH /api/friends/{id} - keep a friend at the top of the list.
pub async fn pin(
    user: AuthUser,
    State(state): State<Shared>,
    Path(id): Path<u64>,
    Json(body): Json<Pin>,
) -> Done {
    let (lo, hi) = pair(user.id, id);
    let sql = if lo == user.id {
        "UPDATE friendships SET pinned_by_lo = ? WHERE user_lo = ? AND user_hi = ?"
    } else {
        "UPDATE friendships SET pinned_by_hi = ? WHERE user_lo = ? AND user_hi = ?"
    };
    sqlx::query(sql)
        .bind(body.pinned)
        .bind(lo)
        .bind(hi)
        .execute(&state.auth.db)
        .await?;
    lists_changed(&state, &[user.id]);
    Ok(StatusCode::NO_CONTENT)
}

/// DELETE /api/friends/{id} - end a friendship, or decline or cancel a request.
pub async fn remove(user: AuthUser, State(state): State<Shared>, Path(id): Path<u64>) -> Done {
    end_friendship(&state, user.id, id).await?;
    lists_changed(&state, &[user.id, id]);
    Ok(StatusCode::NO_CONTENT)
}

async fn end_friendship(state: &Shared, a: u64, b: u64) -> Result<(), sqlx::Error> {
    let (lo, hi) = pair(a, b);
    sqlx::query("DELETE FROM friendships WHERE user_lo = ? AND user_hi = ?")
        .bind(lo)
        .bind(hi)
        .execute(&state.auth.db)
        .await?;
    Ok(())
}

/// PUT /api/blocks/{id} - also ends the friendship. The other person is not told.
pub async fn block(user: AuthUser, State(state): State<Shared>, Path(id): Path<u64>) -> Done {
    if id == user.id {
        return Err(AuthError::BadInput("That is your own account"));
    }
    sqlx::query(
        "INSERT INTO blocks (blocker_id, blocked_id) SELECT ?, id FROM users WHERE id = ?
         ON DUPLICATE KEY UPDATE blocked_id = VALUES(blocked_id)",
    )
    .bind(user.id)
    .bind(id)
    .execute(&state.auth.db)
    .await?;
    end_friendship(&state, user.id, id).await?;
    sqlx::query("DELETE FROM notifications WHERE user_id = ? AND actor_id = ?")
        .bind(user.id)
        .bind(id)
        .execute(&state.auth.db)
        .await?;
    lists_changed(&state, &[user.id, id]);
    Ok(StatusCode::NO_CONTENT)
}

/// DELETE /api/blocks/{id}
pub async fn unblock(user: AuthUser, State(state): State<Shared>, Path(id): Path<u64>) -> Done {
    sqlx::query("DELETE FROM blocks WHERE blocker_id = ? AND blocked_id = ?")
        .bind(user.id)
        .bind(id)
        .execute(&state.auth.db)
        .await?;
    lists_changed(&state, &[user.id]);
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------- finding people

#[derive(Deserialize)]
pub struct Search {
    q: String,
}

/// GET /api/users?q= - by friend code, or by the start of a word in the display name.
pub async fn search(
    user: AuthUser,
    State(state): State<Shared>,
    Query(s): Query<Search>,
) -> Answer {
    if !state
        .limits
        .allow("search", user.id, 60, Duration::from_secs(60))
    {
        return Err(AuthError::Slow("Too many searches. Try again in a minute"));
    }
    let q: String = s.q.trim().chars().take(32).collect();
    if q.chars().count() < 2 {
        return Ok(Json(json!({ "users": [] })));
    }
    // Typed characters that mean something in LIKE are searched for as they are.
    let like = q.replace('!', "!!").replace('%', "!%").replace('_', "!_");
    let code: String = q.chars().filter(char::is_ascii_alphanumeric).collect();
    let rows: Vec<(u64, String, Option<String>)> = sqlx::query_as(
        "SELECT u.id, u.display_name, u.avatar_version FROM users u
         WHERE u.id <> ? AND u.is_disabled = 0 AND u.approved_at IS NOT NULL
           AND (u.friend_code = ? OR u.display_name LIKE CONCAT(?, '%') ESCAPE '!'
                OR u.display_name LIKE CONCAT('% ', ?, '%') ESCAPE '!')
           AND NOT EXISTS (SELECT 1 FROM blocks b WHERE (b.blocker_id = u.id AND b.blocked_id = ?)
                                                      OR (b.blocker_id = ? AND b.blocked_id = u.id))
         ORDER BY u.display_name, u.id LIMIT 12",
    )
    .bind(user.id)
    .bind(code)
    .bind(&like)
    .bind(&like)
    .bind(user.id)
    .bind(user.id)
    .fetch_all(&state.auth.db)
    .await?;
    let users: Vec<Value> = rows
        .into_iter()
        .map(|(id, name, avatar)| json!({ "userId": id, "name": name, "avatar": avatar }))
        .collect();
    Ok(Json(json!({ "users": users })))
}

/// GET /api/users/{id} - a profile card, with the rooms you both have access to.
pub async fn profile(user: AuthUser, State(state): State<Shared>, Path(id): Path<u64>) -> Answer {
    type Row = (String, Option<String>, String, String);
    let row: Option<Row> = sqlx::query_as(
        "SELECT display_name, avatar_version, bio, accent FROM users
         WHERE id = ? AND is_disabled = 0 AND approved_at IS NOT NULL",
    )
    .bind(id)
    .fetch_optional(&state.auth.db)
    .await?;
    let (name, avatar, bio, accent) = row.ok_or(AuthError::NotFound)?;
    let mut mutual = vec![];
    for (room, room_name) in crate::rooms::visible(&state, &user).await? {
        if id != user.id && access(&state, id, room).await?.is_some() {
            mutual.push(json!({ "id": room, "name": room_name }));
        }
    }
    let friends = are_friends(&state, user.id, id).await?;
    // Presence is for friends only.
    let status = if friends || id == user.id {
        state.hub.presence(id)
    } else {
        ""
    };
    Ok(Json(json!({
        "userId": id, "name": name, "avatar": avatar, "bio": bio, "accent": accent,
        "status": status, "friends": friends, "mutualRooms": mutual,
    })))
}

// ---------------------------------------------------------------- invitations and notifications

/// POST /api/rooms/{id}/invites/{user} - ask a friend to come to a room they can already join.
pub async fn invite(
    user: AuthUser,
    State(state): State<Shared>,
    Path((room, id)): Path<(RoomId, u64)>,
) -> Done {
    if access(&state, user.id, room).await?.is_none() {
        return Err(AuthError::NotFound);
    }
    if !are_friends(&state, user.id, id).await? {
        return Err(AuthError::Forbidden("You can only invite friends"));
    }
    if access(&state, id, room).await?.is_none() {
        return Err(AuthError::Forbidden(
            "They haven't been added to this room. Ask an admin",
        ));
    }
    if !state
        .limits
        .allow("invite", user.id, 20, Duration::from_secs(600))
        || !state.limits.allow(
            "invite-pair",
            user.id.wrapping_mul(1 << 32) ^ id,
            2,
            Duration::from_secs(60),
        )
    {
        return Err(AuthError::Slow("You just invited them. Give them a moment"));
    }
    notify(&state, id, "invite", &user, Some(room)).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Save a notification and show it at once if they are here. Nothing happens if they blocked the sender.
pub async fn notify(
    state: &Shared,
    to: u64,
    kind: &'static str,
    from: &AuthUser,
    room: Option<RoomId>,
) -> Result<(), sqlx::Error> {
    let id = sqlx::query(
        "INSERT INTO notifications (user_id, kind, actor_id, room_id)
         SELECT ?, ?, ?, ? FROM DUAL WHERE NOT EXISTS
           (SELECT 1 FROM blocks WHERE blocker_id = ? AND blocked_id = ?)",
    )
    .bind(to)
    .bind(kind)
    .bind(from.id)
    .bind(room)
    .bind(to)
    .bind(from.id)
    .execute(&state.auth.db)
    .await?
    .last_insert_id();
    if id != 0 {
        let items = load(state, to, Some(id)).await?;
        if let Some(item) = items.into_iter().next() {
            state
                .hub
                .send(to, &json!({ "type": "notification", "item": item }));
        }
    }
    Ok(())
}

async fn load(state: &Shared, user: u64, only: Option<u64>) -> Result<Vec<Value>, sqlx::Error> {
    type Row = (
        u64,
        String,
        u64,
        String,
        Option<String>,
        Option<u64>,
        Option<String>,
        i64,
        bool,
    );
    let rows: Vec<Row> = sqlx::query_as(
        "SELECT n.id, n.kind, u.id, u.display_name, u.avatar_version, r.id, r.name,
                CAST(UNIX_TIMESTAMP(n.created_at) * 1000 AS SIGNED), n.read_at IS NOT NULL
         FROM notifications n JOIN users u ON u.id = n.actor_id LEFT JOIN rooms r ON r.id = n.room_id
         WHERE n.user_id = ? AND (? IS NULL OR n.id = ?) ORDER BY n.id DESC LIMIT 50",
    )
    .bind(user)
    .bind(only)
    .bind(only)
    .fetch_all(&state.auth.db)
    .await?;
    Ok(rows
        .into_iter()
        .map(
            |(id, kind, actor, name, avatar, room, room_name, at, read)| {
                json!({
                    "id": id, "kind": kind, "ts": at, "read": read,
                    "from": { "userId": actor, "name": name, "avatar": avatar },
                    "room": room.map(|id| json!({ "id": id, "name": room_name })),
                })
            },
        )
        .collect())
}

/// GET /api/notifications - the newest 50.
pub async fn notifications(user: AuthUser, State(state): State<Shared>) -> Answer {
    Ok(Json(json!({ "items": load(&state, user.id, None).await? })))
}

/// PUT /api/notifications/read
pub async fn notifications_read(user: AuthUser, State(state): State<Shared>) -> Done {
    sqlx::query("UPDATE notifications SET read_at = NOW(3) WHERE user_id = ? AND read_at IS NULL")
        .bind(user.id)
        .execute(&state.auth.db)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// DELETE /api/notifications
pub async fn notifications_clear(user: AuthUser, State(state): State<Shared>) -> Done {
    sqlx::query("DELETE FROM notifications WHERE user_id = ?")
        .bind(user.id)
        .execute(&state.auth.db)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}
