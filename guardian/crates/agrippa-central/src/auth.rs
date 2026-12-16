use crate::{
    ApiError, ApiResult, App, now_ms,
    store::{self, Session},
};
use agrippa_protocol::{
    Account, AuthResponse, Challenge, Credentials, Device, DeviceList, DeviceRegistration,
    registration_message, verify,
};
use argon2::{
    Argon2, PasswordHash, PasswordHasher, PasswordVerifier,
    password_hash::{SaltString, rand_core::OsRng as SaltRng},
};
use axum::{
    Json,
    extract::{ConnectInfo, Path, State, rejection::JsonRejection},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use rand::{RngCore, rngs::OsRng};
use rusqlite::{OptionalExtension, params};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex},
    time::Instant,
};

pub(crate) const COOKIE: &str = "__Host-agrippa_session";
pub fn random_secret() -> String {
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}
pub fn digest(token: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(token.as_bytes()))
}

fn canonical_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(ip) => ip
            .to_ipv4_mapped()
            .map(IpAddr::V4)
            .unwrap_or(IpAddr::V6(ip)),
        ip => ip,
    }
}

// Header trust is opt-in AND restricted to the actual socket peer. Other local
// processes share this trust boundary: keep the upstream bound to loopback.
fn client_ip(
    trust_loopback_proxy: bool,
    peer: SocketAddr,
    headers: &HeaderMap,
) -> ApiResult<IpAddr> {
    let peer = canonical_ip(peer.ip());
    if !trust_loopback_proxy || !peer.is_loopback() {
        return Ok(peer);
    }
    let bad = || ApiError::bad("Trusted proxy must supply one bare X-Real-IP address");
    let mut values = headers.get_all("x-real-ip").iter();
    let value = values.next().ok_or_else(bad)?;
    if values.next().is_some() {
        return Err(bad());
    }
    // IpAddr rejects comma lists, ports, brackets, scope IDs and whitespace.
    let ip = value
        .to_str()
        .map_err(|_| bad())?
        .parse()
        .map_err(|_| bad())?;
    Ok(canonical_ip(ip))
}

#[derive(Default)]
pub(crate) struct RateLimiter {
    entries: HashMap<IpAddr, (Instant, u32)>,
}
impl RateLimiter {
    fn check(&mut self, ip: IpAddr) -> ApiResult<()> {
        self.check_at(ip, Instant::now())
    }
    fn check_at(&mut self, ip: IpAddr, now: Instant) -> ApiResult<()> {
        let ip = canonical_ip(ip);
        self.entries
            .retain(|_, (start, _)| now.saturating_duration_since(*start).as_secs() < 60);
        if self.entries.len() >= 10_000 && !self.entries.contains_key(&ip) {
            return Err(limited());
        }
        let entry = self.entries.entry(ip).or_insert((now, 0));
        entry.1 = entry.1.saturating_add(1);
        if entry.1 > 12 { Err(limited()) } else { Ok(()) }
    }
}

