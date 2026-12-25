package gap

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"unicode/utf8"
)

const ProtocolVersion uint16 = 2
const MaxFrameBytes = 2 * 1024 * 1024

type Key [32]byte

func derive(passphrase, domain string) Key {
	// PBKDF2 has fixed, protocol-defined parameters. The standard library
	// reports errors only for invalid parameters.
	key, err := pbkdf2.Key(sha256.New, passphrase, []byte(domain), 600_000, 32)
	if err != nil {
		panic(err)
	}
	defer clear(key)
	return Key(key)
}

func DeriveKey(passphrase string) Key {
	return derive(passphrase, "guardian-agent-protocol-v1")
}

func DeriveSettingsKey(passphrase string) Key {
	return derive(passphrase, "guardian-settings-sync-v1")
}

func DeriveRelayAuthKey(group Key) Key {
	mac := hmac.New(sha256.New, group[:])
	mac.Write([]byte("guardian-relay-auth-v1"))
	return Key(mac.Sum(nil))
}

func DecodeKey(input string) (Key, error) {
	key, err := decodeBase64(strings.TrimSpace(input))
	if err != nil || len(key) != 32 {
		return Key{}, errors.New("key must decode to exactly 32 bytes")
	}
	return Key(key), nil
}

func EncodeKey(key Key) string { return base64.StdEncoding.EncodeToString(key[:]) }

func decodeBase64(s string) ([]byte, error) {
	if strings.ContainsAny(s, "\r\n") {
		return nil, errors.New("invalid base64")
	}
	return base64.StdEncoding.Strict().DecodeString(s)
}

