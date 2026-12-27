package central

import (
	"database/sql"
	"encoding/json"
	"errors"

	"agrippa/internal/agrippajson"
	"agrippa/internal/agrippasignature"
)

const (
	mlkem768Bytes      = 1184
	xwingPublicBytes   = mlkem768Bytes + 32
	wrappedKeyBytes    = 1168
	keySuite           = "XWing-HKDF-SHA256-AES256GCM"
	maxShares          = 4_096
	maxRecipientShares = 128
	grantsPerPage      = 20
)

type keyRegistration struct {
	PublicKey  string  `json:"public_key"`
	ArchiveKey string  `json:"archive_signing_key"`
	Previous   *string `json:"previous_public_key"`
}

type keyShareInput struct {
	To       string          `json:"to"`
	KeyID    string          `json:"key_id"`
	Envelope json.RawMessage `json:"envelope"`
}

type keyEnvelope struct {
	From       string `json:"from"`
	To         string `json:"to"`
	KeyID      string `json:"key_id"`
	Version    uint8  `json:"version"`
	Suite      string `json:"suite"`
	Legacy     bool   `json:"legacy"`
	Ciphertext string `json:"ciphertext"`
	Signature  string `json:"signature"`
}

type keyPageInput struct {
	After []string `json:"after"`
}

func allZero(data []byte) bool {
	for _, b := range data {
		if b != 0 {
			return false
		}
	}
	return true
}

func hybridPublicKey(value string) bool {
	data, valid := decodeStandard(value, xwingPublicBytes)
	return valid && !allZero(data[:mlkem768Bytes]) && !allZero(data[mlkem768Bytes:])
}

func registerKey(tx *sql.Tx, owner, device string, input json.RawMessage) (any, error) {
	key, err := payload[keyRegistration](input, "public_key", "archive_signing_key")
	if err != nil {
		return nil, err
	}
	if !hybridPublicKey(key.PublicKey) {
		return nil, bad("Invalid hybrid encryption key")
	}
	archiveBytes, ok := decodeStandard(key.ArchiveKey, 32)
	if !ok || allZero(archiveBytes) {
		return nil, bad("Invalid archive signing key")
	}
	if key.Previous != nil {
		previous, ok := decodeStandard(*key.Previous, 32)
		if !ok || allZero(previous) {
			return nil, bad("Invalid previous encryption key")
		}
	}
	var public string
	var archive, previous *string
	err = tx.QueryRow("SELECT public_key,archive_signing_key,previous_public_key FROM sync_keys WHERE account_id=?1 AND device_id=?2", owner, device).
		Scan(&public, &archive, &previous)
	output := fields{"device_id": device, "public_key": key.PublicKey, "archive_signing_key": key.ArchiveKey}
	switch {
	case err == nil:
		if archive != nil && *archive != key.ArchiveKey {
			return nil, conflict("Archive signing key already registered")
		}
		if public == key.PublicKey {
			if key.Previous != nil && !sameString(key.Previous, previous) {
				return nil, conflict("Previous encryption key mismatch")
			}
			return output, nil
		}
		if !sameString(key.Previous, &public) {
			return nil, conflict("Encryption key already registered")
		}
		err = execute(tx, "UPDATE sync_keys SET public_key=?1,archive_signing_key=?2,previous_public_key=?3 WHERE account_id=?4 AND device_id=?5",
			key.PublicKey, key.ArchiveKey, key.Previous, owner, device)
	case errors.Is(err, sql.ErrNoRows):
		err = execute(tx, "INSERT INTO sync_keys(device_id,account_id,public_key,archive_signing_key,previous_public_key) VALUES(?1,?2,?3,?4,?5)",
			device, owner, key.PublicKey, key.ArchiveKey, key.Previous)
	}
	if err != nil {
		return nil, err
	}
	return output, event(tx, owner, "key.register", device, nil)
}

func listKeys(tx *sql.Tx, owner string) (any, error) {
	rows, err := tx.Query("SELECT d.id,k.public_key,d.public_key,k.archive_signing_key FROM devices d JOIN sync_keys k ON k.device_id=d.id AND k.account_id=d.account_id WHERE d.account_id=?1 ORDER BY d.id", owner)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []fields{}
	for rows.Next() {
		var device, public, signing string
		var archive *string
		if err := rows.Scan(&device, &public, &signing, &archive); err != nil {
			return nil, err
		}
		result = append(result, fields{"device_id": device, "public_key": public, "signing_key": signing, "archive_signing_key": archive})
	}
	return fields{"keys": result}, rows.Err()
}

