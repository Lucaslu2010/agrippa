package central

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"time"

	"github.com/google/uuid"
	"golang.org/x/crypto/argon2"
)

const sessionCookie = "__Host-agrippa_session"

var url64 = base64.RawURLEncoding.Strict()
var raw64 = base64.RawStdEncoding.Strict()

func randomSecret() string {
	var bytes [32]byte
	_, _ = rand.Read(bytes[:])
	return url64.EncodeToString(bytes[:])
}

func digest(token string) string {
	hash := sha256.Sum256([]byte(token))
	return url64.EncodeToString(hash[:])
}

func (s *Server) clientIP(r *http.Request) (netip.Addr, error) {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return netip.Addr{}, bad("Invalid remote address")
	}
	peer, err := netip.ParseAddr(host)
	if err != nil {
		return netip.Addr{}, bad("Invalid remote address")
	}
	peer = peer.Unmap().WithZone("")
	if !s.config.TrustLoopbackProxy || !peer.IsLoopback() {
		return peer, nil
	}
	invalid := bad("Trusted proxy must supply one bare X-Real-IP address")
	values := r.Header.Values("X-Real-IP")
	if len(values) != 1 {
		return netip.Addr{}, invalid
	}
	ip, err := netip.ParseAddr(values[0])
	if err != nil || ip.Zone() != "" {
		return netip.Addr{}, invalid
	}
	return ip.Unmap(), nil
}

type rateEntry struct {
	start time.Time
	count int
}

func limited() error { return apiError{429, "rate_limited", "Please try again later"} }

func (s *Server) charge(ip netip.Addr) error {
	s.passwords.Lock()
	defer s.passwords.Unlock()
	now := time.Now()
	for address, entry := range s.rates {
		if now.Sub(entry.start) >= time.Minute {
			delete(s.rates, address)
		}
	}
	entry, ok := s.rates[ip]
	if !ok {
		if len(s.rates) >= 10_000 {
			return limited()
		}
		entry.start = now
	}
	if entry.count >= 12 {
		return limited()
	}
	entry.count++
	s.rates[ip] = entry
	return nil
}

const (
	argonMemory = 19456
	argonRounds = 2
	argonLanes  = 1
	argonBytes  = 32
)

func (s *Server) passwordJob(ip netip.Addr, password, existing string, registering bool) (string, error) {
	s.passwords.Lock()
	if _, exists := s.active[ip]; exists || len(s.active) >= 2 {
		s.passwords.Unlock()
		return "", limited()
	}
	s.active[ip] = struct{}{}
	s.passwords.Unlock()
	defer func() {
		s.passwords.Lock()
		delete(s.active, ip)
		s.passwords.Unlock()
	}()
	plain := []byte(password)
	defer clear(plain)
	if existing != "" && !registering {
		ok, err := verifyHash(plain, existing)
		if err != nil {
			return "", err
		}
		if !ok {
			return "", unauthorized()
		}
		return existing, nil
	}
	var salt [16]byte
	_, _ = rand.Read(salt[:])
	hash := argon2.IDKey(plain, salt[:], argonRounds, argonMemory, argonLanes, argonBytes)
	defer clear(hash)
	if !registering {
		return "", unauthorized()
	}
	return fmt.Sprintf("$argon2id$v=19$m=%d,t=%d,p=%d$%s$%s",
		argonMemory, argonRounds, argonLanes, raw64.EncodeToString(salt[:]), raw64.EncodeToString(hash)), nil
}

func verifyHash(password []byte, encoded string) (bool, error) {
	pieces := strings.Split(encoded, "$")
	invalid := errors.New("invalid stored password hash")
	if len(pieces) != 6 || pieces[0] != "" || pieces[1] != "argon2id" || pieces[2] != "v=19" ||
		pieces[3] != "m=19456,t=2,p=1" {
		return false, invalid
	}
	salt, err := raw64.DecodeString(pieces[4])
	if err != nil || len(salt) != 16 {
		return false, invalid
	}
	want, err := raw64.DecodeString(pieces[5])
	if err != nil || len(want) != argonBytes {
		return false, invalid
	}
	defer clear(want)
	actual := argon2.IDKey(password, salt, argonRounds, argonMemory, argonLanes, argonBytes)
	defer clear(actual)
	return subtle.ConstantTimeCompare(want, actual) == 1, nil
}

