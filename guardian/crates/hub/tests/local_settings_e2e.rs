//! Real Hub CLI + relay processes, isolated private state and synthetic keys only.
use anyhow::{Context, Result, ensure};
use gap::{Frame, Kind, handshake::TransportPolicy};
use serde_json::{Value, json};
use std::{path::PathBuf, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
};

struct Scratch(PathBuf);
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
fn hub(root: &std::path::Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_guardian-hub"));
    command
        .env("GUARDIAN_SETTINGS_PROFILE", root.join("profile.json"))
        .env("GUARDIAN_MODEL_STATE", root.join("models.json"))
        .env("GUARDIAN_HUB_STATE", root.join("state.json"))
        .env("GUARDIAN_HUB_CONFIG", root.join("hub.toml"))
        .env("GUARDIAN_KEY", "synthetic-process-regression-only")
        .env_remove("GUARDIAN_REFRESH_MODELS")
        .env_remove("GUARDIAN_DEVICE_ID")
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    command
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires locally built gap-bus; isolated process-level CLI and GAP regression"]
async fn real_hub_local_import_remote_metadata_and_mutation_rejection() -> Result<()> {
    let root = std::env::temp_dir().join(format!("guardian-hub-process-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&root)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700))?;
    }
    let _scratch = Scratch(root.clone());
    std::fs::write(root.join("hub.toml"), "providers = []\n")?;
    let input = json!({"profile":{
        "providers":[{"id":"fixture","kind":"api","adapter":"openai_compatible",
        "display_name":"Fixture","endpoint":"https://synthetic.invalid/v1",
        "paused":true,"credential_ref":"SYNTHETIC_PRIVATE_ENV"}],
        "preferences":{"private_marker":"private-setting-marker"}},
        "secrets":{"fixture":"synthetic-provider-secret-marker"}});
    let mut importer = hub(&root)
        .args(["settings", "import"])
        .stdin(Stdio::piped())
        .spawn()?;
    let mut stdin = importer.stdin.take().context("import stdin")?;
    stdin.write_all(&serde_json::to_vec(&input)?).await?;
    drop(stdin);
    let imported = importer.wait_with_output().await?;
    ensure!(imported.status.success(), "local import failed");
    let local_profile = std::fs::read(root.join("profile.json"))?;
    let local_envelope: Value = serde_json::from_slice(&local_profile)?;
    let envelope = local_envelope["encrypted_secrets"]
        .as_str()
        .context("local envelope")?;
    ensure!(
        envelope.starts_with("local-v1:"),
        "import did not use local key"
    );

    let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
    let address = listener.local_addr()?;
    drop(listener);
    let bus = std::env::var_os("GAP_BUS_BIN")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(env!("CARGO_BIN_EXE_guardian-hub"))
                .parent()
                .unwrap()
                .join("gap-bus")
        });
    let key = gap::derive_key("synthetic-process-regression-only");
    let mut relay = Command::new(bus)
        .arg(address.to_string())
        .env("GUARDIAN_BUS_STATE", root.join("relay.sqlite3"))
        .env("GUARDIAN_BUS_LEGACY_STATE", root.join("no-legacy.json"))
        .env(
            "GUARDIAN_BUS_AUTH_KEY",
            gap::encode_key(&gap::derive_relay_auth_key(&key)),
        )
        .env_remove("GUARDIAN_KEY")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    let url = format!("ws://{address}");
    let (tx, mut rx) = tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            if let Ok(connection) = gap::connect_with_policy(
                &url,
                "fixture-client",
                &key,
                &["client"],
                TransportPolicy {
                    allow_insecure_loopback: true,
                },
            )
            .await
            {
                break connection;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .context("relay ready")?;
    let mut service = hub(&root)
        .env("GUARDIAN_BUS", &url)
        .env("GUARDIAN_ALLOW_INSECURE_LOOPBACK", "true")
        .env("GUARDIAN_HUB_SERVICE", "1")
        .stderr(Stdio::inherit())
        .spawn()?;
    let mut output = BufReader::new(service.stdout.take().context("Hub stdout")?).lines();
    let ready = tokio::time::timeout(Duration::from_secs(15), output.next_line()).await??;
    ensure!(
        ready.is_some_and(|s| s.contains(" via ")),
        "Hub exited before ready"
    );
    // Exercise the live capability-directed settings API after authenticated ready.
    for kind in [
        Kind::GetSettingsProfile,
        Kind::SyncSettingsProfile,
        Kind::ListProviders,
        Kind::ListModels,
        Kind::PutSettingsProfile,
        Kind::CreateProvider,
        Kind::UpdateProvider,
        Kind::PauseProvider,
        Kind::DeleteProvider,
        Kind::TestProvider,
        Kind::ProviderAuthStart,
        Kind::ProviderAuthPoll,
        Kind::ProviderAuthDisconnect,
        Kind::RefreshModels,
    ] {
        let request = Frame::new(
            "fixture-client",
            "cap:hub",
            kind,
            &json!({"providers":[],"encrypted_secrets":"attacker-controlled-envelope"}),
            &key,
        )?;
        let request_id = request.id.clone();
        tx.send_frame(request).await?;
        let body = tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                let (frame, body) = rx.next().await.context("relay closed")??;
                if frame.kind != Kind::DeliveryAck {
                    tx.acknowledge(&frame).await?;
                }
                if frame.reply_to.as_deref() == Some(request_id.as_str()) {
                    return Ok::<_, anyhow::Error>(body);
                }
            }
        })
        .await
        .with_context(|| format!("Hub reply timeout for {kind:?}"))??;
        let encoded = serde_json::to_string(&body)?;
        for forbidden in [
            envelope,
            "synthetic-provider-secret-marker",
            "private-setting-marker",
            "SYNTHETIC_PRIVATE_ENV",
            "https://synthetic.invalid",
            "encrypted_secrets",
        ] {
            ensure!(
                !encoded.contains(forbidden),
                "private field in remote response"
            );
        }
        if !matches!(
            kind,
            Kind::GetSettingsProfile
                | Kind::SyncSettingsProfile
                | Kind::ListProviders
                | Kind::ListModels
        ) {
            ensure!(
                body["error"]
                    .as_str()
                    .is_some_and(|s| s.contains("local-only")),
                "remote mutation was not explicitly rejected"
            );
        }
    }
    let offline = hub(&root)
        .args(["settings", "import"])
        .stdin(Stdio::null())
        .output()
        .await?;
    ensure!(
        !offline.status.success(),
        "offline manager bypassed running Hub lock"
    );
    ensure!(
        std::fs::read(root.join("profile.json"))? == local_profile,
        "remote requests or competing import changed profile"
    );
    service.kill().await?;
    service.wait().await?;
    let shown = hub(&root).args(["settings", "show"]).output().await?;
    ensure!(
        shown.status.success(),
        "local show did not reopen after Hub exit"
    );
    ensure!(serde_json::from_slice::<Value>(&shown.stdout)?["credential_mode"] == "local_only");
    relay.kill().await?;
    relay.wait().await?;
    Ok(())
}
