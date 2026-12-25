PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
            CREATE TABLE IF NOT EXISTS accounts (
                id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS sessions (
                digest TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                expires_at_ms INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS sessions_account ON sessions(account_id);
            CREATE TABLE IF NOT EXISTS challenges (
                challenge TEXT PRIMARY KEY, session_digest TEXT NOT NULL REFERENCES sessions(digest) ON DELETE CASCADE,
                account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, expires_at_ms INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS devices (
                id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                name TEXT NOT NULL, platform TEXT NOT NULL, public_key TEXT NOT NULL, last_seen_ms INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS devices_account ON devices(account_id);
            CREATE TABLE IF NOT EXISTS device_claims (
                id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                public_key TEXT NOT NULL
            );
            INSERT OR IGNORE INTO device_claims(id,account_id,public_key) SELECT id,account_id,public_key FROM devices;
CREATE TABLE IF NOT EXISTS model_sync_grants (
        digest TEXT PRIMARY KEY,
        session_digest TEXT NOT NULL REFERENCES sessions(digest) ON DELETE CASCADE,
        sender TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
        recipient TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
        expires_at_ms INTEGER NOT NULL,
        UNIQUE(sender,recipient), CHECK(sender<>recipient)
    );
    CREATE INDEX IF NOT EXISTS model_sync_expiry ON model_sync_grants(expires_at_ms);
CREATE TABLE IF NOT EXISTS sync_nonces (account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, device_id TEXT NOT NULL, nonce TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(account_id,device_id,nonce));
    CREATE INDEX IF NOT EXISTS sync_nonces_expiry ON sync_nonces(expires);
    CREATE TABLE IF NOT EXISTS sync_sessions (account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, session_id TEXT NOT NULL, workspace_id TEXT NOT NULL, executor TEXT NOT NULL, runtime_version TEXT NOT NULL, owner_device TEXT, epoch INTEGER NOT NULL DEFAULT 0, lease_expires_at_ms INTEGER NOT NULL DEFAULT 0, revision TEXT, PRIMARY KEY(account_id,session_id));
    CREATE TABLE IF NOT EXISTS sync_blobs (account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, id TEXT NOT NULL, data BLOB NOT NULL, PRIMARY KEY(account_id,id));
    CREATE TABLE IF NOT EXISTS sync_manifests (account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, domain TEXT NOT NULL, entity_id TEXT NOT NULL, revision TEXT NOT NULL, manifest TEXT NOT NULL, blocks TEXT NOT NULL, PRIMARY KEY(account_id,domain,entity_id,revision));
    CREATE TABLE IF NOT EXISTS sync_extension_heads (account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE, revision TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sync_events (cursor INTEGER NOT NULL, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, kind TEXT NOT NULL, entity_id TEXT NOT NULL, revision TEXT, PRIMARY KEY(account_id,cursor));
    CREATE INDEX IF NOT EXISTS sync_events_account ON sync_events(account_id,cursor);
    CREATE TABLE IF NOT EXISTS sync_keys (device_id TEXT PRIMARY KEY REFERENCES device_claims(id) ON DELETE CASCADE, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, public_key TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sync_shares (account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, sender TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE, recipient TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE, key_id TEXT NOT NULL, envelope TEXT NOT NULL, PRIMARY KEY(account_id,sender,recipient,key_id));
