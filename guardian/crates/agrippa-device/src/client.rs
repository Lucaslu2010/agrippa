use agrippa_protocol::*;
use anyhow::{Result, bail};
use futures_util::{SinkExt, StreamExt};
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::time::Duration;
use tokio::sync::mpsc;
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{Message, protocol::WebSocketConfig},
};

pub const DEFAULT_SERVER: &str = "https://agrippa.wh1spered.com";

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StoredCredentials {
    pub server: String,
    pub token: String,
    pub device_id: String,
    pub seed: String,
    pub username: String,
    pub account_id: String,
    /// Account-scoped TOFU pins; Swift stores this opaque credential JSON in Keychain.
    #[serde(default, skip_serializing_if = "std::collections::HashMap::is_empty")]
    pub pinned_keys: std::collections::HashMap<String, String>,
}
impl StoredCredentials {
    pub fn validate(&mut self) -> Result<()> {
        self.server = validate_server(&self.server)?;
        validate_token(&self.token)?;
        Identity::from_seed(&self.seed).map_err(|_| anyhow::anyhow!("invalid identity seed"))?;
        if self.device_id.is_empty()
            || self.device_id.len() > 128
            || self.account_id.is_empty()
            || self.account_id.len() > 128
            || self.username.len() > 256
        {
            bail!("invalid stored identity");
        }
        if self.pinned_keys.len() > 4096
            || self
                .pinned_keys
                .iter()
                .any(|(peer, key)| peer.is_empty() || peer.len() > 128 || key.len() > 64)
        {
            bail!("invalid peer pin store");
        }
        if serde_json::to_vec(self)?.len() > MAX_WIRE_BYTES - 128 {
            bail!("credential pin store exceeds helper wire bound");
        }
        Ok(())
    }
}
pub fn validate_token(token: &str) -> Result<()> {
    if token.is_empty()
        || token.len() > 4096
        || !token.bytes().all(|c| c.is_ascii_graphic())
        || reqwest::header::HeaderValue::from_str(token).is_err()
    {
        bail!("invalid token");
    }
    Ok(())
}
pub fn validate_server(server: &str) -> Result<String> {
    if server.len() > 2048 {
        bail!("server URL too long");
    }
    let url = Url::parse(server).map_err(|_| anyhow::anyhow!("invalid server URL"))?;
    let local = matches!(
        url.host_str(),
        Some("localhost" | "127.0.0.1" | "[::1]" | "::1")
    );
    if (url.scheme() != "https" && !(url.scheme() == "http" && local))
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
    {
        bail!("server must be an HTTPS origin (HTTP is allowed only on localhost)");
    }
    Ok(url.as_str().trim_end_matches('/').to_owned())
}

