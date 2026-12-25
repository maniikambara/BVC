//! Saved messages in rooms and between friends, and the files sent with them.
//!
//! A conversation is a room, or a pair of accounts. In addresses it is `room/{room id}` or
//! `dm/{the other account's id}`. Every request checks access again in the database.

use std::time::Duration;

use argon2::password_hash::rand_core::{OsRng, RngCore};
use axum::{
    body::Bytes,
    extract::{Path, Query, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::{mysql::MySqlRow, Row};
use tokio::sync::Semaphore;

use crate::auth::{AuthError, AuthUser};
use crate::files;
use crate::rooms::access;
use crate::social::{are_friends, notify, pair};
use crate::state::Shared;

type Done = Result<StatusCode, AuthError>;
type Answer = Result<Json<Value>, AuthError>;

const PAGE: u32 = 50;
const MAX_TEXT: usize = 4000;
const MAX_MENTIONS: usize = 10;
/// Files one account may keep on the server.
const QUOTA: i64 = 200 * 1024 * 1024;
const TEN_SECONDS: Duration = Duration::from_secs(10);
/// Uploads checked at the same time, over all accounts. Decoding pictures costs CPU and memory.
static CHECKING: Semaphore = Semaphore::const_new(2);

#[derive(Clone, Copy, PartialEq)]
enum Conversation {
    Room(u64),
    Pair(u64, u64),
}

impl Conversation {
    fn columns(self) -> (Option<u64>, Option<u64>, Option<u64>) {
        match self {
            Self::Room(id) => (Some(id), None, None),
            Self::Pair(lo, hi) => (None, Some(lo), Some(hi)),
        }
    }

    fn from_row(row: &MySqlRow) -> Result<Self, sqlx::Error> {
        Ok(match row.try_get::<Option<u64>, _>("room_id")? {
            Some(id) => Self::Room(id),
            None => Self::Pair(row.try_get("user_lo")?, row.try_get("user_hi")?),
        })
    }

    /// How `viewer` addresses it.
    fn address(self, viewer: u64) -> Value {
        match self {
            Self::Room(id) => json!({ "kind": "room", "id": id }),
            Self::Pair(lo, hi) => json!({ "kind": "dm", "id": if lo == viewer { hi } else { lo } }),
        }
    }
}

/// The conversation, if this account may read it.
async fn readable(
    state: &Shared,
    user: &AuthUser,
    kind: &str,
    id: u64,
) -> Result<Conversation, AuthError> {
    match kind {
        "room" if access(state, user.id, id).await?.is_some() => Ok(Conversation::Room(id)),
        // Two people keep what they wrote, also when they are no longer friends.
        "dm" if id != user.id => {
            let (lo, hi) = pair(user.id, id);
            Ok(Conversation::Pair(lo, hi))
        }
        _ => Err(AuthError::NotFound),
    }
}

/// Like [`readable`], for writing: direct messages are only for friends. Blocking ends a friendship.
async fn writable(
    state: &Shared,
    user: &AuthUser,
    kind: &str,
    id: u64,
) -> Result<Conversation, AuthError> {
    let conversation = readable(state, user, kind, id).await?;
    if kind == "dm" && !are_friends(state, user.id, id).await? {
        return Err(AuthError::Forbidden("You can only write to friends"));
    }
    Ok(conversation)
}

/// Everyone who may read the conversation.
async fn audience(state: &Shared, conversation: Conversation) -> Result<Vec<u64>, sqlx::Error> {
    match conversation {
        Conversation::Pair(lo, hi) => Ok(vec![lo, hi]),
        Conversation::Room(id) => {
            let rows: Vec<(u64,)> = sqlx::query_as(
                "SELECT u.id FROM users u WHERE u.is_disabled = 0 AND u.approved_at IS NOT NULL
                   AND (u.is_admin = 1 OR EXISTS (
                     SELECT 1 FROM room_members m WHERE m.room_id = ? AND m.user_id = u.id))",
            )
            .bind(id)
            .fetch_all(&state.auth.db)
            .await?;
            Ok(rows.into_iter().map(|r| r.0).collect())
        }
    }
}

async fn tell(
    state: &Shared,
    conversation: Conversation,
    kind: &str,
    mut what: Value,
) -> Result<(), sqlx::Error> {
    what["type"] = json!(kind);
    for viewer in audience(state, conversation).await? {
        what["conversation"] = conversation.address(viewer);
        state.hub.send(viewer, &what);
    }
    Ok(())
}

// ---------------------------------------------------------------- reading

const SELECT: &str = "SELECT m.id, m.room_id, m.user_lo, m.user_hi, m.sender_id, m.body, m.reply_to,
    CAST(UNIX_TIMESTAMP(m.created_at) * 1000 AS SIGNED) AS at,
    m.edited_at IS NOT NULL AS edited, m.deleted_at IS NOT NULL AS deleted,
    u.display_name, u.avatar_version, LEFT(r.body, 160) AS reply_body, ru.display_name AS reply_name,
    f.id AS file_id, f.name AS file_name, f.kind AS file_kind, f.size AS file_size, f.width, f.height
  FROM messages m JOIN users u ON u.id = m.sender_id
  LEFT JOIN messages r ON r.id = m.reply_to LEFT JOIN users ru ON ru.id = r.sender_id
  LEFT JOIN files f ON f.id = m.file_id";

fn message_json(row: &MySqlRow) -> Result<Value, sqlx::Error> {
    let file: Option<String> = row.try_get("file_id")?;
    let file = match file {
        Some(id) => json!({
            "id": id,
            "name": row.try_get::<String, _>("file_name")?,
            "kind": row.try_get::<String, _>("file_kind")?,
            "size": row.try_get::<u32, _>("file_size")?,
            "width": row.try_get::<u32, _>("width")?,
            "height": row.try_get::<u32, _>("height")?,
        }),
        None => Value::Null,
    };
    let reply = match row.try_get::<Option<u64>, _>("reply_to")? {
        Some(id) => json!({
            "id": id,
            "name": row.try_get::<Option<String>, _>("reply_name")?,
            "text": row.try_get::<Option<String>, _>("reply_body")?,
        }),
        None => Value::Null,
    };
    Ok(json!({
        "id": row.try_get::<u64, _>("id")?,
        "from": {
            "userId": row.try_get::<u64, _>("sender_id")?,
            "name": row.try_get::<String, _>("display_name")?,
            "avatar": row.try_get::<Option<String>, _>("avatar_version")?,
        },
        "text": row.try_get::<String, _>("body")?,
        "ts": row.try_get::<i64, _>("at")?,
        "edited": row.try_get::<bool, _>("edited")?,
        "deleted": row.try_get::<bool, _>("deleted")?,
        "replyTo": reply,
        "file": file,
    }))
}

async fn find(state: &Shared, id: u64) -> Result<(Conversation, Value), AuthError> {
    let row = sqlx::query(&format!("{SELECT} WHERE m.id = ?"))
        .bind(id)
        .fetch_optional(&state.auth.db)
        .await?
        .ok_or(AuthError::NotFound)?;
    Ok((Conversation::from_row(&row)?, message_json(&row)?))
}

#[derive(Deserialize)]
pub struct Before {
    before: Option<u64>,
}

/// GET /api/chat/{kind}/{id}?before= - 50 messages, oldest first.
pub async fn history(
    user: AuthUser,
    State(state): State<Shared>,
    Path((kind, id)): Path<(String, u64)>,
    Query(q): Query<Before>,
) -> Answer {
    let conversation = readable(&state, &user, &kind, id).await?;
    let (room, lo, hi) = conversation.columns();
    let filter = match conversation {
        Conversation::Room(_) => "m.room_id = ?",
        Conversation::Pair(..) => "m.user_lo = ? AND m.user_hi = ?",
    };
    let sql = format!("{SELECT} WHERE {filter} AND m.id < ? ORDER BY m.id DESC LIMIT ?");
    let mut query = sqlx::query(&sql);
    for id in [room, lo, hi].into_iter().flatten() {
        query = query.bind(id);
    }
    let rows = query
        .bind(q.before.unwrap_or(i64::MAX as u64))
        .bind(PAGE)
        .fetch_all(&state.auth.db)
        .await?;
    let messages = rows
        .iter()
        .rev()
        .map(message_json)
        .collect::<Result<Vec<_>, _>>()?;
    let mut answer = json!({ "messages": messages, "more": rows.len() == PAGE as usize });
    if kind == "dm" {
        // How far the other person has read.
        let seen: Option<(u64,)> = sqlx::query_as(
            "SELECT last_read FROM read_marks WHERE user_id = ? AND room_id = 0 AND peer_id = ?",
        )
        .bind(id)
        .bind(user.id)
        .fetch_optional(&state.auth.db)
        .await?;
        answer["seen"] = json!(seen.map_or(0, |s| s.0));
        answer["canWrite"] = json!(are_friends(&state, user.id, id).await?);
    }
    Ok(Json(answer))
}

/// GET /api/chat - unread messages per room, and the direct conversations with the newest first.
pub async fn overview(user: AuthUser, State(state): State<Shared>) -> Answer {
    let db = &state.auth.db;
    let rooms: Vec<(u64, i64)> = sqlx::query_as(
        "SELECT r.id, (SELECT COUNT(*) FROM messages m
            WHERE m.room_id = r.id AND m.sender_id <> ? AND m.deleted_at IS NULL
              AND m.id > COALESCE((SELECT k.last_read FROM read_marks k
                WHERE k.user_id = ? AND k.room_id = r.id AND k.peer_id = 0), 0))
         FROM rooms r
         WHERE ? OR EXISTS (SELECT 1 FROM room_members rm WHERE rm.room_id = r.id AND rm.user_id = ?)",
    )
    .bind(user.id)
    .bind(user.id)
    .bind(user.is_admin)
    .bind(user.id)
    .fetch_all(db)
    .await?;
    type Row = (u64, String, Option<String>, String, bool, bool, i64, i64);
    let direct: Vec<Row> = sqlx::query_as(
        "SELECT u.id, u.display_name, u.avatar_version, LEFT(m.body, 120), m.file_id IS NOT NULL,
                m.sender_id = ?, CAST(UNIX_TIMESTAMP(m.created_at) * 1000 AS SIGNED),
                (SELECT COUNT(*) FROM messages n
                  WHERE n.user_lo = m.user_lo AND n.user_hi = m.user_hi AND n.sender_id <> ?
                    AND n.deleted_at IS NULL
                    AND n.id > COALESCE((SELECT k.last_read FROM read_marks k
                      WHERE k.user_id = ? AND k.room_id = 0 AND k.peer_id = u.id), 0))
         FROM (SELECT MAX(id) AS id FROM messages WHERE user_lo = ? OR user_hi = ?
               GROUP BY user_lo, user_hi ORDER BY 1 DESC LIMIT 50) last
         JOIN messages m ON m.id = last.id
         JOIN users u ON u.id = IF(m.user_lo = ?, m.user_hi, m.user_lo)
         ORDER BY m.id DESC",
    )
    .bind(user.id)
    .bind(user.id)
    .bind(user.id)
    .bind(user.id)
    .bind(user.id)
    .bind(user.id)
    .fetch_all(db)
    .await?;
    let rooms: Vec<Value> = rooms
        .into_iter()
        .map(|(id, unread)| json!({ "id": id, "unread": unread }))
        .collect();
    let direct: Vec<Value> = direct
        .into_iter()
        .map(|(id, name, avatar, text, file, mine, ts, unread)| {
            json!({ "userId": id, "name": name, "avatar": avatar, "text": text, "file": file,
                    "mine": mine, "ts": ts, "unread": unread })
        })
        .collect();
    Ok(Json(json!({ "rooms": rooms, "direct": direct })))
}

#[derive(Deserialize)]
pub struct ReadBody {
    last: u64,
}

/// PUT /api/chat/{kind}/{id}/read - everything up to `last` has been seen.
pub async fn read(
    user: AuthUser,
    State(state): State<Shared>,
    Path((kind, id)): Path<(String, u64)>,
    Json(body): Json<ReadBody>,
) -> Done {
    let conversation = readable(&state, &user, &kind, id).await?;
    let (room, peer) = if kind == "room" { (id, 0) } else { (0, id) };
    // Never past the newest message that exists, or later ones would count as read already.
    sqlx::query(
        "INSERT INTO read_marks (user_id, room_id, peer_id, last_read)
         SELECT ?, ?, ?, LEAST(?, COALESCE(MAX(id), 0)) FROM messages
         ON DUPLICATE KEY UPDATE last_read = GREATEST(last_read, VALUES(last_read))",
    )
    .bind(user.id)
    .bind(room)
    .bind(peer)
    .bind(body.last)
    .execute(&state.auth.db)
    .await?;
    if let Conversation::Pair(..) = conversation {
        let seen = json!({ "type": "seen", "conversation": { "kind": "dm", "id": user.id }, "last": body.last });
        if are_friends(&state, user.id, id).await? {
            state.hub.send(id, &seen);
        }
    }
    state.hub.send(
        user.id,
        &json!({ "type": "read", "conversation": conversation.address(user.id) }),
    );
    Ok(StatusCode::NO_CONTENT)
}

/// Pass on that someone is typing.
pub async fn typing(state: &Shared, user: &AuthUser, kind: &str, id: u64) {
    if !state.limits.allow("typing", user.id, 6, TEN_SECONDS) {
        return;
    }
    let Ok(conversation) = writable(state, user, kind, id).await else {
        return;
    };
    let from = json!({ "from": { "userId": user.id, "name": user.display_name } });
    let _ = tell(state, conversation, "typing", from).await;
}

// ---------------------------------------------------------------- writing

fn clean_text(text: &str) -> Result<String, AuthError> {
    let text = text.trim();
    if text.chars().count() > MAX_TEXT {
        return Err(AuthError::BadInput(
            "A message can have at most 4000 characters",
        ));
    }
    Ok(text.replace('\0', ""))
}

/// Account ids in `<@12>`, each once, and whether `<@everyone>` is there.
fn mentions(text: &str) -> (Vec<u64>, bool) {
    let (mut ids, mut everyone) = (vec![], false);
    for part in text.split("<@").skip(1) {
        let Some((inside, _)) = part.split_once('>') else {
            continue;
        };
        if inside == "everyone" {
            everyone = true;
        } else if let Ok(id) = inside.parse() {
            if !ids.contains(&id) && ids.len() < MAX_MENTIONS {
                ids.push(id);
            }
        }
    }
    (ids, everyone)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewMessage {
    #[serde(default)]
    text: String,
    reply_to: Option<u64>,
    file_id: Option<String>,
}

/// POST /api/chat/{kind}/{id}
pub async fn send(
    user: AuthUser,
    State(state): State<Shared>,
    Path((kind, id)): Path<(String, u64)>,
    Json(body): Json<NewMessage>,
) -> Result<(StatusCode, Json<Value>), AuthError> {
    let conversation = writable(&state, &user, &kind, id).await?;
    let text = clean_text(&body.text)?;
    if text.is_empty() && body.file_id.is_none() {
        return Err(AuthError::BadInput("Write a message first"));
    }
    let (mentioned, everyone) = mentions(&text);
    if everyone && !user.is_admin {
        return Err(AuthError::Forbidden("Only admins can mention everyone"));
    }
    if !state.limits.allow("message", user.id, 10, TEN_SECONDS) {
        return Err(AuthError::Slow(
            "You are sending messages too fast. Wait a few seconds",
        ));
    }
    if everyone
        && !state
            .limits
            .allow("everyone", user.id, 3, Duration::from_secs(600))
    {
        return Err(AuthError::Slow(
            "Everyone was mentioned a moment ago. Try again later",
        ));
    }

    let db = &state.auth.db;
    let (room, lo, hi) = conversation.columns();
    // Replies and files must belong to this same conversation.
    if let Some(reply) = body.reply_to {
        if find(&state, reply).await?.0 != conversation {
            return Err(AuthError::NotFound);
        }
    }
    if let Some(file) = &body.file_id {
        let row = sqlx::query(
            "SELECT room_id, user_lo, user_hi FROM files f WHERE id = ? AND owner_id = ?
               AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.file_id = f.id)",
        )
        .bind(file)
        .bind(user.id)
        .fetch_optional(db)
        .await?
        .ok_or(AuthError::NotFound)?;
        if Conversation::from_row(&row)? != conversation {
            return Err(AuthError::NotFound);
        }
    }
    let message_id = sqlx::query(
        "INSERT INTO messages (room_id, user_lo, user_hi, sender_id, body, reply_to, file_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(room)
    .bind(lo)
    .bind(hi)
    .bind(user.id)
    .bind(&text)
    .bind(body.reply_to)
    .bind(&body.file_id)
    .execute(db)
    .await?
    .last_insert_id();
    let (_, message) = find(&state, message_id).await?;
    tell(
        &state,
        conversation,
        "message",
        json!({ "message": message }),
    )
    .await?;

    if let Conversation::Room(room) = conversation {
        let readers = audience(&state, conversation).await?;
        let targets = readers
            .iter()
            .filter(|r| **r != user.id && (everyone || mentioned.contains(r)));
        for &target in targets {
            notify(&state, target, "mention", &user, Some(room)).await?;
        }
    }
    Ok((StatusCode::CREATED, Json(message)))
}

#[derive(Deserialize)]
pub struct EditBody {
    text: String,
}

/// PATCH /api/messages/{id} - your own messages only.
pub async fn edit(
    user: AuthUser,
    State(state): State<Shared>,
    Path(id): Path<u64>,
    Json(body): Json<EditBody>,
) -> Answer {
    let (conversation, old) = find(&state, id).await?;
    if old["from"]["userId"] != user.id || old["deleted"] == true {
        return Err(AuthError::NotFound);
    }
    let address = conversation.address(user.id);
    writable(
        &state,
        &user,
        address["kind"].as_str().unwrap_or(""),
        address["id"].as_u64().unwrap_or(0),
    )
    .await?;
    let text = clean_text(&body.text)?;
    if text.is_empty() && old["file"].is_null() {
        return Err(AuthError::BadInput(
            "Write something, or delete the message",
        ));
    }
    if mentions(&text).1 && !user.is_admin {
        return Err(AuthError::Forbidden("Only admins can mention everyone"));
    }
    if !state.limits.allow("message", user.id, 10, TEN_SECONDS) {
        return Err(AuthError::Slow(
            "You are changing messages too fast. Wait a few seconds",
        ));
    }
    sqlx::query(
        "UPDATE messages SET body = ?, edited_at = NOW(3) WHERE id = ? AND deleted_at IS NULL",
    )
    .bind(&text)
    .bind(id)
    .execute(&state.auth.db)
    .await?;
    let (_, message) = find(&state, id).await?;
    tell(
        &state,
        conversation,
        "message-changed",
        json!({ "message": message }),
    )
    .await?;
    Ok(Json(message))
}

/// DELETE /api/messages/{id} - your own, or any message in a room for admins. The file goes too.
pub async fn delete(user: AuthUser, State(state): State<Shared>, Path(id): Path<u64>) -> Done {
    let (conversation, old) = find(&state, id).await?;
    let mine = old["from"]["userId"] == user.id;
    let in_room = matches!(conversation, Conversation::Room(_));
    if !mine && !(user.is_admin && in_room) {
        return Err(AuthError::NotFound);
    }
    let mut tx = state.auth.db.begin().await?;
    sqlx::query("UPDATE messages SET body = '', file_id = NULL, deleted_at = COALESCE(deleted_at, NOW(3)) WHERE id = ?")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    if let Some(file) = old["file"]["id"].as_str() {
        sqlx::query("DELETE FROM files WHERE id = ?")
            .bind(file)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    if !mine {
        tracing::info!(admin = user.id, message = id, "message deleted by an admin");
    }
    let (_, message) = find(&state, id).await?;
    tell(
        &state,
        conversation,
        "message-changed",
        json!({ "message": message }),
    )
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------- files

#[derive(Deserialize)]
pub struct FileName {
    name: String,
}

fn new_id() -> String {
    let mut raw = [0u8; 16];
    OsRng.fill_bytes(&mut raw);
    raw.iter().map(|b| format!("{b:02x}")).collect()
}

/// PUT /api/chat/{kind}/{id}/files?name= - the body is the file. Send a message with its id afterwards.
pub async fn upload(
    user: AuthUser,
    State(state): State<Shared>,
    Path((kind, id)): Path<(String, u64)>,
    Query(q): Query<FileName>,
    body: Bytes,
) -> Answer {
    let conversation = writable(&state, &user, &kind, id).await?;
    if !state
        .limits
        .allow("upload", user.id, 20, Duration::from_secs(600))
    {
        return Err(AuthError::Slow(
            "You sent many files. Try again in a few minutes",
        ));
    }
    let db = &state.auth.db;
    let (used,): (i64,) = sqlx::query_as(
        "SELECT CAST(COALESCE(SUM(size), 0) AS SIGNED) FROM files WHERE owner_id = ?",
    )
    .bind(user.id)
    .fetch_one(db)
    .await?;
    if used + body.len() as i64 > QUOTA {
        return Err(AuthError::BadInput(
            "Your 200 MB of files are used up. Delete older ones first",
        ));
    }
    let name = files::clean_name(&q.name);
    let slot = CHECKING.acquire().await.map_err(|_| AuthError::Internal)?;
    let for_check = name.clone();
    let file = tokio::task::spawn_blocking(move || files::check(body.to_vec(), &for_check))
        .await
        .map_err(|_| AuthError::Internal)?
        .map_err(AuthError::BadInput)?;
    drop(slot);

    let file_id = new_id();
    let (room, lo, hi) = conversation.columns();
    sqlx::query(
        "INSERT INTO files (id, owner_id, room_id, user_lo, user_hi, name, kind, size, width, height, data)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&file_id)
    .bind(user.id)
    .bind(room)
    .bind(lo)
    .bind(hi)
    .bind(&name)
    .bind(file.kind)
    .bind(file.data.len() as u32)
    .bind(file.width)
    .bind(file.height)
    .bind(&file.data)
    .execute(db)
    .await?;
    Ok(Json(
        json!({ "id": file_id, "name": name, "kind": file.kind, "size": file.data.len() }),
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Copy {
    file_id: String,
}

/// POST /api/chat/{kind}/{id}/gifs - send one of your own GIFs again.
pub async fn reuse_gif(
    user: AuthUser,
    State(state): State<Shared>,
    Path((kind, id)): Path<(String, u64)>,
    Json(body): Json<Copy>,
) -> Answer {
    let conversation = writable(&state, &user, &kind, id).await?;
    if !state
        .limits
        .allow("upload", user.id, 20, Duration::from_secs(600))
    {
        return Err(AuthError::Slow(
            "You sent many files. Try again in a few minutes",
        ));
    }
    let file_id = new_id();
    let (room, lo, hi) = conversation.columns();
    let copied = sqlx::query(
        "INSERT INTO files (id, owner_id, room_id, user_lo, user_hi, name, kind, size, width, height, data)
         SELECT ?, owner_id, ?, ?, ?, name, kind, size, width, height, data FROM files
         WHERE id = ? AND owner_id = ? AND kind = 'gif'
           AND (SELECT COALESCE(SUM(f.size), 0) FROM files f WHERE f.owner_id = ?) + size <= ?",
    )
    .bind(&file_id)
    .bind(room)
    .bind(lo)
    .bind(hi)
    .bind(&body.file_id)
    .bind(user.id)
    .bind(user.id)
    .bind(QUOTA)
    .execute(&state.auth.db)
    .await?
    .rows_affected();
    if copied == 0 {
        return Err(AuthError::BadInput(
            "That GIF is gone, or your 200 MB of files are used up",
        ));
    }
    Ok(Json(json!({ "id": file_id })))
}

/// GET /api/me/gifs - GIFs you sent before, each once.
pub async fn my_gifs(user: AuthUser, State(state): State<Shared>) -> Answer {
    let rows: Vec<(String, String, u32, u32)> = sqlx::query_as(
        "SELECT MAX(id), name, width, height FROM files WHERE owner_id = ? AND kind = 'gif'
         GROUP BY name, size, width, height ORDER BY MAX(created_at) DESC LIMIT 30",
    )
    .bind(user.id)
    .fetch_all(&state.auth.db)
    .await?;
    let gifs: Vec<Value> = rows
        .into_iter()
        .map(|(id, name, w, h)| json!({ "id": id, "name": name, "width": w, "height": h }))
        .collect();
    Ok(Json(json!({ "gifs": gifs })))
}

/// GET /api/files/{id} - for people in the conversation it was sent to.
pub async fn file(
    user: AuthUser,
    State(state): State<Shared>,
    Path(id): Path<String>,
) -> Result<Response, AuthError> {
    let row = sqlx::query("SELECT room_id, user_lo, user_hi, name, kind FROM files WHERE id = ?")
        .bind(&id)
        .fetch_optional(&state.auth.db)
        .await?
        .ok_or(AuthError::NotFound)?;
    let allowed = match Conversation::from_row(&row)? {
        Conversation::Room(room) => access(&state, user.id, room).await?.is_some(),
        Conversation::Pair(lo, hi) => user.id == lo || user.id == hi,
    };
    if !allowed {
        return Err(AuthError::NotFound);
    }
    let (data,): (Vec<u8>,) = sqlx::query_as("SELECT data FROM files WHERE id = ?")
        .bind(&id)
        .fetch_optional(&state.auth.db)
        .await?
        .ok_or(AuthError::NotFound)?;
    let kind: String = row.try_get("kind")?;
    let name: String = row.try_get("name")?;
    let (mime, how) = match kind.as_str() {
        "jpeg" => ("image/jpeg", "inline"),
        "png" => ("image/png", "inline"),
        "gif" => ("image/gif", "inline"),
        _ => ("application/octet-stream", "attachment"),
    };
    let encoded: String = name
        .bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-_.".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect();
    Ok((
        [
            (header::CONTENT_TYPE, mime.to_string()),
            (
                header::CONTENT_DISPOSITION,
                format!("{how}; filename*=UTF-8''{encoded}"),
            ),
            // Even opened by itself, nothing in it can run.
            (
                header::CONTENT_SECURITY_POLICY,
                "default-src 'none'; sandbox".to_string(),
            ),
            (header::CACHE_CONTROL, "private, max-age=3600".to_string()),
        ],
        data,
    )
        .into_response())
}

/// Files that were uploaded but never sent. Called every hour.
pub async fn cleanup(state: &Shared) {
    let sql = "DELETE FROM files WHERE created_at < NOW(3) - INTERVAL 1 HOUR
               AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.file_id = files.id)";
    if let Err(e) = sqlx::query(sql).execute(&state.auth.db).await {
        tracing::warn!("file cleanup failed: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_mentions() {
        assert_eq!(mentions("hi <@12> and <@12>, <@7>"), (vec![12, 7], false));
        assert_eq!(mentions("<@everyone> look"), (vec![], true));
        assert_eq!(mentions("a@b.c <@> <@x> <@-1> <@5"), (vec![], false));
        let many: String = (0..50).map(|i| format!("<@{i}>")).collect();
        assert_eq!(mentions(&many).0.len(), MAX_MENTIONS);
    }

    #[test]
    fn a_pair_is_addressed_by_the_other_person() {
        let c = Conversation::Pair(3, 9);
        assert_eq!(c.address(3)["id"], 9);
        assert_eq!(c.address(9)["id"], 3);
    }
}
