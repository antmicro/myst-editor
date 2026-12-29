// numbers about the server (open connections, messages), sent to an OpenTelemetry collector.
//
// the counters below always compile. Without the `metrics` feature they do nothing;
// with it, `init()` connects them to an OTLP exporter (gRPC, without TLS).
//
// settings come from the standard OTel environment variables, e.g.
//   OTEL_EXPORTER_OTLP_ENDPOINT=http://collector:4317   (default http://localhost:4317)
//   OTEL_METRIC_EXPORT_INTERVAL=5000                    (milliseconds, default 60000)
//   OTEL_RESOURCE_ATTRIBUTES=service.namespace=hrafn,deployment.environment=beta
//
// deployment.environment is required. The dashboard filters on that label, and a series
// without it never matches, so init() leaves metrics off when it is missing or empty.
//
// nothing here may tell which room or document a number belongs to: no names, paths, hashes
// or ids, not even ones only the server could map back. Only totals and counts across rooms.

use crate::Rooms;
use crate::connection::Reason;
use crate::protocol::MessageType;
use opentelemetry::metrics::{Counter, Histogram, Meter, UpDownCounter};
use opentelemetry::{KeyValue, global};
use std::sync::LazyLock;
use strum::IntoEnumIterator;

// created on first use, so `init()` must run before anything touches a counter,
// or that counter stays connected to the do-nothing provider.
static METER: LazyLock<Meter> = LazyLock::new(|| global::meter("signal-server"));

fn counter(name: &'static str, description: &'static str) -> Counter<u64> {
    METER
        .u64_counter(name)
        .with_description(description)
        .build()
}

fn up_down(name: &'static str, description: &'static str) -> UpDownCounter<i64> {
    METER
        .i64_up_down_counter(name)
        .with_description(description)
        .build()
}

// adds 1 while held and subtracts 1 when dropped, including on unwind
pub struct UpDownGuard {
    counter: &'static LazyLock<UpDownCounter<i64>>,
}

impl UpDownGuard {
    pub fn new(counter: &'static LazyLock<UpDownCounter<i64>>) -> Self {
        counter.add(1, &[]);
        Self { counter }
    }
}

impl Drop for UpDownGuard {
    fn drop(&mut self) {
        self.counter.add(-1, &[]);
    }
}

// durations in seconds. The default buckets are meant for milliseconds; these go from 1 ms to 10 s,
// with 0.5 s and 3 s for the heartbeat thresholds.
const SECONDS: [f64; 13] = [
    0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.0, 3.0, 5.0, 10.0,
];

fn seconds(name: &'static str, description: &'static str) -> Histogram<f64> {
    METER
        .f64_histogram(name)
        .with_description(description)
        .with_unit("s")
        .with_boundaries(SECONDS.to_vec())
        .build()
}

pub static CONNECTIONS: LazyLock<UpDownCounter<i64>> =
    LazyLock::new(|| up_down("signal.connections", "Open websocket connections"));

pub static STATUS_CONNECTIONS: LazyLock<UpDownCounter<i64>> = LazyLock::new(|| {
    up_down(
        "signal.status.connections",
        "Open git status websocket",
    )
});

// by `reason`, see connection::Reason
pub static DISCONNECTS: LazyLock<Counter<u64>> = LazyLock::new(|| {
    counter(
        "signal.disconnects",
        "Closed websocket connections, by reason",
    )
});

// by `type`: sync, awareness, initialize, initialized, heartbeat or unknown (see message_type)
pub static MESSAGES_RECEIVED: LazyLock<Counter<u64>> = LazyLock::new(|| {
    counter(
        "signal.messages.received",
        "Messages received from clients, by type",
    )
});

pub static MESSAGES_SENT: LazyLock<Counter<u64>> =
    LazyLock::new(|| counter("signal.messages.sent", "Messages sent to clients, by type"));

// the `type` attribute of a message, from its first byte
pub fn message_type(first_byte: Option<u8>) -> [KeyValue; 1] {
    let name = first_byte
        .and_then(MessageType::from_repr)
        .map_or("unknown", Into::into);
    [KeyValue::new("type", name)]
}

// reading a room's stored updates from the database, and compacting them
pub static ROOM_LOAD_DURATION: LazyLock<Histogram<f64>> = LazyLock::new(|| {
    seconds(
        "signal.room.load.duration",
        "Time to load a room from the database",
    )
});

// Clients expect a heartbeat every 2 s and reconnect after 5 s without one,
// so a delay of 3 s or more means clients start dropping.
pub static HEARTBEAT_DELAY: LazyLock<Histogram<f64>> = LazyLock::new(|| {
    seconds(
        "signal.heartbeat.delay",
        "How late heartbeats are sent compared to when they were due",
    )
});

pub static COMPACTIONS: LazyLock<Counter<u64>> = LazyLock::new(|| {
    counter(
        "signal.persistence.compactions",
        "Documents whose stored updates were merged into one on load",
    )
});

