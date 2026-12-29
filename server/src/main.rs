mod connection;
#[cfg(feature = "external-backend")]
mod external_backend;
mod keepalive;
mod logger;
mod metrics;
mod persistence;
mod protocol;
mod room;
mod status;
mod status_connection;

use axum::{
    Router,
    extract::{
        Query, State,
        ws::{WebSocket, WebSocketUpgrade},
    },
    http::{StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::{get, patch},
};
use connection::Connection;
use logger::LogEvent;
use persistence::Persistence;
use room::Room;
use status::Statuses;
use status_connection::StatusConnection;
use tokio::sync::OnceCell;

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
};

#[derive(Clone)]
struct Config {
    host: String,
    port: String,
}

impl Config {
    fn from_env() -> Self {
        Config {
            host: std::env::var("HOST").unwrap_or("localhost".to_string()),
            port: std::env::var("PORT").unwrap_or("4444".to_string()),
        }
    }
}

// every room by name; the slot is empty while the first connection loads it
type Rooms = Arc<Mutex<HashMap<String, Arc<OnceCell<Arc<Room>>>>>>;

#[derive(Clone)]
struct AppState {
    config: Config,
    rooms: Rooms,
    persistence: Option<Arc<Persistence>>,
    statuses: Arc<Statuses>,
    #[cfg(feature = "external-backend")]
    external_backend: Option<Arc<external_backend::ExternalBackend>>,
}

#[tokio::main]
async fn main() {
    // first, before any counter is touched
    #[cfg(feature = "metrics")]
    metrics::init();

    let config = Config::from_env();
    let persistence = Persistence::from_env();

    let state = AppState {
        config,
        rooms: Arc::new(Mutex::new(HashMap::new())),
        statuses: Arc::new(Statuses::new(persistence.clone())),
        persistence,
        #[cfg(feature = "external-backend")]
        external_backend: external_backend::ExternalBackend::from_env(),
    };

    metrics::watch_rooms(&state.rooms);
    #[cfg(feature = "external-backend")]
    if let Some(backend) = &state.external_backend {
        metrics::watch_outbox(backend.clone());
    }
    metrics::watch_process();
    metrics::start_counters_at_zero();
    // 0 until the first connection. No URL: leave it unset, so it is "not configured".
    #[cfg(feature = "external-backend")]
    if state.external_backend.is_some() {
        metrics::EXTERNAL_BACKEND_CONNECTED.add(0, &[]);
    }

    let addr = format!("{}:{}", state.config.host, state.config.port);
    let app = Router::new()
        .route("/{*room}", get(upgrade_ws))
        .route("/connections/{*room}", patch(drop_connections)) // a room name can't start with `connections/`
        .fallback(|| async { (StatusCode::NOT_FOUND, "Unknown endpoint") })
        .with_state(state);

    let listener = tokio::net::TcpListener::bind(&addr).await.unwrap();
    println!("running on {addr}");
    axum::serve(listener, app).await.unwrap();
}

fn query_params(uri: &Uri) -> HashMap<String, String> {
    Query::try_from_uri(uri)
        .map(|Query(params)| params)
        .unwrap_or_default()
}

async fn upgrade_ws(ws: WebSocketUpgrade, uri: Uri, State(state): State<AppState>) -> Response {
    let name = room_path(&uri).to_string();
    if query_params(&uri).contains_key("status") {
        // `<repo>?status`: the repo's changed documents
        let statuses = state.statuses.clone();
        ws.on_upgrade(|socket| StatusConnection::new(statuses, name, socket).run())
    } else {
        ws.on_upgrade(|socket| handle_socket(socket, state, name))
    }
}

// The routes only match paths starting with `/`
fn room_path(uri: &Uri) -> &str {
    uri.path().strip_prefix('/').unwrap_or(uri.path())
}

// PATCH connections/<room>?users=a,b: closes the room's connections of every user not in the list
async fn drop_connections(uri: Uri, State(state): State<AppState>) -> Response {
    let path = room_path(&uri);
    let room_name = path.strip_prefix("connections/").unwrap_or(path);
    let params = query_params(&uri);
    let users = params.get("users");

    let room = {
        let rooms = state.rooms.lock().unwrap();
        rooms.get(room_name).and_then(|slot| slot.get().cloned())
    };
    let Some(room) = room else {
        let error = format!("Room {room_name} does not exist");
        return (StatusCode::NOT_FOUND, error).into_response();
    };

    let Some(users) = users.filter(|users| !users.is_empty()) else {
        return (StatusCode::BAD_REQUEST, "No users were supplied").into_response();
    };

    logger::log(
        room_name.to_string(),
        LogEvent::RemoveConnections {
            msg: format!(
                "Received a request to drop connections to {room_name} with users which are not {users}"
            ),
        },
    );
    room.retain_users(users.split(',').map(String::from).collect::<HashSet<_>>());
    "okay".into_response()
}

async fn handle_socket(socket: WebSocket, state: AppState, room_name: String) {
    let room = get_or_create_room(&state, &room_name).await;

    Connection::new(room, socket).run().await;
}

// finds the room, or creates it
// only the first connection loads it
async fn get_or_create_room(state: &AppState, room_name: &str) -> Arc<Room> {
    // short lock: get this room's slot, or put an empty one in
    let slot = state
        .rooms
        .lock()
        .unwrap()
        .entry(room_name.to_string())
        .or_default()
        .clone();

    // the first caller runs the load; the rest wait for its result
    slot.get_or_init(|| async {
        let name = room_name.to_string();
        let persistence = state.persistence.clone();
        let statuses = state.statuses.clone();
        let started = std::time::Instant::now();
        let room = tokio::task::spawn_blocking(move || Room::new(name, persistence, &statuses))
            .await
            .expect("loading the room panicked");
        metrics::ROOM_LOAD_DURATION.record(started.elapsed().as_secs_f64(), &[]);
        #[cfg(feature = "external-backend")]
        if let Some(backend) = &state.external_backend {
            backend.watch(&room);
        }
        room
    })
    .await
    .clone()
}
