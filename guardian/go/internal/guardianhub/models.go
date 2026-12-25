package guardianhub

import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math"
	"os"
	"slices"
	"strings"
	"sync"

	"agrippa/internal/gap"
)

type providerCatalog struct {
	ProviderID       string   `json:"provider_id"`
	DisplayName      string   `json:"display_name"`
	APIType          string   `json:"api_type"`
	Endpoint         string   `json:"endpoint"`
	DiscoveredModels []string `json:"discovered_models"`
	LastRefreshMS    uint64   `json:"last_refresh_ms"`
}

func newCatalog(p provider, names []string, stamp uint64) providerCatalog {
	return providerCatalog{
		ProviderID: p.ID, DisplayName: p.ID, APIType: "openai_chat_completions",
		Endpoint: p.Base, DiscoveredModels: append([]string{}, names...), LastRefreshMS: stamp,
	}
}

type modelPreference struct {
	ProviderID string `json:"provider_id"`
	ModelID    string `json:"model_id"`
}

type modelHealth struct {
	ConsecutiveFailures uint32 `json:"consecutive_failures"`
	CooldownUntilMS     uint64 `json:"cooldown_until_ms"`
	LastSuccessMS       uint64 `json:"last_success_ms"`
	LastLatencyMS       uint64 `json:"last_latency_ms"`
}

type modelUsage struct {
	Requests       uint64 `json:"requests"`
	Failures       uint64 `json:"failures"`
	Fallbacks      uint64 `json:"fallbacks"`
	KnownTokens    uint64 `json:"known_tokens"`
	TotalLatencyMS uint64 `json:"total_latency_ms"`
}

type storedModels struct {
	Catalogs  map[string]providerCatalog `json:"catalogs"`
	Hierarchy []modelPreference          `json:"hierarchy"`
	Health    map[string]modelHealth     `json:"health"`
	Usage     map[string]modelUsage      `json:"usage"`
}

type modelStore struct {
	mu    sync.Mutex
	path  string
	state storedModels
}

func openModels(path string) (*modelStore, error) {
	exists, err := gap.EnsurePrivateFile(path)
	if err != nil {
		return nil, err
	}
	m := &modelStore{path: path}
	if exists {
		data, err := os.ReadFile(path)
		if err != nil {
			return nil, err
		}
		if err := json.Unmarshal(data, &m.state); err != nil {
			return nil, fmt.Errorf("parse model store %s", path)
		}
	}
	if m.state.Catalogs == nil {
		m.state.Catalogs = make(map[string]providerCatalog)
	}
	for id, catalog := range m.state.Catalogs {
		if catalog.DiscoveredModels == nil {
			catalog.DiscoveredModels = []string{}
			m.state.Catalogs[id] = catalog
		}
	}
	if m.state.Hierarchy == nil {
		m.state.Hierarchy = []modelPreference{}
	}
	if m.state.Health == nil {
		m.state.Health = make(map[string]modelHealth)
	}
	if m.state.Usage == nil {
		m.state.Usage = make(map[string]modelUsage)
	}
	return m, nil
}

// Only replace the in-memory state after the atomic write succeeds. Callers
// hold mu while selecting, mutating, and persisting the candidate state.
func (m *modelStore) commit(state storedModels) error {
	data, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	if err := gap.WritePrivateAtomic(m.path, data); err != nil {
		return err
	}
	m.state = state
	return nil
}

func (m *modelStore) refresh(catalog providerCatalog) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	next := m.state
	next.Catalogs = maps.Clone(next.Catalogs)
	catalog.DiscoveredModels = append([]string{}, catalog.DiscoveredModels...)
	next.Catalogs[catalog.ProviderID] = catalog
	return m.commit(next)
}

func (m *modelStore) enable(item modelPreference) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !slices.Contains(m.state.Catalogs[item.ProviderID].DiscoveredModels, item.ModelID) {
		return errors.New("model is not discovered for provider")
	}
	if slices.Contains(m.state.Hierarchy, item) {
		return nil
	}
	next := m.state
	next.Hierarchy = append(slices.Clone(next.Hierarchy), item)
	return m.commit(next)
}

func (m *modelStore) disable(item modelPreference) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	next := m.state
	next.Hierarchy = slices.DeleteFunc(slices.Clone(next.Hierarchy), func(preference modelPreference) bool {
		return preference == item
	})
	return m.commit(next)
}

