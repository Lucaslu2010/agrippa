package gap

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	_ "modernc.org/sqlite"
)

const maxRelayRecords = 10_000
const maxRelayBytes = 32 * 1024 * 1024
const maxRelayDatabaseBytes = 128 * 1024 * 1024
const replayPageBytes = MaxFrameBytes + 1024

type relayStore struct {
	db      *sql.DB
	records int64
	bytes   int64
}

const relaySchema = `
PRAGMA page_size=4096;
PRAGMA max_page_count=32768;
PRAGMA journal_mode=WAL;
PRAGMA synchronous=FULL;
PRAGMA wal_autocheckpoint=128;
PRAGMA journal_size_limit=8388608;
CREATE TABLE IF NOT EXISTS delivery (
    cursor INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
    recipient TEXT NOT NULL, raw BLOB NOT NULL, size INTEGER NOT NULL CHECK(size=length(raw))
);
CREATE INDEX IF NOT EXISTS delivery_recipient_cursor ON delivery(recipient,cursor);
CREATE TABLE IF NOT EXISTS archive (
    cursor INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
    conversation TEXT NOT NULL, raw BLOB NOT NULL, size INTEGER NOT NULL CHECK(size=length(raw))
);
CREATE INDEX IF NOT EXISTS archive_conversation_cursor ON archive(conversation,cursor);
PRAGMA user_version=2;`

