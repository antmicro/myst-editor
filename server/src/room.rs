use crate::logger::{self, LogEvent};
use crate::persistence::Persistence;
use crate::protocol::{Author, FromConnection};
use crate::status::StatusTracker;
use crate::status::Statuses;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use tokio::sync::broadcast;
use yrs::ClientID;
use yrs::sync::{Awareness, Error as SyncError, Message as YMessage, Protocol, SyncMessage};
use yrs::types::Delta;
use yrs::updates::encoder::Encode;
use yrs::{Doc, Map, Observable, ReadTxn, Text, Transact, TransactionMut};

const BUFFER_CAPACITY: usize = 1024;

// what a room tells all its connections
#[derive(Clone)]
pub enum RoomEvent {
    Message(Vec<u8>),                  // a Yjs message to send to the client
    RetainUsers(Arc<HashSet<String>>), // only these users may stay, see retain_users
    Initialized(u32), // the connection with this id may show the document, see initialize
}

pub const DOC_TEXT: &str = "codemirror"; // the document's text
pub const DOC_META: &str = "meta"; // facts about the document

#[cfg(feature = "external-backend")]
pub struct TextAndTag {
    pub text: String,
    pub tag: Option<String>,
}

pub struct Room {
    name: String,
    awareness: Mutex<Awareness>,
    sender: broadcast::Sender<RoomEvent>,
    tracker: StatusTracker, // marks changed documents for the `?status` socket
}

impl Room {
    pub fn new(
        name: String,
        persistence: Option<Arc<Persistence>>,
        statuses: &Arc<Statuses>,
    ) -> Arc<Self> {
        let (sender, _) = broadcast::channel(BUFFER_CAPACITY);
        let mut awareness = Awareness::new(Doc::new());

        // load the stored document first, so loading isn't logged as an edit
        let msg = match &persistence {
            Some(persistence) => {
                let loaded = persistence.bind(&name, awareness.doc());
                format!("Loaded document '{name}' ({loaded} updates)")
            }
            None => format!("Persistence is disabled: creating a new document '{name}'"),
        };
        logger::log(name.clone(), LogEvent::RoomCreated { msg });

        let tracker = StatusTracker::watch(awareness.doc(), &name, statuses);

        // log every change to the text
        let room_name = name.clone();
        let text = awareness.doc().get_or_insert_text(DOC_TEXT);
        text.observe("log", move |txn, event| {
            let author = txn.origin().and_then(Author::from_origin);
            let changes = text_changes(txn, event.delta(txn));
            logger::log(room_name.clone(), LogEvent::DocUpdate { author, changes });
        });

        // document changes
        let tx = sender.clone();
        awareness
            .doc()
            .observe_update_v1("broadcast", move |_txn, event| {
                let msg = YMessage::Sync(SyncMessage::Update(event.update.clone())).encode_v1();
                let _ = tx.send(RoomEvent::Message(msg));
            })
            .unwrap();

        // who is in room, where their curosr is
        let tx = sender.clone();
        awareness.on_update("broadcast", move |awareness, event, _origin| {
            if let Ok(update) = awareness.update_with_clients(event.all_changes()) {
                let _ = tx.send(RoomEvent::Message(YMessage::Awareness(update).encode_v1()));
            }
        });

        Arc::new(Room {
            name,
            awareness: Mutex::new(awareness),
            sender,
            tracker,
        })
    }

