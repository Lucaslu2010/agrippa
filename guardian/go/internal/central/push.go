package central

import (
	"crypto/aes"
	"crypto/cipher"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"slices"
	"strings"
	"time"
	_ "time/tzdata"
	"unicode"

	"github.com/google/uuid"
)

// An installation is distinct from the source desktop. Its login session is
// the authority for all deliveries, so logout/revocation cascades to queued jobs.
type pushPreferences struct {
	Muted        []string          `json:"muted_device_ids,omitempty"`
	QuietStart   *int              `json:"quiet_start,omitempty"`
	QuietEnd     *int              `json:"quiet_end,omitempty"`
	Zone         string            `json:"timezone,omitempty"`
	CriticalOnly bool              `json:"critical_only,omitempty"`
	Aliases      map[string]string `json:"aliases,omitempty"`
}

type pushRegistration struct {
	Token       string `json:"token"`
	Environment string `json:"environment"`
	pushPreferences
}

func (p pushPreferences) valid() bool {
	if len(p.Muted) > 128 || len(p.Aliases) > 128 || len(p.Zone) > 128 || (p.QuietStart == nil) != (p.QuietEnd == nil) {
		return false
	}
	if p.QuietStart != nil {
		if *p.QuietStart < 0 || *p.QuietStart >= 1440 || *p.QuietEnd < 0 || *p.QuietEnd >= 1440 || p.Zone == "" || p.Zone == "Local" {
			return false
		}
		if _, err := time.LoadLocation(p.Zone); err != nil {
			return false
		}
	}
	for _, d := range p.Muted {
		if uuid.Validate(d) != nil {
			return false
		}
	}
	for d, alias := range p.Aliases {
		if uuid.Validate(d) != nil || len(alias) > 96 || strings.TrimSpace(alias) == "" || strings.ContainsFunc(alias, func(r rune) bool { return unicode.IsControl(r) || unicode.Is(unicode.Cf, r) }) {
			return false
		}
	}
	return true
}

func (p pushPreferences) muted(device, status, severity string, now time.Time) bool {
	if slices.Contains(p.Muted, device) || (p.CriticalOnly && status != "blocked" && severity != "critical") {
		return true
	}
	if p.QuietStart == nil {
		return false
	}
	zone, err := time.LoadLocation(p.Zone)
	if err != nil {
		return true
	}
	local := now.In(zone)
	minute := local.Hour()*60 + local.Minute()
	start, end := *p.QuietStart, *p.QuietEnd
	if start > end {
		return minute >= start || minute < end
	}
	return minute >= start && minute < end
}

type pushProvider struct {
	vault   cipher.AEAD
	clients map[string]*appleProvider
	topic   string
}

func privatePushFile(path string) ([]byte, error) {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() > 16384 {
		return nil, errors.New("APNs key must be a small owner-only regular file")
	}
	return os.ReadFile(path)
}

func configurePush() (*pushProvider, error) {
	provider := &pushProvider{clients: make(map[string]*appleProvider), topic: env("AGRIPPA_APNS_TOPIC", "com.wh1spered.agrippa.mobile")}
	for _, name := range []string{"sandbox", "production"} {
		prefix := "AGRIPPA_APNS_" + strings.ToUpper(name) + "_"
		path := os.Getenv(prefix + "KEY_FILE")
		if path == "" {
			continue
		}
		key, err := privatePushFile(path)
		if err != nil {
			return nil, err
		}
		client, err := newAppleProvider(name, os.Getenv(prefix+"TEAM_ID"), os.Getenv(prefix+"KEY_ID"), key)
		clear(key)
		if err != nil {
			return nil, err
		}
		provider.clients[name] = client
	}
	if len(provider.clients) == 0 {
		return nil, nil
	}
	key, err := privatePushFile(os.Getenv("AGRIPPA_PUSH_VAULT_KEY_FILE"))
	if err != nil {
		return nil, err
	}
	secret, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(key)))
	clear(key)
	if err != nil || len(secret) != 32 {
		return nil, errors.New("push vault key must contain 32 base64-encoded bytes")
	}
	block, err := aes.NewCipher(secret)
	clear(secret)
	if err != nil {
		return nil, err
	}
	provider.vault, err = cipher.NewGCMWithRandomNonce(block)
	return provider, err
}

func installationID(r *http.Request) (string, error) {
	raw := r.PathValue("id")
	id, err := uuid.Parse(raw)
	if err != nil || id == uuid.Nil || len(raw) != 36 {
		return "", bad("Invalid installation ID")
	}
	return id.String(), nil
}

func (s *Server) uninstallPush(_ http.ResponseWriter, r *http.Request) (any, error) {
	auth, err := s.authenticate(r, true)
	if err != nil {
		return nil, err
	}
	id, err := installationID(r)
	if err != nil {
		return nil, err
	}
	return nil, execute(s.db, "DELETE FROM push_installations WHERE id=? AND session_digest=?", id, auth.digest)
}

func (s *Server) installPush(_ http.ResponseWriter, r *http.Request) (any, error) {
	auth, err := s.authenticate(r, true)
	if err != nil {
		return nil, err
	}
	id, err := installationID(r)
	if err != nil {
		return nil, err
	}
	var body pushRegistration
	if err := decodeRequest(r, &body, true, "Invalid installation"); err != nil {
		return nil, err
	}
	if (body.Environment != "production" && body.Environment != "sandbox") || !body.valid() || len(body.Token) < 16 || len(body.Token) > 1024 {
		return nil, bad("Invalid installation")
	}
	if _, err := hex.DecodeString(body.Token); err != nil {
		return nil, bad("Invalid push token")
	}
	provider := s.config.push
	if provider == nil || provider.clients[body.Environment] == nil {
		return nil, apiError{503, "push_unavailable", "Push service unavailable"}
	}
	prefs, err := json.Marshal(body.pushPreferences)
	if err != nil {
		return nil, err
	}
	token := strings.ToLower(body.Token)
	tokenHash := digest(token)
	version := uuid.NewString()
	encrypted := provider.vault.Seal(nil, nil, []byte(token), []byte(version))
	return nil, transaction(s.db, func(tx *sql.Tx) error {
		if _, err := readSession(tx, auth.digest); err != nil {
			return err
		}
		// Account changes and app reinstalls must never inherit previous jobs.
		if err := execute(tx, `DELETE FROM push_installations WHERE environment=? AND topic=? AND token_hash=?
            AND (id<>? OR session_digest<>?)`, body.Environment, provider.topic, tokenHash, id, auth.digest); err != nil {
			return err
		}
		var prior string
		err := tx.QueryRow("SELECT session_digest FROM push_installations WHERE id=?", id).Scan(&prior)
		if errors.Is(err, sql.ErrNoRows) {
			if err := limitCount(tx, 32, `SELECT count(*) FROM push_installations i JOIN sessions s ON s.digest=i.session_digest WHERE s.account_id=? AND s.expires_at_ms>?`, auth.account.ID, nowMS()); err != nil {
				return err
			}
		} else if err != nil {
			return err
		} else if prior != auth.digest {
			return conflict("Installation is in use")
		}
		return execute(tx, `INSERT INTO push_installations(id,session_digest,environment,topic,token_hash,token,preferences,version,registered_ms)
            VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET environment=excluded.environment,topic=excluded.topic,
            token_hash=excluded.token_hash,token=excluded.token,preferences=excluded.preferences,version=excluded.version,
            registered_ms=excluded.registered_ms`, id, auth.digest, body.Environment, provider.topic, tokenHash, encrypted, string(prefs), version, nowMS())
	})
}
