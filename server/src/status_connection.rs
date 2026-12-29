// one `<repo>?status` WebSocket, the same shape as `Connection`:
// it sends the repo's list now and after every change, and a document name
// from the client clears that document (it was committed).

use crate::keepalive::{Due, Keepalive};
use crate::metrics;
use crate::status::{Statuses, prefix_of};
use axum::extract::ws::{Message, WebSocket};
use std::convert::Infallible;
use std::sync::Arc;
use tokio::sync::broadcast::error::RecvError;

struct Counted;

impl Counted {
    fn new() -> Self {
        metrics::STATUS_CONNECTIONS.add(1, &[]);
        Counted
    }
}

impl Drop for Counted {
    fn drop(&mut self) {
        metrics::STATUS_CONNECTIONS.add(-1, &[]);
    }
}

pub struct StatusConnection {
    statuses: Arc<Statuses>,
    repo: String, // like "repositories/myrepo"
    socket: WebSocket,
    keepalive: Keepalive,
    _counted: Counted, // keeps this socket in signal.status.connections until it's dropped
}

impl StatusConnection {
    pub fn new(statuses: Arc<Statuses>, repo: String, socket: WebSocket) -> Self {
        StatusConnection {
            statuses,
            repo,
            socket,
            keepalive: Keepalive::new(), // no heartbeats: the client would read them as broken JSON
            _counted: Counted::new(),
        }
    }

    // runs until the client disconnects.
    pub async fn run(mut self) {
        let Err(_reason) = self.serve().await; // serve only ever ends with an error
    }

    // the main loop
    async fn serve(&mut self) -> Result<Infallible, String> {
        let (list, mut changes) = self.statuses.subscribe(&self.repo);
        self.send(list).await?;

        loop {
            tokio::select! {
                due = self.keepalive.next() => self.on_keepalive(due).await,
                incoming = self.socket.recv() => self.on_client_message(incoming),
                list = changes.recv() => self.on_change(list).await,
            }?;
        }
    }

    // only pings come here: `Keepalive::new()` has no heartbeat.
    // `due` fails if the client didn't answer the previous ping.
    async fn on_keepalive(&mut self, due: Result<Due, String>) -> Result<(), String> {
        due?;
        self.send_ws(Message::Ping(Default::default())).await
    }

    // a document name: the client committed it, so it has no changes anymore.
    fn on_client_message(
        &mut self,
        incoming: Option<Result<Message, axum::Error>>,
    ) -> Result<(), String> {
        let Some(Ok(msg)) = incoming else {
            return Err("Close event".to_string());
        };
        self.keepalive.answered();
        // only documents of this socket's repo
        if let Message::Text(doc) = msg
            && prefix_of(&doc) == Some(self.repo.as_str())
        {
            self.statuses.clear(&doc);
        }
        Ok(())
    }

    // the repo's list changed: send the new one.
    async fn on_change(&mut self, list: Result<String, RecvError>) -> Result<(), String> {
        let list = list.map_err(|e| format!("Status changes: {e}"))?;
        self.send(list).await
    }

    async fn send(&mut self, list: String) -> Result<(), String> {
        self.send_ws(Message::Text(list.into())).await
    }

    async fn send_ws(&mut self, msg: Message) -> Result<(), String> {
        self.socket
            .send(msg)
            .await
            .map_err(|e| format!("Failed to send: {e}"))
    }
}
