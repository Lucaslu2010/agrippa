package central

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

type pushTransport func(*http.Request) (*http.Response, error)

func (h pushTransport) RoundTrip(r *http.Request) (*http.Response, error) { return h(r) }

func fakeAPNs(t *testing.T, handler pushTransport) *pushProvider {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	file := filepath.Join(dir, "key.p8")
	vault := filepath.Join(dir, "vault.key")
	if err := os.WriteFile(file, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: encoded}), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(vault, []byte(base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{5}, 32))), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AGRIPPA_APNS_SANDBOX_KEY_FILE", file)
	t.Setenv("AGRIPPA_APNS_SANDBOX_TEAM_ID", "ABCDEFGHIJ")
	t.Setenv("AGRIPPA_APNS_SANDBOX_KEY_ID", "0123456789")
	t.Setenv("AGRIPPA_APNS_PRODUCTION_KEY_FILE", "")
	t.Setenv("AGRIPPA_PUSH_VAULT_KEY_FILE", vault)
	t.Setenv("AGRIPPA_APNS_TOPIC", "com.example.fixture")
	provider, err := configurePush()
	if err != nil {
		t.Fatal(err)
	}
	provider.clients["sandbox"].http.Transport = handler
	return provider
}

func apnsReply(code int, body string) (*http.Response, error) {
	return &http.Response{StatusCode: code, Body: io.NopCloser(strings.NewReader(body))}, nil
}

func (f *noticeFixture) claim() *pushJob {
	f.t.Helper()
	job, err := f.s.claimPush(time.Now())
	if err != nil || job == nil {
		f.t.Fatalf("Missing queued job: %v", err)
	}
	return job
}
func (f *noticeFixture) deliver(job *pushJob) {
	f.t.Helper()
	if err := f.s.deliverPush(context.Background(), job); err != nil {
		f.t.Fatal(err)
	}
}
func (f *noticeFixture) expectCount(table string, count int) {
	f.t.Helper()
	var n int
	if err := f.s.db.QueryRow("SELECT count(*) FROM " + table).Scan(&n); err != nil || n != count {
		f.t.Fatalf("%s count %d want %d (%v)", table, n, count, err)
	}
}

func TestPushNotificationPrivacyAndPreferences(t *testing.T) {
	f := newNoticeFixture(t)
	target := "push/installations/" + uuid.NewString()
	body := fields{"token": strings.Repeat("ab", 32), "environment": "sandbox"}
	f.call(f.token, "PUT", target, body, 503, nil)
	sends := 0
	var id string
	f.s.config.push = fakeAPNs(t, func(r *http.Request) (*http.Response, error) {
		sends++
		if r.URL.Host != "api.sandbox.push.apple.com" || r.Header.Get("apns-topic") != "com.example.fixture" ||
			!strings.HasPrefix(r.Header.Get("Authorization"), "bearer ") || r.Header.Get("apns-collapse-id") != id ||
			r.URL.Path != "/3/device/"+strings.Repeat("ab", 32) {
			t.Fatal("Wrong push destination, identity or key")
		}
		raw, err := io.ReadAll(r.Body)
		var payload fields
		if err != nil || json.Unmarshal(raw, &payload) != nil || len(payload) != 2 || payload["notice_id"] != id ||
			!bytes.Contains(raw, []byte("Laptop")) || !bytes.Contains(raw, []byte("ABCD1000")) ||
			bytes.Contains(raw, []byte("private")) || bytes.Contains(raw, []byte("same-name")) {
			t.Fatal("Lock screen payload violated display contract")
		}
		return apnsReply(200, "")
	})
	body["aliases"] = fields{f.a: "Laptop"}
	f.call(f.token, "PUT", target, body, 204, nil)
	other := "push/installations/" + uuid.NewString()
	body["muted_device_ids"] = []string{f.a}
	body["token"] = strings.Repeat("cd", 32)
	f.call(f.token, "PUT", other, body, 204, nil)
	body["timezone"] = "Invalid/Zone"
	body["quiet_start"] = 0
	body["quiet_end"] = 1
	f.call(f.token, "PUT", other, body, 400, nil)
	update := fields{"issue_id": "private-id", "seq": 1, "status": "open"}
	id = f.publish(f.a, update, 200)
	f.publish(f.a, update, 200)
	f.expectCount("push_queue", 2)
	for i := 0; i < 2; i++ {
		job := f.claim()
		if strings.Contains(string(job.sealed), strings.Repeat("ab", 32)) {
			t.Fatal("Stored plaintext token")
		}
		f.deliver(job)
	}
	if sends != 1 {
		t.Fatal("Unexpected push count")
	}
	f.expectCount("push_queue WHERE state='accepted'", 1)
	f.expectCount("push_queue WHERE state='muted'", 1)
	update["seq"] = 2
	f.publish(f.a, update, 200)
	var n noticeView
	f.call(f.token, "GET", "notices/"+id, nil, 200, &n)
	if n.Read != 0 {
		t.Fatal("APNs acceptance cannot mean read")
	}
	f.expectCount("push_queue WHERE state='pending'", 0)
	update["seq"] = 3
	update["status"] = "blocked"
	f.publish(f.a, update, 200)
	j := f.claim()
	f.call(f.token, "POST", "notices/"+id+"/read", fields{"seq": 3}, 204, nil)
	f.deliver(j)
	if sends != 1 {
		t.Fatal("Read notice still sent")
	}
	f.expectCount("push_queue", 0)
	update["status"] = "resolved"
	update["seq"] = 4
	f.publish(f.a, update, 200)
	f.call(f.token, "GET", "notices/"+id, nil, 200, &n)
	if n.Read == 0 || n.Status != "resolved" {
		t.Fatal("Resolved issue should stay read")
	}
	f.expectCount("push_queue", 0)
	f.publish(f.a, fields{"issue_id": "next", "seq": 1, "status": "open"}, 200)
	stale := f.claim()
	f.publish(f.a, fields{"issue_id": "next", "seq": 2, "status": "resolved"}, 200)
	f.deliver(stale)
	if sends != 1 {
		t.Fatal("Sent a stale notification after resolution")
	}
	f.expectCount("push_queue", 0)
}

