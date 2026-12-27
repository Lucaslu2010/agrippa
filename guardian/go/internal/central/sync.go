package central

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"strings"
	"unicode"

	"agrippa/internal/agrippajson"
	"agrippa/internal/agrippasignature"
)

const (
	leaseMS            = 30_000
	syncWindowMS       = 300_000
	maxNoncesPerDevice = 32768
	// Leave room for one staged replacement per chat even when every
	// registered peer receives a grant. Storage quotas remain per account.
	maxSessions   = maxShares / 32
	maxEvents     = 10_000
	maxBlocks     = 256
	blobBytes     = 12 * 1024
	blobQuota     = 128 * 1024 * 1024
	maxBlobs      = 20_000
	manifestBytes = 16 * 1024
	manifestQuota = 16 * 1024 * 1024
	maxManifests  = 10_000
)

func conflict(message string) error { return apiError{409, "sync_conflict", message} }
func absent() error                 { return apiError{404, "unavailable", "Resource unavailable"} }

type signedSync struct {
	Device    string          `json:"device_id"`
	Nonce     string          `json:"nonce"`
	Timestamp uint64          `json:"timestamp_ms"`
	Operation string          `json:"operation"`
	Payload   json.RawMessage `json:"payload"`
	Proof     string          `json:"proof"`
}

func (a signedSync) timestampValid(now int64) bool {
	return a.Timestamp >= uint64(max(now-syncWindowMS, 0)) && a.Timestamp <= uint64(now+syncWindowMS)
}

func (a signedSync) valid(now int64) bool {
	if !a.timestampValid(now) || len(a.Nonce) < 16 || len(a.Nonce) > 128 || len(a.Device) > 128 ||
		len(a.Operation) > 64 || len(a.Proof) > 128 || len(a.Payload) == 0 {
		return false
	}
	for i := 0; i < len(a.Nonce); i++ {
		if b := a.Nonce[i]; !asciiAlnum(b) && b != '-' && b != '_' {
			return false
		}
	}
	return true
}

func identifier(value string) error {
	if len(value) == 0 || len(value) > 128 || strings.ContainsFunc(value, unicode.IsControl) {
		return bad("Invalid identifier")
	}
	return nil
}

func hash(value string) error {
	if len(value) != 64 {
		return bad("Invalid hash")
	}
	for i := 0; i < len(value); i++ {
		c := value[i]
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return bad("Invalid hash")
		}
	}
	return nil
}

func revision(value *string) error {
	if value != nil {
		return hash(*value)
	}
	return nil
}

func sameString(a, b *string) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

func payload[T any](raw json.RawMessage, required ...string) (T, error) {
	var value T
	var keys map[string]json.RawMessage
	if err := json.Unmarshal(raw, &keys); err != nil || keys == nil {
		return value, bad("Invalid sync payload")
	}
	for _, key := range required {
		if field := keys[key]; len(field) == 0 || bytes.Equal(field, []byte("null")) {
			return value, bad("Invalid sync payload")
		}
	}
	if err := decodeJSON(raw, &value, true); err != nil {
		return value, bad("Invalid sync payload")
	}
	return value, nil
}

func present(raw json.RawMessage, key string) bool {
	var keys map[string]json.RawMessage
	return json.Unmarshal(raw, &keys) == nil && len(keys[key]) != 0
}

func limitCount(tx *sql.Tx, limit int, query string, args ...any) error {
	var count int
	if err := tx.QueryRow(query, args...).Scan(&count); err != nil {
		return err
	}
	if count >= limit {
		return conflict("Account quota reached")
	}
	return nil
}

func event(tx *sql.Tx, owner, kind, id string, revision *string) error {
	if err := limitCount(tx, maxEvents, "SELECT count(*) FROM sync_events WHERE account_id=?1", owner); err != nil {
		return err
	}
	return execute(tx, "INSERT INTO sync_events(account_id,cursor,kind,entity_id,revision) VALUES(?1,(SELECT coalesce(max(cursor),0)+1 FROM sync_events WHERE account_id=?1),?2,?3,?4)", owner, kind, id, revision)
}

