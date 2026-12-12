//! Guardian-scoped mihomo process management.
//!
//! This module intentionally never writes operating-system proxy settings. It
//! only starts a configured process and supplies proxy variables to commands
//! Guardian itself launches.

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::Duration;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum ProxyMode {
    #[default]
    Disabled,
    Guardian,
}
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum RouteMode {
    #[default]
    Direct,
    Proxy,
    DirectThenProxy,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProxyConfig {
    #[serde(default)]
    pub mode: ProxyMode,
    #[serde(default)]
    pub route: RouteMode,
    pub executable: PathBuf,
    pub config_path: PathBuf,
    /// e.g. http://127.0.0.1:7890. Kept local, never synchronized.
    pub proxy_url: String,
    /// The locally bound readiness endpoint, for example 127.0.0.1:9090.
    pub readiness_addr: SocketAddr,
}

pub struct ManagedMihomo {
    child: Child,
    config: ProxyConfig,
}

impl ManagedMihomo {
    pub fn start(config: ProxyConfig) -> Result<Option<Self>> {
        if config.mode == ProxyMode::Disabled {
            return Ok(None);
        }
        validate_local_proxy_config(&config)?;
        let child = spawn_child(&config)?;
        let mut managed = Self { child, config };
        if let Err(error) = managed.wait_ready(Duration::from_secs(10)) {
            // We own this process, so it is safe to stop on failed startup.
            let _ = managed.child.kill();
            let _ = managed.child.wait();
            return Err(error);
        }
        Ok(Some(managed))
    }
    pub fn is_running(&mut self) -> Result<bool> {
        Ok(self.child.try_wait()?.is_none())
    }
    pub fn stop(&mut self) -> Result<()> {
        if self.child.try_wait()?.is_none() {
            self.child.kill()?;
        }
        let _ = self.child.wait();
        Ok(())
    }
    pub fn restart_if_needed(&mut self) -> Result<bool> {
        if self.is_running()? {
            return Ok(false);
        }
        self.child = spawn_child(&self.config)?;
        if let Err(error) = self.wait_ready(Duration::from_secs(10)) {
            let _ = self.child.kill();
            let _ = self.child.wait();
            return Err(error);
        }
        Ok(true)
    }
    fn wait_ready(&mut self, timeout: Duration) -> Result<()> {
        let deadline = std::time::Instant::now() + timeout;
        while std::time::Instant::now() < deadline {
            if let Some(status) = self.child.try_wait()? {
                bail!("mihomo exited before becoming ready ({status})");
            }
            if TcpStream::connect_timeout(&self.config.readiness_addr, Duration::from_millis(200))
                .is_ok()
            {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        bail!(
            "mihomo did not become ready at {}",
            self.config.readiness_addr
        )
    }
}

pub(crate) fn is_loopback_proxy_url(url: &str) -> bool {
    let trimmed = url.trim();
    let rest = ["http://", "https://", "socks5://", "socks5h://"]
        .iter()
        .find_map(|prefix| trimmed.strip_prefix(prefix));
    let Some(rest) = rest else {
        return false;
    };
    let authority = rest.split('/').next().unwrap_or("");
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    let host = if let Some(bracketed) = host_port.strip_prefix('[') {
        bracketed.split(']').next().unwrap_or("")
    } else {
        host_port.split(':').next().unwrap_or("")
    };
    matches!(host, "localhost" | "127.0.0.1" | "::1")
        && reqwest::Url::parse(trimmed).is_ok_and(|parsed| {
            matches!(parsed.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
        })
}

fn validate_local_proxy_config(config: &ProxyConfig) -> Result<()> {
    if !config.readiness_addr.ip().is_loopback() {
        bail!(
            "refusing non-loopback proxy readiness address {}",
            config.readiness_addr
        );
    }
    if !is_loopback_proxy_url(&config.proxy_url) {
        bail!("refusing invalid or non-loopback proxy URL");
    }
    Ok(())
}

fn spawn_child(config: &ProxyConfig) -> Result<Child> {
    Command::new(&config.executable)
        .arg("-f")
        .arg(&config.config_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .with_context(|| format!("start mihomo {}", config.executable.display()))
}
impl Drop for ManagedMihomo {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

#[allow(dead_code)]
pub fn proxy_environment(config: &ProxyConfig) -> BTreeMap<String, String> {
    if config.mode == ProxyMode::Disabled
        || config.route == RouteMode::Direct
        || !is_loopback_proxy_url(&config.proxy_url)
    {
        return BTreeMap::new();
    }
    let mut env = BTreeMap::new();
    for key in [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
    ] {
        env.insert(key.into(), config.proxy_url.clone());
    }
    // Keep private/local traffic direct even in Guardian proxy mode.
    env.insert("NO_PROXY".into(), "localhost,127.0.0.1,::1".into());
    env.insert("no_proxy".into(), "localhost,127.0.0.1,::1".into());
    env
}

#[cfg(test)]
mod tests {
    use super::*;
    fn config(mode: ProxyMode, route: RouteMode) -> ProxyConfig {
        ProxyConfig {
            mode,
            route,
            executable: "mihomo".into(),
            config_path: "config.yaml".into(),
            proxy_url: "http://127.0.0.1:7890".into(),
            readiness_addr: "127.0.0.1:9090".parse().unwrap(),
        }
    }
    #[test]
    fn disabled_and_direct_never_inject_proxy() {
        assert!(proxy_environment(&config(ProxyMode::Disabled, RouteMode::Proxy)).is_empty());
        assert!(proxy_environment(&config(ProxyMode::Guardian, RouteMode::Direct)).is_empty());
    }
    #[test]
    fn guardian_proxy_injects_only_child_environment() {
        let env = proxy_environment(&config(ProxyMode::Guardian, RouteMode::Proxy));
        assert_eq!(env["HTTPS_PROXY"], "http://127.0.0.1:7890");
        assert!(env["NO_PROXY"].contains("localhost"));
    }

    #[test]
    fn rejects_non_loopback_proxy_config_and_env() {
        let mut bad_url = config(ProxyMode::Guardian, RouteMode::Proxy);
        bad_url.proxy_url = "http://evil.example:7890".into();
        assert!(validate_local_proxy_config(&bad_url).is_err());
        assert!(proxy_environment(&bad_url).is_empty());

        let mut bad_addr = config(ProxyMode::Guardian, RouteMode::Proxy);
        bad_addr.readiness_addr = "192.168.1.50:9090".parse().unwrap();
        assert!(validate_local_proxy_config(&bad_addr).is_err());

        let mut ipv6_local = config(ProxyMode::Guardian, RouteMode::Proxy);
        ipv6_local.proxy_url = "socks5h://[::1]:7890".into();
        ipv6_local.readiness_addr = "[::1]:9090".parse().unwrap();
        assert!(validate_local_proxy_config(&ipv6_local).is_ok());
        assert_eq!(
            proxy_environment(&ipv6_local)["ALL_PROXY"],
            "socks5h://[::1]:7890"
        );
    }
}
