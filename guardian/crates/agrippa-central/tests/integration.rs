mod support;
use agrippa_central::{App, Config, router};
use agrippa_protocol::{
    Account, AuthResponse, Challenge, ClientFrame, Device, DeviceList, DeviceRegistration,
    Envelope, Identity, MAX_WIRE_BYTES, ServerFrame, registration_message, websocket_message,
};
use futures_util::{SinkExt, StreamExt};
use reqwest::{Client, StatusCode};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};

#[tokio::test]
async fn math_assets_are_self_hosted_and_match_the_shared_renderer() {
    let f = Fixture::configured(60_000, true).await;
    for (path, expected) in [
        (
            "/math.js",
            include_str!("../../../native/desktop/GuardianUI/math.js"),
        ),
        (
            "/katex.min.js",
            include_str!("../../../native/desktop/GuardianUI/vendor/katex.min.js"),
        ),
        (
            "/LICENSE.katex",
            include_str!("../../../native/desktop/GuardianUI/vendor/LICENSE.katex"),
        ),
    ] {
        let response = f
            .client
            .get(format!("{}{}", f.url, path))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert!(
            response.headers()["content-security-policy"]
                .to_str()
                .unwrap()
                .contains("script-src 'self'")
        );
        assert_eq!(response.text().await.unwrap(), expected);
    }
    let html = f
        .client
        .get(format!("{}/", f.url))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(html.find("/katex.min.js").unwrap() < html.find("/math.js").unwrap());
    assert!(html.find("/math.js").unwrap() < html.find("/chat.js").unwrap());
}

