package central

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"agrippa/internal/agrippajson"
	"github.com/google/uuid"
)

type noticeFixture struct {
	t                  *testing.T
	s                  *Server
	handler            http.Handler
	token, other, a, b string
	keys               map[string]ed25519.PrivateKey
}

func newNoticeFixture(t *testing.T) *noticeFixture {
	t.Helper()
	s, err := New(Config{Database: filepath.Join(t.TempDir(), "state", "notices.db")})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	f := &noticeFixture{t: t, s: s, handler: s.Handler(nil), token: randomSecret(), other: randomSecret(),
		a: "abcd1000-0000-4000-8000-000000000001", b: "abcd2000-0000-4000-8000-000000000002", keys: map[string]ed25519.PrivateKey{}}
	for account, token := range map[string]string{"owner": f.token, "foreign": f.other} {
		f.exec("INSERT INTO accounts VALUES(?1,?1,'test')", account)
		f.exec("INSERT INTO sessions VALUES(?,?,?)", digest(token), account, time.Now().Add(time.Hour).UnixMilli())
	}
	for _, id := range []string{f.a, f.b} {
		pub, priv, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		f.keys[id] = priv
		f.exec("INSERT INTO devices VALUES(?,'owner','same-name','test',?,0)", id, standard64.EncodeToString(pub))
	}
	return f
}

func (f *noticeFixture) exec(stmt string, args ...any) {
	f.t.Helper()
	if err := execute(f.s.db, stmt, args...); err != nil {
		f.t.Fatal(err)
	}
}
func (f *noticeFixture) call(token, method, path string, body any, want int, result any) {
	f.t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		f.t.Fatal(err)
	}
	req := httptest.NewRequest(method, "/v1/"+path, bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	w := httptest.NewRecorder()
	f.handler.ServeHTTP(w, req)
	if w.Code != want {
		f.t.Fatalf("%s %s returned %d, want %d", method, path, w.Code, want)
	}
	if result != nil {
		if err = json.Unmarshal(w.Body.Bytes(), result); err != nil {
			f.t.Fatal(err)
		}
	}
}

func (f *noticeFixture) sync(device, op string, data fields, status int, reply any) {
	f.t.Helper()
	raw, err := agrippajson.Marshal(data)
	if err != nil {
		f.t.Fatal(err)
	}
	nonce, ts := uuid.NewString(), nowMS()
	proof := ed25519.Sign(f.keys[device], agrippajson.Tuple("agrippa-sync-v1", device, nonce, ts, op, json.RawMessage(raw)))
	f.call(f.token, "POST", "sync", signedSync{device, nonce, uint64(ts), op, raw, standard64.EncodeToString(proof)}, status, reply)
}

func (f *noticeFixture) publish(device string, data fields, status int) string {
	f.t.Helper()
	var reply struct {
		ID string `json:"notice_id"`
	}
	f.sync(device, "notice.publish", data, status, &reply)
	if status == 200 && uuid.Validate(reply.ID) != nil {
		f.t.Fatal("Missing durable notice receipt")
	}
	return reply.ID
}