func TestPushStaleVersionRetryAndUnregister(t *testing.T) {
	f := newNoticeFixture(t)
	target := "push/installations/" + uuid.NewString()
	body := fields{"token": strings.Repeat("ef", 32), "environment": "sandbox"}
	calls := 0
	f.s.config.push = fakeAPNs(t, func(r *http.Request) (*http.Response, error) {
		calls++
		if calls == 1 {
			return apnsReply(503, `{"reason":"ServiceUnavailable"}`)
		}
		if calls == 2 {
			body["token"] = strings.Repeat("5d", 32)
			f.call(f.token, "PUT", target, body, 204, nil)
		}
		return apnsReply(410, `{"reason":"Unregistered"}`)
	})
	f.call(f.token, "PUT", target, body, 204, nil)
	f.publish(f.a, fields{"issue_id": "A", "seq": 1, "status": "open"}, 200)
	f.deliver(f.claim())
	f.publish(f.a, fields{"issue_id": "A", "seq": 2, "status": "running"}, 200)
	f.expectCount("push_queue WHERE state='pending' AND attempts=1 AND seq=2", 1)
	if j, err := f.s.claimPush(time.Now().Add(14 * time.Minute)); err != nil || j != nil {
		t.Fatal("Retried too early")
	}
	f.exec("UPDATE push_queue SET next_ms=0")
	f.deliver(f.claim())
	f.expectCount("push_installations", 1)
	f.publish(f.a, fields{"issue_id": "B", "seq": 1, "status": "open"}, 200)
	f.deliver(f.claim())
	f.expectCount("push_installations", 0)
	f.expectCount("push_queue", 0)
	if calls != 3 {
		t.Fatal("Unexpected retries")
	}
}