func hybridArchiveKey(tx *sql.Tx, owner, device string) (string, error) {
	var public string
	var archive *string
	err := tx.QueryRow("SELECT public_key,archive_signing_key FROM sync_keys WHERE account_id=?1 AND device_id=?2", owner, device).Scan(&public, &archive)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	if err == nil && archive != nil && hybridPublicKey(public) {
		return *archive, nil
	}
	return "", conflict("Device needs a hybrid encryption key")
}

func verifiedEnvelope(tx *sql.Tx, owner, sender string, share keyShareInput) (*keyEnvelope, error) {
	envelope, err := payload[keyEnvelope](share.Envelope, "version", "suite", "from", "to", "key_id", "legacy", "ciphertext", "signature")
	if err != nil {
		return nil, err
	}
	if err := hash(share.KeyID); err != nil {
		return nil, err
	}
	if envelope.Version != 2 || envelope.Suite != keySuite || envelope.From != sender ||
		envelope.To != share.To || envelope.KeyID != share.KeyID {
		return nil, bad("Invalid key envelope metadata")
	}
	if _, ok := decodeStandard(envelope.Ciphertext, wrappedKeyBytes); !ok {
		return nil, bad("Invalid key ciphertext")
	}
	if _, ok := decodeStandard(envelope.Signature, 64); !ok {
		return nil, bad("Invalid key envelope signature")
	}
	if _, err := readDevice(tx, owner, share.To); err != nil {
		return nil, absent()
	}
	if _, err := hybridArchiveKey(tx, owner, share.To); err != nil {
		return nil, err
	}
	senderKey, err := hybridArchiveKey(tx, owner, sender)
	if err != nil {
		return nil, err
	}
	signed := fields{"version": envelope.Version, "suite": envelope.Suite, "from": sender,
		"to": share.To, "key_id": share.KeyID, "legacy": envelope.Legacy, "ciphertext": envelope.Ciphertext}
	unsigned, err := agrippajson.Marshal(signed)
	if err != nil {
		return nil, err
	}
	if !agrippasignature.Verify(senderKey, unsigned, envelope.Signature) {
		return nil, invalidProof()
	}
	return &envelope, nil
}

