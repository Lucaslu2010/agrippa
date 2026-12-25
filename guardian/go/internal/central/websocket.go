package central

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"agrippa/internal/agrippajson"
	"agrippa/internal/agrippasignature"
	"agrippa/internal/companion"
	"github.com/coder/websocket"
	"github.com/google/uuid"
)

type connection struct {
	session session
	out     chan []byte
	ctx     context.Context
	cancel  context.CancelFunc
	chat    *companionState
}

type companionState struct {
	key     string
	closed  chan struct{}
	pending map[string]chan string
	recent  []time.Time
}

func (c *connection) live(owner string) bool {
	return c != nil && c.session.account.ID == owner && c.session.expiresAtMS > nowMS() && c.ctx.Err() == nil
}

func (c *connection) advertise(key string) bool {
	if _, err := companion.ParseDesktopKey(key); err != nil {
		key = ""
	}
	if (c.chat == nil && key == "") || (c.chat != nil && c.chat.key == key) {
		return false
	}
	if c.chat != nil {
		close(c.chat.closed)
		c.chat = nil
	}
	if key != "" {
		c.chat = &companionState{key: key, closed: make(chan struct{}), pending: make(map[string]chan string)}
	}
	return true
}

// s.gate guards the directory, connection state and enqueue order.
func (s *Server) devicePresence(owner string, d *device) {
	live := s.online[d.ID]
	d.Online = live.live(owner)
	d.Chat = d.Online && live.chat != nil
	if d.Chat {
		d.ChatKey = live.chat.key
	}
}

func (s *Server) markOnline(owner string, devices []device) {
	for i := range devices {
		s.devicePresence(owner, &devices[i])
	}
}

func (s *Server) presence(owner string) {
	devices, err := s.readDevices(owner)
	if err != nil {
		return
	}
	s.markOnline(owner, devices)
	message, err := encodeFrame(fields{"type": "presence", "devices": devices})
	if err != nil {
		return
	}
	for _, c := range s.online {
		if c.live(owner) {
			if !enqueue(c, message) {
				c.cancel()
			}
		}
	}
}

func (s *Server) disconnect(match func(string, *connection) bool) {
	for id, c := range s.online {
		if match(id, c) {
			c.cancel()
			delete(s.online, id)
		}
	}
}

func encodeFrame(frame fields) ([]byte, error) {
	bytes, err := agrippajson.Marshal(frame)
	if err == nil && len(bytes) > maxWireBytes {
		err = errors.New("WebSocket frame too large")
	}
	return bytes, err
}

func enqueue(c *connection, frame []byte) bool {
	select {
	case c.out <- frame:
		return true
	default:
		return false
	}
}

func (s *Server) route(owner, to string, frame fields) bool {
	encoded, err := encodeFrame(frame)
	if err != nil {
		return false
	}
	c := s.online[to]
	if !c.live(owner) {
		return false
	}
	if !enqueue(c, encoded) {
		c.cancel()
		return false
	}
	return true
}

func (s *Server) upgrade(w http.ResponseWriter, r *http.Request) (any, error) {
	if err := s.csrf(r.Header, false); err != nil {
		return nil, err
	}
	if r.Method != "GET" || !hasHeaderToken(r.Header.Values("Connection"), "upgrade") ||
		!hasHeaderToken(r.Header.Values("Upgrade"), "websocket") || r.Header.Get("Sec-WebSocket-Version") != "13" ||
		!validSocketKey(r.Header.Get("Sec-WebSocket-Key")) {
		return nil, bad("WebSocket upgrade required")
	}
	select {
	case s.sockets <- struct{}{}:
		defer func() { <-s.sockets }()
	default:
		return nil, apiError{429, "rate_limited", "Connection limit reached"}
	}
	// The exact same-origin check above uses the configured public origin,
	// including when this service listens behind a reverse proxy.
	budget := inboundBudget{invalidAuth: make(chan struct{}), exhausted: make(chan struct{})}
	socket, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true,
		OnPingReceived:     func(context.Context, []byte) bool { return budget.receive(true) },
		OnPongReceived:     func(context.Context, []byte) { budget.receive(true) },
	})
	if err != nil {
		return responseSent, nil // Accept wrote its own failure response.
	}
	socket.SetReadLimit(maxWireBytes)
	defer socket.CloseNow()
	s.serveSocket(socket, &budget)
	return responseSent, nil
}

func hasHeaderToken(values []string, token string) bool {
	for _, value := range values {
		for part := range strings.SplitSeq(value, ",") {
			if strings.EqualFold(strings.TrimSpace(part), token) {
				return true
			}
		}
	}
	return false
}