func (s *Server) syncRequest(_ http.ResponseWriter, r *http.Request) (any, error) {
	var input signedSync
	if err := decodeRequest(r, &input, true, "Invalid sync request"); err != nil {
		return nil, err
	}
	auth, err := s.authenticate(r, true)
	if err != nil {
		return nil, err
	}
	if !input.valid(nowMS()) {
		return nil, bad("Invalid sync request")
	}
	input.Payload, err = agrippajson.CanonicalPayload(input.Payload)
	if err != nil {
		return nil, bad("Invalid sync request")
	}
	signed := agrippajson.Tuple("agrippa-sync-v1", input.Device, input.Nonce, input.Timestamp, input.Operation, input.Payload)
	var verifiedHash string
	if input.Operation == "model.authorize" {
		device, err := readDevice(s.db, auth.account.ID, input.Device)
		if err != nil || !agrippasignature.Verify(device.PublicKey, signed, input.Proof) {
			return nil, invalidProof()
		}
		var body struct {
			Password *string `json:"password"`
		}
		if json.Unmarshal(input.Payload, &body) != nil || body.Password == nil {
			return nil, bad("Missing current password")
		}
		verifiedHash, err = s.verifyModelPassword(r, auth, *body.Password)
		if err != nil {
			return nil, err
		}
	}
	var output any
	var operationErr error
	err = transaction(s.db, func(tx *sql.Tx) error {
		current, err := readSession(tx, auth.digest)
		if err != nil {
			return err
		}
		owner := current.account.ID
		device, err := readDevice(tx, owner, input.Device)
		if err != nil || !agrippasignature.Verify(device.PublicKey, signed, input.Proof) {
			return invalidProof()
		}
		now := nowMS()
		if !input.timestampValid(now) {
			return bad("Expired sync request")
		}
		if err := execute(tx, "DELETE FROM sync_nonces WHERE expires<?1", now); err != nil {
			return err
		}
		var nonceExists bool
		err = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM sync_nonces WHERE account_id=?1 AND device_id=?2 AND nonce=?3)", owner, input.Device, input.Nonce).Scan(&nonceExists)
		if err != nil {
			return err
		}
		if nonceExists {
			return conflict("Request replay")
		}
		var count int
		if err := tx.QueryRow("SELECT count(*) FROM sync_nonces WHERE account_id=?1 AND device_id=?2", owner, input.Device).Scan(&count); err != nil {
			return err
		}
		if count >= maxNoncesPerDevice {
			return conflict("Device nonce quota reached")
		}
		if err := execute(tx, "INSERT INTO sync_nonces(account_id,device_id,nonce,expires) VALUES(?1,?2,?3,?4)", owner, input.Device, input.Nonce, input.Timestamp+syncWindowMS); err != nil {
			return err
		}
		if err := execute(tx, "SAVEPOINT sync_operation"); err != nil {
			return err
		}
		if input.Operation == "model.authorize" {
			output, operationErr = authorizeModel(tx, current, input.Device, input.Payload, verifiedHash, now)
		} else {
			output, operationErr = dispatchSync(tx, owner, input.Device, input.Operation, input.Payload, now)
		}
		if operationErr != nil {
			if err := execute(tx, "ROLLBACK TO sync_operation"); err != nil {
				return err
			}
		}
		return execute(tx, "RELEASE sync_operation")
	})
	if err != nil {
		return nil, err
	}
	if operationErr == nil && input.Operation == "notice.publish" {
		select {
		case s.pushWake <- struct{}{}:
		default:
		}
	}
	return output, operationErr
}

type sessionMetadata struct {
	SessionID      string   `json:"session_id"`
	WorkspaceID    string   `json:"workspace_id"`
	Executor       string   `json:"executor"`
	RuntimeVersion string   `json:"runtime_version"`
	Owner          *string  `json:"owner_device"`
	Epoch          uint64   `json:"epoch"`
	Expires        int64    `json:"lease_expires_at_ms"`
	Revision       *string  `json:"revision"`
	Members        []string `json:"members,omitempty"`
	LeaseActive    *bool    `json:"lease_active,omitempty"`
	scopeKey       *string
}

// NULL membership preserves account-wide legacy sessions. All session reads
// and lease mutations, including the event projection, use the same predicate.
const visibleSession = `(s.members IS NULL OR ?2 IN (SELECT value FROM json_each(s.members)))`
const readSessions = `SELECT session_id,workspace_id,executor,runtime_version,owner_device,epoch,lease_expires_at_ms,revision,members,scope_key
	FROM sync_sessions s WHERE s.account_id=?1 AND ` + visibleSession

