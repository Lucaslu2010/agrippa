package guardianhub

import (
	"encoding/json"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"agrippa/internal/gap"
)

func TestModelStoreLoadsAndPersistsExistingRanking(t *testing.T) {
	path := filepath.Join(t.TempDir(), "private", "models.json")
	const snapshot = `{"catalogs":{"fixture":{"provider_id":"fixture","display_name":"Fixture","api_type":"openai_chat_completions","endpoint":"https://old-provider.example/v1","discovered_models":["a","b"],"last_refresh_ms":7}},"hierarchy":[{"provider_id":"fixture","model_id":"b"}],"health":{},"usage":{}}`
	if err := gap.WritePrivateAtomic(path, []byte(snapshot)); err != nil {
		t.Fatal(err)
	}
	m, err := openModels(path)
	if err != nil {
		t.Fatal(err)
	}
	a, b := modelPreference{"fixture", "a"}, modelPreference{"fixture", "b"}
	if got := m.hierarchy(); !slices.Equal(got, []modelPreference{b}) {
		t.Fatalf("stored ranking lost: %v", got)
	}
	if got := m.discoveredFor("fixture", "https://old-provider.example:443/v1/", false); !slices.Equal(got, []string{"a", "b"}) {
		t.Fatalf("missing catalog bound to the same endpoint: %v", got)
	}
	if got := m.discoveredFor("fixture", "https://new-provider.example/v1", false); len(got) != 0 {
		t.Fatal("catalog reused after changing provider endpoint")
	}
	if err := m.enable(a); err != nil {
		t.Fatal(err)
	}
	if err := m.reorder(1, 0); err != nil {
		t.Fatal(err)
	}
	tokens := uint64(12)
	if err := (modelAttempt{ProviderID: b.ProviderID, ModelID: b.ModelID, Success: true, Tokens: &tokens, Fallback: true}).record(m); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 3; i++ {
		if err := (modelAttempt{ProviderID: a.ProviderID, ModelID: a.ModelID, LatencyMS: 4}).record(m); err != nil {
			t.Fatal(err)
		}
	}
	reopened, err := openModels(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := reopened.hierarchy(); !slices.Equal(got, []modelPreference{a, b}) {
		t.Fatalf("health changed persisted ranking: %v", got)
	}
	metadata, err := json.Marshal(reopened.public())
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(metadata), "old-provider.example") ||
		!strings.Contains(string(metadata), `"known_tokens":12`) ||
		!strings.Contains(string(metadata), `"consecutive_failures":3`) {
		t.Fatalf("invalid public model metadata: %s", metadata)
	}
}
