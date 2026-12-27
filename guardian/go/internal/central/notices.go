package central

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/google/uuid"
)

type noticeUpdate struct {
	IssueID        string `json:"issue_id"`
	Sequence       int64  `json:"seq"`
	Status         string `json:"status"`
	Severity       string `json:"severity,omitempty"`
	LogicalSession string `json:"logical_session_id,omitempty"`
	Epoch          uint64 `json:"epoch"`
}

type noticeView struct {
	noticeUpdate
	ID         string `json:"notice_id"`
	Origin     string `json:"origin_device_id"`
	OriginName string `json:"origin_name"`
	DeviceCode string `json:"device_code"`
	Executor   string `json:"executor_device_id"`
	Online     bool   `json:"online"`
	Created    int64  `json:"created_at_ms"`
	Updated    int64  `json:"updated_at_ms"`
	Read       int64  `json:"read_at_ms"`
	Snoozed    int64  `json:"snoozed_until_ms"`
	Ignored    bool   `json:"ignored"`
}

func nextNoticeCursor(tx *sql.Tx, account string) (int64, error) {
	var cursor int64
	err := tx.QueryRow(`INSERT INTO notice_cursors VALUES(?,1)
        ON CONFLICT(account_id) DO UPDATE SET cursor=cursor+1 RETURNING cursor`, account).Scan(&cursor)
	return cursor, err
}

// The authenticated device is the source. Only a currently leased executor
// can publish on a bound session after ownership changes.
func publishNotice(tx *sql.Tx, account, device string, input json.RawMessage, now int64) (any, error) {
	u, err := payload[noticeUpdate](input, "issue_id", "seq", "status")
	if err != nil || identifier(u.IssueID) != nil || u.Sequence < 1 || u.Sequence > 1<<53-1 {
		return nil, bad("Invalid notice")
	}
	for _, c := range []byte(u.IssueID) {
		if !asciiAlnum(c) && c != '-' && c != '_' && c != '.' {
			return nil, bad("Invalid issue ID")
		}
	}
	switch u.Status {
	case "open", "running", "verifying", "blocked", "resolved":
	default:
		return nil, bad("Invalid notice state")
	}
	switch u.Severity {
	case "":
		u.Severity = "normal"
	case "normal", "critical":
	default:
		return nil, bad("Invalid severity")
	}
	if u.LogicalSession != "" {
		m, err := metadata(tx, account, device, u.LogicalSession, now)
		if err != nil {
			return nil, err
		}
		if err = m.owned(device, u.Epoch, now); err != nil {
			return nil, err
		}
	} else if u.Epoch != 0 {
		return nil, bad("Unexpected lease epoch")
	}

	var id, prevStatus, prevSeverity, oldSession string
	var seq, snoozed int64
	var ignored bool
	err = tx.QueryRow(`SELECT id,seq,status,severity,coalesce(session_id,''),snoozed_until_ms,ignored FROM notices
        WHERE account_id=? AND issue_id=? AND (origin=? OR session_id=?)
        ORDER BY session_id IS NULL LIMIT 1`, account, u.IssueID, device, u.LogicalSession).Scan(&id, &seq, &prevStatus, &prevSeverity, &oldSession, &snoozed, &ignored)
	fresh := errors.Is(err, sql.ErrNoRows)
	if !fresh && err != nil {
		return nil, err
	}
	if !fresh {
		if oldSession != "" && oldSession != u.LogicalSession {
			return nil, conflict("Notice already bound")
		}
		if u.Sequence == seq && (prevStatus != u.Status || prevSeverity != u.Severity || oldSession != u.LogicalSession) {
			return nil, conflict("Notice sequence reused")
		}
		if u.Sequence <= seq {
			return fields{"notice_id": id, "seq": seq}, nil
		}
		if prevStatus == "resolved" && u.Status != "resolved" {
			return nil, conflict("New incident requires a new issue ID")
		}
	} else {
		id = uuid.NewString()
		if err = limitCount(tx, maxEvents, "SELECT count(*) FROM notices WHERE account_id=?", account); err != nil {
			return nil, err
		}
	}
	cursor, err := nextNoticeCursor(tx, account)
	if err != nil {
		return nil, err
	}
	alert := fresh || (u.Status != prevStatus && u.Status == "blocked") ||
		(u.Severity == "critical" && prevSeverity != "critical")
	if snoozed > 0 {
		alert = snoozed <= now && u.Status != "resolved"
	}
	if ignored || u.Status == "resolved" {
		alert = false
	}
	if u.Status == "resolved" || snoozed <= now {
		snoozed = 0
	}
	if fresh {
		err = execute(tx, `INSERT INTO notices(id,account_id,origin,issue_id,session_id,seq,status,severity,created_ms,updated_ms,cursor)
            VALUES(?,?,?,?,nullif(?,''),?,?,?,?,?,?)`, id, account, device, u.IssueID, u.LogicalSession, u.Sequence, u.Status, u.Severity, now, now, cursor)
	} else {
		err = execute(tx, `UPDATE notices SET session_id=nullif(?,''),seq=?,status=?,severity=?,updated_ms=?,cursor=?,snoozed_until_ms=?,read_ms=CASE WHEN ? THEN 0 ELSE read_ms END WHERE id=?`,
			u.LogicalSession, u.Sequence, u.Status, u.Severity, now, cursor, snoozed, alert, id)
	}
	if err != nil {
		return nil, err
	}
	// Carry an undispatched reminder forward on a quiet status refresh.
	if u.Status == "resolved" {
		err = execute(tx, `DELETE FROM push_queue WHERE notice_id=? AND state='pending'`, id)
	} else if !alert {
		err = execute(tx, `UPDATE push_queue SET seq=? WHERE notice_id=? AND state='pending'`, u.Sequence, id)
	} else {
		err = enqueueNotice(tx, account, id, u.Sequence, now)
	}
	return fields{"notice_id": id, "seq": u.Sequence}, err
}

