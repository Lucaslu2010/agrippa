//! One destination policy for every credential-bearing provider request.
use anyhow::{Context, Result, ensure};
use reqwest::Url;
use std::{net::IpAddr, time::Duration};

pub fn provider_base(value: &str, allow_insecure_loopback: bool) -> Result<Url> {
    ensure!(
        value == value.trim() && !value.chars().any(char::is_control) && !value.contains('\\'),
        "invalid provider endpoint"
    );
    let url = Url::parse(value).context("invalid provider endpoint URL")?;
    let authority = value
        .split_once("://")
        .map(|(_, rest)| rest.split(['/', '?', '#']).next().unwrap_or_default())
        .unwrap_or_default();
    ensure!(
        url.host_str().is_some()
            && !authority.contains('@')
            && url.username().is_empty()
            && url.password().is_none(),
        "provider endpoint must have a host and no userinfo"
    );
    ensure!(
        url.query().is_none() && url.fragment().is_none(),
        "provider endpoint must not contain query or fragment"
    );
    let loopback = url
        .host_str()
        .and_then(|s| s.trim_matches(['[', ']']).parse::<IpAddr>().ok())
        .is_some_and(|ip| ip.is_loopback());
    ensure!(
        url.scheme() == "https" || (url.scheme() == "http" && allow_insecure_loopback && loopback),
        "provider endpoint requires HTTPS; literal loopback HTTP needs explicit opt-in"
    );
    ensure!(
        url.port_or_known_default().is_some_and(|port| port != 0),
        "provider endpoint needs a valid port"
    );
    Ok(url)
}

pub fn provider_url(base: &str, allow_insecure_loopback: bool, path: &[&str]) -> Result<Url> {
    let mut url = provider_base(base, allow_insecure_loopback)?;
    {
        let mut segments = url
            .path_segments_mut()
            .map_err(|_| anyhow::anyhow!("provider endpoint cannot be a base URL"))?;
        segments.pop_if_empty();
        for segment in path {
            segments.push(segment);
        }
    }
    Ok(url)
}

/// Identity of the actual request base: normalize a single optional trailing
/// separator without conflating meaningful repeated path separators.
pub fn provider_identity(base: &str, allow_insecure_loopback: bool) -> Result<String> {
    Ok(provider_url(base, allow_insecure_loopback, &["models"])?.to_string())
}

pub fn client(timeout: Duration) -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::none())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_unsafe_authorities_and_default_plaintext() {
        for value in [
            "http://127.0.0.1:80@evil.example",
            "https://user:pass@example.test/v1",
            "https://@example.test",
            "http://example.test",
            "ftp://example.test",
            "file:///tmp/key",
            "https://example.test/v1?key=value",
            "https://example.test/#x",
            " https://example.test",
            "https://example.test/\n",
            "https://example.test\\@evil.example",
            "http://localhost:80",
            "http://127.0.0.1.example.test:80",
            "http://[::1]:0",
        ] {
            assert!(provider_base(value, false).is_err(), "{value}");
        }
        for value in [
            "http://example.test",
            "http://localhost:8000",
            "http://127.0.0.1:80@evil.example",
            "http://127.0.0.1.example.test:80",
        ] {
            assert!(provider_base(value, true).is_err(), "{value}");
        }
    }
    #[test]
    fn bindings_preserve_meaningful_path_separators() {
        assert_eq!(
            provider_identity("https://example.test:443/v1/", false).unwrap(),
            provider_identity("https://example.test/v1", false).unwrap()
        );
        assert_ne!(
            provider_identity("https://example.test/v1//", false).unwrap(),
            provider_identity("https://example.test/v1", false).unwrap()
        );
    }

    #[test]
    fn explicit_loopback_and_https_keep_base_paths() {
        for value in [
            "http://127.0.0.1:8000/v1",
            "http://[::1]:8000/v1",
            "https://example.test/v1",
            "https://example.test/v1/",
        ] {
            let url = provider_url(value, true, &["chat", "completions"]).unwrap();
            assert_eq!(url.path(), "/v1/chat/completions");
        }
        assert_eq!(
            provider_url("https://example.test", false, &["models"])
                .unwrap()
                .as_str(),
            "https://example.test/models"
        );
    }
}
