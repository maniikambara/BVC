//! Which rooms exist and who may see them. Rooms are created by admins (see `admin.rs`).

use axum::{
    extract::{Path, State},
    Json,
};
use serde_json::{json, Value};

use crate::auth::{AuthError, AuthUser};
use crate::state::{RoomId, Shared};

pub struct Access {
    pub name: String,
    /// Only admins may share their screen.
    pub admin_screens: bool,
    /// Whether this account is an admin.
    pub is_admin: bool,
}

/// The room if this user may join it right now, straight from the database.
pub async fn access(
    state: &Shared,
    user_id: u64,
    room_id: RoomId,
) -> Result<Option<Access>, sqlx::Error> {
    let row: Option<(String, bool, bool)> = sqlx::query_as(
        "SELECT r.name, r.admin_screens, u.is_admin FROM rooms r JOIN users u ON u.id = ?
         WHERE r.id = ? AND u.is_disabled = 0 AND u.approved_at IS NOT NULL
           AND (u.is_admin = 1 OR EXISTS (
             SELECT 1 FROM room_members m WHERE m.room_id = r.id AND m.user_id = u.id))",
    )
    .bind(user_id)
    .bind(room_id)
    .fetch_optional(&state.auth.db)
    .await?;
    Ok(row.map(|(name, admin_screens, is_admin)| Access {
        name,
        admin_screens,
        is_admin,
    }))
}

/// Id and name of the rooms this account can join.
pub async fn visible(
    state: &Shared,
    user: &AuthUser,
) -> Result<Vec<(RoomId, String)>, sqlx::Error> {
    sqlx::query_as(
        "SELECT r.id, r.name FROM rooms r
         WHERE ? OR EXISTS (
           SELECT 1 FROM room_members m WHERE m.room_id = r.id AND m.user_id = ?)
         ORDER BY r.name",
    )
    .bind(user.is_admin)
    .bind(user.id)
    .fetch_all(&state.auth.db)
    .await
}

/// GET /api/rooms/{id}/members - who can read this room, for mentions.
pub async fn members(
    user: AuthUser,
    State(state): State<Shared>,
    Path(room): Path<RoomId>,
) -> Result<Json<Value>, AuthError> {
    if access(&state, user.id, room).await?.is_none() {
        return Err(AuthError::NotFound);
    }
    let rows: Vec<(u64, String, Option<String>)> = sqlx::query_as(
        "SELECT u.id, u.display_name, u.avatar_version FROM users u
         WHERE u.is_disabled = 0 AND u.approved_at IS NOT NULL
           AND (u.is_admin = 1 OR EXISTS (
             SELECT 1 FROM room_members m WHERE m.room_id = ? AND m.user_id = u.id))
         ORDER BY u.display_name, u.id",
    )
    .bind(room)
    .fetch_all(&state.auth.db)
    .await?;
    let members: Vec<Value> = rows
        .into_iter()
        .map(|(id, name, avatar)| json!({ "userId": id, "name": name, "avatar": avatar }))
        .collect();
    Ok(Json(json!({ "members": members })))
}

/// GET /api/rooms - the rooms this user can join, and who is in them.
pub async fn list(user: AuthUser, State(state): State<Shared>) -> Result<Json<Value>, AuthError> {
    let rows = visible(&state, &user).await?;
    let live = state.rooms.lock().unwrap();
    let rooms: Vec<Value> = rows
        .into_iter()
        .map(|(id, name)| {
            let mut people: Vec<Value> = live
                .get(&id)
                .map(|r| {
                    r.peers
                        .values()
                        .map(|p| {
                            json!({ "userId": p.user_id, "name": p.info.username, "avatar": p.info.avatar })
                        })
                        .collect()
                })
                .unwrap_or_default();
            people.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
            json!({ "id": id, "name": name, "people": people })
        })
        .collect();
    Ok(Json(json!({ "rooms": rooms })))
}
