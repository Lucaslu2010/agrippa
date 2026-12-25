//! Independent account-scoped Agrippa directory and opaque relay.
pub mod auth;
pub mod store;
mod sync;
pub mod web;
pub mod ws;

use agrippa_protocol::MAX_WIRE_BYTES;
use axum::{
    Json, Router,
    extract::DefaultBodyLimit,
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{delete, get, post},
};
use serde_json::json;
use std::{
    collections::HashMap,
    net::SocketAddr,
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tokio::sync::{Mutex as AsyncMutex, Semaphore};

#[derive(Clone, Debug)]
pub struct Config {
    pub bind: SocketAddr,
    pub database: PathBuf,
    pub public_origin: String,
    pub stun_urls: Vec<String>,
    pub session_ttl_ms: u64,
    /// Only trust a single nginx-overwritten X-Real-IP from a loopback TCP peer.
    pub trust_loopback_proxy: bool,
}
impl Config {
    pub fn from_env() -> anyhow::Result<Self> {
        let origin = std::env::var("AGRIPPA_PUBLIC_ORIGIN")
            .unwrap_or_else(|_| "https://agrippa.wh1spered.com".into());
        let uri: axum::http::Uri = origin.parse()?;
        anyhow::ensure!(
            matches!(uri.scheme_str(), Some("http" | "https"))
                && uri.authority().is_some()
                && uri.path() == "/"
                && uri.query().is_none(),
            "public origin must be an HTTP(S) origin without path/query"
        );
        Ok(Self {
            bind: std::env::var("AGRIPPA_BIND")
                .unwrap_or_else(|_| "127.0.0.1:8765".into())
                .parse()?,
            database: std::env::var_os("AGRIPPA_DATABASE")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("agrippa.sqlite3")),
            public_origin: origin.trim_end_matches('/').to_owned(),
            stun_urls: std::env::var("AGRIPPA_STUN_URLS")
                .unwrap_or_else(|_| "stun:107.175.213.36:3478".into())
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect(),
            session_ttl_ms: 7 * 24 * 60 * 60 * 1000,
            trust_loopback_proxy: match std::env::var("AGRIPPA_TRUST_LOOPBACK_PROXY") {
                Err(std::env::VarError::NotPresent) => false,
                Ok(value) if value == "true" => true,
                Ok(value) if value == "false" => false,
                _ => anyhow::bail!("AGRIPPA_TRUST_LOOPBACK_PROXY must be true or false"),
            },
        })
    }
}

#[derive(Debug)]
pub struct ApiError(pub StatusCode, pub &'static str, pub &'static str);
impl ApiError {
    pub fn unauthorized() -> Self {
        Self(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "Authentication required",
        )
    }
    pub fn bad(message: &'static str) -> Self {
        Self(StatusCode::BAD_REQUEST, "invalid_request", message)
    }
    pub fn unavailable() -> Self {
        Self(StatusCode::NOT_FOUND, "unavailable", "Device unavailable")
    }
    pub fn internal() -> Self {
        Self(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "Internal server error",
        )
    }
}
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"error":self.1,"message":self.2}))).into_response()
    }
}
pub type ApiResult<T> = Result<T, ApiError>;
pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub struct App {
    pub config: Config,
    pub store: Arc<store::Store>,
    pub(crate) online: Mutex<HashMap<String, ws::Connection>>,
    // Serializes attach/revoke/routing so a checked session cannot attach after logout,
    // and a revoked device cannot receive a frame after deletion completes.
    pub(crate) gate: AsyncMutex<()>,
    pub(crate) passwords: Arc<auth::PasswordWork>,
    pub(crate) sockets: Arc<Semaphore>,
    pub(crate) rate: Mutex<auth::RateLimiter>,
}
impl App {
    pub fn new(config: Config) -> anyhow::Result<Arc<Self>> {
        Ok(Arc::new(Self {
            store: Arc::new(store::Store::open(&config.database)?),
            config,
            online: Mutex::new(HashMap::new()),
            gate: AsyncMutex::new(()),
            passwords: Arc::new(auth::PasswordWork::new()),
            sockets: Arc::new(Semaphore::new(1024)),
            rate: Mutex::new(auth::RateLimiter::default()),
        }))
    }
    pub async fn db<T, F>(&self, f: F) -> ApiResult<T>
    where
        T: Send + 'static,
        F: FnOnce(&mut rusqlite::Connection) -> ApiResult<T> + Send + 'static,
    {
        let store = self.store.clone();
        tokio::task::spawn_blocking(move || {
            let mut conn = store.connection.lock().map_err(|_| ApiError::internal())?;
            f(&mut conn)
        })
        .await
        .map_err(|_| ApiError::internal())?
    }
}

pub fn router(app: Arc<App>) -> Router {
    Router::new()
        .route("/health", get(|| async { Json(json!({"status":"ok"})) }))
        .route("/v1/auth/register", post(auth::register))
        .route("/v1/auth/login", post(auth::login))
        .route("/v1/auth/logout", post(auth::logout))
        .route("/v1/auth/password", post(auth::change_password))
        .route("/v1/auth/logout-others", post(auth::sign_out_others))
        .route("/v1/me", get(auth::me))
        .route("/v1/devices/challenge", post(auth::challenge))
        .route(
            "/v1/devices",
            get(auth::devices).post(auth::register_device),
        )
        .route(
            "/v1/devices/{id}",
            delete(auth::delete_device).patch(auth::rename_device),
        )
        .route("/v1/companion", post(ws::companion))
        .route("/v1/ws", get(ws::upgrade))
        .route("/v1/sync", post(sync::handle))
        .route("/", get(web::index))
        .route("/app.js", get(web::javascript))
        .route("/companion.js", get(web::companion))
        .route("/chat.js", get(web::chat))
        .route("/math.js", get(web::math))
        .route("/katex.min.js", get(web::katex))
        .route("/LICENSE.katex", get(web::katex_license))
        .route("/mark.png", get(web::mark))
        .route("/oauth/client-metadata.json", get(web::client_metadata))
        .route("/portrait.png", get(web::portrait))
        .route("/style.css", get(web::stylesheet))
        .fallback(|| async { ApiError(StatusCode::NOT_FOUND, "not_found", "Not found") })
        .method_not_allowed_fallback(|| async {
            ApiError(
                StatusCode::METHOD_NOT_ALLOWED,
                "method_not_allowed",
                "Method not allowed",
            )
        })
        .layer(DefaultBodyLimit::max(MAX_WIRE_BYTES))
        .layer(axum::middleware::from_fn(web::headers))
        .with_state(app)
}
