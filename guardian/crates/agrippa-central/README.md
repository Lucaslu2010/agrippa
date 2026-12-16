# Agrippa central

The Agrippa website and account service share one origin. This Rust binary serves the product pages, sessions, devices, encrypted synchronization and a live relay for signed-in clients. The desktop owns the conversation data. Nginx serves the verified archives and release manifest under `/downloads/`.

## Run and configuration

From the Agrippa Cargo workspace, run `AGRIPPA_DATABASE=.agrippa/agrippa.sqlite3 cargo run --locked -p agrippa-central` to create a dedicated private state directory. If no database override is supplied, run the binary from a dedicated 0700 working directory: its default is the local `agrippa.sqlite3`.

| Environment variable | Default | Notes |
| --- | --- | --- |
| `AGRIPPA_BIND` | `127.0.0.1:8765` | Socket address; `127.0.0.1:0` supports ephemeral loopback testing. |
| `AGRIPPA_DATABASE` | `agrippa.sqlite3` | Local file in the private working directory. Accepts absolute paths; `.agrippa/agrippa.sqlite3` is convenient for development. |
| `AGRIPPA_PUBLIC_ORIGIN` | `https://agrippa.wh1spered.com` | Exact allowed browser origin, no path/query. Can be a loopback HTTP origin for native/API tests. |
| `AGRIPPA_STUN_URLS` | `stun:107.175.213.36:3478` | Comma-separated list, passed unchanged in `Ready`; empty disables the list. |
| `AGRIPPA_TRUST_LOOPBACK_PROXY` | `false` | Exactly `true` or `false`; enable only behind a loopback nginx proxy that overwrites `X-Real-IP`. |

The dedicated database parent must be private (0700); missing directories are created with 0700. Existing nonprivate directories are rejected, not chmodded. The regular database file is 0600; a database symlink is refused. SQLite uses WAL, foreign keys, parameterized SQL, and short serialized operations on `spawn_blocking`. Directory permissions also protect WAL/SHM files. Unix (macOS/Linux) is supported.

Use HTTPS at the public origin, with a WebSocket-capable reverse proxy to the loopback listener. The web session cookie is always `Secure; HttpOnly; SameSite=Strict; Path=/` with the `__Host-` prefix. HTTP loopback tests use native bearer requests or explicitly supplied cookie headers; real browser cookie behavior should be verified over HTTPS. Origin configuration never relaxes cookie security.

By default the service ignores forwarding headers and limits the actual TCP peer IP. Behind the supplied nginx deployment, explicitly set `AGRIPPA_TRUST_LOOPBACK_PROXY=true`: **only loopback TCP peers** may then supply exactly one bare `X-Real-IP`. Missing, duplicate, comma-list or malformed values return 400 instead of falling back to a shared proxy bucket. Nonloopback peers always use their socket IP. IPv4-mapped IPv6 addresses are normalized. `X-Forwarded-For`, `Forwarded` and `CF-Connecting-IP` are never interpreted by Rust. This trusts local processes, not nginx identity; keep the backend bound to loopback. A reverse proxy must overwrite upstream IP headers and trust provider-specific headers only from verified proxy networks. Do not log request bodies, Authorization/Cookie headers, or authentication responses at the proxy.

## HTTP API

Shared protocol types live in `agrippa-protocol`. Browser responses and the companion HTTP envelope are described here. Errors are JSON `{ "error": "code", "message": "description" }`; common statuses are 400, 401, 403, 404, 409 and 429. Mutation endpoints accept JSON where indicated. Native clients use bearer authentication. The website receives an HttpOnly cookie.

| Method | Path | Body / response |
| --- | --- | --- |
| POST | `/v1/auth/register` | Website signup only. `Credentials` → `{ account, expires_at_ms }` + session cookie |
| POST | `/v1/auth/login` | With browser Origin, same result as signup. Native login without Origin returns `AuthResponse { account, token, expires_at_ms }` |
| POST | `/v1/auth/logout` | No body → 204; revokes this session and its sockets, clears cookie |
| POST | `/v1/auth/password` | `{ current_password, new_password }` → 204. Revokes all sessions, clears cookie and disconnects the account sockets |
| POST | `/v1/auth/logout-others` | 204. Keeps the requesting session and signs out other sessions |
| GET | `/v1/me` | `Account` |
| POST | `/v1/devices/challenge` | `{}` → `Challenge { challenge }` |
| POST | `/v1/devices` | `DeviceRegistration` → `Device` |
| GET | `/v1/devices` | `DeviceList { devices }`, only this account |
| PATCH | `/v1/devices/{id}` | `{ name }` → 204. Renames one device in the signed-in account |
| DELETE | `/v1/devices/{id}` | 204; unknown/foreign ID both unavailable |
| GET | `/health` | `{ "status": "ok" }` |
| GET | `/v1/ws` | WebSocket upgrade |
| POST | `/v1/sync` | Authenticated account-scoped synchronization operations; see `agrippa-protocol/src/sync.rs` |
| POST | `/v1/companion` | `{ device_id, request_id, payload }` → `{ payload }` for a live desktop on the caller's account |
| GET | `/` | Bilingual overview, downloads, registration, account and device management, chat |