#[derive(Clone)]
pub struct Api {
    client: Client,
    pub server: String,
}
impl Api {
    pub fn new(server: &str) -> Result<Self> {
        Ok(Self {
            server: validate_server(server)?,
            client: Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(15))
                .build()?,
        })
    }
    async fn request<T: DeserializeOwned>(
        &self,
        method: reqwest::Method,
        path: &str,
        operation: &'static str,
        token: Option<&str>,
        body: Option<serde_json::Value>,
    ) -> Result<T> {
        let mut request = self
            .client
            .request(method, format!("{}/v1{path}", self.server));
        if let Some(token) = token {
            validate_token(token)?;
            request = request.bearer_auth(token);
        }
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request
            .send()
            .await
            .map_err(|_| anyhow::anyhow!("central request failed"))?;
        let status = response.status();
        if operation == "model.authorize" {
            match status {
                reqwest::StatusCode::UNPROCESSABLE_ENTITY => bail!("model_password"),
                reqwest::StatusCode::TOO_MANY_REQUESTS => bail!("model_rate"),
                reqwest::StatusCode::BAD_REQUEST => bail!("model_upgrade"),
                reqwest::StatusCode::NOT_FOUND => bail!("model_offline"),
                _ => {}
            }
        }
        if status == reqwest::StatusCode::UNAUTHORIZED {
            bail!("session expired; login required");
        }
        if status == reqwest::StatusCode::BAD_REQUEST {
            let advice = match operation {
                "sign-in" => "Use your Agrippa username and a password of 12–128 bytes.",
                "key.register" => "Check the system clock and update Agrippa and Central.",
                "chat sharing" => "Update both devices and reconnect.",
                _ => "Check your connection and update Agrippa.",
            };
            bail!("Agrippa Central rejected {operation} (HTTP 400). {advice}");
        }
        if !status.is_success() {
            bail!("central returned HTTP {}", status.as_u16());
        }
        let mut response = response;
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| anyhow::anyhow!("central response failed"))?
        {
            if bytes.len() + chunk.len() > MAX_WIRE_BYTES {
                bail!("central response too large");
            }
            bytes.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&bytes).map_err(|_| anyhow::anyhow!("invalid central response"))
    }
    pub async fn authenticate(&self, credentials: Credentials) -> Result<AuthResponse> {
        self.request(
            reqwest::Method::POST,
            "/auth/login",
            "sign-in",
            None,
            Some(serde_json::to_value(credentials)?),
        )
        .await
    }
    pub async fn me(&self, token: &str) -> Result<Account> {
        self.request(
            reqwest::Method::GET,
            "/me",
            "session check",
            Some(token),
            None,
        )
        .await
    }
    pub async fn devices(&self, token: &str) -> Result<Vec<Device>> {
        Ok(self
            .request::<DeviceList>(
                reqwest::Method::GET,
                "/devices",
                "device list",
                Some(token),
                None,
            )
            .await?
            .devices)
    }
    pub async fn companion_text(&self, token: &str, body: serde_json::Value) -> Result<String> {
        #[derive(Deserialize)]
        struct Reply {
            payload: String,
        }
        Ok(self
            .request::<Reply>(
                reqwest::Method::POST,
                "/companion",
                "chat sharing",
                Some(token),
                Some(body),
            )
            .await?
            .payload)
    }

    pub async fn register_device(
        &self,
        token: &str,
        account: &str,
        identity: &Identity,
        name: &str,
    ) -> Result<Device> {
        let challenge: Challenge = self
            .request(
                reqwest::Method::POST,
                "/devices/challenge",
                "device challenge",
                Some(token),
                Some(serde_json::json!({})),
            )
            .await?;
        let mut registration = DeviceRegistration {
            id: uuid::Uuid::new_v4().to_string(),
            name: name.into(),
            platform: std::env::consts::OS.into(),
            public_key: identity.public_key(),
            challenge: challenge.challenge,
            proof: String::new(),
        };
        registration.proof = identity.sign(&registration_message(account, &registration));
        self.request(
            reqwest::Method::POST,
            "/devices",
            "device registration",
            Some(token),
            Some(serde_json::to_value(registration)?),
        )
        .await
    }
    /// Submit only the fixed sync API to the authenticated configured origin.
    pub async fn sync(
        &self,
        credentials: &StoredCredentials,
        operation: String,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value> {
        const OPERATIONS: &[&str] = &[
            "session.create",
            "session.list",
            "session.get",
            "session.claim",
            "session.renew",
            "session.release",
            "session.publish",
            "snapshot.get",
            "blob.put",
            "blob.get",
            "events.poll",
            "extension.publish",
            "extension.get",
            "key.register",
            "key.list",
            "key.share",
            "key.envelopes",
        ];
        let Some(&label) = OPERATIONS
            .iter()
            .find(|&&label| label == operation)
            .filter(|_| payload.is_object())
        else {
            bail!("invalid sync operation or payload");
        };
        self.signed_sync(credentials, label, payload).await
    }

    // These methods never go through the runtime's general-purpose sync RPC.
    pub async fn authorize_models(
        &self,
        credentials: &StoredCredentials,
        recipient: &str,
        password: String,
    ) -> Result<String> {
        let reply = self
            .signed_sync(
                credentials,
                "model.authorize",
                serde_json::json!({"recipient":recipient,"password":password}),
            )
            .await?;
        reply["grant"]
            .as_str()
            .filter(|g| g.len() == 43)
            .map(str::to_owned)
            .ok_or_else(|| anyhow::anyhow!("model_upgrade"))
    }
    pub async fn accept_models(
        &self,
        credentials: &StoredCredentials,
        sender: &str,
        grant: &str,
    ) -> Result<()> {
        let reply = self
            .signed_sync(
                credentials,
                "model.consume",
                serde_json::json!({"sender":sender,"grant":grant}),
            )
            .await?;
        if reply["accepted"] != true {
            bail!("model_unauthorized")
        }
        Ok(())
    }
    async fn signed_sync(
        &self,
        credentials: &StoredCredentials,
        label: &'static str,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value> {
        let identity = Identity::from_seed(&credentials.seed)?;
        let mut request = SyncRequest {
            device_id: credentials.device_id.clone(),
            nonce: uuid::Uuid::new_v4().to_string(),
            timestamp_ms: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)?
                .as_millis()
                .try_into()?,
            operation: label.to_owned(),
            payload,
            proof: String::new(),
        };
        request.proof = identity.sign(&sync_signing_bytes(&request));
        self.request(
            reqwest::Method::POST,
            "/sync",
            label,
            Some(&credentials.token),
            Some(serde_json::to_value(request)?),
        )
        .await
    }
    pub async fn logout(&self, token: &str) -> Result<()> {
        let response = self
            .client
            .post(format!("{}/v1/auth/logout", self.server))
            .bearer_auth(token)
            .send()
            .await
            .map_err(|_| anyhow::anyhow!("central logout failed"))?;
        if !response.status().is_success() && response.status() != reqwest::StatusCode::UNAUTHORIZED
        {
            bail!("central logout failed");
        }
        Ok(())
    }
}

