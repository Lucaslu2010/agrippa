use crate::{ApiError, ApiResult, App, auth, now_ms, store};
use agrippa_protocol::{
    ClientFrame, Device, MAX_WIRE_BYTES, ServerFrame, companion::DesktopKey, verify,
    websocket_message,
};
use axum::{
    extract::{
        State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::HeaderMap,
    response::Response,
};
use futures_util::{SinkExt, StreamExt, stream::SplitSink};
use std::{sync::Arc, time::Duration};
use tokio::sync::{mpsc, watch};

const OUTBOUND: usize = 32;
const SEND_TIMEOUT: Duration = Duration::from_secs(2);
const IDLE: Duration = Duration::from_secs(60);

pub(crate) struct Connection {
    owner: String,
    session: String,
    generation: uuid::Uuid,
    expires_at_ms: u64,
    outbound: mpsc::Sender<ServerFrame>,
    cancel: watch::Sender<bool>,
    // The return path belongs to this exact authenticated socket. Dropping
    // the socket, replacing it, or turning sharing off closes all waiters.
    companion: Option<Companion>,
}

#[derive(Default)]
struct Companion {
    public_key: String,
    generation: uuid::Uuid,
    pending: std::collections::HashMap<String, tokio::sync::oneshot::Sender<String>>,
    recent: std::collections::VecDeque<tokio::time::Instant>,
}
fn enqueue(connection: &Connection, frame: ServerFrame) {
    if connection.outbound.try_send(frame).is_err() {
        let _ = connection.cancel.send(true);
    }
}
impl Connection {
    fn advertise(&mut self, public_key: Option<String>) -> bool {
        let valid = public_key.filter(|key| DesktopKey::parse(key).is_ok());
        if self.companion.as_ref().map(|chat| &chat.public_key) == valid.as_ref() {
            return false;
        }
        self.companion = valid.map(|public_key| Companion {
            public_key,
            generation: uuid::Uuid::new_v4(),
            ..Default::default()
        });
        true
    }
}

pub(crate) fn mark_online(app: &App, owner: &str, devices: &mut [Device]) {
    let online = app.online.lock().unwrap();
    for d in devices {
        let live = online
            .get(&d.id)
            .filter(|c| c.owner == owner && c.expires_at_ms > now_ms() && !*c.cancel.borrow());
        d.online = live.is_some();
        d.chat_public_key = live
            .and_then(|c| c.companion.as_ref())
            .map(|chat| chat.public_key.clone());
        d.chat_available = d.chat_public_key.is_some();
    }
}
pub(crate) async fn presence(app: &App, owner: &str) {
    let o = owner.to_owned();
    if let Ok(mut devices) = app.db(move |c| store::devices(c, &o)).await {
        mark_online(app, owner, &mut devices);
        let online = app.online.lock().unwrap();
        for c in online
            .values()
            .filter(|c| c.owner == owner && !*c.cancel.borrow())
        {
            enqueue(
                c,
                ServerFrame::Presence {
                    devices: devices.clone(),
                },
            );
        }
    }
}
pub(crate) fn disconnect_session(app: &App, digest: &str) {
    let mut online = app.online.lock().unwrap();
    online.retain(|_, c| {
        if c.session == digest {
            let _ = c.cancel.send(true);
            false
        } else {
            true
        }
    });
}
pub(crate) fn disconnect_account(app: &App, owner: &str, keep: Option<&str>) {
    app.online.lock().unwrap().retain(|_, c| {
        if c.owner == owner && Some(c.session.as_str()) != keep {
            let _ = c.cancel.send(true);
            false
        } else {
            true
        }
    });
}
pub(crate) fn disconnect_device(app: &App, id: &str) {
    if let Some(c) = app.online.lock().unwrap().remove(id) {
        let _ = c.cancel.send(true);
    }
}
pub async fn upgrade(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    ws: Result<WebSocketUpgrade, axum::extract::ws::rejection::WebSocketUpgradeRejection>,
) -> ApiResult<Response> {
    auth::websocket_origin(&app, &headers)?;
    let ws = ws.map_err(|_| ApiError::bad("WebSocket upgrade required"))?;
    let permit = app.sockets.clone().try_acquire_owned().map_err(|_| {
        ApiError(
            axum::http::StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            "Connection limit reached",
        )
    })?;
    Ok(ws
        .max_message_size(MAX_WIRE_BYTES)
        .max_frame_size(MAX_WIRE_BYTES)
        .write_buffer_size(0)
        .max_write_buffer_size(2 * MAX_WIRE_BYTES)
        .on_upgrade(move |socket| async move {
            let _permit = permit;
            run(app, socket).await
        }))
}
async fn send(sink: &mut SplitSink<WebSocket, Message>, frame: &ServerFrame) -> bool {
    let Ok(text) = serde_json::to_string(frame) else {
        return false;
    };
    if text.len() > MAX_WIRE_BYTES {
        return false;
    }
    matches!(
        tokio::time::timeout(SEND_TIMEOUT, sink.send(Message::Text(text.into()))).await,
        Ok(Ok(()))
    )
}
fn error(code: &str, message: &str) -> ServerFrame {
    ServerFrame::Error {
        code: code.into(),
        message: message.into(),
    }
}
async fn run(app: Arc<App>, socket: WebSocket) {
    let (mut sink, mut stream) = socket.split();
    let challenge = auth::random_secret();
    if !send(
        &mut sink,
        &ServerFrame::Challenge {
            challenge: challenge.clone(),
        },
    )
    .await
    {
        return;
    }
    let auth = tokio::time::timeout(Duration::from_secs(10), stream.next()).await;
    let (token, device_id, proof) = match auth {
        Ok(Some(Ok(Message::Text(text)))) if text.len() <= MAX_WIRE_BYTES => {
            match serde_json::from_str::<ClientFrame>(&text) {
                Ok(ClientFrame::Auth {
                    token,
                    device_id,
                    proof,
                }) if token.len() == 43 && device_id.len() == 36 && proof.len() <= 128 => {
                    (token, device_id, proof)
                }
                _ => {
                    send(&mut sink, &error("unauthorized", "Authentication required")).await;
                    return;
                }
            }
        }
        _ => {
            send(&mut sink, &error("unauthorized", "Authentication required")).await;
            return;
        }
    };
    let generation = uuid::Uuid::new_v4();
    let (tx, mut rx) = mpsc::channel(OUTBOUND);
    let (cancel, mut cancelled) = watch::channel(false);
    let attached: ApiResult<store::Session> = async {
        let _guard = app.gate.lock().await;
        let s = auth::session_for_token(&app, &token).await?;
        let owner = s.account.id.clone();
        let id = device_id.clone();
        let d = app
            .db(move |conn| store::device(conn, &owner, &id))
            .await
            .map_err(|_| ApiError::unauthorized())?;
        verify(
            &d.public_key,
            &websocket_message(&device_id, &challenge),
            &proof,
        )
        .map_err(|_| ApiError::unauthorized())?;
        let ready = ServerFrame::Ready {
            account: s.account.clone(),
            device_id: device_id.clone(),
            stun_urls: app.config.stun_urls.clone(),
            desktop_protocol: agrippa_protocol::DESKTOP_PROTOCOL,
        };
        tx.try_send(ready).map_err(|_| ApiError::internal())?;
        let id = device_id.clone();
        let owner = s.account.id.clone();
        app.db(move |conn| {
            conn.execute(
                "UPDATE devices SET last_seen_ms=?1 WHERE id=?2 AND account_id=?3",
                rusqlite::params![now_ms(), id, owner],
            )?;
            Ok(())
        })
        .await?;
        {
            let mut online = app.online.lock().unwrap();
            if let Some(previous) = online.insert(
                device_id.clone(),
                Connection {
                    owner: s.account.id.clone(),
                    session: s.digest.clone(),
                    generation,
                    expires_at_ms: s.expires_at_ms,
                    outbound: tx,
                    companion: None,
                    cancel,
                },
            ) {
                let _ = previous.cancel.send(true);
            }
        }
        presence(&app, &s.account.id).await;
        Ok(s)
    }
    .await;
    drop(token);
    let session = match attached {
        Ok(s) => s,
        Err(_) => {
            send(&mut sink, &error("unauthorized", "Authentication required")).await;
            return;
        }
    };
    let expires = tokio::time::sleep(Duration::from_millis(
        session.expires_at_ms.saturating_sub(now_ms()),
    ));
    tokio::pin!(expires);
    let mut heartbeat = tokio::time::interval_at(
        tokio::time::Instant::now() + Duration::from_secs(20),
        Duration::from_secs(20),
    );
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut last_received = tokio::time::Instant::now();
    let mut errors = 0u8;
    let mut rate_start = tokio::time::Instant::now();
    let mut frame_count = 0u32;
    loop {
        tokio::select! {
            biased;
            _=cancelled.changed()=>break,
            _=&mut expires=>break,
            _=heartbeat.tick()=>{
                if last_received.elapsed()>=IDLE {break;}
                if !send(&mut sink,&ServerFrame::Heartbeat).await {break;}
            }
            frame=rx.recv()=>{
                let Some(frame)=frame else {break;};
                if !send(&mut sink,&frame).await {break;}
            }
            incoming=stream.next()=>{
                let Some(Ok(message))=incoming else {break;};
                if rate_start.elapsed()>=Duration::from_secs(10) {rate_start=tokio::time::Instant::now();frame_count=0;}
                frame_count+=1;
                if frame_count>200 {send(&mut sink,&error("rate_limited","Too many frames")).await;break;}
                let text=match message {
                    Message::Text(text) if text.len()<=MAX_WIRE_BYTES=>text,
                    Message::Close(_)=>break,
                    Message::Ping(bytes)=>{if !matches!(tokio::time::timeout(SEND_TIMEOUT,sink.send(Message::Pong(bytes))).await,Ok(Ok(()))) {break;} continue;}
                    Message::Pong(_)=>continue,
                    _=>{errors+=1; if !send(&mut sink,&error("invalid_frame","Expected JSON text")).await || errors>=3 {break;} continue;}
                };
                let frame=match serde_json::from_str::<ClientFrame>(&text) {
                    Ok(frame)=>frame,
                    Err(_)=>{errors+=1;if !send(&mut sink,&error("invalid_frame","Invalid JSON frame")).await || errors>=3 {break;}continue;}
                };
                last_received=tokio::time::Instant::now();
                let _guard=app.gate.lock().await;
                if !app.online.lock().unwrap().get(&device_id).is_some_and(|c| c.generation==generation && !*c.cancel.borrow()) {break;}
                // Revalidate the authoritative session and device, not client-supplied owner/from.
                let d=session.digest.clone();let id=device_id.clone(); let owner=session.account.id.clone();
                if app.db(move |conn| {store::session(conn,&d)?;store::device(conn,&owner,&id)?;Ok(())}).await.is_err() {break;}
                match frame {
                    ClientFrame::CompanionMode{public_key}=>{
                        let changed = app.online.lock().unwrap().get_mut(&device_id)
                            .is_some_and(|c| c.advertise(public_key));
                        if changed {
                            presence(&app,&session.account.id).await;
                        }
                    }
                    ClientFrame::CompanionReply{request_id,payload}=>{
                        if let Some(waiter)=app.online.lock().unwrap().get_mut(&device_id)
                            .and_then(|c| c.companion.as_mut())
                            .and_then(|c| c.pending.remove(&request_id)) {
                            let _=waiter.send(payload);
                        }
                    }
                    ClientFrame::Heartbeat=>{if !send(&mut sink,&ServerFrame::Heartbeat).await {break;}},
                    ClientFrame::Auth {..}=>{errors+=1;if !send(&mut sink,&error("invalid_frame","Already authenticated")).await || errors>=3 {break;}},
                    ClientFrame::Signal {to,connection_id,body}=>{
                        let forwarded=ServerFrame::Signal {from:device_id.clone(),connection_id,body};
                        if !route(&app,&session.account.id,&to,forwarded) && !send(&mut sink,&error("unavailable","Device unavailable")).await {break;}
                    }
                    ClientFrame::Relay {to,connection_id,envelope}=>{
                        let forwarded=ServerFrame::Relay {from:device_id.clone(),connection_id,envelope};
                        if !route(&app,&session.account.id,&to,forwarded) && !send(&mut sink,&error("unavailable","Device unavailable")).await {break;}
                    }
                }
            }
        }
    }
    // Never let the old task's cleanup remove a replacement connection.
    {
        let _guard = app.gate.lock().await;
        let removed = {
            let mut online = app.online.lock().unwrap();
            if online
                .get(&device_id)
                .is_some_and(|c| c.generation == generation)
            {
                online.remove(&device_id);
                true
            } else {
                false
            }
        };
        if removed {
            let id = device_id;
            let owner = session.account.id.clone();
            let _ = app
                .db(move |conn| {
                    conn.execute(
                        "UPDATE devices SET last_seen_ms=?1 WHERE id=?2 AND account_id=?3",
                        rusqlite::params![now_ms(), id, owner],
                    )?;
                    Ok(())
                })
                .await;
            presence(&app, &session.account.id).await;
        }
    }
    let _ = tokio::time::timeout(SEND_TIMEOUT, sink.send(Message::Close(None))).await;
}
fn route(app: &App, owner: &str, to: &str, frame: ServerFrame) -> bool {
    // Outbound framing adds a trusted sender; do not exceed the shared wire cap.
    if serde_json::to_vec(&frame).map_or(true, |b| b.len() > MAX_WIRE_BYTES) {
        return false;
    }
    let online = app.online.lock().unwrap();
    let Some(target) = online
        .get(to)
        .filter(|c| c.owner == owner && c.expires_at_ms > now_ms() && !*c.cancel.borrow())
    else {
        return false;
    };
    match target.outbound.try_send(frame) {
        Ok(()) => true,
        Err(_) => {
            let _ = target.cancel.send(true);
            false
        }
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CompanionRequest {
    device_id: String,
    request_id: String,
    payload: String,
}

fn valid_envelope(payload: &str) -> bool {
    (40..=60 * 1024).contains(&payload.len())
        && payload
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

/// No conversation state or decryption keys are stored here. The device
/// authenticates the encrypted request before interpreting any command.
pub async fn companion(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    axum::Json(body): axum::Json<CompanionRequest>,
) -> ApiResult<axum::Json<serde_json::Value>> {
    use axum::http::StatusCode;
    let CompanionRequest {
        device_id,
        request_id,
        payload,
    } = body;
    if uuid::Uuid::parse_str(&request_id).is_err()
        || request_id.len() != 36
        || device_id.len() != 36
        || payload.len() < 124
        || !valid_envelope(&payload)
    {
        return Err(ApiError::bad("Invalid companion envelope"));
    }
    let (reply, generation, chat_generation, digest) = {
        let _guard = app.gate.lock().await;
        let session = auth::authenticate(&app, &headers, true).await?;
        let mut online = app.online.lock().unwrap();
        let target = online
            .get_mut(&device_id)
            .filter(|c| {
                c.owner == session.account.id && c.expires_at_ms > now_ms() && !*c.cancel.borrow()
            })
            .ok_or_else(ApiError::unavailable)?;
        let chat = target
            .companion
            .as_mut()
            .ok_or_else(ApiError::unavailable)?;
        chat.pending.retain(|_, waiter| !waiter.is_closed());
        chat.recent
            .retain(|when| when.elapsed() < Duration::from_secs(10));
        if chat.pending.len() >= 4
            || chat.recent.len() >= 48
            || chat.pending.contains_key(&request_id)
        {
            return Err(ApiError(
                StatusCode::TOO_MANY_REQUESTS,
                "busy",
                "Device busy",
            ));
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        target
            .outbound
            .try_send(ServerFrame::CompanionRequest {
                request_id: request_id.clone(),
                payload,
            })
            .map_err(|_| ApiError::unavailable())?;
        chat.pending.insert(request_id, tx);
        chat.recent.push_back(tokio::time::Instant::now());
        (rx, target.generation, chat.generation, session.digest)
    };
    let payload = tokio::time::timeout(Duration::from_secs(12), reply)
        .await
        .map_err(|_| {
            ApiError(
                StatusCode::GATEWAY_TIMEOUT,
                "offline",
                "Device did not respond",
            )
        })?
        .map_err(|_| ApiError::unavailable())?;
    let _guard = app.gate.lock().await;
    app.db(move |db| store::session(db, &digest)).await?;
    if !app.online.lock().unwrap().get(&device_id).is_some_and(|c| {
        c.generation == generation
            && c.companion
                .as_ref()
                .is_some_and(|chat| chat.generation == chat_generation)
            && c.expires_at_ms > now_ms()
            && !*c.cancel.borrow()
    }) {
        return Err(ApiError::unavailable());
    }
    if !valid_envelope(&payload) {
        return Err(ApiError::unavailable());
    }
    Ok(axum::Json(serde_json::json!({"payload":payload})))
}
