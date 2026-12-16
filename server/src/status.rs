use crate::metrics;
use crate::persistence::Persistence;
use crate::room::{DOC_META, DOC_TEXT};
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use tokio::sync::broadcast;
use yrs::{Any, Doc, Map, MapRef, Observable, Out, Transact};

const REVIEWS: &str = "reviews";
const TEXT: &str = "text";

const META_KEY: &str = "docsWithChanges";
const BUFFER_CAPACITY: usize = 16;

// document name → its tags, already in the shape the frontend and y-leveldb's meta use:
// {"repositories/r/main/abc/a.md": {"reviews": true, "text": true}}
type DocTags = BTreeMap<String, BTreeMap<String, bool>>;

pub struct Statuses {
    persistence: Option<Arc<Persistence>>,
    repos: RwLock<HashMap<String, Arc<RepoStatuses>>>, // by prefix, loaded on first use
}

struct RepoStatuses {
    docs: Mutex<DocTags>,
    sender: broadcast::Sender<String>, // the repo's whole list as JSON, after every change
}

impl Statuses {
    pub fn new(persistence: Option<Arc<Persistence>>) -> Self {
        Statuses {
            persistence,
            repos: RwLock::new(HashMap::new()),
        }
    }

    pub fn mark(&self, doc: &str, tag: &str) {
        self.update(doc, |tags| tags.insert(tag.to_string(), true).is_none());
    }

    pub fn unmark(&self, doc: &str, tag: &str) {
        self.update(doc, |tags| tags.remove(tag).is_some());
    }

    // removes every tag of a document, e.g. after it was committed.
    pub fn clear(&self, doc: &str) {
        self.update(doc, |tags| !std::mem::take(tags).is_empty());
    }

    // the repo's list as JSON right now, and a receiver for every later version of it.
    pub fn subscribe(&self, prefix: &str) -> (String, broadcast::Receiver<String>) {
        let repo = self.repo(prefix);
        let docs = repo.docs.lock().unwrap(); // held, so no change slips in between the two
        (to_json(&docs), repo.sender.subscribe())
    }

    // runs `change` on the document's tags; if it returns true, saves and broadcasts the list.
    fn update(&self, doc: &str, change: impl FnOnce(&mut BTreeMap<String, bool>) -> bool) {
        let Some(prefix) = prefix_of(doc) else {
            return;
        };
        let repo = self.repo(prefix);
        let mut docs = repo.docs.lock().unwrap();

        let tags = docs.entry(doc.to_string()).or_default();
        let changed = change(tags);
        if tags.is_empty() {
            docs.remove(doc);
        }
        if !changed {
            return;
        }

        let json = to_json(&docs);
        if let Some(persistence) = &self.persistence {
            // the same JSON, as a lib0 value: how y-leveldb's setMeta stores it
            let stored = Any::from_json(&json).expect("our own JSON is valid");
            if let Err(e) = persistence.set_meta(prefix, META_KEY, &stored) {
                metrics::persistence_error(metrics::Operation::Meta);
                eprintln!("[{prefix}] failed to store {META_KEY}: {e:?}");
            }
        }
        let _ = repo.sender.send(json); // nobody listening is fine
    }

    fn repo(&self, prefix: &str) -> Arc<RepoStatuses> {
        {
            let repos = self.repos.read().unwrap();
            if let Some(repo) = repos.get(prefix) {
                return repo.clone();
            }
        }

        let docs = self
            .persistence
            .as_ref()
            .and_then(|persistence| persistence.get_meta(prefix, META_KEY))
            .and_then(|stored| from_any(prefix, &stored))
            .unwrap_or_default();
        let repo = Arc::new(RepoStatuses {
            docs: Mutex::new(docs),
            sender: broadcast::channel(BUFFER_CAPACITY).0,
        });

        let mut repos = self.repos.write().unwrap();
        repos.entry(prefix.to_string()).or_insert(repo).clone()
    }
}

// a document's repo: its name up to the second '/', like the JS server's getPrefix.
// "repositories/r/main/abc/a.md" → "repositories/r"
pub fn prefix_of(doc: &str) -> Option<&str> {
    let first = doc.find('/')?;
    Some(match doc[first + 1..].find('/') {
        Some(second) => &doc[..first + 1 + second],
        None => doc,
    })
}

fn to_json(docs: &DocTags) -> String {
    serde_json::to_string(docs).expect("string keys and bools always serialize")
}

// the stored list, or None (logged) if it isn't the expected shape.
fn from_any(prefix: &str, stored: &Any) -> Option<DocTags> {
    let value = serde_json::to_value(stored).ok()?;
    serde_json::from_value(value)
        .inspect_err(|e| eprintln!("[{prefix}] ignoring stored {META_KEY}: {e}"))
        .ok()
}

// decides which edits of a document count as changes, and marks them in `Statuses`, like the JS server:
// - reviews (map "live-reviews"): marked while there are any
// - text ("codemirror"):          marked on every edit, except the seed (meta "initial" = true)
//
// after the seed, "initial" has to become false so later edits count. Observers can't edit
// the document, so the observer only notes it, and the room calls `finish_seed` afterwards.

pub struct StatusTracker {
    seeded: Arc<AtomicBool>, // the seed was just seen: "initial" must be set to false
}

impl StatusTracker {
    pub fn watch(doc: &Doc, name: &str, statuses: &Arc<Statuses>) -> Self {
        watch_map(
            &doc.get_or_insert_map("live-reviews"),
            name,
            statuses,
            REVIEWS,
        );

        let seeded = Arc::new(AtomicBool::new(false));
        let meta = doc.get_or_insert_map(DOC_META);
        let text = doc.get_or_insert_text(DOC_TEXT);
        let (name, statuses, seen) = (name.to_string(), statuses.clone(), seeded.clone());
        text.observe("status", move |txn, _event| {
            match meta.get(txn, "initial") {
                Some(Out::Any(Any::Bool(true))) => seen.store(true, Ordering::Relaxed), // the seed
                Some(Out::Any(Any::Bool(false))) => statuses.mark(&name, TEXT),
                _ => {} // never initialized: not tracked
            }
        });

        StatusTracker { seeded }
    }

    // call when a transaction is over: if it was the seed, sets "initial" to false.
    pub fn finish_seed(&self, doc: &Doc) {
        if self.seeded.swap(false, Ordering::Relaxed) {
            let meta = doc.get_or_insert_map(DOC_META);
            meta.insert(&mut doc.transact_mut(), "initial", false);
        }
    }
}

// the document has `tag` while `map` isn't empty.
fn watch_map(map: &MapRef, name: &str, statuses: &Arc<Statuses>, tag: &'static str) {
    let (watched, name, statuses) = (map.clone(), name.to_string(), statuses.clone());
    map.observe("status", move |txn, _event| {
        if watched.len(txn) > 0 {
            statuses.mark(&name, tag);
        } else {
            statuses.unmark(&name, tag);
        }
    });
}