func NewID() string {
	var id [16]byte
	rand.Read(id[:])
	id[6] = id[6]&0x0f | 0x40
	id[8] = id[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", id[:4], id[4:6], id[6:8], id[8:10], id[10:])
}

func Pointer[T any](value T) *T { return &value }

type Frame struct {
	ProtocolVersion uint16                     `json:"protocol_version"`
	ID              string                     `json:"id"`
	From            string                     `json:"from"`
	To              string                     `json:"to"`
	Kind            Kind                       `json:"kind"`
	ReplyTo         *string                    `json:"reply_to,omitempty"`
	ConversationID  *string                    `json:"conversation_id,omitempty"`
	TaskID          *string                    `json:"task_id,omitempty"`
	EventID         *string                    `json:"event_id,omitempty"`
	Sequence        *uint64                    `json:"sequence,omitempty"`
	Caps            []string                   `json:"caps,omitempty"`
	Auth            *string                    `json:"auth,omitempty"`
	Options         map[string]json.RawMessage `json:"options,omitempty"`
	Body            string                     `json:"body"`
}

type Draft struct {
	Frame
	Body any
}

func NewDraft(from, to string, kind Kind, body any) Draft {
	return Draft{Frame: Frame{ProtocolVersion: ProtocolVersion, ID: NewID(), From: from, To: to, Kind: kind}, Body: body}
}

func (d *Draft) RelayCursor(value uint64) {
	if d.Options == nil {
		d.Options = make(map[string]json.RawMessage)
	}
	raw, _ := json.Marshal(value)
	d.Options["relay_cursor"] = raw
}

func (d Draft) Seal(key Key) (Frame, error) {
	f := d.Frame
	body, err := marshal(d.Body)
	if err != nil {
		return Frame{}, err
	}
	if err := f.validateBodyIdentity(body); err != nil {
		return Frame{}, err
	}
	additional, err := f.aad()
	if err != nil {
		return Frame{}, err
	}
	f.Body, err = Seal(key, body, additional)
	if err != nil {
		return Frame{}, err
	}
	if _, err := EncodeFrame(f); err != nil {
		return Frame{}, err
	}
	return f, nil
}

func (f Frame) Reply(from string, kind Kind, body any, key Key) (Frame, error) {
	d := NewDraft(from, f.From, kind, body)
	d.ReplyTo = Pointer(f.ID)
	d.ConversationID, d.TaskID = f.ConversationID, f.TaskID
	return d.Seal(key)
}

func (f Frame) Open(key Key) (json.RawMessage, error) {
	if f.ProtocolVersion != ProtocolVersion {
		return nil, errors.New("unsupported GAP frame version (v2 required)")
	}
	aad, err := f.aad()
	if err != nil {
		return nil, err
	}
	body, err := Open(key, f.Body, aad)
	if err != nil {
		return nil, err
	}
	if !json.Valid(body) {
		clear(body)
		return nil, errors.New("invalid GAP body JSON")
	}
	if err := f.validateBodyIdentity(body); err != nil {
		clear(body)
		return nil, err
	}
	return body, nil
}

func (f Frame) validateBodyIdentity(body []byte) error {
	var values map[string]json.RawMessage
	if err := json.Unmarshal(body, &values); err != nil && f.Kind == ConversationEvent {
		return errors.New("invalid conversation event")
	}
	for name, expected := range map[string]*string{"task_id": f.TaskID, "conversation_id": f.ConversationID, "event_id": f.EventID} {
		if raw, ok := values[name]; ok && expected != nil {
			var actual *string
			if json.Unmarshal(raw, &actual) != nil || actual == nil || *actual != *expected {
				return fmt.Errorf("body/header %s mismatch", name)
			}
		}
	}
	if f.Kind == ConversationEvent {
		var event struct {
			Event        *string `json:"event_id"`
			Conversation *string `json:"conversation_id"`
			Task         *string `json:"task_id"`
			Sequence     *uint64 `json:"sequence"`
			Timestamp    *uint64 `json:"timestamp_ms"`
			Source       *string `json:"source"`
			Kind         *string `json:"kind"`
		}
		if json.Unmarshal(body, &event) != nil || event.Event == nil || event.Conversation == nil ||
			event.Sequence == nil || event.Timestamp == nil || event.Source == nil || event.Kind == nil || values["content"] == nil {
			return errors.New("invalid conversation event")
		}
		switch *event.Kind {
		case "message", "task_state", "task_progress", "task_result", "workspace_update", "side_task_result", "system":
		default:
			return errors.New("invalid conversation event kind")
		}
		if !same(f.ConversationID, event.Conversation) || !same(f.EventID, event.Event) ||
			!same(f.TaskID, event.Task) || !same(f.Sequence, event.Sequence) || f.From != *event.Source {
			return errors.New("conversation event body/header identity mismatch")
		}
	}
	return nil
}

func same[T comparable](a, b *T) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}

func (f Frame) aad() ([]byte, error) {
	caps := f.Caps
	if caps == nil {
		caps = []string{}
	}
	options := f.Options
	if options == nil {
		options = map[string]json.RawMessage{}
	}
	// JSON object keys in routing options are part of the authenticated
	// representation. Decode before marshaling so nested objects sort too.
	var canonicalOptions = make(map[string]any, len(options))
	for name, raw := range options {
		var value any
		decoder := json.NewDecoder(bytes.NewReader(raw))
		decoder.UseNumber()
		if err := decoder.Decode(&value); err != nil {
			return nil, err
		}
		canonicalOptions[name] = value
	}
	header := []any{f.ProtocolVersion, f.ID, f.From, f.To, f.Kind, f.ReplyTo, f.ConversationID,
		f.TaskID, f.EventID, f.Sequence, caps, f.Auth, canonicalOptions}
	data, err := marshal(header)
	return append([]byte("guardian-frame-v2\x00"), data...), err
}

type Envelope struct {
	Frame       Frame   `json:"frame"`
	RelayCursor *uint64 `json:"relay_cursor"`
}

func (e *Envelope) UnmarshalJSON(data []byte) error {
	if err := objectKeys(data, []string{"frame"}, []string{"relay_cursor"}); err != nil {
		return err
	}
	type alias Envelope
	return json.Unmarshal(data, (*alias)(e))
}

