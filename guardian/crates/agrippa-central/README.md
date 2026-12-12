# Agrippa central

Independent account-scoped directory, device proof verifier, and opaque WebSocket relay. Its only wire/crypto contract is `agrippa-protocol`. It does not use GAP, the Guardian harness, or any existing UI.

## Run and configuration

From the Guardian workspace, run `AGRIPPA_DATABASE=.agrippa/agrippa.sqlite3 cargo run --locked -p agrippa-central` to create a dedicated private state directory. If no database override is supplied, run the binary from a dedicated 0700 working directory: its default is the local `agrippa.sqlite3`.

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

All types below come directly from `agrippa-protocol`. Errors are JSON `{ "error": "code", "message": "description" }`; common statuses are 400, 401, 403, 404, 409 and 429. Mutation endpoints accept JSON where indicated. Bearer tokens are the native authentication mechanism; the cookie is an alternative for the independent website.

| Method | Path | Body / response |
| --- | --- | --- |
| POST | `/v1/auth/register` | `Credentials` → `AuthResponse { account, token, expires_at_ms }` + session cookie |
| POST | `/v1/auth/login` | `Credentials` → `AuthResponse` + session cookie |
| POST | `/v1/auth/logout` | No body → 204; revokes this session and its sockets, clears cookie |
| GET | `/v1/me` | `Account` |
| POST | `/v1/devices/challenge` | `{}` → `Challenge { challenge }` |
| POST | `/v1/devices` | `DeviceRegistration` → `Device` |
| GET | `/v1/devices` | `DeviceList { devices }`, only this account |
| DELETE | `/v1/devices/{id}` | 204; unknown/foreign ID both unavailable |
| GET | `/health` | `{ "status": "ok" }` |
| GET | `/v1/ws` | WebSocket upgrade |
| POST | `/v1/sync` | Authenticated account-scoped synchronization operations; see `agrippa-protocol/src/sync.rs` |
| GET | `/` | Independent login/register/logout and device-list page |

Usernames are ASCII-lowercased and must match `[a-z0-9_.-]{3,32}`. Passwords are 12–128 UTF-8 bytes, hashed with Argon2id and random per-password salts. Two password operations globally and one per resolved client IP are permitted; excess work returns 429 rather than queuing unbounded hashes. Both admissions remain held inside the blocking worker even if its HTTP future is cancelled. Register/login share a 12-attempt/60-second resolved-client-IP budget, including invalid credentials; the bounded map has 10,000 entries and monotonic windows. Users sharing a NAT share this quota; distributed DoS resistance is not claimed.

Session tokens are opaque, cryptographically random 32-byte values encoded as unpadded base64url. Only SHA-256 digests are stored. Sessions expire after seven days. Logout revokes only the presented session; other sessions remain valid. No client-supplied account/owner field is used.

Cookie-authenticated mutations require an `Origin` exactly matching `AGRIPPA_PUBLIC_ORIGIN`. Any supplied mismatched/null Origin is rejected, including for bearer requests and WebSocket upgrades. Native bearer requests with no Origin are allowed. Browser login/register requests are also subject to Origin checking, preventing login CSRF. No CORS policy is enabled.

### Synchronization

`POST /v1/sync` accepts an authenticated `SyncRequest` signed by a registered device in the same account. Requests include a timestamp and nonce; the server validates the signature and rejects expired or replayed requests. Unexpired replay records are retained subject to a per-device nonce quota; requests exceeding that quota are rejected. `sync_signing_bytes` in `agrippa-protocol/src/sync.rs` defines the canonical signed representation.

Operations cover session creation, listing, retrieval and leases; snapshot publication and retrieval; bounded encrypted blob storage; event polling; extension publication; and account device-key registration and sharing. The server applies account-scoped limits and stores synchronization data separately from its live WebSocket relay. See `agrippa-central/src/sync.rs` for operation payloads and limits. Synchronization is not arbitrary remote execution.