async fn socket_send(
    socket: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    message: Message,
) -> bool {
    matches!(
        tokio::time::timeout(Duration::from_secs(5), socket.send(message)).await,
        Ok(Ok(()))
    )
}

pub enum NetEvent {
    Frame(ServerFrame),
    Disconnected,
    Expired,
}
/// One bounded writer, one socket task; dropping/aborting its owner cancels reconnects.
pub async fn websocket(
    credentials: StoredCredentials,
    events: mpsc::Sender<NetEvent>,
    mut outgoing: mpsc::Receiver<ClientFrame>,
) {
    let identity = match Identity::from_seed(&credentials.seed) {
        Ok(i) => i,
        Err(_) => return,
    };
    let url = format!(
        "{}/v1/ws",
        credentials
            .server
            .replacen("https://", "wss://", 1)
            .replacen("http://", "ws://", 1)
    );
    let mut attempts = 0u32;
    loop {
        let config = WebSocketConfig {
            max_message_size: Some(MAX_WIRE_BYTES),
            max_frame_size: Some(MAX_WIRE_BYTES),
            ..Default::default()
        };
        let connected = tokio::time::timeout(
            Duration::from_secs(15),
            connect_async_with_config(&url, Some(config), false),
        )
        .await;
        let mut expired = false;
        if let Ok(Ok((mut socket, _))) = connected {
            let handshake = tokio::time::timeout(Duration::from_secs(10), async {
                let first = socket
                    .next()
                    .await
                    .ok_or_else(|| anyhow::anyhow!("closed"))??;
                let ServerFrame::Challenge { challenge } =
                    serde_json::from_slice::<ServerFrame>(&first.into_data())?
                else {
                    bail!("expected challenge")
                };
                let auth = ClientFrame::Auth {
                    token: credentials.token.clone(),
                    device_id: credentials.device_id.clone(),
                    proof: identity.sign(&websocket_message(&credentials.device_id, &challenge)),
                };
                socket
                    .send(Message::Text(serde_json::to_string(&auth)?))
                    .await?;
                let ready = socket
                    .next()
                    .await
                    .ok_or_else(|| anyhow::anyhow!("closed"))??;
                Ok::<_, anyhow::Error>(serde_json::from_slice::<ServerFrame>(&ready.into_data())?)
            })
            .await;
            match handshake {
                Ok(Ok(frame @ ServerFrame::Ready { .. })) => {
                    attempts = 0;
                    if events.send(NetEvent::Frame(frame)).await.is_err() {
                        return;
                    }
                    let mut heartbeat = tokio::time::interval(Duration::from_secs(20));
                    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                    let mut last_received = tokio::time::Instant::now();
                    loop {
                        tokio::select! {
                            frame = outgoing.recv() => {
                                let Some(frame) = frame else { let _ = socket.close(None).await; return; };
                                let Ok(text) = serde_json::to_string(&frame) else { continue; };
                                if text.len() > MAX_WIRE_BYTES { continue; }
                                if !socket_send(&mut socket, Message::Text(text)).await { break; }
                            }
                            frame = socket.next() => {
                                last_received = tokio::time::Instant::now();
                                match frame {
                                    Some(Ok(Message::Text(text))) => {
                                        if let Ok(frame) = serde_json::from_str::<ServerFrame>(&text) {
                                            if matches!(&frame, ServerFrame::Error { code, .. } if code == "unauthorized" || code == "session_expired" || code == "auth_failed") { expired = true; break; }
                                            if events.send(NetEvent::Frame(frame)).await.is_err() { return; }
                                        }
                                    }
                                    Some(Ok(Message::Ping(bytes))) => { if !socket_send(&mut socket, Message::Pong(bytes)).await { break; } }
                                    Some(Ok(Message::Pong(_))) => (),
                                    _ => break,
                                }
                            }
                            _ = heartbeat.tick() => {
                                if last_received.elapsed() > Duration::from_secs(65) || !socket_send(&mut socket, Message::Text("{\"type\":\"heartbeat\"}".into())).await { break; }
                            }
                        }
                    }
                }
                Ok(Ok(ServerFrame::Error { .. })) => expired = true,
                _ => (),
            }
        } else if let Ok(Err(tokio_tungstenite::tungstenite::Error::Http(response))) = connected {
            expired = response.status().as_u16() == 401 || response.status().as_u16() == 403;
        }
        if expired {
            let _ = events.send(NetEvent::Expired).await;
            return;
        }
        if events.send(NetEvent::Disconnected).await.is_err() {
            return;
        }
        // Never retain old peer traffic across socket epochs.
        while outgoing.try_recv().is_ok() {}
        let base = 500u64.saturating_mul(1u64 << attempts.min(6));
        let jitter = rand::random::<u64>() % (base / 2 + 1);
        attempts = attempts.saturating_add(1);
        tokio::time::sleep(Duration::from_millis(base + jitter)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn server_and_token_validation() {
        for bad in [
            "http://example.com",
            "https://u:p@example.com",
            "https://example.com/path",
            "https://example.com?token=secret",
            "file:///x",
            "http://localhost.evil",
        ] {
            assert!(validate_server(bad).is_err(), "{bad}");
        }
        for good in [
            DEFAULT_SERVER,
            "http://localhost:8000",
            "http://127.0.0.1:9000",
            "http://[::1]:9000",
        ] {
            assert!(validate_server(good).is_ok(), "{good}");
        }
        for bad in ["", "a\nb", "a b", "秘密"] {
            assert!(validate_token(bad).is_err());
        }
        assert!(validate_token("safe-session_token.1").is_ok());
    }
}
