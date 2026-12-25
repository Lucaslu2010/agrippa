package companion

import (
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/base64"
	"testing"
)

// Keep this browser fixture in sync with the Rust companion protocol tests.
func TestBrowserReplyIsBoundToItsRequest(t *testing.T) {
	const host = "BGsX0fLhLEJH-Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU"
	const client = "BHzyexiNA09-ilI4AwS1GsPAiWnid_IbNaYLSPxHZpl4B3dVENuO0EApPZrGn3Qw27p9reY86YIpngS3nSJ4c9E"
	const envelope = "ECEyQ1RldoeYqbrLTL7XX-E-ET5aAgv5Ld0BByB_7ROYUeUtn7azZD3LBPI7NbS_2BH2ADKm"
	desktop, err := ParseDesktopKey(host)
	if err != nil {
		t.Fatal(err)
	}
	clientBytes, err := base64.RawURLEncoding.DecodeString(client)
	if err != nil {
		t.Fatal(err)
	}
	derived, err := hkdf.Key(sha256.New, clientBytes[1:33], []byte(domain), string(desktop.public.Bytes())+string(clientBytes), 32)
	if err != nil {
		t.Fatal(err)
	}
	for _, context := range []string{"reply\nhost\nid", "request\nhost\nid", "reply\nother\nid", "reply\nhost\nother"} {
		key := ReplyKey{aad: domain + "\n" + context}
		copy(key.key[:], derived)
		decoded, err := key.Open(envelope)
		if context == "reply\nhost\nid" {
			if err != nil || string(decoded) != `{"threads":[],"more":true}` {
				t.Fatalf("browser reply failed: %v", err)
			}
		} else if err == nil {
			t.Fatalf("accepted reply for a different context: %q", context)
		}
	}
}
