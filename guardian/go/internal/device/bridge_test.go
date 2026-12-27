package device

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"agrippa/internal/companion"
)

func TestBridgeShutdownWithOpenInput(t *testing.T) {
	reader, writer := io.Pipe()
	defer writer.Close()
	defer reader.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	var output bytes.Buffer
	done := make(chan error, 1)
	go func() { done <- Run(ctx, Options{}, reader, &output) }()
	const input = `{"id":13,"command":"devices","password":"disposable-secret"}
{"id":"end","command":"shutdown"}
`
	if _, err := io.WriteString(writer, input); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal("bridge waited for EOF after shutdown")
	}
	if bytes.Contains(output.Bytes(), []byte("disposable-secret")) {
		t.Fatal("malformed command disclosed its input")
	}
	decoder := json.NewDecoder(&output)
	var state, invalid, shutdown object
	for _, value := range []*object{&state, &invalid, &shutdown} {
		if err := decoder.Decode(value); err != nil {
			t.Fatal(err)
		}
	}
	if state["status"] != "signed_out" || invalid["id"] != float64(13) || invalid["ok"] != false || shutdown["id"] != "end" || shutdown["ok"] != true {
		t.Fatal("unexpected bridge state or result sequence")
	}
}

func TestPeerEnvelopeMatchesRequestAndDirection(t *testing.T) {
	keyA, seedA, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	keyB, seedB, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	const account, local, remote, epoch = "same account", "a", "b", "session"
	a, err := ephemeralFor(seedA, account, local, remote, epoch)
	if err != nil {
		t.Fatal(err)
	}
	b, err := ephemeralFor(seedB, account, remote, local, epoch)
	if err != nil {
		t.Fatal(err)
	}
	otherPublic, err := verifyHello(b64.EncodeToString(keyB), account, local, remote, epoch, b.hello)
	if err != nil {
		t.Fatal(err)
	}
	firstPublic, err := verifyHello(b64.EncodeToString(keyA), account, remote, local, epoch, a.hello)
	if err != nil {
		t.Fatal(err)
	}
	send, err := a.establish(otherPublic, b.hello, account, local, remote, epoch)
	if err != nil {
		t.Fatal(err)
	}
	receive, err := b.establish(firstPublic, a.hello, account, remote, local, epoch)
	if err != nil {
		t.Fatal(err)
	}
	sealed, err := send.seal(peerMessage{Type: "request", ID: "request", Method: "ping", Payload: json.RawMessage(`{"hello":true}`)})
	if err != nil {
		t.Fatal(err)
	}
	if decoded, err := receive.open(sealed); err != nil || decoded.ID != "request" || decoded.Method != "ping" {
		t.Fatalf("authenticated request did not arrive intact: %v", err)
	}
	if _, err := send.open(sealed); err == nil {
		t.Fatal("sent request was accepted in the reply direction")
	}
	sealed.MessageID = "changed"
	if _, err := receive.open(sealed); err == nil {
		t.Fatal("changed request ID was accepted")
	}
}

type noticeTransport func(*http.Request) (*http.Response, error)

func (f noticeTransport) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func TestBridgeNoticePublicationAndOpaqueRemoteActions(t *testing.T) {
	out := make(chan []byte, 8)
	b := bridge{online: true, ctx: t.Context(), output: out, wire: make(chan []byte, 1),
		credentials: &credentials{Token: "fixture", DeviceID: "source", Seed: b64.EncodeToString(make([]byte, 32))}}
	var sent int
	b.api = &api{origin: "https://central.test", http: &http.Client{Transport: noticeTransport(func(r *http.Request) (*http.Response, error) {
		sent++
		var v struct {
			Device  string          `json:"device_id"`
			Op      string          `json:"operation"`
			Nonce   string          `json:"nonce"`
			Time    int64           `json:"timestamp_ms"`
			Payload json.RawMessage `json:"payload"`
			Proof   string          `json:"proof"`
		}
		if r.URL.Path != "/v1/sync" || r.Header.Get("Authorization") != "Bearer fixture" || json.NewDecoder(r.Body).Decode(&v) != nil ||
			v.Device != "source" || v.Op != "notice.publish" || v.Time <= 0 || v.Nonce == "" {
			t.Fatal("Unexpected publish request")
		}
		key, err := b.credentials.identity()
		if err != nil || sign(key, wireTuple("agrippa-sync-v1", v.Device, v.Nonce, v.Time, v.Op, v.Payload)) != v.Proof {
			t.Fatal("Invalid signature")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"notice_id":"receipt","seq":1}`))}, nil
	})}}
	cmd, err := parseCommand([]byte(`{"id":7,"command":"sync","operation":"notice.publish","payload":{"issue_id":"new","seq":1,"status":"open"}}`))
	if err != nil {
		t.Fatal(err)
	}
	b.command(cmd)
	var reply struct {
		OK     bool
		Result struct {
			ID  string `json:"notice_id"`
			Seq int
		}
	}
	if json.Unmarshal(<-out, &reply) != nil || !reply.OK || reply.Result.ID != "receipt" || reply.Result.Seq != 1 {
		t.Fatal("Lost or wrapped receipt")
	}

	private, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	key, err := companion.ParseDesktopKey(base64.RawURLEncoding.EncodeToString(private.PublicKey().Bytes()))
	if err != nil {
		t.Fatal(err)
	}
	for _, action := range []string{"settings.read", "settings.patch", "settings.result", "notice.open"} {
		reqID := uuid()
		sealed, replyKey, err := key.Seal("source", reqID, []byte(`{"action":"`+action+`"}`))
		if err != nil {
			t.Fatal(err)
		}
		replyKey.Clear()
		event := netEvent{frame: frame{Type: "companion_request", RequestID: reqID, Payload: sealed}}
		b.network(event)
		var forwarded struct {
			RequestID string `json:"request_id"`
			Payload   string
		}
		if json.Unmarshal(<-out, &forwarded) != nil || forwarded.RequestID != reqID || forwarded.Payload != sealed {
			t.Fatal("Envelope changed in transit")
		}
		if _, err := parseCommand([]byte(`{"id":8,"command":"` + action + `"}`)); err == nil {
			t.Fatal("Accepted plaintext remote command")
		}
		b.online = false
		b.network(event)
		if len(out) > 0 {
			t.Fatal("Delivered a request after disconnect")
		}
		b.online = true
	}
	b.online = false
	b.command(cmd)
	if json.Unmarshal(<-out, &reply) != nil || reply.OK || sent != 1 {
		t.Fatal("Publish while offline")
	}
}
