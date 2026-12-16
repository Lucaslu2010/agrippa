//! Account-scoped Agrippa control protocol and authenticated peer envelopes.
//! The central is the directory trust root, but relayed request bodies are sealed.
use aes_gcm::{
    Aes256Gcm, KeyInit,
    aead::{Aead, Payload},
};
use anyhow::{Context, Result, bail};
use base64::{Engine, engine::general_purpose::STANDARD as B64};
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use hkdf::Hkdf;
use rand::{RngCore, rngs::OsRng};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::Sha256;
use x25519_dalek::{PublicKey, StaticSecret};

pub mod companion;
pub mod sync;
pub use sync::{SyncRequest, sync_signing_bytes};

pub const MAX_PAYLOAD_BYTES: usize = 16 * 1024;
pub const MAX_WIRE_BYTES: usize = 64 * 1024;
pub const DESKTOP_PROTOCOL: u16 = 2;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Account {
    pub id: String,
    pub username: String,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Credentials {
    pub username: String,
    pub password: String,
}
impl std::fmt::Debug for Credentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Credentials")
            .field("username", &self.username)
            .field("password", &"[REDACTED]")
            .finish()
    }
}
#[derive(Clone, Serialize, Deserialize)]
pub struct AuthResponse {
    pub account: Account,
    pub token: String,
    pub expires_at_ms: u64,
}
impl std::fmt::Debug for AuthResponse {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AuthResponse")
            .field("account", &self.account)
            .field("token", &"[REDACTED]")
            .field("expires_at_ms", &self.expires_at_ms)
            .finish()
    }
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Device {
    pub id: String,
    pub name: String,
    pub platform: String,
    pub public_key: String,
    pub online: bool,
    #[serde(default)]
    pub chat_available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat_public_key: Option<String>,
    pub last_seen_ms: u64,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceList {
    pub devices: Vec<Device>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Challenge {
    pub challenge: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceRegistration {
    pub id: String,
    pub name: String,
    pub platform: String,
    pub public_key: String,
    pub challenge: String,
    pub proof: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientFrame {
    Auth {
        token: String,
        device_id: String,
        proof: String,
    },
    Signal {
        to: String,
        connection_id: String,
        body: Value,
    },
    Relay {
        to: String,
        connection_id: String,
        envelope: Envelope,
    },
    CompanionMode {
        public_key: Option<String>,
    },
    CompanionReply {
        request_id: String,
        payload: String,
    },
    Heartbeat,
}
impl std::fmt::Debug for ClientFrame {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let kind = match self {
            Self::Auth { .. } => "Auth([REDACTED])",
            Self::Signal { .. } => "Signal",
            Self::Relay { .. } => "Relay",
            Self::CompanionMode { .. } => "CompanionMode",
            Self::CompanionReply { .. } => "CompanionReply",
            Self::Heartbeat => "Heartbeat",
        };
        f.write_str(kind)
    }
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerFrame {
    Challenge {
        challenge: String,
    },
    Ready {
        account: Account,
        device_id: String,
        stun_urls: Vec<String>,
        #[serde(default)]
        desktop_protocol: u16,
    },
    Presence {
        devices: Vec<Device>,
    },
    Signal {
        from: String,
        connection_id: String,
        body: Value,
    },
    Relay {
        from: String,
        connection_id: String,
        envelope: Envelope,
    },
    CompanionRequest {
        request_id: String,
        payload: String,
    },
    Error {
        code: String,
        message: String,
    },
    Heartbeat,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PeerSignal {
    Hello { hello: PeerHello },
    Offer { sdp: String },
    Answer { sdp: String },
    Candidate { candidate: Value },
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PeerHello {
    pub ephemeral_public: String,
    pub nonce: String,
    pub signature: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Envelope {
    pub message_id: String,
    pub nonce: String,
    pub ciphertext: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum PeerMessage {
    Request {
        id: String,
        method: String,
        payload: Value,
    },
    Response {
        id: String,
        ok: bool,
        result: Value,
        error: Option<String>,
    },
    Ack {
        id: String,
    },
}

/// Persist the seed only in a device-private store (Keychain on macOS).
pub struct Identity(SigningKey);
impl Identity {
    pub fn generate() -> Self {
        Self(SigningKey::generate(&mut OsRng))
    }
    pub fn from_seed(seed: &str) -> Result<Self> {
        Ok(Self(SigningKey::from_bytes(&decode32(seed)?)))
    }
    pub fn seed(&self) -> String {
        B64.encode(self.0.to_bytes())
    }
    pub fn public_key(&self) -> String {
        B64.encode(self.0.verifying_key().to_bytes())
    }
    pub fn sign(&self, message: &[u8]) -> String {
        B64.encode(self.0.sign(message).to_bytes())
    }
}
fn decode32(s: &str) -> Result<[u8; 32]> {
    B64.decode(s)?
        .try_into()
        .map_err(|_| anyhow::anyhow!("invalid key length"))
}
pub fn verify(public_key: &str, message: &[u8], signature: &str) -> Result<()> {
    let key = VerifyingKey::from_bytes(&decode32(public_key)?)?;
    let sig = Signature::from_slice(&B64.decode(signature)?)?;
    key.verify_strict(message, &sig)
        .context("invalid device signature")
}
pub fn registration_message(account_id: &str, r: &DeviceRegistration) -> Vec<u8> {
    serde_json::to_vec(&(
        "agrippa-register-v1",
        account_id,
        &r.id,
        &r.name,
        &r.platform,
        &r.public_key,
        &r.challenge,
    ))
    .expect("string tuple")
}
pub fn websocket_message(device_id: &str, challenge: &str) -> Vec<u8> {
    serde_json::to_vec(&("agrippa-websocket-v1", device_id, challenge)).expect("string tuple")
}
fn hello_message(
    account: &str,
    from: &str,
    to: &str,
    connection: &str,
    hello: &PeerHello,
) -> Vec<u8> {
    serde_json::to_vec(&(
        "agrippa-peer-v1",
        account,
        from,
        to,
        connection,
        &hello.ephemeral_public,
        &hello.nonce,
    ))
    .expect("string tuple")
}

pub struct Ephemeral {
    secret: StaticSecret,
    pub hello: PeerHello,
}
impl Ephemeral {
    pub fn new(identity: &Identity, account: &str, from: &str, to: &str, connection: &str) -> Self {
        let secret = StaticSecret::random_from_rng(OsRng);
        let mut nonce = [0u8; 32];
        OsRng.fill_bytes(&mut nonce);
        let mut hello = PeerHello {
            ephemeral_public: B64.encode(PublicKey::from(&secret).as_bytes()),
            nonce: B64.encode(nonce),
            signature: String::new(),
        };
        hello.signature = identity.sign(&hello_message(account, from, to, connection, &hello));
        Self { secret, hello }
    }
    pub fn establish(
        &self,
        peer_key: &str,
        peer: &PeerHello,
        account: &str,
        local_id: &str,
        peer_id: &str,
        connection: &str,
    ) -> Result<SessionCipher> {
        verify(
            peer_key,
            &hello_message(account, peer_id, local_id, connection, peer),
            &peer.signature,
        )?;
        let peer_public = PublicKey::from(decode32(&peer.ephemeral_public)?);
        let shared = self.secret.diffie_hellman(&peer_public);
        if !shared.was_contributory() {
            bail!("invalid peer exchange key");
        }
        let (first, second) = if local_id < peer_id {
            (&self.hello, peer)
        } else {
            (peer, &self.hello)
        };
        let salt = serde_json::to_vec(&("agrippa-keys-v1", account, connection, first, second))?;
        let kdf = Hkdf::<Sha256>::new(Some(&salt), shared.as_bytes());
        let mut send = [0u8; 32];
        let mut receive = [0u8; 32];
        let send_info = serde_json::to_vec(&("agrippa-direction-v1", local_id, peer_id))?;
        let receive_info = serde_json::to_vec(&("agrippa-direction-v1", peer_id, local_id))?;
        kdf.expand(&send_info, &mut send)
            .map_err(|_| anyhow::anyhow!("key derivation failed"))?;
        kdf.expand(&receive_info, &mut receive)
            .map_err(|_| anyhow::anyhow!("key derivation failed"))?;
        Ok(SessionCipher {
            send,
            receive,
            account: account.into(),
            local_id: local_id.into(),
            peer_id: peer_id.into(),
            connection: connection.into(),
        })
    }
}
pub struct SessionCipher {
    send: [u8; 32],
    receive: [u8; 32],
    account: String,
    local_id: String,
    peer_id: String,
    connection: String,
}
impl SessionCipher {
    fn aad(&self, from: &str, to: &str, id: &str) -> Vec<u8> {
        serde_json::to_vec(&(
            "agrippa-body-v1",
            &self.account,
            from,
            to,
            &self.connection,
            id,
        ))
        .expect("string tuple")
    }
    pub fn seal(&self, message_id: &str, message: &PeerMessage) -> Result<Envelope> {
        let bytes = serde_json::to_vec(message)?;
        if bytes.len() > MAX_PAYLOAD_BYTES {
            bail!("peer payload too large");
        }
        let mut nonce = [0u8; 12];
        OsRng.fill_bytes(&mut nonce);
        let aad = self.aad(&self.local_id, &self.peer_id, message_id);
        let ciphertext = Aes256Gcm::new((&self.send).into())
            .encrypt(
                (&nonce).into(),
                Payload {
                    msg: &bytes,
                    aad: &aad,
                },
            )
            .map_err(|_| anyhow::anyhow!("encryption failed"))?;
        Ok(Envelope {
            message_id: message_id.into(),
            nonce: B64.encode(nonce),
            ciphertext: B64.encode(ciphertext),
        })
    }
    pub fn open(&self, envelope: &Envelope) -> Result<PeerMessage> {
        if envelope.ciphertext.len() > MAX_WIRE_BYTES {
            bail!("peer envelope too large");
        }
        let nonce: [u8; 12] = B64
            .decode(&envelope.nonce)?
            .try_into()
            .map_err(|_| anyhow::anyhow!("invalid nonce"))?;
        let aad = self.aad(&self.peer_id, &self.local_id, &envelope.message_id);
        let bytes = Aes256Gcm::new((&self.receive).into())
            .decrypt(
                (&nonce).into(),
                Payload {
                    msg: &B64.decode(&envelope.ciphertext)?,
                    aad: &aad,
                },
            )
            .map_err(|_| anyhow::anyhow!("invalid peer envelope"))?;
        if bytes.len() > MAX_PAYLOAD_BYTES {
            bail!("peer payload too large");
        }
        Ok(serde_json::from_slice(&bytes)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn credential_debug_output_is_redacted() {
        let credentials = Credentials {
            username: "someone".into(),
            password: "not-for-logs".into(),
        };
        let auth = AuthResponse {
            account: Account {
                id: "account".into(),
                username: "someone".into(),
            },
            token: "not-for-logs".into(),
            expires_at_ms: 0,
        };
        let frame = ClientFrame::Auth {
            token: "not-for-logs".into(),
            device_id: "device".into(),
            proof: "proof-not-for-logs".into(),
        };
        assert!(!format!("{credentials:?} {auth:?} {frame:?}").contains("not-for-logs"));
    }

    #[test]
    fn authenticated_directional_peer_exchange() {
        let a = Identity::generate();
        let b = Identity::generate();
        let ae = Ephemeral::new(&a, "account", "a", "b", "epoch");
        let be = Ephemeral::new(&b, "account", "b", "a", "epoch");
        let ac = ae
            .establish(&b.public_key(), &be.hello, "account", "a", "b", "epoch")
            .unwrap();
        let bc = be
            .establish(&a.public_key(), &ae.hello, "account", "b", "a", "epoch")
            .unwrap();
        let message = PeerMessage::Request {
            id: "request".into(),
            method: "ping".into(),
            payload: serde_json::json!({"hello":true}),
        };
        let mut sealed = ac.seal("message", &message).unwrap();
        assert!(matches!(
            bc.open(&sealed).unwrap(),
            PeerMessage::Request { .. }
        ));
        assert!(ac.open(&sealed).is_err());
        sealed.message_id = "changed".into();
        assert!(bc.open(&sealed).is_err());
        assert!(
            be.establish(
                &a.public_key(),
                &ae.hello,
                "other-account",
                "b",
                "a",
                "epoch"
            )
            .is_err()
        );
        assert!(
            be.establish(
                &a.public_key(),
                &ae.hello,
                "account",
                "b",
                "a",
                "other-epoch"
            )
            .is_err()
        );
        assert!(
            be.establish(&b.public_key(), &ae.hello, "account", "b", "a", "epoch")
                .is_err()
        );
        assert_eq!(
            Identity::from_seed(&a.seed()).unwrap().public_key(),
            a.public_key()
        );
    }
}
