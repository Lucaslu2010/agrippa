package gap

import (
	"bufio"
	"context"
	"encoding/json"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func privateTestDir(t *testing.T) string {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(root, 0o700); err != nil {
		t.Fatal(err)
	}
	return root
}

func goRelay(t *testing.T, auth Key, path string) string {
	t.Helper()
	tcp, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- ServeRelay(tcp, auth, path) }()
	t.Cleanup(func() {
		tcp.Close()
		if err := <-done; err != nil && !strings.Contains(err.Error(), "use of closed network connection") {
			t.Errorf("relay lifecycle: %v", err)
		}
	})
	return "ws://" + tcp.Addr().String()
}

func connectForTest(t *testing.T, server, id string, group Key) *Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	for {
		conn, err := Connect(ctx, server, id, group, nil, TransportPolicy{true})
		if err == nil {
			t.Cleanup(func() { conn.Close() })
			return conn
		}
		select {
		case <-ctx.Done():
			t.Fatalf("connect %s to relay: %v", id, err)
		case <-time.After(10 * time.Millisecond):
		}
	}
}

func TestRelayPreservesOfflineDeliveryAndHistory(t *testing.T) {
	group := DeriveKey("synthetic Go and Rust relay test")
	path := filepath.Join(privateTestDir(t), "relay.sqlite3")
	run := func(t *testing.T, first bool) {
		server := goRelay(t, DeriveRelayAuthKey(group), path)
		ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
		defer cancel()
		target := "receiver"
		if first {
			target = "sender"
		}
		peer := connectForTest(t, server, target, group)
		if first {
			request := NewDraft("sender", "receiver", TaskSend, map[string]string{"prompt": "sealed offline request"})
			request.ID = "offline-request"
			request.ConversationID = Pointer("test-conversation")
			request.Sequence = Pointer(uint64(700))
			if err := peer.SendDraft(ctx, request); err != nil {
				t.Fatal(err)
			}
		} else {
			envelope, body, err := peer.Receive(ctx)
			if err != nil || envelope.Frame.ID != "offline-request" || envelope.RelayCursor != nil || !strings.Contains(string(body), "sealed offline request") {
				t.Fatalf("offline delivery mismatch: %+v, %s, %v", envelope, body, err)
			}
			if err := peer.Acknowledge(ctx, envelope.Frame); err != nil {
				t.Fatal(err)
			}
			// A separate subscriber has an independent seen window.
			peer = connectForTest(t, server, "observer", group)
		}
		replay := NewDraft(peer.ID(), "bus", SyncConversation, map[string]any{})
		replay.ConversationID = Pointer("test-conversation")
		if err := peer.SendDraft(ctx, replay); err != nil {
			t.Fatal(err)
		}
		envelope, body, err := peer.Receive(ctx)
		if err != nil || envelope.Frame.ID != "offline-request" || envelope.RelayCursor == nil ||
			*envelope.RelayCursor != 1 || envelope.Frame.Sequence == nil || *envelope.Frame.Sequence != 700 ||
			!strings.Contains(string(body), "sealed offline request") {
			t.Fatalf("archive delivery mismatch: %+v, %s, %v", envelope, body, err)
		}
	}
	t.Run("beforeRestart", func(t *testing.T) { run(t, true) })
	t.Run("afterRestart", func(t *testing.T) { run(t, false) })
}

func TestRustProbeInteroperability(t *testing.T) {
	executable := os.Getenv("GAP_TEST_RUST_PROBE")
	if executable == "" {
		t.Skip("set GAP_TEST_RUST_PROBE to the existing Rust probe")
	}
	const passphrase = "synthetic probe credential"
	group := DeriveKey(passphrase)
	path := filepath.Join(privateTestDir(t), "relay.sqlite3")
	server := goRelay(t, DeriveRelayAuthKey(group), path)
	worker := connectForTest(t, server, "fixture", group)
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, executable, "ask", "fixture")
	cmd.Env = append(os.Environ(), "GUARDIAN_BUS="+server, "GUARDIAN_KEY="+passphrase, "GUARDIAN_ALLOW_INSECURE_LOOPBACK=true")
	type completion struct {
		output []byte
		err    error
	}
	done := make(chan completion, 1)
	go func() {
		output, err := cmd.CombinedOutput()
		done <- completion{output, err}
	}()
	envelope, body, err := worker.Receive(ctx)
	if err != nil {
		result := <-done
		t.Fatalf("Rust request: %v. %s (%v)", err, result.output, result.err)
	}
	var ask map[string]string
	if json.Unmarshal(body, &ask) != nil || ask["q"] != "projects" {
		t.Fatal("Rust probe request did not decrypt")
	}
	if err := worker.Reply(ctx, envelope.Frame, Answer, map[string]any{"projects": []string{"go-relay"}, "terminals": []string{}}); err != nil {
		t.Fatal(err)
	}
	result := <-done
	if result.err != nil || !strings.Contains(string(result.output), "go-relay") {
		t.Fatalf("Rust probe did not decrypt Go response: %s (%v)", result.output, result.err)
	}
}

func TestGoRelayOpensRustWALAfterHardExit(t *testing.T) {
	bin := os.Getenv("GAP_TEST_RUST_BUS")
	if bin == "" {
		t.Skip("set GAP_TEST_RUST_BUS to the existing Rust relay")
	}
	group := DeriveKey("synthetic WAL compatibility test")
	auth := DeriveRelayAuthKey(group)
	path := filepath.Join(privateTestDir(t), "relay.sqlite3")
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, "127.0.0.1:0")
	cmd.Env = append(os.Environ(), "GUARDIAN_BUS_STATE="+path,
		"GUARDIAN_BUS_LEGACY_STATE="+path+".absent", "GUARDIAN_BUS_AUTH_KEY="+EncodeKey(auth))
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	}()
	line, err := bufio.NewReader(stdout).ReadString('\n')
	if err != nil {
		t.Fatalf("start Rust relay: %v", err)
	}
	address, _, ok := strings.Cut(strings.TrimPrefix(line, "gap-bus v2 listening on "), ";")
	if !ok {
		t.Fatalf("parse Rust relay address: %q", line)
	}
	sender := connectForTest(t, "ws://"+address, "sender", group)
	request := NewDraft("sender", "receiver", TaskSend, map[string]string{"prompt": "retained by Rust"})
	request.ConversationID = Pointer("conversation")
	if err := sender.SendDraft(ctx, request); err != nil {
		t.Fatal(err)
	}
	replay := NewDraft("sender", "bus", SyncConversation, map[string]any{})
	replay.ConversationID = request.ConversationID
	if err := sender.SendDraft(ctx, replay); err != nil {
		t.Fatal(err)
	}
	observed, _, err := sender.Receive(ctx)
	if err != nil || observed.Frame.ID != request.ID || observed.RelayCursor == nil {
		t.Fatalf("Rust relay did not confirm archive persistence: %v", err)
	}
	if err := cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	_ = cmd.Wait()
	server := goRelay(t, auth, path)
	receiver := connectForTest(t, server, "receiver", group)
	retained, body, err := receiver.Receive(ctx)
	if err != nil || retained.Frame.ID != request.ID || retained.RelayCursor != nil || !strings.Contains(string(body), "retained by Rust") {
		t.Fatalf("Go relay did not recover the Rust delivery: %+v, %s, %v", retained, body, err)
	}
}