static PERSISTENCE_ERRORS: LazyLock<Counter<u64>> = LazyLock::new(|| {
    counter(
        "signal.persistence.errors",
        "Failed database writes, by operation",
    )
});

// the database write that failed; in metrics it's the name in snake_case
#[derive(Clone, Copy, strum::IntoStaticStr, strum::EnumIter)]
#[strum(serialize_all = "snake_case")]
pub enum Operation {
    Store,   // an edit: it's lost on restart
    Compact, // merging a document's stored updates into one
    Meta,    // the changed-files list
}

pub fn persistence_error(operation: Operation) {
    let operation: &'static str = operation.into();
    PERSISTENCE_ERRORS.add(1, &[KeyValue::new("operation", operation)]);
}

// the link to the external backend, see external_backend.rs
#[cfg(feature = "external-backend")]
pub static EXTERNAL_BACKEND_CONNECTED: LazyLock<UpDownCounter<i64>> = LazyLock::new(|| {
    up_down(
        "signal.external_backend.connected",
        "1 while connected to the external backend, 0 otherwise",
    )
});

#[cfg(feature = "external-backend")]
pub static EXTERNAL_BACKEND_DISCONNECTS: LazyLock<Counter<u64>> = LazyLock::new(|| {
    counter(
        "signal.external_backend.disconnects",
        "Times an open link to the external backend broke",
    )
});

#[cfg(feature = "external-backend")]
pub static EXTERNAL_BACKEND_CONNECT_FAILURES: LazyLock<Counter<u64>> = LazyLock::new(|| {
    counter(
        "signal.external_backend.connect_failures",
        "Failed attempts to connect to the external backend",
    )
});

// documents waiting to be sent: grows while the backend is down or slow
#[cfg(feature = "external-backend")]
pub fn watch_outbox(backend: std::sync::Arc<crate::external_backend::ExternalBackend>) {
    METER
        .u64_observable_gauge("signal.external_backend.outbox")
        .with_description("Documents waiting to be sent to the external backend")
        .with_callback(move |gauge| {
            // skip this export if the lock is poisoned
            let Some(len) = backend.outbox_len() else {
                return;
            };
            gauge.observe(len as u64, &[]);
        })
        .build();
}

// A counter only shows up in Prometheus at its first `add`. When that first value is already 1,
// `increase()` has nothing to compare it with, so the first event never shows on a graph.
// Rare counters (errors, compactions, ...) are therefore sent as 0 right at startup.
pub fn start_counters_at_zero() {
    COMPACTIONS.add(0, &[]);
    for operation in Operation::iter() {
        let operation: &'static str = operation.into();
        PERSISTENCE_ERRORS.add(0, &[KeyValue::new("operation", operation)]);
    }
    for reason in Reason::iter() {
        DISCONNECTS.add(0, &[KeyValue::new("reason", reason.label())]);
    }
    #[cfg(feature = "external-backend")]
    {
        EXTERNAL_BACKEND_DISCONNECTS.add(0, &[]);
        EXTERNAL_BACKEND_CONNECT_FAILURES.add(0, &[]);
    }
}

// only raw numbers the server alone knows; anything that can be worked out from them is left
// to queries, e.g. in Grafana:
//   rooms in use:            sum(signal_rooms_by_connections)
//   rooms nobody is in:      signal_rooms_loaded - sum(signal_rooms_by_connections)
//   avg connections in use:  signal_connections / sum(signal_rooms_by_connections)
// each callback gets its own handle to the rooms map.
pub fn watch_rooms(rooms: &Rooms) {
    let handle = rooms.clone();
    METER
        .u64_observable_gauge("signal.rooms.loaded")
        .with_description("Rooms in memory (they are never dropped, so this only grows)")
        .with_callback(move |gauge| {
            // a callback must not panic, so skip this export if the lock is poisoned
            let Ok(rooms) = handle.lock() else {
                return;
            };
            // slots still loading have no room yet; they're skipped
            let loaded = rooms.values().filter(|slot| slot.get().is_some()).count();
            gauge.observe(loaded as u64, &[]);
        })
        .build();

    // how many people share a room, without any way to tell which room.
    // only rooms with someone connected count. Every range is reported, 0 too, so lines don't break.
    let handle = rooms.clone();
    METER
        .u64_observable_gauge("signal.rooms.by_connections")
        .with_description("Rooms in use, by how many connections they have")
        .with_callback(move |gauge| {
            let Some(counts) = connection_counts(&handle) else {
                return;
            };
            let mut rooms_in = [0u64; RANGES.len()];
            for connections in counts {
                if let Some(i) = RANGES.iter().position(|(_, max)| connections <= *max) {
                    rooms_in[i] += 1;
                }
            }
            for ((label, _), rooms) in RANGES.iter().zip(rooms_in) {
                gauge.observe(rooms, &[KeyValue::new("connections", *label)]);
            }
        })
        .build();

    let handle = rooms.clone();
    METER
        .u64_observable_gauge("signal.room.connections.max")
        .with_description("Connections of the busiest room")
        .with_callback(move |gauge| {
            if let Some(counts) = connection_counts(&handle) {
                gauge.observe(counts.into_iter().max().unwrap_or(0), &[]);
            }
        })
        .build();
}

