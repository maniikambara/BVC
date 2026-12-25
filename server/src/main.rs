mod account;
mod activities;
mod admin;
mod api;
mod auth;
mod chat;
mod config;
mod db;
mod events;
mod files;
mod limit;
mod mail;
mod preview;
mod profile;
mod rooms;
mod security;
mod sfu;
mod social;
mod state;
mod ws;

use std::sync::Arc;

use anyhow::Context;
use axum::{
    extract::DefaultBodyLimit,
    middleware,
    routing::{delete, get, patch, post, put},
    Router,
};
use tower_http::{
    services::{ServeDir, ServeFile},
    trace::TraceLayer,
};
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let _ = dotenvy::dotenv();
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| "info,tower_http=warn".into()),
        )
        .init();

    let cfg = config::Config::from_env()?;
    match (&cfg.own_sfu, &cfg.cf_sfu) {
        (Some(own), Some(_)) => {
            tracing::info!("SFU: own SFU at {}, Cloudflare as fallback", own.base_url)
        }
        (Some(own), None) => tracing::info!("SFU: own SFU at {} (no fallback)", own.base_url),
        (None, _) => tracing::info!("SFU: Cloudflare only"),
    }
    let pool = db::connect(&cfg.db).await?;
    tracing::info!("database connected");

    // `bvc-web make-admin someone@example.com` creates the first admin.
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        [] => {}
        ["make-admin", email] => return make_admin(&pool, email).await,
        _ => anyhow::bail!("usage: bvc-web [make-admin EMAIL]"),
    }

    match &cfg.smtp {
        Some(s) => tracing::info!(
            "password reset emails: {}:{} ({:?})",
            s.host,
            s.port,
            s.security
        ),
        None => tracing::warn!("password reset emails are off (SMTP_HOST is not set)"),
    }
    let auth = auth::Auth::new(pool, &cfg)?;
    let previews = cfg.link_previews.then(preview::client);
    let state = state::AppState::new(sfu::SfuClient::new(&cfg), auth, previews);

    // Drop expired logins and old login attempts once an hour.
    let cleanup = state.clone();
    tokio::spawn(async move {
        let mut every = tokio::time::interval(std::time::Duration::from_secs(3600));
        loop {
            every.tick().await;
            cleanup.auth.cleanup().await;
            cleanup.limits.cleanup();
            chat::cleanup(&cleanup).await;
        }
    });

    let api = Router::new()
        .route("/auth/register", post(auth::register))
        .route("/auth/login", post(auth::login))
        .route("/auth/logout", post(auth::logout))
        .route("/auth/me", get(auth::me))
        .route("/me", patch(profile::update))
        .route(
            "/me/avatar",
            put(profile::set_avatar)
                .layer(DefaultBodyLimit::max(profile::MAX_UPLOAD))
                .delete(profile::remove_avatar),
        )
        .route("/me/password", post(account::change_password))
        .route(
            "/me/sessions",
            get(account::sessions).delete(account::end_other_sessions),
        )
        .route("/me/sessions/{id}", delete(account::end_session))
        .route("/me/delete", post(account::delete))
        .route("/me/gifs", get(chat::my_gifs))
        .route("/users", get(social::search))
        .route("/users/{id}", get(social::profile))
        .route("/users/{id}/avatar", get(profile::avatar))
        .route("/friends", get(social::list))
        .route(
            "/friends/{id}",
            put(social::add).patch(social::pin).delete(social::remove),
        )
        .route("/blocks/{id}", put(social::block).delete(social::unblock))
        .route(
            "/notifications",
            get(social::notifications).delete(social::notifications_clear),
        )
        .route("/notifications/read", put(social::notifications_read))
        .route("/chat", get(chat::overview))
        .route("/chat/{kind}/{id}", get(chat::history).post(chat::send))
        .route("/chat/{kind}/{id}/read", put(chat::read))
        .route("/chat/{kind}/{id}/gifs", post(chat::reuse_gif))
        .route(
            "/chat/{kind}/{id}/files",
            put(chat::upload).layer(DefaultBodyLimit::max(files::MAX_UPLOAD)),
        )
        .route("/messages/{id}", patch(chat::edit).delete(chat::delete))
        .route("/files/{id}", get(chat::file))
        .route("/preview", get(preview::preview))
        .route("/events", get(events::handler))
        .route("/auth/forgot", post(auth::forgot))
        .route("/auth/reset", post(auth::reset))
        .route("/admin/overview", get(admin::overview))
        .route("/admin/health", get(admin::health))
        .route(
            "/admin/users/{id}",
            patch(admin::update_user).delete(admin::delete_user),
        )
        .route("/admin/rooms", post(admin::create_room))
        .route(
            "/admin/rooms/{id}",
            patch(admin::update_room).delete(admin::delete_room),
        )
        .route(
            "/admin/rooms/{room}/members/{user}",
            put(admin::add_member).delete(admin::remove_member),
        )
        .route("/rooms", get(rooms::list))
        .route("/rooms/{id}/members", get(rooms::members))
        .route("/rooms/{id}/invites/{user}", post(social::invite))
        .route("/config", get(api::config))
        .route("/sessions/new", post(api::new_session))
        .route("/sessions/{id}", get(api::get_session))
        .route("/sessions/{id}/tracks/new", post(api::new_tracks))
        .route("/sessions/{id}/renegotiate", put(api::renegotiate))
        .route("/sessions/{id}/tracks/close", put(api::close_tracks))
        .route("/rooms/{id}/ws", get(ws::ws_handler))
        .fallback(|| async { axum::http::StatusCode::NOT_FOUND });

    // Web client: any unknown path (e.g. /room/abc) falls back to index.html.
    let index = format!("{}/index.html", cfg.web_dir);
    let static_files = ServeDir::new(&cfg.web_dir).fallback(ServeFile::new(index));

    let policy = Arc::new(security::Policy {
        public_host: cfg
            .public_url
            .as_deref()
            .and_then(|u| u.split_once("://"))
            .map(|(_, h)| h.to_string()),
        trust_proxy: cfg.trust_proxy,
    });
    let app = Router::new()
        .nest("/api", api)
        .fallback_service(static_files)
        .layer(middleware::from_fn_with_state(policy, security::guard))
        .layer(TraceLayer::new_for_http())
        .with_state(state);

    // On a server behind a proxy, BIND_ADDR=127.0.0.1 keeps people from going around the proxy.
    let addr = std::net::SocketAddr::new(cfg.bind, cfg.port);
    let listener = tokio::net::TcpListener::bind(addr).await?;
    tracing::info!("listening on http://localhost:{}", cfg.port);
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .await?;
    Ok(())
}

/// Give an existing account admin rights, and approve it.
async fn make_admin(pool: &sqlx::MySqlPool, email: &str) -> anyhow::Result<()> {
    let email = auth::clean_email(email).context("that is not an email address")?;
    let found = sqlx::query(
        "UPDATE users SET is_admin = 1, is_disabled = 0,
                approved_at = COALESCE(approved_at, NOW(3)) WHERE email = ?",
    )
    .bind(&email)
    .execute(pool)
    .await?
    .rows_affected();
    anyhow::ensure!(
        found == 1,
        "no account uses {email}; create it in the web app first"
    );
    println!("{email} is now an admin. Log out and in again if you were already logged in.");
    Ok(())
}
