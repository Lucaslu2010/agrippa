use super::*;

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("guardian-settings-{}", uuid::Uuid::new_v4()));
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&path).unwrap();
        Self(path)
    }
    fn path(&self) -> PathBuf {
        self.0.join("profile.json")
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
fn provider() -> ProviderRecord {
    ProviderRecord {
        id: "p".into(),
        kind: ProviderKind::Api,
        adapter: "openai_compatible".into(),
        display_name: "Provider".into(),
        endpoint: "https://example.test/v1".into(),
        allow_insecure_loopback: false,
        paused: false,
        credential_ref: "PRIVATE_ENV_NAME".into(),
        last_refresh_ms: 0,
    }
}
fn profile() -> SettingsProfile {
    SettingsProfile {
        providers: vec![provider()],
        preferences: json!({"private":"private-preference-marker"}),
        ..Default::default()
    }
}
fn without_envelope(store: &SettingsStore) -> SettingsProfile {
    let mut result = store.snapshot();
    result.encrypted_secrets = None;
    result
}

#[test]
fn local_key_reopens_and_public_dto_cannot_contain_private_fields() {
    let fixture = Fixture::new();
    let mut store = SettingsStore::open(fixture.path(), None).unwrap();
    store
        .import(
            profile(),
            BTreeMap::from([("p".into(), "synthetic-secret-marker".into())]),
        )
        .unwrap();
    let output = store.public_metadata().to_string();
    for value in [
        "encrypted_secrets",
        "credential_ref",
        "PRIVATE_ENV_NAME",
        "private-preference-marker",
        "synthetic-secret-marker",
        "example.test",
    ] {
        assert!(!output.contains(value), "private field escaped: {value}");
    }
    assert_eq!(
        store.discovery_providers().unwrap()[0].api_key.as_deref(),
        Some("synthetic-secret-marker")
    );
    let revision = store.snapshot().revision;
    let bytes = read_private(&fixture.path()).unwrap();
    assert!(!String::from_utf8_lossy(&bytes).contains("synthetic-secret-marker"));
    drop(store);
    let reopened = SettingsStore::open(fixture.path(), None).unwrap();
    assert_eq!(reopened.snapshot().revision, revision);
    assert_eq!(
        reopened.discovery_providers().unwrap()[0]
            .api_key
            .as_deref(),
        Some("synthetic-secret-marker")
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(sibling(&fixture.path(), ".local-key").unwrap())
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        assert_eq!(
            std::fs::metadata(&fixture.0).unwrap().permissions().mode() & 0o777,
            0o700
        );
    }
}

#[test]
fn legacy_migration_keeps_private_backup_and_no_longer_uses_group_key() {
    let fixture = Fixture::new();
    let mut legacy = profile();
    let group_key = gap::derive_settings_key("test-only-group-passphrase");
    legacy.encrypted_secrets = Some(
        gap::seal(
            &group_key,
            &serde_json::to_vec(&BTreeMap::from([("p", "synthetic-legacy-key")])).unwrap(),
        )
        .unwrap(),
    );
    let original = serde_json::to_vec(&legacy).unwrap();
    create_private(&fixture.path(), &original).unwrap();
    assert!(SettingsStore::open(fixture.path(), Some("wrong-test-key")).is_err());
    assert_eq!(read_private(&fixture.path()).unwrap(), original);
    let store = SettingsStore::open(fixture.path(), Some("test-only-group-passphrase")).unwrap();
    assert_eq!(
        store.discovery_providers().unwrap()[0].api_key.as_deref(),
        Some("synthetic-legacy-key")
    );
    let envelope = store.snapshot().encrypted_secrets.unwrap();
    assert!(gap::open(&group_key, envelope.strip_prefix(LOCAL_PREFIX).unwrap()).is_err());
    let backups: Vec<_> = std::fs::read_dir(&fixture.0)
        .unwrap()
        .map(|p| p.unwrap().path())
        .filter(|p| p.extension().is_some_and(|s| s == "bak"))
        .collect();
    assert_eq!(backups.len(), 1);
    assert_eq!(read_private(&backups[0]).unwrap(), original);
    drop(store);
    assert!(SettingsStore::open(fixture.path(), None).is_ok());
}

#[test]
fn deleting_and_recreating_id_cannot_reuse_credentials_or_redirect_them() {
    let fixture = Fixture::new();
    let mut store = SettingsStore::open(fixture.path(), None).unwrap();
    store
        .import(
            profile(),
            BTreeMap::from([("p".into(), "synthetic-bound-key".into())]),
        )
        .unwrap();
    let mut changed = without_envelope(&store);
    changed.providers[0].endpoint = "https://other.test/v1".into();
    assert!(store.import(changed, BTreeMap::new()).is_err());
    assert_eq!(
        store.snapshot().providers[0].endpoint,
        "https://example.test/v1"
    );
    store
        .import(SettingsProfile::default(), BTreeMap::new())
        .unwrap();
    let mut recreated = profile();
    recreated.providers[0].endpoint = "https://other.test/v1".into();
    store.import(recreated, BTreeMap::new()).unwrap();
    assert!(store.discovery_providers().unwrap()[0].api_key.is_none());
}

#[test]
fn missing_or_wrong_local_key_never_regenerates_or_overwrites_profile() {
    let fixture = Fixture::new();
    let mut store = SettingsStore::open(fixture.path(), None).unwrap();
    store
        .import(
            profile(),
            BTreeMap::from([("p".into(), "synthetic-key".into())]),
        )
        .unwrap();
    drop(store);
    let original = read_private(&fixture.path()).unwrap();
    let key_path = sibling(&fixture.path(), ".local-key").unwrap();
    std::fs::remove_file(&key_path).unwrap();
    assert!(SettingsStore::open(fixture.path(), None).is_err());
    assert!(!key_path.exists());
    create_private(&key_path, &[9; 32]).unwrap();
    assert!(SettingsStore::open(fixture.path(), None).is_err());
    assert_eq!(read_private(&fixture.path()).unwrap(), original);
}

#[test]
fn failed_validation_and_write_leave_memory_unchanged() {
    let fixture = Fixture::new();
    let mut store = SettingsStore::open(fixture.path(), None).unwrap();
    store.import(profile(), BTreeMap::new()).unwrap();
    let revision = store.snapshot().revision;
    let mut invalid = without_envelope(&store);
    invalid.providers[0].endpoint = "http://127.0.0.1:80@evil.test".into();
    assert!(store.import(invalid, BTreeMap::new()).is_err());
    assert_eq!(store.snapshot().revision, revision);
    let mut candidate = without_envelope(&store);
    candidate.providers[0].paused = true;
    // Only this fixture's exact file is replaced by a directory to force failure.
    std::fs::remove_file(fixture.path()).unwrap();
    std::fs::create_dir(fixture.path()).unwrap();
    assert!(store.import(candidate, BTreeMap::new()).is_err());
    assert_eq!(store.snapshot().revision, revision);
    assert!(!store.snapshot().providers[0].paused);
}

#[test]
fn lock_child() {
    let Some(path) = std::env::var_os("GUARDIAN_TEST_SETTINGS_LOCK_PATH") else {
        return;
    };
    assert!(SettingsStore::open(PathBuf::from(path), None).is_err());
}
#[test]
fn local_manager_lock_is_exclusive_across_processes() {
    let fixture = Fixture::new();
    let store = SettingsStore::open(fixture.path(), None).unwrap();
    assert!(SettingsStore::open(fixture.path(), None).is_err());
    let status = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "settings::tests::lock_child", "--nocapture"])
        .env("GUARDIAN_TEST_SETTINGS_LOCK_PATH", fixture.path())
        .status()
        .unwrap();
    assert!(status.success());
    drop(store);
    assert!(SettingsStore::open(fixture.path(), None).is_ok());
}

