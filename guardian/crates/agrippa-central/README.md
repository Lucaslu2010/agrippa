# Agrippa central service

`agrippa-central` provides account and device registration, the website, online device presence and signaling, an opaque relay, paired companion request routing, and bounded synchronization. It is part of the account-scoped Agrippa transport, not the separate legacy GAP shared-key relay. The Mac hosts assistant execution; this service does not provide arbitrary remote task execution.

## Run locally

Run from the `guardian/` Rust workspace with a dedicated private state directory:

```sh
AGRIPPA_DATABASE=.agrippa/agrippa.sqlite3 cargo run --locked -p agrippa-central
```

The default listener is `127.0.0.1:8765`; the default database is `agrippa.sqlite3` in the working directory. The database parent must have private permissions: missing directories are created with mode `0700`, and existing nonprivate directories are rejected. The database is a regular `0600` file; symlinks are refused. SQLite WAL/SHM files are protected by the parent directory. The service's filesystem implementation targets Unix systems.

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `AGRIPPA_BIND` | `127.0.0.1:8765` | Listener address; `127.0.0.1:0` supports ephemeral-port tests. |
| `AGRIPPA_DATABASE` | `agrippa.sqlite3` | Database path, absolute or relative to the process working directory. |
| `AGRIPPA_PUBLIC_ORIGIN` | `https://agrippa.wh1spered.com` | Exact allowed browser origin without a path or query. |
| `AGRIPPA_STUN_URLS` | Configured by the service | Comma-separated STUN URLs sent to device clients; an empty value disables the list. |
| `AGRIPPA_TRUST_LOOPBACK_PROXY` | `false` | Set to `true` only when a trusted loopback reverse proxy overwrites `X-Real-IP`. |

For a public deployment, terminate HTTPS at a WebSocket-capable reverse proxy and keep the backend bound to loopback. Do not log authorization headers, cookies, request bodies or authentication responses. The trust option accepts a single valid `X-Real-IP` only from a loopback TCP peer; it trusts local processes, not proxy identity. A reverse proxy must overwrite incoming IP headers and accept upstream identity headers only from verified proxy networks. Local HTTP testing does not establish real browser HTTPS/cookie behavior.

## HTTP and browser interfaces

The implementation's routes are defined in `src/lib.rs`. Native clients normally authenticate with bearer tokens; the website uses an HttpOnly secure session cookie. JSON errors contain an error code and message.

| Method | Route | Role |
| --- | --- | --- |
| POST | `/v1/auth/register`, `/v1/auth/login`, `/v1/auth/logout` | Account and session lifecycle. |
| POST | `/v1/auth/password`, `/v1/auth/logout-others` | Password change and revocation of other sessions. |
| GET | `/v1/me` | Current account. |
| POST | `/v1/devices/challenge` | Challenge for device registration. |
| GET, POST | `/v1/devices` | List or register devices on the authenticated account. |
| PATCH, DELETE | `/v1/devices/{id}` | Rename or remove an account device. |
| POST | `/v1/companion` | Route an encrypted companion request to an online, sharing device. |
| GET | `/v1/ws` | Device WebSocket signaling and opaque relay. |
| POST | `/v1/sync` | Signed account-scoped synchronization operations. |
| GET | `/health`, `/` | Health response and website. |

The website is served with local JavaScript, stylesheet and image resources. Cookie-authenticated mutations require a matching configured Origin; requests with a mismatched or null Origin are rejected. Native bearer requests can omit Origin. Session cookies are `Secure`, `HttpOnly`, `SameSite=Strict` and use the `__Host-` prefix. Passwords are salted and hashed; session token digests, not raw bearer tokens, are persisted. See `src/auth.rs` for validation, session, rate-limit and revocation behavior.

## Devices, companion chat and synchronization

Registration uses a fresh account/session-bound challenge and proof of possession of the device identity key; see `agrippa-protocol` and `src/auth.rs` for canonical signing bytes and validation. Device and presence data are scoped to the authenticated account. WebSocket clients prove device identity before becoming ready; the server identifies senders and does not trust client-supplied sender ownership.

Companion chat requires an online Mac with sharing enabled and a pairing code. The website, iOS/iPadOS and Windows/Linux terminal clients are text companions: their requests are encrypted for the paired host. When the source is a desktop work session, sending starts a separate text conversation with a bounded recent transcript; tools, file operations and approval controls remain on the Mac. The user's configured model provider receives the submitted text. Stop sharing on the Mac to end access. The central service routes opaque companion payloads and does not itself run the assistant.

`POST /v1/sync` accepts an authenticated `SyncRequest` signed by a registered device in the same account. Timestamp and nonce validation rejects expired and replayed requests; unexpired replay records are retained subject to a per-device quota. `sync_signing_bytes` in `agrippa-protocol/src/sync.rs` defines the signed representation. Supported operations cover session and lease metadata, snapshots, bounded encrypted blobs, events, extensions and device key sharing. Payloads and limits are defined in `src/sync.rs`; encrypted content must still be authenticated and verified by clients. Synchronization does not imply remote execution or distributed exactly-once semantics.

Live WebSocket signaling and relay have no offline queue. Synchronization is a separate persisted store. Online routing is process-local: use one central process per SQLite database, and do not assume multi-process routing or high-load behavior without separate validation. WebSocket and companion traffic are subject to bounded admission, frame and queue limits; see `src/ws.rs` and `agrippa-protocol` for current values.

## Verification

From `guardian/`:

```sh
cargo test --locked -p agrippa-central
```

```sh
cargo clippy --locked -p agrippa-central --all-targets -- -D warnings
```

Service integration tests use temporary state and loopback handlers. `scripts/check-agrippa-clients.sh` exercises local desktop, browser, mobile-protocol and terminal interoperability when its macOS and browser prerequisites are installed. These checks do not prove public TLS, production load behavior, physical-device installation or cross-network acceptance.