func openRelayStore(path string) (*relayStore, error) {
	if err := CheckPrivateParent(path); err != nil {
		return nil, err
	}
	for _, suffix := range []string{"", "-wal", "-shm", "-journal"} {
		exists, err := EnsurePrivateFile(path + suffix)
		if err != nil {
			return nil, err
		}
		if exists {
			info, err := os.Stat(path + suffix)
			if err != nil {
				return nil, err
			}
			if info.Size() > maxRelayDatabaseBytes {
				return nil, errors.New("relay SQLite state exceeds bounded startup size; preserve it and inspect offline")
			}
		}
	}
	if err := PreparePrivateDatabase(path); err != nil {
		return nil, err
	}
	absolute, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	slashed := filepath.ToSlash(absolute)
	if !strings.HasPrefix(slashed, "/") {
		slashed = "/" + slashed
	}
	uri := url.URL{Scheme: "file", Path: slashed, RawQuery: "_pragma=busy_timeout%285000%29&_txlock=immediate"}
	db, err := sql.Open("sqlite", uri.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	store := &relayStore{db: db, records: maxRelayRecords, bytes: maxRelayBytes}
	if err := store.initialize(); err != nil {
		db.Close()
		return nil, err
	}
	return store, nil
}

func (s *relayStore) initialize() error {
	var version, tables int
	if err := s.db.QueryRow("PRAGMA user_version").Scan(&version); err != nil {
		return err
	}
	if err := s.db.QueryRow("SELECT count(*) FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").Scan(&tables); err != nil {
		return err
	}
	if version != 2 && (version != 0 || tables != 0) {
		return errors.New("unsupported relay state schema; preserve legacy state and migrate explicitly")
	}
	if _, err := s.db.Exec(relaySchema); err != nil {
		return err
	}
	for _, table := range []string{"delivery", "archive"} {
		query := "SELECT count(*),coalesce(sum(length(raw)),0),coalesce(max(length(raw)),0),coalesce(sum(size != length(raw)),0) FROM (SELECT raw,size FROM " + table + " LIMIT 10001)"
		var count, bytes, largest, invalid int64
		if err := s.db.QueryRow(query).Scan(&count, &bytes, &largest, &invalid); err != nil {
			return err
		}
		if count > s.records || bytes > s.bytes || largest > MaxFrameBytes || invalid != 0 {
			return fmt.Errorf("relay %s exceeds startup retention limits or is corrupt; preserve state and inspect offline", table)
		}
	}
	return nil
}

func (s *relayStore) persist(ctx context.Context, frame Frame) (Envelope, error) {
	if frame.ProtocolVersion != ProtocolVersion {
		return Envelope{}, errors.New("relay requires v2 frames")
	}
	raw, err := EncodeFrame(frame)
	if err != nil {
		return Envelope{}, err
	}
	direct := frame.To != "bus" && frame.To != "all" && !strings.HasPrefix(frame.To, "cap:")
	var archive bool
	if frame.ConversationID != nil {
		switch frame.Kind {
		case ConversationEvent, TaskSend, TaskAccept, TaskStatus, TaskProgress, TaskResult, TaskCancel, TaskContinue:
			archive = true
		}
	}
	retained := Envelope{Frame: frame}
	if !direct && !archive {
		return retained, nil
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Envelope{}, err
	}
	defer tx.Rollback()
	if archive {
		cursor, err := s.insert(ctx, tx, "archive", "conversation", *frame.ConversationID, frame, raw)
		if err != nil {
			return Envelope{}, err
		}
		retained.RelayCursor = Pointer(cursor)
	}
	if direct {
		if _, err := s.insert(ctx, tx, "delivery", "recipient", frame.To, frame, raw); err != nil {
			return Envelope{}, err
		}
	}
	return retained, tx.Commit()
}

func (s *relayStore) insert(ctx context.Context, tx *sql.Tx, table, column, target string, frame Frame, raw []byte) (uint64, error) {
	var cursor uint64
	var prior []byte
	var priorTarget string
	err := tx.QueryRowContext(ctx, "SELECT cursor,raw,"+column+" FROM "+table+" WHERE id=?1", frame.ID).Scan(&cursor, &prior, &priorTarget)
	switch {
	case err == nil:
		if !bytes.Equal(prior, raw) || priorTarget != target {
			return 0, errors.New("conflicting frame id already retained")
		}
		return cursor, nil
	case !errors.Is(err, sql.ErrNoRows):
		return 0, err
	}
	var count, size int64
	if err := tx.QueryRowContext(ctx, "SELECT count(*),coalesce(sum(size),0) FROM "+table).Scan(&count, &size); err != nil {
		return 0, err
	}
	if count >= s.records || size+int64(len(raw)) > s.bytes {
		return 0, fmt.Errorf("relay %s capacity exhausted; durable frame rejected (not confirmed or evicted)", table)
	}
	result, err := tx.ExecContext(ctx, "INSERT INTO "+table+"(id,"+column+",raw,size) VALUES(?1,?2,?3,?4)", frame.ID, target, raw, len(raw))
	if err != nil {
		return 0, err
	}
	id, err := result.LastInsertId()
	return uint64(id), err
}

func (s *relayStore) ack(ctx context.Context, recipient, id string) error {
	_, err := s.db.ExecContext(ctx, "DELETE FROM delivery WHERE recipient=?1 AND id=?2", recipient, id)
	return err
}

func (s *relayStore) highWater(ctx context.Context, archive bool) (uint64, error) {
	query := "SELECT coalesce(max(cursor),0) FROM delivery"
	if archive {
		query = "SELECT coalesce(max(cursor),0) FROM archive"
	}
	var cursor uint64
	err := s.db.QueryRowContext(ctx, query).Scan(&cursor)
	return cursor, err
}

type retained struct {
	deliveryCursor uint64
	envelope       Envelope
}

func (s *relayStore) page(ctx context.Context, target string, archive bool, after, through uint64) ([]retained, error) {
	if after > math.MaxInt64 || through > math.MaxInt64 {
		return nil, errors.New("invalid relay cursor")
	}
	query := "SELECT cursor,raw FROM delivery WHERE recipient=?1 AND cursor>?2 AND cursor<=?3 ORDER BY cursor LIMIT 16"
	if archive {
		query = "SELECT cursor,raw FROM archive WHERE conversation=?1 AND cursor>?2 AND cursor<=?3 ORDER BY cursor LIMIT 16"
	}
	rows, err := s.db.QueryContext(ctx, query, target, after, through)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var page []retained
	size := 0
	for rows.Next() {
		var cursor uint64
		var raw []byte
		if err := rows.Scan(&cursor, &raw); err != nil {
			return nil, err
		}
		if len(raw) > MaxFrameBytes {
			return nil, errors.New("corrupt oversized stored frame")
		}
		recordBytes := len(raw) + 128
		if len(page) != 0 && size+recordBytes > replayPageBytes {
			break
		}
		size += recordBytes
		var frame Frame
		if err := json.Unmarshal(raw, &frame); err != nil {
			return nil, err
		}
		if frame.ProtocolVersion != ProtocolVersion {
			return nil, errors.New("stored legacy frame; do not replay without explicit migration")
		}
		e := Envelope{Frame: frame}
		if archive {
			e.RelayCursor = Pointer(cursor)
		}
		page = append(page, retained{cursor, e})
	}
	return page, rows.Err()
}
