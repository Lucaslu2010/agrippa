package companion

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
)

const (
	domain      = "agrippa-companion-v3"
	publicBytes = 65
	nonceBytes  = 12
	tagBytes    = 16
	requestMax  = 45_980
	replyMax    = 46_000
)

type DesktopKey struct{ public *ecdh.PublicKey }

type ReplyKey struct {
	key [32]byte
	aad string
}

func ParseDesktopKey(encoded string) (DesktopKey, error) {
	if len(encoded) != base64.RawURLEncoding.EncodedLen(publicBytes) {
		return DesktopKey{}, errors.New("invalid desktop key")
	}
	raw, err := base64.RawURLEncoding.Strict().DecodeString(encoded)
	if err != nil || len(raw) != publicBytes {
		return DesktopKey{}, errors.New("invalid desktop key")
	}
	key, err := ecdh.P256().NewPublicKey(raw)
	if err != nil {
		return DesktopKey{}, errors.New("invalid desktop key")
	}
	return DesktopKey{public: key}, nil
}

func (desktop DesktopKey) Seal(device, id string, plaintext []byte) (string, *ReplyKey, error) {
	if len(plaintext) > requestMax {
		return "", nil, errors.New("Shorten the message / 消息过长，请分段发送")
	}
	secret, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return "", nil, errors.New("cannot generate request key")
	}
	client := secret.PublicKey().Bytes()
	shared, err := secret.ECDH(desktop.public)
	if err != nil {
		return "", nil, errors.New("cannot derive request key")
	}
	defer clear(shared)
	info := string(desktop.public.Bytes()) + string(client)
	derived, err := hkdf.Key(sha256.New, shared, []byte(domain), info, 32)
	if err != nil {
		return "", nil, errors.New("cannot derive request key")
	}
	defer clear(derived)
	aead, err := newGCM(derived)
	if err != nil {
		return "", nil, errors.New("encryption failed")
	}
	nonce := make([]byte, nonceBytes)
	rand.Read(nonce)
	envelope := make([]byte, 0, len(client)+len(nonce)+len(plaintext)+tagBytes)
	envelope = append(envelope, client...)
	envelope = append(envelope, nonce...)
	envelope = aead.Seal(envelope, nonce, plaintext, []byte(domain+"\nrequest\n"+device+"\n"+id))
	reply := &ReplyKey{aad: domain + "\nreply\n" + device + "\n" + id}
	copy(reply.key[:], derived)
	return base64.RawURLEncoding.EncodeToString(envelope), reply, nil
}

func (reply *ReplyKey) Clear() { clear(reply.key[:]) }

func (reply *ReplyKey) Open(payload string) ([]byte, error) {
	defer reply.Clear()
	if len(payload) > base64.RawURLEncoding.EncodedLen(nonceBytes+tagBytes+replyMax) {
		return nil, errors.New("Invalid reply")
	}
	sealed, err := base64.RawURLEncoding.Strict().DecodeString(payload)
	if err != nil || len(sealed) < nonceBytes+tagBytes || len(sealed) > nonceBytes+tagBytes+replyMax {
		return nil, errors.New("Invalid reply")
	}
	aead, err := newGCM(reply.key[:])
	if err != nil {
		return nil, errors.New("Invalid reply")
	}
	plaintext, err := aead.Open(nil, sealed[:nonceBytes], sealed[nonceBytes:], []byte(reply.aad))
	if err != nil {
		return nil, errors.New("Invalid desktop reply / 电脑回复验证失败")
	}
	return plaintext, nil
}

func newGCM(key []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}
