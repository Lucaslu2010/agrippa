package accountapi

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const DefaultOrigin = "https://agrippa.wh1spered.com"
const MaxResponseBytes = 64 * 1024

type Client struct {
	origin string
	http   *http.Client
}

type Device struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	Online        bool   `json:"online"`
	ChatAvailable bool   `json:"chat_available"`
	ChatPublicKey string `json:"chat_public_key"`
}

func validateOrigin(origin string) (string, error) {
	if len(origin) > 2048 {
		return "", errors.New("server URL too long")
	}
	parsed, err := url.Parse(origin)
	if err != nil {
		return "", errors.New("invalid server URL")
	}
	host := strings.ToLower(parsed.Hostname())
	loopback := host == "localhost" || host == "127.0.0.1" || host == "::1"
	if host == "" || (parsed.Scheme != "https" && !(parsed.Scheme == "http" && loopback)) ||
		parsed.User != nil || parsed.ForceQuery || parsed.RawQuery != "" || strings.Contains(origin, "#") ||
		(parsed.EscapedPath() != "" && parsed.EscapedPath() != "/") {
		return "", errors.New("server must be an HTTPS origin (HTTP is allowed only on localhost)")
	}
	return strings.TrimSuffix(parsed.String(), "/"), nil
}

func New(origin string) (*Client, error) {
	origin, err := validateOrigin(origin)
	if err != nil {
		return nil, err
	}
	return &Client{origin: origin, http: &http.Client{
		Timeout:       15 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}, nil
}

func (c *Client) Origin() string { return c.origin }

func validToken(token string) bool {
	if len(token) == 0 || len(token) > 4096 {
		return false
	}
	for i := 0; i < len(token); i++ {
		if token[i] < '!' || token[i] > '~' {
			return false
		}
	}
	return true
}

func (c *Client) request(method, path, token string, body []byte) (*http.Response, error) {
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequest(method, c.origin+"/v1"+path, reader)
	if err != nil {
		return nil, errors.New("invalid central request")
	}
	if token != "" {
		if !validToken(token) {
			return nil, errors.New("invalid token")
		}
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	// The login body contains a password. The HTTP transport must not keep a
	// replayable copy or follow redirects, and errors must omit request details.
	req.GetBody = nil
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, errors.New("central request failed")
	}
	return resp, nil
}

func decodeResponse(response *http.Response, operation string, result any) error {
	defer response.Body.Close()
	switch response.StatusCode {
	case http.StatusUnauthorized:
		return errors.New("session expired; login required")
	case http.StatusBadRequest:
		advice := "Check your connection and update Agrippa."
		if operation == "chat sharing" {
			advice = "Update both devices and reconnect."
		}
		return fmt.Errorf("Agrippa Central rejected %s (HTTP 400). %s", operation, advice)
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return fmt.Errorf("central returned HTTP %d", response.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(response.Body, MaxResponseBytes+1))
	if err != nil {
		return errors.New("central response failed")
	}
	defer clear(data)
	if len(data) > MaxResponseBytes {
		return errors.New("central response too large")
	}
	if err := json.Unmarshal(data, result); err != nil {
		return errors.New("invalid central response")
	}
	return nil
}

func (c *Client) Login(username string, password []byte) (string, error) {
	body, err := json.Marshal(struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}{username, string(password)})
	if err != nil {
		return "", errors.New("invalid sign-in request")
	}
	defer clear(body)
	resp, err := c.request(http.MethodPost, "/auth/login", "", body)
	if err != nil {
		return "", err
	}
	var result struct {
		Token string `json:"token"`
	}
	if err := decodeResponse(resp, "sign-in", &result); err != nil {
		return "", err
	}
	if !validToken(result.Token) {
		return "", errors.New("invalid central response")
	}
	return result.Token, nil
}

func (c *Client) Devices(token string) ([]Device, error) {
	resp, err := c.request(http.MethodGet, "/devices", token, nil)
	if err != nil {
		return nil, err
	}
	var result struct {
		Devices []Device `json:"devices"`
	}
	err = decodeResponse(resp, "device list", &result)
	return result.Devices, err
}

func (c *Client) Companion(token, device, id, payload string) (string, error) {
	body, err := json.Marshal(struct {
		DeviceID  string `json:"device_id"`
		RequestID string `json:"request_id"`
		Payload   string `json:"payload"`
	}{device, id, payload})
	if err != nil {
		return "", errors.New("invalid companion request")
	}
	resp, err := c.request(http.MethodPost, "/companion", token, body)
	if err != nil {
		return "", err
	}
	var result struct {
		Payload string `json:"payload"`
	}
	err = decodeResponse(resp, "chat sharing", &result)
	return result.Payload, err
}

func (c *Client) Logout(token string) error {
	resp, err := c.request(http.MethodPost, "/auth/logout", token, nil)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusUnauthorized || (resp.StatusCode >= 200 && resp.StatusCode < 300) {
		return nil
	}
	return errors.New("central logout failed")
}
