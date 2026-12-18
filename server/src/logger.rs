use chrono::{DateTime, Utc};
use serde::Serialize;
use serde_json::{Map, Value, json};
use std::sync::mpsc;
use std::thread;

use crate::protocol::{Author, MessageType};
use axum::body::Bytes;
use serde::Serializer;
use std::collections::HashMap;
use std::collections::hash_map::Entry;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use yrs::Update;
use yrs::sync::{Message as YMessage, SyncMessage};
use yrs::updates::decoder::Decode;

const MAX_LOG_CHARS: usize = 1000;

enum LogLevel {
    Error,
    Info,
    Debug,
}

static LEVEL: LazyLock<LogLevel> = LazyLock::new(|| match std::env::var("LOG_LEVEL").as_deref() {
    Ok("error") => LogLevel::Error,
    Ok("debug") => LogLevel::Debug,
    _ => LogLevel::Info,
});

pub fn log(room: String, event: LogEvent) {
    let wanted = match *LEVEL {
        LogLevel::Error => event.is_error(),
        LogLevel::Info => event.is_error() || event.is_info(),
        LogLevel::Debug => true, // everything
    };
    if !wanted {
        return;
    }
    let entry = LogMessage {
        room,
        time: Utc::now(),
        event,
    };
    let _ = SENDER.send(entry);
}

pub struct RawMessage(pub Bytes);

impl Serialize for RawMessage {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        message_to_json(&self.0).serialize(serializer)
    }
}

struct LogMessage {
    room: String,
    time: DateTime<Utc>,
    event: LogEvent,
}
#[derive(Serialize)]
struct LogLine<'a> {
    time: String,
    #[serde(flatten)]
    event: &'a LogEvent,
}

fn write_logs(receiver: mpsc::Receiver<LogMessage>, dir: Option<PathBuf>) {
    let mut files: HashMap<String, File> = HashMap::new(); // files are open until last person leave

    for msg in receiver {
        let line = LogLine {
            time: msg.time.format("%Y-%m-%dT%H:%M:%S%.3f").to_string(),
            event: &msg.event,
        };
        let json = match serde_json::to_string(&line) {
            Ok(json) => json,
            Err(e) => {
                eprintln!("[{}] failed to serialize log event: {e}", msg.room);
                continue;
            }
        };

        match &dir {
            None => println!("{} {json}", msg.room),
            Some(dir) => {
                if let Err(e) = append_line(&mut files, dir, &msg.room, &json) {
                    eprintln!("[{}] failed to write log: {e}", msg.room);
                }

                // last person left the room so close its file
                if matches!(
                    msg.event,
                    LogEvent::ConnectionTeardown { users_left: 0, .. }
                ) {
                    files.remove(&msg.room);
                }
            }
        }
    }
}

static SENDER: LazyLock<mpsc::Sender<LogMessage>> = LazyLock::new(|| {
    let dir = std::env::var_os("LOGDIR").map(PathBuf::from);

    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || write_logs(receiver, dir));
    sender
});

fn append_line(
    files: &mut HashMap<String, File>,
    dir: &Path,
    room: &str,
    line: &str,
) -> io::Result<()> {
    let file = match files.entry(room.to_string()) {
        Entry::Occupied(entry) => entry.into_mut(),
        Entry::Vacant(entry) => {
            let path = log_path(dir, room)?;
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent)?;
            }
            let file = OpenOptions::new().create(true).append(true).open(path)?;
            entry.insert(file)
        }
    };
    writeln!(file, "{line}")
}

fn log_path(dir: &Path, room: &str) -> io::Result<PathBuf> {
    let mut path = dir.to_path_buf();
    for part in room.split('/') {
        match part {
            "" | "." => continue,
            ".." => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "Invalid Room name",
                ));
            }
            part => path.push(part),
        }
    }
    if path == dir {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Empty room name",
        ));
    }

    let mut path = path.into_os_string();
    path.push(".log");
    Ok(PathBuf::from(path))
}

#[derive(Serialize)]
#[serde(
    tag = "event",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum LogEvent {
    #[serde(rename = "connection-setup")]
    NewConnection {
        msg: &'static str,
        connection_id: u32,
    },

    #[serde(rename = "connection-setup")]
    RoomCreated {
        msg: String,
    },

    ConnectionTeardown {
        username: String,
        connection_id: u32,
        users_left: usize,
        reason: String,
    },

    #[serde(rename = "ws-message-recv")]
    MessageReceived {
        #[serde(rename = "type")]
        kind: MessageType,
        connection_id: u32,
        #[serde(skip_serializing_if = "Option::is_none")]
        msg: Option<RawMessage>,
    },

    #[serde(rename = "ws-message-send")]
    MessageSent {
        connection_id: u32,
        #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
        kind: Option<MessageType>,
        #[serde(skip_serializing_if = "Option::is_none")]
        msg: Option<RawMessage>,
    },
    DocUpdate {
        #[serde(flatten)]
        author: Option<Author>, // can be none coz it could be and server itself
        changes: Vec<Value>,
    },

    Error {
        connection_id: u32,
        msg: String,
    },

    RemoveConnections {
        msg: String,
    },

    Heartbeat {
        connection_id: u32,
    },
}

impl LogEvent {
    fn is_error(&self) -> bool {
        matches!(self, LogEvent::Error { .. })
    }

    fn is_info(&self) -> bool {
        match self {
            LogEvent::NewConnection { .. }
            | LogEvent::RoomCreated { .. }
            | LogEvent::ConnectionTeardown { .. }
            | LogEvent::DocUpdate { .. }
            | LogEvent::RemoveConnections { .. } => true,
            LogEvent::Error { .. } | LogEvent::Heartbeat { .. } => false,
            LogEvent::MessageReceived { kind, .. } => *kind != MessageType::Awareness,
            LogEvent::MessageSent { kind, .. } => *kind != Some(MessageType::Awareness),
        }
    }
}

fn message_to_json(bytes: &[u8]) -> Value {
    match YMessage::decode_v1(bytes) {
        // this one prdouces log that is actually pretty big and it is send with every cursor movement or keystroke
        Ok(YMessage::Awareness(update)) => {
            let states: Map<String, Value> = update
                .clients
                .iter()
                .map(|(id, entry)| {
                    let state = serde_json::from_str(&entry.json).unwrap_or(Value::Null);
                    (id.to_string(), state)
                })
                .collect();
            json!({ "awareness": states })
        }
        Ok(YMessage::Sync(SyncMessage::SyncStep1(sv))) => {
            json!({ "syncStep1": truncate(format!("{sv:?}")) })
        }
        Ok(YMessage::Sync(SyncMessage::SyncStep2(raw))) => {
            json!({ "syncStep2": describe_update(&raw) })
        }
        Ok(YMessage::Sync(SyncMessage::Update(raw))) => {
            json!({ "update": raw.len() })
        }

        other => json!({ "unknown": format!("{other:?}") }),
    }
}

fn describe_update(raw: &[u8]) -> Value {
    match Update::decode_v1(raw) {
        Ok(update) => Value::String(truncate(update.to_string())),
        Err(e) => json!({ "failedToDecode": e.to_string() }),
    }
}

pub fn truncate(text: String) -> String {
    match text.char_indices().nth(MAX_LOG_CHARS) {
        Some((cut, _)) => format!("{} ... <truncated>", &text[..cut]),
        None => text,
    }
}
