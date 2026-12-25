package device

import (
	"encoding/json"
	"errors"
	"net/url"
	"strings"
	"unicode"
	"unicode/utf16"
)

const modelLimit = 1024 * 1024
const maxModelSecret = 131072
const codexEndpoint = "https://chatgpt.com/backend-api/codex"

var modelInvalid = errors.New("model_invalid")
var modelEndpoint = errors.New("model_endpoint")
var modelLarge = errors.New("model_large")

type modelBundle struct {
	Version   int             `json:"version"`
	Providers []modelProvider `json:"providers"`
}
type modelProvider struct {
	Adapter   string                     `json:"adapter"`
	Title     string                     `json:"title"`
	Endpoint  string                     `json:"endpoint"`
	Paused    *bool                      `json:"paused"`
	Models    []string                   `json:"models"`
	Reasoning map[string][]string        `json:"reasoningLevels,omitempty"`
	APIKey    *string                    `json:"apiKey,omitempty"`
	Tokens    map[string]json.RawMessage `json:"tokens,omitempty"`
}

func cleanModel(s string, n int) bool {
	return len(s) <= n && strings.TrimSpace(s) != "" && strings.IndexFunc(s, unicode.IsControl) < 0
}
func modelString(raw json.RawMessage) string {
	var value string
	_ = json.Unmarshal(raw, &value)
	return value
}
func (b modelBundle) validate() error {
	if b.Version != 1 || len(b.Providers) < 1 || len(b.Providers) > 128 {
		return modelInvalid
	}
	for _, p := range b.Providers {
		if err := p.validate(); err != nil {
			return err
		}
	}
	return nil
}
func (p modelProvider) validate() error {
	if !cleanModel(p.Title, 640) || len(utf16.Encode([]rune(p.Title))) > 160 || !cleanModel(p.Endpoint, 2048) || p.Models == nil || len(p.Models) > 12000 || p.Paused == nil {
		return modelInvalid
	}
	u, err := url.Parse(p.Endpoint)
	if err != nil {
		return modelInvalid
	}
	host := strings.ToLower(u.Hostname())
	local := host == "localhost" || host == "127.0.0.1" || host == "::1"
	if host == "" || u.Scheme != "https" && !(u.Scheme == "http" && local) || u.User != nil || u.RawQuery != "" || u.ForceQuery || strings.ContainsAny(p.Endpoint, "\\#") {
		return modelEndpoint
	}
	switch p.Adapter {
	case "openai_compatible", "anthropic":
		if p.Tokens != nil || p.APIKey != nil && !cleanModel(*p.APIKey, maxModelSecret) {
			return modelInvalid
		}
	case "openai_codex":
		if strings.TrimRight(p.Endpoint, "/") != codexEndpoint || p.APIKey != nil {
			return modelEndpoint
		}
		if !cleanModel(modelString(p.Tokens["access_token"]), maxModelSecret) || !cleanModel(modelString(p.Tokens["refresh_token"]), maxModelSecret) {
			return modelInvalid
		}
		for key, raw := range p.Tokens {
			switch key {
			case "access_token", "refresh_token", "id_token", "token_type", "scope", "expires_in", "expires_at", "last_refresh":
			default:
				return modelInvalid
			}
			if len(raw) == 0 {
				return modelInvalid
			}
			switch raw[0] {
			case '"':
				if !cleanModel(modelString(raw), maxModelSecret) {
					return modelInvalid
				}
			case 'n', '-', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9':
			default:
				return modelInvalid
			}
		}
		data, err := marshalWire(p.Tokens)
		if err != nil {
			return modelInvalid
		}
		defer clear(data)
		if len(data) > maxModelSecret {
			return modelLarge
		}
	default:
		return modelInvalid
	}
	names := make(map[string]bool, len(p.Models))
	for _, name := range p.Models {
		if names[name] || !cleanModel(name, 2048) || len(utf16.Encode([]rune(name))) > 512 {
			return modelInvalid
		}
		names[name] = true
	}
	for name, levels := range p.Reasoning {
		if !names[name] || levels == nil || len(levels) > 32 {
			return modelInvalid
		}
		for _, level := range levels {
			if !cleanModel(level, 32) {
				return modelInvalid
			}
		}
	}
	return nil
}
