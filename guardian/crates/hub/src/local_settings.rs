//! Offline owner-local administration. Never accept credentials in argv.
use crate::{
    cascade::{Cascade, Provider},
    models::{ModelStore, ProviderCatalog},
    settings::{SettingsProfile, SettingsStore},
};
use anyhow::{Result, bail, ensure};
use serde::Deserialize;
use std::{collections::BTreeMap, io::Read, path::PathBuf};

pub fn profile_path() -> PathBuf {
    state_path("GUARDIAN_SETTINGS_PROFILE", "settings-profile.json")
}
pub fn model_path() -> PathBuf {
    state_path("GUARDIAN_MODEL_STATE", "models.json")
}
fn state_path(variable: &str, filename: &str) -> PathBuf {
    std::env::var_os(variable)
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(std::env::var_os("HOME").unwrap_or_else(|| ".".into()))
                .join(".guardian")
                .join(filename)
        })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Import {
    profile: SettingsProfile,
    #[serde(default)]
    secrets: BTreeMap<String, String>,
}

/// Import legacy TOML only once, never after an intentional empty replacement.
pub fn bootstrap_toml(store: &mut SettingsStore, configured: &[Provider]) -> Result<()> {
    if store.needs_bootstrap() {
        let providers = configured
            .iter()
            .map(|p| crate::settings::ProviderRecord {
                id: p.id.clone(),
                kind: crate::settings::ProviderKind::Api,
                adapter: "openai_compatible".into(),
                display_name: p.id.clone(),
                endpoint: p.base_url.clone(),
                allow_insecure_loopback: p.allow_insecure_loopback,
                paused: false,
                credential_ref: p.api_key_env.clone().unwrap_or_default(),
                last_refresh_ms: 0,
            })
            .collect();
        store.import(
            SettingsProfile {
                providers,
                ..Default::default()
            },
            BTreeMap::new(),
        )?;
    }
    Ok(())
}

/// The profile governs active providers and key sources. TOML contributes only
/// model names for the same destination, never resurrected environment keys.
pub fn runtime_providers(configured: &[Provider], store: &SettingsStore) -> Result<Vec<Provider>> {
    let mut providers = store.discovery_providers()?;
    for provider in &mut providers {
        let endpoint = crate::endpoint::provider_identity(
            &provider.base_url,
            provider.allow_insecure_loopback,
        )?;
        if let Some(p) = configured.iter().find(|p| p.id == provider.id)
            && crate::endpoint::provider_identity(&p.base_url, p.allow_insecure_loopback)?
                == endpoint
        {
            provider.models = p.models.clone();
        }
    }
    Ok(providers)
}

pub async fn run(args: &[String]) -> Result<()> {
    ensure!(
        args.len() == 1 && matches!(args[0].as_str(), "show" | "import" | "refresh"),
        "usage: guardian-hub settings show|import|refresh (import reads JSON from stdin; no credentials in arguments)"
    );
    let legacy = std::env::var("GUARDIAN_KEY").ok();
    let mut store = SettingsStore::open(profile_path(), legacy.as_deref())?;
    match args[0].as_str() {
        "show" => println!(
            "{}",
            serde_json::to_string_pretty(&store.public_metadata())?
        ),
        "import" => {
            let mut bytes = Vec::new();
            std::io::stdin()
                .take(1024 * 1024 + 1)
                .read_to_end(&mut bytes)?;
            ensure!(
                bytes.len() <= 1024 * 1024,
                "settings import exceeds size limit"
            );
            let input: Import = serde_json::from_slice(&bytes)
                .map_err(|_| anyhow::anyhow!("invalid settings import JSON"))?;
            store.import(input.profile, input.secrets)?;
            println!(
                "{}",
                serde_json::to_string_pretty(&store.public_metadata())?
            );
        }
        "refresh" => {
            // The settings lock is held throughout refresh; a Hub cannot start
            // midway and overwrite this offline manager's state.
            let config = crate::load_config()?;
            bootstrap_toml(&mut store, &config.providers)?;
            let providers = store.discovery_providers()?;
            let mut models = ModelStore::open(model_path())?;
            let mut failures = Vec::new();
            for provider in providers {
                match Cascade::discover_models(&provider).await {
                    Ok(discovered_models) => {
                        let timestamp = crate::now_ms();
                        models.refresh(ProviderCatalog {
                            provider_id: provider.id.clone(),
                            display_name: provider.id.clone(),
                            api_type: "openai_chat_completions".into(),
                            endpoint: provider.base_url,
                            discovered_models,
                            last_refresh_ms: timestamp,
                        })?;
                        if store
                            .snapshot()
                            .providers
                            .iter()
                            .any(|p| p.id == provider.id)
                        {
                            store.mark_refreshed(&provider.id, timestamp)?;
                        }
                    }
                    Err(_) => failures.push(provider.id), // Do not echo provider-controlled bodies/URLs.
                }
            }
            println!(
                "{}",
                serde_json::to_string_pretty(
                    &serde_json::json!({"settings":store.public_metadata(),"failed_providers":failures})
                )?
            );
            if !failures.is_empty() {
                bail!("some provider refreshes failed");
            }
        }
        _ => unreachable!(),
    }
    Ok(())
}
