//! Durable, synchronizable Guardian settings profile.
//!
//! Provider metadata and model priority are readable to every authorized
//! Guardian client. Credential material is an opaque, client-encrypted blob:
//! the Hub stores and relays it but never logs or interprets its plaintext.

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProviderKind {
    Subscription,
    Api,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderRecord {
    pub id: String,
    pub kind: ProviderKind,
    pub adapter: String,
    pub display_name: String,
    #[serde(default)]
    pub endpoint: String,
    #[serde(default)]
    pub paused: bool,
    #[serde(default)]
    pub credential_ref: String,
    #[serde(default)]
    pub last_refresh_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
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
    pub preferences: serde_json::Value,
    /// Authenticated ciphertext created on a client using the Guardian group
    /// settings key. This is deliberately opaque to this module.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encrypted_secrets: Option<String>,
}

pub struct SettingsStore {
    path: PathBuf,
    profile: SettingsProfile,
}

impl SettingsStore {
    pub fn open(path: impl Into<PathBuf>) -> Result<Self> {
        let path = path.into();
        let profile = if path.exists() {
            serde_json::from_slice(&std::fs::read(&path)?)
                .with_context(|| format!("parse settings profile {}", path.display()))?
        } else {
            SettingsProfile::default()
        };
        Ok(Self { path, profile })
    }
    pub fn snapshot(&self) -> SettingsProfile {
        self.profile.clone()
    }
    /// Last-writer-wins: a client writes the entire profile snapshot. The Hub
    /// assigns the monotonic revision used by reconnecting clients.
    pub fn replace(&mut self, mut profile: SettingsProfile) -> Result<SettingsProfile> {
        profile.revision = self.profile.revision.saturating_add(1);
        profile.updated_at_ms = now_ms();
        self.profile = profile;
        self.flush()?;
        Ok(self.snapshot())
    }
    pub fn create_provider(&mut self, provider: ProviderRecord) -> Result<SettingsProfile> {
        if provider.id.trim().is_empty() || provider.display_name.trim().is_empty() {
            bail!("provider id and display_name are required")
        }
        if self
            .profile
            .providers
            .iter()
            .any(|existing| existing.id == provider.id)
        {
            bail!("provider id already exists")
        }
        self.profile.providers.push(provider);
        self.touch()
    }
    pub fn update_provider(&mut self, provider: ProviderRecord) -> Result<SettingsProfile> {
        let existing = self
            .profile
            .providers
            .iter_mut()
            .find(|existing| existing.id == provider.id)
            .context("provider not found")?;
        *existing = provider;
        self.touch()
    }
    pub fn pause_provider(&mut self, id: &str, paused: bool) -> Result<SettingsProfile> {
        let provider = self
            .profile
            .providers
            .iter_mut()
            .find(|provider| provider.id == id)
            .context("provider not found")?;
        provider.paused = paused;
        self.touch()
    }
    pub fn delete_provider(&mut self, id: &str) -> Result<SettingsProfile> {
        let before = self.profile.providers.len();
        self.profile.providers.retain(|provider| provider.id != id);
        if self.profile.providers.len() == before {
            bail!("provider not found")
        }
        self.profile
            .model_hierarchy
            .retain(|model| !model.starts_with(&format!("{id}/")));
        self.touch()
    }
    pub fn mark_refreshed(&mut self, id: &str, timestamp_ms: u64) -> Result<SettingsProfile> {
        let provider = self
            .profile
            .providers
            .iter_mut()
            .find(|provider| provider.id == id)
            .context("provider not found")?;
        provider.last_refresh_ms = timestamp_ms;
        self.touch()
    }
    fn touch(&mut self) -> Result<SettingsProfile> {
        self.profile.revision = self.profile.revision.saturating_add(1);
        self.profile.updated_at_ms = now_ms();
        self.flush()?;
        Ok(self.snapshot())
    }
    fn flush(&self) -> Result<()> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let tmp = self.path.with_extension("tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(&self.profile)?)?;
        std::fs::rename(tmp, &self.path)?;
        Ok(())
    }
}

/// Opens the credential map only in the local Hub process. The stored profile
/// and every relay frame retain only the authenticated ciphertext.
pub fn decrypt_secrets(
    profile: &SettingsProfile,
    passphrase: &str,
) -> Result<std::collections::BTreeMap<String, String>> {
    let Some(envelope) = &profile.encrypted_secrets else {
        return Ok(Default::default());
    };
    let bytes = gap::open(&gap::derive_settings_key(passphrase), envelope)
        .context("open settings secret envelope")?;
    serde_json::from_slice(&bytes).context("parse settings secret envelope")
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
mod tests {
    use super::*;
    fn store() -> SettingsStore {
        SettingsStore::open(
            std::env::temp_dir().join(format!("guardian-settings-{}.json", uuid::Uuid::new_v4())),
        )
        .unwrap()
    }
    fn provider(id: &str) -> ProviderRecord {
        ProviderRecord {
            id: id.into(),
            kind: ProviderKind::Api,
            adapter: "openai_compatible".into(),
            display_name: id.into(),
            endpoint: "https://example.test/v1".into(),
            paused: false,
            credential_ref: "keychain:test".into(),
            last_refresh_ms: 0,
        }
    }
    #[test]
    fn provider_lifecycle_updates_revision_and_hierarchy() {
        let mut settings = store();
        settings.create_provider(provider("one")).unwrap();
        let mut profile = settings.snapshot();
        profile.model_hierarchy.push("one/model".into());
        settings.replace(profile).unwrap();
        let snapshot = settings.pause_provider("one", true).unwrap();
        assert!(snapshot.providers[0].paused);
        assert!(
            settings
                .delete_provider("one")
                .unwrap()
                .model_hierarchy
                .is_empty()
        );
    }
}
