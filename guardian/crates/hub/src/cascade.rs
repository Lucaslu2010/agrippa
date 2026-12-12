//! Provider cascade: retry → next model on the same provider → next provider.
//!
//! Provider adapters are remote services. A local Guardian agent may run on a
//! device, but it is never a locally-hosted language model.

use crate::models::{ModelPreference, classify};
use anyhow::{Context, Result, bail};
use serde::Deserialize;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Consecutive failures before a provider is benched.
const TRIP_AFTER: u32 = 3;
const COOLDOWN: Duration = Duration::from_secs(60);
/// Attempts per model for transient faults. Server-side errors are usually
/// gone within a couple of seconds, so it is worth waiting rather than
/// immediately burning a fallback model.
const ATTEMPTS_PER_MODEL: u32 = 4;

/// Whether an error is worth retrying on the *same* model.
///
/// Overload, rate limits, gateway faults and dropped connections are the
/// provider's problem and usually clear on their own. A bad request or a
/// rejected key will fail identically forever — retrying those just wastes the
/// user's time, so they fall straight through to the next model.
#[cfg(test)]
fn transient(err: &str) -> bool {
    let e = err.to_ascii_lowercase();
    // Explicitly permanent: never retry, regardless of what else matches.
    if [
        "400",
        "401",
        "403",
        "404",
        "422",
        "invalid_api_key",
        "model_not_found",
    ]
    .iter()
    .any(|p| e.contains(p))
    {
        return false;
    }
    [
        "429",
        "500",
        "502",
        "503",
        "504",
        "529",
        "overloaded",
        "rate limit",
        "rate_limit",
        "capacity",
        "server_error",
        "internal server",
        "bad gateway",
        "unavailable",
        "timed out",
        "timeout",
        "connection",
        "reset",
        "eof",
        "decoding response body",
        "incomplete",
    ]
    .iter()
    .any(|p| e.contains(p))
}

#[derive(Clone, Deserialize)]
pub struct Provider {
    pub id: String,
    pub base_url: String,
    /// HTTP is permitted only for a literal loopback address and explicit opt-in.
    #[serde(default)]
    pub allow_insecure_loopback: bool,
    /// Tried in order; earlier entries are preferred.
    pub models: Vec<String>,
    #[serde(default)]
    pub api_key_env: Option<String>,
    /// Resolved from Guardian's encrypted settings envelope at runtime. It is
    /// deliberately never serialized back into TOML or diagnostics.
    #[serde(default, skip_deserializing)]
    pub api_key: Option<String>,
}

impl std::fmt::Debug for Provider {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Provider")
            .field("id", &self.id)
            .field("base_url", &"[configured endpoint]")
            .field("models", &self.models)
            .field("api_key", &self.api_key.as_ref().map(|_| "[REDACTED]"))
            .finish()
    }
}

#[derive(Default)]
struct Health {
    fails: u32,
    benched_until: Option<Instant>,
}

#[cfg(test)]
type SyntheticReply = fn(&Provider, &str, usize) -> Result<(String, Option<u64>)>;

pub struct Cascade {
    #[cfg(test)]
    synthetic_reply: Option<SyntheticReply>,
    providers: Vec<Provider>,
    /// Global strict ranking, not provider-grouped order.
    hierarchy: Mutex<Vec<(usize, String)>>,
    health: Vec<Mutex<Health>>,
    http: Option<reqwest::Client>,
    fallback_http: Mutex<Option<reqwest::Client>>,
    attempts: Mutex<Vec<ModelAttempt>>,
}

#[derive(Debug, Clone)]
pub struct ModelAttempt {
    pub provider_id: String,
    pub model_id: String,
    pub success: bool,
    pub latency_ms: u64,
    pub known_tokens: Option<u64>,
    pub fallback: bool,
}

impl ModelAttempt {
    pub fn record(self, store: &mut crate::models::ModelStore) -> Result<()> {
        store.record(
            &ModelPreference {
                provider_id: self.provider_id,
                model_id: self.model_id,
            },
            self.success,
            self.latency_ms,
            self.known_tokens,
            self.fallback,
        )
    }
}

