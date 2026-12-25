package device

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"io"
	"testing"
	"time"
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
