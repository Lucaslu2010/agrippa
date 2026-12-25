package gap

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

const (
	maxConnections = 64
	maxPerIP       = 8
	queueRecords   = 32
	peerBytes      = 8 * 1024 * 1024
	globalBytes    = 64 * 1024 * 1024
	writeTimeout   = 10 * time.Second
)

type quota struct {
	mu        sync.Mutex
	remaining int
	wake      chan struct{}
}

func newQuota(bytes int) *quota { return &quota{remaining: bytes, wake: make(chan struct{})} }

func (q *quota) try(bytes int) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	if bytes > q.remaining {
		return false
	}
	q.remaining -= bytes
	return true
}

func (q *quota) take(ctx context.Context, bytes int) error {
	for {
		q.mu.Lock()
		if bytes <= q.remaining {
			q.remaining -= bytes
			q.mu.Unlock()
			return nil
		}
		wake := q.wake
		q.mu.Unlock()
		select {
		case <-wake:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

func (q *quota) release(bytes int) {
	if bytes == 0 {
		return
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	q.remaining += bytes
	close(q.wake)
	q.wake = make(chan struct{})
}

type heldMessage struct {
	id     string
	cursor *uint64
	data   []byte
}

type outbox struct {
	ctx    context.Context
	cancel context.CancelFunc
	queue  chan heldMessage
	slots  chan struct{}
	local  *quota
	global *quota

	mu       sync.Mutex
	paused   bool
	deferred []heldMessage
	seen     map[string]struct{}
	order    []string
}

func newOutbox(ctx context.Context, global *quota) *outbox {
	ctx, cancel := context.WithCancel(ctx)
	return &outbox{ctx: ctx, cancel: cancel, queue: make(chan heldMessage, queueRecords),
		slots: make(chan struct{}, queueRecords), local: newQuota(peerBytes), global: global,
		paused: true, seen: make(map[string]struct{})}
}

func (o *outbox) unique(id string) bool {
	if _, duplicate := o.seen[id]; duplicate {
		return false
	}
	if len(o.order) == 10_000 {
		delete(o.seen, o.order[0])
		o.order = o.order[1:]
	}
	o.seen[id] = struct{}{}
	o.order = append(o.order, id)
	return true
}

func (o *outbox) tryHold(size int) error {
	if o.ctx.Err() != nil {
		return o.ctx.Err()
	}
	select {
	case o.slots <- struct{}{}:
	default:
		return errors.New("peer outbound record capacity exhausted")
	}
	if !o.local.try(size) {
		<-o.slots
		return errors.New("peer pending byte capacity exhausted")
	}
	if !o.global.try(size) {
		o.local.release(size)
		<-o.slots
		return errors.New("global pending byte capacity exhausted")
	}
	return nil
}

func (o *outbox) release(message heldMessage) {
	o.local.release(len(message.data))
	o.global.release(len(message.data))
	<-o.slots
}

func (o *outbox) live(e Envelope) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	if _, duplicate := o.seen[e.Frame.ID]; duplicate {
		return nil
	}
	if o.paused && slices.ContainsFunc(o.deferred, func(message heldMessage) bool { return message.id == e.Frame.ID }) {
		return nil
	}
	raw, err := marshal(e)
	if err == nil {
		err = o.tryHold(len(raw))
	}
	if err != nil {
		o.cancel()
		return err
	}
	item := heldMessage{e.Frame.ID, e.RelayCursor, raw}
	if o.paused {
		o.deferred = append(o.deferred, item)
	} else {
		o.unique(item.id)
		o.queue <- item
	}
	return nil
}

func (o *outbox) error(message string) error {
	raw, err := marshal(map[string]string{"type": "relay_error", "error": message})
	if err != nil {
		return err
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	if err := o.tryHold(len(raw)); err != nil {
		o.cancel()
		return err
	}
	o.queue <- heldMessage{data: raw}
	return nil
}

func (o *outbox) finishReplay() {
	o.mu.Lock()
	defer o.mu.Unlock()
	cursor := func(value *uint64) uint64 {
		if value == nil {
			return math.MaxUint64
		}
		return *value
	}
	sort.SliceStable(o.deferred, func(i, j int) bool {
		return cursor(o.deferred[i].cursor) < cursor(o.deferred[j].cursor)
	})
	for _, message := range o.deferred {
		if o.unique(message.id) {
			o.queue <- message
		} else {
			o.release(message)
		}
	}
	o.deferred = nil
	o.paused = false
}

func (o *outbox) write(ws *websocket.Conn) {
	defer o.cancel()
	for o.ctx.Err() == nil {
		select {
		case <-o.ctx.Done():
			return
		case message := <-o.queue:
			ctx, cancel := context.WithTimeout(o.ctx, writeTimeout)
			err := ws.Write(ctx, websocket.MessageText, message.data)
			cancel()
			o.release(message)
			if err != nil {
				return
			}
		}
	}
}

func (o *outbox) drain() {
	o.mu.Lock()
	defer o.mu.Unlock()
	for _, message := range o.deferred {
		o.release(message)
	}
	o.deferred = nil
	for {
		select {
		case message := <-o.queue:
			o.release(message)
		default:
			return
		}
	}
}

func (o *outbox) replayPage(store *relayStore, target string, archive bool, after, through uint64) (uint64, bool, error) {
	ctx, cancel := context.WithTimeout(o.ctx, writeTimeout)
	defer cancel()
	if err := o.local.take(ctx, replayPageBytes); err != nil {
		return after, false, err
	}
	if err := o.global.take(ctx, replayPageBytes); err != nil {
		o.local.release(replayPageBytes)
		return after, false, err
	}
	remaining := replayPageBytes
	defer func() {
		o.local.release(remaining)
		o.global.release(remaining)
	}()
	page, err := store.page(ctx, target, archive, after, through)
	if len(page) == 0 || err != nil {
		return after, false, err
	}
	for _, record := range page {
		after = record.deliveryCursor
		e := record.envelope
		o.mu.Lock()
		unique := o.unique(e.Frame.ID)
		o.mu.Unlock()
		if !unique {
			continue
		}
		data, err := marshal(e)
		if err != nil || len(data) > remaining {
			return after, false, errors.New("replay page exceeded reserved byte budget")
		}
		select {
		case o.slots <- struct{}{}:
		case <-ctx.Done():
			return after, false, ctx.Err()
		}
		remaining -= len(data)
		o.queue <- heldMessage{e.Frame.ID, e.RelayCursor, data}
	}
	return after, true, nil
}

func (o *outbox) replay(store *relayStore, target string, archive bool, after uint64) error {
	through, err := store.highWater(o.ctx, archive)
	if err != nil {
		return err
	}
	for after < through {
		next, hasPage, err := o.replayPage(store, target, archive, after, through)
		if !hasPage || err != nil {
			return err
		}
		after = next
	}
	return nil
}

type peer struct {
	out           *outbox
	caps          []string
	conversations map[string]bool
}

type relay struct {
	key     Key
	store   *relayStore
	pending *quota

	peersMu sync.Mutex
	peers   map[string]*peer
	routeMu sync.Mutex
}

func (r *relay) route(ctx context.Context, frame Frame) error {
	// Commit and forward in the same order: subscribers may persist the cursor
	// of any observed frame, so live sends cannot reorder archive positions.
	r.routeMu.Lock()
	defer r.routeMu.Unlock()
	envelope, err := r.store.persist(ctx, frame)
	if err != nil {
		return err
	}
	type target struct {
		out        *outbox
		subscribed bool
	}
	var targets []target
	r.peersMu.Lock()
	for id, live := range r.peers {
		capability, hasCapability := strings.CutPrefix(frame.To, "cap:")
		direct := frame.To == id || (id != frame.From && (frame.To == "all" ||
			hasCapability && slices.Contains(live.caps, capability)))
		subscribed := frame.ConversationID != nil && live.conversations[*frame.ConversationID]
		if direct || (id != frame.From && subscribed && envelope.RelayCursor != nil) {
			targets = append(targets, target{live.out, subscribed})
		}
	}
	r.peersMu.Unlock()
	for _, recipient := range targets {
		delivery := envelope
		if !recipient.subscribed {
			delivery.RelayCursor = nil
		}
		_ = recipient.out.live(delivery)
	}
	return nil
}

func (r *relay) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	// v2 authenticates peers through the connection challenge. Match the
	// original relay's ability to accept WebSocket clients from any origin.
	ws, err := websocket.Accept(w, req, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	defer ws.CloseNow()
	ws.SetReadLimit(MaxFrameBytes)
	deadline, _ := req.Context().Value(deadlineKey{}).(time.Time)
	if deadline.IsZero() {
		deadline = time.Now().Add(RegisterTimeout)
	}
	ctx, cancel := context.WithDeadline(req.Context(), deadline)
	identity, err := acceptRegistration(ctx, ws, r.key)
	cancel()
	if err != nil {
		return
	}
	out := newOutbox(req.Context(), r.pending)
	defer out.drain()
	defer out.cancel()
	p := &peer{out: out, caps: identity.Caps, conversations: make(map[string]bool)}
	r.peersMu.Lock()
	if r.peers[identity.ID] != nil {
		r.peersMu.Unlock()
		return
	}
	r.peers[identity.ID] = p
	r.peersMu.Unlock()
	defer func() {
		r.peersMu.Lock()
		delete(r.peers, identity.ID)
		r.peersMu.Unlock()
	}()
	identity.Proof = base64.StdEncoding.EncodeToString(proof(r.key, identity, true))
	ctx, cancel = context.WithTimeout(out.ctx, writeTimeout)
	err = sendHandshake(ctx, ws, handshake{Type: "ready", Registration: &identity})
	cancel()
	if err != nil {
		return
	}
	writerDone := make(chan struct{})
	go func() {
		defer close(writerDone)
		out.write(ws)
	}()
	defer func() {
		out.cancel()
		<-writerDone
	}()
	if err := out.replay(r.store, identity.ID, false, 0); err != nil {
		return
	}
	out.finishReplay()
	_ = r.receive(ws, identity.ID, p)
}

func (r *relay) receive(ws *websocket.Conn, id string, p *peer) error {
	for {
		kind, data, err := ws.Read(p.out.ctx)
		if err != nil {
			return err
		}
		if kind != websocket.MessageText {
			continue
		}
		var frame Frame
		if json.Unmarshal(data, &frame) != nil || frame.ProtocolVersion != ProtocolVersion || frame.From != id ||
			len(frame.ID) == 0 || len(frame.ID) > 256 || frame.Kind == Register {
			return errors.New("invalid v2 frame")
		}
		switch {
		case frame.Kind == DeliveryAck:
			if frame.To != "bus" || frame.ReplyTo == nil {
				return errors.New("invalid delivery acknowledgement")
			}
			if err := r.store.ack(p.out.ctx, id, *frame.ReplyTo); err != nil {
				return err
			}
		case (frame.Kind == SubscribeConversation || frame.Kind == SyncConversation) && frame.To == "bus":
			if err := r.subscribe(p, frame); err != nil {
				return err
			}
		default:
			if frame.Kind == ConversationEvent && (frame.ConversationID == nil || frame.EventID == nil || frame.Sequence == nil) {
				return errors.New("conversation event needs authenticated metadata")
			}
			if err := r.route(p.out.ctx, frame); err != nil {
				if err := p.out.error(err.Error()); err != nil {
					return err
				}
			}
		}
	}
}

func (r *relay) subscribe(p *peer, frame Frame) error {
	if frame.ConversationID == nil {
		return errors.New("subscription needs conversation id")
	}
	var cursor uint64
	_ = json.Unmarshal(frame.Options["relay_cursor"], &cursor)
	if cursor > math.MaxInt64 {
		return errors.New("invalid relay cursor")
	}
	r.peersMu.Lock()
	conversation := *frame.ConversationID
	if len(p.conversations) >= 256 && !p.conversations[conversation] {
		r.peersMu.Unlock()
		return errors.New("subscription limit exceeded")
	}
	p.out.mu.Lock()
	p.out.paused = true
	p.out.mu.Unlock()
	p.conversations[conversation] = true
	r.peersMu.Unlock()
	if err := p.out.replay(r.store, conversation, true, cursor); err != nil {
		return err
	}
	p.out.finishReplay()
	return nil
}

type deadlineKey struct{}

type admission struct {
	net.Listener
	mu    sync.Mutex
	total int
	perIP map[netip.Addr]int
}

type admittedConn struct {
	net.Conn
	deadline time.Time
	release  func()
	once     sync.Once
}

func (c *admittedConn) Close() error {
	err := c.Conn.Close()
	c.once.Do(c.release)
	return err
}

func (a *admission) Accept() (net.Conn, error) {
	for {
		conn, err := a.Listener.Accept()
		if err != nil {
			return nil, err
		}
		remote := conn.RemoteAddr().(*net.TCPAddr).AddrPort().Addr().Unmap()
		a.mu.Lock()
		if a.total >= maxConnections || a.perIP[remote] >= maxPerIP {
			a.mu.Unlock()
			conn.Close()
			continue
		}
		a.total++
		a.perIP[remote]++
		a.mu.Unlock()
		return &admittedConn{Conn: conn, deadline: time.Now().Add(RegisterTimeout), release: func() {
			a.mu.Lock()
			a.total--
			a.perIP[remote]--
			if a.perIP[remote] == 0 {
				delete(a.perIP, remote)
			}
			a.mu.Unlock()
		}}, nil
	}
}

func ServeRelay(listener net.Listener, key Key, path string) error {
	store, err := openRelayStore(path)
	if err != nil {
		return err
	}
	defer store.db.Close()
	fmt.Printf("gap-bus v2 listening on %s; private SQLite %s\n", listener.Addr(), path)
	handler := &relay{key: key, store: store, pending: newQuota(globalBytes), peers: make(map[string]*peer)}
	server := &http.Server{
		Handler: handler, ReadHeaderTimeout: RegisterTimeout, MaxHeaderBytes: 64 * 1024,
		ConnContext: func(ctx context.Context, c net.Conn) context.Context {
			return context.WithValue(ctx, deadlineKey{}, c.(*admittedConn).deadline)
		},
	}
	return server.Serve(&admission{Listener: listener, perIP: make(map[netip.Addr]int)})
}

func BusMain(args []string) error {
	bind := ""
	quarantine := false
	for _, arg := range args {
		if arg == "--quarantine-legacy-state" {
			quarantine = true
		} else if bind == "" {
			bind = arg
		} else {
			return errors.New("usage: gap-bus [IP:port] [--quarantine-legacy-state]")
		}
	}
	if bind == "" {
		bind = "127.0.0.1:9500"
	}
	address, err := netip.ParseAddrPort(bind)
	if err != nil || address.Addr().Zone() != "" {
		return errors.New("bind must be a literal IP:port")
	}
	key, err := busKey(address)
	if err != nil {
		return err
	}
	path, configured := os.LookupEnv("GUARDIAN_BUS_STATE")
	legacy, legacyConfigured := os.LookupEnv("GUARDIAN_BUS_LEGACY_STATE")
	if configured && !legacyConfigured {
		legacy, err = legacyCandidate(path)
		if err != nil {
			return err
		}
	}
	if !legacyConfigured && legacy == "" {
		legacy = "guardian-gap-backlog.json"
	}
	if !configured {
		path = filepath.Join(homeOrCurrent(), ".guardian", "relay", "bus-v2.sqlite3")
	}
	for _, old := range []string{legacy, legacy + ".conversations"} {
		if err := handleLegacy(old, path, quarantine); err != nil {
			return err
		}
	}
	listener, err := net.Listen("tcp", address.String())
	if err != nil {
		return err
	}
	defer listener.Close()
	return ServeRelay(listener, key, path)
}

func busKey(bind netip.AddrPort) (Key, error) {
	if configured, found := os.LookupEnv("GUARDIAN_BUS_AUTH_KEY"); found {
		key, err := DecodeKey(configured)
		if err != nil {
			return Key{}, errors.New("invalid GUARDIAN_BUS_AUTH_KEY")
		}
		return key, nil
	}
	if !EnvTransportPolicy().AllowInsecureLoopback || bind.Addr() != netip.MustParseAddr("127.0.0.1") && bind.Addr() != netip.IPv6Loopback() {
		return Key{}, errors.New("GUARDIAN_BUS_AUTH_KEY is required; GUARDIAN_KEY fallback is only permitted by explicit loopback development opt-in")
	}
	passphrase, ok := os.LookupEnv("GUARDIAN_KEY")
	if !ok {
		return Key{}, errors.New("loopback development needs GUARDIAN_BUS_AUTH_KEY or GUARDIAN_KEY")
	}
	fmt.Fprintln(os.Stderr, "warning: explicit loopback development uses GUARDIAN_KEY; public relays must only have GUARDIAN_BUS_AUTH_KEY")
	return DeriveRelayAuthKey(DeriveKey(passphrase)), nil
}

func homeOrCurrent() string {
	if path, err := os.UserHomeDir(); err == nil {
		return path
	}
	return "."
}

func legacyCandidate(path string) (string, error) {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", errors.New("relay state must be a regular file, not a symlink")
	}
	if info.Size() == 0 {
		return "", nil
	}
	file, err := openPrivate(path, os.O_RDONLY)
	if err != nil {
		return "", err
	}
	defer file.Close()
	prefix, err := io.ReadAll(io.LimitReader(file, 16))
	if err != nil {
		return "", err
	}
	if !bytes.Equal(prefix, []byte("SQLite format 3\x00")) {
		return path, nil
	}
	return "", nil
}

func handleLegacy(old, path string, quarantine bool) error {
	found, err := checkExisting(old)
	if err != nil || !found {
		return err
	}
	if !quarantine {
		return fmt.Errorf("legacy GAP JSON state found at %s. Stop old writers, back up both JSON stores, then use --quarantine-legacy-state to preserve private exclusive backups and start empty v2 state. No old frame is automatically imported/executed", old)
	}
	backup, err := QuarantinePrivateFile(old, filepath.Dir(path))
	if err == nil {
		fmt.Fprintf(os.Stderr, "preserved legacy state %s as %s; no old frames imported\n", old, backup)
	}
	return err
}
