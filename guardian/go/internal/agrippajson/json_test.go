package agrippajson

import (
	"encoding/json"
	"testing"
)

func TestCanonicalPayloadMatchesExistingSignedJSON(t *testing.T) {
	input := json.RawMessage(`{"w":100.0,"z":-0,"y":"<>&\u2028\u2029\\u2028","x":[1e-5,1e-6,1e15,1e16,1.2345678901234567890,18446744073709551616,1e-999],"a":{"b":2,"a":1}}`)
	want := `{"a":{"a":1,"b":2},"w":100.0,"x":[0.00001,1e-6,1000000000000000.0,1e+16,1.2345678901234567,1.8446744073709552e+19,0.0],"y":"<>&` + "\u2028\u2029" + `\\u2028","z":-0.0}`
	got, err := CanonicalPayload(input)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != want {
		t.Fatalf("canonical result:\n%q\nwant:\n%q", got, want)
	}
}
