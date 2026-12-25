package gap

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/coder/websocket"
)

const RegisterTimeout = 10 * time.Second
const MaxHandshakeBytes = 16 * 1024

type challenge struct {
	ProtocolVersion uint16 `json:"protocol_version"`
	Nonce           string `json:"nonce"`
	ExpiresAtMS     int64  `json:"expires_at_ms"`
}

func (c *challenge) UnmarshalJSON(data []byte) error {
	if err := objectKeys(data, []string{"protocol_version", "nonce", "expires_at_ms"}, nil); err != nil {
		return err
	}
	type alias challenge
	return json.Unmarshal(data, (*alias)(c))
}

type registration struct {
	Challenge challenge `json:"challenge"`
	ID        string    `json:"id"`
	Caps      []string  `json:"caps"`
	Proof     string    `json:"proof"`
}

func (r *registration) UnmarshalJSON(data []byte) error {
	if err := objectKeys(data, []string{"challenge", "id", "caps", "proof"}, nil); err != nil {
		return err
	}
	type alias registration
	return json.Unmarshal(data, (*alias)(r))
}

type handshake struct {
	Type         string        `json:"type"`
	Challenge    *challenge    `json:"challenge,omitempty"`
	Registration *registration `json:"registration,omitempty"`
}

func readHandshake(ctx context.Context, ws *websocket.Conn) (handshake, error) {
	kind, data, err := ws.Read(ctx)
	if err != nil {
		return handshake{}, err
	}
	var message handshake
	if kind != websocket.MessageText || len(data) > MaxHandshakeBytes || json.Unmarshal(data, &message) != nil {
		return handshake{}, errors.New("invalid relay handshake message")
	}
	switch message.Type {
	case "challenge":
		if err := objectKeys(data, []string{"type", "challenge"}, nil); err != nil {
			return handshake{}, err
		}
	case "register", "ready":
		if err := objectKeys(data, []string{"type", "registration"}, nil); err != nil {
			return handshake{}, err
		}
	default:
		return handshake{}, errors.New("invalid relay handshake type")
	}
	return message, nil
}

func sendHandshake(ctx context.Context, ws *websocket.Conn, message handshake) error {
	data, err := marshal(message)
	if err != nil {
		return err
	}
	return ws.Write(ctx, websocket.MessageText, data)
}

func validateRegistration(r registration) error {
	nonce, err := decodeBase64(r.Challenge.Nonce)
	if r.Challenge.ProtocolVersion != ProtocolVersion || err != nil || len(nonce) != 32 {
		return errors.New("invalid GAP handshake version or nonce")
	}
	now := time.Now().UnixMilli()
	if r.Challenge.ExpiresAtMS <= now || r.Challenge.ExpiresAtMS > now+RegisterTimeout.Milliseconds() {
		return errors.New("expired or invalid challenge expiry")
	}
	if !ValidPeerID(r.ID) || len(r.Caps) > 32 {
		return errors.New("invalid peer identity or capabilities")
	}
	for _, cap := range r.Caps {
		if !validToken(cap, 128) {
			return errors.New("invalid capabilities")
		}
	}
	return nil
}

func ValidPeerID(id string) bool {
	return validToken(id, 256) && id != "bus" && id != "all" && !strings.HasPrefix(id, "cap:")
}

func validToken(s string, max int) bool {
	return len(s) > 0 && len(s) <= max && strings.IndexFunc(s, func(r rune) bool {
		return unicode.IsControl(r) || unicode.IsSpace(r)
	}) == -1
}

func proof(auth Key, r registration, ready bool) []byte {
	mac := hmac.New(sha256.New, auth[:])
	if ready {
		mac.Write([]byte("guardian-ready-v2"))
	} else {
		mac.Write([]byte("guardian-register-v2"))
	}
	_, _ = mac.Write(binary.BigEndian.AppendUint16(nil, r.Challenge.ProtocolVersion))
	writeNumber := func(n uint64) { mac.Write(binary.BigEndian.AppendUint64(nil, n)) }
	writeString := func(value string) {
		writeNumber(uint64(len(value)))
		mac.Write([]byte(value))
	}
	writeString(r.Challenge.Nonce)
	writeString(r.ID)
	writeNumber(uint64(r.Challenge.ExpiresAtMS))
	writeNumber(uint64(len(r.Caps)))
	for _, cap := range r.Caps {
		writeString(cap)
	}
	return mac.Sum(nil)
}