func TestNoticesSourceSequenceAndRead(t *testing.T) {
	f := newNoticeFixture(t)
	u := fields{"issue_id": "issue-1", "seq": 1, "status": "open"}
	id := f.publish(f.a, u, 200)
	if f.publish(f.a, u, 200) != id {
		t.Fatal("Retry changed notice ID")
	}
	other := f.publish(f.b, u, 200)
	if other == id {
		t.Fatal("Merged different devices")
	}
	var page struct {
		Notices []noticeView
		Cursor  int64
		More    bool
	}
	f.call(f.token, "GET", "notices", nil, 200, &page)
	if len(page.Notices) != 2 || page.Notices[0].DeviceCode == page.Notices[1].DeviceCode || page.Notices[0].Origin != f.a || page.Notices[1].Origin != f.b || page.More {
		t.Fatal("Wrong origin or pagination")
	}
	f.call(f.other, "GET", "notices/"+id, nil, 404, nil)
	f.call(f.other, "POST", "notices/"+id+"/read", fields{"seq": 1}, 404, nil)
	f.call(f.token, "POST", "notices/"+id+"/read", fields{"seq": 1}, 204, nil)
	f.call(f.token, "GET", fmt.Sprintf("notices?cursor=%d", page.Cursor), nil, 200, &page)
	if len(page.Notices) != 1 || page.Notices[0].Read == 0 || page.Notices[0].Status != "open" {
		t.Fatal("Reading closed issue or cursor skipped mark")
	}
	u["seq"] = 2
	u["status"] = "blocked"
	f.publish(f.a, u, 200)
	u["status"] = "resolved"
	f.publish(f.a, u, 409)
	u["seq"] = 1
	f.publish(f.a, u, 200)
	f.call(f.token, "POST", "notices/"+id+"/read", fields{"seq": 1}, 409, nil)
	var item noticeView
	f.call(f.token, "GET", "notices/"+id, nil, 200, &item)
	if item.Sequence != 2 || item.Status != "blocked" || item.Read != 0 || item.Online {
		t.Fatal("Late receipt rewrote newer state")
	}
	u["origin_device_id"] = f.b
	f.publish(f.a, u, 400)
	delete(u, "origin_device_id")
	u["private_details"] = "irrelevant"
	f.publish(f.a, u, 400)
	f.exec("DELETE FROM devices WHERE id=?", f.a)
	f.call(f.token, "GET", "notices/"+id, nil, 404, nil)
}

func TestLatestUnreadNotice(t *testing.T) {
	f := newNoticeFixture(t)
	older := f.publish(f.a, fields{"issue_id": "older", "seq": 1, "status": "open"}, 200)
	newer := f.publish(f.b, fields{"issue_id": "newer", "seq": 1, "status": "blocked"}, 200)
	f.publish(f.b, fields{"issue_id": "resolved", "seq": 1, "status": "resolved"}, 200)
	latest := func(token string) []noticeView {
		var page struct{ Notices []noticeView }
		f.call(token, "GET", "notices?latest=1", nil, 200, &page)
		return page.Notices
	}
	if found := latest(f.token); len(found) != 1 || found[0].ID != newer {
		t.Fatalf("Expected latest actionable notice: %v", found)
	}
	if found := latest(f.other); len(found) != 0 {
		t.Fatal("Notice visible in another account")
	}
	f.call(f.token, "POST", "notices/"+newer+"/read", fields{"seq": 1, "action": "snooze"}, 204, nil)
	if found := latest(f.token); len(found) != 1 || found[0].ID != older {
		t.Fatalf("Expected older notice while the latest is snoozed: %v", found)
	}
	f.call(f.token, "POST", "notices/"+older+"/read", fields{"seq": 1}, 204, nil)
	if found := latest(f.token); len(found) != 0 {
		t.Fatal("Read notice shown as unread")
	}
}

func TestNoticesResolveActiveExecutor(t *testing.T) {
	f := newNoticeFixture(t)
	u := fields{"issue_id": "check", "seq": 1, "status": "open"}
	id := f.publish(f.a, u, 200)
	members, _ := json.Marshal([]string{f.a, f.b})
	f.exec(`INSERT INTO sync_sessions (account_id,session_id,workspace_id,executor,runtime_version,owner_device,epoch,lease_expires_at_ms,members)
        VALUES('owner','sid','w','agent','1',?,1,?,?)`, f.a, nowMS()+60000, string(members))
	u["logical_session_id"] = "sid"
	u["epoch"] = 1
	u["seq"] = 2
	u["status"] = "running"
	if f.publish(f.a, u, 200) != id {
		t.Fatal("binding created another notice")
	}
	f.exec("UPDATE sync_sessions SET owner_device=?,epoch=2", f.b)
	var n noticeView
	f.call(f.token, "GET", "notices/"+id, nil, 200, &n)
	if n.Executor != f.b || n.Origin != f.a || n.Epoch != 2 || n.Online {
		t.Fatal("incorrect handoff routing")
	}
	u["seq"] = 3
	u["status"] = "resolved"
	f.publish(f.a, u, 409)
	u["epoch"] = 2
	if f.publish(f.b, u, 200) != id {
		t.Fatal("handoff split issue")
	}
	f.exec("UPDATE sync_sessions SET lease_expires_at_ms=0")
	f.call(f.token, "GET", "notices/"+id, nil, 200, &n)
	if n.Executor != "" || n.Online || n.Status != "resolved" {
		t.Fatal("expired lease should have no target")
	}
	f.exec("DELETE FROM sync_sessions")
	f.call(f.token, "GET", "notices/"+id, nil, 404, nil)
}

