//! Connection-bound, single-use relay admission. This authenticates membership,
//! not a device's authority to execute operations. TLS remains mandatory remotely.
use crate::{Key, PROTOCOL_VERSION};
use anyhow::{Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD as B64};
use hmac::{Hmac, Mac};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const REGISTER_TIMEOUT: Duration = Duration::from_secs(10);
pub const MAX_HANDSHAKE_BYTES: usize = 16 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Challenge {
    pub protocol_version: u16,
    pub nonce: String,
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Registration {
    pub challenge: Challenge,
    pub id: String,
    pub caps: Vec<String>,
    pub proof: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Handshake {
    Challenge { challenge: Challenge },
    Register { registration: Registration },
    Ready { registration: Registration },
}

/// The deadline is monotonic; the advertised wall clock expiry is also MAC-bound.
/// `accept` consumes the challenge even when the proof is invalid.
pub struct PendingChallenge {
    pub challenge: Challenge,
    deadline: Instant,
}
impl PendingChallenge {
    pub fn new() -> Self {
        let mut nonce = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut nonce);
        Self {
            challenge: Challenge {
                protocol_version: PROTOCOL_VERSION,
                nonce: B64.encode(nonce),
                expires_at_ms: now_ms().saturating_add(REGISTER_TIMEOUT.as_millis() as u64),
            },
            deadline: Instant::now() + REGISTER_TIMEOUT,
        }
    }

    pub fn accept(self, registration: Registration, key: &Key) -> Result<Registration> {
        ensure!(
            Instant::now() < self.deadline,
            "registration challenge expired"
        );
        ensure!(
            registration.challenge == self.challenge,
            "challenge does not belong to this connection"
        );
        validate_registration(&registration)?;
        ensure!(
            verify_proof(key, &registration, false),
            "invalid registration proof"
        );
        Ok(registration)
    }
}
impl Default for PendingChallenge {
    fn default() -> Self {
        Self::new()
    }
}

pub fn registration(
    key: &Key,
    challenge: Challenge,
    id: &str,
    caps: &[&str],
) -> Result<Registration> {
    let mut r = Registration {
        challenge,
        id: id.into(),
        caps: caps.iter().map(|s| (*s).into()).collect(),
        proof: String::new(),
    };
    validate_registration(&r)?;
    r.proof = proof(key, &r, false);
    Ok(r)
}

pub fn ready(key: &Key, mut registration: Registration) -> Handshake {
    registration.proof = proof(key, &registration, true);
    Handshake::Ready { registration }
}

pub fn verify_ready(key: &Key, expected: &Registration, received: &Registration) -> bool {
    received.challenge == expected.challenge
        && received.id == expected.id
        && received.caps == expected.caps
        && verify_proof(key, received, true)
}

pub fn validate_registration(r: &Registration) -> Result<()> {
    ensure!(
        r.challenge.protocol_version == PROTOCOL_VERSION,
        "unsupported GAP handshake version"
    );
    ensure!(
        B64.decode(&r.challenge.nonce).is_ok_and(|n| n.len() == 32),
        "invalid challenge nonce"
    );
    // Also bounds client waits and rejects stale challenges before sending a proof.
    let now = now_ms();
    ensure!(
        r.challenge.expires_at_ms > now && r.challenge.expires_at_ms <= now.saturating_add(10_000),
        "expired or invalid challenge expiry"
    );
    ensure!(valid_peer_id(&r.id), "invalid or reserved peer id");
    ensure!(
        r.caps.len() <= 32 && r.caps.iter().all(|c| valid_token(c, 128)),
        "invalid capabilities"
    );
    Ok(())
}

pub fn valid_peer_id(id: &str) -> bool {
    valid_token(id, 256) && id != "bus" && id != "all" && !id.starts_with("cap:")
}
fn valid_token(s: &str, max: usize) -> bool {
    !s.is_empty() && s.len() <= max && !s.chars().any(|c| c.is_control() || c.is_whitespace())
}
fn mac(key: &Key, r: &Registration, ready: bool) -> Hmac<sha2::Sha256> {
    let mut mac = <Hmac<sha2::Sha256> as Mac>::new_from_slice(key).expect("32-byte HMAC key");
    mac.update(if ready {
        b"guardian-ready-v2"
    } else {
        b"guardian-register-v2"
    });
    mac.update(&r.challenge.protocol_version.to_be_bytes());
    for field in [&r.challenge.nonce, &r.id] {
        mac.update(&(field.len() as u64).to_be_bytes());
        mac.update(field.as_bytes());
    }
    mac.update(&r.challenge.expires_at_ms.to_be_bytes());
    mac.update(&(r.caps.len() as u64).to_be_bytes());
    for field in &r.caps {
        mac.update(&(field.len() as u64).to_be_bytes());
        mac.update(field.as_bytes());
    }
    mac
}
fn proof(key: &Key, r: &Registration, ready: bool) -> String {
    B64.encode(mac(key, r, ready).finalize().into_bytes())
}
fn verify_proof(key: &Key, r: &Registration, ready: bool) -> bool {
    B64.decode(&r.proof)
        .is_ok_and(|p| mac(key, r, ready).verify_slice(&p).is_ok())
}
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u64::MAX as u128) as u64
}

