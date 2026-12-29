use crate::keepalive::{Due, Keepalive};
use crate::logger::{self, LogEvent, RawMessage};
use crate::metrics;
use crate::protocol::{Author, MessageType};
use crate::room::{Room, RoomEvent};
use axum::body::Bytes;
use axum::extract::ws::{self, WebSocket};
use opentelemetry::KeyValue;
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

struct Counted;

impl Counted {
    fn new() -> Self {
        metrics::CONNECTIONS.add(1, &[]);
        Counted
    }
}

impl Drop for Counted {
    fn drop(&mut self) {
        metrics::CONNECTIONS.add(-1, &[]);
    }
}

#[derive(Clone, Copy, strum::IntoStaticStr, strum::EnumIter)]
#[strum(serialize_all = "snake_case")]
pub enum Reason {
    Close,         // the client closed the connection
    ReceiveFailed, // the socket broke: a reset, or a protocol error
    Timeout,       // the client didn't answer a ping
    SendFailed,
    Lagged,     // too slow to keep up with the room
    RoomClosed, // the room's event channel is gone
    AccessRemoved,
}

impl Reason {
    pub fn label(self) -> &'static str {
        self.into()
    }
}

struct Closed {
    reason: Reason,
    log: String,
}

fn closed(reason: Reason, log: impl ToString) -> Closed {
    Closed {
        reason,
        log: log.to_string(),
    }
}

pub struct Connection {
    id: u32,
    room: Arc<Room>,
    socket: WebSocket,
    client_ids: HashSet<ClientID>, // to clear their cursors on disconnect
    username: String, // from the first awareness message that has one; empty until then
    keepalive: Keepalive,
    _counted: Counted, // keeps this connection in signal.connections until it's dropped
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
            _counted: Counted::new(),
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
        let Err(closed) = self.serve(&mut events).await; // serve only ever ends with an error
        drop(events); // unsubscribe first, so connections() doesn't count this one

        self.room.remove_clients(&self.client_ids);
        metrics::DISCONNECTS.add(1, &[KeyValue::new("reason", closed.reason.label())]);

        self.log(LogEvent::ConnectionTeardown {
            username: self.username.clone(),
            connection_id: self.id,
            users_left: self.room.connections(),
            reason: closed.log,
        });
    }

    // the main loop
    async fn serve(
        &mut self,
        events: &mut broadcast::Receiver<RoomEvent>,
    ) -> Result<Infallible, Closed> {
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
    async fn on_keepalive(&mut self, due: Result<Due, String>) -> Result<(), Closed> {
        match due.map_err(|msg| closed(Reason::Timeout, msg))? {
            Due::Ping => self.send_ws(ws::Message::Ping(Bytes::new())).await,
            Due::Heartbeat(due_at) => {
                metrics::HEARTBEAT_DELAY.record(due_at.elapsed().as_secs_f64(), &[]);
                self.log(LogEvent::Heartbeat {
                    connection_id: self.id,
                });
                let msg = ws::Message::Binary(vec![MessageType::Heartbeat as u8].into());
                self.send_ws(msg).await
            }
        }
    }

    async fn on_client_message(
        &mut self,
        incoming: Option<Result<ws::Message, axum::Error>>,
    ) -> Result<(), Closed> {
        let msg = match incoming {
            Some(Ok(msg)) => msg,
            Some(Err(e)) => {
                return Err(closed(
                    Reason::ReceiveFailed,
                    format!("Failed to receive: {e}"),
                ));
            }
            None => return Err(closed(Reason::Close, "Close event")),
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
    async fn on_room_event(&mut self, event: Result<RoomEvent, RecvError>) -> Result<(), Closed> {
        match event.map_err(|e| match e {
            RecvError::Lagged(_) => closed(Reason::Lagged, format!("Room events: {e}")),
            RecvError::Closed => closed(Reason::RoomClosed, format!("Room events: {e}")),
        })? {
            RoomEvent::Message(bytes) => self.send(bytes).await,
            RoomEvent::RetainUsers(users) if !users.contains(&self.username) => {
                self.log(LogEvent::RemoveConnections {
                    msg: format!("Dropping connection with {}", self.username),
                });
                Err(closed(Reason::AccessRemoved, "User no longer has access"))
            }
            RoomEvent::RetainUsers(_) => Ok(()),
            RoomEvent::Initialized(id) if id == self.id => {
                self.send(vec![MessageType::Initialized as u8]).await
            }
            RoomEvent::Initialized(_) => Ok(()),
        }
    }

    // sends a Yjs message, and logs it.
    async fn send(&mut self, bytes: Vec<u8>) -> Result<(), Closed> {
        let bytes = Bytes::from(bytes);
        let kind = bytes.first().copied().and_then(MessageType::from_repr);
        let counted = metrics::message_type(bytes.first().copied());

        self.log(LogEvent::MessageSent {
            connection_id: self.id,
            kind,
            msg: Some(RawMessage(bytes.clone())),
        });
        self.send_ws(ws::Message::Binary(bytes)).await?;
        metrics::MESSAGES_SENT.add(1, &counted);
        Ok(())
    }

    async fn send_ws(&mut self, msg: ws::Message) -> Result<(), Closed> {
        self.socket
            .send(msg)
            .await
            .map_err(|e| closed(Reason::SendFailed, format!("Failed to send: {e}")))
    }

    fn handle_message(&mut self, data: &Bytes) -> Vec<Vec<u8>> {
        metrics::MESSAGES_RECEIVED.add(1, &metrics::message_type(data.first().copied()));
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
