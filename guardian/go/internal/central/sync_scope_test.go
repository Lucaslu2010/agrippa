package central

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"

	"agrippa/internal/agrippajson"
)

func TestScopedHandoff(t *testing.T) {
	db, err := openStore(filepath.Join(t.TempDir(), "state", "accounts.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	const account = "account"
	must(execute(db, "INSERT INTO accounts VALUES(?1,?1,'hash')", account))
	must(execute(db, "INSERT INTO accounts VALUES('other','other','hash')"))
	keys := map[string]ed25519.PrivateKey{}
	for _, id := range []string{"laptop", "server", "third", "foreign"} {
		owner := account
		if id == "foreign" {
			owner = "other"
		}
		public, private, err := ed25519.GenerateKey(rand.Reader)
		must(err)
		keys[id] = private
		encoded := standard64.EncodeToString(public)
		must(execute(db, "INSERT INTO devices VALUES(?1,?2,?1,'test',?3,0)", id, owner, encoded))
		must(execute(db, "INSERT INTO device_claims VALUES(?1,?2,?3)", id, owner, encoded))
		must(execute(db, "INSERT INTO sync_keys(device_id,account_id,public_key,archive_signing_key) VALUES(?1,?2,?3,?4)",
			id, owner, standard64.EncodeToString(bytes.Repeat([]byte{7}, xwingPublicBytes)), encoded))
	}
	wire := func(value any) []byte {
		t.Helper()
		b, err := agrippajson.Marshal(value)
		must(err)
		return b
	}
	const sid = "work"
	now := int64(1_000_000)
	request := func(as, op string, input fields) (fields, error) {
		t.Helper()
		body := wire(input)
		var result any
		err := transaction(db, func(tx *sql.Tx) error {
			value, err := dispatchSync(tx, account, as, op, body, now)
			result = value
			return err
		})
		var output fields
		if err == nil {
			must(json.Unmarshal(wire(result), &output))
		}
		return output, err
	}
	call := func(as, op string, input fields) fields {
		t.Helper()
		output, err := request(as, op, input)
		if err != nil {
			t.Fatalf("%s %s failed: %v", as, op, err)
		}
		return output
	}
	deny := func(as, op string, input fields) {
		t.Helper()
		if _, err := request(as, op, input); err == nil {
			t.Fatalf("%s unexpectedly allowed %s", as, op)
		} else if userErr, ok := err.(apiError); !ok || userErr.status < 400 || userErr.status >= 500 {
			t.Fatalf("%s %s returned an internal error: %v", as, op, err)
		}
	}
	grant := func(as, to, key string, epoch int) fields {
		envelope := fields{"version": 2, "suite": keySuite, "from": as, "to": to, "key_id": key, "legacy": false,
			"ciphertext": standard64.EncodeToString(bytes.Repeat([]byte{8}, wrappedKeyBytes))}
		envelope["signature"] = standard64.EncodeToString(ed25519.Sign(keys[as], wire(envelope)))
		return fields{"session_id": sid, "epoch": epoch, "to": to, "key_id": key, "envelope": envelope}
	}
	create := fields{"session_id": sid, "workspace_id": "project", "executor": "agrippa", "runtime_version": "current", "scoped": true}
	id := fields{"session_id": sid}
	first := call("laptop", "session.create", create)
	if string(wire(first["members"])) != `["laptop"]` || first["lease_active"] != false {
		t.Fatalf("new scope: %v", first)
	}
	claim := fields{"session_id": sid, "expected_revision": nil}
	deny("third", "session.create", create)
	deny("server", "session.claim", claim)
	call("laptop", "session.claim", claim)
	key := strings.Repeat("1", 64)
	rev := strings.Repeat("a", 64)
	publish := fields{"session_id": sid, "epoch": 1, "expected_revision": nil, "revision": rev, "blocks": []string{},
		"manifest": fields{"key_id": key}, "members": []string{"server", "laptop"}}
	deny("laptop", "session.publish", publish)
	deny("third", "session.grant", grant("third", "server", key, 1))
	deny("laptop", "session.grant", grant("laptop", "foreign", key, 1))
	broken := grant("laptop", "server", key, 1)
	broken["envelope"].(fields)["ciphertext"] = standard64.EncodeToString(make([]byte, wrappedKeyBytes))
	deny("laptop", "session.grant", broken)
	g := grant("laptop", "server", key, 1)
	call("laptop", "session.grant", g)
	otherKey := strings.Repeat("4", 64)
	call("laptop", "session.grant", grant("laptop", "server", otherKey, 1))
	deny("laptop", "session.publish", publish)
	call("laptop", "session.grant", g)
	call("laptop", "session.grant", g)
	deny("server", "session.get", id)
	if len(call("server", "key.envelopes", fields{})["envelopes"].([]any)) != 0 {
		t.Fatal("scoped envelope leaked into the account archive")
	}
	for _, invalid := range []any{nil, []string{}, []string{"server"}, []string{"laptop", "server", "server"}} {
		publish["members"] = invalid
		deny("laptop", "session.publish", publish)
	}
	publish["members"] = []string{"server", "laptop"}
	publish["manifest"] = fields{"KEY_ID": key}
	deny("laptop", "session.publish", publish)
	publish["manifest"] = fields{"key_id": key}
	publish["blocks"] = []string{strings.Repeat("9", 64)}
	deny("laptop", "session.publish", publish)
	deny("server", "session.get", id)
	publish["blocks"] = []string{}
	published := call("laptop", "session.publish", publish)
	if string(wire(published["members"])) != `["laptop","server"]` || published["lease_active"] != true {
		t.Fatalf("published scope: %v", published)
	}
	if b := call("server", "snapshot.get", id); !bytes.Equal(wire(b["grant"]), wire(g["envelope"])) {
		t.Fatal("missing or changed recipient grant")
	}
	if _, ok := call("laptop", "snapshot.get", id)["grant"]; ok {
		t.Fatal("sender received a recipient grant")
	}
	accountShare := grant("laptop", "third", key, 1)
	delete(accountShare, "session_id")
	delete(accountShare, "epoch")
	deny("laptop", "key.share", accountShare)
	if len(call("third", "key.envelopes", fields{})["envelopes"].([]any)) != 0 {
		t.Fatal("scoped key was promoted to account archive")
	}
	for _, op := range []string{"session.get", "snapshot.get"} {
		deny("third", op, id)
	}
	if len(call("third", "session.list", fields{})["sessions"].([]any)) != 0 {
		t.Fatal("unselected device saw session")
	}
	poll := call("third", "events.poll", fields{"cursor": 0})
	if len(poll["events"].([]any)) != 0 || poll["cursor"].(float64) == 0 {
		t.Fatalf("filtered events or cursor: %v", poll)
	}
	claim["expected_revision"] = rev
	claim["expected_epoch"] = 1
	deny("server", "session.claim", claim)
	deny("laptop", "session.claim", claim)
	heartbeat := fields{"leases": fields{sid: 1, "absent": 2}}
	now += leaseMS / 2
	if string(wire(call("server", "session.heartbeat", heartbeat)["renewed"])) != "{}" {
		t.Fatal("a standby extended the lease")
	}
	if value := call("laptop", "session.heartbeat", heartbeat); string(wire(value["renewed"])) != `{"work":1}` {
		t.Fatalf("unexpected heartbeat result %v", value)
	}
	deny("laptop", "session.heartbeat", fields{"leases": fields{sid: 0}})
	deny("laptop", "session.heartbeat", fields{"leases": fields{}})
	if call("laptop", "session.get", id)["lease_expires_at_ms"] != float64(now+leaseMS) {
		t.Fatal("heartbeat did not extend the live lease")
	}
	now += leaseMS
	if string(wire(call("laptop", "session.heartbeat", heartbeat)["renewed"])) != "{}" {
		t.Fatal("heartbeat revived an expired lease")
	}
	if call("server", "session.get", id)["lease_active"] != false {
		t.Fatal("expired lease still active")
	}
	deny("third", "session.claim", claim)
	winner := call("server", "session.claim", claim)
	if winner["owner_device"] != "server" || winner["epoch"] != float64(2) {
		t.Fatalf("wrong winner: %v", winner)
	}
	deny("laptop", "session.renew", fields{"session_id": sid, "epoch": 1})
	if string(wire(call("server", "session.heartbeat", heartbeat)["renewed"])) != "{}" {
		t.Fatal("heartbeat accepted a stale epoch")
	}
	deny("laptop", "session.grant", grant("laptop", "third", key, 1))
	delete(publish, "members")
	publish["epoch"], publish["expected_revision"], publish["revision"] = 2, rev, strings.Repeat("b", 64)
	call("server", "session.publish", publish)
	if b := call("server", "snapshot.get", id); !bytes.Equal(wire(b["grant"]), wire(g["envelope"])) {
		t.Fatal("takeover lost the original grant")
	}
	publish["expected_revision"], publish["revision"] = publish["revision"], strings.Repeat("c", 64)
	publish["members"] = []string{"server", "third"}
	deny("server", "session.publish", publish)
	next := strings.Repeat("2", 64)
	publish["manifest"] = fields{"key_id": next}
	call("server", "session.grant", grant("server", "third", next, 2))
	call("server", "session.publish", publish)
	deny("laptop", "snapshot.get", id)
	deny("laptop", "session.get", id)
	call("third", "snapshot.get", id)
	now += leaseMS
	claim["expected_revision"] = publish["revision"]
	deny("third", "session.claim", claim)
	claim["expected_epoch"] = 2
	call("third", "session.claim", claim)
	detach := fields{"session_id": sid, "epoch": 3, "detach": true}
	deny("server", "session.release", detach)
	detached := call("third", "session.release", detach)
	if string(wire(detached["members"])) != `["third"]` || detached["lease_active"] != false || detached["revision"] != publish["revision"] {
		t.Fatalf("detach: %v", detached)
	}
	deny("server", "session.get", id)
	deny("server", "snapshot.get", id)
	claim["expected_epoch"] = 3
	call("third", "session.claim", claim)
	delete(publish, "members")
	publish["epoch"], publish["expected_revision"], publish["revision"] = 4, publish["revision"], strings.Repeat("d", 64)
	deny("third", "session.publish", publish)
	publish["manifest"] = fields{"key_id": strings.Repeat("5", 64)}
	call("third", "session.publish", publish)
	// Original account-wide sessions stay visible and retain manual claim retries.
	delete(create, "scoped")
	create["session_id"], claim["session_id"], claim["expected_revision"] = "old", "old", nil
	delete(claim, "expected_epoch")
	call("laptop", "session.create", create)
	call("third", "session.claim", claim)
	if current := call("third", "session.claim", claim); current["epoch"] != float64(1) || current["members"] != nil {
		t.Fatalf("legacy retry: %v", current)
	}
}

func TestScopedSessionPagesFitControlFrames(t *testing.T) {
	db, err := openStore(filepath.Join(t.TempDir(), "state", "accounts.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	members := make([]string, 32)
	for i := range members {
		members[i] = fmt.Sprintf("ab12cd34-5678-1234-1234-%012d", i)
	}
	encoded, err := json.Marshal(members)
	if err != nil {
		t.Fatal(err)
	}
	err = transaction(db, func(tx *sql.Tx) error {
		if err := execute(tx, "INSERT INTO accounts VALUES('a','a','fixture')"); err != nil {
			return err
		}
		for i := 0; i < maxSessions; i++ {
			if err := execute(tx, `INSERT INTO sync_sessions(account_id,session_id,workspace_id,executor,runtime_version,members)
				VALUES('a',?1,?2,'agrippa','agrippa-snapshot-2',?3)`,
				fmt.Sprintf("%0128d", i), strings.Repeat("w", 128), string(encoded)); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	count, pages := 0, 0
	input := json.RawMessage(`{}`)
	for {
		var result any
		err = transaction(db, func(tx *sql.Tx) error {
			var err error
			result, err = dispatchSync(tx, "a", members[0], "session.list", input, 1)
			return err
		})
		if err != nil {
			t.Fatal(err)
		}
		wire, err := json.Marshal(result)
		if err != nil || len(wire) > 48*1024 {
			t.Fatalf("page of %d bytes: %v", len(wire), err)
		}
		var page struct {
			Sessions []sessionMetadata `json:"sessions"`
			Next     string            `json:"next"`
		}
		if err := json.Unmarshal(wire, &page); err != nil {
			t.Fatal(err)
		}
		for _, row := range page.Sessions {
			if row.SessionID != fmt.Sprintf("%0128d", count) || len(row.Members) != len(members) {
				t.Fatalf("missing session data at %d", count)
			}
			count++
		}
		pages++
		if page.Next == "" {
			break
		}
		if len(page.Sessions) == 0 || page.Next != page.Sessions[len(page.Sessions)-1].SessionID {
			t.Fatal("invalid cursor")
		}
		input, err = json.Marshal(fields{"after": page.Next})
		if err != nil {
			t.Fatal(err)
		}
	}
	if count != maxSessions || pages < 2 {
		t.Fatalf("read %d sessions across %d pages", count, pages)
	}
}

func TestCompetingStandbysClaimOneExpiredLease(t *testing.T) {
	db, err := openStore(filepath.Join(t.TempDir(), "state", "accounts.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := execute(db, "INSERT INTO accounts VALUES('a','a','fixture')"); err != nil {
		t.Fatal(err)
	}
	revision := strings.Repeat("a", 64)
	if err := execute(db, `INSERT INTO sync_sessions(account_id,session_id,workspace_id,executor,runtime_version,members,
		owner_device,epoch,lease_expires_at_ms,revision)
		VALUES('a','job','work','agrippa','current','["first","laptop","second"]','laptop',1,1000,?1)`, revision); err != nil {
		t.Fatal(err)
	}
	input, err := json.Marshal(fields{"session_id": "job", "expected_revision": revision, "expected_epoch": 1})
	if err != nil {
		t.Fatal(err)
	}
	start := make(chan struct{})
	results := make(chan error, 2)
	for _, device := range []string{"first", "second"} {
		go func() {
			<-start
			results <- transaction(db, func(tx *sql.Tx) error {
				_, err := dispatchSync(tx, "a", device, "session.claim", input, 1000)
				return err
			})
		}()
	}
	close(start)
	won := 0
	for range 2 {
		if err := <-results; err == nil {
			won++
		} else if e, ok := err.(apiError); !ok || e.status != 409 {
			t.Fatalf("unexpected claim failure: %v", err)
		}
	}
	if won != 1 {
		t.Fatalf("%d devices claimed the same revision", won)
	}
}