#[derive(Deserialize)]
struct ChatResponse {
    choices: Vec<Choice>,
    usage: Option<UsageResponse>,
}

#[derive(Deserialize)]
struct UsageResponse {
    total_tokens: Option<u64>,
}

#[derive(Deserialize)]
struct Choice {
    message: Msg,
}

#[derive(Deserialize)]
struct Msg {
    content: String,
}

/// Honour a server's `Retry-After` when it gave one, capped so a hostile or
/// buggy value can't park the secretary for an hour.
fn retry_after(err: &str) -> Option<Duration> {
    let secs: u64 = err
        .split("retry-after=")
        .nth(1)?
        .split_whitespace()
        .next()?
        .trim_end_matches(':')
        .parse()
        .ok()?;
    Some(Duration::from_secs(secs.min(30)))
}

fn provider_key(provider: &Provider) -> Option<String> {
    provider.api_key.clone().or_else(|| {
        provider
            .api_key_env
            .as_ref()
            .and_then(|name| std::env::var(name).ok())
    })
}

impl Cascade {
    pub async fn discover_models(provider: &Provider) -> Result<Vec<String>> {
        let url = crate::endpoint::provider_url(
            &provider.base_url,
            provider.allow_insecure_loopback,
            &["models"],
        )?;
        let client = crate::endpoint::client(Duration::from_secs(30)).build()?;
        let mut request = client.get(url);
        if let Some(key) = provider_key(provider) {
            request = request.bearer_auth(key);
        }
        let response = request.send().await.map_err(reqwest::Error::without_url)?;
        let status = response.status();
        if !status.is_success() {
            bail!("model discovery http {status}");
        }
        let body: serde_json::Value = response
            .json()
            .await
            .map_err(|_| anyhow::anyhow!("invalid model discovery response"))?;
        let models = body
            .get("data")
            .and_then(|value| value.as_array())
            .context("model discovery response has no data array")?
            .iter()
            .filter_map(|value| {
                value
                    .get("id")
                    .and_then(|id| id.as_str())
                    .map(str::to_string)
            })
            .collect::<Vec<_>>();
        if models.is_empty() {
            bail!("provider returned no models");
        }
        Ok(models)
    }
    pub fn new(providers: Vec<Provider>) -> Self {
        let hierarchy = providers
            .iter()
            .enumerate()
            .flat_map(|(index, provider)| {
                provider
                    .models
                    .iter()
                    .cloned()
                    .map(move |model| (index, model))
            })
            .collect();
        Self::with_hierarchy(providers, hierarchy)
    }

    pub fn ranked(providers: Vec<Provider>, preferences: &[ModelPreference]) -> Self {
        let hierarchy: Vec<_> = preferences
            .iter()
            .filter_map(|preference| {
                providers
                    .iter()
                    .position(|provider| provider.id == preference.provider_id)
                    .filter(|index| providers[*index].models.contains(&preference.model_id))
                    .map(|index| (index, preference.model_id.clone()))
            })
            .collect();
        // Empty means legacy configuration with no persisted selection yet.
        if hierarchy.is_empty() {
            Self::new(providers)
        } else {
            Self::with_hierarchy(providers, hierarchy)
        }
    }

    fn with_hierarchy(providers: Vec<Provider>, hierarchy: Vec<(usize, String)>) -> Self {
        let health = providers
            .iter()
            .map(|_| Mutex::new(Health::default()))
            .collect();
        Self {
            #[cfg(test)]
            synthetic_reply: None,
            providers,
            hierarchy: Mutex::new(hierarchy),
            health,
            http: crate::endpoint::client(Duration::from_secs(120))
                .build()
                .ok(),
            attempts: Mutex::new(Vec::new()),
            fallback_http: Mutex::new(None),
        }
    }

    pub fn drain_attempts(&self) -> Vec<ModelAttempt> {
        std::mem::take(&mut *self.attempts.lock().unwrap())
    }