func validSocketKey(value string) bool {
	_, valid := decodeStandard(value, 16)
	return valid
}

func writeFrame(ctx context.Context, socket *websocket.Conn, data []byte) bool {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	return socket.Write(ctx, websocket.MessageText, data) == nil
}

func sendFrame(ctx context.Context, socket *websocket.Conn, frame fields) bool {
	encoded, err := encodeFrame(frame)
	return err == nil && writeFrame(ctx, socket, encoded)
}

func socketError(code, message string) fields {
	return fields{"type": "error", "code": code, "message": message}
}

var heartbeat = fields{"type": "heartbeat"}

type incomingFrame struct {
	kind websocket.MessageType
	data []byte
	err  error
}

// Both the callbacks and the data frame loop run on the one socket reader.
// Count control frames too, even though websocket.Read handles them internally.
type inboundBudget struct {
	start       time.Time
	count       int
	invalidAuth chan struct{}
	exhausted   chan struct{}
}

func (b *inboundBudget) receive(control bool) bool {
	now := time.Now()
	if b.start.IsZero() {
		if control {
			select {
			case <-b.invalidAuth:
			default:
				close(b.invalidAuth)
			}
			return false
		}
		b.start = now
		return true
	}
	select {
	case <-b.exhausted:
		return false
	default:
	}
	if now.Sub(b.start) >= 10*time.Second {
		b.start, b.count = now, 0
	}
	b.count++
	if b.count > 200 {
		close(b.exhausted)
		return false
	}
	return true
}

func (s *Server) serveSocket(socket *websocket.Conn, budget *inboundBudget) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	challenge := randomSecret()
	if !sendFrame(ctx, socket, fields{"type": "challenge", "challenge": challenge}) {
		return
	}
	incoming := make(chan incomingFrame, 1)
	go func() {
		for {
			kind, data, err := socket.Read(ctx)
			if err == nil && !budget.receive(false) {
				return
			}
			select {
			case incoming <- incomingFrame{kind, data, err}:
			case <-ctx.Done():
				return
			}
			if err != nil {
				return
			}
		}
	}()
	var greeting incomingFrame
	authTimer := time.NewTimer(10 * time.Second)
	select {
	case greeting = <-incoming:
	case <-budget.invalidAuth:
		_ = sendFrame(ctx, socket, socketError("unauthorized", "Authentication required"))
		return
	case <-authTimer.C:
		_ = sendFrame(ctx, socket, socketError("unauthorized", "Authentication required"))
		return
	}
	authTimer.Stop()
	select {
	case <-budget.invalidAuth:
		_ = sendFrame(ctx, socket, socketError("unauthorized", "Authentication required"))
		return
	default:
	}
	if greeting.err != nil || greeting.kind != websocket.MessageText {
		_ = sendFrame(ctx, socket, socketError("unauthorized", "Authentication required"))
		return
	}
	frame, err := decodeFrame(greeting.data)
	id := frame.deviceID
	if err != nil || frame.kind != "auth" || len(frame.token) != 43 || len(id) != 36 || len(frame.proof) > 128 {
		_ = sendFrame(ctx, socket, socketError("unauthorized", "Authentication required"))
		return
	}
	link := &connection{out: make(chan []byte, 32), ctx: ctx, cancel: cancel}
	if err := s.attach(link, id, frame.token, challenge, frame.proof); err != nil {
		_ = sendFrame(ctx, socket, socketError("unauthorized", "Authentication required"))
		return
	}
	defer s.cleanup(id, link)
	expires := time.NewTimer(time.Until(time.UnixMilli(link.session.expiresAtMS)))
	defer expires.Stop()
	beats := time.NewTicker(20 * time.Second)
	defer beats.Stop()
	lastReceived := time.Now()
	failures := 0
	for ctx.Err() == nil {
		select {
		case <-ctx.Done():
			return
		case <-expires.C:
			return
		case <-budget.exhausted:
			_ = sendFrame(ctx, socket, socketError("rate_limited", "Too many frames"))
			return
		case <-beats.C:
			if time.Since(lastReceived) >= 60*time.Second || !sendFrame(ctx, socket, heartbeat) {
				return
			}
		case data := <-link.out:
			if !writeFrame(ctx, socket, data) {
				return
			}
		case in := <-incoming:
			if in.err != nil {
				return
			}
			decoded, err := decodeFrame(in.data)
			var failure string
			switch {
			case in.kind != websocket.MessageText:
				failure = "Expected JSON text"
			case err != nil:
				failure = "Invalid JSON frame"
			case decoded.kind == "auth":
				failure = "Already authenticated"
			}
			if failure != "" {
				failures++
				if !sendFrame(ctx, socket, socketError("invalid_frame", failure)) || failures >= 3 {
					return
				}
				continue
			}
			lastReceived = time.Now()
			response, alive := s.receiveFrame(id, link, decoded)
			if !alive || (response != nil && !sendFrame(ctx, socket, response)) {
				return
			}
		}
	}
}

