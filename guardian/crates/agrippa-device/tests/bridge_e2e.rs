//! Real-process local integration. No public service, no real user credentials.
//! Run: cargo build -p agrippa-central && cargo test -p agrippa-device --test bridge_e2e -- --ignored
use anyhow::{Result, bail};
use base64::{Engine, engine::general_purpose::STANDARD as B64};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdin, ChildStdout, Command},
};

struct Scratch(PathBuf);
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
struct Helper {
    child: Child,
    input: ChildStdin,
    output: Lines<BufReader<ChildStdout>>,
    credentials: Option<Value>,
    state: Value,
    secrets: Vec<String>,
    next_id: u64,
}
impl Helper {
    fn spawn(profile: &Path, disable_p2p: bool) -> Result<Self> {
        let mut command = Command::new(env!("CARGO_BIN_EXE_agrippa-device"));
        command
            .arg("bridge")
            .arg("--profile")
            .arg(profile)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        if disable_p2p {
            command.arg("--disable-p2p");
        }
        let mut child = command.spawn()?;
        Ok(Self {
            input: child.stdin.take().unwrap(),
            output: BufReader::new(child.stdout.take().unwrap()).lines(),
            child,
            credentials: None,
            state: Value::Null,
            secrets: vec![],
            next_id: 1,
        })
    }
    async fn event(&mut self) -> Result<Value> {
        let line = tokio::time::timeout(Duration::from_secs(35), self.output.next_line())
            .await??
            .ok_or_else(|| anyhow::anyhow!("helper closed stdout"))?;
        if line.len() > 65536 {
            bail!("helper emitted oversized line");
        }
        let value: Value = serde_json::from_str(&line)
            .map_err(|_| anyhow::anyhow!("helper stdout was not JSON"))?;
        if value["event"] == "credentials" {
            self.credentials =
                (!value["credentials"].is_null()).then(|| value["credentials"].clone());
            if let Some(c) = &self.credentials {
                for key in ["token", "seed"] {
                    if let Some(s) = c[key].as_str() {
                        self.secrets.push(s.into());
                    }
                }
            }
        } else {
            for secret in &self.secrets {
                assert!(
                    !line.contains(secret),
                    "secret leaked outside credentials event"
                );
            }
            if value["event"] == "state" {
                self.state = value.clone();
            }
        }
        Ok(value)
    }
    async fn call(&mut self, mut command: Value) -> Result<Value> {
        let id = self.next_id;
        self.next_id += 1;
        command["id"] = json!(id);
        if let Some(password) = command["password"].as_str() {
            self.secrets.push(password.into());
        }
        let mut bytes = serde_json::to_vec(&command)?;
        bytes.push(b'\n');
        self.input.write_all(&bytes).await?;
        self.input.flush().await?;
        loop {
            let event = self.event().await?;
            if event["event"] == "result" && event["id"] == id {
                return Ok(event);
            }
        }
    }
    async fn online(&mut self) -> Result<()> {
        while self.state["status"] != "online" {
            self.event().await?;
        }
        Ok(())
    }
    fn device_id(&self) -> String {
        self.credentials.as_ref().unwrap()["device_id"]
            .as_str()
            .unwrap()
            .into()
    }
    async fn shutdown(&mut self) -> Result<()> {
        assert_eq!(self.call(json!({"command":"shutdown"})).await?["ok"], true);
        // Keep stdin OPEN: shutdown must not hang waiting for Swift to close its pipe.
        let status = tokio::time::timeout(Duration::from_secs(5), self.child.wait()).await??;
        assert!(status.success());
        Ok(())
    }
}

/// Exercise the real archive AEAD implementation without changing Python or
/// passing archive keys to a helper. Every key/payload here is synthetic.
async fn archive_fixture(directory: &Path, account: &str, value: Option<&Value>) -> Result<Value> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../agrippa-runtime");
    let python = std::env::var_os("AGRIPPA_TEST_PYTHON")
        .map(PathBuf::from)
        .unwrap_or_else(|| root.join("../.venvs/agrippa-harness/bin/python"));
    let script = r#"
import sys,json,base64
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from guardian_harness.blocks import BlockStore
root,account=Path(sys.argv[2]),sys.argv[3]
source=BlockStore(root/'source',bytes(range(32)),account,'bridge-e2e')
row=json.load(sys.stdin)
if row is None:
    rows=[]
    for data in [b'A'*8192,b'offline-central-only',b'revocation-test',b'corruption-test']:
        ident=source.put(data)
        rows.append({'id':ident,'data':base64.b64encode(source.wire(ident)).decode()})
    print(json.dumps(rows))