    pub fn reconfigure(&self, preferences: &[ModelPreference]) {
        let hierarchy = preferences
            .iter()
            .filter_map(|preference| {
                self.providers
                    .iter()
                    .position(|provider| provider.id == preference.provider_id)
                    .filter(|index| self.providers[*index].models.contains(&preference.model_id))
                    .map(|index| (index, preference.model_id.clone()))
            })
            .collect();
        *self.hierarchy.lock().unwrap() = hierarchy;
    }

    /// Routes Guardian-owned provider HTTP through the locally managed proxy.
    /// This is intentionally opt-in; it does not change host-wide networking.
    pub fn with_proxy(mut self, proxy_url: Option<&str>) -> Self {
        let Some(proxy_url) = proxy_url else {
            return self;
        };
        match reqwest::Proxy::all(proxy_url).and_then(|proxy| {
            crate::endpoint::client(Duration::from_secs(120))
                .proxy(proxy)
                .build()
        }) {
            Ok(client) => self.http = Some(client),
            Err(_) => {
                self.http = None;
                eprintln!("[cascade] provider proxy unavailable; refusing direct fallback");
            }
        }
        self
    }

    pub fn with_fallback_proxy(self, proxy_url: Option<&str>) -> Result<Self> {
        let Some(proxy_url) = proxy_url else {
            return Ok(self);
        };
        if !crate::proxy::is_loopback_proxy_url(proxy_url) {
            bail!("invalid or unsupported local fallback proxy URL");
        }
        let proxy = reqwest::Proxy::all(proxy_url.trim())
            .map_err(|_| anyhow::anyhow!("could not configure fallback proxy"))?;
        let client = crate::endpoint::client(Duration::from_secs(120))
            .proxy(proxy)
            .build()
            .map_err(|_| anyhow::anyhow!("could not build fallback proxy client"))?;
        *self.fallback_http.lock().unwrap() = Some(client);
        Ok(self)
    }

    /// Ask the first provider that answers. Errors only if every provider fails.
    pub async fn chat(&self, system: &str, user: &str) -> Result<String> {
        self.attempts.lock().unwrap().clear();
        let mut errors = Vec::new();

        let mut provider_failed = vec![false; self.providers.len()];
        let hierarchy = self.hierarchy.lock().unwrap().clone();
        let mut fallback = false;
        for (i, model) in &hierarchy {
            if provider_failed[*i] {
                continue;
            }
            let p = &self.providers[*i];
            if self.benched(*i) {
                errors.push(format!("{}: benched", p.id));
                continue;
            }
            for attempt in 0..ATTEMPTS_PER_MODEL {
                let started = Instant::now();
                match self.try_one(p, model, system, user).await {
                    Ok((text, tokens)) => {
                        self.attempts.lock().unwrap().push(ModelAttempt {
                            provider_id: p.id.clone(),
                            model_id: model.clone(),
                            success: true,
                            latency_ms: started.elapsed().as_millis() as u64,
                            known_tokens: tokens,
                            fallback,
                        });
                        self.record_ok(*i);
                        return Ok(text);
                    }
                    Err(e) => {
                        self.attempts.lock().unwrap().push(ModelAttempt {
                            provider_id: p.id.clone(),
                            model_id: model.clone(),
                            success: false,
                            latency_ms: started.elapsed().as_millis() as u64,
                            known_tokens: None,
                            fallback,
                        });
                        let msg = e.to_string();
                        let class = classify(&msg);
                        let retryable = class.retryable();
                        errors.push(format!("{}/{model}: {msg}", p.id));

                        // A permanent error will fail the same way forever.
                        if class.provider_wide() {
                            provider_failed[*i] = true;
                            self.record_fail(*i);
                            break;
                        }
                        if !retryable {
                            break;
                        }
                        if attempt + 1 < ATTEMPTS_PER_MODEL {
                            // Honour Retry-After when the server sent one,
                            // otherwise exponential backoff: 1s, 2s, 4s.
                            let wait = retry_after(&msg)
                                .unwrap_or_else(|| Duration::from_millis(1000 << attempt));
                            eprintln!(
                                "[cascade] {}/{model} transient ({}); retry {}/{} in {:.0}s",
                                p.id,
                                msg.chars().take(80).collect::<String>(),
                                attempt + 1,
                                ATTEMPTS_PER_MODEL - 1,
                                wait.as_secs_f32()
                            );
                            tokio::time::sleep(wait).await;
                        }
                    }
                }
            }
            // A failure of this model affects provider health but does not
            // rewrite the global preference ordering.
            self.record_fail(*i);
            fallback = true;
        }
        if errors.is_empty() {
            bail!("no providers configured and local CLI unavailable")
        }
        bail!("all providers failed: {}", errors.join("; "))
    }