func (s *Server) attach(link *connection, id, token, challenge, proof string) error {
	s.gate.Lock()
	defer s.gate.Unlock()
	auth, err := s.sessionForToken(token)
	if err != nil {
		return err
	}
	owner := auth.account.ID
	d, err := readDevice(s.db, owner, id)
	if err != nil || !agrippasignature.Verify(d.PublicKey, agrippajson.Tuple("agrippa-websocket-v1", id, challenge), proof) {
		return unauthorized()
	}
	ready, err := encodeFrame(fields{"type": "ready", "account": auth.account, "device_id": id, "stun_urls": s.config.STUNURLs, "desktop_protocol": 2})
	if err != nil {
		return err
	}
	link.out <- ready
	if err := execute(s.db, "UPDATE devices SET last_seen_ms=?1 WHERE id=?2 AND account_id=?3", nowMS(), id, owner); err != nil {
		return err
	}
	link.session = auth
	if old := s.online[id]; old != nil {
		old.cancel()
	}
	s.online[id] = link
	s.presence(owner)
	return nil
}

func (s *Server) cleanup(id string, link *connection) {
	s.gate.Lock()
	defer s.gate.Unlock()
	link.cancel()
	if s.online[id] == link {
		delete(s.online, id)
		owner := link.session.account.ID
		_ = execute(s.db, "UPDATE devices SET last_seen_ms=?1 WHERE id=?2 AND account_id=?3", nowMS(), id, owner)
		s.presence(owner)
	}
}

type relayEnvelope struct {
	MessageID  *string `json:"message_id"`
	Nonce      *string `json:"nonce"`
	Ciphertext *string `json:"ciphertext"`
}

type clientFrame struct {
	kind, token, deviceID, proof, to, connectionID, key, requestID, payload string
	body                                                                    json.RawMessage
	envelope                                                                relayEnvelope
}

func decodeFrame(data []byte) (clientFrame, error) {
	var out clientFrame
	if !utf8.Valid(data) {
		return out, errors.New("invalid frame encoding")
	}
	var input struct {
		Type         string          `json:"type"`
		Token        *string         `json:"token"`
		DeviceID     *string         `json:"device_id"`
		Proof        *string         `json:"proof"`
		To           *string         `json:"to"`
		ConnectionID *string         `json:"connection_id"`
		Body         json.RawMessage `json:"body"`
		Key          *string         `json:"public_key"`
		RequestID    *string         `json:"request_id"`
		Payload      *string         `json:"payload"`
		Envelope     *relayEnvelope  `json:"envelope"`
	}
	if err := decodeJSON(data, &input, false); err != nil {
		return out, err
	}
	out.kind = input.Type
	switch input.Type {
	case "heartbeat":
		return out, nil
	case "auth":
		if input.Token != nil && input.DeviceID != nil && input.Proof != nil {
			out.token, out.deviceID, out.proof = *input.Token, *input.DeviceID, *input.Proof
			return out, nil
		}
	case "signal":
		if input.To != nil && input.ConnectionID != nil && len(input.Body) != 0 {
			out.to, out.connectionID, out.body = *input.To, *input.ConnectionID, input.Body
			return out, nil
		}
	case "relay":
		if input.To != nil && input.ConnectionID != nil && input.Envelope != nil &&
			input.Envelope.MessageID != nil && input.Envelope.Nonce != nil && input.Envelope.Ciphertext != nil {
			out.to, out.connectionID, out.envelope = *input.To, *input.ConnectionID, *input.Envelope
			return out, nil
		}
	case "companion_mode":
		if input.Key != nil {
			out.key = *input.Key
		}
		return out, nil
	case "companion_reply":
		if input.RequestID != nil && input.Payload != nil {
			out.requestID, out.payload = *input.RequestID, *input.Payload
			return out, nil
		}
	}
	return out, errors.New("invalid frame")
}