func shareKey(tx *sql.Tx, owner, sender string, input json.RawMessage) (any, error) {
	share, err := payload[keyShareInput](input, "to", "key_id", "envelope")
	if err != nil {
		return nil, err
	}
	envelope, err := verifiedEnvelope(tx, owner, sender, share)
	if err != nil {
		return nil, err
	}
	var scoped bool
	if err := tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM sync_sessions WHERE account_id=?1 AND scope_key=?2)
		OR EXISTS(SELECT 1 FROM sync_session_grants WHERE account_id=?1 AND key_id=?2 AND pending_epoch IS NULL)`,
		owner, share.KeyID).Scan(&scoped); err != nil {
		return nil, err
	}
	if scoped {
		return nil, conflict("Session keys cannot be shared as account archive keys")
	}
	serialized, err := agrippajson.Marshal(envelope)
	if err != nil {
		return nil, err
	}
	var oldVersion int
	var oldLegacy *bool
	err = tx.QueryRow("SELECT version, CASE WHEN version=2 THEN json_extract(envelope,'$.legacy') END FROM sync_shares WHERE account_id=?1 AND sender=?2 AND recipient=?3 AND key_id=?4",
		owner, sender, share.To, share.KeyID).Scan(&oldVersion, &oldLegacy)
	output := fields{"stored": true}
	switch {
	case err == nil && oldVersion == 2 && oldLegacy != nil && *oldLegacy == envelope.Legacy:
		return output, nil
	case err == nil && oldVersion == 1:
	case err == nil:
		return nil, conflict("Key envelope collision")
	case errors.Is(err, sql.ErrNoRows):
		if err := limitCount(tx, maxShares, "SELECT count(*) FROM sync_shares WHERE account_id=?1", owner); err != nil {
			return nil, err
		}
	default:
		return nil, err
	}
	var stored int
	if err := tx.QueryRow("SELECT count(*) FROM sync_shares WHERE account_id=?1 AND recipient=?2 AND version=2", owner, share.To).Scan(&stored); err != nil {
		return nil, err
	}
	if stored >= maxRecipientShares {
		return nil, conflict("Recipient envelope quota reached")
	}
	if err := execute(tx, "INSERT INTO sync_shares(account_id,sender,recipient,key_id,envelope,version) VALUES(?1,?2,?3,?4,?5,2) ON CONFLICT(account_id,sender,recipient,key_id) DO UPDATE SET envelope=excluded.envelope,version=2",
		owner, sender, share.To, share.KeyID, string(serialized)); err != nil {
		return nil, err
	}
	return output, event(tx, owner, "key.share", share.To, &share.KeyID)
}

func keyPage(tx *sql.Tx, owner, device string, input json.RawMessage) (any, error) {
	value, err := payload[keyPageInput](input)
	if err != nil {
		return nil, err
	}
	var sender, keyID string
	if value.After != nil {
		if len(value.After) != 2 {
			return nil, bad("Invalid sync payload")
		}
		sender, keyID = value.After[0], value.After[1]
		if err := identifier(sender); err != nil {
			return nil, err
		}
		if err := hash(keyID); err != nil {
			return nil, err
		}
	}
	rows, err := tx.Query("SELECT sender,key_id,envelope FROM sync_shares WHERE account_id=?1 AND recipient=?2 AND version=2 AND (sender,key_id)>(?3,?4) ORDER BY sender,key_id LIMIT ?5",
		owner, device, sender, keyID, grantsPerPage+1)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []fields{}
	var next []string
	for rows.Next() {
		if len(result) == grantsPerPage {
			next = []string{sender, keyID}
			break
		}
		var stored string
		if err := rows.Scan(&sender, &keyID, &stored); err != nil {
			return nil, err
		}
		raw := json.RawMessage(stored)
		if !json.Valid(raw) {
			return nil, errors.New("invalid stored envelope")
		}
		result = append(result, fields{"from": sender, "to": device, "key_id": keyID, "envelope": raw})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	page := fields{"envelopes": result, "next": next}
	wire, err := agrippajson.Marshal(page)
	if err != nil {
		return nil, err
	}
	if len(wire) > 48*1024 {
		return nil, conflict("Too many key envelopes to return")
	}
	return page, nil
}

func authorizeModel(tx *sql.Tx, session session, sender string, input json.RawMessage, verifiedHash string, now int64) (any, error) {
	type body struct {
		Recipient string `json:"recipient"`
		Password  string `json:"password"`
	}
	value, err := payload[body](input, "recipient", "password")
	if err != nil {
		return nil, err
	}
	if err := identifier(value.Recipient); err != nil {
		return nil, err
	}
	if value.Recipient == sender {
		return nil, conflict("Choose a different computer")
	}
	owner := session.account.ID
	if _, err := readDevice(tx, owner, value.Recipient); err != nil {
		return nil, err
	}
	var hashStillCurrent bool
	err = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM accounts WHERE id=?1 AND password_hash=?2)", owner, verifiedHash).Scan(&hashStillCurrent)
	if err != nil {
		return nil, err
	}
	if !hashStillCurrent {
		return nil, unauthorized()
	}
	if err := execute(tx, "DELETE FROM model_sync_grants WHERE expires_at_ms<=?1", now); err != nil {
		return nil, err
	}
	grant := randomSecret()
	err = execute(tx, "INSERT INTO model_sync_grants(digest,session_digest,sender,recipient,expires_at_ms) VALUES(?1,?2,?3,?4,?5) ON CONFLICT(sender,recipient) DO UPDATE SET digest=excluded.digest,session_digest=excluded.session_digest, expires_at_ms=excluded.expires_at_ms",
		digest(grant), session.digest, sender, value.Recipient, now+120_000)
	return fields{"grant": grant}, err
}

func consumeModel(tx *sql.Tx, owner, recipient string, input json.RawMessage, now int64) (any, error) {
	type body struct {
		Sender string `json:"sender"`
		Grant  string `json:"grant"`
	}
	value, err := payload[body](input, "sender", "grant")
	if err != nil {
		return nil, err
	}
	if err := identifier(value.Sender); err != nil {
		return nil, err
	}
	if value.Sender == recipient || len(value.Grant) != 43 {
		return nil, absent()
	}
	err = executeOne(tx, absent(), "DELETE FROM model_sync_grants WHERE digest=?1 AND sender=?2 AND recipient=?3 AND expires_at_ms>?4 AND session_digest IN (SELECT digest FROM sessions WHERE account_id=?5 AND expires_at_ms>?4)",
		digest(value.Grant), value.Sender, recipient, now, owner)
	return fields{"accepted": true}, err
}
