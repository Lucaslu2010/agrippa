package guardianhub

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const attemptsPerModel = 4

func providerKey(p provider) string {
	if p.key != "" {
		return p.key
	}
	if p.KeyEnv == "" {
		return ""
	}
	return os.Getenv(p.KeyEnv)
}

func providerClient(timeout time.Duration, proxy *url.URL) *http.Client {
	client := &http.Client{
		Timeout: timeout,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	if proxy != nil {
		transport := http.DefaultTransport.(*http.Transport).Clone()
		transport.Proxy = http.ProxyURL(proxy)
		client.Transport = transport
	}
	return client
}

func setAuthorization(request *http.Request, p provider) {
	if key := providerKey(p); key != "" {
		request.Header.Set("Authorization", "Bearer "+key)
	}
}

func discoverModels(ctx context.Context, p provider) ([]string, error) {
	endpoint, err := providerURL(p.Base, p.Loopback, "models")
	if err != nil {
		return nil, err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint.String(), nil)
	if err != nil {
		return nil, errors.New("invalid model discovery request")
	}
	setAuthorization(request, p)
	response, err := providerClient(30*time.Second, nil).Do(request)
	if err != nil {
		return nil, requestFailure(err)
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return nil, fmt.Errorf("model discovery http %s", statusText(response.StatusCode))
	}
	var body struct {
		Data []json.RawMessage `json:"data"`
	}
	if err := readProviderJSON(response.Body, &body); err != nil {
		return nil, errors.New("invalid model discovery response")
	}
	if body.Data == nil {
		return nil, errors.New("model discovery response has no data array")
	}
	models := []string{}
	for _, item := range body.Data {
		var model struct {
			ID *string `json:"id"`
		}
		if json.Unmarshal(item, &model) == nil && model.ID != nil {
			models = append(models, *model.ID)
		}
	}
	if len(models) == 0 {
		return nil, errors.New("provider returned no models")
	}
	return models, nil
}

func readProviderJSON(src io.Reader, value any) error {
	decoder := json.NewDecoder(src)
	if err := decoder.Decode(value); err != nil {
		return err
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return errors.New("unexpected data after JSON response")
	}
	return nil
}

func statusText(code int) string {
	if reason := http.StatusText(code); reason != "" {
		return fmt.Sprintf("%d %s", code, reason)
	}
	return strconv.Itoa(code)
}

func requestFailure(err error) error {
	// The request error or provider response could include the URL, a key, or
	// prompt contents. Preserve the failure class using fixed diagnostic text.
	var network net.Error
	if errors.As(err, &network) && network.Timeout() {
		return errors.New("provider request timed out")
	}
	return errors.New("provider connection failed")
}

type rankedModel struct {
	provider int
	model    string
}

type providerHealth struct {
	failures int
	until    time.Time
}

type cascade struct {
	providers []provider
	direct    *http.Client
	fallback  *http.Client

	mu      sync.Mutex
	ranking []rankedModel
	health  []providerHealth
}

func newCascade(providers []provider, preferences []modelPreference, config *proxyConfig) (*cascade, error) {
	brain := &cascade{
		providers: slices.Clone(providers), health: make([]providerHealth, len(providers)),
		direct: providerClient(120*time.Second, nil),
	}
	brain.reconfigure(preferences)
	if len(brain.ranking) == 0 {
		for i, p := range brain.providers {
			for _, model := range p.Models {
				brain.ranking = append(brain.ranking, rankedModel{i, model})
			}
		}
	}
	if config != nil && config.Mode == proxyGuardian {
		switch config.Route {
		case routeProxy, routeDirectThenProxy:
			proxy, err := parseProxyURL(config.ProxyURL)
			if err != nil {
				return nil, err
			}
			routed := providerClient(120*time.Second, proxy)
			if config.Route == routeProxy {
				brain.direct = routed
			} else {
				brain.fallback = routed
			}
		}
	}
	return brain, nil
}

func (c *cascade) reconfigure(preferences []modelPreference) {
	var hierarchy []rankedModel
	for _, preference := range preferences {
		index := slices.IndexFunc(c.providers, func(p provider) bool { return p.ID == preference.ProviderID })
		if index >= 0 && slices.Contains(c.providers[index].Models, preference.ModelID) {
			hierarchy = append(hierarchy, rankedModel{index, preference.ModelID})
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.ranking = hierarchy
}

func (c *cascade) rankingSnapshot() []rankedModel {
	c.mu.Lock()
	defer c.mu.Unlock()
	return slices.Clone(c.ranking)
}

func (c *cascade) benched(i int) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	h := &c.health[i]
	if h.until.IsZero() {
		return false
	}
	if time.Now().Before(h.until) {
		return true
	}
	*h = providerHealth{}
	return false
}

func (c *cascade) outcome(i int, ok bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	h := &c.health[i]
	if ok {
		*h = providerHealth{}
		return
	}
	h.failures++
	if h.failures >= 3 {
		h.until = time.Now().Add(time.Minute)
	}
}

// Each call returns its own attempts. Concurrent Hub work cannot consume
// another call's model usage or mix the ranking of an in-flight request.
func (c *cascade) chat(ctx context.Context, system, user string) (string, []modelAttempt, error) {
	var attempts []modelAttempt
	var diagnostics []string
	unavailable := make([]bool, len(c.providers))
	fallback := false
	for _, ranked := range c.rankingSnapshot() {
		if err := ctx.Err(); err != nil {
			return "", attempts, err
		}
		index, model := ranked.provider, ranked.model
		if unavailable[index] {
			continue
		}
		p := c.providers[index]
		if c.benched(index) {
			diagnostics = append(diagnostics, p.ID+": benched")
			continue
		}
		for attempt := 0; attempt < attemptsPerModel; attempt++ {
			start := time.Now()
			text, tokens, err := c.tryModel(ctx, p, model, system, user)
			attempts = append(attempts, modelAttempt{
				ProviderID: p.ID, ModelID: model, Success: err == nil,
				LatencyMS: uint64(time.Since(start).Milliseconds()), Tokens: tokens, Fallback: fallback,
			})
			if err == nil {
				c.outcome(index, true)
				return text, attempts, nil
			}
			if ctx.Err() != nil {
				return "", attempts, ctx.Err()
			}
			message := err.Error()
			class := classify(message)
			diagnostics = append(diagnostics, fmt.Sprintf("%s/%s: %s", p.ID, model, message))
			if class == authentication {
				unavailable[index] = true
				c.outcome(index, false)
			}
			if !class.retryable() {
				break
			}
			if attempt+1 < attemptsPerModel {
				wait := time.Second << attempt
				var status providerStatus
				if errors.As(err, &status) && status.hasRetryAfter {
					wait = status.retryAfter
				}
				fmt.Fprintf(os.Stderr, "[cascade] %s/%s transient (%s); retry %d/%d in %.0fs\n",
					p.ID, strings.ReplaceAll(model, "\n", " "), message, attempt+1, attemptsPerModel-1, wait.Seconds())
				if err := waitForRetry(ctx, wait); err != nil {
					return "", attempts, err
				}
			}
		}
		c.outcome(index, false)
		fallback = true
	}
	if len(diagnostics) == 0 {
		return "", attempts, errors.New("no providers configured and local CLI unavailable")
	}
	return "", attempts, errors.New("all providers failed: " + strings.Join(diagnostics, "; "))
}

func waitForRetry(ctx context.Context, wait time.Duration) error {
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func (c *cascade) tryModel(ctx context.Context, p provider, model, system, user string) (string, *uint64, error) {
	text, tokens, err := tryProvider(ctx, c.direct, p, model, system, user)
	if err != nil && c.fallback != nil && ctx.Err() == nil {
		return tryProvider(ctx, c.fallback, p, model, system, user)
	}
	return text, tokens, err
}

type providerStatus struct {
	code          int
	hasRetryAfter bool
	retryAfter    time.Duration
}

func (s providerStatus) Error() string {
	message := "http " + statusText(s.code)
	if s.hasRetryAfter {
		message += fmt.Sprintf(" retry-after=%d", s.retryAfter/time.Second)
	}
	return message
}

func tryProvider(ctx context.Context, client *http.Client, p provider, model, system, user string) (string, *uint64, error) {
	endpoint, err := providerURL(p.Base, p.Loopback, "chat", "completions")
	if err != nil {
		return "", nil, err
	}
	body, err := json.Marshal(object{"model": model, "messages": []object{
		{"role": "system", "content": system}, {"role": "user", "content": user},
	}})
	if err != nil {
		return "", nil, err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint.String(), bytes.NewReader(body))
	if err != nil {
		return "", nil, errors.New("invalid provider request")
	}
	request.Header.Set("Content-Type", "application/json")
	setAuthorization(request, p)
	response, err := client.Do(request)
	if err != nil {
		return "", nil, requestFailure(err)
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		status := providerStatus{code: response.StatusCode}
		if seconds, err := strconv.ParseUint(response.Header.Get("Retry-After"), 10, 64); err == nil {
			status.hasRetryAfter = true
			status.retryAfter = time.Duration(min(seconds, uint64(30))) * time.Second
		}
		return "", nil, status
	}
	var parsed struct {
		Choices []struct {
			Message struct {
				Content *string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
		Usage *struct {
			Tokens *uint64 `json:"total_tokens"`
		} `json:"usage"`
	}
	if err := readProviderJSON(response.Body, &parsed); err != nil || parsed.Choices == nil {
		return "", nil, errors.New("invalid provider response")
	}
	if len(parsed.Choices) == 0 {
		return "", nil, errors.New("empty response")
	}
	for _, choice := range parsed.Choices {
		if choice.Message.Content == nil {
			return "", nil, errors.New("invalid provider response")
		}
	}
	var tokens *uint64
	if parsed.Usage != nil {
		tokens = parsed.Usage.Tokens
	}
	return *parsed.Choices[0].Message.Content, tokens, nil
}