pub(crate) struct PasswordWork {
    global: Arc<tokio::sync::Semaphore>,
    active: Mutex<HashSet<IpAddr>>,
}
impl PasswordWork {
    pub(crate) fn new() -> Self {
        Self {
            global: Arc::new(tokio::sync::Semaphore::new(2)),
            active: Mutex::new(HashSet::new()),
        }
    }
    async fn run<T, F>(self: &Arc<Self>, ip: IpAddr, job: F) -> ApiResult<T>
    where
        T: Send + 'static,
        F: FnOnce() -> ApiResult<T> + Send + 'static,
    {
        let permit = self
            .global
            .clone()
            .try_acquire_owned()
            .map_err(|_| limited())?;
        let ip = canonical_ip(ip);
        if !self
            .active
            .lock()
            .map_err(|_| ApiError::internal())?
            .insert(ip)
        {
            return Err(limited());
        }
        // The set is bounded by the two global permits; neither guard belongs to
        // the cancellable HTTP future. Aborting it cannot admit overlapping work.
        let admission = PasswordAdmission {
            work: self.clone(),
            ip,
            _permit: permit,
        };
        tokio::task::spawn_blocking(move || {
            let _admission = admission;
            job()
        })
        .await
        .map_err(|_| ApiError::internal())?
    }
}
struct PasswordAdmission {
    work: Arc<PasswordWork>,
    ip: IpAddr,
    _permit: tokio::sync::OwnedSemaphorePermit,
}
impl Drop for PasswordAdmission {
    fn drop(&mut self) {
        self.work
            .active
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.ip);
    }
}
fn limited() -> ApiError {
    ApiError(
        StatusCode::TOO_MANY_REQUESTS,
        "rate_limited",
        "Please try again later",
    )
}
fn csrf(app: &App, headers: &HeaderMap, cookie_auth: bool) -> ApiResult<()> {
    match headers.get(header::ORIGIN) {
        Some(origin) if origin.to_str().ok() == Some(app.config.public_origin.as_str()) => Ok(()),
        Some(_) => Err(ApiError(
            StatusCode::FORBIDDEN,
            "origin_forbidden",
            "Same-origin request required",
        )),
        None if cookie_auth => Err(ApiError(
            StatusCode::FORBIDDEN,
            "origin_required",
            "Same-origin request required",
        )),
        None => Ok(()),
    }
}
fn cookie_token(headers: &HeaderMap) -> Option<String> {
    let mut tokens = headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|h| h.to_str().ok())
        .flat_map(|h| h.split(';'))
        .filter_map(|part| part.trim().split_once('='))
        .filter(|(k, _)| *k == COOKIE)
        .map(|(_, v)| v.to_owned());
    let first = tokens.next()?;
    if tokens.next().is_some() {
        None
    } else {
        Some(first)
    }
}
pub(crate) fn websocket_origin(app: &App, headers: &HeaderMap) -> ApiResult<()> {
    csrf(app, headers, false)
}
pub async fn authenticate(app: &App, headers: &HeaderMap, mutation: bool) -> ApiResult<Session> {
    let (token, cookie) = if let Some(value) = headers.get(header::AUTHORIZATION) {
        (
            value
                .to_str()
                .ok()
                .and_then(|s| s.strip_prefix("Bearer "))
                .ok_or_else(ApiError::unauthorized)?
                .to_owned(),
            false,
        )
    } else {
        (
            cookie_token(headers).ok_or_else(ApiError::unauthorized)?,
            true,
        )
    };
    if mutation {
        csrf(app, headers, cookie)?;
    }
    session_for_token(app, &token).await
}
pub(crate) async fn session_for_token(app: &App, token: &str) -> ApiResult<Session> {
    if token.len() != 43
        || URL_SAFE_NO_PAD
            .decode(token)
            .map_or(true, |b| b.len() != 32)
    {
        return Err(ApiError::unauthorized());
    }
    let hash = digest(token);
    app.db(move |c| store::session(c, &hash)).await
}
fn credentials(value: Result<Json<Credentials>, JsonRejection>) -> ApiResult<Credentials> {
    let Json(mut c) = value.map_err(|_| ApiError::bad("Invalid credentials JSON"))?;
    c.username = c.username.to_ascii_lowercase();
    if !(3..=32).contains(&c.username.len())
        || !c
            .username
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_.-".contains(&b))
    {
        return Err(ApiError::bad(
            "Username must be 3–32 ASCII letters, digits, _, . or -",
        ));
    }
    if !(12..=128).contains(&c.password.len()) {
        return Err(ApiError::bad("Password must be 12–128 bytes"));
    }
    Ok(c)
}
async fn password_job(
    app: &App,
    ip: IpAddr,
    password: String,
    existing: Option<String>,
    registering: bool,
) -> ApiResult<String> {
    app.passwords
        .run(ip, move || {
            let argon = Argon2::default(); // Argon2id v19 with random per-password salt.
            if let Some(text) = existing.filter(|_| !registering) {
                let hash = PasswordHash::new(&text).map_err(|_| ApiError::internal())?;
                argon
                    .verify_password(password.as_bytes(), &hash)
                    .map_err(|_| ApiError::unauthorized())?;
                Ok(text)
            } else {
                let salt = SaltString::generate(&mut SaltRng);
                let hash = argon
                    .hash_password(password.as_bytes(), &salt)
                    .map_err(|_| ApiError::internal())?
                    .to_string();
                if registering {
                    Ok(hash)
                } else {
                    Err(ApiError::unauthorized())
                }
            }
        })
        .await
}
fn auth_response(
    app: &App,
    account: Account,
    token: String,
    expires_at_ms: u64,
    browser: bool,
) -> Response {
    let seconds = app.config.session_ttl_ms / 1000;
    // Browser clients hold an HttpOnly cookie. Never expose a second copy to JavaScript.
    let mut response = if browser {
        Json(serde_json::json!({"account": account, "expires_at_ms":expires_at_ms})).into_response()
    } else {
        return Json(AuthResponse {
            account,
            token,
            expires_at_ms,
        })
        .into_response();
    };
    let cookie =
        format!("{COOKIE}={token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age={seconds}");
    response.headers_mut().insert(
        header::SET_COOKIE,
        HeaderValue::from_str(&cookie).expect("generated cookie"),
    );
    response
}
pub async fn register(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    value: Result<Json<Credentials>, JsonRejection>,
) -> ApiResult<Response> {
    // Registration is the website flow only. Native clients log in and then
    // enroll a device with its normal, signed one-time challenge.
    csrf(&app, &headers, true)?;
    if headers.contains_key(header::AUTHORIZATION)
        || headers
            .get("sec-fetch-site")
            .is_some_and(|site| site != "same-origin")
        || headers.get_all(header::ORIGIN).iter().count() != 1
    {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            "web_only",
            "Register on the Agrippa website",
        ));
    }
    let ip = client_ip(app.config.trust_loopback_proxy, peer, &headers)?;
    app.rate.lock().unwrap().check(ip)?;
    let c = credentials(value)?;
    let hash = password_job(&app, ip, c.password, None, true).await?;
    let account = Account {
        id: uuid::Uuid::new_v4().to_string(),
        username: c.username,
    };
    let a = account.clone();
    let token = random_secret();
    let d = digest(&token);
    let expiry = now_ms() + app.config.session_ttl_ms;
    app.db(move |conn| {
        let tx = conn.transaction()?;
        if tx
            .query_row(
                "SELECT 1 FROM accounts WHERE username=?1",
                [&a.username],
                |_| Ok(()),
            )
            .optional()?
            .is_some()
        {
            return Err(ApiError(
                StatusCode::CONFLICT,
                "username_taken",
                "Username unavailable",
            ));
        }
        tx.execute(
            "INSERT INTO accounts(id,username,password_hash) VALUES(?1,?2,?3)",
            params![a.id, a.username, hash],
        )?;
        tx.execute(
            "INSERT INTO sessions(digest,account_id,expires_at_ms) VALUES(?1,?2,?3)",
            params![d, a.id, expiry],
        )?;
        tx.commit()?;
        Ok(())
    })
    .await?;
    Ok(auth_response(&app, account, token, expiry, true))
}
pub async fn login(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    value: Result<Json<Credentials>, JsonRejection>,
) -> ApiResult<Response> {
    csrf(&app, &headers, cookie_token(&headers).is_some())?;
    let ip = client_ip(app.config.trust_loopback_proxy, peer, &headers)?;
    app.rate.lock().unwrap().check(ip)?;
    let c = credentials(value)?;
    let username = c.username;
    let found = app
        .db(move |conn| {
            Ok(conn
                .query_row(
                    "SELECT id,username,password_hash FROM accounts WHERE username=?1",
                    [username],
                    |r| {
                        Ok((
                            Account {
                                id: r.get(0)?,
                                username: r.get(1)?,
                            },
                            r.get::<_, String>(2)?,
                        ))
                    },
                )
                .optional()?)
        })
        .await?;
    password_job(
        &app,
        ip,
        c.password,
        found.as_ref().map(|(_, h)| h.clone()),
        false,
    )
    .await?;
    let (account, verified_hash) = found.ok_or_else(ApiError::unauthorized)?;
    let a = account.clone();
    let token = random_secret();
    let d = digest(&token);
    let expiry = now_ms() + app.config.session_ttl_ms;
    app.db(move |conn| {
        conn.execute("DELETE FROM sessions WHERE expires_at_ms<=?1", [now_ms()])?;
        // A concurrent password change also invalidates in-flight logins.
        if conn.execute(
            "INSERT INTO sessions(digest,account_id,expires_at_ms)
             SELECT ?1,id,?3 FROM accounts WHERE id=?2 AND password_hash=?4",
            params![d, a.id, expiry, verified_hash],
        )? != 1
        {
            return Err(ApiError::unauthorized());
        }
        Ok(())
    })
    .await?;
    Ok(auth_response(
        &app,
        account,
        token,
        expiry,
        headers.contains_key(header::ORIGIN),
    ))
}
pub async fn logout(State(app): State<Arc<App>>, headers: HeaderMap) -> ApiResult<Response> {
    let _guard = app.gate.lock().await;
    let s = authenticate(&app, &headers, true).await?;
    let d = s.digest.clone();
    app.db(move |conn| {
        conn.execute("DELETE FROM sessions WHERE digest=?1", [d])?;
        Ok(())
    })
    .await?;
    crate::ws::disconnect_session(&app, &s.digest);
    crate::ws::presence(&app, &s.account.id).await;
    Ok(clear_session_cookie())
}
fn clear_session_cookie() -> Response {
    let mut response = StatusCode::NO_CONTENT.into_response();
    response.headers_mut().insert(
        header::SET_COOKIE,
        HeaderValue::from_static(
            "__Host-agrippa_session=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0",
        ),
    );
    response
}
pub async fn me(State(app): State<Arc<App>>, headers: HeaderMap) -> ApiResult<Json<Account>> {
    Ok(Json(authenticate(&app, &headers, false).await?.account))
}
pub async fn challenge(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    body: Result<Json<serde_json::Value>, JsonRejection>,
) -> ApiResult<Json<Challenge>> {
    let Json(value) = body.map_err(|_| ApiError::bad("Expected empty JSON object"))?;
    if value != serde_json::json!({}) {
        return Err(ApiError::bad("Expected empty JSON object"));
    }
    let s = authenticate(&app, &headers, true).await?;
    let ch = random_secret();
    let result = ch.clone();
    app.db(move |conn| {
        store::session(conn,&s.digest)?;
        conn.execute("DELETE FROM challenges WHERE expires_at_ms<=?1 OR session_digest=?2",params![now_ms(),s.digest])?;
        conn.execute("INSERT INTO challenges(challenge,session_digest,account_id,expires_at_ms) VALUES(?1,?2,?3,?4)",params![ch,s.digest,s.account.id,now_ms()+60_000])?; Ok(())
    }).await?;
    Ok(Json(Challenge { challenge: result }))
}
pub async fn devices(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
) -> ApiResult<Json<DeviceList>> {
    let _guard = app.gate.lock().await;
    let s = authenticate(&app, &headers, false).await?;
    let owner = s.account.id.clone();
    let mut devices = app.db(move |conn| store::devices(conn, &owner)).await?;
    crate::ws::mark_online(&app, &s.account.id, &mut devices);
    Ok(Json(DeviceList { devices }))
}
pub async fn register_device(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    body: Result<Json<DeviceRegistration>, JsonRejection>,
) -> ApiResult<Json<Device>> {
    let Json(mut r) = body.map_err(|_| ApiError::bad("Invalid device registration"))?;
    let uuid = uuid::Uuid::parse_str(&r.id).map_err(|_| ApiError::bad("Invalid device UUID"))?;
    if uuid.to_string() != r.id {
        return Err(ApiError::bad("Device UUID must be canonical"));
    }
    if r.name.trim().is_empty()
        || r.name.len() > 128
        || r.platform.trim().is_empty()
        || r.platform.len() > 64
        || r.public_key.len() > 64
        || r.proof.len() > 128
        || r.challenge.len() > 64
    {
        return Err(ApiError::bad("Invalid device fields"));
    }
    let _guard = app.gate.lock().await;
    let s = authenticate(&app, &headers, true).await?;
    let owner = s.account.id.clone();
    // Consume before proof verification: even invalid attempts cannot replay a challenge.
    let ch = r.challenge.clone();
    let d = s.digest.clone();
    let o = owner.clone();
    app.db(move |conn| {
        store::session(conn,&d)?;
        let count=conn.execute("DELETE FROM challenges WHERE challenge=?1 AND session_digest=?2 AND account_id=?3 AND expires_at_ms>?4",params![ch,d,o,now_ms()])?;
        if count!=1 { return Err(ApiError::bad("Invalid or expired challenge")); } Ok(())
    }).await?;
    verify(&r.public_key, &registration_message(&owner, &r), &r.proof).map_err(|_| {
        ApiError(
            StatusCode::FORBIDDEN,
            "invalid_proof",
            "Invalid device proof",
        )
    })?;
    // public key's exact canonical base64 is checked by protocol verification; retain it unchanged.
    r.proof.clear();
    let mut device=app.db(move |conn| {
        let tx=conn.transaction()?;
        store::session(&tx,&s.digest)?;
        let claim=tx.query_row("SELECT account_id,public_key FROM device_claims WHERE id=?1",[&r.id],|row| Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?))).optional()?;
        if let Some((existing_owner,key))=claim
            && (existing_owner!=owner || key!=r.public_key) {
                return Err(ApiError(StatusCode::CONFLICT,"device_unavailable","Device ID unavailable"));
        }
        let exists=tx.query_row("SELECT 1 FROM devices WHERE id=?1",[&r.id],|_|Ok(())).optional()?.is_some();
        if exists {
            tx.execute("UPDATE devices SET name=?1,platform=?2 WHERE id=?3 AND account_id=?4",params![r.name,r.platform,r.id,owner])?;
        } else {
            let count:i64=tx.query_row("SELECT count(*) FROM devices WHERE account_id=?1",[&owner],|r|r.get(0))?;
            if count>=32 {return Err(ApiError(StatusCode::CONFLICT,"device_limit","Device limit reached"));}
            tx.execute("INSERT OR IGNORE INTO device_claims(id,account_id,public_key) VALUES(?1,?2,?3)",params![r.id,owner,r.public_key])?;
            tx.execute("INSERT INTO devices(id,account_id,name,platform,public_key,last_seen_ms) VALUES(?1,?2,?3,?4,?5,?6)",params![r.id,owner,r.name,r.platform,r.public_key,now_ms()])?;
        }
        let device=store::device(&tx,&owner,&r.id)?;
        tx.commit()?;
        Ok(device)
    }).await?;
    crate::ws::mark_online(&app, &s.account.id, std::slice::from_mut(&mut device));
    crate::ws::presence(&app, &s.account.id).await;
    Ok(Json(device))
}
pub async fn delete_device(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult<StatusCode> {
    let _guard = app.gate.lock().await;
    let s = authenticate(&app, &headers, true).await?;
    let owner = s.account.id.clone();
    let target = id.clone();
    app.db(move |conn| {
        store::session(conn, &s.digest)?;
        let n = conn.execute(
            "DELETE FROM devices WHERE id=?1 AND account_id=?2",
            params![target, owner],
        )?;
        if n == 0 {
            return Err(ApiError::unavailable());
        }
        Ok(())
    })
    .await?;
    crate::ws::disconnect_device(&app, &id);
    crate::ws::presence(&app, &s.account.id).await;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
#[path = "auth_tests.rs"]
mod tests;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PasswordChange {
    current_password: String,
    new_password: String,
}

async fn verify_current_password(
    app: &Arc<App>,
    ip: IpAddr,
    owner: String,
    password: String,
) -> ApiResult<String> {
    let old_hash: String = app
        .db(move |db| {
            Ok(db.query_row(
                "SELECT password_hash FROM accounts WHERE id=?1",
                [owner],
                |row| row.get(0),
            )?)
        })
        .await?;
    // Do the expensive work outside the database and routing locks.
    password_job(app, ip, password, Some(old_hash.clone()), false)
        .await
        .map_err(|error| {
            if error.0 == StatusCode::UNAUTHORIZED {
                ApiError(
                    StatusCode::FORBIDDEN,
                    "password_mismatch",
                    "Incorrect current password",
                )
            } else {
                error
            }
        })?;
    Ok(old_hash)
}

/// Same Argon2 budget and IP limits as sign-in. No new account session is minted.
pub(crate) async fn verify_model_password(
    app: &Arc<App>,
    peer: SocketAddr,
    headers: &HeaderMap,
    session: &Session,
    password: String,
) -> ApiResult<String> {
    let ip = client_ip(app.config.trust_loopback_proxy, peer, headers)?;
    app.rate.lock().unwrap().check(ip)?;
    let wrong = || {
        ApiError(
            StatusCode::UNPROCESSABLE_ENTITY,
            "password_mismatch",
            "Incorrect current password",
        )
    };
    if !(12..=128).contains(&password.len()) {
        return Err(wrong());
    }
    verify_current_password(app, ip, session.account.id.clone(), password)
        .await
        .map_err(|e| {
            if e.1 == "password_mismatch" {
                wrong()
            } else {
                e
            }
        })
}

pub async fn change_password(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Result<Json<PasswordChange>, JsonRejection>,
) -> ApiResult<Response> {
    let session = authenticate(&app, &headers, true).await?;
    let ip = client_ip(app.config.trust_loopback_proxy, peer, &headers)?;
    app.rate.lock().unwrap().check(ip)?;
    let Json(data) = body.map_err(|_| ApiError::bad("Invalid password request"))?;
    if !(12..=128).contains(&data.current_password.len())
        || !(12..=128).contains(&data.new_password.len())
        || data.current_password == data.new_password
    {
        return Err(ApiError::bad("Use a different password, 12–128 bytes"));
    }
    let old_hash =
        verify_current_password(&app, ip, session.account.id.clone(), data.current_password)
            .await?;
    let new_hash = password_job(&app, ip, data.new_password, None, true).await?;
    let _guard = app.gate.lock().await;
    let owner = session.account.id.clone();
    app.db(move |db| {
        let tx = db.transaction()?;
        store::session(&tx, &session.digest)?;
        if tx.execute(
            "UPDATE accounts SET password_hash=?1 WHERE id=?2 AND password_hash=?3",
            params![new_hash, owner, old_hash],
        )? != 1
        {
            return Err(ApiError::unauthorized());
        }
        tx.execute("DELETE FROM sessions WHERE account_id=?1", [owner])?;
        tx.commit()?;
        Ok(())
    })
    .await?;
    crate::ws::disconnect_account(&app, &session.account.id, None);
    Ok(clear_session_cookie())
}

pub async fn sign_out_others(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
) -> ApiResult<StatusCode> {
    let _guard = app.gate.lock().await;
    let session = authenticate(&app, &headers, true).await?;
    let owner = session.account.id.clone();
    let keep = session.digest.clone();
    app.db(move |db| {
        store::session(db, &keep)?;
        db.execute(
            "DELETE FROM sessions WHERE account_id=?1 AND digest<>?2",
            params![owner, keep],
        )?;
        Ok(())
    })
    .await?;
    crate::ws::disconnect_account(&app, &session.account.id, Some(&session.digest));
    crate::ws::presence(&app, &session.account.id).await;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RenameDevice {
    name: String,
}

pub async fn rename_device(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<RenameDevice>, JsonRejection>,
) -> ApiResult<StatusCode> {
    let Json(data) = body.map_err(|_| ApiError::bad("Invalid device name"))?;
    let name = data.name.trim().to_owned();
    if name.is_empty() || name.len() > 128 || name.chars().any(char::is_control) {
        return Err(ApiError::bad("Invalid device name"));
    }
    let _guard = app.gate.lock().await;
    let session = authenticate(&app, &headers, true).await?;
    let owner = session.account.id.clone();
    app.db(move |db| {
        store::session(db, &session.digest)?;
        if db.execute(
            "UPDATE devices SET name=?1 WHERE id=?2 AND account_id=?3",
            params![name, id, owner],
        )? != 1
        {
            return Err(ApiError::unavailable());
        }
        Ok(())
    })
    .await?;
    crate::ws::presence(&app, &session.account.id).await;
    Ok(StatusCode::NO_CONTENT)
}