    async fn try_one(
        &self,
        p: &Provider,
        model: &str,
        system: &str,
        user: &str,
    ) -> Result<(String, Option<u64>)> {
        #[cfg(test)]
        if let Some(reply) = self.synthetic_reply {
            return reply(p, model, self.attempts.lock().unwrap().len());
        }
        let client = self
            .http
            .as_ref()
            .context("provider HTTP client unavailable")?;
        let direct = Self::try_one_http(client, p, model, system, user).await;
        if direct.is_ok() {
            return direct;
        }
        let fallback = { self.fallback_http.lock().unwrap().clone() };
        if let Some(fallback) = fallback {
            return Self::try_one_http(&fallback, p, model, system, user).await;
        }
        direct
    }

    async fn try_one_http(
        client: &reqwest::Client,
        p: &Provider,
        model: &str,
        system: &str,
        user: &str,
    ) -> Result<(String, Option<u64>)> {
        let url = crate::endpoint::provider_url(
            &p.base_url,
            p.allow_insecure_loopback,
            &["chat", "completions"],
        )?;
        let mut req = client.post(url).json(&serde_json::json!({
            "model": model,
            "messages": [
                {"role": "system", "content": system},
                {"role": "user", "content": user},
            ],
        }));
        if let Some(key) = provider_key(p) {
            req = req.bearer_auth(key);
        }

        let resp = req.send().await.map_err(reqwest::Error::without_url)?;
        let status = resp.status();
        if !status.is_success() {
            // Surface Retry-After so the caller can wait exactly as told
            // instead of guessing with backoff.
            let after = resp
                .headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.parse::<u64>().ok())
                .map(|v| format!(" retry-after={}", v.min(30)))
                .unwrap_or_default();
            // Provider error bodies can echo Authorization or prompt content.
            // Keep only status and a validated numeric Retry-After in diagnostics.
            bail!("http {status}{after}");
        }
        let parsed: ChatResponse = resp
            .json()
            .await
            .map_err(|_| anyhow::anyhow!("invalid provider response"))?;
        let ChatResponse { choices, usage } = parsed;
        let tokens = usage.and_then(|usage| usage.total_tokens);
        let text = choices
            .into_iter()
            .next()
            .map(|c| c.message.content)
            .ok_or_else(|| anyhow::anyhow!("empty response"))?;
        Ok((text, tokens))
    }

    fn benched(&self, i: usize) -> bool {
        let mut h = self.health[i].lock().unwrap();
        match h.benched_until {
            Some(t) if Instant::now() < t => true,
            Some(_) => {
                // Cooldown elapsed: let it back in with a clean slate.
                h.benched_until = None;
                h.fails = 0;
                false
            }
            None => false,
        }
    }

    fn record_ok(&self, i: usize) {
        let mut h = self.health[i].lock().unwrap();
        h.fails = 0;
        h.benched_until = None;
    }

    fn record_fail(&self, i: usize) {
        let mut h = self.health[i].lock().unwrap();
        h.fails += 1;
        if h.fails >= TRIP_AFTER {
            h.benched_until = Some(Instant::now() + COOLDOWN);
            eprintln!(
                "[cascade] {} benched for {}s",
                self.providers[i].id,
                COOLDOWN.as_secs()
            );
        }
    }
}

#[cfg(test)]
#[path = "cascade_security_tests.rs"]
mod security_tests;

#[cfg(test)]
mod tests {
    use super::*;

    fn p(id: &str) -> Provider {
        Provider {
            id: id.into(),
            base_url: "http://127.0.0.1:1".into(),
            allow_insecure_loopback: true,
            models: vec!["m".into()],
            api_key_env: None,
            api_key: None,
        }
    }

