use crate::metrics;
use db_key::Key;
use leveldb::batch::{Batch, Writebatch};
use leveldb::database::Database;
use leveldb::iterator::{Iterable, LevelDBIterator};
use leveldb::kv::KV;
use leveldb::options::{Options, ReadOptions, WriteOptions};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};
use yrs::encoding::read::Cursor;
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{Any, Doc, ReadTxn, StateVector, Transact, Update};

// a document with more stored updates than this is merged into one update when it's loaded
const PREFERRED_TRIM_SIZE: usize = 500;

pub struct Persistence {
    db: Database<ByteKey>,
}

impl Persistence {
    // opens the database in YPERSISTENCE or none when it isn't set
    pub fn from_env() -> Option<Arc<Self>> {
        let dir = std::env::var_os("YPERSISTENCE")?;
        println!("Persisting documents to {dir:?}");
        let persistence =
            Persistence::open(Path::new(&dir)).expect("failed to open the YPERSISTENCE database");
        Some(Arc::new(persistence))
    }

    // loads the stored document into `doc`, then saves every later change to it.
    // returns how many stored updates were loaded.
    pub fn bind(self: &Arc<Self>, name: &str, doc: &Doc) -> usize {
        let updates = self.load(name);
        apply_stored(doc, updates.iter().map(|(_, update)| update));
        let mut last_clock = updates.last().map(|(clock, _)| *clock);

        if updates.len() > PREFERRED_TRIM_SIZE {
            let clocks: Vec<u32> = updates.iter().map(|(clock, _)| *clock).collect();
            match self.compact(name, doc, &clocks) {
                Ok(clock) => {
                    last_clock = Some(clock);
                    metrics::COMPACTIONS.add(1, &[]);
                }
                Err(e) => {
                    metrics::persistence_error(metrics::Operation::Compact);
                    eprintln!(
                        "[{name}] failed to compact {} updates: {e:?}",
                        updates.len()
                    )
                }
            }
        }

        // save every change, numbered after what's already stored
        let next_clock = AtomicU32::new(last_clock.map_or(0, |clock| clock + 1));
        let persistence = self.clone();
        let name = name.to_string();
        doc.observe_update_v1("persist", move |txn, event| {
            let clock = next_clock.fetch_add(1, Ordering::Relaxed);
            // the first update of a new document also writes its state vector,
            let state_vector = (clock == 0).then(|| txn.state_vector().encode_v1());
            if let Err(e) =
                persistence.store_update(&name, clock, &event.update, state_vector.as_deref())
            {
                metrics::persistence_error(metrics::Operation::Store);
                eprintln!("[{name}] failed to store update {clock}: {e:?}");
            }
        })
        .unwrap();

        updates.len()
    }

    pub fn open(dir: &Path) -> Result<Self, leveldb::error::Error> {
        let mut options = Options::new();
        options.create_if_missing = true;
        Ok(Persistence {
            db: Database::open(dir, options)?,
        })
    }

    // all stored updates of a document with their clocks, oldest first.
    pub fn load(&self, doc: &str) -> Vec<(u32, Vec<u8>)> {
        let prefix = update_prefix(doc);
        let mut updates = Vec::new();

        let mut it = self.db.iter(ReadOptions::new()).from(&prefix);
        while it.advance() {
            let (key, value) = it.entry();
            if !key.0.starts_with(&prefix.0) {
                break;
            }
            match clock_from_key(&key.0) {
                Some(clock) => updates.push((clock, value)),
                None => eprintln!("[{doc}] skipping an update key without a clock"),
            }
        }
        updates
    }

    // stores one update under clock.
    pub fn store_update(
        &self,
        doc: &str,
        clock: u32,
        update: &[u8],
        state_vector: Option<&[u8]>,
    ) -> Result<(), leveldb::error::Error> {
        let mut batch = Writebatch::new();
        if let Some(state_vector) = state_vector {
            batch.put(
                state_vector_key(doc),
                &state_vector_value(clock, state_vector),
            );
        }
        batch.put(update_key(doc, clock), update);
        self.db.write(WriteOptions::new(), &batch)
    }

    // replaces the stored updates (`clocks`) with one update holding the whole document
    fn compact(&self, name: &str, doc: &Doc, clocks: &[u32]) -> Result<u32, leveldb::error::Error> {
        let txn = doc.transact();
        let update = txn.encode_state_as_update_v1(&StateVector::default());
        let state_vector = txn.state_vector().encode_v1();
        let clock = clocks.last().map_or(0, |last| last + 1);

        let mut batch = Writebatch::new();
        for &old in clocks {
            batch.delete(update_key(name, old));
        }
        batch.put(update_key(name, clock), &update);
        batch.put(
            state_vector_key(name),
            &state_vector_value(clock, &state_vector),
        );
        self.db.write(WriteOptions::new(), &batch)?;
        Ok(clock)
    }

