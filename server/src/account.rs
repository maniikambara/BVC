//! Security settings of the signed-in account: password, devices that are logged in, deletion.

use std::time::Duration;

use axum::{
    extract::{Path, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::auth::{check_password_length, AuthError, AuthUser};
use crate::state::Shared;

const LOGGED_OUT: &str = "This device was logged out from another one.";

/// The password, asked again before something that can't be undone.
async fn check_password(
    state: &Shared,
    user: &AuthUser,
    password: String,
) -> Result<(), AuthError> {
    if !state
        .limits
        .allow("password-check", user.id, 5, Duration::from_secs(900))
    {
        return Err(AuthError::TooManyAttempts);
    }
    if state.auth.password_matches(user.id, password).await? {
        Ok(())
    } else {
        Err(AuthError::Forbidden("That is not your current password"))
    }
}

#[derive(Deserialize)]
pub struct NewPassword {
    current: String,
    password: String,
}

/// POST /api/me/password - logs out every other device.
pub async fn change_password(
    user: AuthUser,
    State(state): State<Shared>,
    Json(body): Json<NewPassword>,
) -> Result<StatusCode, AuthError> {
    check_password_length(&body.password)?;
    check_password(&state, &user, body.current).await?;
    let hash = state.auth.hash(body.password).await?;
    let mut tx = state.auth.db.begin().await?;
    sqlx::query("UPDATE users SET password_hash = ? WHERE id = ?")
        .bind(&hash)
        .bind(user.id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM password_resets WHERE user_id = ?")
        .bind(user.id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("UPDATE user_sessions SET revoked_at = NOW(3) WHERE user_id = ? AND id <> ? AND revoked_at IS NULL")
        .bind(user.id)
        .bind(user.session_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    state.end_logins(user.id, |s| s != user.session_id, LOGGED_OUT);
    tracing::info!(user = user.id, "password changed");
    Ok(StatusCode::NO_CONTENT)
}

/// GET /api/me/sessions - where this account is logged in.
pub async fn sessions(
    user: AuthUser,
    State(state): State<Shared>,
) -> Result<Json<Value>, AuthError> {
    type Row = (u64, Option<Vec<u8>>, Option<String>, i64, i64);
    let rows: Vec<Row> = sqlx::query_as(
        "SELECT id, ip, user_agent, CAST(UNIX_TIMESTAMP(created_at) * 1000 AS SIGNED),
                CAST(UNIX_TIMESTAMP(last_seen_at) * 1000 AS SIGNED)
         FROM user_sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > NOW(3)
         ORDER BY last_seen_at DESC LIMIT 50",
    )
    .bind(user.id)
    .fetch_all(&state.auth.db)
    .await?;
    let sessions: Vec<Value> = rows
        .into_iter()
        .map(|(id, ip, agent, created, seen)| {
            json!({ "id": id, "current": id == user.session_id, "ip": ip.and_then(|b| ip_text(&b)),
                    "userAgent": agent, "createdAt": created, "lastSeenAt": seen })
        })
        .collect();
    Ok(Json(json!({ "sessions": sessions })))
}

fn ip_text(bytes: &[u8]) -> Option<String> {
    use std::net::IpAddr;
    if let Ok(v4) = <[u8; 4]>::try_from(bytes) {
        return Some(IpAddr::from(v4).to_string());
    }
    <[u8; 16]>::try_from(bytes)
        .ok()
        .map(|v6| IpAddr::from(v6).to_string())
}

/// DELETE /api/me/sessions/{id} - log out one other device.
pub async fn end_session(
    user: AuthUser,
    State(state): State<Shared>,
    Path(id): Path<u64>,
) -> Result<StatusCode, AuthError> {
    let ended = sqlx::query("UPDATE user_sessions SET revoked_at = NOW(3) WHERE id = ? AND user_id = ? AND revoked_at IS NULL")
        .bind(id)
        .bind(user.id)
        .execute(&state.auth.db)
        .await?
        .rows_affected();
    if ended == 0 {
        return Err(AuthError::NotFound);
    }
    state.end_logins(user.id, |s| s == id, LOGGED_OUT);
    Ok(StatusCode::NO_CONTENT)
}

/// DELETE /api/me/sessions - log out every other device.
pub async fn end_other_sessions(
    user: AuthUser,
    State(state): State<Shared>,
) -> Result<StatusCode, AuthError> {
    sqlx::query("UPDATE user_sessions SET revoked_at = NOW(3) WHERE user_id = ? AND id <> ? AND revoked_at IS NULL")
        .bind(user.id)
        .bind(user.session_id)
        .execute(&state.auth.db)
        .await?;
    state.end_logins(user.id, |s| s != user.session_id, LOGGED_OUT);
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub struct DeleteBody {
    password: String,
}

/// POST /api/me/delete - removes the account with its messages, files and friends, at once.
pub async fn delete(
    user: AuthUser,
    State(state): State<Shared>,
    client: crate::auth::Client,
    Json(body): Json<DeleteBody>,
) -> Result<Response, AuthError> {
    check_password(&state, &user, body.password).await?;
    let mut tx = state.auth.db.begin().await?;
    // Locked, so two admins leaving at the same moment can't both be "not the last one".
    let admins: Vec<(u64,)> =
        sqlx::query_as("SELECT id FROM users WHERE is_admin = 1 AND is_disabled = 0 FOR UPDATE")
            .fetch_all(&mut *tx)
            .await?;
    if admins == [(user.id,)] {
        return Err(AuthError::BadInput(
            "You are the only admin. Make someone else an admin first",
        ));
    }
    sqlx::query("DELETE FROM login_attempts WHERE email = ?")
        .bind(&user.email)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM users WHERE id = ?")
        .bind(user.id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    state.end_logins(user.id, |_| true, "Your account was deleted.");
    tracing::info!(user = user.id, "account deleted by its owner");
    Ok((
        StatusCode::NO_CONTENT,
        [(header::SET_COOKIE, client.clear_cookie())],
    )
        .into_response())
}
