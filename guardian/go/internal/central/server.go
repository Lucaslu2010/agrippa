package central

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
)

const maxWireBytes = 64 * 1024

type Config struct {
	Bind, Database, PublicOrigin string
	STUNURLs                     []string
	SessionTTL                   time.Duration
	TrustLoopbackProxy           bool
	push                         *pushProvider
}

func ReadConfig() (Config, error) {
	config := Config{
		Bind: env("AGRIPPA_BIND", "127.0.0.1:8765"), Database: env("AGRIPPA_DATABASE", "agrippa.sqlite3"),
		PublicOrigin: env("AGRIPPA_PUBLIC_ORIGIN", "https://agrippa.wh1spered.com"),
		SessionTTL:   7 * 24 * time.Hour,
		STUNURLs:     []string{},
	}
	u, err := url.Parse(config.PublicOrigin)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil ||
		(u.EscapedPath() != "" && u.EscapedPath() != "/") || u.ForceQuery || u.RawQuery != "" || strings.Contains(config.PublicOrigin, "#") {
		return config, errors.New("public origin must be an HTTP(S) origin without path/query")
	}
	config.PublicOrigin = strings.TrimSuffix(config.PublicOrigin, "/")
	if _, err := netip.ParseAddrPort(config.Bind); err != nil {
		return config, errors.New("invalid AGRIPPA_BIND address")
	}
	for _, part := range strings.Split(env("AGRIPPA_STUN_URLS", "stun:107.175.213.36:3478"), ",") {
		if item := strings.TrimSpace(part); item != "" {
			config.STUNURLs = append(config.STUNURLs, item)
		}
	}
	switch env("AGRIPPA_TRUST_LOOPBACK_PROXY", "false") {
	case "true":
		config.TrustLoopbackProxy = true
	case "false":
	default:
		return config, errors.New("AGRIPPA_TRUST_LOOPBACK_PROXY must be true or false")
	}
	config.push, err = configurePush()
	return config, err
}

func env(key, fallback string) string {
	if value, ok := os.LookupEnv(key); ok {
		return value
	}
	return fallback
}

type apiError struct {
	status        int
	code, message string
}

func (e apiError) Error() string { return e.message }
func bad(message string) error   { return apiError{400, "invalid_request", message} }
func unavailable() error         { return apiError{404, "unavailable", "Device unavailable"} }
func unauthorized() error        { return apiError{401, "unauthorized", "Authentication required"} }

