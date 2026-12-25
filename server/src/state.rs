use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};

use axum::extract::ws::Message;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::mpsc::UnboundedSender;

use crate::activities::Activities;
use crate::auth::Auth;
use crate::events::Hub;
use crate::limit::Limiter;
use crate::sfu::{Backend, SfuClient};

pub type Shared = Arc<AppState>;
/// Id of a row in the `rooms` table.
pub type RoomId = u64;

/// An SFU session created through this server.
#[derive(Clone, Copy)]
pub struct SfuSession {
    pub backend: Backend,
    /// The account that created it; only they may change it.
    pub user_id: u64,
    /// The room it was created for. Only people in that room may receive its tracks.
    pub room: RoomId,
}

pub struct AppState {
    pub auth: Auth,
    pub sfu: SfuClient,
    /// Open pages of signed-in accounts.
    pub hub: Hub,
    pub limits: Limiter,
    /// Fetches pages for link previews. None when that is off.
    pub previews: Option<reqwest::Client>,
    /// Rooms with someone in them. Lock this before `sessions` when both are needed.
    pub rooms: Mutex<HashMap<RoomId, Room>>,
    /// SFU session ids created through this server, and who owns each. Requests
    /// for any other session id are rejected, so the proxy can't be used against
    /// arbitrary sessions.
    pub sessions: Mutex<HashMap<String, SfuSession>>,
    this: Weak<AppState>,
}

impl AppState {
    pub fn new(sfu: SfuClient, auth: Auth, previews: Option<reqwest::Client>) -> Shared {
        Arc::new_cyclic(|this| Self {
            auth,
            sfu,
            hub: Hub::default(),
            limits: Limiter::default(),
            previews,
            rooms: Mutex::new(HashMap::new()),
            sessions: Mutex::new(HashMap::new()),
            this: this.clone(),
        })
    }

    pub fn session(&self, id: &str) -> Option<SfuSession> {
        self.sessions.lock().unwrap().get(id).copied()
    }

    /// Rooms this user is in right now.
    pub fn rooms_with(&self, user_id: u64) -> Vec<RoomId> {
        let rooms = self.rooms.lock().unwrap();
        rooms
            .iter()
            .filter(|(_, r)| r.has_user(user_id))
            .map(|(id, _)| *id)
            .collect()
    }

    /// Take a peer out of a room and end their media. Doesn't tell the others.
    /// Does nothing if the peer is already gone, e.g. because they rejoined.
    pub fn remove_peer(
        &self,
        rooms: &mut HashMap<RoomId, Room>,
        room_id: RoomId,
        peer_id: &str,
    ) -> Option<Peer> {
        let room = rooms.get_mut(&room_id)?;
        let peer = room.peers.remove(peer_id)?;
        if room.peers.is_empty() {
            rooms.remove(&room_id);
        }
        // An account is in a room at most once, so all its sessions there were this peer's.
        self.sessions.lock().unwrap().retain(|id, s| {
            let keep = s.user_id != peer.user_id || s.room != room_id;
            if !keep {
                self.end_session(s.backend, id.clone());
            }
            keep
        });
        Some(peer)
    }

    /// Stop all media of an SFU session, in the background. Browsers normally close their
    /// side themselves; this covers lost connections and people who were removed.
    pub fn end_session(&self, backend: Backend, id: String) {
        let Some(state) = self.this.upgrade() else {
            return;
        };
        tokio::spawn(async move { state.sfu.end_session(backend, &id).await });
    }

    /// An account changed its name or picture: show it to everyone who is in a call with them.
    /// `avatar` is `None` to leave the picture alone, `Some(None)` to remove it.
    pub fn update_profile(&self, user_id: u64, name: Option<&str>, avatar: Option<Option<String>>) {
        let mut rooms = self.rooms.lock().unwrap();
        for room in rooms.values_mut() {
            let mut changed = vec![];
            for peer in room.peers.values_mut().filter(|p| p.user_id == user_id) {
                if let Some(name) = name {
                    peer.info.username = name.to_string();
                }
                if let Some(avatar) = &avatar {
                    peer.info.avatar = avatar.clone();
                }
                changed.push(peer.info.clone());
            }
            for info in changed {
                room.broadcast(
                    &json!({ "type": "peer-updated", "peer": info }).to_string(),
                    None,
                );
            }
        }
    }

    /// Keep the rights of people who are in a call right now up to date.
    pub fn set_admin(&self, user_id: u64, is_admin: bool) {
        for room in self.rooms.lock().unwrap().values_mut() {
            for peer in room.peers.values_mut().filter(|p| p.user_id == user_id) {
                peer.is_admin = is_admin;
            }
        }
    }

