mod support;
use agrippa_central::{App, Config, now_ms, router};
use agrippa_protocol::{
    AuthResponse, Challenge, Device, DeviceRegistration, Identity, SyncRequest,
    registration_message, sync_signing_bytes,
};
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
    f.call(&a,&ad,&ak,"session.create",json!({"session_id":"session1","workspace_id":"workspace1","executor":"hermes","runtime_version":"1"})).await;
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
        json!({"session_id":"s","workspace_id":"w","executor":"hermes","runtime_version":"1"}),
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
async fn sync_extensions_keys_and_expired_leases() {
    let f = Fixture::new().await;
    let a = f.register("sync_diana").await;
    let k1 = Identity::generate();
    let k2 = Identity::generate();
    let d1 = f.device(&a, &k1).await;
    let d2 = f.device(&a, &k2).await;
    let key1 = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";
    let key2 = "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=";
    f.call(&a, &d1, &k1, "key.register", json!({"public_key":key1}))
        .await;
    f.call(&a, &d2, &k2, "key.register", json!({"public_key":key2}))
        .await;
    let keys = f.call(&a, &d1, &k1, "key.list", json!({})).await;
    assert_eq!(keys["keys"].as_array().unwrap().len(), 2);
    // Legacy registration can add an archive signing key exactly once.
    let archive_key = k1.public_key();
    let registered = f
        .call(
            &a,
            &d1,
            &k1,
            "key.register",
            json!({"public_key":key1,"archive_signing_key":archive_key}),
        )
        .await;
    assert_eq!(registered["archive_signing_key"], archive_key);
    let again = f
        .call(&a, &d1, &k1, "key.register", json!({"public_key":key1}))
        .await;
    assert_eq!(again["archive_signing_key"], archive_key);
    let keys = f.call(&a, &d2, &k2, "key.list", json!({})).await;
    assert!(
        keys["keys"]
            .as_array()
            .unwrap()
            .iter()
            .any(|k| k["device_id"] == d1.id && k["archive_signing_key"] == archive_key)
    );
    let replacement = f.request(
        &d1,
        &k1,
        "key.register",
        json!({"public_key":key1,"archive_signing_key":k2.public_key()}),
    );
    assert_eq!(
        f.send(&a, &replacement).await.status(),
        StatusCode::CONFLICT
    );
    let malformed = f.request(
        &d2,
        &k2,
        "key.register",
        json!({"public_key":key2,"archive_signing_key":"not-base64"}),
    );
    assert_eq!(
        f.send(&a, &malformed).await.status(),
        StatusCode::BAD_REQUEST
    );
    let id = "1".repeat(64);
    f.call(
        &a,
        &d1,
        &k1,
        "key.share",
        json!({"to":d2.id,"key_id":id,"envelope":{"ciphertext":"sealed"}}),
    )
    .await;
    let envelopes = f.call(&a, &d2, &k2, "key.envelopes", json!({})).await;
    assert_eq!(envelopes["envelopes"][0]["from"], d1.id);
    let envelopes = f.call(&a, &d1, &k1, "key.envelopes", json!({})).await;
    assert_eq!(envelopes["envelopes"], json!([]));
    let replace = f.request(&d1, &k1, "key.register", json!({"public_key":key2}));
    assert_eq!(f.send(&a, &replace).await.status(), StatusCode::CONFLICT);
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
        json!({"session_id":"s","workspace_id":"w","executor":"hermes","runtime_version":"1"}),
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
        json!({"session_id":"race","workspace_id":"w","executor":"hermes","runtime_version":"1"}),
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

#[tokio::test]
async fn sync_migrates_existing_device_keys() {
    let dir = tempfile::tempdir().unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    let path = dir.path().join("legacy.sqlite");
    let conn = rusqlite::Connection::open(&path).unwrap();
    conn.execute_batch("CREATE TABLE accounts(id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL);
        CREATE TABLE device_claims(id TEXT PRIMARY KEY, account_id TEXT NOT NULL, public_key TEXT NOT NULL);
        CREATE TABLE sync_keys(device_id TEXT PRIMARY KEY REFERENCES device_claims(id), account_id TEXT NOT NULL REFERENCES accounts(id), public_key TEXT NOT NULL);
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
    drop(app);
    // Reopening the upgraded schema is idempotent.
    App::new(config).unwrap();
}
