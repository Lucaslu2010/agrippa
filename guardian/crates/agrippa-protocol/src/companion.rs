use aes_gcm::{
    Aes256Gcm, KeyInit, Nonce,
    aead::{Aead, Payload},
};
use anyhow::{Result, anyhow, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use hkdf::Hkdf;
use p256::{
    PublicKey,
    ecdh::EphemeralSecret,
    elliptic_curve::{Generate, sec1::ToSec1Point},
};
use rand::{RngCore, rngs::OsRng};
use sha2::Sha256;
use zeroize::Zeroizing;

const DOMAIN: &str = "agrippa-companion-v3";
const PUBLIC_BYTES: usize = 65;

pub struct DesktopKey(PublicKey);

pub struct ReplyKey {
    key: Zeroizing<[u8; 32]>,
    aad: String,
}

impl DesktopKey {
    pub fn parse(encoded: &str) -> Result<Self> {
        ensure!(encoded.len() == 87, "Invalid desktop key");
        let raw = B64.decode(encoded)?;
        ensure!(
            raw.len() == PUBLIC_BYTES && raw[0] == 4,
            "Invalid desktop key"
        );
        PublicKey::from_sec1_bytes(&raw)
            .map(Self)
            .map_err(|_| anyhow!("Invalid desktop key"))
    }

    pub fn seal(&self, device: &str, id: &str, data: &[u8]) -> Result<(String, ReplyKey)> {
        ensure!(
            data.len() <= 45980,
            "Shorten the message / 消息过长，请分段发送"
        );
        let secret =
            EphemeralSecret::try_generate().map_err(|_| anyhow!("Cannot generate request key"))?;
        let client = secret.public_key().to_uncompressed_point();
        let shared = secret.diffie_hellman(&self.0);
        let key = self.derive(&client, shared.raw_secret_bytes())?;
        let mut nonce = [0; 12];
        OsRng.fill_bytes(&mut nonce);
        let encrypted = Aes256Gcm::new((&*key).into())
            .encrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: data,
                    aad: format!("{DOMAIN}\nrequest\n{device}\n{id}").as_bytes(),
                },
            )
            .map_err(|_| anyhow!("Encryption failed"))?;
        let envelope = B64.encode([client.as_slice(), &nonce, &encrypted].concat());
        let reply = ReplyKey {
            key,
            aad: format!("{DOMAIN}\nreply\n{device}\n{id}"),
        };
        Ok((envelope, reply))
    }

    fn derive(&self, client: &[u8], shared: &[u8]) -> Result<Zeroizing<[u8; 32]>> {
        let mut key = Zeroizing::new([0; 32]);
        let desktop = self.0.to_uncompressed_point();
        Hkdf::<Sha256>::new(Some(DOMAIN.as_bytes()), shared)
            .expand_multi_info(&[&desktop, client], &mut *key)
            .map_err(|_| anyhow!("Cannot derive request key"))?;
        Ok(key)
    }
}

impl ReplyKey {
    pub fn open(self, payload: &str) -> Result<Vec<u8>> {
        ensure!(payload.len() <= 61440, "Invalid reply");
        let sealed = B64.decode(payload).map_err(|_| anyhow!("Invalid reply"))?;
        ensure!((28..=46028).contains(&sealed.len()), "Invalid reply");
        Aes256Gcm::new((&*self.key).into())
            .decrypt(
                Nonce::from_slice(&sealed[..12]),
                Payload {
                    msg: &sealed[12..],
                    aad: self.aad.as_bytes(),
                },
            )
            .map_err(|_| anyhow!("Invalid desktop reply / 电脑回复验证失败"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOST: &str =
        "BGsX0fLhLEJH-Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU";
    const CLIENT: &str =
        "BHzyexiNA09-ilI4AwS1GsPAiWnid_IbNaYLSPxHZpl4B3dVENuO0EApPZrGn3Qw27p9reY86YIpngS3nSJ4c9E";

    #[test]
    fn node_reply_requires_the_correct_device_request_and_direction() -> Result<()> {
        let desktop = DesktopKey::parse(HOST)?;
        let client = B64.decode(CLIENT)?;
        let key = desktop.derive(&client, &client[1..33])?;
        let response = "ECEyQ1RldoeYqbrLTL7XX-E-ET5aAgv5Ld0BByB_7ROYUeUtn7azZD3LBPI7NbS_2BH2ADKm";
        let open = |context| {
            ReplyKey {
                key: key.clone(),
                aad: format!("{DOMAIN}\n{context}"),
            }
            .open(response)
        };
        assert_eq!(open("reply\nhost\nid")?, br#"{"threads":[],"more":true}"#);
        for changed in [
            "request\nhost\nid",
            "reply\nother\nid",
            "reply\nhost\nother",
        ] {
            assert!(open(changed).is_err());
        }
        Ok(())
    }

    #[test]
    fn requests_use_fresh_keys_and_fit_the_relay() -> Result<()> {
        let host = DesktopKey::parse(HOST)?;
        let (one, reply) = host.seal("host", "id", b"hello")?;
        let (two, _) = host.seal("host", "id", b"hello")?;
        assert_ne!(
            B64.decode(&one)?[..PUBLIC_BYTES],
            B64.decode(two)?[..PUBLIC_BYTES]
        );
        assert!(reply.open(&one).is_err());
        assert!(host.seal("host", "id", &vec![0; 45980])?.0.len() <= 61440);
        assert!(host.seal("host", "id", &vec![0; 45981]).is_err());
        for invalid in [
            "",
            &format!("{HOST}="),
            &B64.encode([0; 65]),
            &B64.encode([4; 65]),
        ] {
            assert!(DesktopKey::parse(invalid).is_err());
        }
        Ok(())
    }
}