else:
    target=BlockStore(root/'receiver',bytes(range(32)),account,'bridge-e2e')
    try:
        target.accept(row['id'],base64.b64decode(row['data'],validate=True))
        assert target.get(row['id']) == source.get(row['id'])
        print('{"accepted":true}')
    except ValueError:
        print('{"accepted":false}')
"#;
    let mut child = Command::new(python)
        .args(["-I", "-c", script])
        .arg(root)
        .arg(directory.join("archive"))
        .arg(account)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    let mut input = child.stdin.take().unwrap();
    input.write_all(&serde_json::to_vec(&value)?).await?;
    drop(input);
    let output = tokio::time::timeout(Duration::from_secs(10), child.wait_with_output()).await??;
    if !output.status.success() {
        bail!("synthetic Python archive fixture failed");
    }
    Ok(serde_json::from_slice(&output.stdout)?)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires locally built agrippa-central binary; runs an isolated disposable central"]
async fn real_process_p2p_relay_reconnect_isolation_logout() -> Result<()> {
    let directory =
        std::env::temp_dir().join(format!("agrippa-device-e2e-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&directory)?;
    let scratch = Scratch(directory.clone());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700))?;
    }
    let central_path = std::env::var_os("AGRIPPA_CENTRAL_BIN")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            Path::new(env!("CARGO_BIN_EXE_agrippa-device"))
                .parent()
                .unwrap()
                .join("agrippa-central")
        });
    let mut central = Command::new(&central_path)
        .env("AGRIPPA_BIND", "127.0.0.1:0")
        .env("AGRIPPA_DATABASE", directory.join("central.sqlite3"))
        .env("AGRIPPA_PUBLIC_ORIGIN", "http://127.0.0.1")
        .env("AGRIPPA_STUN_URLS", "")
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let mut errors = BufReader::new(central.stderr.take().unwrap()).lines();
    let ready = tokio::time::timeout(Duration::from_secs(10), errors.next_line())
        .await??
        .ok_or_else(|| anyhow::anyhow!("central did not start"))?;
    let addr = ready
        .strip_prefix("Agrippa central listening on ")
        .ok_or_else(|| anyhow::anyhow!("unexpected central startup: {ready}"))?;
    let server = format!("http://{addr}");
    let mut a = Helper::spawn(&directory.join("a.json"), false)?;
    let mut b = Helper::spawn(&directory.join("b.json"), false)?;
    let mut relay = Helper::spawn(&directory.join("relay.json"), true)?;
    let mut other = Helper::spawn(&directory.join("other.json"), true)?;
    let password = "temporary-test-password-917263!";
    for username in ["first", "second"] {
        reqwest::Client::new()
            .post(format!("{server}/v1/auth/register"))
            .header("origin", "http://127.0.0.1")
            .json(&json!({"username":username,"password":password}))
            .send()
            .await?
            .error_for_status()?;
    }
    assert_eq!(a.call(json!({"command":"login","server":server,"username":"first","password":password,"device_name":"A"})).await?["ok"],true);
    a.online().await?;
    assert_eq!(b.call(json!({"command":"login","server":server,"username":"first","password":password,"device_name":"B"})).await?["ok"],true);
    b.online().await?;
    // Exercise private-stdin forwarding through the real authenticated helper.
    let created = a.call(json!({"command":"sync","operation":"session.create","payload":{"session_id":"synthetic-sync","workspace_id":"workspace","executor":"agrippa","runtime_version":"test"}})).await?;
    assert_eq!(created["ok"], true);
    assert_eq!(created["result"]["session_id"], "synthetic-sync");
    let listed = b
        .call(json!({"command":"sync","operation":"session.list","payload":{}}))
        .await?;
    assert_eq!(listed["ok"], true);
    assert_eq!(
        listed["result"]["sessions"][0]["session_id"],
        "synthetic-sync"
    );
    let rejected = a
        .call(json!({"command":"sync","operation":"execute","payload":{}}))
        .await?;
    assert_eq!(rejected["ok"], false);
    let bad_registration = a
        .call(json!({
            "command": "sync", "operation": "key.register",
            "payload": {"public_key": "fixture-sentinel"}
        }))
        .await?;
    let error = bad_registration["error"].as_str().unwrap();
    assert!(error.contains("key.register") && error.contains("HTTP 400"));
    assert!(!error.contains("fixture-sentinel"));
    let aid = a.device_id();
    let bid = b.device_id();
    assert_eq!(
        a.call(json!({"command":"devices"})).await?["result"]["devices"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let ping = a
        .call(json!({"command":"ping","to":bid,"payload":{"roundtrip":"real-rtc"}}))
        .await?;
    assert_eq!(ping["ok"], true);
    assert_eq!(ping["result"]["path"], "p2p");
    assert_eq!(ping["result"]["payload"], json!({"roundtrip":"real-rtc"}));
    // Incoming requests are served even while no command is waiting on stdin.
    assert_eq!(
        b.call(json!({"command":"ping","to":aid,"payload":"reverse"}))
            .await?["result"]["path"],
        "p2p"
    );
    // Real private-stdin blob routing, with Python's actual account-bound AEAD.
    let account = a.credentials.as_ref().unwrap()["account_id"]
        .as_str()
        .unwrap()
        .to_owned();
    let blocks = archive_fixture(&directory, &account, None).await?;
    for block in [&blocks[0], &blocks[1]] {
        let uploaded = a
            .call(json!({"command":"sync","operation":"blob.put","payload":block}))
            .await?;
        assert_eq!(uploaded["ok"], true);
        assert_eq!(uploaded["result"]["stored"], true);
    }
    let peer_block = b
        .call(json!({"command":"sync","operation":"blob.get","payload":{"id":blocks[0]["id"]}}))
        .await?;
    assert_eq!(peer_block["ok"], true);
    assert_eq!(peer_block["transport"], "p2p");
    assert_eq!(peer_block["result"], blocks[0]);
    assert_eq!(
        archive_fixture(&directory, &account, Some(&peer_block["result"])).await?["accepted"],
        true
    );
    // Existing central collision rules still win over any helper cache entry.
    let collision = a.call(json!({"command":"sync","operation":"blob.put","payload":{"id":blocks[0]["id"],"data":B64.encode(b"different")}})).await?;
    assert_eq!(collision["ok"], false);
    // Opaque transports cannot validate keyed plaintext IDs. Corrupt, but
    // well-encoded, ciphertext is still rejected by the unchanged Python AEAD.
    let mut corrupt = blocks[3].clone();
    let mut bytes = B64.decode(corrupt["data"].as_str().unwrap())?;
    *bytes.last_mut().unwrap() ^= 1;
    corrupt["data"] = json!(B64.encode(bytes));
    assert_eq!(
        a.call(json!({"command":"sync","operation":"blob.put","payload":corrupt}))
            .await?["ok"],
        true
    );
    let corrupt = b
        .call(json!({"command":"sync","operation":"blob.get","payload":{"id":corrupt["id"]}}))
        .await?;
    assert_eq!(corrupt["transport"], "p2p");
    assert_eq!(
        archive_fixture(&directory, &account, Some(&corrupt["result"])).await?["accepted"],
        false
    );
    let malformed = json!({"id":"f".repeat(64),"data":B64.encode([1])});
    assert_eq!(
        a.call(json!({"command":"sync","operation":"blob.put","payload":malformed}))
            .await?["ok"],
        true
    );
    let malformed = b
        .call(json!({"command":"sync","operation":"blob.get","payload":{"id":malformed["id"]}}))
        .await?;
    assert_eq!(malformed["transport"], "p2p");
    assert_eq!(
        archive_fixture(&directory, &account, Some(&malformed["result"])).await?["accepted"],
        false
    );
    for payload in [
        json!({"id":"../escape"}),
        json!({"id":blocks[0]["id"],"path":"/tmp/not-an-rpc"}),
    ] {
        assert_eq!(
            b.call(json!({"command":"sync","operation":"blob.get","payload":payload}))
                .await?["ok"],
            false
        );
    }
    #[cfg(unix)]
    {
        // Freeze only our disposable provider, retaining directory presence and
        // a real open RTC link. B must time out (including its same-ID retry)
        // and obtain the durable bytes without waiting for A's event loop.
        let pid = a.child.id().unwrap().to_string();
        assert!(
            Command::new("/bin/kill")
                .args(["-STOP", &pid])
                .status()
                .await?
                .success()
        );
        let timed = b
            .call(json!({"command":"sync","operation":"blob.get","payload":{"id":blocks[0]["id"]}}))
            .await;
        assert!(
            Command::new("/bin/kill")
                .args(["-CONT", &pid])
                .status()
                .await?
                .success()
        );
        let timed = timed?;
        assert_eq!(timed["ok"], true);
        assert_eq!(timed["transport"], "central");
        assert_eq!(timed["result"], blocks[0]);
    }
    // B has never read block 2. A's memory disappears, but its successful put
    // must already have made the encrypted block durable centrally.
    a.shutdown().await?;
    let durable = b
        .call(json!({"command":"sync","operation":"blob.get","payload":{"id":blocks[1]["id"]}}))
        .await?;
    assert_eq!(durable["ok"], true);
    assert_eq!(durable["transport"], "central");
    assert_eq!(durable["result"], blocks[1]);
    assert_eq!(
        archive_fixture(&directory, &account, Some(&durable["result"])).await?["accepted"],
        true
    );
    a = Helper::spawn(&directory.join("a.json"), false)?;
    a.online().await?;
    assert_eq!(a.device_id(), aid);
    assert_eq!(
        a.call(json!({"command":"ping","to":bid})).await?["result"]["path"],
        "p2p"
    );
    // A restarted with an empty cache: its real encrypted error response must
    // advance B to central, not turn a cache miss into a sync failure.
    let miss = b
        .call(json!({"command":"sync","operation":"blob.get","payload":{"id":blocks[0]["id"]}}))
        .await?;
    assert_eq!(miss["transport"], "central");
    assert_eq!(miss["result"], blocks[0]);
    // Central permits a 12 KiB ciphertext, whose nested base64/response DTO
    // exceeds the existing peer plaintext limit. Keep that limit unchanged.
    let large = json!({"id":"d".repeat(64),"data":B64.encode(vec![7;12*1024])});
    assert_eq!(
        a.call(json!({"command":"sync","operation":"blob.put","payload":large}))
            .await?["ok"],
        true
    );
    let large_get = b
        .call(json!({"command":"sync","operation":"blob.get","payload":{"id":large["id"]}}))
        .await?;
    assert_eq!(large_get["transport"], "central");
    assert_eq!(large_get["result"], large);
    assert_eq!(
        a.call(json!({"command":"disconnect_p2p","to":bid})).await?["ok"],
        true
    );
    let fallback = a
        .call(json!({"command":"ping","to":bid,"payload":"after-disconnect"}))
        .await?;
    assert_eq!(fallback["ok"], true);
    assert_eq!(fallback["result"]["path"], "relay");
    assert_eq!(
        relay
            .call(json!({"command":"login","server":server,"username":"first","password":password}))
            .await?["ok"],
        true
    );
    relay.online().await?;
    assert_eq!(
        relay
            .call(json!({"command":"ping","to":aid,"payload":"forced"}))
            .await?["result"]["path"],
        "relay"
    );
    // Pins are carried in credentials for Keychain as well as the 0600 CLI profile.
    assert!(a.credentials.as_ref().unwrap()["pinned_keys"][&bid].is_string());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(directory.join("a.json"))?
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }
    // Profile startup must resume the SAME private identity and account.
    b.shutdown().await?;
    b = Helper::spawn(&directory.join("b.json"), false)?;
    b.online().await?;
    assert_eq!(b.device_id(), bid);
    assert!(b.credentials.as_ref().unwrap()["pinned_keys"][&aid].is_string());
    // Kill and restart the same central; existing helpers reconnect with the
    // persisted session, refresh presence, and use a fresh peer crypto epoch.
    central.kill().await?;
    central.wait().await?;
    for helper in [&mut a, &mut b, &mut relay] {
        while helper.state["status"] != "reconnecting" {
            helper.event().await?;
        }
    }
    central = Command::new(&central_path)
        .env("AGRIPPA_BIND", addr)
        .env("AGRIPPA_DATABASE", directory.join("central.sqlite3"))
        .env("AGRIPPA_PUBLIC_ORIGIN", &server)
        .env("AGRIPPA_STUN_URLS", "")
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let mut restarted = BufReader::new(central.stderr.take().unwrap()).lines();
    let restarted = tokio::time::timeout(Duration::from_secs(10), restarted.next_line()).await??;
    assert!(restarted.is_some_and(|line| line.starts_with("Agrippa central listening on ")));
    a.online().await?;
    b.online().await?;
    relay.online().await?;
    assert_eq!(a.call(json!({"command":"devices"})).await?["ok"], true);
    assert_eq!(
        a.call(json!({"command":"ping","to":bid,"payload":"after-reconnect"}))
            .await?["result"]["path"],
        "p2p"
    );
    assert_eq!(
        other
            .call(
                json!({"command":"login","server":server,"username":"second","password":password})
            )
            .await?["ok"],
        true
    );
    other.online().await?;
    let isolated = other.call(json!({"command":"devices"})).await?;
    assert_eq!(isolated["result"]["devices"].as_array().unwrap().len(), 1);
    assert_eq!(
        other.call(json!({"command":"ping","to":aid})).await?["ok"],
        false
    );
    let http = reqwest::Client::new();
    assert_eq!(
        other
            .call(json!({"command":"sync","operation":"blob.get","payload":{"id":blocks[0]["id"]}}))
            .await?["ok"],
        false
    );
    let foreign = json!({"id":"e".repeat(64),"data":B64.encode(b"other-account-ciphertext")});
    assert_eq!(
        other
            .call(json!({"command":"sync","operation":"blob.put","payload":foreign}))
            .await?["ok"],
        true
    );
    assert_eq!(
        b.call(json!({"command":"sync","operation":"blob.get","payload":{"id":foreign["id"]}}))
            .await?["ok"],
        false
    );
    // Establish a real RTC link before revocation. Neither a stale link nor the
    // revoked helper's warm cache may authorize a subsequent read/serve.
    let mut revoked = Helper::spawn(&directory.join("revoked.json"), false)?;
    assert_eq!(revoked.call(json!({"command":"login","server":server,"username":"first","password":password,"device_name":"revoked"})).await?["ok"], true);
    revoked.online().await?;
    assert_eq!(
        revoked
            .call(json!({"command":"sync","operation":"blob.put","payload":blocks[2]}))
            .await?["ok"],
        true
    );
    let revoked_id = revoked.device_id();
    assert_eq!(b.call(json!({"command":"devices"})).await?["ok"], true);
    assert_eq!(
        b.call(json!({"command":"ping","to":revoked_id})).await?["result"]["path"],
        "p2p"
    );
    assert!(
        http.delete(format!("{server}/v1/devices/{revoked_id}"))
            .bearer_auth(a.credentials.as_ref().unwrap()["token"].as_str().unwrap())
            .send()
            .await?
            .status()
            .is_success()
    );
    assert_eq!(
        revoked
            .call(json!({"command":"sync","operation":"blob.get","payload":{"id":blocks[0]["id"]}}))
            .await?["ok"],
        false
    );
    let after_revoke = b
        .call(json!({"command":"sync","operation":"blob.get","payload":{"id":blocks[2]["id"]}}))
        .await?;
    assert_eq!(after_revoke["ok"], true);
    assert_eq!(after_revoke["transport"], "central");
    assert_eq!(after_revoke["result"], blocks[2]);
    revoked.shutdown().await?;
    let other_token = other.credentials.as_ref().unwrap()["token"]
        .as_str()
        .unwrap();
    assert_eq!(
        http.delete(format!("{server}/v1/devices/{aid}"))
            .bearer_auth(other_token)
            .send()
            .await?
            .status()
            .as_u16(),
        404
    );
    // Switching accounts cannot retain the previous account, devices, or credential events.
    assert_eq!(other.call(json!({"command":"login","server":server,"username":"first","password":"wrong-password-long-enough"})).await?["ok"],false);
    assert!(other.credentials.is_none());
    assert!(other.state["account"].is_null());
    assert_eq!(other.state["devices"], json!([]));
    let old_token = a.credentials.as_ref().unwrap()["token"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(a.call(json!({"command":"logout"})).await?["ok"], true);
    assert!(a.credentials.is_none());
    assert_eq!(
        http.get(format!("{server}/v1/me"))
            .bearer_auth(old_token)
            .send()
            .await?
            .status()
            .as_u16(),
        401
    );
    let saved: Value = serde_json::from_slice(&std::fs::read(directory.join("a.json"))?)?;
    assert!(saved["credentials"].is_null());
    // Offline logout must still clear credentials and the persisted profile.
    central.kill().await?;
    central.wait().await?;
    assert_eq!(relay.call(json!({"command":"logout"})).await?["ok"], false);
    assert!(relay.credentials.is_none());
    let saved: Value = serde_json::from_slice(&std::fs::read(directory.join("relay.json"))?)?;
    assert!(saved["credentials"].is_null());
    a.shutdown().await?;
    b.shutdown().await?;
    relay.shutdown().await?;
    other.shutdown().await?;
    drop(scratch);
    Ok(())
}