### Device registration

1. Authenticate and POST `{}` to `/v1/devices/challenge`.
2. Populate `DeviceRegistration` with a canonical UUID, name, platform, identity public key and challenge.
3. Sign **exactly** `registration_message(account.id, &registration)` using the protocol `Identity` and set `proof`.
4. POST the registration with the same session.

Challenges last 60 seconds, bind to both account and session, and are consumed on a proof attempt, successful or not. Issuing a new challenge replaces that session's previous one. Each account has at most 32 registered devices. Name/platform limits are 128/64 bytes. Updating an existing ID requires the same account, same key, and a fresh proof. Immutable ID/key ownership claims survive deletion: another account or key cannot appropriate a revoked UUID. The original owner/key may explicitly register it again with a fresh challenge.

## WebSocket contract

1. Server sends `ServerFrame::Challenge { challenge }`.
2. Within 10 seconds, client sends `ClientFrame::Auth { token, device_id, proof }`. Sign **exactly** `websocket_message(device_id, challenge)`. The session and registered device must belong to the same account.
3. Server sends `Ready { account, device_id, stun_urls }`, then account-only `Presence { devices }`.
4. `Signal` and `Relay` are delivered only to an online device belonging to that account. The server supplies `from`; incoming owner/from fields are never authoritative. Offline, nonexistent and foreign targets get the identical `Error { code: "unavailable", message: "Device unavailable" }`. There is no offline queue.
5. `Relay.envelope` is opaque: the central neither decrypts nor validates peer payload content.

The shared `MAX_WIRE_BYTES` cap applies to text, fragmented messages, binary frames and forwarded serialized frames. Only JSON text application messages are accepted. Three invalid application frames disconnect a socket. There is a 200-frame/10-second per-socket limit, a 32-frame bounded outbound queue, a 2-second send deadline, and a 1024-socket admission cap. A slow/full receiver is disconnected, never buffered without limit. Server heartbeat interval is 20 seconds; send `ClientFrame::Heartbeat` or other valid application traffic at least every 60 seconds. WebSocket ping/pong alone does not extend application liveness.

Logout, device deletion, session expiration and replacement connections close the affected socket. Connection generations prevent old cleanup tasks from deleting a newly reconnected device. Online state is memory-only; device metadata, password hashes, session digests and ID claims persist in SQLite.

## Website security

`/app.js` and `/style.css` are external resources under a restrictive CSP without inline script/style or third-party assets. Authentication responses are not parsed by browser JavaScript: the browser uses only its HttpOnly cookie. Tokens are never placed in localStorage, DOM, URLs or logs. User-controlled device fields are rendered with `textContent`, not HTML. All responses use `Cache-Control: no-store`, `nosniff`, `no-referrer`, and frame embedding protection.

## Verification

```sh
cargo check --locked -p agrippa-central
cargo test --locked -p agrippa-central
cargo clippy --locked -p agrippa-central --all-targets -- -D warnings
```

Integration tests run real HTTP/WebSocket handlers on ephemeral loopback ports with temporary databases. Coverage includes account isolation, trusted sender assignment, same-account signals/opaque relays, generic foreign/offline errors, Argon2 salts, digest-only storage, private filesystem modes, cookie CSRF, session/challenge binding and expiry, registration/signature and challenge replay rejection, immutable device ID claims, device caps, logout/device revocation, stale-connection cleanup, WebSocket challenge replay and authentication deadline, frame size/format rejection, rate limiting, CSP and persistence.

Not a claim of production validation: public TLS/proxy/browser-cookie behavior, real STUN/WebRTC connectivity, prolonged idle/heartbeat and slow-consumer load tests, and multi-process/high-load operation need separate environment-specific verification. Run one central process per SQLite database; online routing is process-local. No account recovery, password reset or TURN server is provided. Live WebSocket signaling and relay have no offline queue; the separate synchronization API persists bounded encrypted data.