func sendError(w http.ResponseWriter, err error) {
	var response apiError
	if !errors.As(err, &response) {
		response = apiError{500, "internal_error", "Internal server error"}
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(response.status)
	_ = json.NewEncoder(w).Encode(fields{"error": response.code, "message": response.message})
}

type fields map[string]any
type endpoint func(http.ResponseWriter, *http.Request) (any, error)

type Server struct {
	config Config
	db     *sql.DB
	// A route mutation, attachment, or relay decision sees one current
	// connection generation and one authoritative directory state.
	gate    sync.Mutex
	online  map[string]*connection
	sockets chan struct{}

	passwords sync.Mutex
	active    map[netip.Addr]struct{}
	rates     map[netip.Addr]rateEntry
	stopPush  context.CancelFunc
	pushDone  chan struct{}
	pushWake  chan struct{}
}

func New(config Config) (*Server, error) {
	db, err := openStore(config.Database)
	if err != nil {
		return nil, err
	}
	if config.STUNURLs == nil {
		config.STUNURLs = []string{}
	}
	s := &Server{
		config: config, db: db, online: make(map[string]*connection),
		sockets: make(chan struct{}, 1024), active: make(map[netip.Addr]struct{}),
		rates: make(map[netip.Addr]rateEntry),
	}
	if config.push != nil {
		ctx, cancel := context.WithCancel(context.Background())
		s.stopPush = cancel
		s.pushDone = make(chan struct{})
		s.pushWake = make(chan struct{}, 1)
		go s.processPushes(ctx)
	}
	return s, nil
}

func (s *Server) Close() error {
	if s.stopPush != nil {
		s.stopPush()
		<-s.pushDone
	}
	s.gate.Lock()
	defer s.gate.Unlock()
	for id, c := range s.online {
		c.cancel()
		delete(s.online, id)
	}
	return s.db.Close()
}

func (s *Server) Handler(assets fs.FS) http.Handler {
	mux := http.NewServeMux()
	add := func(path string, methods map[string]endpoint) {
		mux.HandleFunc(path, func(w http.ResponseWriter, r *http.Request) {
			method := r.Method
			if method == "HEAD" && methods["GET"] != nil {
				method = "GET"
			}
			handle := methods[method]
			if handle == nil {
				sendError(w, apiError{405, "method_not_allowed", "Method not allowed"})
				return
			}
			value, err := handle(w, r)
			switch {
			case err != nil:
				sendError(w, err)
			case value == responseSent:
			case value == nil:
				w.WriteHeader(http.StatusNoContent)
			default:
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(value)
			}
		})
	}
	single := func(path, method string, handle endpoint) {
		add(path, map[string]endpoint{method: handle})
	}
	single("/health", "GET", func(http.ResponseWriter, *http.Request) (any, error) {
		return fields{"status": "ok"}, nil
	})
	single("/v1/auth/register", "POST", s.register)
	single("/v1/auth/login", "POST", s.login)
	single("/v1/auth/logout", "POST", s.logout)
	single("/v1/auth/password", "POST", s.changePassword)
	single("/v1/auth/logout-others", "POST", s.signOutOthers)
	single("/v1/me", "GET", s.me)
	single("/v1/devices/challenge", "POST", s.challenge)
	add("/v1/devices", map[string]endpoint{"GET": s.devices, "POST": s.registerDevice})
	add("/v1/devices/{id}", map[string]endpoint{"DELETE": s.deleteDevice, "PATCH": s.renameDevice})
	single("/v1/companion", "POST", s.companion)
	single("/v1/ws", "GET", s.upgrade)
	single("/v1/sync", "POST", s.syncRequest)
	single("/v1/notices", "GET", s.notices)
	single("/v1/notices/{id}", "GET", s.notices)
	single("/v1/notices/{id}/read", "POST", s.markNoticeRead)
	add("/v1/push/installations/{id}", map[string]endpoint{"PUT": s.installPush, "DELETE": s.uninstallPush})
	for _, asset := range siteAssets {
		single(asset.path, "GET", func(w http.ResponseWriter, _ *http.Request) (any, error) {
			content, err := fs.ReadFile(assets, asset.name)
			if err != nil {
				return nil, err
			}
			w.Header().Set("Content-Type", asset.contentType)
			_, _ = w.Write(content)
			return responseSent, nil
		})
	}
	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		sendError(w, apiError{404, "not_found", "Not found"})
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Frame-Options", "DENY")
		r.Body = http.MaxBytesReader(w, r.Body, maxWireBytes)
		mux.ServeHTTP(w, r)
	})
}

var responseSent = new(struct{})

var siteAssets = []struct{ path, name, contentType string }{
	{"/{$}", "index.html", "text/html; charset=utf-8"},
	{"/app.js", "app.js", "text/javascript; charset=utf-8"},
	{"/companion.js", "companion.js", "text/javascript; charset=utf-8"},
	{"/chat.js", "chat.js", "text/javascript; charset=utf-8"},
	{"/math.js", "math.js", "text/javascript; charset=utf-8"},
	{"/katex.min.js", "katex.min.js", "text/javascript; charset=utf-8"},
	{"/LICENSE.katex", "LICENSE.katex", "text/plain; charset=utf-8"},
	{"/mark.png", "mark.png", "image/png"},
	{"/oauth/client-metadata.json", "client-metadata.json", "application/json"},
	{"/portrait.png", "portrait.png", "image/png"},
	{"/style.css", "style.css", "text/css; charset=utf-8"},
}

func decodeRequest(r *http.Request, value any, strict bool, message string) error {
	contentType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || (contentType != "application/json" && !(strings.HasPrefix(contentType, "application/") && strings.HasSuffix(contentType, "+json"))) {
		return bad(message)
	}
	data, err := io.ReadAll(r.Body)
	if err != nil || !utf8.Valid(data) || decodeJSON(data, value, strict) != nil {
		return bad(message)
	}
	return nil
}

func decodeJSON(data []byte, value any, strict bool) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	if strict {
		dec.DisallowUnknownFields()
	}
	if err := dec.Decode(value); err != nil {
		return err
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return errors.New("expected one JSON value")
	}
	return nil
}

func nowMS() int64 { return time.Now().UnixMilli() }

func Run(assets fs.FS) error {
	config, err := ReadConfig()
	if err != nil {
		return err
	}
	s, err := New(config)
	if err != nil {
		return err
	}
	defer s.Close()
	listener, err := net.Listen("tcp", config.Bind)
	if err != nil {
		return err
	}
	fmt.Fprintf(os.Stderr, "Agrippa central listening on %s\n", listener.Addr())
	server := &http.Server{Handler: s.Handler(assets)}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	done := make(chan struct{})
	go func() {
		defer close(done)
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdown)
	}()
	if err := server.Serve(listener); err != nil {
		if !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		<-done
	}
	return nil
}
