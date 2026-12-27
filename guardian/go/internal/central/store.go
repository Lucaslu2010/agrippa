package central

import (
	"context"
	"database/sql"
	_ "embed"
	"errors"
	"net/url"
	"os"
	"path/filepath"

	_ "modernc.org/sqlite"
)

//go:embed schema.sql
var schema string

func openStore(path string) (*sql.DB, error) {
	parent := filepath.Dir(path)
	if err := os.MkdirAll(parent, 0o700); err != nil {
		return nil, err
	}
	directory, err := os.Stat(parent)
	if err != nil {
		return nil, err
	}
	if !directory.IsDir() || directory.Mode().Perm()&0o077 != 0 {
		return nil, errors.New("database parent must be private (0700); use a dedicated state directory")
	}
	if info, err := os.Lstat(path); err == nil && !info.Mode().IsRegular() {
		return nil, errors.New("database must be a regular file, not a symlink")
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		_ = f.Close()
		return nil, errors.New("database must be a regular file")
	}
	err = f.Chmod(0o600)
	closeErr := f.Close()
	if err != nil {
		return nil, err
	}
	if closeErr != nil {
		return nil, closeErr
	}
	absolute, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	// One long-lived connection mirrors the serialized Rust store and avoids
	// closing a second descriptor while the SQLite connection holds locks.
	uri := url.URL{Scheme: "file", Path: filepath.ToSlash(absolute)}
	query := url.Values{"_txlock": {"immediate"}, "_pragma": {"foreign_keys(1)", "busy_timeout(5000)", "synchronous(NORMAL)"}}
	uri.RawQuery = query.Encode()
	db, err := sql.Open("sqlite", uri.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	if _, err := db.Exec(schema); err != nil {
		_ = db.Close()
		return nil, err
	}
	if err := migrateColumns(db); err != nil {
		_ = db.Close()
		return nil, err
	}
	return db, nil
}

func migrateColumns(db *sql.DB) error {
	return transaction(db, func(tx *sql.Tx) error {
		migrations := []struct{ table, column, statement string }{
			{"notices", "snoozed_until_ms", "ALTER TABLE notices ADD COLUMN snoozed_until_ms INTEGER NOT NULL DEFAULT 0"},
			{"notices", "ignored", "ALTER TABLE notices ADD COLUMN ignored INTEGER NOT NULL DEFAULT 0"},
			{"sync_keys", "archive_signing_key", "ALTER TABLE sync_keys ADD COLUMN archive_signing_key TEXT"},
			{"sync_keys", "previous_public_key", "ALTER TABLE sync_keys ADD COLUMN previous_public_key TEXT"},
			{"sync_shares", "version", "ALTER TABLE sync_shares ADD COLUMN version INTEGER NOT NULL DEFAULT 1"},
			{"sync_sessions", "members", "ALTER TABLE sync_sessions ADD COLUMN members TEXT"},
			{"sync_sessions", "scope_key", "ALTER TABLE sync_sessions ADD COLUMN scope_key TEXT"},
		}
		for _, migration := range migrations {
			var exists bool
			err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name=?2)", migration.table, migration.column).Scan(&exists)
			if err != nil {
				return err
			}
			if !exists {
				if _, err := tx.Exec(migration.statement); err != nil {
					return err
				}
			}
		}
		return execute(tx, "CREATE INDEX IF NOT EXISTS snoozed_due ON notices(snoozed_until_ms) WHERE snoozed_until_ms>0")
	})
}

func transaction(db *sql.DB, work func(*sql.Tx) error) error {
	tx, err := db.BeginTx(context.Background(), nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := work(tx); err != nil {
		return err
	}
	return tx.Commit()
}

type queryRow interface {
	QueryRow(string, ...any) *sql.Row
}

type account struct {
	ID       string `json:"id"`
	Username string `json:"username"`
}
type device struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Platform   string `json:"platform"`
	PublicKey  string `json:"public_key"`
	Online     bool   `json:"online"`
	Chat       bool   `json:"chat_available"`
	ChatKey    string `json:"chat_public_key,omitempty"`
	LastSeenMS int64  `json:"last_seen_ms"`
}
type session struct {
	digest      string
	account     account
	expiresAtMS int64
}

func readSession(db queryRow, digest string) (session, error) {
	s := session{digest: digest}
	err := db.QueryRow("SELECT a.id,a.username,s.expires_at_ms FROM sessions s JOIN accounts a ON a.id=s.account_id WHERE s.digest=?1 AND s.expires_at_ms>?2", digest, nowMS()).
		Scan(&s.account.ID, &s.account.Username, &s.expiresAtMS)
	if errors.Is(err, sql.ErrNoRows) {
		err = unauthorized()
	}
	return s, err
}

type scanning interface{ Scan(...any) error }

func scanDevice(row scanning) (device, error) {
	var d device
	err := row.Scan(&d.ID, &d.Name, &d.Platform, &d.PublicKey, &d.LastSeenMS)
	return d, err
}

func readDevice(db queryRow, owner, id string) (device, error) {
	d, err := scanDevice(db.QueryRow("SELECT id,name,platform,public_key,last_seen_ms FROM devices WHERE account_id=?1 AND id=?2", owner, id))
	if errors.Is(err, sql.ErrNoRows) {
		err = unavailable()
	}
	return d, err
}

func (s *Server) readDevices(owner string) ([]device, error) {
	rows, err := s.db.Query("SELECT id,name,platform,public_key,last_seen_ms FROM devices WHERE account_id=?1 ORDER BY name,id", owner)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	devices := []device{}
	for rows.Next() {
		d, err := scanDevice(rows)
		if err != nil {
			return nil, err
		}
		devices = append(devices, d)
	}
	return devices, rows.Err()
}

type executor interface {
	Exec(string, ...any) (sql.Result, error)
}

func execute(db executor, query string, args ...any) error {
	_, err := db.Exec(query, args...)
	return err
}

func executeOne(db executor, failure error, query string, args ...any) error {
	result, err := db.Exec(query, args...)
	if err != nil {
		return err
	}
	count, err := result.RowsAffected()
	if err == nil && count != 1 {
		err = failure
	}
	return err
}
