use agrippa_protocol::{Envelope, MAX_WIRE_BYTES, PeerSignal};
use anyhow::{Result, bail};
use bytes::Bytes;
use std::sync::Arc;
use tokio::sync::mpsc;
use webrtc::{
    api::APIBuilder,
    data_channel::{RTCDataChannel, data_channel_state::RTCDataChannelState},
    ice_transport::{ice_candidate::RTCIceCandidateInit, ice_server::RTCIceServer},
    peer_connection::{
        RTCPeerConnection, configuration::RTCConfiguration,
        sdp::session_description::RTCSessionDescription,
    },
};

pub enum RtcEvent {
    Signal {
        peer: String,
        epoch: String,
        signal: PeerSignal,
    },
    Open {
        peer: String,
        epoch: String,
        channel: Arc<RTCDataChannel>,
    },
    Data {
        peer: String,
        epoch: String,
        envelope: Envelope,
    },
}
fn bind_channel(
    channel: Arc<RTCDataChannel>,
    peer: String,
    epoch: String,
    events: mpsc::Sender<RtcEvent>,
) {
    let (p, e, tx, dc) = (peer.clone(), epoch.clone(), events.clone(), channel.clone());
    channel.on_open(Box::new(move || {
        let _ = tx.try_send(RtcEvent::Open {
            peer: p.clone(),
            epoch: e.clone(),
            channel: dc.clone(),
        });
        Box::pin(async {})
    }));
    channel.on_message(Box::new(move |message| {
        if message.data.len() <= MAX_WIRE_BYTES
            && let Ok(envelope) = serde_json::from_slice::<Envelope>(&message.data)
        {
            let _ = events.try_send(RtcEvent::Data {
                peer: peer.clone(),
                epoch: epoch.clone(),
                envelope,
            });
        }
        Box::pin(async {})
    }));
}