func scanSession(row scanning, now int64) (sessionMetadata, error) {
	var m sessionMetadata
	var members *string
	err := row.Scan(&m.SessionID, &m.WorkspaceID, &m.Executor, &m.RuntimeVersion, &m.Owner, &m.Epoch, &m.Expires, &m.Revision, &members, &m.scopeKey)
	if errors.Is(err, sql.ErrNoRows) {
		err = absent()
	}
	if err == nil && members != nil {
		err = json.Unmarshal([]byte(*members), &m.Members)
		active := m.Owner != nil && m.Expires > now
		m.LeaseActive = &active
	}
	return m, err
}

func metadata(tx *sql.Tx, account, device, id string, now int64) (sessionMetadata, error) {
	return scanSession(tx.QueryRow(readSessions+" AND session_id=?3", account, device, id), now)
}

func (m sessionMetadata) owned(device string, epoch uint64, now int64) error {
	if m.Owner == nil || *m.Owner != device || m.Epoch != epoch || m.Expires <= now {
		return conflict("Lease is absent, expired or fenced")
	}
	return nil
}

type createSessionInput struct {
	Scoped         *bool  `json:"scoped"`
	SessionID      string `json:"session_id"`
	WorkspaceID    string `json:"workspace_id"`
	Executor       string `json:"executor"`
	RuntimeVersion string `json:"runtime_version"`
}

type sessionInput struct {
	SessionID string `json:"session_id"`
}

type sessionPageInput struct {
	After *string `json:"after"`
}

type claimInput struct {
	SessionID     string  `json:"session_id"`
	Expected      *string `json:"expected_revision"`
	ExpectedEpoch *uint64 `json:"expected_epoch"`
}

type leaseInput struct {
	SessionID string `json:"session_id"`
	Epoch     uint64 `json:"epoch"`
	Detach    *bool  `json:"detach"`
}

type manifestInput struct {
	Expected *string         `json:"expected_revision"`
	Revision string          `json:"revision"`
	Blocks   []string        `json:"blocks"`
	Manifest json.RawMessage `json:"manifest"`
}

type publishSessionInput struct {
	SessionID string   `json:"session_id"`
	Epoch     uint64   `json:"epoch"`
	Members   []string `json:"members"`
	manifestInput
}

type snapshotInput struct {
	SessionID string  `json:"session_id"`
	Revision  *string `json:"revision"`
}

type extensionInput struct {
	Revision *string `json:"revision"`
}

type blobInput struct {
	ID   string `json:"id"`
	Data string `json:"data"`
}

type blobID struct {
	ID string `json:"id"`
}

type eventsInput struct {
	Cursor uint64  `json:"cursor"`
	Limit  *uint32 `json:"limit"`
}

func dispatchSync(tx *sql.Tx, owner, device, operation string, input json.RawMessage, now int64) (any, error) {
	switch operation {
	case "notice.bindings":
		return noticeBindings(tx, owner, device, input, now)
	case "notice.publish":
		return publishNotice(tx, owner, device, input, now)
	case "session.create":
		return createSession(tx, owner, device, input, now)
	case "session.grant":
		return grantSession(tx, owner, device, input, now)
	case "session.heartbeat":
		return renewSessionLeases(tx, owner, device, input, now)
	case "session.get":
		value, err := payload[sessionInput](input, "session_id")
		if err != nil {
			return nil, err
		}
		if err := identifier(value.SessionID); err != nil {
			return nil, err
		}
		return metadata(tx, owner, device, value.SessionID, now)
	case "session.list":
		return listSessions(tx, owner, device, input, now)
	case "session.claim":
		return claimSession(tx, owner, device, input, now)
	case "session.renew", "session.release":
		return updateLease(tx, owner, device, operation, input, now)
	case "session.publish":
		return publishSession(tx, owner, device, input, now)
	case "snapshot.get":
		return snapshot(tx, owner, device, input, now)
	case "blob.put":
		return putBlob(tx, owner, input)
	case "blob.get":
		return getBlob(tx, owner, input)
	case "events.poll":
		return events(tx, owner, device, input)
	case "extension.publish":
		return publishExtension(tx, owner, input)
	case "extension.get":
		return getExtension(tx, owner, input)
	case "key.register":
		return registerKey(tx, owner, device, input)
	case "key.list":
		if _, err := payload[struct{}](input); err != nil {
			return nil, err
		}
		return listKeys(tx, owner)
	case "key.share":
		return shareKey(tx, owner, device, input)
	case "key.envelopes":
		return keyPage(tx, owner, device, input)
	case "model.consume":
		return consumeModel(tx, owner, device, input, now)
	default:
		return nil, bad("Unsupported sync operation")
	}
}