func (m *modelStore) reorder(from, to int) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if from < 0 || to < 0 || from >= len(m.state.Hierarchy) || to >= len(m.state.Hierarchy) {
		return errors.New("model hierarchy index out of range")
	}
	next := m.state
	ranking := slices.Clone(next.Hierarchy)
	item := ranking[from]
	ranking = slices.Delete(ranking, from, from+1)
	next.Hierarchy = slices.Insert(ranking, to, item)
	return m.commit(next)
}

func (m *modelStore) hierarchy() []modelPreference {
	m.mu.Lock()
	defer m.mu.Unlock()
	return slices.Clone(m.state.Hierarchy)
}

func (m *modelStore) discoveredFor(id, endpoint string, loopback bool) []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	catalog, exists := m.state.Catalogs[id]
	if !exists {
		return nil
	}
	expected, err := providerIdentity(endpoint, loopback)
	if err != nil {
		return nil
	}
	bound, err := providerIdentity(catalog.Endpoint, loopback)
	if err != nil || bound != expected {
		return nil
	}
	return slices.Clone(catalog.DiscoveredModels)
}

func (m *modelStore) public() object {
	m.mu.Lock()
	defer m.mu.Unlock()
	catalogs := make(map[string]object, len(m.state.Catalogs))
	for id, catalog := range m.state.Catalogs {
		catalogs[id] = object{
			"provider_id": catalog.ProviderID, "display_name": catalog.DisplayName, "api_type": catalog.APIType,
			"discovered_models": slices.Clone(catalog.DiscoveredModels), "last_refresh_ms": catalog.LastRefreshMS,
		}
	}
	return object{"catalogs": catalogs, "hierarchy": slices.Clone(m.state.Hierarchy),
		"health": maps.Clone(m.state.Health), "usage": maps.Clone(m.state.Usage)}
}

type modelAttempt struct {
	ProviderID string
	ModelID    string
	Success    bool
	LatencyMS  uint64
	Tokens     *uint64
	Fallback   bool
}

func (a modelAttempt) record(m *modelStore) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	next := m.state
	next.Usage = maps.Clone(next.Usage)
	next.Health = maps.Clone(next.Health)
	key := a.ProviderID + "/" + a.ModelID
	usage := next.Usage[key]
	usage.Requests = addCounter(usage.Requests, 1)
	usage.TotalLatencyMS = addCounter(usage.TotalLatencyMS, a.LatencyMS)
	if a.Tokens != nil {
		usage.KnownTokens = addCounter(usage.KnownTokens, *a.Tokens)
	}
	if a.Fallback {
		usage.Fallbacks = addCounter(usage.Fallbacks, 1)
	}
	health := next.Health[key]
	health.LastLatencyMS = a.LatencyMS
	if a.Success {
		health.ConsecutiveFailures = 0
		health.CooldownUntilMS = 0
		health.LastSuccessMS = nowMS()
	} else {
		usage.Failures = addCounter(usage.Failures, 1)
		if health.ConsecutiveFailures < math.MaxUint32 {
			health.ConsecutiveFailures++
		}
		if health.ConsecutiveFailures >= 3 {
			health.CooldownUntilMS = addCounter(nowMS(), 60_000)
		}
	}
	next.Usage[key], next.Health[key] = usage, health
	return m.commit(next)
}

func addCounter(amount, change uint64) uint64 {
	if amount > math.MaxUint64-change {
		return math.MaxUint64
	}
	return amount + change
}

type failureClass uint8

const (
	temporaryNetwork failureClass = iota
	timeoutFailure
	rateLimit
	providerOverload
	serverError
	authentication
	invalidRequest
	modelUnavailable
	contextLimit
)

func (f failureClass) retryable() bool { return f <= serverError }

func classify(message string) failureClass {
	message = strings.ToLower(message)
	has := func(needles ...string) bool {
		for _, needle := range needles {
			if strings.Contains(message, needle) {
				return true
			}
		}
		return false
	}
	switch {
	case has("401", "403", "api_key", "authentication"):
		return authentication
	case has("context") && has("limit", "length"):
		return contextLimit
	case has("model_not_found", "model unavailable", "404"):
		return modelUnavailable
	case has("400", "422", "invalid request"):
		return invalidRequest
	case has("429", "rate limit"):
		return rateLimit
	case has("overload", "capacity", "529"):
		return providerOverload
	case has("500", "502", "503", "504"):
		return serverError
	case has("timeout", "timed out"):
		return timeoutFailure
	default:
		return temporaryNetwork
	}
}
