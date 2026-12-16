//! One-way, user-initiated transfer on the authenticated desktop peer channel.
//! Authorization and receipts are separate from the actual model data. Never
//! put the package or an untrusted peer response in a normal "result" event.
mod bundle;
use super::*;
use anyhow::ensure;
use bundle::Bundle;
use uuid::Uuid;
use zeroize::Zeroizing;

pub(super) const IPC_LIMIT: usize = bundle::LIMIT + 128 * 1024;
const CHUNK: usize = 10 * 1024;
const OFFER: &str = "models.offer.v1";
const PART: &str = "models.part.v1";
const LIFETIME: Duration = Duration::from_secs(90);

#[derive(Default)]
pub(super) struct Transfers {
    permit: Option<Permit>,
    sending: Option<Sending>,
    receiving: Option<Receiving>,
}
struct Permit {
    to: String,
    grant: String,
    handle: String,
    start: Instant,
}
struct Sending {
    to: String,
    transfer: String,
    request: String,
    start: Instant,
    bytes: Zeroizing<Vec<u8>>,
    offset: usize,
    count: usize,
}
struct Receiving {
    peer: String,
    epoch: String,
    transfer: String,
    start: Instant,
    size: usize,
    bytes: Zeroizing<Vec<u8>>,
    receipt: Option<Receipt>,
}
struct Receipt {
    handle: String,
    request: String,
    p2p: bool,
    count: usize,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Offer {
    transfer: String,
    size: usize,
    grant: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Part {
    transfer: String,
    offset: usize,
    data: String,
}

pub(super) fn is_model(message: &PeerMessage) -> bool {
    matches!(message,PeerMessage::Request{method,..} if method==OFFER || method==PART)
}
fn valid_receipt(status: &str, added: usize, skipped: usize, count: usize) -> bool {
    match status {
        "saved" => added.checked_add(skipped) == Some(count),
        "vault" | "failed" | "busy" | "invalid" => added == 0 && skipped == 0,
        _ => false,
    }
}

impl Bridge {
    fn model_peer(&self, peer: &str) -> bool {
        self.online
            && !self.upgrade_required
            && self
                .credentials
                .as_ref()
                .is_some_and(|c| c.device_id != peer)
            && self.devices.iter().any(|d| d.id == peer && d.online)
    }
    pub(super) async fn authorize_models(&mut self, to: String, password: String) -> Result<Value> {
        ensure!(self.models.sending.is_none(), "model_busy");
        self.models.permit = None;
        ensure!((12..=128).contains(&password.len()), "model_password");
        self.refresh().await?;
        ensure!(self.model_peer(&to), "model_offline");
        self.pinned_key(&to)
            .await
            .map_err(|_| anyhow::anyhow!("model_identity"))?;
        let (api, c) = self
            .api
            .as_ref()
            .zip(self.credentials.as_ref())
            .ok_or_else(|| anyhow::anyhow!("model_offline"))?;
        let grant = api.authorize_models(c, &to, password).await?;
        let handle = Uuid::new_v4().to_string();
        self.models.permit = Some(Permit {
            to,
            grant,
            handle: handle.clone(),
            start: Instant::now(),
        });
        Ok(json!({"permit":handle}))
    }
    pub(super) async fn send_models(
        &mut self,
        command: Value,
        to: String,
        handle: String,
        package: Value,
    ) -> Result<()> {
        let permit = self
            .models
            .permit
            .take()
            .filter(|p| {
                p.to == to && p.handle == handle && p.start.elapsed() < Duration::from_secs(30)
            })
            .ok_or_else(|| anyhow::anyhow!("model_unauthorized"))?;
        ensure!(self.models.sending.is_none(), "model_busy");
        ensure!(self.model_peer(&to), "model_offline");
        let bundle: Bundle =
            serde_json::from_value(package).map_err(|_| anyhow::anyhow!("model_invalid"))?;
        bundle.validate()?;
        let count = bundle.providers.len();
        let bytes = Zeroizing::new(
            serde_json::to_vec(&bundle).map_err(|_| anyhow::anyhow!("model_invalid"))?,
        );
        ensure!(bytes.len() <= bundle::LIMIT, "model_large");
        let transfer = Uuid::new_v4().to_string();
        let request = self
            .queue_peer_request(
                command,
                to.clone(),
                OFFER,
                json!({"transfer":transfer,"size":bytes.len(),"grant":permit.grant}),
            )
            .await?;
        self.models.sending = Some(Sending {
            to,
            transfer,
            request,
            start: Instant::now(),
            bytes,
            offset: 0,
            count,
        });
        Ok(())
    }
    // At most one 10 KiB part in flight. Existing retry/deduplication works
    // unchanged, even when switching between the encrypted relay and WebRTC.
    pub(super) async fn model_response(
        &mut self,
        pending: Pending,
        request: &str,
        ok: bool,
        reply: Value,
    ) {
        let Some(sending) = self.models.sending.take() else {
            return;
        };
        let command = pending.command_id;
        let result = self
            .advance_model_send(sending, &command, &pending.peer, request, ok, reply)
            .await;
        match result {
            Ok(None) => (),
            Ok(Some(value)) => self.result(command, Ok(value)).await,
            Err(error) => self.result(command, Err(error)).await,
        }
    }

    async fn advance_model_send(
        &mut self,
        mut sending: Sending,
        command: &Value,
        peer: &str,
        request: &str,
        ok: bool,
        reply: Value,
    ) -> Result<Option<Value>> {
        ensure!(
            sending.request == request && sending.to == peer && self.model_peer(peer),
            "model_offline"
        );
        ensure!(sending.start.elapsed() < LIFETIME, "model_timeout");
        ensure!(ok, "model_upgrade");
        match reply["status"].as_str() {
            Some("next") => {
                let offset = sending.offset;
                ensure!(
                    reply["offset"].as_u64() == Some(offset as u64) && offset < sending.bytes.len(),
                    "model_invalid"
                );
                let end = (offset + CHUNK).min(sending.bytes.len());
                let payload = json!({
                    "transfer": sending.transfer,
                    "offset": offset,
                    "data": B64.encode(&sending.bytes[offset..end]),
                });
                sending.offset = end;
                sending.request = self
                    .queue_peer_request(command.clone(), peer.into(), PART, payload)
                    .await?;
                self.models.sending = Some(sending);
                Ok(None)
            }
            Some("saved") => {
                let added = reply["added"].as_u64().filter(|n| *n <= 128);
                let skipped = reply["skipped"].as_u64().filter(|n| *n <= 128);
                ensure!(
                    sending.offset == sending.bytes.len()
                        && added
                            .zip(skipped)
                            .is_some_and(|(a, b)| a + b == sending.count as u64),
                    "model_invalid"
                );
                Ok(Some(json!({"added": added, "skipped": skipped})))
            }
            Some("busy") => bail!("model_busy"),
            Some("vault") => bail!("model_target_vault"),
            Some("unauthorized") => bail!("model_unauthorized"),
            Some("invalid") => bail!("model_invalid"),
            _ => bail!("model_failed"),
        }
    }

    async fn model_answer(&mut self, peer: &str, id: String, p2p: bool, result: Value) {
        let response = PeerMessage::Response {
            id: id.clone(),
            ok: true,
            result,
            error: None,
        };
        self.responses.insert(peer.into(), id, response.clone());
        if self.send_message(peer, &response, p2p).await.is_err() && p2p {
            let _ = self.send_message(peer, &response, false).await;
        }
    }

    pub(super) async fn model_request(
        &mut self,
        peer: &str,
        epoch: &str,
        id: String,
        method: &str,
        payload: Value,
        p2p: bool,
    ) {
        if !self.model_peer(peer) {
            return;
        }
        if let Some(response) = self.responses.get(peer, &id) {
            let _ = self.send_message(peer, &response, p2p).await;
            return;
        }
        if self.models.receiving.as_ref().is_some_and(|r| {
            r.peer == peer
                && r.epoch == epoch
                && r.receipt.as_ref().is_some_and(|ack| ack.request == id)
        }) {
            return;
        }
        let result = if method == OFFER {
            self.model_offer(peer, epoch, payload).await.map(Some)
        } else {
            self.model_part(peer, epoch, &id, payload, p2p).await
        };
        let response = match result {
            Ok(Some(v)) => v,
            Ok(None) => return, // Only the native vault can acknowledge durable storage.
            Err(e) => match e.to_string().as_str() {
                "model_vault" => json!({"status":"vault"}),
                "model_busy" => json!({"status":"busy"}),
                "model_unauthorized" => json!({"status":"unauthorized"}),
                _ => json!({"status":"invalid"}),
            },
        };
        self.model_answer(peer, id, p2p, response).await;
    }
    async fn model_offer(&mut self, peer: &str, epoch: &str, payload: Value) -> Result<Value> {
        ensure!(self.model_vault, "model_vault");
        let o: Offer = serde_json::from_value(payload)?;
        ensure!(
            (1..=bundle::LIMIT).contains(&o.size)
                && o.grant.len() == 43
                && Uuid::parse_str(&o.transfer).is_ok(),
            "invalid"
        );
        ensure!(self.models.receiving.is_none(), "model_busy");
        self.pinned_key(peer).await?;
        let (api, c) = self
            .api
            .as_ref()
            .zip(self.credentials.as_ref())
            .ok_or_else(|| anyhow::anyhow!("offline"))?;
        api.accept_models(c, peer, &o.grant)
            .await
            .map_err(|_| anyhow::anyhow!("model_unauthorized"))?;
        self.models.receiving = Some(Receiving {
            peer: peer.into(),
            epoch: epoch.into(),
            transfer: o.transfer,
            start: Instant::now(),
            size: o.size,
            bytes: Zeroizing::new(Vec::with_capacity(o.size)),
            receipt: None,
        });
        Ok(json!({"status":"next","offset":0}))
    }
    async fn model_part(
        &mut self,
        peer: &str,
        epoch: &str,
        id: &str,
        payload: Value,
        p2p: bool,
    ) -> Result<Option<Value>> {
        let part: Part = serde_json::from_value(payload)?;
        let r = self
            .models
            .receiving
            .as_mut()
            .filter(|r| {
                r.peer == peer
                    && r.epoch == epoch
                    && r.transfer == part.transfer
                    && r.receipt.is_none()
                    && r.start.elapsed() < LIFETIME
            })
            .ok_or_else(|| anyhow::anyhow!("invalid"))?;
        let data = Zeroizing::new(B64.decode(&part.data)?);
        ensure!(
            part.offset == r.bytes.len() && data.len() == CHUNK.min(r.size - r.bytes.len()),
            "invalid"
        );
        r.bytes.extend_from_slice(&data);
        if r.bytes.len() < r.size {
            return Ok(Some(json!({"status":"next","offset":r.bytes.len()})));
        }
        let mut r = self.models.receiving.take().unwrap();
        let bundle: Bundle = serde_json::from_slice(&r.bytes)?;
        bundle.validate()?;
        r.bytes.clear();
        // Fence disconnect, revocation or key changes while a large package was in transit.
        self.refresh().await?;
        ensure!(
            self.model_peer(peer) && self.peers.get(peer).is_some_and(|p| p.epoch == epoch),
            "model_unauthorized"
        );
        let c = self
            .credentials
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("offline"))?;
        let handle = Uuid::new_v4().to_string();
        r.receipt = Some(Receipt {
            handle: handle.clone(),
            request: id.into(),
            p2p,
            count: bundle.providers.len(),
        });
        self.models.receiving = Some(r);
        self.emit(json!({"event":"model_sync_incoming","receipt":handle,"from":peer,"account_id":c.account_id,
            "device_id":c.device_id,"package":bundle})).await;
        Ok(None)
    }
    pub(super) async fn model_receipt(
        &mut self,
        handle: String,
        status: String,
        added: usize,
        skipped: usize,
    ) -> Result<Value> {
        let r = self
            .models
            .receiving
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("model_invalid"))?;
        let ack = r
            .receipt
            .as_ref()
            .filter(|ack| ack.handle == handle && valid_receipt(&status, added, skipped, ack.count))
            .ok_or_else(|| anyhow::anyhow!("model_invalid"))?;
        ensure!(
            self.model_peer(&r.peer) && self.peers.get(&r.peer).is_some_and(|p| p.epoch == r.epoch),
            "model_offline"
        );
        let (peer, id, p2p) = (r.peer.clone(), ack.request.clone(), ack.p2p);
        self.models.receiving = None;
        self.model_answer(
            &peer,
            id,
            p2p,
            json!({"status":status,"added":added,"skipped":skipped}),
        )
        .await;
        Ok(json!({}))
    }
    pub(super) fn clear_sending(&mut self) {
        self.models.sending = None;
    }
    pub(super) async fn expire_models(&mut self) {
        if self.models.permit.as_ref().is_some_and(|p| {
            p.start.elapsed() >= Duration::from_secs(30) || !self.model_peer(&p.to)
        }) {
            self.models.permit = None;
        }
        if self.models.receiving.as_ref().is_some_and(|r| {
            r.start.elapsed() >= LIFETIME
                || !self.model_peer(&r.peer)
                || !self.peers.get(&r.peer).is_some_and(|p| p.epoch == r.epoch)
        }) {
            self.models.receiving = None;
        }
        if let Some(s) = &self.models.sending {
            let reason = if !self.model_peer(&s.to) {
                Some("model_offline")
            } else if s.start.elapsed() >= LIFETIME {
                Some("model_timeout")
            } else {
                None
            };
            if let Some(reason) = reason {
                if let Some(p) = self.pending.remove(&s.request) {
                    self.result(p.command_id, Err(anyhow::anyhow!(reason)))
                        .await;
                }
                self.models.sending = None;
            }
        }
    }
}
