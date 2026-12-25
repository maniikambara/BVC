//! Room presence / signaling over WebSocket.
//!
//! The media itself never touches this server: browsers send/receive media directly
//! with the SFU (your own or Cloudflare's). This socket only tells everyone in a room who
//! is present, which SFU session + track names each person publishes, mute state, and what they do
//! together (`activities.rs`). Chat goes over `events.rs`.
//!
//! An account is in a room at most once. When it connects again, from the same tab after a
//! network problem or from another device, the new connection takes the old one's place.

use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::{
    extract::{
        ws::{CloseFrame, Message, WebSocket},
        Path, Query, State, WebSocketUpgrade,
    },
    response::Response,
};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::json;
use tokio::sync::mpsc;

use crate::activities::{Action, Outcome, Person};
use crate::auth::AuthUser;
use crate::rooms::{access, Access};
use crate::social::room_changed;
use crate::state::{bye_message, Peer, PeerInfo, RoomId, Shared, TrackInfo};

/// How often to ping. Browsers answer by themselves, even in a background tab.
const PING_EVERY: Duration = Duration::from_secs(5);
/// A connection that has been silent for this long is dead. Without this check, someone
/// whose network dropped would stay visible for many minutes.
const SILENT_LIMIT: Duration = Duration::from_secs(15);
/// After a connection is lost, keep the person in the room (marked as reconnecting) this
/// long, so a short problem doesn't look like leaving and joining.
const REJOIN_WINDOW: Duration = Duration::from_secs(15);
/// Close code the web client uses when it drops a broken connection to open a new one.
const CLOSE_RECONNECTING: u16 = 4000;
const MAX_MESSAGE: usize = 16 * 1024;
/// Messages a page may send at once, and per second after that.
const BURST: f64 = 40.0;
const PER_SECOND: f64 = 8.0;
/// Tracks one person may announce: microphone, camera, screen and its sound, with some to spare.
const MAX_TRACKS: usize = 8;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn valid_track(t: &TrackInfo) -> bool {
    matches!(
        t.kind.as_str(),
        "audio" | "video" | "screen" | "screen-audio"
    ) && (1..=128).contains(&t.track_name.len())
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
enum ClientMsg {
    /// Announce tracks pushed to the SFU (adds to the existing list).
    #[serde(rename_all = "camelCase")]
    Publish {
        session_id: String,
        tracks: Vec<TrackInfo>,
    },
    /// Remove tracks that were closed (e.g. screen share stopped).
    #[serde(rename_all = "camelCase")]
    Unpublish {
        track_names: Vec<String>,
    },
    #[serde(rename_all = "camelCase")]
    State {
        mic_on: bool,
        cam_on: bool,
        #[serde(default)]
        deafened: bool,
    },
    /// How good this connection is, 1 to 4.
    Quality {
        level: u8,
    },
    /// Peers whose shared screen is open here.
    Watching {
        peers: Vec<String>,
    },
    /// Ask someone to share their screen.
    AskScreen {
        peer: String,
    },
    Activity(Action),
    Ping,
}

#[derive(Deserialize)]
pub struct JoinQuery {
    /// Random id of the browser tab.
    #[serde(default)]
    client: String,
    /// The tab was in the room before and lost its connection.
    #[serde(default)]
    rejoin: bool,
}

/// GET /api/rooms/{id}/ws
pub async fn ws_handler(
    user: AuthUser,
    ws: WebSocketUpgrade,
    Path(room): Path<RoomId>,
    Query(join): Query<JoinQuery>,
    State(state): State<Shared>,
) -> Response {
    ws.max_message_size(MAX_MESSAGE)
        .on_upgrade(move |socket| handle_socket(socket, state, room, user, join))
}

/// Refuse a connection. Browsers can't read the status of a failed WebSocket request, so
/// the reason is sent as a message.
async fn refuse(mut socket: WebSocket, reason: &str, message: &str) {
    let _ = socket
        .send(Message::Text(bye_message(reason, message).into()))
        .await;
    let _ = socket.send(Message::Close(None)).await;
}

enum Entered {
    /// In the room; messages for this peer arrive here.
    Yes(mpsc::UnboundedReceiver<Message>),
    /// This tab lost its place to a newer one and shouldn't take it back.
    Replaced,
    /// Accounts or room access changed since `version`, so access must be checked again.
    CheckAgain,
}

/// Put the peer in the room, send it a welcome with the current peers, and tell the others.
fn enter(
    state: &Shared,
    room_id: RoomId,
    access: &Access,
    peer_id: &str,
    user: &AuthUser,
    join: &JoinQuery,
    version: u64,
) -> Entered {
    let mut rooms = state.rooms.lock().unwrap();
    // Admin changes bump the version before removing people from rooms, so looking at it
    // under this lock is enough to never let in someone who just lost access.
    if state.auth.version() != version {
        return Entered::CheckAgain;
    }

    let before = rooms.get(&room_id).and_then(|r| {
        r.peers
            .iter()
            .find(|(_, p)| p.user_id == user.id)
            .map(|(id, p)| (id.clone(), p.client != join.client))
    });
    if join.rejoin && before.as_ref().is_some_and(|(_, other_tab)| *other_tab) {
        return Entered::Replaced;
    }
    let replaced = before.and_then(|(id, _)| state.remove_peer(&mut rooms, room_id, &id));
    if let Some(old) = &replaced {
        old.bye("replaced", REPLACED);
    }

    let room = rooms.entry(room_id).or_default();
    room.admin_screens = access.admin_screens;
    let others: Vec<PeerInfo> = room.peers.values().map(|p| p.info.clone()).collect();
    let (tx, rx) = mpsc::unbounded_channel();
    let peer = Peer {
        user_id: user.id,
        session: user.session_id,
        is_admin: access.is_admin,
        client: join.client.clone(),
        info: PeerInfo {
            id: peer_id.to_string(),
            user_id: user.id,
            username: user.display_name.clone(),
            avatar: user.avatar.clone(),
            session_id: None,
            tracks: vec![],
            mic_on: true,
            cam_on: true,
            deafened: false,
            quality: 0,
            watching: vec![],
            reconnecting: false,
        },
        tx,
    };
    peer.send(
        json!({
            "type": "welcome", "selfId": peer_id, "roomName": access.name, "peers": others,
            "adminScreens": access.admin_screens, "activities": room.activities, "now": now_ms(),
        })
        .to_string(),
    );
    let news = match &replaced {
        Some(old) => json!({ "type": "peer-replaced", "peerId": old.info.id, "peer": peer.info }),
        None => json!({ "type": "peer-joined", "peer": peer.info }),
    };
    room.broadcast(&news.to_string(), None);
    room.peers.insert(peer_id.to_string(), peer);
    Entered::Yes(rx)
}

async fn handle_socket(
    socket: WebSocket,
    state: Shared,
    room_id: RoomId,
    user: AuthUser,
    join: JoinQuery,
) {
    let peer_id = uuid::Uuid::new_v4().to_string();
    let mut rx = loop {
        let version = state.auth.version();
        let allowed = match access(&state, user.id, room_id).await {
            Ok(Some(allowed)) => allowed,
            Ok(None) => {
                return refuse(socket, "no-access", "You don't have access to this room.").await
            }
            Err(e) => {
                tracing::error!("database error: {e}");
                return;
            }
        };
        // The login itself may have ended since the request was checked.
        if !state.auth.session_works(user.session_id).await {
            return refuse(socket, "no-access", "Please log in again.").await;
        }
        match enter(&state, room_id, &allowed, &peer_id, &user, &join, version) {
            Entered::Yes(rx) => break rx,
            Entered::Replaced => return refuse(socket, "replaced", REPLACED).await,
            Entered::CheckAgain => {}
        }
    };
    tracing::info!(room = room_id, peer = %peer_id, user = user.id, rejoin = join.rejoin, "joined");
    room_changed(&state, user.id).await;

    let (mut sink, mut stream) = socket.split();

    // Writer task: forward queued messages to the socket, and ping.
    let mut writer = tokio::spawn(async move {
        let mut ping = tokio::time::interval(PING_EVERY);
        loop {
            let msg = tokio::select! {
                msg = rx.recv() => match msg {
                    Some(m) => m,
                    None => break,
                },
                _ = ping.tick() => Message::Ping(Default::default()),
            };
            if sink.send(msg).await.is_err() {
                break;
            }
        }
    });

    // Reader loop. Returns whether the person left on purpose.
    let reader_state = state.clone();
    let reader_peer = peer_id.clone();
    let mut reader = tokio::spawn(async move {
        let (mut allowance, mut at) = (BURST, Instant::now());
        loop {
            let text = match tokio::time::timeout(SILENT_LIMIT, stream.next()).await {
                Ok(Some(Ok(Message::Text(t)))) => t,
                Ok(Some(Ok(Message::Close(Some(CloseFrame {
                    code: CLOSE_RECONNECTING,
                    ..
                }))))) => return false,
                Ok(Some(Ok(Message::Close(_)))) => return true,
                Ok(Some(Ok(_))) => continue,
                // Connection error, ended without a goodbye, or silent for too long.
                Ok(Some(Err(_)) | None) | Err(_) => return false,
            };
            // Every message goes to everyone in the room, so one page can't send them without end.
            allowance = (allowance + at.elapsed().as_secs_f64() * PER_SECOND).min(BURST);
            at = Instant::now();
            if allowance < 1.0 {
                continue;
            }
            allowance -= 1.0;
            match serde_json::from_str::<ClientMsg>(&text) {
                Ok(m) => handle_client_msg(&reader_state, room_id, &reader_peer, m),
                Err(e) => tracing::debug!("bad client message: {e}"),
            }
        }
    });

    let left = tokio::select! {
        _ = &mut writer => { reader.abort(); false }
        left = &mut reader => { writer.abort(); left.unwrap_or(false) }
    };

    if !left {
        {
            let mut rooms = state.rooms.lock().unwrap();
            if let Some(room) = rooms.get_mut(&room_id) {
                if let Some(peer) = room.peers.get_mut(&peer_id) {
                    peer.info.reconnecting = true;
                    let msg = json!({ "type": "peer-updated", "peer": peer.info }).to_string();
                    room.broadcast(&msg, Some(&peer_id));
                }
            }
        }
        tracing::info!(room = room_id, peer = %peer_id, "connection lost");
        tokio::time::sleep(REJOIN_WINDOW).await;
    }

    {
        let mut rooms = state.rooms.lock().unwrap();
        // Nothing to do if they rejoined (which replaced this peer) or were removed.
        if state.remove_peer(&mut rooms, room_id, &peer_id).is_some() {
            if let Some(room) = rooms.get(&room_id) {
                room.broadcast(
                    &json!({ "type": "peer-left", "peerId": peer_id }).to_string(),
                    None,
                );
            }
            tracing::info!(room = room_id, peer = %peer_id, "left");
        }
    }
    room_changed(&state, user.id).await;
}

const REPLACED: &str = "You joined this room from another tab or device.";

fn handle_client_msg(state: &Shared, room_id: RoomId, peer_id: &str, msg: ClientMsg) {
    let mut rooms = state.rooms.lock().unwrap();
    let Some(room) = rooms.get_mut(&room_id) else {
        return;
    };
    let present: Vec<String> = room.peers.keys().cloned().collect();
    let admin_screens = room.admin_screens;

    // Each arm yields (message to broadcast, whether to skip the sender).
    let out: Option<(String, bool)> = {
        let Some(peer) = room.peers.get_mut(peer_id) else {
            return;
        };
        let peer_updated = |info: &PeerInfo| {
            Some((
                json!({ "type": "peer-updated", "peer": info }).to_string(),
                true,
            ))
        };
        match msg {
            ClientMsg::Publish { session_id, tracks } => {
                let allowed = state
                    .session(&session_id)
                    .is_some_and(|s| s.user_id == peer.user_id && s.room == room_id);
                if !allowed {
                    peer.send(json!({ "type": "error", "message": "unknown session" }).to_string());
                    return;
                }
                if peer.info.session_id.as_ref() != Some(&session_id) {
                    peer.info.session_id = Some(session_id);
                    peer.info.tracks.clear(); // those were in the old session
                }
                if admin_screens && !peer.is_admin && tracks.iter().any(|t| t.kind == "screen") {
                    let why = "Only admins can share their screen in this room";
                    peer.send(
                        json!({ "type": "error", "code": "no-screen", "message": why }).to_string(),
                    );
                    return;
                }
                for t in tracks.into_iter().filter(valid_track) {
                    if peer.info.tracks.len() >= MAX_TRACKS {
                        break;
                    }
                    if !peer
                        .info
                        .tracks
                        .iter()
                        .any(|x| x.track_name == t.track_name)
                    {
                        peer.info.tracks.push(t);
                    }
                }
                peer_updated(&peer.info)
            }
            ClientMsg::Unpublish { track_names } => {
                peer.info
                    .tracks
                    .retain(|t| !track_names.contains(&t.track_name));
                peer_updated(&peer.info)
            }
            ClientMsg::State {
                mic_on,
                cam_on,
                deafened,
            } => {
                peer.info.deafened = deafened;
                peer.info.mic_on = mic_on;
                peer.info.cam_on = cam_on;
                peer_updated(&peer.info)
            }
            ClientMsg::Quality { level } => {
                peer.info.quality = level.min(4);
                peer_updated(&peer.info)
            }
            ClientMsg::Watching { peers } => {
                peer.info.watching = present
                    .into_iter()
                    .filter(|p| p != peer_id && peers.contains(p))
                    .collect();
                peer_updated(&peer.info)
            }
            ClientMsg::AskScreen { peer: other } => {
                let msg = json!({ "type": "screen-asked", "from": peer.info.username }).to_string();
                if state
                    .limits
                    .allow("ask-screen", peer.user_id, 3, Duration::from_secs(60))
                {
                    if let Some(other) = room.peers.get(&other) {
                        other.send(msg);
                    }
                }
                None
            }
            ClientMsg::Activity(action) => {
                let me = Person {
                    id: peer.user_id,
                    name: peer.info.username.clone(),
                };
                match room.activities.act(me, peer.is_admin, action, now_ms()) {
                    Outcome::Changed => Some((
                        json!({ "type": "activities", "activities": room.activities, "now": now_ms() }).to_string(),
                        false,
                    )),
                    Outcome::Say(msg) => Some((msg.to_string(), false)),
                    Outcome::No(why) => {
                        peer.send(json!({ "type": "error", "message": why }).to_string());
                        None
                    }
                }
            }
            ClientMsg::Ping => {
                peer.send(json!({ "type": "pong" }).to_string());
                None
            }
        }
    };

    if let Some((msg, skip_self)) = out {
        room.broadcast(&msg, skip_self.then_some(peer_id));
    }
}
