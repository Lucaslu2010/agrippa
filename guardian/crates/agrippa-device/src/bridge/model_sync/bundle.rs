//! Wire format shared by both native hosts. Provider IDs, account credentials,
//! provider login codes, defaults and execution routes never cross this boundary.
use anyhow::{Result, ensure};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};

pub(super) const LIMIT: usize = 1024 * 1024;
const MAX_SECRET: usize = 131_072;
const CODEX: &str = "https://chatgpt.com/backend-api/codex";

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Bundle {
    version: u8,
    pub providers: Vec<Provider>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Provider {
    adapter: String,
    title: String,
    endpoint: String,
    paused: bool,
    models: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    reasoning_levels: BTreeMap<String, Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    api_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tokens: Option<BTreeMap<String, Value>>,
}
fn clean(s: &str, n: usize) -> bool {
    !s.trim().is_empty() && s.len() <= n && !s.chars().any(char::is_control)
}
impl Bundle {
    pub(super) fn validate(&self) -> Result<()> {
        ensure!(
            self.version == 1 && (1..=128).contains(&self.providers.len()),
            "model_invalid"
        );
        for p in &self.providers {
            ensure!(
                clean(&p.title, 640)
                    && p.title.encode_utf16().count() <= 160
                    && clean(&p.endpoint, 2048)
                    && p.models.len() <= 12_000,
                "model_invalid"
            );
            let url = Url::parse(&p.endpoint).map_err(|_| anyhow::anyhow!("model_invalid"))?;
            let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
            ensure!(
                url.has_host()
                    && (url.scheme() == "https" || (url.scheme() == "http" && local))
                    && url.username().is_empty()
                    && url.password().is_none()
                    && url.fragment().is_none()
                    && url.query().is_none()
                    && !p.endpoint.contains('\\'),
                "model_endpoint"
            );
            match p.adapter.as_str() {
                "openai_compatible" | "anthropic" => {
                    ensure!(
                        p.tokens.is_none()
                            && p.api_key.as_deref().is_none_or(|v| clean(v, MAX_SECRET)),
                        "model_invalid"
                    );
                }
                "openai_codex" => {
                    ensure!(
                        p.endpoint.trim_end_matches('/') == CODEX && p.api_key.is_none(),
                        "model_endpoint"
                    );
                    let tokens = p
                        .tokens
                        .as_ref()
                        .ok_or_else(|| anyhow::anyhow!("model_invalid"))?;
                    for field in ["access_token", "refresh_token"] {
                        ensure!(
                            tokens
                                .get(field)
                                .and_then(Value::as_str)
                                .is_some_and(|v| clean(v, MAX_SECRET)),
                            "model_invalid"
                        );
                    }
                    ensure!(
                        tokens.iter().all(|(key, v)| matches!(
                            key.as_str(),
                            "access_token"
                                | "refresh_token"
                                | "id_token"
                                | "token_type"
                                | "scope"
                                | "expires_in"
                                | "expires_at"
                                | "last_refresh"
                        ) && (v.is_number()
                            || v.is_null()
                            || v.as_str().is_some_and(|s| clean(s, MAX_SECRET)))),
                        "model_invalid"
                    );
                    ensure!(
                        serde_json::to_vec(tokens)?.len() <= MAX_SECRET,
                        "model_large"
                    );
                }
                _ => anyhow::bail!("model_invalid"),
            }
            let names: HashSet<_> = p.models.iter().collect();
            ensure!(
                names.len() == p.models.len()
                    && names
                        .iter()
                        .all(|s| clean(s, 2048) && s.encode_utf16().count() <= 512),
                "model_invalid"
            );
            ensure!(
                p.reasoning_levels
                    .iter()
                    .all(|(m, levels)| names.contains(m)
                        && levels.len() <= 32
                        && levels.iter().all(|v| clean(v, 32))),
                "model_invalid"
            );
        }
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn valid(p: Value) -> bool {
        serde_json::from_value::<Bundle>(json!({"version":1,"providers":[p]}))
            .is_ok_and(|b| b.validate().is_ok())
    }
    #[test]
    fn only_permitted_provider_fields_and_credentials() {
        let provider = json!({"title":"Model","adapter":"openai_compatible","endpoint":"https://example.test/v1","models":["x"],"paused":false});
        assert!(valid(provider.clone()));
        for (key, value) in [
            ("id", json!("account")),
            ("password", json!("z")),
            ("authCode", json!("code")),
            ("tokens", json!({"access_token":"a","refresh_token":"r"})),
            ("endpoint", json!("https://x:y@example.test/v1")),
            ("endpoint", json!("https://example.test/v1?key=leak")),
            ("endpoint", json!("http://example.test/v1")),
            ("apiKey", json!("bad\r\nheader")),
        ] {
            let mut p = provider.clone();
            p[key] = value;
            assert!(!valid(p));
        }
        let mut codex = provider;
        codex["adapter"] = json!("openai_codex");
        codex["tokens"] = json!({"access_token":"a","refresh_token":"r","id_token":"i"});
        assert!(!valid(codex.clone()));
        codex["endpoint"] = json!(CODEX);
        assert!(valid(codex.clone()));
        codex["tokens"]["seed"] = json!("device secret");
        assert!(!valid(codex));
    }
}
