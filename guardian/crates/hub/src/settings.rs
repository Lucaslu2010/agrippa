//! Owner-local settings and credentials. GAP never receives this profile or key.
use anyhow::{Context, Result, ensure};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

const MAX_PROFILE_BYTES: u64 = 1024 * 1024;
const LOCAL_PREFIX: &str = "local-v1:";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProviderKind {
    Subscription,
    Api,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProviderRecord {
    pub id: String,
    pub kind: ProviderKind,
    pub adapter: String,
    pub display_name: String,
    #[serde(default)]
    pub endpoint: String,
    #[serde(default)]
    pub allow_insecure_loopback: bool,
    #[serde(default)]
    pub paused: bool,
    #[serde(default)]
    pub credential_ref: String,
    #[serde(default)]
    pub last_refresh_ms: u64,
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct SettingsProfile {
    #[serde(default)]
    pub revision: u64,
    #[serde(default)]
    pub updated_at_ms: u64,
    #[serde(default)]
    pub providers: Vec<ProviderRecord>,
    #[serde(default)]
    pub model_hierarchy: Vec<String>,
    #[serde(default)]
    pub preferences: Value,
    /// Local-key envelope. Never serialize the profile onto GAP, even encrypted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encrypted_secrets: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
struct BoundSecret {
    // None retains an orphaned legacy credential without ever reusing it.
    endpoint: Option<String>,
    value: String,
}

pub struct SettingsStore {
    path: PathBuf,
    profile: SettingsProfile,
    key: gap::Key,
    needs_bootstrap: bool,
    _lock: File,
}

fn sibling(path: &Path, suffix: &str) -> Result<PathBuf> {
    let name = path.file_name().context("settings path needs a filename")?;
    let mut name = name.to_os_string();
    name.push(suffix);
    Ok(path.with_file_name(name))
}

fn private_parent(path: &Path) -> Result<()> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .context("settings require a dedicated private directory")?;
    let _ = parent;
    gap::check_private_parent(path)
}

fn check_file(path: &Path) -> Result<()> {
    let meta = std::fs::symlink_metadata(path)?;
    ensure!(
        meta.is_file() && !meta.file_type().is_symlink(),
        "settings files must be regular files, not symlinks"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        ensure!(
            meta.permissions().mode() & 0o077 == 0,
            "settings file must be owner-only (0600)"
        );
    }
    ensure!(
        gap::ensure_private_file(path)?,
        "private settings file is missing"
    );
    Ok(())
}

fn read_private(path: &Path) -> Result<Vec<u8>> {
    check_file(path)?;
    let mut bytes = Vec::new();
    File::open(path)?
        .take(MAX_PROFILE_BYTES + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 <= MAX_PROFILE_BYTES,
        "settings file exceeds size limit"
    );
    Ok(bytes)
}

fn create_private(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    Ok(())
}

fn validate(profile: &SettingsProfile) -> Result<()> {
    ensure!(profile.providers.len() <= 128, "too many providers");
    let mut ids = BTreeSet::new();
    for p in &profile.providers {
        ensure!(
            !p.id.is_empty()
                && p.id.len() <= 64
                && p.id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b)),
            "invalid provider id"
        );
        ensure!(
            !p.display_name.trim().is_empty() && p.display_name.len() <= 256,
            "invalid provider display name"
        );
        ensure!(ids.insert(&p.id), "duplicate provider id");
        if !p.endpoint.is_empty() {
            crate::endpoint::provider_base(&p.endpoint, p.allow_insecure_loopback)?;
        } else {
            ensure!(
                p.kind == ProviderKind::Subscription,
                "API provider requires an endpoint"
            );
        }
    }
    Ok(())
}

fn binding(provider: &ProviderRecord) -> Result<Option<String>> {
    if provider.endpoint.is_empty() {
        return Ok(None);
    }
    Ok(Some(crate::endpoint::provider_identity(
        &provider.endpoint,
        provider.allow_insecure_loopback,
    )?))
}