func TestNoticesPaginationAndCursor(t *testing.T) {
	f := newNoticeFixture(t)
	for i := 0; i < 101; i++ {
		f.publish(f.a, fields{"issue_id": fmt.Sprintf("issue.%d", i), "seq": 1, "status": "open"}, 200)
	}
	var page struct {
		Notices []noticeView
		Cursor  int64
		More    bool
	}
	f.call(f.token, "GET", "notices", nil, 200, &page)
	if len(page.Notices) != 100 || !page.More {
		t.Fatal("Missing first page")
	}
	f.call(f.token, "GET", fmt.Sprintf("notices?cursor=%d", page.Cursor), nil, 200, &page)
	if len(page.Notices) != 1 || page.More || !strings.HasSuffix(page.Notices[0].IssueID, ".100") {
		t.Fatal("Missed last row")
	}
}

func TestNoticesLeaseBoundImports(t *testing.T) {
	f := newNoticeFixture(t)
	members, _ := json.Marshal([]string{f.a, f.b})
	f.exec(`INSERT INTO sync_sessions (account_id,session_id,workspace_id,executor,runtime_version,owner_device,epoch,lease_expires_at_ms,members)
        VALUES('owner','sid','w','agent','1',?,1,?,?)`, f.a, nowMS()+60000, string(members))
	id := f.publish(f.a, fields{"issue_id": "bound", "seq": 2, "status": "running", "logical_session_id": "sid", "epoch": 1}, 200)
	f.publish(f.a, fields{"issue_id": "local", "seq": 1, "status": "open"}, 200)
	op := "notice.bindings"
	q := fields{"logical_session_id": "sid", "epoch": 1}
	f.sync(f.b, op, q, 409, nil)
	f.exec("UPDATE sync_sessions SET owner_device=?,epoch=2", f.b)
	f.sync(f.a, op, q, 409, nil)
	f.sync(f.b, op, q, 409, nil)
	q["epoch"] = 2
	f.sync(f.a, op, q, 409, nil)
	var page struct {
		Notices []fields
		Before  int64 `json:"before_cursor"`
		More    bool
	}
	f.sync(f.b, op, q, 200, &page)
	if len(page.Notices) != 1 || page.More || page.Before <= 0 {
		t.Fatal("Missing or unrelated notice bindings")
	}
	v := page.Notices[0]
	if len(v) != 5 || v["notice_id"] != id || v["issue_id"] != "bound" || v["seq"] != float64(2) || v["status"] != "running" || v["created_ms"].(float64) <= 0 {
		t.Fatal("Unexpected binding fields")
	}
	q["before_cursor"] = page.Before
	f.sync(f.b, op, q, 200, &page)
	if len(page.Notices) != 0 {
		t.Fatal("Incorrect page boundary")
	}
	f.exec("UPDATE sync_sessions SET lease_expires_at_ms=0")
	f.sync(f.b, op, q, 409, nil)
	f.exec("UPDATE sync_sessions SET members='[]'")
	f.sync(f.b, op, q, 404, nil)
}