    #[test]
    fn fallback_proxy_builds_all_supported_local_schemes() {
        for url in [
            "http://localhost:7890",
            "https://127.0.0.1:7890",
            "socks5://127.0.0.1:7890",
            "socks5h://[::1]:7890",
        ] {
            let cascade = Cascade::new(vec![]).with_fallback_proxy(Some(url)).unwrap();
            assert!(cascade.fallback_http.lock().unwrap().is_some(), "{url}");
        }
        let direct = Cascade::new(vec![]).with_fallback_proxy(None).unwrap();
        assert!(direct.fallback_http.lock().unwrap().is_none());
    }

    #[test]
    fn fallback_proxy_rejects_invalid_construction_and_unsupported_schemes() {
        for url in [
            "http://127.0.0.1:bad",
            "http://[invalid",
            "socks4://127.0.0.1:7890",
            "ftp://localhost:7890",
            "http://example.invalid:7890",
        ] {
            let error = Cascade::new(vec![])
                .with_fallback_proxy(Some(url))
                .err()
                .unwrap();
            assert!(error.to_string().contains("fallback proxy"));
            assert!(!error.to_string().contains(url));
        }
    }

    #[test]
    fn retries_server_faults_but_not_client_errors() {
        // Server-side and network faults: worth waiting for.
        for e in [
            "http 529: overloaded",
            "http 503 Service Unavailable",
            "http 429: rate limit exceeded",
            "http 500: internal server error",
            "error sending request: connection reset by peer",
            "operation timed out",
        ] {
            assert!(transient(e), "should retry: {e}");
        }

        // Ours to fix, not the server's — retrying just wastes time.
        for e in [
            "http 400: invalid request",
            "http 401: invalid_api_key",
            "http 404: model_not_found",
        ] {
            assert!(!transient(e), "should NOT retry: {e}");
        }
    }

    #[test]
    fn honours_retry_after_within_a_sane_cap() {
        assert_eq!(
            retry_after("http 429 retry-after=5: slow down"),
            Some(Duration::from_secs(5))
        );
        // A wild value must not park the secretary for an hour.
        assert_eq!(
            retry_after("http 429 retry-after=9999: x"),
            Some(Duration::from_secs(30))
        );
        assert_eq!(retry_after("http 500: boom"), None);
    }

    #[test]
    fn breaker_trips_then_recovers() {
        let c = Cascade::new(vec![p("a")]);
        assert!(!c.benched(0));

        for _ in 0..TRIP_AFTER {
            c.record_fail(0);
        }
        assert!(c.benched(0), "should bench after {TRIP_AFTER} failures");

        // Success clears it, so a recovered provider isn't stuck on old history.
        c.record_ok(0);
        assert!(!c.benched(0));
    }

    #[tokio::test]
    async fn tries_every_provider_before_giving_up() {
        // Both unreachable; the error must name both, proving it cascaded.
        let c = Cascade::new(vec![p("a"), p("b")]);
        let err = c.chat("s", "u").await.unwrap_err().to_string();
        assert!(err.contains("a/m") && err.contains("b/m"), "got: {err}");
        let attempts = c.drain_attempts();
        assert!(!attempts.is_empty());
        assert!(attempts.iter().all(|attempt| !attempt.success));
        assert!(
            attempts
                .iter()
                .any(|attempt| attempt.provider_id == "b" && attempt.fallback)
        );
    }

    #[test]
    fn explicit_global_ranking_is_not_grouped_by_provider() {
        let mut first = p("first");
        first.models = vec!["a".into(), "b".into()];
        let mut second = p("second");
        second.models = vec!["c".into()];
        let ranked = Cascade::ranked(
            vec![first, second],
            &[
                ModelPreference {
                    provider_id: "second".into(),
                    model_id: "c".into(),
                },
                ModelPreference {
                    provider_id: "first".into(),
                    model_id: "b".into(),
                },
                ModelPreference {
                    provider_id: "first".into(),
                    model_id: "a".into(),
                },
            ],
        );
        assert_eq!(
            *ranked.hierarchy.lock().unwrap(),
            vec![(1, "c".into()), (0, "b".into()), (0, "a".into())]
        );
    }