func (f *Frame) UnmarshalJSON(data []byte) error {
	if err := objectKeys(data, []string{"protocol_version", "id", "from", "to", "kind", "body"},
		[]string{"reply_to", "conversation_id", "task_id", "event_id", "sequence", "caps", "auth", "options"}); err != nil {
		return err
	}
	type alias Frame
	if err := json.Unmarshal(data, (*alias)(f)); err != nil {
		return err
	}
	if !validKind(f.Kind) {
		return errors.New("invalid GAP frame kind")
	}
	return nil
}

func EncodeFrame(frame Frame) ([]byte, error) {
	raw, err := marshal(frame)
	if err == nil && len(raw) > MaxFrameBytes {
		err = errors.New("GAP frame exceeds 2 MiB")
	}
	return raw, err
}

// Marshal retains UTF-8 like serde_json, including the two Unicode line
// separator characters Go escapes even when HTML escaping is disabled.
func marshal(value any) ([]byte, error) {
	var buffer bytes.Buffer
	enc := json.NewEncoder(&buffer)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(value); err != nil {
		return nil, err
	}
	raw := bytes.TrimSuffix(buffer.Bytes(), []byte("\n"))
	if !bytes.Contains(raw, []byte(`\u202`)) {
		return raw, nil
	}
	result := make([]byte, 0, len(raw))
	for i := 0; i < len(raw); i++ {
		if raw[i] != '\\' || i+1 >= len(raw) {
			result = append(result, raw[i])
			continue
		}
		switch {
		case bytes.HasPrefix(raw[i:], []byte(`\u2028`)):
			result = utf8.AppendRune(result, '\u2028')
			i += 5
		case bytes.HasPrefix(raw[i:], []byte(`\u2029`)):
			result = utf8.AppendRune(result, '\u2029')
			i += 5
		default:
			result = append(result, raw[i], raw[i+1])
			i++
		}
	}
	return result, nil
}

func objectKeys(data []byte, required, optional []string) error {
	if !utf8.Valid(data) {
		return errors.New("GAP JSON must be UTF-8")
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	first, err := decoder.Token()
	if err != nil || first != json.Delim('{') {
		return errors.New("expected GAP JSON object")
	}
	allowed := make(map[string]bool, len(required)+len(optional))
	for _, key := range required {
		allowed[key] = true
	}
	for _, key := range optional {
		allowed[key] = false
	}
	for decoder.More() {
		token, err := decoder.Token()
		if err != nil {
			return err
		}
		key, ok := token.(string)
		requiredKey, permitted := allowed[key]
		if !ok || !permitted {
			return errors.New("unknown or duplicate GAP JSON field")
		}
		var value json.RawMessage
		if err := decoder.Decode(&value); err != nil {
			return err
		}
		if requiredKey && bytes.Equal(value, []byte("null")) {
			return errors.New("missing required GAP JSON field")
		}
		delete(allowed, key)
	}
	for _, missing := range allowed {
		if missing {
			return errors.New("missing required GAP JSON field")
		}
	}
	if _, err := decoder.Token(); err != nil {
		return err
	}
	if _, err := decoder.Token(); err != io.EOF {
		return errors.New("unexpected data after GAP JSON object")
	}
	return nil
}

func gcm(key Key) cipher.AEAD {
	block, err := aes.NewCipher(key[:])
	if err != nil {
		panic(err)
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		panic(err)
	}
	return aead
}

func Seal(key Key, plaintext, aad []byte) (string, error) {
	aead := gcm(key)
	nonce := make([]byte, aead.NonceSize())
	rand.Read(nonce)
	return base64.StdEncoding.EncodeToString(aead.Seal(nonce, nonce, plaintext, aad)), nil
}

func Open(key Key, sealed string, aad []byte) ([]byte, error) {
	data, err := decodeBase64(sealed)
	aead := gcm(key)
	if err != nil || len(data) < aead.NonceSize()+aead.Overhead() {
		return nil, errors.New("invalid sealed frame")
	}
	plaintext, err := aead.Open(nil, data[:aead.NonceSize()], data[aead.NonceSize():], aad)
	if err != nil {
		return nil, errors.New("decrypt failed (wrong passphrase or tampered frame)")
	}
	return plaintext, nil
}