func enqueueNotice(tx *sql.Tx, account, id string, seq, now int64) error {
	if err := execute(tx, `DELETE FROM push_queue WHERE notice_id=?`, id); err != nil {
		return err
	}
	return execute(tx, `INSERT INTO push_queue(notice_id,seq,installation_id,next_ms,expires_ms)
             SELECT ?,?,i.id,?,? FROM push_installations i JOIN sessions s ON s.digest=i.session_digest
             WHERE s.account_id=? AND s.expires_at_ms>?`, id, seq, now, now+int64(24*time.Hour/time.Millisecond), account, now)
}

// The inbox also releases due reminders when APNs is disabled. A fresh cursor
// ensures clients that already acknowledged this sequence see it again.
func releaseSnoozes(tx *sql.Tx, now int64) error {
	for i := 0; i < 100; i++ {
		var id, account string
		var seq int64
		err := tx.QueryRow(`SELECT id,account_id,seq FROM notices WHERE snoozed_until_ms>0 AND snoozed_until_ms<=?
                    AND ignored=0 AND status<>'resolved' ORDER BY snoozed_until_ms LIMIT 1`, now).Scan(&id, &account, &seq)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		cursor, err := nextNoticeCursor(tx, account)
		if err != nil {
			return err
		}
		if err = execute(tx, "UPDATE notices SET read_ms=0,snoozed_until_ms=0,cursor=? WHERE id=?", cursor, id); err != nil {
			return err
		}
		if err = enqueueNotice(tx, account, id, seq, now); err != nil {
			return err
		}
	}
	return nil
}

// Expand the display prefix on collisions. Device codes never authorize access.
const deviceCodeSQL = `upper(substr(d.id,1,max(4,coalesce(1+(SELECT max(
    CASE WHEN substr(d.id,1,8)=substr(other.id,1,8) THEN 35
         WHEN substr(d.id,1,4)=substr(other.id,1,4) THEN 7 ELSE 0 END)
    FROM devices other WHERE other.account_id=d.account_id AND other.id<>d.id),0))))`

const noticeProjection = `SELECT n.id,n.origin,d.name,` + deviceCodeSQL + `,n.issue_id,n.seq,n.status,n.severity,n.created_ms,n.updated_ms,n.read_ms,n.snoozed_until_ms,n.ignored,n.cursor,
    coalesce(n.session_id,''), coalesce(s.epoch,0),
    CASE WHEN n.session_id IS NULL THEN n.origin
    WHEN s.lease_expires_at_ms>?1 AND owner.id IS NOT NULL
        AND (s.members IS NULL OR owner.id IN (SELECT value FROM json_each(s.members))) THEN owner.id ELSE '' END
    FROM notices n JOIN devices d ON n.origin=d.id AND d.account_id=n.account_id
    LEFT JOIN sync_sessions s ON n.account_id=s.account_id AND s.session_id=n.session_id
    LEFT JOIN devices owner ON owner.account_id=n.account_id AND owner.id=s.owner_device
    WHERE n.account_id=?2`