func createSession(tx *sql.Tx, owner, device string, input json.RawMessage, now int64) (any, error) {
	m, err := payload[createSessionInput](input, "session_id", "workspace_id", "executor", "runtime_version")
	if err != nil {
		return nil, err
	}
	for _, field := range []string{m.SessionID, m.WorkspaceID, m.Executor, m.RuntimeVersion} {
		if err := identifier(field); err != nil {
			return nil, err
		}
	}
	if m.Scoped == nil && present(input, "scoped") {
		return nil, bad("Invalid session scope")
	}
	existing, err := metadata(tx, owner, device, m.SessionID, now)
	if err == nil {
		if m.Scoped != nil && *m.Scoped != (existing.Members != nil) {
			return nil, conflict("Session scope differs")
		}
		if existing.WorkspaceID == m.WorkspaceID && existing.Executor == m.Executor && existing.RuntimeVersion == m.RuntimeVersion {
			return existing, nil
		}
		return nil, conflict("Session already exists")
	}
	if err != absent() {
		return nil, err
	}
	if err := limitCount(tx, maxSessions, "SELECT count(*) FROM sync_sessions WHERE account_id=?1", owner); err != nil {
		return nil, err
	}
	if err := executeOne(tx, absent(), `INSERT OR IGNORE INTO sync_sessions(account_id,session_id,workspace_id,executor,runtime_version,members)
		VALUES(?1,?2,?3,?4,?5,CASE WHEN ?6 THEN json_array(?7) END)`,
		owner, m.SessionID, m.WorkspaceID, m.Executor, m.RuntimeVersion, m.Scoped != nil && *m.Scoped, device); err != nil {
		return nil, err
	}
	if err := event(tx, owner, "session.create", m.SessionID, nil); err != nil {
		return nil, err
	}
	return metadata(tx, owner, device, m.SessionID, now)
}

func listSessions(tx *sql.Tx, owner, device string, input json.RawMessage, now int64) (any, error) {
	page, err := payload[sessionPageInput](input)
	if err != nil {
		return nil, err
	}
	after := ""
	if page.After != nil {
		if err := identifier(*page.After); err != nil {
			return nil, err
		}
		after = *page.After
	}
	rows, err := tx.Query(readSessions+" AND session_id>?3 ORDER BY session_id", owner, device, after)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	sessions := []sessionMetadata{}
	// Include the next cursor (at most 128 bytes before escaping) and framing
	// inside the harness's 48 KiB limit, even at the device and session caps.
	remaining := 47 * 1024
	for rows.Next() {
		m, err := scanSession(rows, now)
		if err != nil {
			return nil, err
		}
		encoded, err := json.Marshal(m)
		if err != nil {
			return nil, err
		}
		remaining -= len(encoded) + 1
		if remaining < 0 {
			if len(sessions) == 0 {
				return nil, conflict("Session metadata exceeds the frame limit")
			}
			return fields{"sessions": sessions, "next": sessions[len(sessions)-1].SessionID}, nil
		}
		sessions = append(sessions, m)
	}
	return fields{"sessions": sessions}, rows.Err()
}

func claimSession(tx *sql.Tx, owner, device string, input json.RawMessage, now int64) (any, error) {
	if !present(input, "expected_revision") {
		return nil, bad("Missing sync field")
	}
	value, err := payload[claimInput](input, "session_id")
	if err != nil {
		return nil, err
	}
	if err := identifier(value.SessionID); err != nil {
		return nil, err
	}
	if err := revision(value.Expected); err != nil {
		return nil, err
	}
	m, err := metadata(tx, owner, device, value.SessionID, now)
	if err != nil {
		return nil, err
	}
	if !sameString(m.Revision, value.Expected) {
		return nil, conflict("Revision changed")
	}
	if value.ExpectedEpoch == nil && present(input, "expected_epoch") {
		return nil, bad("Invalid expected epoch")
	}
	if value.ExpectedEpoch != nil && *value.ExpectedEpoch != m.Epoch {
		return nil, conflict("Execution epoch changed")
	}
	if m.Owner != nil && m.Expires > now {
		if *m.Owner == device && value.ExpectedEpoch == nil {
			return m, nil
		}
		return nil, conflict("Lease held")
	}
	if m.Epoch >= math.MaxInt64 {
		return nil, conflict("Epoch exhausted")
	}
	if err := execute(tx, "UPDATE sync_sessions SET owner_device=?1,epoch=?2,lease_expires_at_ms=?3 WHERE account_id=?4 AND session_id=?5", device, m.Epoch+1, now+leaseMS, owner, value.SessionID); err != nil {
		return nil, err
	}
	if err := event(tx, owner, "session.claim", value.SessionID, m.Revision); err != nil {
		return nil, err
	}
	return metadata(tx, owner, device, value.SessionID, now)
}