Usernames are ASCII-lowercased and must match `[a-z0-9_.-]{3,32}`. Passwords are 12–128 UTF-8 bytes, hashed with Argon2id and random per-password salts. Two password operations globally and one per resolved client IP are permitted; excess work returns 429 rather than queuing unbounded hashes. Both admissions remain held inside the blocking worker even if its HTTP future is cancelled. Signup, login and password change share a 12-attempt/60-second resolved-client-IP budget, including invalid credentials; the bounded map has 10,000 entries and monotonic windows. Users sharing a NAT share this quota; distributed DoS resistance is not claimed.

Session tokens are opaque, cryptographically random 32-byte values encoded as unpadded base64url. Only SHA-256 digests are stored. Sessions expire after seven days. Logout revokes only the presented session; other sessions remain valid. No client-supplied account/owner field is used.

Cookie-authenticated mutations require an `Origin` exactly matching `AGRIPPA_PUBLIC_ORIGIN`. Any supplied mismatched/null Origin is rejected, including for bearer requests and WebSocket upgrades. Native bearer requests with no Origin are allowed. Registration requires a single matching website Origin, rejects bearer authentication and requires same-origin fetch metadata when supplied. Native clients link to the website to create accounts. Device enrollment after sign-in is a separate operation. No CORS policy is enabled.

### Same-account text conversations

Connected desktops share chats by default for the signed-in account. **Settings → Connection → Turn off chat sharing** persists on this computer for that account. Turning it off removes the live key and cancels pending requests. Local-only mode never advertises a key. The directory returns `chat_available` and a temporary `chat_public_key` only for a live host. Clients open a sole available desktop directly and offer a choice when several are available.