    // a value stored next to a document, like y-leveldb's getMeta. None when there's none.
    pub fn get_meta(&self, doc: &str, key: &str) -> Option<Any> {
        let bytes = match self.db.get(ReadOptions::new(), meta_key(doc, key)) {
            Ok(bytes) => bytes?,
            Err(e) => {
                eprintln!("[{doc}] failed to read meta '{key}': {e:?}");
                return None;
            }
        };
        match Any::decode(&mut Cursor::new(&bytes)) {
            Ok(value) => Some(value),
            Err(e) => {
                eprintln!("[{doc}] failed to decode meta '{key}': {e}");
                None
            }
        }
    }

    // stores a value next to a document, like y-leveldb's setMeta.
    pub fn set_meta(&self, doc: &str, key: &str, value: &Any) -> Result<(), leveldb::error::Error> {
        let mut bytes = Vec::new();
        value.encode(&mut bytes);
        self.db.put(WriteOptions::new(), meta_key(doc, key), &bytes)
    }
}

fn update_prefix(doc: &str) -> ByteKey {
    KeyBuilder::new().str("v1").str(doc).str("update").build()
}

fn update_key(doc: &str, clock: u32) -> ByteKey {
    KeyBuilder::new()
        .str("v1")
        .str(doc)
        .str("update")
        .num(clock)
        .build()
}

fn state_vector_key(doc: &str) -> ByteKey {
    KeyBuilder::new().str("v1_sv").str(doc).build()
}

fn meta_key(doc: &str, key: &str) -> ByteKey {
    KeyBuilder::new()
        .str("v1")
        .str(doc)
        .str("meta")
        .str(key)
        .build()
}

fn state_vector_value(clock: u32, state_vector: &[u8]) -> Vec<u8> {
    let mut value = Vec::new();
    write_var_uint(&mut value, clock as u64);
    write_var_uint(&mut value, state_vector.len() as u64);
    value.extend_from_slice(state_vector);
    value
}

// applies stored updates to a fresh document, in one transaction.
// one transaction per update: a transaction squashes its new items when it ends,
// and in yrs that takes quadratic time in the number of items, so one big transaction is slow.
fn apply_stored<'a>(doc: &Doc, updates: impl Iterator<Item = &'a Vec<u8>>) {
    for update in updates {
        match Update::decode_v1(update) {
            Ok(update) => {
                if let Err(e) = doc.transact_mut().apply_update(update) {
                    eprintln!("failed to apply stored update: {e}");
                }
            }
            Err(e) => eprintln!("failed to decode stored update: {e}"),
        }
    }
}

// the clock is the last part of an update key: 0x01 + 4 bytes big-endian.
fn clock_from_key(key: &[u8]) -> Option<u32> {
    let (_, last) = key.split_last_chunk::<5>()?;
    if last[0] != 0x01 {
        return None;
    }
    Some(u32::from_be_bytes([last[1], last[2], last[3], last[4]]))
}

// builds keys in y-leveldb's format.
struct KeyBuilder(Vec<u8>);

impl KeyBuilder {
    fn new() -> Self {
        KeyBuilder(Vec::new())
    }

    fn str(mut self, s: &str) -> Self {
        self.0.push(0x00);
        write_var_uint(&mut self.0, s.len() as u64);
        self.0.extend_from_slice(s.as_bytes());
        self
    }

    fn num(mut self, n: u32) -> Self {
        self.0.push(0x01);
        self.0.extend_from_slice(&n.to_be_bytes());
        self
    }

    fn build(self) -> ByteKey {
        ByteKey(self.0)
    }
}

// lib0's variable-length integer: 7 bits per byte, high bit = "more bytes follow".
fn write_var_uint(buf: &mut Vec<u8>, mut n: u64) {
    while n >= 0x80 {
        buf.push((n as u8 & 0x7f) | 0x80);
        n >>= 7;
    }
    buf.push(n as u8);
}

// leveldb keys are raw bytes; db_key only ships an impl for i32.
pub struct ByteKey(Vec<u8>);

impl Key for ByteKey {
    fn from_u8(key: &[u8]) -> Self {
        ByteKey(key.to_vec())
    }
    fn as_slice<T, F: Fn(&[u8]) -> T>(&self, f: F) -> T {
        f(&self.0)
    }
}