func (s *Server) notices(_ http.ResponseWriter, r *http.Request) (any, error) {
	id := r.PathValue("id")
	latest := r.URL.Query().Get("latest") == "1" && id == ""
	var cursor int64
	if raw := r.URL.Query().Get("cursor"); raw != "" {
		v, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || v < 0 {
			return nil, bad("Invalid cursor")
		}
		cursor = v
	}
	s.gate.Lock()
	defer s.gate.Unlock()
	auth, err := s.authenticate(r, false)
	if err != nil {
		return nil, err
	}
	if err := transaction(s.db, func(tx *sql.Tx) error { return releaseSnoozes(tx, nowMS()) }); err != nil {
		return nil, err
	}
	owner := auth.account.ID
	query := noticeProjection + ` AND n.cursor>?3 ORDER BY n.cursor LIMIT 101`
	var filter any = cursor
	if id != "" {
		query = noticeProjection + ` AND n.id=?3`
		filter = id
	} else if latest {
		query = noticeProjection + ` AND n.cursor>?3 AND n.read_ms=0 AND n.ignored=0
            AND n.snoozed_until_ms<=?1 AND n.status IN ('open','blocked')
            ORDER BY n.cursor DESC LIMIT 1`
	}
	rows, err := s.db.Query(query, nowMS(), owner, filter)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []noticeView{}
	more := false
	for rows.Next() {
		if len(result) == 100 {
			more = true
			break
		}
		var n noticeView
		if err := rows.Scan(&n.ID, &n.Origin, &n.OriginName, &n.DeviceCode, &n.IssueID, &n.Sequence, &n.Status, &n.Severity, &n.Created, &n.Updated, &n.Read, &n.Snoozed, &n.Ignored, &cursor, &n.LogicalSession, &n.Epoch, &n.Executor); err != nil {
			return nil, err
		}
		link := s.online[n.Executor]
		n.Online = link.live(owner) && link.chat != nil
		if id != "" {
			return n, nil
		}
		result = append(result, n)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if id != "" {
		return nil, absent()
	}
	return fields{"notices": result, "cursor": cursor, "more": more}, nil
}

func (s *Server) markNoticeRead(_ http.ResponseWriter, r *http.Request) (any, error) {
	var body struct {
		Seq    int64  `json:"seq"`
		Action string `json:"action"`
	}
	if err := decodeRequest(r, &body, true, "Invalid notice acknowledgement"); err != nil || body.Seq < 1 {
		return nil, bad("Invalid notice acknowledgement")
	}
	auth, err := s.authenticate(r, true)
	if err != nil {
		return nil, err
	}
	return nil, transaction(s.db, func(tx *sql.Tx) error {
		if _, err := readSession(tx, auth.digest); err != nil {
			return err
		}
		id := r.PathValue("id")
		var read, seq, snoozed int64
		var ignored bool
		var state string
		err := tx.QueryRow("SELECT seq,read_ms,snoozed_until_ms,ignored,status FROM notices WHERE account_id=? AND id=?", auth.account.ID, id).Scan(&seq, &read, &snoozed, &ignored, &state)
		if errors.Is(err, sql.ErrNoRows) {
			return absent()
		}
		if err != nil {
			return err
		}
		if seq != body.Seq {
			return conflict("Notice changed")
		}
		now := nowMS()
		switch body.Action {
		case "":
			if read != 0 && (snoozed == 0 || snoozed > now) {
				return nil
			}
			snoozed = 0
		case "snooze":
			if ignored || state == "resolved" {
				return conflict("Notice inactive")
			}
			if snoozed > now {
				return nil
			}
			snoozed = now + time.Hour.Milliseconds()
		case "ignore":
			if ignored {
				return nil
			}
			ignored, snoozed = true, 0
		default:
			return bad("Unknown notice action")
		}
		cursor, err := nextNoticeCursor(tx, auth.account.ID)
		if err != nil {
			return err
		}
		if err = execute(tx, "UPDATE notices SET read_ms=?,cursor=?,snoozed_until_ms=?,ignored=? WHERE id=?", now, cursor, snoozed, ignored, id); err != nil {
			return err
		}
		return execute(tx, "DELETE FROM push_queue WHERE notice_id=?", id)
	})
}

// Handoff supplies only the identifiers needed to reattach an existing thread.
// Check the current owner and membership again for every page.
func noticeBindings(tx *sql.Tx, account, device string, input json.RawMessage, now int64) (any, error) {
	type query struct {
		Session string `json:"logical_session_id"`
		Epoch   uint64 `json:"epoch"`
		Before  int64  `json:"before_cursor,omitempty"`
	}
	q, err := payload[query](input, "logical_session_id", "epoch")
	if err != nil || identifier(q.Session) != nil || q.Epoch == 0 || q.Before < 0 {
		return nil, bad("Invalid notice binding query")
	}
	m, err := metadata(tx, account, device, q.Session, now)
	if err != nil {
		return nil, err
	}
	if err = m.owned(device, q.Epoch, now); err != nil {
		return nil, err
	}
	rows, err := tx.Query(`SELECT id,issue_id,seq,status,created_ms,cursor FROM notices
		WHERE account_id=?1 AND session_id=?2 AND (?3=0 OR cursor<?3) ORDER BY cursor DESC LIMIT 101`, account, q.Session, q.Before)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []fields{}
	var before int64
	more := false
	for rows.Next() {
		if len(items) == 100 {
			more = true
			break
		}
		var id, issue, status string
		var seq, created int64
		if err = rows.Scan(&id, &issue, &seq, &status, &created, &before); err != nil {
			return nil, err
		}
		items = append(items, fields{"notice_id": id, "issue_id": issue, "seq": seq, "status": status, "created_ms": created})
	}
	return fields{"notices": items, "before_cursor": before, "more": more}, rows.Err()
}
