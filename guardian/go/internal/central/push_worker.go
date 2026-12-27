package central

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"net/http"
	"strconv"
	"time"

	"github.com/google/uuid"
)

// Each APNs environment owns its HTTP/2 connection pool and provider token.
// The single outbox worker is the sole caller of send and bearer.
type appleProvider struct {
	endpoint, teamID, keyID string
	key                     *ecdsa.PrivateKey
	http                    *http.Client
	cached                  string
	refresh                 time.Time
}

func newAppleProvider(environment, team, keyID string, keyData []byte) (*appleProvider, error) {
	block, _ := pem.Decode(keyData)
	if block == nil || block.Type != "PRIVATE KEY" || len(team) != 10 || len(keyID) != 10 {
		return nil, errors.New("invalid APNs issuer, key ID or private key")
	}
	private, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	clear(block.Bytes)
	key, ok := private.(*ecdsa.PrivateKey)
	if err != nil || !ok || key.Curve != elliptic.P256() {
		return nil, errors.New("APNs requires a P-256 signing key")
	}
	endpoint := "https://api.push.apple.com"
	if environment == "sandbox" {
		endpoint = "https://api.sandbox.push.apple.com"
	}
	transport := &http.Transport{ForceAttemptHTTP2: true, IdleConnTimeout: 90 * time.Second}
	return &appleProvider{teamID: team, keyID: keyID, key: key, endpoint: endpoint,
		http: &http.Client{Transport: transport, Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}, nil
}

func (p *appleProvider) bearer(now time.Time) (string, error) {
	if p.cached != "" && now.Before(p.refresh) {
		return p.cached, nil
	}
	encode := base64.RawURLEncoding.EncodeToString
	header, _ := json.Marshal(fields{"alg": "ES256", "kid": p.keyID})
	claims, _ := json.Marshal(fields{"iss": p.teamID, "iat": now.Unix()})
	body := encode(header) + "." + encode(claims)
	sum := sha256.Sum256([]byte(body))
	r, s, err := ecdsa.Sign(rand.Reader, p.key, sum[:])
	if err != nil {
		return "", err
	}
	var signature [64]byte
	r.FillBytes(signature[:32])
	s.FillBytes(signature[32:])
	p.cached = body + "." + encode(signature[:])
	p.refresh = now.Add(45 * time.Minute)
	return p.cached, nil
}

type pushJob struct {
	notice, installation, version, claim, environment, topic, origin, code, status, severity string
	sequence, expires, registered                                                            int64
	attempts                                                                                 int
	sealed                                                                                   []byte
	prefs                                                                                    pushPreferences
}
type pushResponse struct {
	HTTP      int
	Reason    string `json:"reason"`
	Timestamp int64  `json:"timestamp"`
}

func (p *appleProvider) send(ctx context.Context, job pushJob, token string) pushResponse {
	bearer, err := p.bearer(time.Now())
	if err != nil {
		return pushResponse{}
	}
	label := job.code
	if alias := job.prefs.Aliases[job.origin]; alias != "" {
		label = alias + " · " + label
	}
	body, err := json.Marshal(fields{"notice_id": job.notice, "aps": fields{
		"alert": fields{"title": "Agrippa · " + label, "body": "Heartbeat · New notification"},
		"sound": "default",
	}})
	if err != nil {
		return pushResponse{}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, p.endpoint+"/3/device/"+token, bytes.NewReader(body))
	if err != nil {
		return pushResponse{}
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "bearer "+bearer)
	req.Header.Set("apns-topic", job.topic)
	req.Header.Set("apns-push-type", "alert")
	req.Header.Set("apns-priority", "10")
	req.Header.Set("apns-collapse-id", job.notice)
	req.Header.Set("apns-expiration", strconv.FormatInt(job.expires/1000, 10))
	response, err := p.http.Do(req)
	if err != nil {
		return pushResponse{}
	}
	defer response.Body.Close()
	var out pushResponse
	_ = json.NewDecoder(io.LimitReader(response.Body, 4096)).Decode(&out)
	out.HTTP = response.StatusCode
	return out
}

func (s *Server) claimPush(now time.Time) (*pushJob, error) {
	var job pushJob
	var preferences string
	ms := now.UnixMilli()
	err := transaction(s.db, func(tx *sql.Tx) error {
		if err := releaseSnoozes(tx, ms); err != nil {
			return err
		}
		err := tx.QueryRow(`SELECT q.notice_id,q.seq,q.installation_id,q.attempts,q.expires_ms,
                i.version,i.environment,i.topic,i.token,i.preferences,i.registered_ms,n.origin,`+deviceCodeSQL+`,n.status,n.severity
            FROM push_queue q JOIN notices n ON n.id=q.notice_id AND n.seq=q.seq
            JOIN devices d ON d.id=n.origin AND d.account_id=n.account_id
            JOIN push_installations i ON i.id=q.installation_id
            JOIN sessions s ON s.digest=i.session_digest AND s.account_id=n.account_id
            WHERE q.state='pending' AND q.next_ms<=?1 AND q.expires_ms>?1 AND n.read_ms=0 AND s.expires_at_ms>?1
            ORDER BY q.next_ms LIMIT 1`, ms).Scan(&job.notice, &job.sequence, &job.installation, &job.attempts, &job.expires,
			&job.version, &job.environment, &job.topic, &job.sealed, &preferences, &job.registered, &job.origin, &job.code, &job.status, &job.severity)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		job.claim = uuid.NewString()
		job.attempts++
		// A crash after send can leave a missing receipt. Reclaim only after
		// the transport timeout, reusing the same APNs collapse ID.
		return executeOne(tx, conflict("Push claim changed"), `UPDATE push_queue SET claim=?,attempts=?,next_ms=?
            WHERE notice_id=? AND seq=? AND installation_id=?`, job.claim, job.attempts, now.Add(time.Minute).UnixMilli(), job.notice, job.sequence, job.installation)
	})
	if err == nil && job.claim == "" {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if err = json.Unmarshal([]byte(preferences), &job.prefs); err != nil || !job.prefs.valid() {
		return nil, s.finishPush(&job, "invalid", 0)
	}
	return &job, nil
}

func (s *Server) finishPush(job *pushJob, state string, delay time.Duration) error {
	return execute(s.db, `UPDATE push_queue SET state=?,next_ms=?,claim=NULL
        WHERE notice_id=? AND installation_id=? AND claim=?`,
		state, time.Now().Add(delay).UnixMilli(), job.notice, job.installation, job.claim)
}

func (s *Server) deliverPush(ctx context.Context, job *pushJob) error {
	if job.prefs.muted(job.origin, job.status, job.severity, time.Now()) {
		return s.finishPush(job, "muted", 0)
	}
	provider := s.config.push
	client := provider.clients[job.environment]
	if client == nil || provider.topic != job.topic {
		return s.finishPush(job, "disabled", 0)
	}
	token, err := provider.vault.Open(nil, nil, job.sealed, []byte(job.version))
	if err != nil {
		return s.finishPush(job, "invalid", 0)
	}
	defer clear(token)
	// Re-check logout, read receipts, newer updates and token rotation after claim.
	var current bool
	err = s.db.QueryRow(`SELECT EXISTS(SELECT 1 FROM push_queue q JOIN push_installations i ON q.installation_id=i.id
        JOIN sessions s ON i.session_digest=s.digest JOIN notices n ON n.id=q.notice_id
        WHERE q.claim=?1 AND q.state='pending' AND i.version=?2 AND s.expires_at_ms>?3 AND q.expires_ms>?3
        AND n.read_ms=0 AND s.account_id=n.account_id AND q.seq=n.seq AND n.seq=?4)`, job.claim, job.version, nowMS(), job.sequence).Scan(&current)
	if err != nil {
		return err
	}
	if !current {
		return s.finishPush(job, "pending", 0)
	}
	result := client.send(ctx, *job, string(token))
	switch {
	case result.HTTP == 200:
		return s.finishPush(job, "accepted", 0)
	case result.HTTP == 410 || result.Reason == "BadDeviceToken" || result.Reason == "DeviceTokenNotForTopic":
		if result.Timestamp == 0 || result.Timestamp >= job.registered {
			if err := execute(s.db, "DELETE FROM push_installations WHERE id=? AND version=?", job.installation, job.version); err != nil {
				return err
			}
		}
		return s.finishPush(job, "invalid", 0)
	case result.HTTP == 0 || result.HTTP == 429 || result.HTTP >= 500:
		if job.attempts >= 6 {
			return s.finishPush(job, "failed", 0)
		}
		delay := time.Minute << (job.attempts - 1)
		if result.HTTP >= 500 {
			delay = max(delay, 15*time.Minute)
		}
		return s.finishPush(job, "pending", delay)
	default:
		return s.finishPush(job, "failed", 0)
	}
}

func (s *Server) processPushes(ctx context.Context) {
	defer close(s.pushDone)
	for _, client := range s.config.push.clients {
		defer client.http.CloseIdleConnections()
	}
	var prune time.Time
	for ctx.Err() == nil {
		now := time.Now()
		if now.After(prune) {
			_ = execute(s.db, "DELETE FROM push_queue WHERE expires_ms<=?", now.UnixMilli())
			prune = now.Add(time.Hour)
		}
		job, err := s.claimPush(now)
		if err == nil && job != nil {
			if s.deliverPush(ctx, job) == nil {
				continue
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-s.pushWake:
		case <-time.After(time.Second):
		}
	}
}