func (s *Server) receiveFrame(id string, link *connection, frame clientFrame) (fields, bool) {
	s.gate.Lock()
	defer s.gate.Unlock()
	owner := link.session.account.ID
	if s.online[id] != link || !link.live(owner) {
		return nil, false
	}
	if _, err := readSession(s.db, link.session.digest); err != nil {
		return nil, false
	}
	if _, err := readDevice(s.db, owner, id); err != nil {
		return nil, false
	}
	switch frame.kind {
	case "heartbeat":
		return heartbeat, true
	case "companion_mode":
		if link.advertise(frame.key) {
			s.presence(owner)
		}
	case "companion_reply":
		if link.chat != nil {
			if pending := link.chat.pending[frame.requestID]; pending != nil {
				delete(link.chat.pending, frame.requestID)
				pending <- frame.payload
			}
		}
	case "signal":
		if !s.route(owner, frame.to, fields{"type": "signal", "from": id, "connection_id": frame.connectionID, "body": frame.body}) {
			return socketError("unavailable", "Device unavailable"), true
		}
	case "relay":
		if !s.route(owner, frame.to, fields{"type": "relay", "from": id, "connection_id": frame.connectionID, "envelope": frame.envelope}) {
			return socketError("unavailable", "Device unavailable"), true
		}
	}
	return nil, true
}

func validEnvelope(payload string) bool {
	if len(payload) < 40 || len(payload) > 60*1024 {
		return false
	}
	for i := 0; i < len(payload); i++ {
		b := payload[i]
		if !asciiAlnum(b) && b != '-' && b != '_' {
			return false
		}
	}
	return true
}

type companionRequest struct {
	DeviceID  string `json:"device_id"`
	RequestID string `json:"request_id"`
	Payload   string `json:"payload"`
}

func (s *Server) companion(_ http.ResponseWriter, r *http.Request) (any, error) {
	var request companionRequest
	if err := decodeRequest(r, &request, true, "Invalid companion envelope"); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(request.RequestID); err != nil || len(request.RequestID) != 36 ||
		len(request.DeviceID) != 36 || len(request.Payload) < 124 || !validEnvelope(request.Payload) {
		return nil, bad("Invalid companion envelope")
	}
	link, chat, reply, digest, err := s.beginCompanion(r, request)
	if err != nil {
		return nil, err
	}
	defer func() {
		s.gate.Lock()
		defer s.gate.Unlock()
		if chat.pending[request.RequestID] == reply {
			delete(chat.pending, request.RequestID)
		}
	}()
	var payload string
	timer := time.NewTimer(12 * time.Second)
	defer timer.Stop()
	select {
	case <-r.Context().Done():
		return nil, unavailable()
	case <-link.ctx.Done():
		return nil, unavailable()
	case <-chat.closed:
		return nil, unavailable()
	case <-timer.C:
		return nil, apiError{504, "offline", "Device did not respond"}
	case payload = <-reply:
	}
	s.gate.Lock()
	defer s.gate.Unlock()
	if _, err := readSession(s.db, digest); err != nil {
		return nil, err
	}
	if s.online[request.DeviceID] != link || link.chat != chat || !link.live(link.session.account.ID) || !validEnvelope(payload) {
		return nil, unavailable()
	}
	return fields{"payload": payload}, nil
}

func (s *Server) beginCompanion(r *http.Request, request companionRequest) (*connection, *companionState, chan string, string, error) {
	s.gate.Lock()
	defer s.gate.Unlock()
	auth, err := s.authenticate(r, true)
	if err != nil {
		return nil, nil, nil, "", err
	}
	link := s.online[request.DeviceID]
	if !link.live(auth.account.ID) || link.chat == nil {
		return nil, nil, nil, "", unavailable()
	}
	chat := link.chat
	now := time.Now()
	first := 0
	for first < len(chat.recent) && now.Sub(chat.recent[first]) >= 10*time.Second {
		first++
	}
	chat.recent = chat.recent[first:]
	if len(chat.pending) >= 4 || len(chat.recent) >= 48 || chat.pending[request.RequestID] != nil {
		return nil, nil, nil, "", apiError{429, "busy", "Device busy"}
	}
	message, err := encodeFrame(fields{"type": "companion_request", "request_id": request.RequestID, "payload": request.Payload})
	if err != nil || !enqueue(link, message) {
		return nil, nil, nil, "", unavailable()
	}
	channel := make(chan string, 1)
	chat.pending[request.RequestID] = channel
	chat.recent = append(chat.recent, now)
	return link, chat, channel, auth.digest, nil
}
