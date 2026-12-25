package device

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"strings"

	"agrippa/internal/agrippajson"
	"agrippa/internal/agrippasignature"
)

const (
	maxWire         = 64 * 1024
	maxPayload      = 16 * 1024
	desktopProtocol = 2
)

var b64 = base64.StdEncoding.Strict()
var errInvalidJSON = errors.New("invalid JSON fields")

type account struct {
	ID       string `json:"id"`
	Username string `json:"username"`
}

type directoryDevice struct {
	ID            string  `json:"id"`
	Name          string  `json:"name"`
	Platform      string  `json:"platform"`
	PublicKey     string  `json:"public_key"`
	Online        bool    `json:"online"`
	ChatAvailable bool    `json:"chat_available"`
	ChatPublicKey *string `json:"chat_public_key,omitempty"`
	LastSeenMS    uint64  `json:"last_seen_ms"`
}

type object map[string]any

type peerHello struct {
	PublicKey string `json:"ephemeral_public"`
	Nonce     string `json:"nonce"`
	Signature string `json:"signature"`
}

type peerSignal struct {
	Kind      string          `json:"kind"`
	Hello     *peerHello      `json:"hello,omitempty"`
	SDP       string          `json:"sdp,omitempty"`
	Candidate json.RawMessage `json:"candidate,omitempty"`
}

type envelope struct {
	MessageID  string `json:"message_id"`
	Nonce      string `json:"nonce"`
	Ciphertext string `json:"ciphertext"`
}

type frame struct {
	Type            string            `json:"type"`
	Challenge       string            `json:"challenge"`
	Account         account           `json:"account"`
	DeviceID        string            `json:"device_id"`
	DesktopProtocol int               `json:"desktop_protocol"`
	StunURLs        []string          `json:"stun_urls"`
	Devices         []directoryDevice `json:"devices"`
	From            string            `json:"from"`
	ConnectionID    string            `json:"connection_id"`
	Body            json.RawMessage   `json:"body"`
	Envelope        envelope          `json:"envelope"`
	RequestID       string            `json:"request_id"`
	Payload         string            `json:"payload"`
	Code            string            `json:"code"`
}

type peerMessage struct {
	Type    string          `json:"type"`
	ID      string          `json:"id"`
	Method  string          `json:"method"`
	Payload json.RawMessage `json:"payload"`
	OK      bool            `json:"ok"`
	Result  json.RawMessage `json:"result"`
	Error   *string         `json:"error"`
}

func (m peerMessage) wire() object {
	switch m.Type {
	case "request":
		return object{"type": m.Type, "id": m.ID, "method": m.Method, "payload": m.Payload}
	case "response":
		return object{"type": m.Type, "id": m.ID, "ok": m.OK, "result": m.Result, "error": m.Error}
	default:
		return object{"type": m.Type, "id": m.ID}
	}
}

var marshalWire = agrippajson.Marshal
var canonicalPayload = agrippajson.CanonicalPayload
var wireTuple = agrippajson.Tuple

func strictDecode(data []byte, output any) error {
	reader := json.NewDecoder(bytes.NewReader(data))
	reader.DisallowUnknownFields()
	if err := reader.Decode(output); err != nil {
		return errInvalidJSON
	}
	if reader.Decode(new(any)) != io.EOF {
		return errInvalidJSON
	}
	return nil
}

func uuid() string {
	var id [16]byte
	rand.Read(id[:])
	id[6] = id[6]&15 | 64
	id[8] = id[8]&63 | 128
	return hex.EncodeToString(id[:4]) + "-" + hex.EncodeToString(id[4:6]) + "-" + hex.EncodeToString(id[6:8]) + "-" + hex.EncodeToString(id[8:10]) + "-" + hex.EncodeToString(id[10:])
}

func isUUID(value string) bool {
	if len(value) != 36 || value[8] != '-' || value[13] != '-' || value[18] != '-' || value[23] != '-' {
		return false
	}
	compact := strings.ReplaceAll(value, "-", "")
	_, err := hex.DecodeString(compact)
	return len(compact) == 32 && err == nil
}

func decode64(s string, n int) ([]byte, error) {
	if len(s) != b64.EncodedLen(n) {
		return nil, errors.New("invalid encoded length")
	}
	return decode64Bound(s, n, n)
}

func decode64Bound(s string, minimum, maximum int) ([]byte, error) {
	if len(s) > b64.EncodedLen(maximum) {
		return nil, errors.New("invalid encoded length")
	}
	raw, err := b64.DecodeString(s)
	if err != nil || len(raw) < minimum || len(raw) > maximum || b64.EncodeToString(raw) != s {
		return nil, errors.New("invalid base64 field")
	}
	return raw, nil
}