func verifyProof(auth Key, r registration, ready bool) bool {
	actual, err := decodeBase64(r.Proof)
	return err == nil && hmac.Equal(actual, proof(auth, r, ready))
}

func acceptRegistration(ctx context.Context, ws *websocket.Conn, auth Key) (registration, error) {
	var nonce [32]byte
	rand.Read(nonce[:])
	c := challenge{ProtocolVersion, base64.StdEncoding.EncodeToString(nonce[:]), time.Now().Add(RegisterTimeout).UnixMilli()}
	if err := sendHandshake(ctx, ws, handshake{Type: "challenge", Challenge: &c}); err != nil {
		return registration{}, err
	}
	message, err := readHandshake(ctx, ws)
	if err != nil {
		return registration{}, err
	}
	if message.Type != "register" || message.Registration.Challenge != c {
		return registration{}, errors.New("expected connection-bound v2 registration")
	}
	r := *message.Registration
	if err := validateRegistration(r); err != nil {
		return registration{}, err
	}
	if !verifyProof(auth, r, false) {
		return registration{}, errors.New("invalid registration proof")
	}
	return r, nil
}

type TransportPolicy struct{ AllowInsecureLoopback bool }

func EnvTransportPolicy() TransportPolicy {
	return TransportPolicy{os.Getenv("GUARDIAN_ALLOW_INSECURE_LOOPBACK") == "true"}
}

func (p TransportPolicy) ValidateURL(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil || strings.Contains(raw, "#") || u.Opaque != "" {
		return errors.New("invalid relay URL or forbidden credentials/fragment")
	}
	if port := u.Port(); port != "" {
		if _, err := strconv.ParseUint(port, 10, 16); err != nil {
			return errors.New("invalid relay port")
		}
	}
	loopback := u.Host == "127.0.0.1" || strings.HasPrefix(u.Host, "127.0.0.1:") ||
		u.Host == "[::1]" || strings.HasPrefix(u.Host, "[::1]:")
	if u.Scheme == "wss" || u.Scheme == "ws" && p.AllowInsecureLoopback && loopback {
		return nil
	}
	return errors.New("relay requires WSS; only explicit GUARDIAN_ALLOW_INSECURE_LOOPBACK=true permits ws://127.0.0.1 or ws://[::1] for development")
}

type Conn struct {
	ws  *websocket.Conn
	id  string
	key Key
}

func Connect(ctx context.Context, server, id string, key Key, caps []string, policy TransportPolicy) (*Conn, error) {
	if err := policy.ValidateURL(server); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, RegisterTimeout)
	defer cancel()
	ws, response, err := websocket.Dial(ctx, server, &websocket.DialOptions{
		HTTPClient: &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
	})
	if err != nil {
		if response != nil && response.Body != nil {
			response.Body.Close()
		}
		return nil, errors.New("GAP relay connection failed")
	}
	success := false
	defer func() {
		if !success {
			ws.CloseNow()
		}
	}()
	ws.SetReadLimit(MaxFrameBytes + 1024)
	message, err := readHandshake(ctx, ws)
	if err != nil || message.Type != "challenge" {
		return nil, errors.New("relay did not issue v2 challenge")
	}
	if caps == nil {
		caps = []string{}
	}
	r := registration{Challenge: *message.Challenge, ID: id, Caps: caps}
	if err := validateRegistration(r); err != nil {
		return nil, err
	}
	auth := DeriveRelayAuthKey(key)
	r.Proof = base64.StdEncoding.EncodeToString(proof(auth, r, false))
	if err := sendHandshake(ctx, ws, handshake{Type: "register", Registration: &r}); err != nil {
		return nil, err
	}
	message, err = readHandshake(ctx, ws)
	if err != nil || message.Type != "ready" {
		return nil, errors.New("relay did not provide authenticated ready")
	}
	ready := message.Registration
	if ready.Challenge != r.Challenge || ready.ID != r.ID || !slices.Equal(ready.Caps, r.Caps) || !verifyProof(auth, *ready, true) {
		return nil, errors.New("relay did not provide authenticated ready")
	}
	success = true
	return &Conn{ws, id, key}, nil
}