    // close every connection whose user isn't in `users`.
    pub fn retain_users(&self, users: HashSet<String>) {
        let _ = self.sender.send(RoomEvent::RetainUsers(Arc::new(users))); // no connections: nobody to close
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    // start receiving everything broadcast in this room.
    pub fn subscribe(&self) -> broadcast::Receiver<RoomEvent> {
        self.sender.subscribe()
    }

    // how many connections are subscribed right now.
    pub fn connections(&self) -> usize {
        self.sender.receiver_count()
    }

    // first messages for a new connection: our state vector and who is here.
    pub fn sync_start(&self) -> Vec<Vec<u8>> {
        let awareness = self.awareness.lock().unwrap();
        let sv = awareness.doc().transact().state_vector();

        let mut messages = vec![YMessage::Sync(SyncMessage::SyncStep1(sv)).encode_v1()];
        if awareness.iter().count() > 0 {
            if let Ok(update) = awareness.update() {
                messages.push(YMessage::Awareness(update).encode_v1());
            }
        }
        messages
    }

    // seed the document with the file's text, once. Then tell the connection it may show the
    // document: through the room's channel, so "initialized" arrives after the seeded text.
    pub fn initialize(&self, author: &Author, text: &str) {
        let awareness = self.awareness.lock().unwrap();
        let doc = awareness.doc();
        let origin = author.to_origin();

        let ytext = doc.get_or_insert_text(DOC_TEXT);
        let meta = doc.get_or_insert_map(DOC_META);

        {
            let mut txn = doc.transact_mut_with(origin);
            if !meta.contains_key(&txn, "initial") {
                let seed = ytext.len(&txn) == 0 && !text.is_empty();
                meta.insert(&mut txn, "initial", seed);
                if seed {
                    ytext.insert(&mut txn, 0, text);
                }
            }
        } // the transaction ends here: the seeded text is in the channel now
        self.tracker.finish_seed(doc);

        let _ = self
            .sender
            .send(RoomEvent::Initialized(author.connection_id));
    }

    // apply a Yjs message (sync or awareness) from a connection. Returns replies.
    pub fn apply(&self, author: &Author, data: &[u8]) -> Result<Vec<Vec<u8>>, SyncError> {
        let mut awareness = self.awareness.lock().unwrap();
        let replies = FromConnection(author.to_origin()).handle(&mut awareness, data);
        self.tracker.finish_seed(awareness.doc());
        Ok(replies?.into_iter().map(|m| m.encode_v1()).collect())
    }

    #[cfg(feature = "external-backend")]
    pub fn on_change(&self, key: &'static str, f: impl Fn() + Send + Sync + 'static) {
        let f = Arc::new(f);
        let awareness = self.awareness.lock().unwrap();
        let doc = awareness.doc();
        let on_text = f.clone();
        doc.get_or_insert_text(DOC_TEXT)
            .observe(key, move |_txn, _event| on_text());
        doc.get_or_insert_map(DOC_META)
            .observe(key, move |_txn, _event| f());
    }

    #[cfg(feature = "external-backend")]
    pub fn text_and_tag(&self, key: &str) -> TextAndTag {
        use yrs::{Any, GetString, Out};
        let awareness = self.awareness.lock().unwrap();
        let doc = awareness.doc();

        let meta = doc.get_or_insert_map(DOC_META);
        let text = doc.get_or_insert_text(DOC_TEXT);
        let txn = doc.transact();
        let tag = match meta.get(&txn, key) {
            Some(Out::Any(Any::String(tag))) if !tag.is_empty() => Some(tag.to_string()),
            _ => None,
        };
        TextAndTag {
            text: text.get_string(&txn),
            tag,
        }
    }

    // remove these clients' cursors, so they don't stay as ghosts.
    pub fn remove_clients(&self, client_ids: &HashSet<ClientID>) {
        let mut awareness = self.awareness.lock().unwrap();
        for &id in client_ids {
            awareness.remove_state(id);
        }
    }
}

fn text_changes(txn: &TransactionMut, delta: &[Delta]) -> Vec<Value> {
    let mut at = 0;
    let mut changes = Vec::new();
    for d in delta {
        match d {
            Delta::Retain(len, _) => at += len,
            Delta::Deleted(len) => changes.push(json!({ "at": at, "delete": len })),
            Delta::Inserted(value, _) => {
                let text = value.clone().to_string(txn);
                let len = text.len() as u32;
                changes.push(json!({ "at": at, "insert": logger::truncate(text) }));
                at += len;
            }
        }
    }
    changes
}