func TestPushLogoutAccountSwitchAndDelete(t *testing.T) {
	f := newNoticeFixture(t)
	f.s.config.push = fakeAPNs(t, func(r *http.Request) (*http.Response, error) {
		t.Fatal("Attempted to contact a revoked installation")
		return nil, nil
	})
	target := "push/installations/" + uuid.NewString()
	body := fields{"token": strings.Repeat("ce", 32), "environment": "sandbox"}
	f.call(f.token, "PUT", target, body, 204, nil)
	f.publish(f.a, fields{"issue_id": "issue", "seq": 1, "status": "open"}, 200)
	job := f.claim()
	f.call(f.other, "DELETE", target, nil, 204, nil)
	f.expectCount("push_installations", 1)
	f.call(f.other, "PUT", target, body, 204, nil)
	f.deliver(job)
	f.expectCount("push_queue", 0)
	f.call(f.other, "DELETE", target, nil, 204, nil)
	f.expectCount("push_installations", 0)
	f.call(f.token, "PUT", target, body, 204, nil)
	f.publish(f.a, fields{"issue_id": "issue.2", "seq": 1, "status": "open"}, 200)
	job = f.claim()
	f.call(f.token, "POST", "auth/logout", fields{}, 204, nil)
	f.deliver(job)
	f.expectCount("push_installations", 0)
	f.expectCount("push_queue", 0)
}

func TestPushQuietHours(t *testing.T) {
	start, end := 23*60, 7*60
	pref := pushPreferences{QuietStart: &start, QuietEnd: &end, Zone: "Asia/Singapore"}
	for hour, expected := range map[int]bool{14: false, 15: true, 16: true, 22: true, 23: false} {
		if pref.muted("device", "open", "normal", time.Date(2026, 1, 2, hour, 0, 0, 0, time.UTC)) != expected {
			t.Errorf("quiet hour mismatch for UTC %d", hour)
		}
	}
	pref = pushPreferences{CriticalOnly: true}
	if !pref.muted("device", "open", "normal", time.Now()) || pref.muted("device", "blocked", "normal", time.Now()) || pref.muted("device", "open", "critical", time.Now()) {
		t.Fatal("severity filter mismatch")
	}
}