func sign(seed ed25519.PrivateKey, data []byte) string {
	return b64.EncodeToString(ed25519.Sign(seed, data))
}

func helloBytes(account, from, to, epoch string, h peerHello) []byte {
	return wireTuple("agrippa-peer-v1", account, from, to, epoch, h.PublicKey, h.Nonce)
}

type ephemeral struct {
	key   *ecdh.PrivateKey
	hello peerHello
}

func ephemeralFor(identity ed25519.PrivateKey, account, local, remote, epoch string) (ephemeral, error) {
	key, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return ephemeral{}, err
	}
	nonce := make([]byte, 32)
	rand.Read(nonce)
	hello := peerHello{PublicKey: b64.EncodeToString(key.PublicKey().Bytes()), Nonce: b64.EncodeToString(nonce)}
	hello.Signature = sign(identity, helloBytes(account, local, remote, epoch, hello))
	return ephemeral{key: key, hello: hello}, nil
}

func verifyHello(identity, account, local, remote, epoch string, hello peerHello) (*ecdh.PublicKey, error) {
	if !agrippasignature.Verify(identity, helloBytes(account, remote, local, epoch, hello), hello.Signature) {
		return nil, errors.New("invalid peer signature")
	}
	if _, err := decode64(hello.Nonce, 32); err != nil {
		return nil, err
	}
	ephemeral, err := decode64(hello.PublicKey, 32)
	if err != nil {
		return nil, err
	}
	return ecdh.X25519().NewPublicKey(ephemeral)
}

type sessionCipher struct {
	send, receive                 cipher.AEAD
	account, local, remote, epoch string
}

func (e ephemeral) establish(public *ecdh.PublicKey, peer peerHello, account, local, remote, epoch string) (sessionCipher, error) {
	shared, err := e.key.ECDH(public)
	if err != nil {
		return sessionCipher{}, err
	}
	defer clear(shared)
	first, second := e.hello, peer
	if local > remote {
		first, second = second, first
	}
	salt := wireTuple("agrippa-keys-v1", account, epoch, first, second)
	derive := func(from, to string) (cipher.AEAD, error) {
		key, err := hkdf.Key(sha256.New, shared, salt, string(wireTuple("agrippa-direction-v1", from, to)), 32)
		if err != nil {
			return nil, err
		}
		defer clear(key)
		block, err := aes.NewCipher(key)
		if err != nil {
			return nil, err
		}
		return cipher.NewGCM(block)
	}
	send, err := derive(local, remote)
	if err != nil {
		return sessionCipher{}, err
	}
	receive, err := derive(remote, local)
	if err != nil {
		return sessionCipher{}, err
	}
	return sessionCipher{send: send, receive: receive, account: account, local: local, remote: remote, epoch: epoch}, nil
}

func (s *sessionCipher) seal(m peerMessage) (envelope, error) {
	bytes, err := marshalWire(m.wire())
	if err != nil {
		return envelope{}, err
	}
	defer clear(bytes)
	if len(bytes) > maxPayload {
		return envelope{}, errors.New("peer payload exceeds 16 KiB protocol bound")
	}
	id := m.ID
	nonce := make([]byte, 12)
	rand.Read(nonce)
	ciphertext := s.send.Seal(nil, nonce, bytes, wireTuple("agrippa-body-v1", s.account, s.local, s.remote, s.epoch, id))
	return envelope{MessageID: id, Nonce: b64.EncodeToString(nonce), Ciphertext: b64.EncodeToString(ciphertext)}, nil
}

func (s *sessionCipher) open(e envelope) (peerMessage, error) {
	var message peerMessage
	nonce, err := decode64(e.Nonce, 12)
	if err != nil {
		return message, err
	}
	ciphertext, err := decode64Bound(e.Ciphertext, 16, maxPayload+16)
	if err != nil {
		return message, err
	}
	bytes, err := s.receive.Open(nil, nonce, ciphertext, wireTuple("agrippa-body-v1", s.account, s.remote, s.local, s.epoch, e.MessageID))
	if err != nil {
		return message, errors.New("invalid peer envelope")
	}
	defer clear(bytes)
	if err = json.Unmarshal(bytes, &message); err != nil {
		return message, errors.New("invalid peer message")
	}
	if len(message.ID) == 0 || len(message.ID) > 128 {
		return message, errors.New("invalid peer message id")
	}
	return message, nil
}
