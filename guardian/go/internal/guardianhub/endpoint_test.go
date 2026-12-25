package guardianhub

import "testing"

func TestProviderIdentityMatchesExistingURLBindings(t *testing.T) {
	for input, expected := range map[string]string{
		"HTTPS://EXAMPLE.TEST:0443/v1/":          "https://example.test/v1/models",
		"https://exämple.test/v١/":               "https://xn--exmple-cua.test/v%D9%A1/models",
		"https://example.test/v1/a/%2e%2e/b/%2E": "https://example.test/v1/b/models",
		"https://example.test/v1/a//./":          "https://example.test/v1/a//models",
		"https://example.test/v1/%2f":            "https://example.test/v1/%2f/models",
		"https://127.1:443/v1":                   "https://127.0.0.1/v1/models",
		"https://[::ffff:127.0.0.1]:443/v1":      "https://[::ffff:7f00:1]/v1/models",
	} {
		got, err := providerIdentity(input, false)
		if err != nil || got != expected {
			t.Errorf("%q: got %q, want %q, error %v", input, got, expected, err)
		}
	}
	for _, invalid := range []string{
		"http://localhost:3030",
		"http://127.0.0.1@external.test",
		"http://[::ffff:127.0.0.1]:4040",
		"https://@example.test",
		"https://example.test/v1#",
		"https://example.test/v1?",
		"https://[example.test]",
		"https://example.test:0",
	} {
		if _, err := providerIdentity(invalid, true); err == nil {
			t.Errorf("accepted unsafe endpoint %q", invalid)
		}
	}
}
