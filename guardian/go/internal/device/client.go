package device

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"runtime"
	"strings"
	"time"
)

const defaultServer = "https://agrippa.wh1spered.com"

type credentials struct {
	Server    string            `json:"server"`
	Token     string            `json:"token"`
	DeviceID  string            `json:"device_id"`
	Seed      string            `json:"seed"`
	Username  string            `json:"username"`
	AccountID string            `json:"account_id"`
	Pins      map[string]string `json:"pinned_keys,omitempty"`
}

func (c *credentials) identity() (ed25519.PrivateKey, error) {
	seed, err := decode64(c.Seed, ed25519.SeedSize)
	if err != nil {
		return nil, errors.New("invalid identity seed")
	}
	defer clear(seed)
	return ed25519.NewKeyFromSeed(seed), nil
}

func (c *credentials) validate() error {
	server, err := serverOrigin(c.Server)
	if err != nil {
		return err
	}
	if !validToken(c.Token) {
		return errors.New("invalid token")
	}
	identity, err := c.identity()
	if err != nil {
		return err
	}
	clear(identity)
	if c.DeviceID == "" || len(c.DeviceID) > 128 || c.AccountID == "" || len(c.AccountID) > 128 || len(c.Username) > 256 {
		return errors.New("invalid stored identity")
	}
	if len(c.Pins) > 4096 {
		return errors.New("invalid peer pin store")
	}
	for peer, key := range c.Pins {
		if len(peer) == 0 || len(peer) > 128 || len(key) > 64 {
			return errors.New("invalid peer pin store")
		}
	}
	c.Server = server
	wire, err := marshalWire(c)
	if err != nil || len(wire) > maxWire-128 {
		return errors.New("credential pin store exceeds helper wire bound")
	}
	return nil
}

func validToken(value string) bool {
	if value == "" || len(value) > 4096 {
		return false
	}
	for i := 0; i < len(value); i++ {
		if value[i] < 33 || value[i] > 126 {
			return false
		}
	}
	return true
}

func serverOrigin(value string) (string, error) {
	if len(value) > 2048 {
		return "", errors.New("server URL too long")
	}
	parsed, err := url.Parse(value)
	if err != nil {
		return "", errors.New("invalid server URL")
	}
	host := strings.ToLower(parsed.Hostname())
	local := host == "localhost" || host == "127.0.0.1" || host == "::1"
	if (parsed.Scheme != "https" && !(parsed.Scheme == "http" && local)) || host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.ForceQuery || strings.Contains(value, "#") || (parsed.EscapedPath() != "" && parsed.EscapedPath() != "/") {
		return "", errors.New("server must be an HTTPS origin (HTTP is allowed only on localhost)")
	}
	parsed.Host = strings.ToLower(parsed.Host)
	parsed.Path = ""
	parsed.RawPath = ""
	return parsed.String(), nil
}

type api struct {
	origin string
	http   *http.Client
}