func updateLease(tx *sql.Tx, owner, device, operation string, input json.RawMessage, now int64) (any, error) {
	value, err := payload[leaseInput](input, "session_id", "epoch")
	if err != nil {
		return nil, err
	}
	if err := identifier(value.SessionID); err != nil {
		return nil, err
	}
	if present(input, "detach") && (value.Detach == nil || operation != "session.release") {
		return nil, bad("Invalid detach request")
	}
	m, err := metadata(tx, owner, device, value.SessionID, now)
	if err != nil {
		return nil, err
	}
	if err := m.owned(device, value.Epoch, now); err != nil {
		return nil, err
	}
	if operation == "session.renew" {
		err = execute(tx, "UPDATE sync_sessions SET lease_expires_at_ms=?1 WHERE account_id=?2 AND session_id=?3", now+leaseMS, owner, value.SessionID)
	} else {
		err = execute(tx, `UPDATE sync_sessions SET owner_device=NULL,lease_expires_at_ms=0,
			scope_key=CASE WHEN ?3 THEN NULL ELSE scope_key END,
			members=CASE WHEN ?3 THEN json_array(?4) ELSE members END WHERE account_id=?1 AND session_id=?2`,
			owner, value.SessionID, value.Detach != nil && *value.Detach, device)
		if err == nil {
			err = event(tx, owner, "session.release", value.SessionID, m.Revision)
		}
	}
	if err != nil {
		return nil, err
	}
	return metadata(tx, owner, device, value.SessionID, now)
}

func publishSession(tx *sql.Tx, owner, device string, input json.RawMessage, now int64) (any, error) {
	if !present(input, "expected_revision") {
		return nil, bad("Missing sync field")
	}
	value, err := payload[publishSessionInput](input, "session_id", "epoch", "revision", "blocks", "manifest")
	if err != nil {
		return nil, err
	}
	if err := identifier(value.SessionID); err != nil {
		return nil, err
	}
	if err := revision(value.Expected); err != nil {
		return nil, err
	}
	m, err := metadata(tx, owner, device, value.SessionID, now)
	if err != nil {
		return nil, err
	}
	if err := m.owned(device, value.Epoch, now); err != nil {
		return nil, err
	}
	if !sameString(m.Revision, value.Expected) {
		return nil, conflict("Revision changed")
	}
	if sameString(m.Revision, &value.Revision) {
		return nil, conflict("Revision must advance")
	}
	if value.Members == nil && present(input, "members") {
		return nil, bad("Invalid session membership")
	}
	if m.Members != nil || value.Members != nil {
		if err := publishScope(tx, owner, device, m, value); err != nil {
			return nil, err
		}
	}
	if err := saveManifest(tx, owner, "session", value.SessionID, value.manifestInput); err != nil {
		return nil, err
	}
	if err := execute(tx, "UPDATE sync_sessions SET revision=?1 WHERE account_id=?2 AND session_id=?3", value.Revision, owner, value.SessionID); err != nil {
		return nil, err
	}
	if err := event(tx, owner, "session.publish", value.SessionID, &value.Revision); err != nil {
		return nil, err
	}
	return metadata(tx, owner, device, value.SessionID, now)
}

func snapshot(tx *sql.Tx, owner, device string, input json.RawMessage, now int64) (any, error) {
	value, err := payload[snapshotInput](input, "session_id")
	if err != nil {
		return nil, err
	}
	if err := identifier(value.SessionID); err != nil {
		return nil, err
	}
	if err := revision(value.Revision); err != nil {
		return nil, err
	}
	m, err := metadata(tx, owner, device, value.SessionID, now)
	if err != nil {
		return nil, err
	}
	if value.Revision == nil {
		value.Revision = m.Revision
	}
	if value.Revision == nil {
		return nil, absent()
	}
	return readManifest(tx, owner, "session", value.SessionID, *value.Revision, device)
}
