use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolResultWire {
    pub turn_id: u32,
    pub tool_call_id: String,
    pub tool_name: String,
    pub is_error: bool,
    pub content: String,
}

/// Raw JSON bytes that are never re-serialized once sealed.
#[derive(Debug, Clone, Serialize)]
#[serde(transparent)]
pub struct SealedMessage(Box<RawValue>);

impl SealedMessage {
    pub fn seal<T: Serialize>(msg: &T) -> Result<Self, serde_json::Error> {
        let json = serde_json::to_string(msg)?;
        RawValue::from_string(json).map(Self)
    }

    pub fn as_str(&self) -> &str {
        self.0.get()
    }

    pub fn as_bytes(&self) -> &[u8] {
        self.0.get().as_bytes()
    }
}

#[derive(Debug, Default, Clone)]
pub struct PrefixInvariantTranscript {
    sealed_turns: Vec<SealedMessage>,
}

impl PrefixInvariantTranscript {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push_settled<T: Serialize>(&mut self, msg: &T) -> Result<usize, serde_json::Error> {
        self.sealed_turns.push(SealedMessage::seal(msg)?);
        Ok(self.sealed_turns.len())
    }

    pub fn len(&self) -> usize {
        self.sealed_turns.len()
    }

    pub fn is_empty(&self) -> bool {
        self.sealed_turns.is_empty()
    }

    /// SHA-256 over the raw bytes of the first `count` sealed messages.
    pub fn prefix_sha256_up_to(&self, count: usize) -> Option<[u8; 32]> {
        let sealed = self.sealed_turns.get(..count)?;
        let mut hasher = Sha256::new();
        for msg in sealed {
            hasher.update(msg.as_bytes());
            hasher.update(b"\n");
        }
        Some(hasher.finalize().into())
    }

    pub fn full_prefix_sha256(&self) -> [u8; 32] {
        let mut hasher = Sha256::new();
        for msg in &self.sealed_turns {
            hasher.update(msg.as_bytes());
            hasher.update(b"\n");
        }
        hasher.finalize().into()
    }

    pub fn raw_bytes_up_to(&self, count: usize) -> Option<Vec<u8>> {
        let sealed = self.sealed_turns.get(..count)?;
        let mut out = Vec::new();
        for msg in sealed {
            out.extend_from_slice(msg.as_bytes());
            out.push(b'\n');
        }
        Some(out)
    }
}
