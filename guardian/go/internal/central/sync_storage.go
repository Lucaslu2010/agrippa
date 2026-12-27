package central

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"math"

	"agrippa/internal/agrippajson"
)

func saveManifest(tx *sql.Tx, owner, domain, id string, value manifestInput) error {
	if err := hash(value.Revision); err != nil {
		return err
	}
	manifest := value.Manifest
	if len(manifest) == 0 || manifest[0] != '{' {
		return bad("Expected encrypted JSON object")
	}
	if len(manifest) > manifestBytes {
		return bad("Encrypted object too large")
	}
	if len(value.Blocks) > maxBlocks {
		return bad("Too many blocks")
	}
	for _, id := range value.Blocks {
		if err := hash(id); err != nil {
			return err
		}
		var exists bool
		if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM sync_blobs WHERE account_id=?1 AND id=?2)", owner, id).Scan(&exists); err != nil {
			return err
		}
		if !exists {
			return conflict("Referenced blob unavailable")
		}
	}
	blocks, err := agrippajson.Marshal(value.Blocks)
	if err != nil {
		return err
	}
	var exists bool
	err = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM sync_manifests WHERE account_id=?1 AND domain=?2 AND entity_id=?3 AND revision=?4)",
		owner, domain, id, value.Revision).Scan(&exists)
	if err != nil {
		return err
	}
	if exists {
		return conflict("Revision already published")
	}
	if err := limitCount(tx, maxManifests, "SELECT count(*) FROM sync_manifests WHERE account_id=?1", owner); err != nil {
		return err
	}
	var used int
	if err := tx.QueryRow("SELECT coalesce(sum(length(CAST(manifest AS BLOB))+length(CAST(blocks AS BLOB))),0) FROM sync_manifests WHERE account_id=?1", owner).Scan(&used); err != nil {
		return err
	}
	if used+len(manifest)+len(blocks) > manifestQuota {
		return conflict("Manifest quota reached")
	}
	return execute(tx, "INSERT INTO sync_manifests(account_id,domain,entity_id,revision,manifest,blocks) VALUES(?1,?2,?3,?4,?5,?6)",
		owner, domain, id, value.Revision, string(manifest), string(blocks))
}

func readManifest(tx *sql.Tx, owner, domain, id, rev, device string) (any, error) {
	var manifest, blocks string
	var grant *string
	err := tx.QueryRow(`SELECT m.manifest,m.blocks,g.envelope FROM sync_manifests m
		LEFT JOIN sync_session_grants g ON m.domain='session' AND m.account_id=g.account_id
		AND m.entity_id=g.session_id AND g.recipient=?5 AND g.pending_epoch IS NULL
		AND g.key_id=json_extract(m.manifest,'$.key_id')
		WHERE m.account_id=?1 AND m.domain=?2 AND m.entity_id=?3 AND m.revision=?4`, owner, domain, id, rev, device).
		Scan(&manifest, &blocks, &grant)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, absent()
	}
	if err != nil {
		return nil, err
	}
	if !json.Valid([]byte(manifest)) || !json.Valid([]byte(blocks)) {
		return nil, errors.New("invalid stored manifest")
	}
	result := fields{"revision": rev, "manifest": json.RawMessage(manifest), "blocks": json.RawMessage(blocks)}
	if grant != nil {
		result["grant"] = json.RawMessage(*grant)
	}
	return result, nil
}

func putBlob(tx *sql.Tx, owner string, input json.RawMessage) (any, error) {
	value, err := payload[blobInput](input, "id", "data")
	if err != nil {
		return nil, err
	}
	if err := hash(value.ID); err != nil {
		return nil, err
	}
	if len(value.Data) > standard64.EncodedLen(blobBytes) {
		return nil, bad("Blob too large")
	}
	ciphertext, err := standard64.DecodeString(value.Data)
	if err != nil {
		return nil, bad("Invalid base64")
	}
	if len(ciphertext) == 0 || len(ciphertext) > blobBytes || standard64.EncodeToString(ciphertext) != value.Data {
		return nil, bad("Invalid ciphertext")
	}
	var old []byte
	err = tx.QueryRow("SELECT data FROM sync_blobs WHERE account_id=?1 AND id=?2", owner, value.ID).Scan(&old)
	if err == nil {
		if !bytes.Equal(old, ciphertext) {
			return nil, conflict("Blob collision")
		}
		return fields{"id": value.ID, "stored": false}, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	if err := limitCount(tx, maxBlobs, "SELECT count(*) FROM sync_blobs WHERE account_id=?1", owner); err != nil {
		return nil, err
	}
	var used int
	if err := tx.QueryRow("SELECT coalesce(sum(length(data)),0) FROM sync_blobs WHERE account_id=?1", owner).Scan(&used); err != nil {
		return nil, err
	}
	if used+len(ciphertext) > blobQuota {
		return nil, conflict("Blob quota reached")
	}
	err = execute(tx, "INSERT INTO sync_blobs(account_id,id,data) VALUES(?1,?2,?3)", owner, value.ID, ciphertext)
	return fields{"id": value.ID, "stored": true}, err
}

func getBlob(tx *sql.Tx, owner string, input json.RawMessage) (any, error) {
	value, err := payload[blobID](input, "id")
	if err != nil {
		return nil, err
	}
	if err := hash(value.ID); err != nil {
		return nil, err
	}
	var ciphertext []byte
	err = tx.QueryRow("SELECT data FROM sync_blobs WHERE account_id=?1 AND id=?2", owner, value.ID).Scan(&ciphertext)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, absent()
	}
	return fields{"id": value.ID, "data": standard64.EncodeToString(ciphertext)}, err
}

