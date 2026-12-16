use std::future;
use std::time::Duration;
use tokio::time::{self, Instant, Interval};

const PING_INTERVAL: Duration = Duration::from_secs(30);
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(2);

pub enum Due {
    Ping,               // a WebSocket ping: is the client still there?
    Heartbeat(Instant), // send a heartbeat (tells the client the server is still there). The Instant is when it should have been sent.
}

pub struct Keepalive {
    ping: Interval,
    heartbeat: Option<Interval>, // document clients need one
    answered: bool,              // did the client send anything since our last ping?
}

impl Keepalive {
    pub fn new() -> Self {
        Keepalive {
            ping: time::interval_at(Instant::now() + PING_INTERVAL, PING_INTERVAL),
            heartbeat: None,
            answered: true,
        }
    }

    pub fn with_heartbeat() -> Self {
        Keepalive {
            heartbeat: Some(time::interval_at(
                Instant::now() + HEARTBEAT_INTERVAL,
                HEARTBEAT_INTERVAL,
            )),
            ..Self::new()
        }
    }

    // waits until something is due
    pub async fn next(&mut self) -> Result<Due, String> {
        let heartbeat = self.heartbeat.as_mut();
        let heartbeat = async move {
            match heartbeat {
                Some(interval) => interval.tick().await,
                None => future::pending().await, // never
            }
        };

        tokio::select! {
            _ = self.ping.tick() => {
                if !std::mem::replace(&mut self.answered, false) {
                    return Err(format!("No response for {PING_INTERVAL:?}"));
                }
                Ok(Due::Ping)
            }
            due = heartbeat => Ok(Due::Heartbeat(due)),
        }
    }

    pub fn answered(&mut self) {
        self.answered = true;
    }
}