#[cfg(unix)]
#[test]
fn rejects_shared_files_and_symlinks() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let fixture = Fixture::new();
    create_private(&fixture.path(), b"{}").unwrap();
    std::fs::set_permissions(fixture.path(), std::fs::Permissions::from_mode(0o644)).unwrap();
    assert!(SettingsStore::open(fixture.path(), None).is_err());
    std::fs::set_permissions(fixture.path(), std::fs::Permissions::from_mode(0o600)).unwrap();
    let link = fixture.0.join("link.json");
    symlink(fixture.path(), &link).unwrap();
    assert!(SettingsStore::open(link, None).is_err());
}

#[test]
fn every_remote_credential_mutation_is_local_only() {
    use gap::Kind::*;
    for kind in [
        PutSettingsProfile,
        CreateProvider,
        UpdateProvider,
        PauseProvider,
        DeleteProvider,
        TestProvider,
        ProviderAuthStart,
        ProviderAuthPoll,
        ProviderAuthDisconnect,
        RefreshModels,
    ] {
        assert!(remote_settings_write(kind));
    }
    for kind in [
        GetSettingsProfile,
        SyncSettingsProfile,
        ListProviders,
        ListModels,
    ] {
        assert!(!remote_settings_write(kind));
    }
}

#[test]
fn local_state_controls_runtime_without_resurrecting_toml_credentials() {
    use crate::local_settings::{bootstrap_toml, runtime_providers};
    let fixture = Fixture::new();
    let configured = vec![crate::cascade::Provider {
        id: "p".into(),
        base_url: "https://example.test/v1".into(),
        allow_insecure_loopback: false,
        models: vec!["configured-model".into()],
        api_key: None,
        api_key_env: Some("SYNTHETIC_ENV_REFERENCE".into()),
    }];
    let mut store = SettingsStore::open(fixture.path(), None).unwrap();
    bootstrap_toml(&mut store, &configured).unwrap();
    assert_eq!(
        runtime_providers(&configured, &store).unwrap()[0]
            .api_key_env
            .as_deref(),
        Some("SYNTHETIC_ENV_REFERENCE")
    );
    let mut paused = without_envelope(&store);
    paused.providers[0].paused = true;
    store.import(paused, BTreeMap::new()).unwrap();
    assert!(runtime_providers(&configured, &store).unwrap().is_empty());
    store
        .import(SettingsProfile::default(), BTreeMap::new())
        .unwrap();
    drop(store);
    let mut store = SettingsStore::open(fixture.path(), None).unwrap();
    assert!(!store.needs_bootstrap());
    bootstrap_toml(&mut store, &configured).unwrap();
    assert!(runtime_providers(&configured, &store).unwrap().is_empty());
    let mut recreated = profile();
    recreated.providers[0].credential_ref.clear();
    store.import(recreated, BTreeMap::new()).unwrap();
    let providers = runtime_providers(&configured, &store).unwrap();
    assert_eq!(providers.len(), 1);
    assert_eq!(providers[0].models, ["configured-model"]);
    assert!(providers[0].api_key.is_none() && providers[0].api_key_env.is_none());
    // A new imported provider is a runtime provider, not just cosmetic metadata.
    let mut imported = profile();
    imported.providers[0].id = "new-provider".into();
    imported.providers[0].credential_ref.clear();
    store
        .import(
            imported,
            BTreeMap::from([("new-provider".into(), "synthetic-new-key".into())]),
        )
        .unwrap();
    let providers = runtime_providers(&configured, &store).unwrap();
    assert_eq!(providers[0].id, "new-provider");
    assert_eq!(providers[0].api_key.as_deref(), Some("synthetic-new-key"));
}
