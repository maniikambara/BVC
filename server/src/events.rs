//! The live connection of a signed-in page, open in the lobby and during calls: who is online,
//! new messages, friend requests and invitations. Calls have their own socket (`ws.rs`).

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use axum::{
    extract::{
        ws::{Message, WebSocket},
        State, WebSocketUpgrade,
    },
    response::Response,
};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::mpsc;

use crate::auth::AuthUser;
use crate::chat;
use crate::state::Shared;

const PING_EVERY: Duration = Duration::from_secs(20);
const SILENT_LIMIT: Duration = Duration::from_secs(60);
/// Messages waiting for a slow connection before it is dropped. The page then opens a new one.
const QUEUE: usize = 256;
/// Open pages per account.
const MAX_PAGES: usize = 12;
const MAX_MESSAGE: usize = 4096;

struct Page {
    session: u64,
    /// Nobody touched this page for a while.
    idle: bool,
    tx: mpsc::Sender<Message>,
}

struct Online {
    /// What the person chose in their profile.
    status: String,
    pages: HashMap<u64, Page>,
}

impl Online {
    fn shown(&self) -> &'static str {
        match self.status.as_str() {
            _ if self.pages.is_empty() => "offline",
            "invisible" => "offline",
            "dnd" => "dnd",
            "busy" => "busy",
            "idle" => "idle",
            _ if self.pages.values().all(|p| p.idle) => "idle",
            _ => "online",
        }
    }
}

#[derive(Default)]
pub struct Hub {
    users: Mutex<HashMap<u64, Online>>,
    next: AtomicU64,
}

impl Hub {
    /// How friends see this account.
    pub fn presence(&self, user: u64) -> &'static str {
        self.users
            .lock()
            .unwrap()
            .get(&user)
            .map_or("offline", Online::shown)
    }

    pub fn online_count(&self) -> usize {
        self.users.lock().unwrap().len()
    }

    pub fn send(&self, user: u64, msg: &Value) {
        self.send_all(&[user], msg);
    }

    pub fn send_all(&self, to: &[u64], msg: &Value) {
        let text = msg.to_string();
        let mut users = self.users.lock().unwrap();
        for id in to {
            if let Some(online) = users.get_mut(id) {
                // A full queue drops the page, which closes its connection.
                online
                    .pages
                    .retain(|_, p| p.tx.try_send(Message::Text(text.clone().into())).is_ok());
            }
        }
    }

    pub fn set_status(&self, user: u64, status: &str) {
        if let Some(online) = self.users.lock().unwrap().get_mut(&user) {
            online.status = status.to_string();
        }
    }

    /// Close pages of this account whose login matches. They find out by themselves that it ended.
    pub fn close(&self, user: u64, which: impl Fn(u64) -> bool) {
        if let Some(online) = self.users.lock().unwrap().get_mut(&user) {
            online.pages.retain(|_, p| !which(p.session));
        }
    }

    fn open(&self, user: &AuthUser) -> Option<(u64, mpsc::Receiver<Message>)> {
        let mut users = self.users.lock().unwrap();
        let online = users.entry(user.id).or_insert_with(|| Online {
            status: user.status.clone(),
            pages: HashMap::new(),
        });
        if online.pages.len() >= MAX_PAGES {
            return None;
        }
        online.status = user.status.clone();
        let (tx, rx) = mpsc::channel(QUEUE);
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        online.pages.insert(
            id,
            Page {
                session: user.session_id,
                idle: false,
                tx,
            },
        );
        Some((id, rx))
    }

    fn set_idle(&self, user: u64, page: u64, idle: bool) {
        if let Some(p) = self
            .users
            .lock()
            .unwrap()
            .get_mut(&user)
            .and_then(|o| o.pages.get_mut(&page))
        {
            p.idle = idle;
        }
    }

    fn leave(&self, user: u64, page: u64) {
        let mut users = self.users.lock().unwrap();
        if let Some(online) = users.get_mut(&user) {
            online.pages.remove(&page);
            if online.pages.is_empty() {
                users.remove(&user);
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
enum FromPage {
    Ping,
    Idle { idle: bool },
    Typing { kind: String, id: u64 },
}

/// GET /api/events (WebSocket)
pub async fn handler(
    user: AuthUser,
    ws: WebSocketUpgrade,
    State(state): State<Shared>,
) -> Response {
    ws.max_message_size(MAX_MESSAGE)
        .on_upgrade(move |socket| run(socket, state, user))
}

async fn run(socket: WebSocket, state: Shared, user: AuthUser) {
    let before = state.hub.presence(user.id);
    let version = state.auth.version();
    let Some((page, mut rx)) = state.hub.open(&user) else {
        return;
    };
    // The login may have been ended between the check and opening the page.
    if state.auth.version() != version && !state.auth.session_works(user.session_id).await {
        state.hub.leave(user.id, page);
        return;
    }
    announce(&state, user.id, before).await;

    let (mut sink, mut stream) = socket.split();
    let mut ping = tokio::time::interval(PING_EVERY);
    let mut heard = tokio::time::Instant::now();
    loop {
        tokio::select! {
            msg = rx.recv() => {
                let Some(msg) = msg else { break };
                if send(&mut sink, msg).await.is_err() { break }
            }
            _ = ping.tick() => {
                if heard.elapsed() > SILENT_LIMIT || send(&mut sink, Message::Ping(Default::default())).await.is_err() {
                    break;
                }
            }
            got = stream.next() => {
                heard = tokio::time::Instant::now();
                let text = match got {
                    Some(Ok(Message::Text(t))) => t,
                    Some(Ok(Message::Close(_)) | Err(_)) | None => break,
                    Some(Ok(_)) => continue,
                };
                if !state.limits.allow("events", user.id, 60, Duration::from_secs(10)) {
                    continue;
                }
                match serde_json::from_str(&text) {
                    Ok(FromPage::Ping) => {
                        let pong = Message::Text(r#"{"type":"pong"}"#.into());
                        if send(&mut sink, pong).await.is_err() { break }
                    }
                    Ok(FromPage::Idle { idle }) => {
                        let before = state.hub.presence(user.id);
                        state.hub.set_idle(user.id, page, idle);
                        announce(&state, user.id, before).await;
                    }
                    Ok(FromPage::Typing { kind, id }) => chat::typing(&state, &user, &kind, id).await,
                    Err(e) => tracing::debug!("bad event message: {e}"),
                }
            }
        }
    }
    let _ = sink.close().await;
    let before = state.hub.presence(user.id);
    state.hub.leave(user.id, page);
    announce(&state, user.id, before).await;
}

/// A connection that takes this long to accept a message is as good as lost.
async fn send(
    sink: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    msg: Message,
) -> Result<(), ()> {
    match tokio::time::timeout(Duration::from_secs(10), sink.send(msg)).await {
        Ok(Ok(())) => Ok(()),
        _ => Err(()),
    }
}

/// Tell friends when the presence they see is no longer `before`.
pub async fn announce(state: &Shared, user: u64, before: &'static str) {
    let now = state.hub.presence(user);
    if now == before {
        return;
    }
    match crate::social::friend_ids(state, user).await {
        Ok(friends) => state.hub.send_all(
            &friends,
            &json!({ "type": "presence", "userId": user, "status": now }),
        ),
        Err(e) => tracing::warn!("presence not announced: {e}"),
    }
}
