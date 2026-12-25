package central

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"agrippa/internal/agrippajson"
	"github.com/coder/websocket"
	"github.com/google/uuid"
)

func TestBearerLoginWithExistingRustPasswordHash(t *testing.T) {
	path := filepath.Join(t.TempDir(), "private", "accounts.sqlite")
	original, err := New(Config{Database: path})
	if err != nil {
		t.Fatal(err)
	}
	const hash = "$argon2id$v=19$m=19456,t=2,p=1$Zml4dHVyZS1zYWx0LTEyMw$QX1ZX2hL9VPPjrRrHMmcn3Lh7q3QcDPtFNgLT0EW43Y"
	if err := execute(original.db, "INSERT INTO accounts(id,username,password_hash) VALUES(?1,?2,?3)", "account-id", "existing", hash); err != nil {
		t.Fatal(err)
	}
	if err := original.Close(); err != nil {
		t.Fatal(err)
	}
	current, err := New(Config{Database: path, SessionTTL: time.Minute})
	if err != nil {
		t.Fatal(err)
	}
	defer current.Close()
	handler := current.Handler(nil)
	login := httptest.NewRequest(http.MethodPost, "/v1/auth/login", strings.NewReader(`{"username":"Existing","password":"synthetic-test-password"}`))
	login.Header.Set("Content-Type", "application/json")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, login)
	if response.Code != http.StatusOK {
		t.Fatalf("existing password login returned %d", response.Code)
	}
	var credentials struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &credentials); err != nil || credentials.Token == "" {
		t.Fatal("login did not return a bearer token")
	}
	me := httptest.NewRequest(http.MethodGet, "/v1/me", nil)
	me.Header.Set("Authorization", "Bearer "+credentials.Token)
	response = httptest.NewRecorder()
	handler.ServeHTTP(response, me)
	if response.Code != http.StatusOK || !strings.Contains(response.Body.String(), "account-id") {
		t.Fatalf("session did not resolve stored account: HTTP %d", response.Code)
	}
}

func TestExpiredSessionClosesSocketAndDeniesHTTP(t *testing.T) {
	s, err := New(Config{Database: filepath.Join(t.TempDir(), "state", "accounts.sqlite")})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	listener := httptest.NewServer(s.Handler(nil))
	defer listener.Close()
	owner, id, token := uuid.NewString(), uuid.NewString(), randomSecret()
	key, signing, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	if err := execute(s.db, "INSERT INTO accounts(id,username,password_hash) VALUES(?1,?2,?3)", owner, "owner", "fixture"); err != nil {
		t.Fatal(err)
	}
	if err := execute(s.db, "INSERT INTO devices(id,account_id,name,platform,public_key,last_seen_ms) VALUES(?1,?2,?3,?4,?5,?6)",
		id, owner, "fixture", "test", standard64.EncodeToString(key), nowMS()); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	client, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(listener.URL, "http")+"/v1/ws", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer client.CloseNow()
	_, wire, err := client.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var challenge struct {
		Challenge string `json:"challenge"`
	}
	if err := json.Unmarshal(wire, &challenge); err != nil || challenge.Challenge == "" {
		t.Fatal("socket did not issue a challenge")
	}
	expiry := nowMS() + 1500
	if err := execute(s.db, "INSERT INTO sessions(digest,account_id,expires_at_ms) VALUES(?1,?2,?3)", digest(token), owner, expiry); err != nil {
		t.Fatal(err)
	}
	proof := ed25519.Sign(signing, agrippajson.Tuple("agrippa-websocket-v1", id, challenge.Challenge))
	frame, err := json.Marshal(fields{"type": "auth", "token": token, "device_id": id, "proof": standard64.EncodeToString(proof)})
	if err != nil {
		t.Fatal(err)
	}
	if err := client.Write(ctx, websocket.MessageText, frame); err != nil {
		t.Fatal(err)
	}
	_, wire, err = client.Read(ctx)
	if err != nil || !strings.Contains(string(wire), `"type":"ready"`) {
		t.Fatalf("socket did not authenticate: %v", err)
	}
	for {
		if _, _, err := client.Read(ctx); err != nil {
			break
		}
	}
	if ctx.Err() != nil || nowMS() < expiry {
		t.Fatal("socket did not close at session expiry")
	}
	request := httptest.NewRequest(http.MethodGet, "/v1/me", nil)
	request.Header.Set("Authorization", "Bearer "+token)
	response := httptest.NewRecorder()
	s.Handler(nil).ServeHTTP(response, request)
	if response.Code != http.StatusUnauthorized {
		t.Fatalf("expired token returned HTTP %d", response.Code)
	}
}

func TestSocketFrameBudgetCountsControlFrames(t *testing.T) {
	budget := inboundBudget{invalidAuth: make(chan struct{}), exhausted: make(chan struct{})}
	if !budget.receive(false) {
		t.Fatal("rejected authentication frame")
	}
	for i := 0; i < 200; i++ {
		if !budget.receive(i%2 == 0) {
			t.Fatalf("rejected frame %d", i)
		}
	}
	if budget.receive(true) {
		t.Fatal("accepted frame after budget was exhausted")
	}
	select {
	case <-budget.exhausted:
	default:
		t.Fatal("exhausted reader did not signal the handler")
	}
}
