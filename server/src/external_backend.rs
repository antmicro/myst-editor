// Sends documents tagged with the editor's `externalBackendTag` to an external backend over one
// WebSocket, whole, after their edits pause. After every (re)connect all open tagged documents
// are sent again, so the backend may get the same document more than once.
//
// Built with `--features external-backend`, enabled at runtime by EXTERNAL_BACKEND_URL.

use crate::metrics;
use crate::room::{Room, TextAndTag};
use futures_util::stream::SplitSink;
use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use std::collections::HashMap;
use std::convert::Infallible;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
use tokio::net::TcpStream;
use tokio::sync::{Notify, watch};
use tokio::time::{sleep, timeout};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

const TAG_KEY: &str = "externalBackendTag";

const DEBOUNCE: Duration = Duration::from_millis(500);
const RECONNECT_DELAY: Duration = Duration::from_secs(1);

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
type Sink = SplitSink<Socket, Message>;

struct Connected;

impl Connected {
    fn new() -> Self {
        metrics::EXTERNAL_BACKEND_CONNECTED.add(1, &[]);
        Connected
    }
}

impl Drop for Connected {
    fn drop(&mut self) {
        metrics::EXTERNAL_BACKEND_CONNECTED.add(-1, &[]);
    }
}

pub struct ExternalBackend {
    url: String,
    rooms: Mutex<HashMap<String, Weak<Room>>>, // to send them all again on reconnect
    outbox: Outbox,
}

// all unsent documents
#[derive(Default)]
struct Outbox {
    documents: Mutex<HashMap<String, Document>>, // by room
    ready: Notify,
}

// one JSON text frame to the backend
#[derive(Serialize)]
struct Document {
    room: String,
    tag: String,
    text: String,
}

impl ExternalBackend {
    pub fn from_env() -> Option<Arc<Self>> {
        let url = std::env::var("EXTERNAL_BACKEND_URL")
            .ok()
            .filter(|url| !url.is_empty())?;
        println!("Sending documents tagged for the external backend to {url}");
        Some(Self::start(url))
    }

    fn start(url: String) -> Arc<Self> {
        let backend = Arc::new(ExternalBackend {
            url,
            rooms: Mutex::default(),
            outbox: Outbox::default(),
        });
        tokio::spawn(backend.clone().connection());
        backend
    }

    // documents waiting to be sent, for metrics. None if the lock is poisoned
    // (a callback must not panic, so that export is skipped instead).
    pub fn outbox_len(&self) -> Option<usize> {
        self.outbox
            .documents
            .lock()
            .ok()
            .map(|documents| documents.len())
    }

    pub fn watch(self: &Arc<Self>, room: &Arc<Room>) {
        // when the room is dropped, so is `changed`, and the debounce task ends
        let (changed, mut changes) = watch::channel(());
        changes.mark_changed(); // send what was loaded from disk
        room.on_change("external-backend", move || {
            changed.send_replace(()); // runs inside a transaction: only wake the task
        });
        self.rooms
            .lock()
            .unwrap()
            .insert(room.name().to_string(), Arc::downgrade(room));
        tokio::spawn(self.clone().debounce(Arc::downgrade(room), changes));
    }

    async fn debounce(self: Arc<Self>, room: Weak<Room>, mut changes: watch::Receiver<()>) {
        while changes.changed().await.is_ok() {
            // held until the edit is in the outbox, even if the room closes meanwhile
            let Some(room) = room.upgrade() else {
                return;
            };
            while matches!(timeout(DEBOUNCE, changes.changed()).await, Ok(Ok(()))) {}
            self.put(&room);
        }
    }

    fn put(&self, room: &Room) {
        let TextAndTag { text, tag } = room.text_and_tag(TAG_KEY);
        let Some(tag) = tag else {
            return;
        };
        self.outbox.put(Document {
            room: room.name().to_string(),
            tag,
            text,
        });
    }

    // the backend may have missed some documents, or restarted and lost them all
    fn put_all(&self) {
        let rooms: Vec<Arc<Room>> = {
            let mut rooms = self.rooms.lock().unwrap();
            rooms.retain(|_, room| room.strong_count() > 0);
            rooms.values().filter_map(Weak::upgrade).collect()
        };
        for room in rooms {
            self.put(&room);
        }
    }

    async fn connection(self: Arc<Self>) {
        loop {
            match tokio_tungstenite::connect_async(self.url.as_str()).await {
                Ok((socket, _response)) => {
                    println!("Connected to the external backend {}", self.url);
                    let connected = Connected::new();
                    self.put_all();
                    let Err(reason) = self.serve(socket).await;
                    drop(connected);
                    metrics::EXTERNAL_BACKEND_DISCONNECTS.add(1, &[]);
                    eprintln!("Disconnected from the external backend: {reason}");
                }
                Err(e) => {
                    metrics::EXTERNAL_BACKEND_CONNECT_FAILURES.add(1, &[]);
                    eprintln!(
                        "Failed to connect to the external backend {}: {e}",
                        self.url
                    )
                }
            }
            sleep(RECONNECT_DELAY).await;
        }
    }

    // the backend sends nothing: reading only notices it closing the connection
    async fn serve(&self, socket: Socket) -> Result<Infallible, String> {
        let (mut sink, mut stream) = socket.split();
        loop {
            tokio::select! {
                _ = self.outbox.ready.notified() => self.send_outbox(&mut sink).await?,
                incoming = stream.next() => match incoming {
                    None => return Err("closed by the backend".to_string()),
                    Some(Err(e)) => return Err(e.to_string()),
                    Some(Ok(_)) => {}
                },
            }
        }
    }

    // a document lost to a failed send goes out again through `put_all`, if its room is still open
    async fn send_outbox(&self, sink: &mut Sink) -> Result<(), String> {
        for document in self.outbox.take() {
            let json = serde_json::to_string(&document).expect("strings always serialize");
            sink.send(Message::text(json))
                .await
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }
}

impl Outbox {
    fn put(&self, document: Document) {
        let mut documents = self.documents.lock().unwrap();
        documents.insert(document.room.clone(), document);
        self.ready.notify_one();
    }

    fn take(&self) -> Vec<Document> {
        self.documents
            .lock()
            .unwrap()
            .drain()
            .map(|(_room, document)| document)
            .collect()
    }
}