func newAPI(origin string) (*api, error) {
	value, err := serverOrigin(origin)
	if err != nil {
		return nil, err
	}
	return &api{origin: value, http: &http.Client{Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}, nil
}

func (a *api) request(ctx context.Context, method, path, operation, token string, input, output any) error {
	var reader io.Reader
	if input != nil {
		data, err := marshalWire(input)
		if err != nil {
			return errors.New("invalid central request")
		}
		defer clear(data)
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, a.origin+"/v1"+path, reader)
	if err != nil {
		return errors.New("invalid central request")
	}
	req.GetBody = nil
	if token != "" {
		if !validToken(token) {
			return errors.New("invalid token")
		}
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if input != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	response, err := a.http.Do(req)
	if err != nil {
		return errors.New("central request failed")
	}
	defer response.Body.Close()
	status := response.StatusCode
	if operation == "logout" && status == http.StatusUnauthorized {
		return nil
	}
	if operation == "model.authorize" {
		switch status {
		case 422:
			return errors.New("model_password")
		case 429:
			return errors.New("model_rate")
		case 400:
			return errors.New("model_upgrade")
		case 404:
			return errors.New("model_offline")
		}
	}
	if status == http.StatusUnauthorized {
		return errors.New("session expired; login required")
	}
	if status == http.StatusBadRequest {
		hint := "Check your connection and update Agrippa."
		switch operation {
		case "sign-in":
			hint = "Use your Agrippa username and a password of 12–128 bytes."
		case "key.register":
			hint = "Check the system clock and update Agrippa and Central."
		case "chat sharing":
			hint = "Update both devices and reconnect."
		}
		return fmt.Errorf("Agrippa Central rejected %s (HTTP 400). %s", operation, hint)
	}
	if status < 200 || status >= 300 {
		return fmt.Errorf("central returned HTTP %d", status)
	}
	if output == nil {
		return nil
	}
	data, err := io.ReadAll(io.LimitReader(response.Body, maxWire+1))
	if err != nil {
		return errors.New("central response failed")
	}
	defer clear(data)
	if len(data) > maxWire {
		return errors.New("central response too large")
	}
	if json.Unmarshal(data, output) != nil {
		return errors.New("invalid central response")
	}
	return nil
}

func (a *api) devices(ctx context.Context, token string) ([]directoryDevice, error) {
	var reply struct {
		Devices []directoryDevice `json:"devices"`
	}
	err := a.request(ctx, http.MethodGet, "/devices", "device list", token, nil, &reply)
	if reply.Devices == nil {
		reply.Devices = []directoryDevice{}
	}
	return reply.Devices, err
}

func (a *api) login(ctx context.Context, username, password, name string) (credentials, error) {
	var auth struct {
		Account account `json:"account"`
		Token   string  `json:"token"`
	}
	if err := a.request(ctx, http.MethodPost, "/auth/login", "sign-in", "", object{"username": username, "password": password}, &auth); err != nil {
		return credentials{}, err
	}
	if !validToken(auth.Token) {
		return credentials{}, errors.New("invalid token")
	}
	public, private, err := ed25519.GenerateKey(nil)
	if err != nil {
		return credentials{}, errors.New("cannot generate device identity")
	}
	defer clear(private)
	var challenge struct {
		Challenge string `json:"challenge"`
	}
	if err = a.request(ctx, http.MethodPost, "/devices/challenge", "device challenge", auth.Token, object{}, &challenge); err != nil {
		return credentials{}, err
	}
	id := uuid()
	platform := runtime.GOOS
	if platform == "darwin" {
		platform = "macos"
	}
	if name == "" {
		name = "Agrippa " + platform
	}
	key := b64.EncodeToString(public)
	proof := sign(private, wireTuple("agrippa-register-v1", auth.Account.ID, id, name, platform, key, challenge.Challenge))
	var device directoryDevice
	if err = a.request(ctx, http.MethodPost, "/devices", "device registration", auth.Token, object{"id": id, "name": name, "platform": platform, "public_key": key, "challenge": challenge.Challenge, "proof": proof}, &device); err != nil {
		return credentials{}, err
	}
	return credentials{Server: a.origin, Token: auth.Token, DeviceID: device.ID, Seed: b64.EncodeToString(private.Seed()), Username: auth.Account.Username, AccountID: auth.Account.ID}, nil
}

var syncOps = map[string]bool{
	"notice.publish": true, "notice.bindings": true, "session.grant": true, "session.heartbeat": true,
	"session.create": true, "session.list": true, "session.get": true, "session.claim": true, "session.renew": true, "session.release": true, "session.publish": true, "snapshot.get": true, "blob.put": true, "blob.get": true, "events.poll": true, "extension.publish": true, "extension.get": true, "key.register": true, "key.list": true, "key.share": true, "key.envelopes": true,
}

func (a *api) sync(ctx context.Context, c *credentials, operation string, payload json.RawMessage) (json.RawMessage, error) {
	canonical, err := canonicalPayload(payload)
	if err != nil || len(canonical) == 0 || canonical[0] != '{' {
		return nil, errors.New("invalid sync operation or payload")
	}
	identity, err := c.identity()
	if err != nil {
		return nil, err
	}
	defer clear(identity)
	nonce, ts := uuid(), time.Now().UnixMilli()
	proof := sign(identity, wireTuple("agrippa-sync-v1", c.DeviceID, nonce, ts, operation, canonical))
	var result json.RawMessage
	err = a.request(ctx, http.MethodPost, "/sync", operation, c.Token, object{"device_id": c.DeviceID, "nonce": nonce, "timestamp_ms": ts, "operation": operation, "payload": canonical, "proof": proof}, &result)
	return result, err
}
