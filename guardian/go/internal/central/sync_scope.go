package central

import (
	"database/sql"
	"encoding/json"
	"math"
	"slices"

	"agrippa/internal/agrippajson"
)

// A single round trip maintains a group of conversations, even when the
// network is slow. A stale entry cannot renew or invalidate its neighbors.
func renewSessionLeases(tx *sql.Tx, account, device string, input json.RawMessage, now int64) (any, error) {
	value, err := payload[struct {
		Leases map[string]uint64 `json:"leases"`
	}](input, "leases")
	if err != nil || len(value.Leases) == 0 || len(value.Leases) > 32 {
		return nil, bad("Invalid lease batch")
	}
	renewed := make(map[string]uint64)
	for id, epoch := range value.Leases {
		if identifier(id) != nil || epoch == 0 || epoch > math.MaxInt64 {
			return nil, bad("Invalid lease")
		}
		result, err := tx.Exec(`UPDATE sync_sessions SET lease_expires_at_ms=?1
			WHERE account_id=?2 AND session_id=?3 AND owner_device=?4 AND epoch=?5
			AND lease_expires_at_ms>?6 AND members IS NOT NULL`, now+leaseMS, account, id, device, epoch, now)
		if err != nil {
			return nil, err
		}
		count, err := result.RowsAffected()
		if err != nil {
			return nil, err
		}
		if count == 1 {
			renewed[id] = epoch
		}
	}
	return fields{"renewed": renewed}, nil
}

type sessionGrantInput struct {
	SessionID string `json:"session_id"`
	Epoch     uint64 `json:"epoch"`
	keyShareInput
}

// Stage each envelope in its own bounded request. The recipient can read it
// only after the same owner publishes the matching snapshot and membership.
func grantSession(tx *sql.Tx, account, device string, input json.RawMessage, now int64) (any, error) {
	g, err := payload[sessionGrantInput](input, "session_id", "epoch", "to", "key_id", "envelope")
	if err != nil {
		return nil, err
	}
	if identifier(g.SessionID) != nil || g.To == device {
		return nil, bad("Invalid session grant")
	}
	m, err := metadata(tx, account, device, g.SessionID, now)
	if err != nil {
		return nil, err
	}
	if err := m.owned(device, g.Epoch, now); err != nil {
		return nil, err
	}
	envelope, err := verifiedEnvelope(tx, account, device, g.keyShareInput)
	if err != nil {
		return nil, err
	}
	if envelope.Legacy {
		return nil, bad("Session grants require a current key")
	}
	encoded, err := agrippajson.Marshal(envelope)
	if err != nil {
		return nil, err
	}
	// Only one proposed key can become the next head. Discard abandoned
	// proposals so failed reconfiguration attempts cannot consume the quota.
	if err := execute(tx, `DELETE FROM sync_session_grants WHERE account_id=?1 AND session_id=?2
		AND pending_epoch IS NOT NULL AND (pending_epoch<>?3 OR key_id<>?4)`, account, g.SessionID, g.Epoch, g.KeyID); err != nil {
		return nil, err
	}
	if err := limitCount(tx, maxShares, `SELECT count(*) FROM sync_session_grants
		WHERE account_id=?1 AND NOT (session_id=?2 AND recipient=?3 AND key_id=?4)`, account, g.SessionID, g.To, g.KeyID); err != nil {
		return nil, err
	}
	err = execute(tx, `INSERT INTO sync_session_grants(account_id,session_id,recipient,key_id,envelope,pending_epoch)
		VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(account_id,session_id,recipient,key_id) DO NOTHING`,
		account, g.SessionID, g.To, g.KeyID, string(encoded), g.Epoch)
	return fields{"stored": true}, err
}

func publishScope(tx *sql.Tx, account, device string, m sessionMetadata, value publishSessionInput) error {
	members := value.Members
	if members == nil {
		members = m.Members
	}
	if len(members) > 32 || !slices.Contains(members, device) {
		return bad("Invalid session membership")
	}
	slices.Sort(members)
	if len(slices.Compact(members)) != len(members) {
		return bad("Duplicate session member")
	}
	var manifest map[string]json.RawMessage
	var keyID string
	if json.Unmarshal(value.Manifest, &manifest) != nil || json.Unmarshal(manifest["key_id"], &keyID) != nil || hash(keyID) != nil {
		return bad("Missing session key")
	}
	if m.scopeKey != nil && *m.scopeKey == keyID && slices.Equal(members, m.Members) {
		return nil
	}
	// A removed device can retain old keys. Never authorize a changed set of
	// recipients under any existing account or snapshot key.
	var used bool
	if err := tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM sync_manifests WHERE account_id=?1 AND json_extract(manifest,'$.key_id')=?2)
		OR EXISTS(SELECT 1 FROM sync_shares WHERE account_id=?1 AND key_id=?2)`, account, keyID).Scan(&used); err != nil {
		return err
	}
	if used {
		return conflict("Changing session members requires a new key")
	}
	for _, peer := range members {
		if peer == device {
			continue
		}
		// A staged grant refers to a registered device in this account. Device
		// removal deletes grants, including any still awaiting publication.
		if err := executeOne(tx, conflict("Missing session grant"), `UPDATE sync_session_grants SET pending_epoch=NULL
			WHERE account_id=?1 AND session_id=?2 AND recipient=?3 AND key_id=?4 AND pending_epoch=?5`,
			account, m.SessionID, peer, keyID, m.Epoch); err != nil {
			return err
		}
	}
	encoded, err := json.Marshal(members)
	if err != nil {
		return err
	}
	return execute(tx, "UPDATE sync_sessions SET members=?1,scope_key=?2 WHERE account_id=?3 AND session_id=?4",
		string(encoded), keyID, account, m.SessionID)
}