#[tokio::test]
async fn trusted_proxy_separates_client_budgets_and_shares_login_register_budget() {
    let f = Fixture::configured(60_000, true).await;
    for n in 0..12 {
        let path = if n % 2 == 0 { "login" } else { "register" };
        let response = f
            .client
            .post(format!("{}/v1/auth/{path}", f.url))
            .header("origin", &f.origin)
            .header("x-real-ip", "203.0.113.1")
            .header("x-forwarded-for", format!("198.51.100.{n}"))
            .header("cf-connecting-ip", format!("192.0.2.{n}"))
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }
    for path in ["register", "login"] {
        let response = f
            .client
            .post(format!("{}/v1/auth/{path}", f.url))
            .header("origin", &f.origin)
            .header("x-real-ip", "::ffff:203.0.113.1")
            .json(&json!({"username":"different_name","password":"long-test-password"}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    }
    let response = f
        .client
        .post(format!("{}/v1/auth/register", f.url))
        .header("origin", &f.origin)
        .header("x-real-ip", "2001:db8::2")
        .json(&json!({"username":"other_client","password":"long-test-password"}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let auth = support::browser_auth(response).await;
    let response = f
        .client
        .post(format!("{}/v1/auth/login", f.url))
        .header("x-real-ip", "2001:db8::2")
        .json(&json!({"username":"other_client","password":"long-test-password"}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    // Other API routes do not need forwarding headers or share the auth budget.
    assert_eq!(
        f.client
            .get(format!("{}/health", f.url))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        f.client
            .get(format!("{}/v1/devices", f.url))
            .bearer_auth(&auth.token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        f.client
            .post(format!("{}/v1/auth/logout", f.url))
            .bearer_auth(&auth.token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
}

#[tokio::test]
async fn concurrent_same_username_from_distinct_clients_returns_conflict_not_500() {
    let f = Fixture::configured(60_000, true).await;
    // Two distinct trusted IPs avoid the per-IP password-work admission guard;
    // the global capacity is two, so both can reach the serialized transaction.
    let request = |ip: &'static str, username: &'static str| {
        let client = f.client.clone();
        let url = format!("{}/v1/auth/register", f.url);
        let origin = f.origin.clone();
        async move {
            client
                .post(url)
                .header("origin", origin)
                .header("x-real-ip", ip)
                .json(&json!({"username":username,"password":"synthetic-concurrent-password"}))
                .send()
                .await
                .unwrap()
        }
    };
    let (first, second) = tokio::join!(
        request("203.0.113.51", "Concurrent_User"),
        request("203.0.113.52", "concurrent_user")
    );
    let statuses = [first.status(), second.status()];
    assert_eq!(statuses.iter().filter(|s| **s == StatusCode::OK).count(), 1);
    assert_eq!(
        statuses
            .iter()
            .filter(|s| **s == StatusCode::CONFLICT)
            .count(),
        1
    );
    let (winner, loser) = if first.status() == StatusCode::OK {
        (first, second)
    } else {
        (second, first)
    };
    let auth = support::browser_auth(winner).await;
    assert_eq!(auth.account.username, "concurrent_user");
    let error: Value = loser.json().await.unwrap();
    assert_eq!(error["error"], "username_taken");
    // The successful account/session remains usable after the conflict.
    assert_eq!(
        f.client
            .get(format!("{}/v1/devices", f.url))
            .bearer_auth(auth.token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
}

#[tokio::test]
async fn direct_mode_ignores_spoofed_forwarding_headers() {
    let f = Fixture::new().await;
    for n in 0..12 {
        assert_eq!(
            f.client
                .post(format!("{}/v1/auth/login", f.url))
                .header("x-real-ip", format!("203.0.113.{n}"))
                .header("x-forwarded-for", "198.51.100.99")
                .header("cf-connecting-ip", "192.0.2.99")
                .json(&json!({}))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST
        );
    }
    assert_eq!(
        f.client
            .post(format!("{}/v1/auth/register", f.url))
            .header("origin", &f.origin)
            .header("x-real-ip", "203.0.113.200")
            .json(&json!({}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::TOO_MANY_REQUESTS
    );
}

#[tokio::test]
async fn trusted_proxy_rejects_missing_invalid_and_duplicate_client_ip() {
    let f = Fixture::configured(60_000, true).await;
    for path in ["login", "register"] {
        let request = || {
            f.client
                .post(format!("{}/v1/auth/{path}", f.url))
                .header("origin", &f.origin)
                .json(&json!({"username":"proxy_test","password":"long-test-password"}))
        };
        assert_eq!(
            request().send().await.unwrap().status(),
            StatusCode::BAD_REQUEST
        );
        for bad in [
            "not-an-ip",
            "203.0.113.1, 203.0.113.2",
            "203.0.113.1:80",
            "[::1]",
        ] {
            assert_eq!(
                request()
                    .header("x-real-ip", bad)
                    .send()
                    .await
                    .unwrap()
                    .status(),
                StatusCode::BAD_REQUEST
            );
        }
        assert_eq!(
            request()
                .header("x-real-ip", "203.0.113.1")
                .header("x-real-ip", "203.0.113.2")
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST
        );
    }
}

type Ws =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;
struct Fixture {
    app: Arc<App>,
    client: Client,
    url: String,
    origin: String,
    _dir: tempfile::TempDir,
    task: tokio::task::JoinHandle<()>,
}
impl Drop for Fixture {
    fn drop(&mut self) {
        self.task.abort();
    }
}
impl Fixture {
    async fn new() -> Self {
        Self::with_ttl(60_000).await
    }
    async fn with_ttl(ttl: u64) -> Self {
        Self::configured(ttl, false).await
    }
    async fn configured(ttl: u64, trust_loopback_proxy: bool) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let url = format!("http://{address}");
        let app = App::new(Config {
            bind: address,
            database: dir.path().join("state/agrippa.sqlite3"),
            public_origin: url.clone(),
            stun_urls: vec!["stun:127.0.0.1:3478".into()],
            session_ttl_ms: ttl,
            trust_loopback_proxy,
        })
        .unwrap();
        let server = router(app.clone());
        let task = tokio::spawn(async move {
            axum::serve(
                listener,
                server.into_make_service_with_connect_info::<std::net::SocketAddr>(),
            )
            .await
            .unwrap();
        });
        Self {
            app,
            client: Client::new(),
            url: url.clone(),
            origin: url,
            _dir: dir,
            task,
        }
    }
    async fn register(&self, username: &str) -> AuthResponse {
        let response = self
            .client
            .post(format!("{}/v1/auth/register", self.url))
            .header("origin", &self.origin)
            .json(&json!({"username":username,"password":"long-test-password"}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        support::browser_auth(response).await
    }
    async fn challenge(&self, auth: &AuthResponse) -> String {
        self.client
            .post(format!("{}/v1/devices/challenge", self.url))
            .bearer_auth(&auth.token)
            .json(&json!({}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<Challenge>()
            .await
            .unwrap()
            .challenge
    }
    async fn registration(
        &self,
        auth: &AuthResponse,
        key: &Identity,
        id: &str,
    ) -> DeviceRegistration {
        let mut r = DeviceRegistration {
            id: id.into(),
            name: "Test device".into(),
            platform: "test".into(),
            public_key: key.public_key(),
            challenge: self.challenge(auth).await,
            proof: String::new(),
        };
        r.proof = key.sign(&registration_message(&auth.account.id, &r));
        r
    }
    async fn device(&self, auth: &AuthResponse, key: &Identity) -> Device {
        let r = self
            .registration(auth, key, &uuid::Uuid::new_v4().to_string())
            .await;
        self.post_device(auth, &r)
            .await
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap()
    }
    async fn post_device(&self, auth: &AuthResponse, r: &DeviceRegistration) -> reqwest::Response {
        self.client
            .post(format!("{}/v1/devices", self.url))
            .bearer_auth(&auth.token)
            .json(r)
            .send()
            .await
            .unwrap()
    }
    async fn devices(&self, auth: &AuthResponse) -> DeviceList {
        self.client
            .get(format!("{}/v1/devices", self.url))
            .bearer_auth(&auth.token)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap()
    }
    async fn raw_ws(&self) -> Ws {
        connect_async(format!("{}/v1/ws", self.url.replace("http:", "ws:")))
            .await
            .unwrap()
            .0
    }
    async fn ws(&self, auth: &AuthResponse, device: &Device, key: &Identity) -> Ws {
        let mut ws = self.raw_ws().await;
        let ServerFrame::Challenge { challenge } = next_frame(&mut ws).await else {
            panic!("challenge missing");
        };
        send(
            &mut ws,
            &ClientFrame::Auth {
                token: auth.token.clone(),
                device_id: device.id.clone(),
                proof: key.sign(&websocket_message(&device.id, &challenge)),
            },
        )
        .await;
        let ServerFrame::Ready {
            account,
            device_id,
            stun_urls,
            desktop_protocol,
        } = next_frame(&mut ws).await
        else {
            panic!("Ready must precede presence/heartbeat")
        };
        assert_eq!(account.id, auth.account.id);
        assert_eq!(device_id, device.id);
        assert_eq!(stun_urls, vec!["stun:127.0.0.1:3478"]);
        assert_eq!(desktop_protocol, agrippa_protocol::DESKTOP_PROTOCOL);
        ws
    }
}
async fn send(ws: &mut Ws, frame: &ClientFrame) {
    ws.send(Message::Text(serde_json::to_string(frame).unwrap().into()))
        .await
        .unwrap();
}
async fn next_frame(ws: &mut Ws) -> ServerFrame {
    loop {
        let message = tokio::time::timeout(Duration::from_secs(4), ws.next())
            .await
            .expect("WS timeout")
            .expect("WS ended")
            .expect("WS failed");
        if let Message::Text(text) = message {
            return serde_json::from_str(&text).unwrap();
        }
    }
}
async fn next_matching(ws: &mut Ws, predicate: impl Fn(&ServerFrame) -> bool) -> ServerFrame {
    for _ in 0..100 {
        let frame = next_frame(ws).await;
        if predicate(&frame) {
            return frame;
        }
    }
    panic!("frame missing")
}
async fn closed(ws: &mut Ws) {
    tokio::time::timeout(Duration::from_secs(4), async {
        loop {
            match ws.next().await {
                None | Some(Err(_)) | Some(Ok(Message::Close(_))) => break,
                _ => {}
            }
        }
    })
    .await
    .expect("socket not revoked");
}

#[tokio::test]
async fn http_isolation_normalization_cookie_csrf_and_storage() {
    let f = Fixture::new().await;
    let a = f.register("ALICE_01").await;
    let b = f.register("bob_01").await;
    assert_eq!(a.account.username, "alice_01");
    assert_eq!(a.token.len(), 43);
    let key = Identity::generate();
    let d = f.device(&a, &key).await;
    assert!(f.devices(&b).await.devices.is_empty());
    let listed = f.devices(&a).await;
    assert_eq!(listed.devices.len(), 1);
    assert_eq!(listed.devices[0].id, d.id);
    let response = f
        .client
        .delete(format!("{}/v1/devices/{}", f.url, d.id))
        .bearer_auth(&b.token)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    let cookie = format!("__Host-agrippa_session={}", a.token);
    assert_eq!(
        f.client
            .get(format!("{}/v1/me", f.url))
            .header("Cookie", &cookie)
            .send()
            .await
            .unwrap()
            .json::<Account>()
            .await
            .unwrap()
            .id,
        a.account.id
    );
    for origin in [None, Some("https://evil.invalid")] {
        let mut req = f
            .client
            .post(format!("{}/v1/devices/challenge", f.url))
            .header("Cookie", &cookie)
            .json(&json!({}));
        if let Some(origin) = origin {
            req = req.header("Origin", origin);
        }
        assert_eq!(req.send().await.unwrap().status(), StatusCode::FORBIDDEN);
    }
    assert_eq!(
        f.client
            .post(format!("{}/v1/devices/challenge", f.url))
            .header("Cookie", &cookie)
            .header("Origin", &f.origin)
            .json(&json!({}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        f.client
            .post(format!("{}/v1/devices/challenge", f.url))
            .bearer_auth(&a.token)
            .header("Origin", "null")
            .json(&json!({}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    let login = f
        .client
        .post(format!("{}/v1/auth/login", f.url))
        .header("origin", &f.origin)
        .json(&json!({"username":"Alice_01","password":"long-test-password"}))
        .send()
        .await
        .unwrap();
    assert_eq!(login.status(), StatusCode::OK);
    let set_cookie = login.headers().get("set-cookie").unwrap().to_str().unwrap();
    for attribute in ["Secure", "HttpOnly", "SameSite=Strict", "Path=/"] {
        assert!(set_cookie.contains(attribute));
    }
    let t = a.token.clone();
    f.app.db(move |conn| {
        let (hash,digest):(String,String)=conn.query_row("SELECT a.password_hash,s.digest FROM accounts a JOIN sessions s ON s.account_id=a.id LIMIT 1",[],|r|Ok((r.get(0)?,r.get(1)?)))?;
        assert!(hash.starts_with("$argon2id$"));assert_ne!(digest,t);assert_ne!(hash,"long-test-password");
        let fk:i32=conn.query_row("PRAGMA foreign_keys",[],|r|r.get(0))?;assert_eq!(fk,1);
        let journal:String=conn.query_row("PRAGMA journal_mode",[],|r|r.get(0))?;assert_eq!(journal,"wal");Ok(())
    }).await.unwrap();
    use std::os::unix::fs::PermissionsExt;
    assert_eq!(
        std::fs::metadata(&f.app.config.database)
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
    assert_eq!(
        std::fs::metadata(f.app.config.database.parent().unwrap())
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o700
    );
    let a_id = a.account.id.clone();
    let b_id = b.account.id.clone();
    f.app
        .db(move |conn| {
            let a: String = conn.query_row(
                "SELECT password_hash FROM accounts WHERE id=?1",
                [a_id],
                |r| r.get(0),
            )?;
            let b: String = conn.query_row(
                "SELECT password_hash FROM accounts WHERE id=?1",
                [b_id],
                |r| r.get(0),
            )?;
            assert_ne!(a, b);
            Ok(())
        })
        .await
        .unwrap();
}

#[tokio::test]
async fn proof_challenge_binding_replay_expiry_and_device_id_ownership() {
    let f = Fixture::new().await;
    let a = f.register("alice").await;
    let b = f.register("bob").await;
    let key = Identity::generate();
    let wrong = Identity::generate();
    let id = uuid::Uuid::new_v4().to_string();
    let mut r = f.registration(&a, &key, &id).await;
    let stolen = r.clone();
    assert_eq!(
        f.post_device(&b, &stolen).await.status(),
        StatusCode::BAD_REQUEST
    );
    r.proof = wrong.sign(&registration_message(&a.account.id, &r));
    assert_eq!(f.post_device(&a, &r).await.status(), StatusCode::FORBIDDEN);
    r.proof = key.sign(&registration_message(&a.account.id, &r));
    assert_eq!(
        f.post_device(&a, &r).await.status(),
        StatusCode::BAD_REQUEST
    ); // failed proof consumed it
    let mut valid = f.registration(&a, &key, &id).await;
    assert_eq!(f.post_device(&a, &valid).await.status(), StatusCode::OK);
    assert_eq!(
        f.post_device(&a, &valid).await.status(),
        StatusCode::BAD_REQUEST
    );
    let takeover = f.registration(&b, &key, &id).await;
    assert_eq!(
        f.post_device(&b, &takeover).await.status(),
        StatusCode::CONFLICT
    );
    let takeover = f.registration(&a, &wrong, &id).await;
    assert_eq!(
        f.post_device(&a, &takeover).await.status(),
        StatusCode::CONFLICT
    );
    valid = f.registration(&a, &key, &id).await;
    valid.name = "Renamed".into();
    valid.proof = key.sign(&registration_message(&a.account.id, &valid));
    assert_eq!(
        f.post_device(&a, &valid)
            .await
            .json::<Device>()
            .await
            .unwrap()
            .name,
        "Renamed"
    );
    let login: AuthResponse = f
        .client
        .post(format!("{}/v1/auth/login", f.url))
        .json(&json!({"username":"alice","password":"long-test-password"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let bound = f
        .registration(&a, &key, &uuid::Uuid::new_v4().to_string())
        .await;
    assert_eq!(
        f.post_device(&login, &bound).await.status(),
        StatusCode::BAD_REQUEST
    );
    let expired = f
        .registration(&a, &key, &uuid::Uuid::new_v4().to_string())
        .await;
    let ch = expired.challenge.clone();
    f.app
        .db(move |conn| {
            conn.execute(
                "UPDATE challenges SET expires_at_ms=0 WHERE challenge=?1",
                [ch],
            )?;
            Ok(())
        })
        .await
        .unwrap();
    assert_eq!(
        f.post_device(&a, &expired).await.status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(f.devices(&a).await.devices.len(), 1);
    assert_eq!(
        f.client
            .delete(format!("{}/v1/devices/{id}", f.url))
            .bearer_auth(&a.token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    let reuse = f.registration(&b, &wrong, &id).await;
    assert_eq!(
        f.post_device(&b, &reuse).await.status(),
        StatusCode::CONFLICT
    ); // ID claims survive revocation
    let restore = f.registration(&a, &key, &id).await;
    assert_eq!(f.post_device(&a, &restore).await.status(), StatusCode::OK);
}

#[tokio::test]
async fn websocket_account_isolation_trusted_sender_and_opaque_relay() {
    let f = Fixture::new().await;
    let a = f.register("alice").await;
    let b = f.register("bob").await;
    let ka = Identity::generate();
    let kb = Identity::generate();
    let kc = Identity::generate();
    let da = f.device(&a, &ka).await;
    let db = f.device(&a, &kb).await;
    let dc = f.device(&b, &kc).await;
    let offline = f.device(&a, &Identity::generate()).await;
    let mut wa = f.ws(&a, &da, &ka).await;
    let mut wb = f.ws(&a, &db, &kb).await;
    let mut wc = f.ws(&b, &dc, &kc).await;
    let presence=next_matching(&mut wa,|v|matches!(v,ServerFrame::Presence {devices} if devices.iter().filter(|d|d.online).count()==2)).await;
    if let ServerFrame::Presence { devices } = presence {
        assert_eq!(devices.len(), 3);
        assert!(!devices.iter().any(|d| d.id == dc.id));
    }
    let foreign_presence =
        next_matching(&mut wc, |v| matches!(v, ServerFrame::Presence { .. })).await;
    if let ServerFrame::Presence { devices } = foreign_presence {
        assert_eq!(devices.len(), 1);
        assert_eq!(devices[0].id, dc.id);
    }
    wa.send(Message::Text(json!({"type":"signal","to":db.id,"from":dc.id,"owner":b.account.id,"connection_id":"test","body":{"sdp":"opaque"}}).to_string().into())).await.unwrap();
    let signal = next_matching(&mut wb, |v| matches!(v, ServerFrame::Signal { .. })).await;
    if let ServerFrame::Signal {
        from,
        connection_id,
        body,
    } = signal
    {
        assert_eq!(from, da.id);
        assert_eq!(connection_id, "test");
        assert_eq!(body, json!({"sdp":"opaque"}));
    }
    let envelope = Envelope {
        message_id: "opaque-id".into(),
        nonce: "not-parsed-by-central".into(),
        ciphertext: "opaque-body".into(),
    };
    send(
        &mut wa,
        &ClientFrame::Relay {
            to: db.id.clone(),
            connection_id: "relay".into(),
            envelope: envelope.clone(),
        },
    )
    .await;
    if let ServerFrame::Relay {
        from,
        envelope: received,
        ..
    } = next_matching(&mut wb, |v| matches!(v, ServerFrame::Relay { .. })).await
    {
        assert_eq!(from, da.id);
        assert_eq!(
            serde_json::to_value(received).unwrap(),
            serde_json::to_value(envelope.clone()).unwrap()
        );
    }
    let mut generic = None;
    for target in [&dc.id, &offline.id, &uuid::Uuid::new_v4().to_string()] {
        for relay in [false, true] {
            let frame = if relay {
                ClientFrame::Relay {
                    to: target.clone(),
                    connection_id: "x".into(),
                    envelope: envelope.clone(),
                }
            } else {
                ClientFrame::Signal {
                    to: target.clone(),
                    connection_id: "x".into(),
                    body: json!({}),
                }
            };
            send(&mut wa, &frame).await;
            let error = serde_json::to_value(
                next_matching(&mut wa, |v| matches!(v, ServerFrame::Error { .. })).await,
            )
            .unwrap();
            if let Some(ref expected) = generic {
                assert_eq!(expected, &error);
            } else {
                generic = Some(error);
            }
        }
    }
    // A foreign account never receives a signal, relay, or another account's presence.
    while let Ok(Some(Ok(Message::Text(text)))) =
        tokio::time::timeout(Duration::from_millis(150), wc.next()).await
    {
        let frame: ServerFrame = serde_json::from_str(&text).unwrap();
        assert!(matches!(
            frame,
            ServerFrame::Heartbeat | ServerFrame::Presence { .. }
        ));
    }
}

#[tokio::test]
async fn websocket_proof_owner_logout_and_device_revocation() {
    let f = Fixture::new().await;
    let a = f.register("alice").await;
    let b = f.register("bob").await;
    let key = Identity::generate();
    let device = f.device(&a, &key).await;
    for (auth, proof_key) in [(&b, &key), (&a, &Identity::generate())] {
        let mut ws = f.raw_ws().await;
        let ServerFrame::Challenge { challenge } = next_frame(&mut ws).await else {
            panic!()
        };
        send(
            &mut ws,
            &ClientFrame::Auth {
                token: auth.token.clone(),
                device_id: device.id.clone(),
                proof: proof_key.sign(&websocket_message(&device.id, &challenge)),
            },
        )
        .await;
        assert!(
            matches!(next_frame(&mut ws).await,ServerFrame::Error {code,..} if code=="unauthorized")
        );
        closed(&mut ws).await;
    }
    let login: AuthResponse = f
        .client
        .post(format!("{}/v1/auth/login", f.url))
        .json(&json!({"username":"alice","password":"long-test-password"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let mut ws = f.ws(&a, &device, &key).await;
    assert_eq!(
        f.client
            .post(format!("{}/v1/auth/logout", f.url))
            .bearer_auth(&a.token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    closed(&mut ws).await;
    assert_eq!(
        f.client
            .get(format!("{}/v1/me", f.url))
            .bearer_auth(&a.token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(f.devices(&login).await.devices.len(), 1); // only that session revoked
    let mut ws = f.ws(&login, &device, &key).await;
    assert_eq!(
        f.client
            .delete(format!("{}/v1/devices/{}", f.url, device.id))
            .bearer_auth(&login.token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    closed(&mut ws).await;
    assert!(f.devices(&login).await.devices.is_empty());
    let mut ws = f.raw_ws().await;
    let ServerFrame::Challenge { challenge } = next_frame(&mut ws).await else {
        panic!()
    };
    send(
        &mut ws,
        &ClientFrame::Auth {
            token: login.token,
            device_id: device.id.clone(),
            proof: key.sign(&websocket_message(&device.id, &challenge)),
        },
    )
    .await;
    assert!(matches!(
        next_frame(&mut ws).await,
        ServerFrame::Error { .. }
    ));
}

#[tokio::test]
async fn replacement_generation_survives_old_socket_cleanup() {
    let f = Fixture::new().await;
    let a = f.register("alice").await;
    let k1 = Identity::generate();
    let k2 = Identity::generate();
    let d1 = f.device(&a, &k1).await;
    let d2 = f.device(&a, &k2).await;
    let mut old = f.ws(&a, &d1, &k1).await;
    let mut new = f.ws(&a, &d1, &k1).await;
    closed(&mut old).await;
    let mut other = f.ws(&a, &d2, &k2).await;
    assert!(f.devices(&a).await.devices.iter().all(|d| d.online));
    send(
        &mut other,
        &ClientFrame::Signal {
            to: d1.id.clone(),
            connection_id: "new-generation".into(),
            body: json!({"ok":true}),
        },
    )
    .await;
    assert!(
        matches!(next_matching(&mut new,|f|matches!(f,ServerFrame::Signal {..})).await,ServerFrame::Signal {connection_id,..} if connection_id=="new-generation")
    );
}

#[tokio::test]
async fn expired_session_closes_socket_and_denies_http() {
    let f = Fixture::with_ttl(2200).await;
    let a = f.register("alice").await;
    let key = Identity::generate();
    let d = f.device(&a, &key).await;
    let mut ws = f.ws(&a, &d, &key).await;
    closed(&mut ws).await;
    assert_eq!(
        f.client
            .get(format!("{}/v1/me", f.url))
            .bearer_auth(&a.token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn desktop_client_metadata_is_public_and_matches_the_runtime() {
    let f = Fixture::new().await;
    let response = f
        .client
        .get(format!("{}/oauth/client-metadata.json", f.url))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["content-type"], "application/json");
    let metadata: Value = response.json().await.unwrap();
    assert_eq!(
        metadata["client_id"],
        "https://agrippa.wh1spered.com/oauth/client-metadata.json"
    );
    assert_eq!(metadata["client_name"], "Agrippa Runtime");
    assert_eq!(
        metadata["logo_uri"],
        "https://agrippa.wh1spered.com/mark.png"
    );
    assert_eq!(metadata["token_endpoint_auth_method"], "none");
    let callbacks = metadata["redirect_uris"].as_array().unwrap();
    assert_eq!(callbacks.len(), 10);
    assert!(callbacks.iter().all(|uri| {
        let uri = reqwest::Url::parse(uri.as_str().unwrap()).unwrap();
        matches!(uri.host_str(), Some("localhost" | "127.0.0.1"))
            && uri.path() == "/callback"
            && matches!(uri.port(), Some(27890..=27894))
    }));
}

#[tokio::test]
async fn malformed_binary_oversize_and_web_security_headers() {
    let f = Fixture::new().await;
    let a = f.register("alice").await;
    let key = Identity::generate();
    let d = f.device(&a, &key).await;
    let page = f.client.get(&f.url).send().await.unwrap();
    let csp = page
        .headers()
        .get("content-security-policy")
        .unwrap()
        .to_str()
        .unwrap();
    assert!(!csp.contains("unsafe-inline"));
    assert!(csp.contains("frame-ancestors 'none'"));
    assert_eq!(page.headers()["cache-control"], "no-store");
    let page = page.text().await.unwrap();
    assert!(page.contains("src=\"/app.js\""));
    assert!(!page.contains("<script>"));
    let mut request = format!("{}/v1/ws", f.url.replace("http:", "ws:"))
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert("Origin", "https://evil.invalid".parse().unwrap());
    assert!(connect_async(request).await.is_err());
    let mut ws = f.ws(&a, &d, &key).await;
    for text in ["not json", "{}"] {
        ws.send(Message::Text(text.into())).await.unwrap();
        assert!(
            matches!(next_matching(&mut ws,|f|matches!(f,ServerFrame::Error {..})).await,ServerFrame::Error {code,..} if code=="invalid_frame")
        );
    }
    ws.send(Message::Binary(vec![1, 2, 3].into()))
        .await
        .unwrap();
    assert!(matches!(
        next_matching(&mut ws, |f| matches!(f, ServerFrame::Error { .. })).await,
        ServerFrame::Error { .. }
    ));
    closed(&mut ws).await;
    let mut ws = f.ws(&a, &d, &key).await;
    ws.send(Message::Text("x".repeat(MAX_WIRE_BYTES + 1).into()))
        .await
        .unwrap();
    closed(&mut ws).await;
    let response = f
        .client
        .post(format!("{}/v1/devices", f.url))
        .bearer_auth(&a.token)
        .header("Content-Type", "application/json")
        .body("x".repeat(MAX_WIRE_BYTES + 1))
        .send()
        .await
        .unwrap();
    assert!(response.status().is_client_error());
    assert!(
        response
            .json::<Value>()
            .await
            .unwrap()
            .get("error")
            .is_some()
    );
}

#[tokio::test]
async fn credential_validation_rate_limit_and_device_cap() {
    let f = Fixture::new().await;
    for (username, password) in [
        ("ab", "long-test-password"),
        ("non ascii名字", "long-test-password"),
        ("alice", "short"),
    ] {
        let response = f
            .client
            .post(format!("{}/v1/auth/register", f.url))
            .header("origin", &f.origin)
            .json(&json!({"username":username,"password":password}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }
    let a = f.register("alice").await;
    let key = Identity::generate();
    for _ in 0..32 {
        f.device(&a, &key).await;
    }
    let over = f
        .registration(&a, &key, &uuid::Uuid::new_v4().to_string())
        .await;
    assert_eq!(
        f.post_device(&a, &over).await.status(),
        StatusCode::CONFLICT
    );
    let existing = f.devices(&a).await.devices[0].id.clone();
    let update = f.registration(&a, &key, &existing).await;
    assert_eq!(f.post_device(&a, &update).await.status(), StatusCode::OK);
    for _ in 0..9 {
        let response = f
            .client
            .post(format!("{}/v1/auth/login", f.url))
            .json(&json!({"username":"bad","password":"short"}))
            .send()
            .await
            .unwrap();
        if response.status() == StatusCode::TOO_MANY_REQUESTS {
            return;
        }
    }
    panic!("expected per-IP rate limiting");
}

#[tokio::test]
async fn websocket_challenge_replay_cookie_logout_and_persistence() {
    let f = Fixture::new().await;
    let a = f.register("alice").await;
    let key = Identity::generate();
    let d = f.device(&a, &key).await;
    let mut first = f.raw_ws().await;
    let ServerFrame::Challenge { challenge } = next_frame(&mut first).await else {
        panic!()
    };
    let proof = key.sign(&websocket_message(&d.id, &challenge));
    send(
        &mut first,
        &ClientFrame::Auth {
            token: a.token.clone(),
            device_id: d.id.clone(),
            proof: proof.clone(),
        },
    )
    .await;
    assert!(matches!(
        next_frame(&mut first).await,
        ServerFrame::Ready { .. }
    ));
    let mut second = f.raw_ws().await;
    let ServerFrame::Challenge { challenge: other } = next_frame(&mut second).await else {
        panic!()
    };
    assert_ne!(challenge, other);
    send(
        &mut second,
        &ClientFrame::Auth {
            token: a.token.clone(),
            device_id: d.id.clone(),
            proof,
        },
    )
    .await;
    assert!(matches!(
        next_frame(&mut second).await,
        ServerFrame::Error { .. }
    ));
    closed(&mut second).await;
    let reopened = App::new(f.app.config.clone()).unwrap();
    let digest = agrippa_central::auth::digest(&a.token);
    let owner = a.account.id.clone();
    reopened
        .db(move |conn| {
            assert_eq!(
                agrippa_central::store::session(conn, &digest)?.account.id,
                owner
            );
            let devices = agrippa_central::store::devices(conn, &owner)?;
            assert_eq!(devices.len(), 1);
            assert!(!devices[0].online);
            Ok(())
        })
        .await
        .unwrap();
    let cookie = format!("__Host-agrippa_session={}", a.token);
    for origin in [None, Some("https://evil.invalid")] {
        let mut request = f
            .client
            .post(format!("{}/v1/auth/logout", f.url))
            .header("Cookie", &cookie);
        if let Some(origin) = origin {
            request = request.header("Origin", origin);
        }
        assert_eq!(
            request.send().await.unwrap().status(),
            StatusCode::FORBIDDEN
        );
    }
    assert_eq!(
        f.client
            .post(format!("{}/v1/auth/logout", f.url))
            .header("Cookie", &cookie)
            .header("Origin", &f.origin)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    closed(&mut first).await;
    assert_eq!(
        f.client
            .get(format!("{}/v1/me", f.url))
            .header("Cookie", &cookie)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
}

// This helper is invoked only as a child process by the persistence regression.
// It deliberately does not call Store::open: it owns a single SQLite connection
// in a separate process, just like an external maintenance client.
#[test]
fn sqlite_external_process_probe() {
    let Some(path) = std::env::var_os("AGRIPPA_SQLITE_PROBE_PATH") else {
        return;
    };
    let phase = std::env::var("AGRIPPA_SQLITE_PROBE_PHASE").unwrap();
    let conn = rusqlite::Connection::open(path).unwrap();
    conn.busy_timeout(Duration::from_secs(3)).unwrap();
    conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
    let username = if phase == "delete" {
        "before_external_close"
    } else {
        "after_external_close"
    };
    let count: i64 = conn
        .query_row(
            "SELECT count(*) FROM accounts WHERE username=?1",
            [username],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        count, 1,
        "a fresh process must see the live service's committed account"
    );
    if phase == "delete" {
        assert_eq!(
            conn.execute("DELETE FROM accounts WHERE username=?1", [username])
                .unwrap(),
            1
        );
    }
    conn.close().unwrap();
}

async fn external_sqlite_probe(path: &std::path::Path, phase: &str) {
    let output = tokio::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "sqlite_external_process_probe", "--nocapture"])
        .env("AGRIPPA_SQLITE_PROBE_PATH", path)
        .env("AGRIPPA_SQLITE_PROBE_PHASE", phase)
        .output()
        .await
        .unwrap();
    assert!(
        output.status.success(),
        "external SQLite probe failed: {}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

#[tokio::test]
async fn sqlite_wal_persists_after_an_independent_process_closes() {
    let f = Fixture::new().await;
    let before = f.register("before_external_close").await;
    external_sqlite_probe(&f.app.config.database, "delete").await;
    // The service must observe the independent process's committed cleanup.
    assert_eq!(
        f.client
            .get(format!("{}/v1/me", f.url))
            .bearer_auth(&before.token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    let after = f.register("after_external_close").await;
    assert_eq!(
        f.client
            .get(format!("{}/v1/me", f.url))
            .bearer_auth(&after.token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    // Keep the service alive while a newly spawned process reads its later write.
    external_sqlite_probe(&f.app.config.database, "read").await;
    external_sqlite_probe(&f.app.config.database, "read").await;
    assert!(f.app.config.database.with_extension("sqlite3-wal").exists());
    assert!(f.app.config.database.with_extension("sqlite3-shm").exists());
}

#[tokio::test]
async fn websocket_authentication_deadline() {
    let f = Fixture::new().await;
    let mut ws = f.raw_ws().await;
    assert!(matches!(
        next_frame(&mut ws).await,
        ServerFrame::Challenge { .. }
    ));
    tokio::time::timeout(Duration::from_secs(12),async {loop {match ws.next().await {None|Some(Err(_))|Some(Ok(Message::Close(_)))=>break,Some(Ok(Message::Text(text)))=>assert!(matches!(serde_json::from_str::<ServerFrame>(&text).unwrap(),ServerFrame::Error {code,..} if code=="unauthorized")),_=>{}}}}).await.expect("unauthenticated connection must expire");
}

#[tokio::test]
async fn website_only_registration_password_and_device_management() {
    let f = Fixture::new().await;
    let endpoint = |path: &str| format!("{}/v1/{}", f.url, path);
    let register = || {
        f.client
            .post(endpoint("auth/register"))
            .json(&json!({"username":"alice","password":"long-test-password"}))
    };
    for request in [
        register(),
        register().header("origin", "https://other.invalid"),
        register()
            .header("origin", &f.origin)
            .header("sec-fetch-site", "cross-site"),
        register().header("origin", &f.origin).bearer_auth("unused"),
    ] {
        assert_eq!(
            request.send().await.unwrap().status(),
            StatusCode::FORBIDDEN
        );
    }
    let web = f.register("alice").await;
    let cookie = format!("__Host-agrippa_session={}", web.token);
    let post = |path: &str| {
        f.client
            .post(endpoint(path))
            .header("cookie", &cookie)
            .header("origin", &f.origin)
    };
    let login = |password: &str| {
        f.client
            .post(endpoint("auth/login"))
            .json(&json!({"username":"alice","password":password}))
    };
    let other = login("long-test-password")
        .send()
        .await
        .unwrap()
        .json::<AuthResponse>()
        .await
        .unwrap();
    let key = Identity::generate();
    let device = f.device(&other, &key).await;
    let mut socket = f.ws(&other, &device, &key).await;
    let rename = |name: &str| {
        f.client
            .patch(endpoint(&format!("devices/{}", device.id)))
            .header("cookie", &cookie)
            .header("origin", &f.origin)
            .json(&json!({"name":name}))
    };
    assert_eq!(
        rename("  ").send().await.unwrap().status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        rename(" 书房 Mac ").send().await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(f.devices(&web).await.devices[0].name, "书房 Mac");
    assert_eq!(
        post("auth/logout-others").send().await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    closed(&mut socket).await;
    let me = |token: &str| f.client.get(endpoint("me")).bearer_auth(token);
    assert_eq!(
        me(&web.token).send().await.unwrap().status(),
        StatusCode::OK
    );
    assert_eq!(
        me(&other.token).send().await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    let change = |old: &str| {
        post("auth/password")
            .json(&json!({"current_password":old,"new_password":"updated-test-password"}))
    };
    assert_eq!(
        change("incorrect-password").send().await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        change("long-test-password").send().await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        me(&web.token).send().await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        login("long-test-password").send().await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        login("updated-test-password")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
}

#[tokio::test]
async fn companion_is_account_scoped_and_bound_to_the_live_desktop_key() {
    let f = Fixture::new().await;
    let a = f.register("alice").await;
    let b = f.register("bob").await;
    let key = Identity::generate();
    let device = f.device(&a, &key).await;
    let mut ws = f.ws(&a, &device, &key).await;
    let send_text = |token: &str| {
        f.client.post(format!("{}/v1/companion",f.url))
        .bearer_auth(token)
        .json(&json!({"device_id":device.id,"request_id":uuid::Uuid::new_v4().to_string(),"payload":"A".repeat(128)}))
    };
    assert_eq!(
        send_text(&a.token).send().await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
    let public =
        "BGsX0fLhLEJH-Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU";
    let enable = ClientFrame::CompanionMode {
        public_key: Some(public.to_owned()),
    };
    send(&mut ws, &enable).await;
    next_matching(
        &mut ws,
        |frame| matches!(frame,ServerFrame::Presence{devices} if devices[0].chat_available),
    )
    .await;
    let advertised = &f.devices(&a).await.devices[0];
    assert!(advertised.online && advertised.chat_available);
    assert_eq!(advertised.chat_public_key.as_deref(), Some(public));
    assert!(f.devices(&b).await.devices.is_empty());
    assert_eq!(
        send_text(&b.token).send().await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
    let call = tokio::spawn(send_text(&a.token).send());
    let ServerFrame::CompanionRequest {
        request_id,
        payload,
    } = next_matching(&mut ws, |frame| {
        matches!(frame, ServerFrame::CompanionRequest { .. })
    })
    .await
    else {
        unreachable!()
    };
    assert_eq!(payload, "A".repeat(128));
    send(
        &mut ws,
        &ClientFrame::CompanionReply {
            request_id,
            payload: "B".repeat(80),
        },
    )
    .await;
    assert_eq!(
        call.await.unwrap().unwrap().json::<Value>().await.unwrap()["payload"],
        "B".repeat(80)
    );
    let pending = tokio::spawn(send_text(&a.token).send());
    next_matching(&mut ws, |frame| {
        matches!(frame, ServerFrame::CompanionRequest { .. })
    })
    .await;
    send(&mut ws, &ClientFrame::CompanionMode { public_key: None }).await;
    assert_eq!(
        pending.await.unwrap().unwrap().status(),
        StatusCode::NOT_FOUND
    );
    let disabled = &f.devices(&a).await.devices[0];
    assert!(disabled.online && !disabled.chat_available && disabled.chat_public_key.is_none());
    assert_eq!(
        send_text(&a.token).send().await.unwrap().status(),
        StatusCode::NOT_FOUND
    );

    send(&mut ws, &enable).await;
    next_matching(
        &mut ws,
        |frame| matches!(frame, ServerFrame::Presence{devices} if devices[0].chat_available),
    )
    .await;
    let invalidated = tokio::spawn(send_text(&a.token).send());
    next_matching(&mut ws, |frame| {
        matches!(frame, ServerFrame::CompanionRequest { .. })
    })
    .await;
    send(
        &mut ws,
        &ClientFrame::CompanionMode {
            public_key: Some("BA".to_owned() + &"A".repeat(85)),
        },
    )
    .await;
    next_matching(
        &mut ws,
        |frame| matches!(frame, ServerFrame::Presence{devices} if !devices[0].chat_available),
    )
    .await;
    assert_eq!(
        invalidated.await.unwrap().unwrap().status(),
        StatusCode::NOT_FOUND
    );
    assert!(f.devices(&a).await.devices[0].chat_public_key.is_none());
}