    fn persisted_usage(cascade: &Cascade) -> serde_json::Value {
        let root = std::env::temp_dir().join(format!("guardian-usage-{}", uuid::Uuid::new_v4()));
        gap::ensure_private_dir(&root).unwrap();
        let path = root.join("models.json");
        let mut store = crate::models::ModelStore::open(&path).unwrap();
        for attempt in cascade.drain_attempts() {
            attempt.record(&mut store).unwrap();
        }
        let metadata = crate::models::ModelStore::open(path)
            .unwrap()
            .public_metadata();
        std::fs::remove_dir_all(root).unwrap();
        metadata["usage"].clone()
    }

    #[tokio::test]
    async fn fallback_usage_follows_reordered_providers() {
        let mut cascade = Cascade::ranked(
            vec![p("a"), p("b")],
            &[
                ModelPreference {
                    provider_id: "b".into(),
                    model_id: "m".into(),
                },
                ModelPreference {
                    provider_id: "a".into(),
                    model_id: "m".into(),
                },
            ],
        );
        cascade.synthetic_reply = Some(|_, _, _| Ok(("first".into(), Some(5))));
        cascade.chat("s", "u").await.unwrap();
        let usage = persisted_usage(&cascade);
        assert_eq!(usage["b/m"]["known_tokens"], 5);
        assert_eq!(usage["b/m"]["fallbacks"], 0);
        cascade.synthetic_reply = Some(|provider, _, _| {
            if provider.id == "b" {
                bail!("http 404")
            }
            Ok(("second".into(), Some(7)))
        });
        cascade.chat("s", "u").await.unwrap();
        let usage = persisted_usage(&cascade);
        assert_eq!(usage["b/m"]["fallbacks"], 0);
        assert_eq!(usage["a/m"]["fallbacks"], 1);
    }

    #[tokio::test]
    async fn fallback_usage_counts_models_not_retries() {
        let mut provider = p("a");
        provider.models.push("next".into());
        let mut cascade = Cascade::new(vec![provider]);
        cascade.synthetic_reply = Some(|_, model, attempt| {
            if attempt == 0 {
                bail!("http 429 retry-after=0")
            }
            if model == "m" {
                bail!("http 404")
            }
            Ok(("ok".into(), None))
        });
        cascade.chat("s", "u").await.unwrap();
        let usage = persisted_usage(&cascade);
        assert_eq!(usage["a/m"]["requests"], 2);
        assert_eq!(usage["a/m"]["fallbacks"], 0);
        assert_eq!(usage["a/next"]["fallbacks"], 1);
    }

    #[tokio::test]
    async fn fallback_usage_excludes_cooling_and_provider_wide_skips() {
        let mut second = p("b");
        second.models.push("skip".into());
        let mut cascade = Cascade::new(vec![p("a"), second, p("c")]);
        for _ in 0..TRIP_AFTER {
            cascade.record_fail(0);
        }
        cascade.synthetic_reply = Some(|provider, model, _| {
            assert_ne!(provider.id, "a");
            assert_ne!(model, "skip");
            if provider.id == "b" {
                bail!("http 401")
            }
            Ok(("ok".into(), None))
        });
        cascade.chat("s", "u").await.unwrap();
        let usage = persisted_usage(&cascade);
        assert_eq!(usage.as_object().unwrap().len(), 2);
        assert_eq!(usage["b/m"]["failures"], 1);
        assert_eq!(usage["b/m"]["fallbacks"], 0);
        assert_eq!(usage["c/m"]["fallbacks"], 1);
    }

    #[test]
    fn ranking_can_be_reconfigured_without_restarting_cascade() {
        let c = Cascade::new(vec![p("a"), p("b")]);
        c.reconfigure(&[ModelPreference {
            provider_id: "b".into(),
            model_id: "m".into(),
        }]);
        assert_eq!(*c.hierarchy.lock().unwrap(), vec![(1, "m".into())]);
    }
}