// the ranges of signal.rooms.by_connections: label and the highest count it holds
const RANGES: [(&str, u64); 5] = [
    ("1", 1),
    ("2", 2),
    ("3-5", 5),
    ("6-10", 10),
    ("11+", u64::MAX),
];

// connections of every loaded room that has any; None if the lock is poisoned.
// (a callback must not panic, so that export is skipped instead)
fn connection_counts(rooms: &Rooms) -> Option<Vec<u64>> {
    let rooms = rooms.lock().ok()?;
    Some(
        rooms
            .values()
            .filter_map(|slot| slot.get())
            .map(|room| room.connections() as u64)
            .filter(|&connections| connections > 0)
            .collect(),
    )
}

// RAM and CPU of this server process, read from Linux's /proc. Only raw numbers:
//   process.memory.usage  bytes of RAM in use right now (resident memory)
//   process.cpu.time      seconds of CPU used since start, all threads together
// CPU as a percentage is a query: rate(process_cpu_time_seconds_total[1m]) * 100 (100 = one full core).
// On a system without /proc nothing is reported.
pub fn watch_process() {
    METER
        .u64_observable_gauge("process.memory.usage")
        .with_description("RAM used by the server process (resident memory)")
        .with_unit("By")
        .with_callback(|gauge| {
            if let Some(bytes) = resident_bytes() {
                gauge.observe(bytes, &[]);
            }
        })
        .build();

    METER
        .f64_observable_counter("process.cpu.time")
        .with_description("CPU time used by the server process since it started, all threads")
        .with_unit("s")
        .with_callback(|counter| {
            if let Some(seconds) = cpu_seconds() {
                counter.observe(seconds, &[]);
            }
        })
        .build();
}

// the VmRSS line of /proc/self/status: "VmRSS:     12345 kB"
fn resident_bytes() -> Option<u64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let line = status.lines().find(|line| line.starts_with("VmRSS:"))?;
    let kilobytes: u64 = line.split_whitespace().nth(1)?.parse().ok()?;
    Some(kilobytes * 1024)
}

// user + system time from /proc/self/stat, which counts every thread of the process.
// the program name (2nd field) is in parentheses and may hold spaces, so fields are counted
// after the last ')': there utime and stime (fields 14 and 15) are at positions 11 and 12.
// they're in clock ticks; Linux always reports these as 100 per second (USER_HZ).
fn cpu_seconds() -> Option<f64> {
    const TICKS_PER_SECOND: f64 = 100.0;
    let stat = std::fs::read_to_string("/proc/self/stat").ok()?;
    let (_, fields) = stat.rsplit_once(')')?;
    let mut fields = fields.split_whitespace().skip(11);
    let user: u64 = fields.next()?.parse().ok()?;
    let system: u64 = fields.next()?.parse().ok()?;
    Some((user + system) as f64 / TICKS_PER_SECOND)
}

// starts sending metrics. If the exporter can't be built, or deployment.environment
// is missing, the server runs without them.
// numbers counted since the last export are lost when the process stops.
// must be called inside the tokio runtime: the gRPC connection runs on it.
#[cfg(feature = "metrics")]
pub fn init() {
    use opentelemetry::Key;
    use opentelemetry_otlp::MetricExporter;
    use opentelemetry_sdk::Resource;
    use opentelemetry_sdk::metrics::SdkMeterProvider;

    let exporter = match MetricExporter::builder().with_tonic().build() {
        Ok(exporter) => exporter,
        Err(e) => {
            eprintln!("metrics disabled, could not build the OTLP exporter: {e}");
            return;
        }
    };

    let resource = Resource::builder()
        .with_service_name("signal-server")
        // read at startup, so the image's build cache doesn't depend on it.
        // The Dockerfile sets it from `--build-arg GIT_SHA=...`.
        .with_attribute(KeyValue::new(
            "service.version",
            std::env::var("GIT_SHA").unwrap_or_else(|_| "dev".to_string()),
        ))
        .build();

    // Resource::builder() already copies OTEL_RESOURCE_ATTRIBUTES. Checked after that,
    // so an empty value is refused the same way a missing one is.
    let environment = resource.get(&Key::from_static_str("deployment.environment"));
    if environment
        .as_ref()
        .is_none_or(|value| value.as_str().trim().is_empty())
    {
        eprintln!("metrics disabled, deployment.environment is not set (OTEL_RESOURCE_ATTRIBUTES)");
        return;
    }

    // the periodic exporter runs on its own thread, so it doesn't block tokio.
    let provider = SdkMeterProvider::builder()
        .with_periodic_exporter(exporter)
        .with_resource(resource)
        .build();
    global::set_meter_provider(provider);
}
