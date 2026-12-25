// Package agrippasignature verifies the existing Agrippa wire signatures.
package agrippasignature

import (
	"crypto/ed25519"
	"encoding/base64"

	"filippo.io/edwards25519"
)

var encoding = base64.StdEncoding.Strict()

// Verify matches the native clients' strict Ed25519 check, including rejecting
// small-order public keys and commitments. Both fields use padded base64.
func Verify(publicKey string, message []byte, signature string) bool {
	key, ok := decode(publicKey, ed25519.PublicKeySize)
	if !ok {
		return false
	}
	proof, ok := decode(signature, ed25519.SignatureSize)
	if !ok {
		return false
	}
	for _, encoded := range [][]byte{key, proof[:ed25519.PublicKeySize]} {
		point, err := new(edwards25519.Point).SetBytes(encoded)
		if err != nil || new(edwards25519.Point).MultByCofactor(point).Equal(edwards25519.NewIdentityPoint()) == 1 {
			return false
		}
	}
	return ed25519.Verify(ed25519.PublicKey(key), message, proof)
}

func decode(text string, size int) ([]byte, bool) {
	if len(text) != encoding.EncodedLen(size) {
		return nil, false
	}
	data, err := encoding.DecodeString(text)
	return data, err == nil && len(data) == size && encoding.EncodeToString(data) == text
}