func ConnectBest(ctx context.Context, servers []string, id string, key Key, caps []string) (*Conn, string, error) {
	if len(servers) == 0 {
		return nil, "", errors.New("no servers configured")
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	type attempt struct {
		conn   *Conn
		server string
		err    error
	}
	attempts := make(chan attempt)
	for _, server := range servers {
		go func() {
			conn, err := Connect(ctx, server, id, key, caps, EnvTransportPolicy())
			select {
			case attempts <- attempt{conn, server, err}:
			case <-ctx.Done():
				if conn != nil {
					conn.Close()
				}
			}
		}()
	}
	var failure error
	for range servers {
		select {
		case result := <-attempts:
			if result.err == nil {
				return result.conn, result.server, nil
			}
			failure = result.err
		case <-ctx.Done():
			return nil, "", ctx.Err()
		}
	}
	return nil, "", errors.Join(errors.New("no authenticated relay ready"), failure)
}

func ServersFromEnv() []string {
	value, ok := os.LookupEnv("GUARDIAN_BUS")
	if !ok {
		value = "ws://127.0.0.1:9500"
	}
	var servers []string
	for raw := range strings.SplitSeq(value, ",") {
		if server := strings.TrimSpace(raw); server != "" {
			servers = append(servers, server)
		}
	}
	return servers
}

func (c *Conn) ID() string   { return c.id }
func (c *Conn) Close() error { return c.ws.CloseNow() }

func (c *Conn) Send(ctx context.Context, to string, kind Kind, body any) error {
	return c.SendDraft(ctx, NewDraft(c.id, to, kind, body))
}

func (c *Conn) SendDraft(ctx context.Context, draft Draft) error {
	frame, err := draft.Seal(c.key)
	if err != nil {
		return err
	}
	return c.SendFrame(ctx, frame)
}

func (c *Conn) SendFrame(ctx context.Context, frame Frame) error {
	if frame.From != c.id {
		return errors.New("cannot send another sender's frame")
	}
	plaintext, err := frame.Open(c.key)
	if err != nil {
		return errors.Join(errors.New("frame was modified after sealing"), err)
	}
	clear(plaintext)
	data, err := EncodeFrame(frame)
	if err != nil {
		return err
	}
	return c.ws.Write(ctx, websocket.MessageText, data)
}

func (c *Conn) Reply(ctx context.Context, target Frame, kind Kind, body any) error {
	frame, err := target.Reply(c.id, kind, body, c.key)
	if err != nil {
		return err
	}
	return c.SendFrame(ctx, frame)
}

func (c *Conn) Acknowledge(ctx context.Context, original Frame) error {
	ack := NewDraft(c.id, "bus", DeliveryAck, map[string]any{})
	ack.ReplyTo = Pointer(original.ID)
	ack.ConversationID, ack.TaskID = original.ConversationID, original.TaskID
	return c.SendDraft(ctx, ack)
}

func (c *Conn) Receive(ctx context.Context) (Envelope, json.RawMessage, error) {
	for {
		kind, raw, err := c.ws.Read(ctx)
		if err != nil {
			return Envelope{}, nil, err
		}
		if kind == websocket.MessageText {
			return decodeDelivery(raw, c.key)
		}
	}
}

func decodeDelivery(raw []byte, key Key) (Envelope, json.RawMessage, error) {
	if len(raw) > MaxFrameBytes+1024 {
		return Envelope{}, nil, errors.New("oversized relay delivery")
	}
	var shape struct {
		Type  string          `json:"type"`
		Error string          `json:"error"`
		Frame json.RawMessage `json:"frame"`
	}
	if err := json.Unmarshal(raw, &shape); err != nil {
		return Envelope{}, nil, errors.New("bad relay message")
	}
	if shape.Type == "relay_error" {
		return Envelope{}, nil, errors.New("relay rejected delivery: " + shape.Error)
	}
	var delivery Envelope
	if shape.Frame != nil {
		if err := json.Unmarshal(raw, &delivery); err != nil {
			return Envelope{}, nil, errors.Join(errors.New("bad relay envelope"), err)
		}
	} else if err := json.Unmarshal(raw, &delivery.Frame); err != nil {
		return Envelope{}, nil, errors.Join(errors.New("bad v2 frame"), err)
	}
	body, err := delivery.Frame.Open(key)
	return delivery, body, err
}
