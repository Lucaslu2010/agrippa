package guardianhub

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"

	"agrippa/internal/gap"
	"github.com/pelletier/go-toml/v2"
)

const maxSettings = 1024 * 1024
const localEnvelope = "local-v1:"

type object map[string]any

type provider struct {
	ID       string   `toml:"id"`
	Base     string   `toml:"base_url"`
	Loopback bool     `toml:"allow_insecure_loopback"`
	Models   []string `toml:"models"`
	KeyEnv   string   `toml:"api_key_env"`
	key      string
}
type config struct {
	Providers []provider   `toml:"providers"`
	Proxy     *proxyConfig `toml:"proxy"`
}

type providerRecord struct {
	ID            string `json:"id"`
	Kind          string `json:"kind"`
	Adapter       string `json:"adapter"`
	DisplayName   string `json:"display_name"`
	Endpoint      string `json:"endpoint"`
	Loopback      bool   `json:"allow_insecure_loopback"`
	Paused        bool   `json:"paused"`
	CredentialRef string `json:"credential_ref"`
	LastRefreshMS uint64 `json:"last_refresh_ms"`
}
type settingsProfile struct {
	Revision    uint64           `json:"revision"`
	UpdatedAtMS uint64           `json:"updated_at_ms"`
	Providers   []providerRecord `json:"providers"`
	Hierarchy   []string         `json:"model_hierarchy"`
	Preferences json.RawMessage  `json:"preferences"`
	Encrypted   *string          `json:"encrypted_secrets,omitempty"`
}
type boundSecret struct {
	Endpoint *string `json:"endpoint"`
	Value    string  `json:"value"`
}
type settingsStore struct {
	path      string
	profile   settingsProfile
	key       gap.Key
	bootstrap bool
	lock      *os.File
}

