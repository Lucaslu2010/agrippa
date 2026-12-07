//! Persistent, user-owned model catalog and fallback hierarchy.
//!
//! Health can temporarily make an entry unavailable, but it never changes the
//! ordering saved by the user.

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProviderCatalog {
    pub provider_id: String,
    pub display_name: String,
    pub api_type: String,
    pub endpoint: String,
    #[serde(default)]
    pub discovered_models: Vec<String>,
    #[serde(default)]
    pub last_refresh_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ModelPreference {
    pub provider_id: String,
    pub model_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct ModelHealth {
    #[serde(default)]
    pub consecutive_failures: u32,
    #[serde(default)]
    pub cooldown_until_ms: u64,
    #[serde(default)]
    pub last_success_ms: u64,
    #[serde(default)]
    pub last_latency_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct Usage {
    pub requests: u64,
    pub failures: u64,
    pub fallbacks: u64,
    pub known_tokens: u64,
    pub total_latency_ms: u64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FailureClass {
    TemporaryNetwork,
    Timeout,
    RateLimit,
    ProviderOverload,
    ServerError,
    Authentication,
    InvalidRequest,
    ModelUnavailable,
    ContextLimit,
}

impl FailureClass {
    pub fn retryable(self) -> bool {
        matches!(
            self,
            Self::TemporaryNetwork
                | Self::Timeout
                | Self::RateLimit
                | Self::ProviderOverload
                | Self::ServerError
        )
    }
    pub fn provider_wide(self) -> bool {
        matches!(self, Self::Authentication)
    }
}

pub fn classify(error: &str) -> FailureClass {
    let e = error.to_ascii_lowercase();
    if e.contains("401")
        || e.contains("403")
        || e.contains("api_key")
        || e.contains("authentication")
    {
        FailureClass::Authentication
    } else if e.contains("context") && (e.contains("limit") || e.contains("length")) {
        FailureClass::ContextLimit
    } else if e.contains("model_not_found") || e.contains("model unavailable") || e.contains("404")
    {
        FailureClass::ModelUnavailable
    } else if e.contains("400") || e.contains("422") || e.contains("invalid request") {
        FailureClass::InvalidRequest
    } else if e.contains("429") || e.contains("rate limit") {
        FailureClass::RateLimit
    } else if e.contains("overload") || e.contains("capacity") || e.contains("529") {
        FailureClass::ProviderOverload
    } else if e.contains("500") || e.contains("502") || e.contains("503") || e.contains("504") {
        FailureClass::ServerError
    } else if e.contains("timeout") || e.contains("timed out") {
        FailureClass::Timeout
    } else {
        FailureClass::TemporaryNetwork
    }
}

#[derive(Debug, Serialize, Deserialize, Default)]
struct Stored {
    #[serde(default)]
    catalogs: BTreeMap<String, ProviderCatalog>,
    #[serde(default)]
    hierarchy: Vec<ModelPreference>,
    #[serde(default)]
    health: BTreeMap<String, ModelHealth>,
    #[serde(default)]
    usage: BTreeMap<String, Usage>,
}

pub struct ModelStore {
    path: PathBuf,
    inner: Stored,
}

impl ModelStore {
    pub fn open(path: impl Into<PathBuf>) -> Result<Self> {
        let path = path.into();
        gap::check_private_parent(&path)?;
        let inner = if gap::ensure_private_file(&path)? {
            serde_json::from_slice(&std::fs::read(&path)?)
                .with_context(|| format!("parse model store {}", path.display()))?
        } else {
            Stored::default()
        };
        Ok(Self { path, inner })
    }
    pub fn refresh(&mut self, catalog: ProviderCatalog) -> Result<()> {
        self.inner
            .catalogs
            .insert(catalog.provider_id.clone(), catalog);
        self.flush()
    }
    pub fn enable(&mut self, entry: ModelPreference) -> Result<()> {
        if !self
            .inner
            .catalogs
            .get(&entry.provider_id)
            .map(|c| c.discovered_models.contains(&entry.model_id))
            .unwrap_or(false)
        {
            bail!("model is not discovered for provider");
        }
        if !self.inner.hierarchy.contains(&entry) {
            self.inner.hierarchy.push(entry);
            self.flush()?;
        }
        Ok(())
    }
    pub fn disable(&mut self, entry: &ModelPreference) -> Result<()> {
        self.inner.hierarchy.retain(|item| item != entry);
        self.flush()
    }
    pub fn reorder(&mut self, from: usize, to: usize) -> Result<()> {
        if from >= self.inner.hierarchy.len() || to >= self.inner.hierarchy.len() {
            bail!("model hierarchy index out of range");
        }
        let item = self.inner.hierarchy.remove(from);
        self.inner.hierarchy.insert(to, item);
        self.flush()
    }
    pub fn hierarchy(&self) -> &[ModelPreference] {
        &self.inner.hierarchy
    }
    pub fn discovered_for(
        &self,
        provider_id: &str,
        endpoint: &str,
        allow_insecure_loopback: bool,
    ) -> Vec<String> {
        let Some(catalog) = self.inner.catalogs.get(provider_id) else {
            return Vec::new();
        };
        let expected = crate::endpoint::provider_identity(endpoint, allow_insecure_loopback).ok();
        if expected.is_some()
            && crate::endpoint::provider_identity(&catalog.endpoint, allow_insecure_loopback).ok()
                == expected
        {
            catalog.discovered_models.clone()
        } else {
            Vec::new()
        }
    }

    pub fn public_metadata(&self) -> serde_json::Value {
        let catalogs: BTreeMap<_, _> = self.inner.catalogs.iter().map(|(id, c)| (id, serde_json::json!({
            "provider_id":c.provider_id,"display_name":c.display_name,"api_type":c.api_type,
            "discovered_models":c.discovered_models,"last_refresh_ms":c.last_refresh_ms
        }))).collect();
        serde_json::json!({"catalogs":catalogs,"hierarchy":self.inner.hierarchy,"health":self.inner.health,"usage":self.inner.usage})
    }
    #[allow(dead_code)]
    pub fn route(&self) -> Vec<ModelPreference> {
        let now = now_ms();
        self.inner
            .hierarchy
            .iter()
            .filter(|entry| {
                self.inner
                    .health
                    .get(&key(entry))
                    .map(|h| h.cooldown_until_ms <= now)
                    .unwrap_or(true)
            })
            .cloned()
            .collect()
    }
    pub fn record(
        &mut self,
        entry: &ModelPreference,
        success: bool,
        latency_ms: u64,
        tokens: Option<u64>,
        fallback: bool,
    ) -> Result<()> {
        let k = key(entry);
        let usage = self.inner.usage.entry(k.clone()).or_default();
        usage.requests += 1;
        usage.total_latency_ms += latency_ms;
        usage.known_tokens += tokens.unwrap_or(0);
        usage.fallbacks += u64::from(fallback);
        let health = self.inner.health.entry(k).or_default();
        health.last_latency_ms = latency_ms;
        if success {
            health.consecutive_failures = 0;
            health.cooldown_until_ms = 0;
            health.last_success_ms = now_ms();
        } else {
            usage.failures += 1;
            health.consecutive_failures += 1;
            if health.consecutive_failures >= 3 {
                health.cooldown_until_ms = now_ms().saturating_add(60_000);
            }
        }
        self.flush()
    }
    fn flush(&self) -> Result<()> {
        gap::write_private_atomic(&self.path, &serde_json::to_vec_pretty(&self.inner)?)
    }
}
fn key(entry: &ModelPreference) -> String {
    format!("{}/{}", entry.provider_id, entry.model_id)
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
    fn path() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("guardian-models-{}", uuid::Uuid::new_v4()));
        gap::ensure_private_dir(&dir).unwrap();
        dir.join("models.json")
    }
    #[test]
    fn refresh_does_not_enable_and_ranking_persists() {
        let path = path();
        let mut store = ModelStore::open(&path).unwrap();
        store
            .refresh(ProviderCatalog {
                provider_id: "p".into(),
                display_name: "Provider".into(),
                api_type: "openai".into(),
                endpoint: "https://p".into(),
                discovered_models: vec!["a".into(), "b".into()],
                last_refresh_ms: 0,
            })
            .unwrap();
        assert!(store.hierarchy().is_empty());
        store
            .enable(ModelPreference {
                provider_id: "p".into(),
                model_id: "b".into(),
            })
            .unwrap();
        store
            .enable(ModelPreference {
                provider_id: "p".into(),
                model_id: "a".into(),
            })
            .unwrap();
        store.reorder(1, 0).unwrap();
        drop(store);
        assert_eq!(
            ModelStore::open(&path).unwrap().hierarchy()[0].model_id,
            "a"
        );
        let _ = std::fs::remove_file(path);
    }
    #[test]
    fn health_cools_but_never_reorders() {
        let path = path();
        let mut store = ModelStore::open(&path).unwrap();
        store
            .refresh(ProviderCatalog {
                provider_id: "p".into(),
                display_name: "P".into(),
                api_type: "x".into(),
                endpoint: "x".into(),
                discovered_models: vec!["a".into(), "b".into()],
                last_refresh_ms: 0,
            })
            .unwrap();
        let a = ModelPreference {
            provider_id: "p".into(),
            model_id: "a".into(),
        };
        let b = ModelPreference {
            provider_id: "p".into(),
            model_id: "b".into(),
        };
        store.enable(a.clone()).unwrap();
        store.enable(b.clone()).unwrap();
        for _ in 0..3 {
            store.record(&a, false, 1, None, false).unwrap();
        }
        assert_eq!(store.route(), vec![b.clone()]);
        assert_eq!(store.hierarchy(), &[a, b]);
        let _ = std::fs::remove_file(path);
    }
    #[test]
    fn classifies_required_failures() {
        assert_eq!(classify("http 401"), FailureClass::Authentication);
        assert_eq!(classify("rate limit"), FailureClass::RateLimit);
        assert_eq!(classify("context length"), FailureClass::ContextLimit);
    }
}