func TestPushWorkerRestoresPendingQueue(t *testing.T) {
	f := newNoticeFixture(t)
	received := make(chan string, 2)
	provider := fakeAPNs(t, func(r *http.Request) (*http.Response, error) {
		received <- r.Header.Get("apns-collapse-id")
		return apnsReply(200, "")
	})
	f.s.config.push = provider
	target := "push/installations/" + uuid.NewString()
	f.call(f.token, "PUT", target, fields{"token": strings.Repeat("a1", 32), "environment": "sandbox"}, 204, nil)
	id := f.publish(f.a, fields{"issue_id": "restore", "seq": 1, "status": "open"}, 200)
	if err := f.s.Close(); err != nil {
		t.Fatal(err)
	}
	live, err := New(f.s.config)
	if err != nil {
		t.Fatal(err)
	}
	defer live.Close()
	select {
	case actual := <-received:
		if actual != id {
			t.Fatal("Wrong notification after restart")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Queue was lost on restart")
	}
	var state string
	for range 100 {
		if err := live.db.QueryRow("SELECT state FROM push_queue WHERE notice_id=?", id).Scan(&state); err != nil {
			t.Fatal(err)
		}
		if state == "accepted" {
			return
		}
		time.Sleep(time.Millisecond * 10)
	}
	t.Fatal("Worker missed delivery receipt")
}

func TestPushSnoozeIgnoreAndResume(t *testing.T) {
	f := newNoticeFixture(t)
	sent := 0
	f.s.config.push = fakeAPNs(t, func(*http.Request) (*http.Response, error) {
		sent++
		return apnsReply(200, "")
	})
	f.call(f.token, "PUT", "push/installations/"+uuid.NewString(), fields{"environment": "sandbox", "token": strings.Repeat("12", 32)}, 204, nil)
	publish := func(issue, state string, seq int) string {
		return f.publish(f.a, fields{"issue_id": issue, "seq": seq, "status": state}, 200)
	}
	id := publish("one", "open", 1)
	path := "notices/" + id
	snooze := fields{"seq": 1, "action": "snooze"}
	f.call(f.other, "POST", path+"/read", snooze, 404, nil)
	f.call(f.token, "POST", path+"/read", fields{"seq": 1, "action": "approve"}, 400, nil)
	job := f.claim()
	f.call(f.token, "POST", path+"/read", snooze, 204, nil)
	f.deliver(job)
	f.expectCount("push_queue", 0)
	var n noticeView
	f.call(f.token, "GET", path, nil, 200, &n)
	first := n.Snoozed
	if n.Read == 0 || n.Ignored || first-n.Read != time.Hour.Milliseconds() || sent != 0 {
		t.Fatal("Snooze failed")
	}
	f.call(f.token, "POST", path+"/read", snooze, 204, nil)
	f.call(f.token, "POST", path+"/read", fields{"seq": 1}, 204, nil)
	publish("one", "blocked", 2)
	f.call(f.token, "POST", path+"/read", snooze, 409, nil)
	f.call(f.token, "GET", path, nil, 200, &n)
	if n.Snoozed != first || n.Read == 0 {
		t.Fatal("Snooze drift")
	}
	f.expectCount("push_queue", 0)
	f.exec("UPDATE notices SET snoozed_until_ms=1")
	f.deliver(f.claim())
	f.call(f.token, "GET", path, nil, 200, &n)
	if n.Snoozed != 0 || n.Read != 0 || sent != 1 {
		t.Fatal("Missing reminder")
	}
	f.expectCount("push_queue WHERE state='accepted'", 1)
	f.call(f.token, "POST", path+"/read", fields{"seq": 2, "action": "ignore"}, 204, nil)
	f.call(f.token, "POST", path+"/read", fields{"seq": 2, "action": "snooze"}, 409, nil)
	publish("one", "resolved", 3)
	f.call(f.token, "GET", path, nil, 200, &n)
	if n.Snoozed != 0 || n.Read == 0 || !n.Ignored {
		t.Fatal("Ignored issue resurfaced")
	}
	f.expectCount("push_queue", 0)
	id = publish("two", "open", 1)
	f.expectCount("push_queue", 1)
	f.call(f.token, "POST", "notices/"+id+"/read", snooze, 204, nil)
	publish("two", "resolved", 2)
	f.expectCount("notices WHERE snoozed_until_ms>0", 0)
	f.expectCount("push_queue", 0)
	id = publish("three", "open", 1)
	f.call(f.token, "POST", "notices/"+id+"/read", snooze, 204, nil)
	f.exec("UPDATE notices SET snoozed_until_ms=1 WHERE id=?", id)
	f.call(f.token, "GET", "notices/"+id, nil, 200, &n)
	if n.Read != 0 || n.Snoozed != 0 || n.Ignored {
		t.Fatal("Inbox did not restore due unread bit")
	}
	f.expectCount("push_queue", 1)
}

// Explicit opt-in for reproducible reporting, without wall-clock assertions on CI.
func TestHeartbeatLatency(t *testing.T) {
	if os.Getenv("AGRIPPA_TEST_LATENCY") != "1" {
		t.Skip("enable AGRIPPA_TEST_LATENCY for latency sampling")
	}
	baseline, f := newNoticeFixture(t), newNoticeFixture(t)
	received := make(chan time.Time, 1)
	f.s.config.push = fakeAPNs(t, func(*http.Request) (*http.Response, error) {
		received <- time.Now()
		return apnsReply(200, "")
	})
	if err := f.s.Close(); err != nil {
		t.Fatal(err)
	}
	live, err := New(f.s.config)
	if err != nil {
		t.Fatal(err)
	}
	defer live.Close()
	f.s, f.handler = live, live.Handler(nil)
	f.call(f.token, "PUT", "push/installations/"+uuid.NewString(), fields{"environment": "sandbox", "token": strings.Repeat("ab", 32)}, 204, nil)
	var inbox, queued, provider, route []time.Duration
	for i := 0; i <= 30; i++ {
		event := fields{"issue_id": uuid.NewString(), "status": "open", "seq": 1}
		start := time.Now()
		baseline.publish(baseline.a, event, 200)
		a := time.Since(start)
		start = time.Now()
		id := f.publish(f.a, event, 200)
		b := time.Since(start)
		select {
		case when := <-received:
			if i > 0 {
				provider = append(provider, when.Sub(start))
			}
		case <-time.After(4 * time.Second):
			t.Fatal("Mock provider timed out")
		}
		start = time.Now()
		var item noticeView
		f.call(f.token, "GET", "notices/"+id, nil, 200, &item)
		if item.ID != id {
			t.Fatal("Wrong route")
		}
		if i > 0 {
			route = append(route, time.Since(start))
			inbox = append(inbox, a)
			queued = append(queued, b)
		}
	}
	p95 := func(samples []time.Duration) time.Duration { slices.Sort(samples); return samples[28] }
	t.Logf("30 pairs p95 inbox=%s queued=%s mockAPNs=%s route=%s", p95(inbox), p95(queued), p95(provider), p95(route))
}