    pub fn set_admin_screens(&self, room: RoomId, only_admins: bool) {
        if let Some(room) = self.rooms.lock().unwrap().get_mut(&room) {
            room.admin_screens = only_admins;
            let msg = json!({ "type": "room-changed", "adminScreens": only_admins });
            room.broadcast(&msg.to_string(), None);
        }
    }

    /// Some logins of an account ended: forget them, and close their pages and calls. Change the
    /// database first.
    pub fn end_logins(&self, user_id: u64, which: impl Fn(u64) -> bool, message: &str) {
        self.auth.forget_cached();
        self.hub.close(user_id, &which);
        self.kick_where(|_, p| p.user_id == user_id && which(p.session), message);
    }

    /// Remove people from calls. `None` means any user / any room.
    pub fn kick(&self, user_id: Option<u64>, room_id: Option<RoomId>, message: &str) {
        self.kick_where(
            |room, p| room_id.is_none_or(|r| r == room) && user_id.is_none_or(|u| u == p.user_id),
            message,
        );
    }

    fn kick_where(&self, which: impl Fn(RoomId, &Peer) -> bool, message: &str) {
        let mut rooms = self.rooms.lock().unwrap();
        let targets: Vec<(RoomId, String)> = rooms
            .iter()
            .flat_map(|(id, room)| {
                room.peers
                    .iter()
                    .filter(|(_, p)| which(*id, p))
                    .map(|(peer_id, _)| (*id, peer_id.clone()))
            })
            .collect();
        for (room_id, peer_id) in targets {
            if let Some(peer) = self.remove_peer(&mut rooms, room_id, &peer_id) {
                peer.bye("removed", message);
            }
            if let Some(room) = rooms.get(&room_id) {
                room.broadcast(
                    &json!({ "type": "peer-left", "peerId": peer_id }).to_string(),
                    None,
                );
            }
        }
    }
}

#[derive(Default)]
pub struct Room {
    pub peers: HashMap<String, Peer>,
    /// The SFU this room's media runs on. Everyone in a room must use the same SFU,
    /// since tracks can't be pulled across SFUs. Cleared when the room empties.
    pub backend: Option<Backend>,
    /// Only admins may share their screen here.
    pub admin_screens: bool,
    pub activities: Activities,
}

pub struct Peer {
    pub user_id: u64,
    /// The login it belongs to.
    pub session: u64,
    pub is_admin: bool,
    /// Random id of the browser tab, the same when it reconnects.
    pub client: String,
    pub info: PeerInfo,
    pub tx: UnboundedSender<Message>,
}

impl Peer {
    pub fn send(&self, msg: String) {
        let _ = self.tx.send(Message::Text(msg.into()));
    }

    /// Tell the client it is out and should not reconnect, then close the connection.
    pub fn bye(&self, reason: &str, message: &str) {
        self.send(bye_message(reason, message));
        let _ = self.tx.send(Message::Close(None));
    }
}

pub fn bye_message(reason: &str, message: &str) -> String {
    json!({ "type": "bye", "reason": reason, "message": message }).to_string()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackInfo {
    pub track_name: String,
    /// "audio" | "video" | "screen" | "screen-audio"
    pub kind: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerInfo {
    pub id: String,
    /// The account, so a picture can be fetched and the same person recognised after a rejoin.
    pub user_id: u64,
    /// The account's display name.
    pub username: String,
    /// Fingerprint of the profile picture, `None` without one.
    pub avatar: Option<String>,
    pub session_id: Option<String>,
    pub tracks: Vec<TrackInfo>,
    pub mic_on: bool,
    pub cam_on: bool,
    pub deafened: bool,
    /// How good they say their connection is, from 1 (poor) to 4 (excellent). 0 is unknown.
    pub quality: u8,
    /// Peers whose shared screen they have open.
    pub watching: Vec<String>,
    /// Their connection dropped and they may still come back.
    pub reconnecting: bool,
}

impl Room {
    pub fn has_user(&self, user_id: u64) -> bool {
        self.peers.values().any(|p| p.user_id == user_id)
    }

    /// Send a message to everyone in the room, optionally skipping one peer.
    pub fn broadcast(&self, msg: &str, except: Option<&str>) {
        for (id, peer) in &self.peers {
            if Some(id.as_str()) != except {
                peer.send(msg.to_string());
            }
        }
    }
}