func (s *Server) csrf(headers http.Header, cookie bool) error {
	if values, supplied := headers["Origin"]; supplied && len(values) != 0 {
		if values[0] == s.config.PublicOrigin {
			return nil
		}
		return apiError{403, "origin_forbidden", "Same-origin request required"}
	}
	if cookie {
		return apiError{403, "origin_required", "Same-origin request required"}
	}
	return nil
}

func cookieToken(headers http.Header) (string, bool) {
	var token string
	found := false
	for _, line := range headers.Values("Cookie") {
		for part := range strings.SplitSeq(line, ";") {
			key, value, ok := strings.Cut(strings.TrimSpace(part), "=")
			if !ok || key != sessionCookie {
				continue
			}
			if found {
				return "", false
			}
			token, found = value, true
		}
	}
	return token, found
}

func (s *Server) authenticate(r *http.Request, mutation bool) (session, error) {
	var token string
	cookie := false
	if values, ok := r.Header["Authorization"]; ok && len(values) > 0 {
		var valid bool
		token, valid = strings.CutPrefix(values[0], "Bearer ")
		if !valid {
			return session{}, unauthorized()
		}
	} else {
		var found bool
		token, found = cookieToken(r.Header)
		if !found {
			return session{}, unauthorized()
		}
		cookie = true
	}
	if mutation {
		if err := s.csrf(r.Header, cookie); err != nil {
			return session{}, err
		}
	}
	return s.sessionForToken(token)
}

func (s *Server) sessionForToken(token string) (session, error) {
	if len(token) != 43 {
		return session{}, unauthorized()
	}
	data, err := url64.DecodeString(token)
	if err != nil || len(data) != 32 {
		return session{}, unauthorized()
	}
	clear(data)
	return readSession(s.db, digest(token))
}

type credentials struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

func asciiLower(s string) string {
	return strings.Map(func(r rune) rune {
		if r >= 'A' && r <= 'Z' {
			return r + ('a' - 'A')
		}
		return r
	}, s)
}

func asciiAlnum(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9'
}

func readCredentials(r *http.Request) (credentials, error) {
	var c credentials
	if err := decodeRequest(r, &c, false, "Invalid credentials JSON"); err != nil {
		return c, err
	}
	c.Username = asciiLower(c.Username)
	if len(c.Username) < 3 || len(c.Username) > 32 {
		return c, bad("Username must be 3–32 ASCII letters, digits, _, . or -")
	}
	for _, b := range []byte(c.Username) {
		if !asciiAlnum(b) && !strings.ContainsRune("_.-", rune(b)) {
			return c, bad("Username must be 3–32 ASCII letters, digits, _, . or -")
		}
	}
	if !validPassword(c.Password) {
		return c, bad("Password must be 12–128 bytes")
	}
	return c, nil
}

func validPassword(password string) bool { return len(password) >= 12 && len(password) <= 128 }

func (s *Server) authResponse(w http.ResponseWriter, a account, token string, expiry int64, browser bool) (any, error) {
	body := fields{"account": a, "expires_at_ms": expiry}
	if browser {
		w.Header().Set("Set-Cookie", fmt.Sprintf("%s=%s; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=%d", sessionCookie, token, s.config.SessionTTL/time.Second))
	} else {
		body["token"] = token
	}
	return body, nil
}