func nowMS() uint64 { return uint64(max(0, time.Now().UnixMilli())) }
func envPath(env, file string) string {
	if path, ok := os.LookupEnv(env); ok {
		return path
	}
	home, err := os.UserHomeDir()
	if err != nil {
		home = "."
	}
	return filepath.Join(home, ".guardian", file)
}
func envFlag(name string) bool { _, ok := os.LookupEnv(name); return ok }
func strictJSON(data []byte, value any) error {
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if err := d.Decode(value); err != nil {
		return err
	}
	if d.Decode(new(any)) != io.EOF {
		return errors.New("unexpected JSON after object")
	}
	return nil
}
func loadConfig() (config, error) {
	path := envPath("GUARDIAN_HUB_CONFIG", "hub.toml")
	data, err := os.ReadFile(path)
	if err != nil {
		return config{}, fmt.Errorf("no config at %s", path)
	}
	var result config
	if toml.Unmarshal(data, &result) != nil || result.Providers == nil {
		return result, errors.New("invalid Hub configuration")
	}
	for _, p := range result.Providers {
		if _, err = providerURL(p.Base, p.Loopback); err != nil {
			return result, err
		}
	}
	return result, nil
}
func validateSettings(profile settingsProfile) error {
	if len(profile.Providers) > 128 {
		return errors.New("too many providers")
	}
	ids := make(map[string]bool, len(profile.Providers))
	for _, p := range profile.Providers {
		if p.ID == "" || len(p.ID) > 64 {
			return errors.New("invalid provider id")
		}
		for _, c := range p.ID {
			if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.ContainsRune("_.-", c)) {
				return errors.New("invalid provider id")
			}
		}
		if strings.TrimSpace(p.DisplayName) == "" || len(p.DisplayName) > 256 || p.Kind != "api" && p.Kind != "subscription" {
			return errors.New("invalid provider display name or kind")
		}
		if ids[p.ID] {
			return errors.New("duplicate provider id")
		}
		ids[p.ID] = true
		if p.Endpoint != "" {
			if _, err := providerURL(p.Endpoint, p.Loopback); err != nil {
				return err
			}
		} else if p.Kind != "subscription" {
			return errors.New("API provider requires an endpoint")
		}
	}
	return nil
}
func binding(p providerRecord) (*string, error) {
	if p.Endpoint == "" {
		return nil, nil
	}
	identity, err := providerIdentity(p.Endpoint, p.Loopback)
	return &identity, err
}
func samePtr[T comparable](a, b *T) bool {
	return a == nil && b == nil || a != nil && b != nil && *a == *b
}
func checkOwnerFile(path string) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return errors.New("settings files must be regular files, not symlinks")
	}
	if runtime.GOOS != "windows" && info.Mode().Perm()&0077 != 0 {
		return errors.New("settings file must be owner-only (0600)")
	}
	return nil
}
func readOwnerFile(path string) ([]byte, error) {
	if err := checkOwnerFile(path); err != nil {
		return nil, err
	}
	return gap.ReadPrivate(path, maxSettings)
}
func createOwnerFile(path string, data []byte) error {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer file.Close()
	if _, err = file.Write(data); err != nil {
		return err
	}
	return file.Sync()
}
func openSettings(path, legacy string, haveLegacy bool) (store *settingsStore, err error) {
	if filepath.Dir(path) == "." {
		return nil, errors.New("settings require a dedicated private directory")
	}
	if err = gap.CheckPrivateParent(path); err != nil {
		return nil, err
	}
	lockPath := path + ".lock"
	if err = checkOwnerFile(lockPath); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	lock, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	defer func() {
		if err != nil {
			lock.Close()
		}
	}()
	if tryLock(lock) != nil {
		return nil, errors.New("settings are in use by another Hub or local manager")
	}
	raw, err := readOwnerFile(path)
	bootstrap := errors.Is(err, os.ErrNotExist)
	if err != nil && !bootstrap {
		return nil, err
	}
	defer clear(raw)
	var profile settingsProfile
	if !bootstrap && strictJSON(raw, &profile) != nil {
		return nil, errors.New("invalid settings profile JSON")
	}
	if err = validateSettings(profile); err != nil {
		return nil, err
	}
	store = &settingsStore{path: path, profile: profile, bootstrap: bootstrap, lock: lock}
	keyPath := path + ".local-key"
	key, err := readOwnerFile(keyPath)
	if errors.Is(err, os.ErrNotExist) {
		if profile.Encrypted != nil && strings.HasPrefix(*profile.Encrypted, localEnvelope) {
			return nil, errors.New("local settings key is missing; restore it, do not regenerate")
		}
		rand.Read(store.key[:])
		err = createOwnerFile(keyPath, store.key[:])
	} else if err == nil {
		defer clear(key)
		if len(key) != len(store.key) {
			return nil, errors.New("invalid local settings key")
		}
		copy(store.key[:], key)
	}
	if err != nil {
		return nil, err
	}
	if profile.Encrypted == nil {
		return store, nil
	}
	if strings.HasPrefix(*profile.Encrypted, localEnvelope) {
		_, err = store.secrets()
		if err != nil {
			return nil, err
		}
		return store, nil
	}
	if !haveLegacy {
		return nil, errors.New("legacy credentials need GUARDIAN_KEY for one-time local migration")
	}
	plaintext, err := gap.Open(gap.DeriveSettingsKey(legacy), *profile.Encrypted, nil)
	if err != nil {
		return nil, errors.New("cannot decrypt legacy settings credentials")
	}
	defer clear(plaintext)
	var old map[string]string
	if json.Unmarshal(plaintext, &old) != nil {
		return nil, errors.New("invalid legacy credentials JSON")
	}
	secrets := make(map[string]boundSecret, len(old))
	for id, value := range old {
		var endpoint *string
		if i := slices.IndexFunc(profile.Providers, func(p providerRecord) bool { return p.ID == id }); i >= 0 {
			endpoint, err = binding(profile.Providers[i])
			if err != nil {
				return nil, err
			}
		}
		secrets[id] = boundSecret{Endpoint: endpoint, Value: value}
	}
	if err = createOwnerFile(path+".legacy-"+gap.NewID()+".bak", raw); err != nil {
		return nil, err
	}
	if err = store.commit(profile, secrets); err != nil {
		return nil, err
	}
	if _, err = store.secrets(); err != nil {
		return nil, err
	}
	fmt.Fprintln(os.Stderr, "[settings] migrated credentials to a local-only key; rotate previously shared provider keys")
	return store, nil
}
func (s *settingsStore) close() { clear(s.key[:]); s.lock.Close() }
func (s *settingsStore) secrets() (map[string]boundSecret, error) {
	result := make(map[string]boundSecret)
	if s.profile.Encrypted == nil {
		return result, nil
	}
	value, ok := strings.CutPrefix(*s.profile.Encrypted, localEnvelope)
	if !ok {
		return nil, errors.New("legacy settings envelope has not been migrated")
	}
	data, err := gap.Open(s.key, value, nil)
	if err != nil {
		return nil, errors.New("cannot open local credentials; restore the matching key/profile pair")
	}
	defer clear(data)
	if json.Unmarshal(data, &result) != nil || result == nil {
		return nil, errors.New("invalid local credentials map")
	}
	return result, nil
}
func (s *settingsStore) commit(candidate settingsProfile, secrets map[string]boundSecret) error {
	if err := validateSettings(candidate); err != nil {
		return err
	}
	candidate.Revision = s.profile.Revision
	if candidate.Revision < math.MaxUint64 {
		candidate.Revision++
	}
	candidate.UpdatedAtMS = nowMS()
	plain, err := json.Marshal(secrets)
	if err != nil {
		return err
	}
	defer clear(plain)
	sealed, err := gap.Seal(s.key, plain, nil)
	if err != nil {
		return err
	}
	candidate.Encrypted = gap.Pointer(localEnvelope + sealed)
	if candidate.Providers == nil {
		candidate.Providers = []providerRecord{}
	}
	if candidate.Hierarchy == nil {
		candidate.Hierarchy = []string{}
	}
	data, err := json.MarshalIndent(candidate, "", "  ")
	if err != nil {
		return err
	}
	if len(data) > maxSettings {
		return errors.New("settings profile exceeds size limit")
	}
	if err = gap.WritePrivateAtomic(s.path, data); err != nil {
		return err
	}
	s.profile = candidate
	s.bootstrap = false
	return nil
}
func (s *settingsStore) importProfile(candidate settingsProfile, supplied map[string]string) error {
	if candidate.Encrypted != nil {
		return errors.New("import plaintext secrets through private stdin, not an envelope")
	}
	if err := validateSettings(candidate); err != nil {
		return err
	}
	secrets, err := s.secrets()
	if err != nil {
		return err
	}
	endpoints := make(map[string]*string, len(candidate.Providers))
	for _, p := range candidate.Providers {
		endpoint, err := binding(p)
		if err != nil {
			return err
		}
		endpoints[p.ID] = endpoint
		if i := slices.IndexFunc(s.profile.Providers, func(old providerRecord) bool { return old.ID == p.ID }); i >= 0 {
			old, err := binding(s.profile.Providers[i])
			if err != nil {
				return err
			}
			if !samePtr(old, endpoint) {
				return errors.New("delete the existing provider before changing its endpoint")
			}
		}
	}
	for id := range secrets {
		if _, ok := endpoints[id]; !ok {
			delete(secrets, id)
		}
	}
	for id, value := range supplied {
		if len(value) == 0 || len(value) > 16384 {
			return errors.New("invalid provider credential length")
		}
		endpoint, ok := endpoints[id]
		if !ok {
			return errors.New("credential does not match an imported provider")
		}
		secrets[id] = boundSecret{Endpoint: endpoint, Value: value}
	}
	return s.commit(candidate, secrets)
}
func (s *settingsStore) metadata() object {
	providers := make([]object, 0, len(s.profile.Providers))
	for _, p := range s.profile.Providers {
		providers = append(providers, object{"id": p.ID, "kind": p.Kind, "adapter": p.Adapter, "display_name": p.DisplayName, "paused": p.Paused})
	}
	hierarchy := s.profile.Hierarchy
	if hierarchy == nil {
		hierarchy = []string{}
	}
	return object{"revision": s.profile.Revision, "updated_at_ms": s.profile.UpdatedAtMS, "credential_mode": "local_only", "providers": providers, "model_hierarchy": hierarchy}
}
func (s *settingsStore) bootstrapConfig(configured []provider) error {
	if !s.bootstrap {
		return nil
	}
	var profile settingsProfile
	for _, p := range configured {
		profile.Providers = append(profile.Providers, providerRecord{ID: p.ID, Kind: "api", Adapter: "openai_compatible", DisplayName: p.ID, Endpoint: p.Base, Loopback: p.Loopback, CredentialRef: p.KeyEnv})
	}
	return s.importProfile(profile, nil)
}
func (s *settingsStore) providers(configured []provider) ([]provider, error) {
	secrets, err := s.secrets()
	if err != nil {
		return nil, err
	}
	var result []provider
	for _, p := range s.profile.Providers {
		if p.Paused || p.Endpoint == "" {
			continue
		}
		identity, err := providerIdentity(p.Endpoint, p.Loopback)
		if err != nil {
			return nil, err
		}
		record := provider{ID: p.ID, Base: p.Endpoint, Loopback: p.Loopback, KeyEnv: p.CredentialRef}
		if secret := secrets[p.ID]; secret.Endpoint != nil && *secret.Endpoint == identity {
			record.key = secret.Value
		}
		for _, item := range configured {
			if item.ID == p.ID {
				if other, err := providerIdentity(item.Base, item.Loopback); err == nil && other == identity {
					record.Models = item.Models
				}
				break
			}
		}
		result = append(result, record)
	}
	return result, nil
}
func (s *settingsStore) markRefreshed(providerID string, time uint64) error {
	profile := s.profile
	profile.Providers = slices.Clone(profile.Providers)
	idx := slices.IndexFunc(profile.Providers, func(p providerRecord) bool { return p.ID == providerID })
	if idx < 0 {
		return errors.New("provider not found")
	}
	profile.Providers[idx].LastRefreshMS = time
	secrets, err := s.secrets()
	if err != nil {
		return err
	}
	return s.commit(profile, secrets)
}
func remoteSettingsWrite(kind gap.Kind) bool {
	switch kind {
	case gap.PutSettingsProfile, gap.CreateProvider, gap.UpdateProvider, gap.PauseProvider, gap.DeleteProvider, gap.TestProvider, gap.ProviderAuthStart, gap.ProviderAuthPoll, gap.ProviderAuthDisconnect, gap.RefreshModels:
		return true
	}
	return false
}
func settingsCommand(ctx context.Context, args []string, input io.Reader, output io.Writer) error {
	if len(args) != 1 || args[0] != "show" && args[0] != "import" && args[0] != "refresh" {
		return errors.New("usage: guardian-hub settings show|import|refresh (import reads JSON from stdin; no credentials in arguments)")
	}
	legacy, ok := os.LookupEnv("GUARDIAN_KEY")
	store, err := openSettings(envPath("GUARDIAN_SETTINGS_PROFILE", "settings-profile.json"), legacy, ok)
	if err != nil {
		return err
	}
	defer store.close()
	encode := func(v any) error { e := json.NewEncoder(output); e.SetIndent("", "  "); return e.Encode(v) }
	switch args[0] {
	case "show":
		return encode(store.metadata())
	case "import":
		data, err := io.ReadAll(io.LimitReader(input, maxSettings+1))
		if err != nil {
			return err
		}
		defer clear(data)
		if len(data) > maxSettings {
			return errors.New("settings import exceeds size limit")
		}
		var value struct {
			Profile *settingsProfile  `json:"profile"`
			Secrets map[string]string `json:"secrets"`
		}
		if strictJSON(data, &value) != nil || value.Profile == nil {
			return errors.New("invalid settings import JSON")
		}
		if err = store.importProfile(*value.Profile, value.Secrets); err != nil {
			return err
		}
		return encode(store.metadata())
	default:
		configured, err := loadConfig()
		if err != nil {
			return err
		}
		if err = store.bootstrapConfig(configured.Providers); err != nil {
			return err
		}
		providers, err := store.providers(nil)
		if err != nil {
			return err
		}
		models, err := openModels(envPath("GUARDIAN_MODEL_STATE", "models.json"))
		if err != nil {
			return err
		}
		failures := []string{}
		for _, p := range providers {
			names, err := discoverModels(ctx, p)
			if err != nil {
				failures = append(failures, p.ID)
				continue
			}
			stamp := nowMS()
			if err = models.refresh(newCatalog(p, names, stamp)); err != nil {
				return err
			}
			if err = store.markRefreshed(p.ID, stamp); err != nil {
				return err
			}
		}
		if err = encode(object{"settings": store.metadata(), "failed_providers": failures}); err != nil {
			return err
		}
		if len(failures) > 0 {
			return errors.New("some provider refreshes failed")
		}
		return nil
	}
}