pub struct Rtc {
    pc: Arc<RTCPeerConnection>,
    pub channel: Option<Arc<RTCDataChannel>>,
    remote_set: bool,
    candidates: Vec<RTCIceCandidateInit>,
}
impl Rtc {
    pub async fn new(
        peer: &str,
        epoch: &str,
        stun: &[String],
        events: mpsc::Sender<RtcEvent>,
    ) -> Result<Self> {
        let api = APIBuilder::new().build();
        let pc = Arc::new(
            api.new_peer_connection(RTCConfiguration {
                ice_servers: if stun.is_empty() {
                    vec![]
                } else {
                    vec![RTCIceServer {
                        urls: stun
                            .iter()
                            .filter(|u| u.starts_with("stun:") || u.starts_with("stuns:"))
                            .take(8)
                            .cloned()
                            .collect(),
                        ..Default::default()
                    }]
                },
                ..Default::default()
            })
            .await?,
        );
        let (p, e, tx) = (peer.to_owned(), epoch.to_owned(), events.clone());
        pc.on_ice_candidate(Box::new(move |candidate| {
            if let Some(candidate) = candidate
                && let Ok(candidate) = candidate
                    .to_json()
                    .ok()
                    .and_then(|c| serde_json::to_value(c).ok())
                    .ok_or(())
            {
                let _ = tx.try_send(RtcEvent::Signal {
                    peer: p.clone(),
                    epoch: e.clone(),
                    signal: PeerSignal::Candidate { candidate },
                });
            }
            Box::pin(async {})
        }));
        let (p, e, tx) = (peer.to_owned(), epoch.to_owned(), events);
        pc.on_data_channel(Box::new(move |channel| {
            if channel.label() == "agrippa-v1" {
                bind_channel(channel, p.clone(), e.clone(), tx.clone());
            }
            Box::pin(async {})
        }));
        Ok(Self {
            pc,
            channel: None,
            remote_set: false,
            candidates: Vec::new(),
        })
    }
    pub async fn offer(
        &mut self,
        peer: &str,
        epoch: &str,
        events: mpsc::Sender<RtcEvent>,
    ) -> Result<PeerSignal> {
        let channel = self.pc.create_data_channel("agrippa-v1", None).await?;
        bind_channel(channel.clone(), peer.into(), epoch.into(), events);
        self.channel = Some(channel);
        let offer = self.pc.create_offer(None).await?;
        let sdp = offer.sdp.clone();
        self.pc.set_local_description(offer).await?;
        Ok(PeerSignal::Offer { sdp })
    }
    async fn remote(&mut self, description: RTCSessionDescription) -> Result<()> {
        self.pc.set_remote_description(description).await?;
        self.remote_set = true;
        for candidate in self.candidates.drain(..) {
            self.pc.add_ice_candidate(candidate).await?;
        }
        Ok(())
    }
    pub async fn signal(&mut self, signal: PeerSignal) -> Result<Option<PeerSignal>> {
        match signal {
            PeerSignal::Offer { sdp } => {
                self.remote(RTCSessionDescription::offer(sdp)?).await?;
                let answer = self.pc.create_answer(None).await?;
                let sdp = answer.sdp.clone();
                self.pc.set_local_description(answer).await?;
                Ok(Some(PeerSignal::Answer { sdp }))
            }
            PeerSignal::Answer { sdp } => {
                self.remote(RTCSessionDescription::answer(sdp)?).await?;
                Ok(None)
            }
            PeerSignal::Candidate { candidate } => {
                if serde_json::to_vec(&candidate)?.len() > 4096 {
                    bail!("ICE candidate too large");
                }
                let candidate = serde_json::from_value(candidate)?;
                if self.remote_set {
                    self.pc.add_ice_candidate(candidate).await?;
                } else if self.candidates.len() < 128 {
                    self.candidates.push(candidate);
                } else {
                    bail!("too many ICE candidates");
                }
                Ok(None)
            }
            _ => Ok(None),
        }
    }
    pub async fn send(&self, envelope: &Envelope) -> Result<()> {
        let channel = self
            .channel
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("data channel not ready"))?;
        if channel.ready_state() != RTCDataChannelState::Open {
            bail!("data channel not open");
        }
        let bytes = serde_json::to_vec(envelope)?;
        if bytes.len() > MAX_WIRE_BYTES {
            bail!("envelope too large");
        }
        tokio::time::timeout(
            std::time::Duration::from_secs(1),
            channel.send(&Bytes::from(bytes)),
        )
        .await??;
        Ok(())
    }
    pub fn open(&self) -> bool {
        self.channel
            .as_ref()
            .is_some_and(|c| c.ready_state() == RTCDataChannelState::Open)
    }
    pub async fn close(&self) {
        let _ = self.pc.close().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use agrippa_protocol::{Ephemeral, Identity, PeerMessage};
    #[tokio::test]
    async fn real_loopback_datachannel_encrypted_roundtrip() {
        let (tx, mut rx) = mpsc::channel(256);
        let mut a = Rtc::new("b", "epoch", &[], tx.clone()).await.unwrap();
        let mut b = Rtc::new("a", "epoch", &[], tx.clone()).await.unwrap();
        let offer = a.offer("b", "epoch", tx).await.unwrap();
        let answer = b.signal(offer).await.unwrap().unwrap();
        a.signal(answer).await.unwrap();
        let ai = Identity::generate();
        let bi = Identity::generate();
        let ae = Ephemeral::new(&ai, "account", "a", "b", "epoch");
        let be = Ephemeral::new(&bi, "account", "b", "a", "epoch");
        let ac = ae
            .establish(&bi.public_key(), &be.hello, "account", "a", "b", "epoch")
            .unwrap();
        let bc = be
            .establish(&ai.public_key(), &ae.hello, "account", "b", "a", "epoch")
            .unwrap();
        let exchange = async {
            let mut sent = false;
            loop {
                let event = rx.recv().await.unwrap();
                match event {
                    RtcEvent::Signal { peer, signal, .. } => {
                        if peer == "b" {
                            b.signal(signal).await.unwrap();
                        } else {
                            a.signal(signal).await.unwrap();
                        }
                    }
                    RtcEvent::Open { peer, channel, .. } => {
                        if peer == "b" {
                            a.channel = Some(channel);
                        } else {
                            b.channel = Some(channel);
                        }
                    }
                    RtcEvent::Data { peer, envelope, .. } => {
                        if peer == "a" {
                            let PeerMessage::Request { id, payload, .. } =
                                bc.open(&envelope).unwrap()
                            else {
                                panic!("expected request")
                            };
                            b.send(
                                &bc.seal(
                                    &id,
                                    &PeerMessage::Response {
                                        id: id.clone(),
                                        ok: true,
                                        result: payload,
                                        error: None,
                                    },
                                )
                                .unwrap(),
                            )
                            .await
                            .unwrap();
                        } else {
                            assert!(matches!(
                                ac.open(&envelope).unwrap(),
                                PeerMessage::Response { ok: true, .. }
                            ));
                            break;
                        }
                    }
                }
                if a.open() && b.open() && !sent {
                    let message = PeerMessage::Request {
                        id: "request".into(),
                        method: "ping".into(),
                        payload: serde_json::json!({"encrypted":true}),
                    };
                    a.send(&ac.seal("request", &message).unwrap())
                        .await
                        .unwrap();
                    sent = true;
                }
            }
        };
        let result = tokio::time::timeout(std::time::Duration::from_secs(15), exchange).await;
        a.close().await;
        b.close().await;
        result.unwrap();
    }
}