func (s *Server) register(w http.ResponseWriter, r *http.Request) (any, error) {
	if err := s.csrf(r.Header, true); err != nil {
		return nil, err
	}
	if _, present := r.Header["Authorization"]; present || len(r.Header.Values("Origin")) != 1 ||
		(len(r.Header.Values("Sec-Fetch-Site")) > 0 && r.Header.Get("Sec-Fetch-Site") != "same-origin") {
		return nil, apiError{403, "web_only", "Register on the Agrippa website"}
	}
	ip, err := s.clientIP(r)
	if err != nil {
		return nil, err
	}
	if err := s.charge(ip); err != nil {
		return nil, err
	}
	c, err := readCredentials(r)
	if err != nil {
		return nil, err
	}
	hash, err := s.passwordJob(ip, c.Password, "", true)
	if err != nil {
		return nil, err
	}
	a := account{ID: uuid.NewString(), Username: c.Username}
	token := randomSecret()
	expiry := nowMS() + s.config.SessionTTL.Milliseconds()
	err = transaction(s.db, func(tx *sql.Tx) error {
		var exists bool
		if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM accounts WHERE username=?1)", a.Username).Scan(&exists); err != nil {
			return err
		}
		if exists {
			return apiError{409, "username_taken", "Username unavailable"}
		}
		if err := execute(tx, "INSERT INTO accounts(id,username,password_hash) VALUES(?1,?2,?3)", a.ID, a.Username, hash); err != nil {
			return err
		}
		return execute(tx, "INSERT INTO sessions(digest,account_id,expires_at_ms) VALUES(?1,?2,?3)", digest(token), a.ID, expiry)
	})
	if err != nil {
		return nil, err
	}
	return s.authResponse(w, a, token, expiry, true)
}

func (s *Server) login(w http.ResponseWriter, r *http.Request) (any, error) {
	_, cookie := cookieToken(r.Header)
	if err := s.csrf(r.Header, cookie); err != nil {
		return nil, err
	}
	ip, err := s.clientIP(r)
	if err != nil {
		return nil, err
	}
	if err := s.charge(ip); err != nil {
		return nil, err
	}
	c, err := readCredentials(r)
	if err != nil {
		return nil, err
	}
	var a account
	var hash string
	err = s.db.QueryRow("SELECT id,username,password_hash FROM accounts WHERE username=?1", c.Username).Scan(&a.ID, &a.Username, &hash)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	if _, err := s.passwordJob(ip, c.Password, hash, false); err != nil {
		return nil, err
	}
	token := randomSecret()
	expiry := nowMS() + s.config.SessionTTL.Milliseconds()
	err = transaction(s.db, func(tx *sql.Tx) error {
		if err := execute(tx, "DELETE FROM sessions WHERE expires_at_ms<=?1", nowMS()); err != nil {
			return err
		}
		return executeOne(tx, unauthorized(), "INSERT INTO sessions(digest,account_id,expires_at_ms) SELECT ?1,id,?3 FROM accounts WHERE id=?2 AND password_hash=?4", digest(token), a.ID, expiry, hash)
	})
	if err != nil {
		return nil, err
	}
	return s.authResponse(w, a, token, expiry, len(r.Header.Values("Origin")) > 0)
}

func clearCookie(w http.ResponseWriter) {
	w.Header().Set("Set-Cookie", sessionCookie+"=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0")
}

func (s *Server) logout(w http.ResponseWriter, r *http.Request) (any, error) {
	s.gate.Lock()
	defer s.gate.Unlock()
	auth, err := s.authenticate(r, true)
	if err != nil {
		return nil, err
	}
	if err := execute(s.db, "DELETE FROM sessions WHERE digest=?1", auth.digest); err != nil {
		return nil, err
	}
	s.disconnect(func(_ string, c *connection) bool { return c.session.digest == auth.digest })
	s.presence(auth.account.ID)
	clearCookie(w)
	return nil, nil
}

func (s *Server) me(_ http.ResponseWriter, r *http.Request) (any, error) {
	auth, err := s.authenticate(r, false)
	return auth.account, err
}

