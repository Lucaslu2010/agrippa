mod support;
use agrippa_central::{App, Config, now_ms, router};
use agrippa_protocol::{
    AuthResponse, Challenge, Device, DeviceRegistration, Identity, SyncRequest,
    registration_message, sync_signing_bytes,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::{Client, StatusCode};
use serde_json::{Value, json};
use std::sync::Arc;

struct Fixture {
    dir: tempfile::TempDir,
    app: Arc<App>,
    url: String,
    client: Client,
    task: tokio::task::JoinHandle<()>,
}
impl Drop for Fixture {
    fn drop(&mut self) {
        self.task.abort();
    }
}
impl Fixture {
    async fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let url = format!("http://{addr}");
        let app = App::new(Config {
            bind: addr,
            database: dir.path().join("state/db.sqlite"),
            public_origin: url.clone(),
            stun_urls: vec![],
            session_ttl_ms: 600_000,
            trust_loopback_proxy: false,
        })
        .unwrap();
        let r = router(app.clone());
        let task = tokio::spawn(async move {
            axum::serve(
                listener,
                r.into_make_service_with_connect_info::<std::net::SocketAddr>(),
            )
            .await
            .unwrap()
        });
        Self {
            dir,
            app,
            url,
            client: Client::new(),
            task,
        }
    }
    async fn register(&self, name: &str) -> AuthResponse {
        let response = self
            .client
            .post(format!("{}/v1/auth/register", self.url))
            .header("origin", &self.url)
            .json(&json!({"username":name,"password":"long-test-password"}))
            .send()
            .await
            .unwrap();
        support::browser_auth(response).await
    }
    async fn device(&self, a: &AuthResponse, k: &Identity) -> Device {
        let ch: Challenge = self
            .client
            .post(format!("{}/v1/devices/challenge", self.url))
            .bearer_auth(&a.token)
            .json(&json!({}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        let mut d = DeviceRegistration {
            id: uuid::Uuid::new_v4().to_string(),
            name: "synthetic".into(),
            platform: "test".into(),
            public_key: k.public_key(),
            challenge: ch.challenge,
            proof: String::new(),
        };
        d.proof = k.sign(&registration_message(&a.account.id, &d));
        self.client
            .post(format!("{}/v1/devices", self.url))
            .bearer_auth(&a.token)
            .json(&d)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap()
    }
    fn request(&self, d: &Device, k: &Identity, op: &str, p: Value) -> SyncRequest {
        let mut r = SyncRequest {
            device_id: d.id.clone(),
            nonce: uuid::Uuid::new_v4().to_string(),
            timestamp_ms: now_ms(),
            operation: op.into(),
            payload: p,
            proof: String::new(),
        };
        r.proof = k.sign(&sync_signing_bytes(&r));
        r
    }
    async fn send(&self, a: &AuthResponse, r: &SyncRequest) -> reqwest::Response {
        self.client
            .post(format!("{}/v1/sync", self.url))
            .bearer_auth(&a.token)
            .json(r)
            .send()
            .await
            .unwrap()
    }
    async fn expect_status(
        &self,
        a: &AuthResponse,
        d: &Device,
        k: &Identity,
        op: &str,
        p: Value,
        expected: StatusCode,
    ) {
        let response = self.send(a, &self.request(d, k, op, p)).await;
        assert_eq!(
            response.status(),
            expected,
            "{op}: {}",
            response.text().await.unwrap()
        );
    }
    async fn call(&self, a: &AuthResponse, d: &Device, k: &Identity, op: &str, p: Value) -> Value {
        let r = self.request(d, k, op, p);
        let response = self.send(a, &r).await;
        let status = response.status();
        let body = response.text().await.unwrap();
        assert_eq!(status, StatusCode::OK, "{op}: {body}");
        serde_json::from_str(&body).unwrap()
    }
}

#[tokio::test]
async fn nonce_quota_is_device_scoped_and_live_replays_stay_consumed() {
    let f = Fixture::new().await;
    let a = f.register("nonce_owner").await;
    let other = f.register("nonce_other").await;
    let key = Identity::generate();
    let sibling_key = Identity::generate();
    let other_key = Identity::generate();
    let flooded = f.device(&a, &key).await;
    let sibling = f.device(&a, &sibling_key).await;
    let other_device = f.device(&other, &other_key).await;

    let replay = f.request(&flooded, &key, "session.list", json!({}));
    assert_eq!(f.send(&a, &replay).await.status(), StatusCode::OK);
    let account = a.account.id.clone();
    let device = flooded.id.clone();
    let expires = now_ms() + 600_000;
    f.app.db(move |conn| {
        let tx = conn.transaction()?;
        {
            let mut statement = tx.prepare("INSERT INTO sync_nonces(account_id,device_id,nonce,expires) VALUES(?1,?2,?3,?4)")?;
            for i in 0..32767 {
                statement.execute(rusqlite::params![account, device, format!("seed-nonce-{i:016}"), expires])?;
            }
        }
        tx.commit()?;
        Ok(())
    }).await.unwrap();
    let fresh = f.request(&flooded, &key, "session.list", json!({}));
    assert_eq!(f.send(&a, &fresh).await.status(), StatusCode::CONFLICT);
    assert_eq!(f.send(&a, &replay).await.status(), StatusCode::CONFLICT);
    // Sibling devices retain their full quota, as do other tenants.
    f.call(&a, &sibling, &sibling_key, "session.list", json!({}))
        .await;
    f.call(&other, &other_device, &other_key, "session.list", json!({}))
        .await;

    let account = a.account.id.clone();
    let device = flooded.id.clone();
    let expired = now_ms() - 1;
    f.app.db(move |conn| {
        conn.execute("UPDATE sync_nonces SET expires=?1 WHERE account_id=?2 AND device_id=?3 AND nonce LIKE 'seed-nonce-%'",
            rusqlite::params![expired, account, device])?;
        Ok(())
    }).await.unwrap();
    assert_eq!(f.send(&a, &fresh).await.status(), StatusCode::OK);
    assert_eq!(f.send(&a, &replay).await.status(), StatusCode::CONFLICT);

    // Future-dated records live through timestamp+window, including failed dispatch.
    let mut failure = f.request(&sibling, &sibling_key, "unknown.operation", json!({}));
    failure.timestamp_ms += 290_000;
    failure.proof = sibling_key.sign(&sync_signing_bytes(&failure));
    assert_eq!(f.send(&a, &failure).await.status(), StatusCode::BAD_REQUEST);
    assert_eq!(f.send(&a, &failure).await.status(), StatusCode::CONFLICT);
    let account = a.account.id.clone();
    let device = sibling.id.clone();
    let nonce = failure.nonce.clone();
    let stored_expiry: u64 = f
        .app
        .db(move |conn| {
            Ok(conn.query_row(
                "SELECT expires FROM sync_nonces WHERE account_id=?1 AND device_id=?2 AND nonce=?3",
                rusqlite::params![account, device, nonce],
                |row| row.get(0),
            )?)
        })
        .await
        .unwrap();
    assert_eq!(stored_expiry, failure.timestamp_ms + 300_000);
}

#[tokio::test]
async fn sync_upload_publish_restart_and_account_isolation() {
    let mut f = Fixture::new().await;
    let a = f.register("sync_alice").await;
    let b = f.register("sync_bob").await;
    let ak = Identity::generate();
    let bk = Identity::generate();
    let ad = f.device(&a, &ak).await;
    let bd = f.device(&b, &bk).await;
    let blob = "a".repeat(64);
    let revision = "b".repeat(64);
    f.call(
        &a,
        &ad,
        &ak,
        "blob.put",
        json!({"id":blob,"data":"Y2lwaGVydGV4dA=="}),
    )
    .await;
    f.call(&a,&ad,&ak,"session.create",json!({"session_id":"session1","workspace_id":"workspace1","executor":"agrippa","runtime_version":"1"})).await;
    let claim = f
        .call(
            &a,
            &ad,
            &ak,
            "session.claim",
            json!({"session_id":"session1","expected_revision":null}),
        )
        .await;
    assert_eq!(claim["epoch"], 1);
    let result=f.call(&a,&ad,&ak,"session.publish",json!({"session_id":"session1","epoch":1,"expected_revision":null,"revision":revision,"blocks":[blob],"manifest":{"ciphertext":"opaque"}})).await;
    assert_eq!(result["revision"], revision);
    let cross = f.request(&bd, &bk, "blob.get", json!({"id":blob}));
    assert_eq!(f.send(&b, &cross).await.status(), StatusCode::NOT_FOUND);
    let cross = f.request(&bd, &bk, "session.get", json!({"session_id":"session1"}));
    assert_eq!(f.send(&b, &cross).await.status(), StatusCode::NOT_FOUND);
    let cross = f.request(&ad, &ak, "session.get", json!({"session_id":"session1"}));
    assert_eq!(f.send(&b, &cross).await.status(), StatusCode::FORBIDDEN);
    let replay = f.request(&ad, &ak, "events.poll", json!({"cursor":0}));
    assert_eq!(f.send(&a, &replay).await.status(), StatusCode::OK);
    // Stop the first server, then open a fresh App and connection against its persisted database.
    f.task.abort();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let config = Config {
        bind: addr,
        database: f.dir.path().join("state/db.sqlite"),
        public_origin: format!("http://{addr}"),
        stun_urls: vec![],
        session_ttl_ms: 600_000,
        trust_loopback_proxy: false,
    };
    f.app = App::new(config).unwrap();
    f.url = format!("http://{addr}");
    let r = router(f.app.clone());
    f.task = tokio::spawn(async move {
        axum::serve(
            listener,
            r.into_make_service_with_connect_info::<std::net::SocketAddr>(),
        )
        .await
        .unwrap()
    });
    assert_eq!(f.send(&a, &replay).await.status(), StatusCode::CONFLICT);
    let snap = f
        .call(
            &a,
            &ad,
            &ak,
            "snapshot.get",
            json!({"session_id":"session1"}),
        )
        .await;
    assert_eq!(snap["revision"], revision);
    assert_eq!(snap["blocks"], json!([blob]));
    let got = f.call(&a, &ad, &ak, "blob.get", json!({"id":blob})).await;
    assert_eq!(got["data"], "Y2lwaGVydGV4dA==");
    let events = f
        .call(&a, &ad, &ak, "events.poll", json!({"cursor":0,"limit":100}))
        .await;
    assert!(
        events["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["kind"] == "session.publish")
    );
}

#[tokio::test]
async fn sync_fences_replays_and_missing_blobs() {
    let f = Fixture::new().await;
    let a = f.register("sync_carol").await;
    let k1 = Identity::generate();
    let k2 = Identity::generate();
    let d1 = f.device(&a, &k1).await;
    let d2 = f.device(&a, &k2).await;
    f.call(
        &a,
        &d1,
        &k1,
        "session.create",
        json!({"session_id":"s","workspace_id":"w","executor":"agrippa","runtime_version":"1"}),
    )
    .await;
    let r = f.request(
        &d1,
        &k1,
        "session.claim",
        json!({"session_id":"s","expected_revision":null}),
    );
    assert_eq!(f.send(&a, &r).await.status(), StatusCode::OK);
    assert_eq!(f.send(&a, &r).await.status(), StatusCode::CONFLICT);
    let r = f.request(
        &d2,
        &k2,
        "session.claim",
        json!({"session_id":"s","expected_revision":null}),
    );
    assert_eq!(f.send(&a, &r).await.status(), StatusCode::CONFLICT);
    let missing = "c".repeat(64);
    let revision = "d".repeat(64);
    let r=f.request(&d1,&k1,"session.publish",json!({"session_id":"s","epoch":1,"expected_revision":null,"revision":revision,"blocks":[missing],"manifest":{"ciphertext":"opaque"}}));
    assert_eq!(f.send(&a, &r).await.status(), StatusCode::CONFLICT);
    f.call(
        &a,
        &d1,
        &k1,
        "session.release",
        json!({"session_id":"s","epoch":1}),
    )
    .await;
    let next = f
        .call(
            &a,
            &d2,
            &k2,
            "session.claim",
            json!({"session_id":"s","expected_revision":null}),
        )
        .await;
    assert_eq!(next["epoch"], 2);
    let stale = f.request(
        &d1,
        &k1,
        "session.renew",
        json!({"session_id":"s","epoch":1}),
    );
    assert_eq!(f.send(&a, &stale).await.status(), StatusCode::CONFLICT);
    let cas = f.request(
        &d2,
        &k2,
        "session.claim",
        json!({"session_id":"s","expected_revision":"e".repeat(64)}),
    );
    assert_eq!(f.send(&a, &cas).await.status(), StatusCode::CONFLICT);
    let big = f.request(
        &d2,
        &k2,
        "blob.put",
        json!({"id":"f".repeat(64),"data":"A".repeat(20000)}),
    );
    assert_eq!(f.send(&a, &big).await.status(), StatusCode::BAD_REQUEST);
    let mut tampered = f.request(&d2, &k2, "session.list", json!({}));
    tampered.payload = json!({"unexpected":true});
    assert_eq!(f.send(&a, &tampered).await.status(), StatusCode::FORBIDDEN);
    let revoked = f.request(&d2, &k2, "session.list", json!({}));
    assert_eq!(
        f.client
            .delete(format!("{}/v1/devices/{}", f.url, d2.id))
            .bearer_auth(&a.token)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(f.send(&a, &revoked).await.status(), StatusCode::FORBIDDEN);
    let logout = f.request(&d1, &k1, "session.list", json!({}));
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
    assert_eq!(f.send(&a, &logout).await.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn sync_extensions_and_expired_leases() {
    let f = Fixture::new().await;
    let a = f.register("sync_diana").await;
    let k1 = Identity::generate();
    let k2 = Identity::generate();
    let d1 = f.device(&a, &k1).await;
    let d2 = f.device(&a, &k2).await;
    let rev = "2".repeat(64);
    f.call(&a,&d1,&k1,"extension.publish",json!({"expected_revision":null,"revision":rev,"blocks":[],"manifest":{"ciphertext":"sealed"}})).await;
    let extension = f.call(&a, &d2, &k2, "extension.get", json!({})).await;
    assert_eq!(extension["revision"], rev);
    let stale=f.request(&d1,&k1,"extension.publish",json!({"expected_revision":null,"revision":"3".repeat(64),"blocks":[],"manifest":{"ciphertext":"sealed"}}));
    assert_eq!(f.send(&a, &stale).await.status(), StatusCode::CONFLICT);
    f.call(
        &a,
        &d1,
        &k1,
        "session.create",
        json!({"session_id":"s","workspace_id":"w","executor":"agrippa","runtime_version":"1"}),
    )
    .await;
    f.call(
        &a,
        &d1,
        &k1,
        "session.claim",
        json!({"session_id":"s","expected_revision":null}),
    )
    .await;
    let account = a.account.id.clone();
    f.app.db(move |c| {c.execute("UPDATE sync_sessions SET lease_expires_at_ms=1 WHERE account_id=?1 AND session_id='s'",[account])?; Ok(())}).await.unwrap();
    let expired = f.request(
        &d1,
        &k1,
        "session.renew",
        json!({"session_id":"s","epoch":1}),
    );
    assert_eq!(f.send(&a, &expired).await.status(), StatusCode::CONFLICT);
    let takeover = f
        .call(
            &a,
            &d2,
            &k2,
            "session.claim",
            json!({"session_id":"s","expected_revision":null}),
        )
        .await;
    assert_eq!(takeover["epoch"], 2);
}

#[tokio::test]
async fn sync_simultaneous_claims_allow_only_one_owner() {
    let f = Fixture::new().await;
    let a = f.register("sync_erin").await;
    let k1 = Identity::generate();
    let k2 = Identity::generate();
    let d1 = f.device(&a, &k1).await;
    let d2 = f.device(&a, &k2).await;
    f.call(
        &a,
        &d1,
        &k1,
        "session.create",
        json!({"session_id":"race","workspace_id":"w","executor":"agrippa","runtime_version":"1"}),
    )
    .await;
    let r1 = f.request(
        &d1,
        &k1,
        "session.claim",
        json!({"session_id":"race","expected_revision":null}),
    );
    let r2 = f.request(
        &d2,
        &k2,
        "session.claim",
        json!({"session_id":"race","expected_revision":null}),
    );
    let (one, two) = tokio::join!(f.send(&a, &r1), f.send(&a, &r2));
    let statuses = [one.status(), two.status()];
    assert_eq!(statuses.iter().filter(|s| **s == StatusCode::OK).count(), 1);
    assert_eq!(
        statuses
            .iter()
            .filter(|s| **s == StatusCode::CONFLICT)
            .count(),
        1
    );
    let mut old = f.request(&d1, &k1, "session.list", json!({}));
    old.timestamp_ms = now_ms() - 301_000;
    old.proof = k1.sign(&sync_signing_bytes(&old));
    assert_eq!(f.send(&a, &old).await.status(), StatusCode::BAD_REQUEST);
}

fn registration(fill: u8, archive: &Identity) -> Value {
    json!({"public_key":STANDARD.encode([fill;1216]),"archive_signing_key":archive.public_key()})
}

fn envelope(
    from: &Device,
    to: &Device,
    id: &str,
    archive: &Identity,
    legacy: bool,
    fill: u8,
) -> Value {
    let mut env = json!({"version":2,"suite":"XWing-HKDF-SHA256-AES256GCM","from":from.id,"to":to.id,
        "key_id":id,"legacy":legacy,"ciphertext":STANDARD.encode([fill;1168])});
    env.as_object_mut().unwrap().sort_keys();
    env["signature"] = json!(archive.sign(&serde_json::to_vec(&env).unwrap()));
    env
}

#[tokio::test]
async fn hybrid_registration_checks_the_complete_key_and_pins_legacy_identity() {
    let f = Fixture::new().await;
    let a = f.register("hybrid_keys").await;
    let signer = Identity::generate();
    let archive = Identity::generate();
    let device = f.device(&a, &signer).await;
    let previous = STANDARD.encode([7; 32]);
    let mut hybrid = registration(45, &archive);
    let public = hybrid["public_key"].as_str().unwrap();
    let mut zero_ml_kem = [1; 1216];
    zero_ml_kem[..1184].fill(0);
    let mut zero_x25519 = [1; 1216];
    zero_x25519[1184..].fill(0);
    for bad in [
        json!({"public_key":public}),
        json!({"public_key":previous,"archive_signing_key":archive.public_key()}),
        json!({"public_key":public.trim_end_matches('='),"archive_signing_key":archive.public_key()}),
        json!({"public_key":STANDARD.encode(zero_ml_kem),"archive_signing_key":archive.public_key()}),
        json!({"public_key":STANDARD.encode(zero_x25519),"archive_signing_key":archive.public_key()}),
        json!({"public_key":public,"archive_signing_key":"bad"}),
        json!({"public_key":public,"archive_signing_key":archive.public_key(),"previous_public_key":public}),
    ] {
        f.expect_status(
            &a,
            &device,
            &signer,
            "key.register",
            bad,
            StatusCode::BAD_REQUEST,
        )
        .await;
    }
    let old_row = (
        a.account.id.clone(),
        device.id.clone(),
        previous.clone(),
        archive.public_key(),
    );
    f.app.db(move |c| {
        c.execute("INSERT INTO sync_keys(account_id,device_id,public_key,archive_signing_key) VALUES(?1,?2,?3,?4)",
            rusqlite::params![old_row.0,old_row.1,old_row.2,old_row.3])?;
        Ok(())
    }).await.unwrap();
    let keys = f.call(&a, &device, &signer, "key.list", json!({})).await;
    assert_eq!(keys["keys"][0]["public_key"], previous);
    assert_eq!(keys["keys"][0]["archive_signing_key"], archive.public_key());
    f.expect_status(
        &a,
        &device,
        &signer,
        "key.register",
        hybrid.clone(),
        StatusCode::CONFLICT,
    )
    .await;
    hybrid["previous_public_key"] = json!(STANDARD.encode([8; 32]));
    f.expect_status(
        &a,
        &device,
        &signer,
        "key.register",
        hybrid.clone(),
        StatusCode::CONFLICT,
    )
    .await;
    hybrid["previous_public_key"] = json!(previous);
    let mut rotate = hybrid.clone();
    rotate["archive_signing_key"] = json!(signer.public_key());
    f.expect_status(
        &a,
        &device,
        &signer,
        "key.register",
        rotate,
        StatusCode::CONFLICT,
    )
    .await;
    for req in [&hybrid, &hybrid, &registration(45, &archive)] {
        let reply = f
            .call(&a, &device, &signer, "key.register", req.clone())
            .await;
        assert_eq!(reply["public_key"], hybrid["public_key"]);
        assert_eq!(reply["archive_signing_key"], archive.public_key());
    }
    let mut change = hybrid.clone();
    change["previous_public_key"] = json!(STANDARD.encode([9; 32]));
    f.expect_status(
        &a,
        &device,
        &signer,
        "key.register",
        change,
        StatusCode::CONFLICT,
    )
    .await;
    hybrid["public_key"] = registration(46, &archive)["public_key"].clone();
    f.expect_status(
        &a,
        &device,
        &signer,
        "key.register",
        hybrid,
        StatusCode::CONFLICT,
    )
    .await;
    f.expect_status(
        &a,
        &device,
        &signer,
        "key.register",
        json!({"public_key":previous,"archive_signing_key":archive.public_key()}),
        StatusCode::BAD_REQUEST,
    )
    .await;
    let events = f
        .call(&a, &device, &signer, "events.poll", json!({"cursor":0}))
        .await;
    assert_eq!(events["events"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn all_32_hybrid_devices_fit_one_key_list_response() {
    let f = Fixture::new().await;
    let a = f.register("directory_size").await;
    let signer = Identity::generate();
    let reader = f.device(&a, &signer).await;
    let mut restored = registration(1, &signer);
    restored["previous_public_key"] = json!(STANDARD.encode([99; 32]));
    f.call(&a, &reader, &signer, "key.register", restored.clone())
        .await;
    f.call(&a, &reader, &signer, "key.register", restored).await;
    for fill in 2..=32 {
        let k = Identity::generate();
        let d = f.device(&a, &k).await;
        f.call(&a, &d, &k, "key.register", registration(fill, &k))
            .await;
    }
    let reply = f
        .send(&a, &f.request(&reader, &signer, "key.list", json!({})))
        .await;
    assert_eq!(reply.status(), StatusCode::OK);
    let body = reply.bytes().await.unwrap();
    assert!(body.len() <= agrippa_protocol::MAX_WIRE_BYTES);
    let keys: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(keys["keys"].as_array().unwrap().len(), 32);
}

#[tokio::test]
async fn hybrid_shares_require_registered_peers_and_an_archive_signature_on_every_request() {
    let f = Fixture::new().await;
    let a = f.register("hybrid_shares").await;
    let k1 = Identity::generate();
    let k2 = Identity::generate();
    let archive = Identity::generate();
    let d1 = f.device(&a, &k1).await;
    let d2 = f.device(&a, &k2).await;
    let id = "a".repeat(64);
    let valid = envelope(&d1, &d2, &id, &archive, false, 0xff);
    let share = |env: &Value| json!({"to":d2.id,"key_id":id,"envelope":env});
    f.expect_status(
        &a,
        &d1,
        &k1,
        "key.share",
        share(&valid),
        StatusCode::CONFLICT,
    )
    .await;
    let old_key = STANDARD.encode([55; 32]);
    let recipient_row = (a.account.id.clone(), d2.id.clone(), old_key.clone());
    f.app
        .db(move |c| {
            c.execute(
                "INSERT INTO sync_keys(account_id,device_id,public_key) VALUES(?1,?2,?3)",
                rusqlite::params![recipient_row.0, recipient_row.1, recipient_row.2],
            )?;
            Ok(())
        })
        .await
        .unwrap();
    f.call(&a, &d1, &k1, "key.register", registration(56, &archive))
        .await;
    f.expect_status(
        &a,
        &d1,
        &k1,
        "key.share",
        share(&valid),
        StatusCode::CONFLICT,
    )
    .await;
    let reverse = envelope(&d2, &d1, &id, &k2, false, 1);
    f.expect_status(
        &a,
        &d2,
        &k2,
        "key.share",
        json!({"to":d1.id,"key_id":id,"envelope":reverse}),
        StatusCode::CONFLICT,
    )
    .await;
    let mut recipient = registration(57, &k2);
    recipient["previous_public_key"] = json!(old_key);
    f.call(&a, &d2, &k2, "key.register", recipient).await;
    for (field, bad) in [
        ("version", json!(1)),
        ("suite", json!("X25519")),
        ("from", json!(d2.id)),
        ("to", json!(d1.id)),
        ("key_id", json!("b".repeat(64))),
        ("unexpected", json!(true)),
        ("legacy", json!(0)),
        ("ciphertext", json!(STANDARD.encode([1; 1167]))),
        (
            "ciphertext",
            json!(valid["ciphertext"].as_str().unwrap().replace('/', "_")),
        ),
        (
            "signature",
            json!(valid["signature"].as_str().unwrap().trim_end_matches('=')),
        ),
    ] {
        let mut malformed = valid.clone();
        malformed[field] = bad;
        f.expect_status(
            &a,
            &d1,
            &k1,
            "key.share",
            share(&malformed),
            StatusCode::BAD_REQUEST,
        )
        .await;
    }
    let mut missing = valid.clone();
    missing.as_object_mut().unwrap().remove("legacy");
    f.expect_status(
        &a,
        &d1,
        &k1,
        "key.share",
        share(&missing),
        StatusCode::BAD_REQUEST,
    )
    .await;
    let wrong_signer = envelope(&d1, &d2, &id, &k1, false, 1);
    f.expect_status(
        &a,
        &d1,
        &k1,
        "key.share",
        share(&wrong_signer),
        StatusCode::FORBIDDEN,
    )
    .await;
    f.call(&a, &d1, &k1, "key.share", share(&valid)).await;
    f.call(
        &a,
        &d1,
        &k1,
        "key.share",
        share(&envelope(&d1, &d2, &id, &archive, false, 2)),
    )
    .await;
    let mut tampered = valid.clone();
    tampered["ciphertext"] = json!(STANDARD.encode([2; 1168]));
    f.expect_status(
        &a,
        &d1,
        &k1,
        "key.share",
        share(&tampered),
        StatusCode::FORBIDDEN,
    )
    .await;
    f.expect_status(
        &a,
        &d1,
        &k1,
        "key.share",
        share(&envelope(&d1, &d2, &id, &archive, true, 2)),
        StatusCode::CONFLICT,
    )
    .await;
    let received = f.call(&a, &d2, &k2, "key.envelopes", json!({})).await;
    assert_eq!(
        received["envelopes"],
        json!([{"from":d1.id,"to":d2.id,"key_id":id,"envelope":valid}])
    );
    assert_eq!(
        f.call(&a, &d1, &k1, "key.envelopes", json!({})).await["envelopes"],
        json!([])
    );
    let events = f
        .call(&a, &d2, &k2, "events.poll", json!({"cursor":0}))
        .await;
    assert_eq!(
        events["events"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|e| e["kind"] == "key.share")
            .count(),
        1
    );

    let foreign = f.register("foreign_account").await;
    let foreign_key = Identity::generate();
    let foreign_device = f.device(&foreign, &foreign_key).await;
    f.call(
        &foreign,
        &foreign_device,
        &foreign_key,
        "key.register",
        registration(58, &foreign_key),
    )
    .await;
    let foreign_envelope = envelope(&d1, &foreign_device, &id, &archive, false, 1);
    f.expect_status(
        &a,
        &d1,
        &k1,
        "key.share",
        json!({"to":foreign_device.id,"key_id":id,"envelope":foreign_envelope}),
        StatusCode::NOT_FOUND,
    )
    .await;
    assert_eq!(
        f.call(
            &foreign,
            &foreign_device,
            &foreign_key,
            "key.envelopes",
            json!({})
        )
        .await["envelopes"],
        json!([])
    );
}

#[tokio::test]
async fn preupgrade_envelopes_stay_hidden_and_do_not_block_hybrid_grants() {
    let f = Fixture::new().await;
    let a = f.register("hybrid_migrate").await;
    let k1 = Identity::generate();
    let k2 = Identity::generate();
    let d1 = f.device(&a, &k1).await;
    let d2 = f.device(&a, &k2).await;
    f.call(&a, &d1, &k1, "key.register", registration(81, &k1))
        .await;
    f.call(&a, &d2, &k2, "key.register", registration(82, &k2))
        .await;
    let id = "f".repeat(64);
    let row = (
        a.account.id.clone(),
        d1.id.clone(),
        d2.id.clone(),
        id.clone(),
    );
    f.app.db(move |c| {
        let tx = c.transaction()?;
        for (key_id,bytes) in (0..5).map(|number|(format!("{number:064x}"),7500)).chain([(row.3,6500)]) {
            let opaque = json!({"version":2,"ciphertext":"x".repeat(bytes)}).to_string();
            tx.execute("INSERT INTO sync_shares(account_id,sender,recipient,key_id,envelope) VALUES(?1,?2,?3,?4,?5)",
                rusqlite::params![row.0,row.1,row.2,key_id,opaque])?;
        }
        tx.commit()?;
        Ok(())
    }).await.unwrap();
    assert_eq!(
        f.call(&a, &d2, &k2, "key.envelopes", json!({})).await["envelopes"],
        json!([])
    );
    let new_id = "e".repeat(64);
    let fresh = envelope(&d1, &d2, &new_id, &k1, false, 1);
    f.call(
        &a,
        &d1,
        &k1,
        "key.share",
        json!({"to":d2.id,"key_id":new_id,"envelope":fresh}),
    )
    .await;
    let valid = envelope(&d1, &d2, &id, &k1, true, 1);
    f.call(
        &a,
        &d1,
        &k1,
        "key.share",
        json!({"to":d2.id,"key_id":id,"envelope":valid}),
    )
    .await;
    f.expect_status(
        &a,
        &d1,
        &k1,
        "key.share",
        json!({"to":d2.id,"key_id":id,"envelope":{"version":1,"ciphertext":"old"}}),
        StatusCode::BAD_REQUEST,
    )
    .await;
    let received = f.call(&a, &d2, &k2, "key.envelopes", json!({})).await;
    assert_eq!(
        received["envelopes"],
        json!([{"from":d1.id,"to":d2.id,"key_id":new_id,"envelope":fresh},
               {"from":d1.id,"to":d2.id,"key_id":id,"envelope":valid}])
    );
    let remaining: i64 = f
        .app
        .db(|c| {
            Ok(c.query_row(
                "SELECT count(*) FROM sync_shares WHERE version=1",
                [],
                |r| r.get(0),
            )?)
        })
        .await
        .unwrap();
    assert_eq!(remaining, 5);
}

#[tokio::test]
async fn hybrid_grants_fit_bounded_pages_in_sender_and_key_order() {
    let f = Fixture::new().await;
    let a = f.register("hybrid_pages").await;
    let k1 = Identity::generate();
    let k2 = Identity::generate();
    let d1 = f.device(&a, &k1).await;
    let d2 = f.device(&a, &k2).await;
    f.call(&a, &d1, &k1, "key.register", registration(18, &k1))
        .await;
    f.call(&a, &d2, &k2, "key.register", registration(19, &k2))
        .await;
    for n in (0..32).rev() {
        let id = format!("{n:064x}");
        let grant = envelope(&d1, &d2, &id, &k1, false, n);
        f.call(
            &a,
            &d1,
            &k1,
            "key.share",
            json!({"to":d2.id,"key_id":id,"envelope":grant}),
        )
        .await;
    }
    let first = f.call(&a, &d2, &k2, "key.envelopes", json!({})).await;
    assert_eq!(first["next"], json!([d1.id, format!("{:064x}", 19)]));
    let next = f
        .call(
            &a,
            &d2,
            &k2,
            "key.envelopes",
            json!({"after":first["next"]}),
        )
        .await;
    assert!(next["next"].is_null());
    for page in [&first, &next] {
        assert!(serde_json::to_vec(page).unwrap().len() <= 48 * 1024);
    }
    let ids: Vec<_> = [&first, &next]
        .into_iter()
        .flat_map(|page| page["envelopes"].as_array().unwrap())
        .map(|row| row["key_id"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(
        ids,
        (0..32).map(|n| format!("{n:064x}")).collect::<Vec<_>>()
    );
}

#[tokio::test]
async fn sync_migrates_existing_device_keys_and_marks_old_shares() {
    let dir = tempfile::tempdir().unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    let path = dir.path().join("legacy.sqlite");
    let conn = rusqlite::Connection::open(&path).unwrap();
    conn.execute_batch("CREATE TABLE accounts(id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL);
        CREATE TABLE device_claims(id TEXT PRIMARY KEY, account_id TEXT NOT NULL, public_key TEXT NOT NULL);
        CREATE TABLE sync_keys(device_id TEXT PRIMARY KEY REFERENCES device_claims(id), account_id TEXT NOT NULL REFERENCES accounts(id), public_key TEXT NOT NULL);
        CREATE TABLE sync_shares(account_id TEXT NOT NULL,sender TEXT NOT NULL,recipient TEXT NOT NULL,key_id TEXT NOT NULL,envelope TEXT NOT NULL,PRIMARY KEY(account_id,sender,recipient,key_id));
        INSERT INTO sync_shares VALUES('old-account','old-device','old-device','key','{}');
        INSERT INTO accounts VALUES('old-account','legacy','hash');
        INSERT INTO device_claims VALUES('old-device','old-account','signing');
        INSERT INTO sync_keys VALUES('old-device','old-account','encryption');").unwrap();
    drop(conn);
    let config = Config {
        bind: "127.0.0.1:0".parse().unwrap(),
        database: path,
        public_origin: "http://127.0.0.1".into(),
        stun_urls: vec![],
        session_ttl_ms: 60_000,
        trust_loopback_proxy: false,
    };
    let app = App::new(config.clone()).unwrap();
    let key = app
        .db(|c| {
            Ok(c.query_row(
                "SELECT public_key,archive_signing_key FROM sync_keys WHERE device_id='old-device'",
                [],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
            )?)
        })
        .await
        .unwrap();
    assert_eq!(key, ("encryption".into(), None));
    let previous_share: (String, i64) = app
        .db(|c| {
            Ok(c.query_row(
                "SELECT envelope,version FROM sync_shares WHERE account_id='old-account'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?)
        })
        .await
        .unwrap();
    assert_eq!(previous_share, ("{}".to_string(), 1));
    drop(app);
    // Reopening the upgraded schema is idempotent.
    App::new(config).unwrap();
}

#[tokio::test]
async fn model_confirmation_is_one_use_and_bound_to_session_and_signed_devices() {
    let f = Fixture::new().await;
    let account = f.register("model_owner").await;
    let other = f.register("other_owner").await;
    let (ka, kb, kc, kd) = (
        Identity::generate(),
        Identity::generate(),
        Identity::generate(),
        Identity::generate(),
    );
    let a = f.device(&account, &ka).await;
    let b = f.device(&account, &kb).await;
    let c = f.device(&account, &kc).await;
    let d = f.device(&other, &kd).await;
    let authorize =
        |recipient: &str| json!({"recipient":recipient,"password":"long-test-password"});
    f.expect_status(
        &account,
        &a,
        &ka,
        "model.authorize",
        json!({"recipient":b.id,"password":"wrong-password"}),
        StatusCode::UNPROCESSABLE_ENTITY,
    )
    .await;
    f.expect_status(
        &account,
        &a,
        &ka,
        "model.authorize",
        authorize(&a.id),
        StatusCode::CONFLICT,
    )
    .await;
    f.expect_status(
        &account,
        &a,
        &ka,
        "model.authorize",
        authorize(&d.id),
        StatusCode::NOT_FOUND,
    )
    .await;
    f.expect_status(
        &account,
        &a,
        &kb,
        "model.authorize",
        authorize(&b.id),
        StatusCode::FORBIDDEN,
    )
    .await;
    f.expect_status(
        &account,
        &a,
        &kb,
        "model.authorize",
        json!({"recipient":b.id,"password":"wrong-password"}),
        StatusCode::FORBIDDEN,
    )
    .await;
    let signed = f.request(&a, &ka, "model.authorize", authorize(&b.id));
    let initial: Value = f
        .send(&account, &signed)
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        f.send(&account, &signed).await.status(),
        StatusCode::CONFLICT
    );
    let grant = initial["grant"].as_str().unwrap().to_string();
    let db_grant = grant.clone();
    f.app
        .db(move |db| {
            assert_eq!(
                db.query_row(
                    "SELECT COUNT(*) FROM model_sync_grants WHERE digest<>?1",
                    [db_grant],
                    |row| row.get::<_, i64>(0)
                )?,
                1
            );
            Ok(())
        })
        .await
        .unwrap();
    let redeem = |sender: &str, grant: &str| json!({"sender":sender,"grant":grant});
    for (account, device, key, sender) in [
        (&account, &c, &kc, &a.id),
        (&account, &b, &kb, &c.id),
        (&other, &d, &kd, &a.id),
    ] {
        f.expect_status(
            account,
            device,
            key,
            "model.consume",
            redeem(sender, &grant),
            StatusCode::NOT_FOUND,
        )
        .await;
    }
    let x = f.request(&b, &kb, "model.consume", redeem(&a.id, &grant));
    let y = f.request(&b, &kb, "model.consume", redeem(&a.id, &grant));
    let (r1, r2) = tokio::join!(f.send(&account, &x), f.send(&account, &y));
    let mut codes = [r1.status().as_u16(), r2.status().as_u16()];
    codes.sort();
    assert_eq!(codes, [200, 404]);
    let pending = f
        .call(&account, &a, &ka, "model.authorize", authorize(&b.id))
        .await;
    f.app
        .db(|db| {
            db.execute("UPDATE model_sync_grants SET expires_at_ms=1", [])?;
            Ok(())
        })
        .await
        .unwrap();
    f.expect_status(
        &account,
        &b,
        &kb,
        "model.consume",
        redeem(&a.id, pending["grant"].as_str().unwrap()),
        StatusCode::NOT_FOUND,
    )
    .await;
    f.call(&account, &a, &ka, "model.authorize", authorize(&b.id))
        .await;
    f.client
        .post(format!("{}/v1/auth/logout", f.url))
        .bearer_auth(&account.token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    f.app
        .db(|db| {
            assert_eq!(
                db.query_row("SELECT COUNT(*) FROM model_sync_grants", [], |row| row
                    .get::<_, i64>(0))?,
                0
            );
            Ok(())
        })
        .await
        .unwrap();
}