impl SettingsStore {
    pub fn open(path: impl Into<PathBuf>, legacy_passphrase: Option<&str>) -> Result<Self> {
        let path = path.into();
        private_parent(&path)?;
        let lock_path = sibling(&path, ".lock")?;
        if lock_path.exists() || lock_path.is_symlink() {
            check_file(&lock_path)?;
        }
        let mut options = OpenOptions::new();
        options.read(true).write(true).create(true).truncate(false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let lock = options.open(lock_path)?;
        lock.try_lock()
            .map_err(|_| anyhow::anyhow!("settings are in use by another Hub or local manager"))?;
        let raw = if path.exists() || path.is_symlink() {
            Some(read_private(&path)?)
        } else {
            None
        };
        let profile: SettingsProfile = match &raw {
            Some(bytes) => serde_json::from_slice(bytes)
                .map_err(|_| anyhow::anyhow!("invalid settings profile JSON"))?,
            None => SettingsProfile::default(),
        };
        validate(&profile)?;
        let key_path = sibling(&path, ".local-key")?;
        let key = if key_path.exists() || key_path.is_symlink() {
            read_private(&key_path)?
                .try_into()
                .map_err(|_| anyhow::anyhow!("invalid local settings key"))?
        } else {
            ensure!(
                !profile
                    .encrypted_secrets
                    .as_ref()
                    .is_some_and(|s| s.starts_with(LOCAL_PREFIX)),
                "local settings key is missing; restore it, do not regenerate"
            );
            let mut key = [0; 32];
            rand::rngs::OsRng.fill_bytes(&mut key);
            create_private(&key_path, &key)?;
            key
        };
        let mut store = Self {
            path,
            profile,
            key,
            needs_bootstrap: raw.is_none(),
            _lock: lock,
        };
        if let Some(envelope) = store.profile.encrypted_secrets.as_deref() {
            if envelope.starts_with(LOCAL_PREFIX) {
                store.secrets()?; // Missing/wrong/corrupt key never silently clears credentials.
            } else {
                let passphrase = legacy_passphrase
                    .context("legacy credentials need GUARDIAN_KEY for one-time local migration")?;
                let bytes = gap::open(&gap::derive_settings_key(passphrase), envelope)
                    .map_err(|_| anyhow::anyhow!("cannot decrypt legacy settings credentials"))?;
                let old: BTreeMap<String, String> = serde_json::from_slice(&bytes)
                    .map_err(|_| anyhow::anyhow!("invalid legacy credentials JSON"))?;
                let mut secrets = BTreeMap::new();
                for (id, value) in old {
                    let endpoint = store
                        .profile
                        .providers
                        .iter()
                        .find(|p| p.id == id)
                        .map(binding)
                        .transpose()?
                        .flatten();
                    secrets.insert(id, BoundSecret { endpoint, value });
                }
                let backup = sibling(
                    &store.path,
                    &format!(".legacy-{}.bak", uuid::Uuid::new_v4()),
                )?;
                create_private(
                    &backup,
                    raw.as_deref().context("legacy profile bytes unavailable")?,
                )?;
                let candidate = store.profile.clone();
                store.commit(candidate, &secrets)?;
                // Verify persisted envelope before treating the migration as successful.
                let saved: SettingsProfile = serde_json::from_slice(&read_private(&store.path)?)
                    .map_err(|_| anyhow::anyhow!("cannot reopen migrated settings"))?;
                ensure!(
                    saved.encrypted_secrets == store.profile.encrypted_secrets,
                    "migrated envelope was not persisted"
                );
                store.secrets()?;
                eprintln!(
                    "[settings] migrated credentials to a local-only key; rotate previously shared provider keys"
                );
            }
        }
        Ok(store)
    }

    pub fn needs_bootstrap(&self) -> bool {
        self.needs_bootstrap
    }

    pub fn snapshot(&self) -> SettingsProfile {
        self.profile.clone()
    }

    pub fn public_metadata(&self) -> Value {
        // Construct a DTO: never include preferences, endpoints, credential_ref or envelope.
        json!({"revision": self.profile.revision, "updated_at_ms": self.profile.updated_at_ms,
            "credential_mode": "local_only", "providers": self.profile.providers.iter().map(|p| json!({
                "id":p.id,"kind":p.kind,"adapter":p.adapter,"display_name":p.display_name,"paused":p.paused
            })).collect::<Vec<_>>(), "model_hierarchy": self.profile.model_hierarchy})
    }

    fn secrets(&self) -> Result<BTreeMap<String, BoundSecret>> {
        let Some(envelope) = &self.profile.encrypted_secrets else {
            return Ok(BTreeMap::new());
        };
        let envelope = envelope
            .strip_prefix(LOCAL_PREFIX)
            .context("legacy settings envelope has not been migrated")?;
        let bytes = gap::open(&self.key, envelope).map_err(|_| {
            anyhow::anyhow!("cannot open local credentials; restore the matching key/profile pair")
        })?;
        serde_json::from_slice(&bytes).map_err(|_| anyhow::anyhow!("invalid local credentials map"))
    }

    fn commit(
        &mut self,
        mut candidate: SettingsProfile,
        secrets: &BTreeMap<String, BoundSecret>,
    ) -> Result<SettingsProfile> {
        validate(&candidate)?;
        candidate.revision = self.profile.revision.saturating_add(1);
        candidate.updated_at_ms = now_ms();
        let plaintext = serde_json::to_vec(secrets)?;
        candidate.encrypted_secrets = Some(format!(
            "{LOCAL_PREFIX}{}",
            gap::seal(&self.key, &plaintext)?
        ));
        let bytes = serde_json::to_vec_pretty(&candidate)?;
        ensure!(
            bytes.len() as u64 <= MAX_PROFILE_BYTES,
            "settings profile exceeds size limit"
        );
        gap::write_private_atomic(&self.path, &bytes)?;
        self.profile = candidate;
        self.needs_bootstrap = false;
        Ok(self.snapshot())
    }

    pub fn import(
        &mut self,
        mut candidate: SettingsProfile,
        supplied: BTreeMap<String, String>,
    ) -> Result<SettingsProfile> {
        ensure!(
            candidate.encrypted_secrets.is_none(),
            "import plaintext secrets through private stdin, not an envelope"
        );
        validate(&candidate)?;
        let mut secrets = self.secrets()?;
        for provider in &candidate.providers {
            if let Some(old) = self
                .profile
                .providers
                .iter()
                .find(|old| old.id == provider.id)
            {
                ensure!(
                    binding(old)? == binding(provider)?,
                    "delete the existing provider before changing its endpoint"
                );
            }
        }
        // Deleted provider IDs cannot reconnect old credentials when reused.
        secrets.retain(|id, _| candidate.providers.iter().any(|p| &p.id == id));
        for (id, value) in supplied {
            ensure!(
                !value.is_empty() && value.len() <= 16_384,
                "invalid provider credential length"
            );
            let provider = candidate
                .providers
                .iter()
                .find(|p| p.id == id)
                .context("credential does not match an imported provider")?;
            secrets.insert(
                id,
                BoundSecret {
                    endpoint: binding(provider)?,
                    value,
                },
            );
        }
        candidate.encrypted_secrets = None;
        self.commit(candidate, &secrets)
    }

    pub fn mark_refreshed(&mut self, id: &str, timestamp: u64) -> Result<()> {
        let mut candidate = self.profile.clone();
        candidate
            .providers
            .iter_mut()
            .find(|p| p.id == id)
            .context("provider not found")?
            .last_refresh_ms = timestamp;
        self.commit(candidate, &self.secrets()?)?;
        Ok(())
    }

    pub fn discovery_providers(&self) -> Result<Vec<crate::cascade::Provider>> {
        let secrets = self.secrets()?;
        self.profile
            .providers
            .iter()
            .filter(|p| !p.paused && !p.endpoint.is_empty())
            .map(|p| {
                let endpoint = binding(p)?;
                let key = secrets
                    .get(&p.id)
                    .filter(|s| s.endpoint.is_some() && s.endpoint == endpoint)
                    .map(|s| s.value.clone());
                Ok(crate::cascade::Provider {
                    id: p.id.clone(),
                    base_url: p.endpoint.clone(),
                    allow_insecure_loopback: p.allow_insecure_loopback,
                    models: Vec::new(),
                    api_key_env: (!p.credential_ref.is_empty()).then(|| p.credential_ref.clone()),
                    api_key: key,
                })
            })
            .collect()
    }
}

pub fn remote_settings_write(kind: gap::Kind) -> bool {
    use gap::Kind::*;
    matches!(
        kind,
        PutSettingsProfile
            | CreateProvider
            | UpdateProvider
            | PauseProvider
            | DeleteProvider
            | TestProvider
            | ProviderAuthStart
            | ProviderAuthPoll
            | ProviderAuthDisconnect
            | RefreshModels
    )
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}

#[cfg(test)]
#[path = "settings_tests.rs"]
mod tests;