func (s *Server) challenge(_ http.ResponseWriter, r *http.Request) (any, error) {
	var body map[string]json.RawMessage
	if err := decodeRequest(r, &body, false, "Expected empty JSON object"); err != nil {
		return nil, err
	}
	if body == nil || len(body) != 0 {
		return nil, bad("Expected empty JSON object")
	}
	auth, err := s.authenticate(r, true)
	if err != nil {
		return nil, err
	}
	challenge := randomSecret()
	err = transaction(s.db, func(tx *sql.Tx) error {
		if _, err := readSession(tx, auth.digest); err != nil {
			return err
		}
		if err := execute(tx, "DELETE FROM challenges WHERE expires_at_ms<=?1 OR session_digest=?2", nowMS(), auth.digest); err != nil {
			return err
		}
		return execute(tx, "INSERT INTO challenges(challenge,session_digest,account_id,expires_at_ms) VALUES(?1,?2,?3,?4)",
			challenge, auth.digest, auth.account.ID, nowMS()+60_000)
	})
	if err != nil {
		return nil, err
	}
	return fields{"challenge": challenge}, nil
}

func (s *Server) currentPassword(ip netip.Addr, owner, password string) (string, error) {
	var hash string
	if err := s.db.QueryRow("SELECT password_hash FROM accounts WHERE id=?1", owner).Scan(&hash); err != nil {
		return "", err
	}
	verified, err := s.passwordJob(ip, password, hash, false)
	if err == unauthorized() {
		err = apiError{403, "password_mismatch", "Incorrect current password"}
	}
	return verified, err
}

func (s *Server) verifyModelPassword(r *http.Request, auth session, password string) (string, error) {
	ip, err := s.clientIP(r)
	if err != nil {
		return "", err
	}
	if err := s.charge(ip); err != nil {
		return "", err
	}
	wrong := apiError{422, "password_mismatch", "Incorrect current password"}
	if !validPassword(password) {
		return "", wrong
	}
	hash, err := s.currentPassword(ip, auth.account.ID, password)
	var typed apiError
	if errors.As(err, &typed) && typed.code == "password_mismatch" {
		err = wrong
	}
	return hash, err
}

func (s *Server) changePassword(w http.ResponseWriter, r *http.Request) (any, error) {
	auth, err := s.authenticate(r, true)
	if err != nil {
		return nil, err
	}
	ip, err := s.clientIP(r)
	if err != nil {
		return nil, err
	}
	if err := s.charge(ip); err != nil {
		return nil, err
	}
	var body struct {
		Current string `json:"current_password"`
		New     string `json:"new_password"`
	}
	if err := decodeRequest(r, &body, true, "Invalid password request"); err != nil {
		return nil, err
	}
	if !validPassword(body.Current) || !validPassword(body.New) || body.New == body.Current {
		return nil, bad("Use a different password, 12–128 bytes")
	}
	owner := auth.account.ID
	oldHash, err := s.currentPassword(ip, owner, body.Current)
	if err != nil {
		return nil, err
	}
	newHash, err := s.passwordJob(ip, body.New, "", true)
	if err != nil {
		return nil, err
	}
	s.gate.Lock()
	defer s.gate.Unlock()
	err = transaction(s.db, func(tx *sql.Tx) error {
		if _, err := readSession(tx, auth.digest); err != nil {
			return err
		}
		if err := executeOne(tx, unauthorized(), "UPDATE accounts SET password_hash=?1 WHERE id=?2 AND password_hash=?3", newHash, owner, oldHash); err != nil {
			return err
		}
		return execute(tx, "DELETE FROM sessions WHERE account_id=?1", owner)
	})
	if err != nil {
		return nil, err
	}
	s.disconnect(func(_ string, c *connection) bool { return c.session.account.ID == owner })
	clearCookie(w)
	return nil, nil
}

func (s *Server) signOutOthers(_ http.ResponseWriter, r *http.Request) (any, error) {
	s.gate.Lock()
	defer s.gate.Unlock()
	auth, err := s.authenticate(r, true)
	if err != nil {
		return nil, err
	}
	owner := auth.account.ID
	err = transaction(s.db, func(tx *sql.Tx) error {
		if _, err := readSession(tx, auth.digest); err != nil {
			return err
		}
		return execute(tx, "DELETE FROM sessions WHERE account_id=?1 AND digest<>?2", owner, auth.digest)
	})
	if err != nil {
		return nil, err
	}
	s.disconnect(func(_ string, c *connection) bool {
		return c.session.account.ID == owner && c.session.digest != auth.digest
	})
	s.presence(owner)
	return nil, nil
}
