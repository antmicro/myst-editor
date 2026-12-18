use crate::keepalive::{Due, Keepalive};
use crate::logger::{self, LogEvent, RawMessage};
use crate::protocol::{Author, MessageType};
use crate::room::{Room, RoomEvent};
use axum::body::Bytes;
use axum::extract::ws::{self, WebSocket};
use std::collections::HashSet;
use std::convert::Infallible;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};
use tokio::sync::broadcast;
use tokio::sync::broadcast::error::RecvError;
use yrs::ClientID;
use yrs::sync::Message as YMessage;
use yrs::updates::decoder::Decode;

static NEXT_CONNECTION_ID: AtomicU32 = AtomicU32::new(1);

pub struct Connection {
    id: u32,
    room: Arc<Room>,
    socket: WebSocket,
    client_ids: HashSet<ClientID>, // to clear their cursors on disconnect
    username: String, // from the first awareness message that has one; empty until then
    keepalive: Keepalive,
}

impl Connection {
    pub fn new(room: Arc<Room>, socket: WebSocket) -> Self {
        let id = NEXT_CONNECTION_ID.fetch_add(1, Ordering::Relaxed);
        let connection = Connection {
            id,
            room,
            socket,
            client_ids: HashSet::new(),
            username: String::new(),
            keepalive: Keepalive::with_heartbeat(),
        };
        connection.log(LogEvent::NewConnection {
            msg: "New Connection",
            connection_id: id,
        });
        connection
    }

    // runs until the client disconnects, then cleans up.
    pub async fn run(mut self) {
        let mut events = self.room.subscribe();
        let Err(reason) = self.serve(&mut events).await; // serve only ever ends with an error
        drop(events); // unsubscribe first, so connections() doesn't count this one

        self.room.remove_clients(&self.client_ids);

        self.log(LogEvent::ConnectionTeardown {
            username: self.username.clone(),
            connection_id: self.id,
            users_left: self.room.connections(),
            reason,
        });
    }

    // the main loop
    async fn serve(
        &mut self,
        events: &mut broadcast::Receiver<RoomEvent>,
    ) -> Result<Infallible, String> {
        for bytes in self.room.sync_start() {
            self.send(bytes).await?;
        }

        loop {
            tokio::select! {
                biased;
                event = events.recv() => self.on_room_event(event).await,
                due = self.keepalive.next() => self.on_keepalive(due).await,
                incoming = self.socket.recv() => self.on_client_message(incoming).await,
            }?;
        }
    }

    // a ping (is the client still there?) or a heartbeat (the server still is).
    // `due` fails if the client didn't answer the previous ping.
    async fn on_keepalive(&mut self, due: Result<Due, String>) -> Result<(), String> {
        let msg = match due? {
            Due::Ping => ws::Message::Ping(Bytes::new()),
            Due::Heartbeat => {
                self.log(LogEvent::Heartbeat {
                    connection_id: self.id,
                });
                ws::Message::Binary(vec![MessageType::Heartbeat as u8].into())
            }
        };
        self.send_ws(msg).await
    }

    async fn on_client_message(
        &mut self,
        incoming: Option<Result<ws::Message, axum::Error>>,
    ) -> Result<(), String> {
        let Some(Ok(msg)) = incoming else {
            return Err("Close event".to_string());
        };
        self.keepalive.answered();
        let ws::Message::Binary(data) = msg else {
            return Ok(());
        };

        for bytes in self.handle_message(&data) {
            self.send(bytes).await?;
        }
        Ok(())
    }

    // an event from the room, every connection gets it
    async fn on_room_event(&mut self, event: Result<RoomEvent, RecvError>) -> Result<(), String> {
        match event.map_err(|e| format!("Room events: {e}"))? {
            RoomEvent::Message(bytes) => self.send(bytes).await,
            RoomEvent::RetainUsers(users) if !users.contains(&self.username) => {
                self.log(LogEvent::RemoveConnections {
                    msg: format!("Dropping connection with {}", self.username),
                });
                Err("User no longer has access".to_string())
            }
            RoomEvent::RetainUsers(_) => Ok(()),
            RoomEvent::Initialized(id) if id == self.id => {
                self.send(vec![MessageType::Initialized as u8]).await
            }
            RoomEvent::Initialized(_) => Ok(()),
        }
    }

    // sends a Yjs message, and logs it.
    async fn send(&mut self, bytes: Vec<u8>) -> Result<(), String> {
        let bytes = Bytes::from(bytes);
        let kind = bytes.first().copied().and_then(MessageType::from_repr);

        self.log(LogEvent::MessageSent {
            connection_id: self.id,
            kind,
            msg: Some(RawMessage(bytes.clone())),
        });
        self.send_ws(ws::Message::Binary(bytes)).await
    }

    async fn send_ws(&mut self, msg: ws::Message) -> Result<(), String> {
        self.socket
            .send(msg)
            .await
            .map_err(|e| format!("Failed to send: {e}"))
    }

    fn handle_message(&mut self, data: &Bytes) -> Vec<Vec<u8>> {
        if let Ok(YMessage::Awareness(update)) = YMessage::decode_v1(data) {
            self.client_ids.extend(update.clients.keys());
            if self.username.is_empty() {
                self.username = update
                    .clients
                    .values()
                    .find_map(|entry| username_from_state(&entry.json))
                    .unwrap_or_default();
            }
        }

        let Some(&msg_type) = data.first() else {
            return vec![];
        };
        let kind = MessageType::from_repr(msg_type);

        if kind == Some(MessageType::Initialize) {
            self.log(LogEvent::MessageReceived {
                kind: MessageType::Initialize,
                connection_id: self.id,
                msg: None,
            });
            self.room
                .initialize(&self.author(), &String::from_utf8_lossy(&data[1..]));
            return vec![];
        }

        if let Some(kind) = kind {
            self.log(LogEvent::MessageReceived {
                kind,
                connection_id: self.id,
                msg: Some(RawMessage(data.clone())),
            });
        }

        match self.room.apply(&self.author(), data) {
            Ok(replies) => replies,
            Err(e) => {
                self.log(LogEvent::Error {
                    connection_id: self.id,
                    msg: format!("failed to handle message type {msg_type}: {e}"),
                });
                vec![]
            }
        }
    }

    fn author(&self) -> Author {
        Author {
            connection_id: self.id,
            username: self.username.clone(),
        }
    }

    fn log(&self, event: LogEvent) {
        logger::log(self.room.name().to_string(), event);
    }
}

fn username_from_state(json: &str) -> Option<String> {
    let state: serde_json::Value = serde_json::from_str(json).ok()?;
    state["user"]["name"].as_str().map(String::from)
}
