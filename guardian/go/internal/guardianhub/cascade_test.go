package guardianhub

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

func TestOfflineRefreshPersistsCatalogWithoutLeakingCredential(t *testing.T) {
	const key = "synthetic-discovery-key"
	providerServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if got := r.Header.Get("Authorization"); got != "Bearer "+key || r.URL.Path != "/v1/models" {
			t.Error("offline refresh did not use the configured provider")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		_, _ = fmt.Fprint(w, `{"data":[{"id":"fixture-model"}]}`)
	}))
	defer providerServer.Close()
	private := filepath.Join(t.TempDir(), "private")
	if err := os.Mkdir(private, 0o700); err != nil {
		t.Fatal(err)
	}
	config, modelPath := filepath.Join(private, "hub.toml"), filepath.Join(private, "models.json")
	const keyEnv = "AGRIPPA_TEST_HUB_DISCOVERY_KEY"
	text := fmt.Sprintf("[[providers]]\nid = 'fixture'\nbase_url = '%s/v1'\nallow_insecure_loopback = true\nmodels = []\napi_key_env = '%s'\n", providerServer.URL, keyEnv)
	if err := os.WriteFile(config, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv(keyEnv, key)
	t.Setenv("GUARDIAN_HUB_CONFIG", config)
	t.Setenv("GUARDIAN_MODEL_STATE", modelPath)
	t.Setenv("GUARDIAN_SETTINGS_PROFILE", filepath.Join(private, "settings.json"))
	var output bytes.Buffer
	if err := settingsCommand(context.Background(), []string{"refresh"}, strings.NewReader(""), &output); err != nil {
		t.Fatal(err)
	}
	for _, privateValue := range []string{key, keyEnv, providerServer.URL, "encrypted_secrets"} {
		if strings.Contains(output.String(), privateValue) {
			t.Fatal("offline refresh leaked a private setting")
		}
	}
	store, err := openModels(modelPath)
	if err != nil {
		t.Fatal(err)
	}
	if models := store.discoveredFor("fixture", providerServer.URL+"/v1", true); !slices.Equal(models, []string{"fixture-model"}) {
		t.Fatalf("offline refresh did not persist the catalog: %q", models)
	}
}

func TestProviderRedirectsNeverForwardCredentials(t *testing.T) {
	var reached atomic.Bool
	trap := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { reached.Store(true) }))
	defer trap.Close()
	const secret = "synthetic-key-for-redirect-test"
	var count atomic.Int32
	source := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		count.Add(1)
		if r.Header.Get("Authorization") != "Bearer "+secret {
			t.Error("original destination did not receive the configured credential")
		}
		if r.URL.Path == "/disabled/chat/completions" && !r.URL.IsAbs() {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		w.Header().Set("Location", trap.URL+"/capture")
		w.WriteHeader(http.StatusTemporaryRedirect)
		_, _ = fmt.Fprintln(w, secret)
	}))
	defer source.Close()
	p := provider{ID: "fixture", Base: source.URL, Loopback: true, Models: []string{"a"}, key: secret}
	ctx := context.Background()
	check := func(err error) {
		t.Helper()
		if err == nil || !strings.Contains(err.Error(), "307") || strings.Contains(err.Error(), secret) {
			t.Fatalf("redirect surface did not return sanitized HTTP status: %v", err)
		}
	}
	_, err := discoverModels(ctx, p)
	check(err)
	c, err := newCascade([]provider{p}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	_, _, err = c.tryModel(ctx, p, "a", "system", "user")
	check(err)
	for _, route := range []string{routeProxy, routeDirectThenProxy} {
		target := p
		target.Base = source.URL + "/disabled"
		config := &proxyConfig{Mode: proxyGuardian, Route: route, ProxyURL: source.URL}
		c, err := newCascade([]provider{target}, nil, config)
		if err != nil {
			t.Fatal(err)
		}
		_, _, err = c.tryModel(ctx, target, "a", "system", "user")
		check(err)
	}
	if got := count.Load(); got != 5 || reached.Load() {
		t.Fatalf("unexpected redirect traffic: sent=%d redirected=%v", got, reached.Load())
	}
}

func TestProviderCascadePreservesRankingAndReportsAttempts(t *testing.T) {
	var mu sync.Mutex
	var seen []string
	calls := 0
	source := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/chat/completions" {
			t.Errorf("base path lost: %s", r.URL.Path)
		}
		var request struct {
			Model string `json:"model"`
		}
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Error("inference was not JSON")
			http.Error(w, "bad fixture request", 400)
			return
		}
		mu.Lock()
		defer mu.Unlock()
		seen = append(seen, request.Model)
		if request.Model == "first" {
			calls++
			if calls == 1 {
				w.Header().Set("Retry-After", "0")
				w.WriteHeader(http.StatusTooManyRequests)
			} else {
				w.WriteHeader(http.StatusUnauthorized)
			}
			return
		}
		_, _ = fmt.Fprint(w, `{"choices":[{"message":{"content":"fallback reply"}}],"usage":{"total_tokens":12}}`)
	}))
	defer source.Close()
	base := source.URL + "/v1"
	providers := []provider{
		{ID: "second", Base: base, Loopback: true, Models: []string{"second"}},
		{ID: "first", Base: base, Loopback: true, Models: []string{"first", "skip"}},
	}
	c, err := newCascade(providers, []modelPreference{{"first", "first"}, {"first", "skip"}, {"second", "second"}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	text, attempts, err := c.chat(context.Background(), "system", "user")
	if err != nil || text != "fallback reply" || len(attempts) != 3 {
		t.Fatalf("cascade: reply=%q attempts=%d error=%v", text, len(attempts), err)
	}
	if last := attempts[2]; !last.Success || !last.Fallback || last.Tokens == nil || *last.Tokens != 12 {
		t.Fatalf("fallback usage missing: %+v", last)
	}
	mu.Lock()
	defer mu.Unlock()
	if !slices.Equal(seen, []string{"first", "first", "second"}) {
		t.Fatalf("unexpected model routing: %q", seen)
	}
}