#[derive(Debug, Clone, Copy, Default)]
pub struct TransportPolicy {
    pub allow_insecure_loopback: bool,
}
impl TransportPolicy {
    pub fn from_env() -> Self {
        Self {
            allow_insecure_loopback: std::env::var("GUARDIAN_ALLOW_INSECURE_LOOPBACK").as_deref()
                == Ok("true"),
        }
    }
    pub fn validate_url(&self, raw: &str) -> Result<()> {
        let url = url::Url::parse(raw)?;
        ensure!(
            url.username().is_empty() && url.password().is_none() && url.fragment().is_none(),
            "relay URL must not contain credentials or a fragment"
        );
        ensure!(
            url.host().is_some() && url.port_or_known_default().is_some(),
            "relay URL needs host and port"
        );
        match url.scheme() {
            "wss" => Ok(()),
            "ws" if self.allow_insecure_loopback
                && literal_development_loopback(&url)
                && literal_authority(raw) =>
            {
                Ok(())
            }
            _ => bail!(
                "relay requires WSS; only explicit GUARDIAN_ALLOW_INSECURE_LOOPBACK=true permits ws://127.0.0.1 or ws://[::1] for development"
            ),
        }
    }
}
fn literal_authority(raw: &str) -> bool {
    let Some((_, rest)) = raw.split_once("://") else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    ["127.0.0.1", "[::1]"].iter().any(|host| {
        authority
            .strip_prefix(host)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with(':'))
    })
}
fn literal_development_loopback(url: &url::Url) -> bool {
    // URL parsers normalize integer/octal/short IPv4 spellings. Compare the
    // original authority as well in validate_url, rather than trusting DNS.
    match url.host() {
        Some(url::Host::Ipv4(ip)) => ip == std::net::Ipv4Addr::LOCALHOST,
        Some(url::Host::Ipv6(ip)) => ip == std::net::Ipv6Addr::LOCALHOST,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn challenge_is_connection_bound_single_use_expiring_and_binds_all_fields() {
        let key = [7; 32];
        let pending = PendingChallenge::new();
        let r = registration(&key, pending.challenge.clone(), "device", &["exec"]).unwrap();
        assert!(PendingChallenge::new().accept(r.clone(), &key).is_err());
        let mut expired = PendingChallenge::new();
        let old = registration(&key, expired.challenge.clone(), "device", &[]).unwrap();
        expired.deadline = Instant::now();
        assert!(expired.accept(old, &key).is_err());
        for field in ["id", "caps", "nonce", "expiry", "version"] {
            let mut modified = r.clone();
            match field {
                "id" => modified.id.push('x'),
                "caps" => modified.caps.push("hub".into()),
                "nonce" => modified.challenge.nonce = B64.encode([9; 32]),
                "expiry" => modified.challenge.expires_at_ms -= 1,
                _ => modified.challenge.protocol_version = 1,
            }
            assert!(!verify_proof(&key, &modified, false), "{field}");
        }
        let accepted = pending.accept(r.clone(), &key).unwrap();
        let Handshake::Ready {
            registration: ready,
        } = ready(&key, accepted)
        else {
            panic!()
        };
        assert!(verify_ready(&key, &r, &ready));
        assert!(!verify_ready(&key, &r, &r)); // register proof cannot stand in for ready
        assert!(PendingChallenge::new().accept(r, &key).is_err()); // replay
    }
    #[test]
    fn url_policy_requires_tls_or_explicit_literal_loopback() {
        let strict = TransportPolicy::default();
        let dev = TransportPolicy {
            allow_insecure_loopback: true,
        };
        for url in ["wss://example.com/gap", "wss://127.0.0.1:9500"] {
            assert!(strict.validate_url(url).is_ok());
        }
        for url in [
            "ws://2130706433:1",
            "ws://127.1:1",
            "ws://0177.0.0.1:1",
            "ws://0x7f000001:1",
            "ws://example.com",
            "ws://localhost:1",
            "ws://localhost.example.com:1",
            "ws://127.0.0.2:1",
            "ws://[::ffff:127.0.0.1]:1",
            "ws://user@127.0.0.1:1",
            "http://127.0.0.1",
            "wss://host/#fragment",
        ] {
            assert!(dev.validate_url(url).is_err(), "{url}");
        }
        for url in ["ws://127.0.0.1:9500", "ws://[::1]:9500"] {
            assert!(strict.validate_url(url).is_err());
            assert!(dev.validate_url(url).is_ok());
        }
    }
}