Companion v3 uses a temporary P-256 key on each desktop connection and a fresh client P-256 key per request. Keys use uncompressed SEC1 encoding. [HKDF-SHA256](https://www.rfc-editor.org/rfc/rfc5869.html) derives 32 bytes from the ECDH secret with salt `agrippa-companion-v3` and the concatenated host and client public keys as context. AES-256-GCM authenticates the protocol label, direction, device ID and request ID, joined with line feeds. The unpadded base64url request holds the client public key, 12-byte nonce, ciphertext and 16-byte tag. The reply omits the public key and uses an independent nonce. The request and reply plaintext limits are 45,980 and 46,000 bytes.

The account service authenticates the device directory and authorizes requests. Every signed-in session for this account can use an enabled desktop. This design trusts the service to deliver the correct public keys and enforce account membership. The relay sees device identifiers, timing, public keys and lengths. It stores no chat keys or transcripts. Requests time out after 12 seconds. Before returning an answer, the service verifies the caller's session, desktop connection and current sharing generation.

The [Windows and Linux host](../../native/desktop/host/companion.cjs) or [macOS host](../../native/macos/CompanionHost.swift) lists the current account's visible work and text conversations. Clients can list, read, start a text chat or continue a thread. Starting from a work session creates a text copy, preserving the original. The text model receives at most 20 recent complete exchanges from the work session and may receive excerpts of long content. Files, approvals, terminal actions and tool messages are outside the companion protocol. Disconnecting discards the host key. An enabled desktop advertises a new key on reconnect.

### Synchronization

`POST /v1/sync` accepts an authenticated `SyncRequest` signed by a registered device in the same account. Requests include a timestamp and nonce; the server validates the signature and rejects expired or replayed requests. `sync_signing_bytes` in `agrippa-protocol/src/sync.rs` defines the canonical signed representation.

Operations cover session creation, listing, retrieval and leases; snapshot publication and retrieval; bounded encrypted blob storage; event polling; extension publication; and account device-key registration and sharing. The server applies account-scoped limits and stores synchronization data separately from its live WebSocket relay. See `agrippa-central/src/sync.rs` for operation payloads and limits. Synchronization is not arbitrary remote execution.

#### Model transfer authorization

Version 0.3.1 adds a single-use authorization table and two device-signed operations on the existing `POST /v1/sync` route. The application verifies the current password under the same per-IP and Argon2 limits used by sign-in. It checks the device signature before password verification and rechecks the session, key and password hash inside the issuing transaction. Keep TLS and the existing trusted client IP configuration on this route. Never log request bodies.

- `model.authorize` binds a short-lived grant to a source session and a specific pair of signing devices on the same account. Only the SHA-256 digest, bindings and expiration are stored. A newer unconsumed grant for the same pair replaces the previous one.
- `model.consume` requires the receiving device's signature and consumes the matching grant in a single database transaction. Grants expire after 120 seconds. Session and device deletion cascade to outstanding grants.

The device helper keeps both operations outside its general runtime RPC. The desktop receives an opaque local handle for at most 30 seconds. The model package travels over the encrypted peer transport following authorization. A receiving host must explicitly enable `bridge --model-vault` and keep the `model_sync_incoming` event on the private pipe. Only the destination host can confirm that the vault and provider metadata were saved. Transfers use bounded 10 KiB chunks and a 90 second transfer timeout. See [user instructions and constraints](../../docs/model-sync.md).

Run `cargo build --locked -p agrippa-device -p agrippa-central` followed by `node scripts/test-agrippa-model-sync.cjs` for a local round trip with synthetic credentials. The [client suite](../../scripts/check-agrippa-clients.sh) also runs browser interaction checks and a Swift peer on macOS.

#### Archive grants

Archive grants use [X-Wing HPKE](https://cryptography.io/en/50.0.1/hazmat/primitives/hpke/) with ML-KEM-768 and X25519, HKDF-SHA256 and AES-256-GCM. The device signs each grant with its Ed25519 archive signing key. Central pins the upgrade to the previous public key and existing signing key. It serves only verified v2 grants. The `key.envelopes` operation returns at most 20 grants per page. Supply the returned `next` pair as `after` until `next` is null.

Old clients cannot enroll with the upgraded service; back up keys and coordinate service and client upgrades.

### Device registration

1. Authenticate and POST `{}` to `/v1/devices/challenge`.
2. Populate `DeviceRegistration` with a canonical UUID, name, platform, identity public key and challenge.
3. Sign **exactly** `registration_message(account.id, &registration)` using the protocol `Identity` and set `proof`.
4. POST the registration with the same session.

Challenges last 60 seconds, bind to both account and session, and are consumed on a proof attempt, successful or not. Issuing a new challenge replaces that session's previous one. Each account has at most 32 registered devices. Name/platform limits are 128/64 bytes. Updating an existing ID requires the same account, same key, and a fresh proof. Immutable ID/key ownership claims survive deletion: another account or key cannot appropriate a revoked UUID. The original owner/key may explicitly register it again with a fresh challenge.

## WebSocket contract

1. Server sends `ServerFrame::Challenge { challenge }`.
2. Within 10 seconds, client sends `ClientFrame::Auth { token, device_id, proof }`. Sign **exactly** `websocket_message(device_id, challenge)`. The session and registered device must belong to the same account.
3. Server sends `Ready { account, device_id, stun_urls, desktop_protocol }`, then account-only `Presence { devices }`. Protocol 2 supports hybrid sync and account-based chat sharing. When the field is missing or below 2, the desktop helper reports `upgrade_required: true` and keeps sign-in, device listing and ping available. It pauses sync and chat sharing until it reconnects to a compatible server.
4. `Signal` and `Relay` are delivered only to an online device belonging to that account. The server supplies `from`; incoming owner/from fields are never authoritative. Offline, nonexistent and foreign targets get the identical `Error { code: "unavailable", message: "Device unavailable" }`. There is no offline queue.
5. `Relay.envelope` is opaque: the central neither decrypts nor validates peer payload content.

The shared `MAX_WIRE_BYTES` cap applies to text, fragmented messages, binary frames and forwarded serialized frames. Only JSON text application messages are accepted. Three invalid application frames disconnect a socket. There is a 200-frame/10-second per-socket limit, a 32-frame bounded outbound queue, a 2-second send deadline, and a 1024-socket admission cap. A slow/full receiver is disconnected, never buffered without limit. Server heartbeat interval is 20 seconds; send `ClientFrame::Heartbeat` or other valid application traffic at least every 60 seconds. WebSocket ping/pong alone does not extend application liveness.

Logout, device deletion, session expiration and replacement connections close the affected socket. Connection generations prevent old cleanup tasks from deleting a newly reconnected device. Online state is memory-only; device metadata, password hashes, session digests and ID claims persist in SQLite.

## Website security

`/app.js`, `/chat.js`, `/companion.js`, `/style.css` and the two images are first-party resources under a same-origin content security policy. Browser authentication responses omit the bearer token. JavaScript can display the account and expiry while the browser handles the HttpOnly cookie. The client renders user content as text. Application responses set `Cache-Control: no-store`, `nosniff`, `no-referrer` and frame protections.

## Verification

```sh
cargo check --locked -p agrippa-central
cargo test --locked -p agrippa-central
cargo clippy --locked -p agrippa-central --all-targets -- -D warnings
```

Integration tests run real HTTP/WebSocket handlers on ephemeral loopback ports with temporary databases. Coverage includes account isolation, trusted sender assignment, same-account signals/opaque relays, generic foreign/offline errors, Argon2 salts, digest-only storage, private filesystem modes, cookie CSRF, session/challenge binding and expiry, registration/signature and challenge replay rejection, immutable device ID claims, device caps, logout/device revocation, stale-connection cleanup, WebSocket challenge replay and authentication deadline, frame size/format rejection, rate limiting, CSP and persistence.

Run one central process per SQLite database because online routing is process-local. This release supports changing a known password. It has no forgotten-password recovery or TURN server. Live requests need an online desktop with sharing enabled. The synchronization API is separate and persists bounded encrypted data.

HTTPS, browser cookies, device interoperability, high-load operation, prolonged idle and cross-network connectivity require separate environment-specific validation.