func events(tx *sql.Tx, owner, device string, input json.RawMessage) (any, error) {
	value, err := payload[eventsInput](input, "cursor")
	if err != nil {
		return nil, err
	}
	limit := uint32(100)
	if value.Limit != nil {
		limit = *value.Limit
	}
	if limit < 1 || limit > 100 || value.Cursor > math.MaxInt64 {
		return nil, bad("Invalid event cursor or limit")
	}
	// Advance through hidden events too. Otherwise an inaccessible page would
	// hide all subsequent visible events from this device.
	rows, err := tx.Query(`SELECT e.cursor,e.kind,e.entity_id,e.revision,`+visibleSession+`
		FROM sync_events e LEFT JOIN sync_sessions s ON e.kind LIKE 'session.%'
		AND e.account_id=s.account_id AND e.entity_id=s.session_id
		WHERE e.account_id=?1 AND e.cursor>?3 ORDER BY e.cursor LIMIT ?4`, owner, device, value.Cursor, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []fields{}
	cursor := value.Cursor
	for rows.Next() {
		var kind, id string
		var revision *string
		var visible bool
		if err := rows.Scan(&cursor, &kind, &id, &revision, &visible); err != nil {
			return nil, err
		}
		if !visible {
			continue
		}
		result = append(result, fields{"cursor": cursor, "kind": kind, "entity_id": id, "revision": revision})
	}
	return fields{"events": result, "cursor": cursor}, rows.Err()
}

func publishExtension(tx *sql.Tx, owner string, input json.RawMessage) (any, error) {
	if !present(input, "expected_revision") {
		return nil, bad("Missing sync field")
	}
	value, err := payload[manifestInput](input, "revision", "blocks", "manifest")
	if err != nil {
		return nil, err
	}
	if err := revision(value.Expected); err != nil {
		return nil, err
	}
	old, err := extensionHead(tx, owner)
	if err != nil {
		return nil, err
	}
	if !sameString(old, value.Expected) {
		return nil, conflict("Revision changed")
	}
	if sameString(old, &value.Revision) {
		return nil, conflict("Revision must advance")
	}
	if err := saveManifest(tx, owner, "extension", "", value); err != nil {
		return nil, err
	}
	if err := execute(tx, "INSERT INTO sync_extension_heads(account_id,revision) VALUES(?1,?2) ON CONFLICT(account_id) DO UPDATE SET revision=excluded.revision", owner, value.Revision); err != nil {
		return nil, err
	}
	err = event(tx, owner, "extension.publish", "", &value.Revision)
	return fields{"revision": value.Revision, "manifest": value.Manifest, "blocks": value.Blocks}, err
}

func extensionHead(tx *sql.Tx, owner string) (*string, error) {
	var revision string
	err := tx.QueryRow("SELECT revision FROM sync_extension_heads WHERE account_id=?1", owner).Scan(&revision)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return &revision, err
}

func getExtension(tx *sql.Tx, owner string, input json.RawMessage) (any, error) {
	value, err := payload[extensionInput](input)
	if err != nil {
		return nil, err
	}
	if err := revision(value.Revision); err != nil {
		return nil, err
	}
	if value.Revision == nil {
		value.Revision, err = extensionHead(tx, owner)
		if err != nil {
			return nil, err
		}
	}
	if value.Revision == nil {
		return fields{"revision": nil, "manifest": nil, "blocks": []string{}}, nil
	}
	return readManifest(tx, owner, "extension", "", *value.Revision, "")
}
