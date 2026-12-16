use serde::Serialize;
use yrs::sync::{Awareness, Error as SyncError, Message as YMessage, Protocol};
use yrs::{Origin, Transact, Update};

#[repr(u8)]
#[derive(Clone, Copy, PartialEq, Serialize, strum::IntoStaticStr, strum::FromRepr)]
#[serde(rename_all = "lowercase")]
#[strum(serialize_all = "lowercase")]
pub enum MessageType {
    Sync = 0,
    Awareness = 1,
    Initialize = 4,
    Initialized = 5,
    Heartbeat = 6,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Author {
    pub connection_id: u32,
    pub username: String,
}

impl Author {
    pub fn to_origin(&self) -> Origin {
        let mut bytes = self.connection_id.to_be_bytes().to_vec();
        bytes.extend_from_slice(self.username.as_bytes());
        Origin::from(bytes.as_slice())
    }

    pub fn from_origin(origin: &Origin) -> Option<Self> {
        let (id, name) = origin.as_ref().split_first_chunk::<4>()?;
        Some(Author {
            connection_id: u32::from_be_bytes(*id),
            username: String::from_utf8_lossy(name).into_owned(),
        })
    }
}

// like yrs's DefaultProtocol, but marks each change with who made it.
pub struct FromConnection(pub Origin);

impl Protocol for FromConnection {
    fn handle_sync_step2(
        &self,
        awareness: &mut Awareness,
        update: Update,
    ) -> Result<Option<YMessage>, SyncError> {
        awareness
            .doc()
            .transact_mut_with(self.0.clone())
            .apply_update(update)?;
        Ok(None)
    }
}
