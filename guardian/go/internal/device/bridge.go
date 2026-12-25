package device

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"io"
	"slices"
	"time"
	"unicode/utf8"
)

const (
	maxPeers   = 128
	maxPending = 128
	peerTTL    = 5 * time.Minute
	ipcLimit   = 1024*1024 + 128*1024
)

type Options struct {
	Profile                string
	DisableP2P, ModelVault bool
}

type command struct {
	ID          json.RawMessage `json:"id"`
	Command     string          `json:"command"`
	Server      *string         `json:"server"`
	Username    *string         `json:"username"`
	Password    *string         `json:"password"`
	DeviceName  *string         `json:"device_name"`
	Credentials *credentials    `json:"credentials"`
	To          *string         `json:"to"`
	Permit      *string         `json:"permit"`
	Package     json.RawMessage `json:"package"`
	Receipt     *string         `json:"receipt"`
	Status      *string         `json:"status"`
	Added       *int            `json:"added"`
	Skipped     *int            `json:"skipped"`
	PublicKey   *string         `json:"public_key"`
	RequestID   *string         `json:"request_id"`
	Payload     json.RawMessage `json:"payload"`
	Operation   *string         `json:"operation"`
}

type commandShape struct{ required, optional []string }

var commandShapes = map[string]commandShape{
	"login":                {[]string{"username", "password"}, []string{"server", "device_name"}},
	"resume":               {required: []string{"credentials"}},
	"devices":              {},
	"model_sync_authorize": {required: []string{"to", "password"}},
	"model_sync_send":      {required: []string{"to", "permit", "package"}},
	"model_sync_receipt":   {required: []string{"receipt", "status", "added", "skipped"}},
	"companion_mode":       {optional: []string{"public_key"}},
	"companion_reply":      {required: []string{"request_id", "payload"}},
	"sync":                 {required: []string{"operation", "payload"}},
	"ping":                 {[]string{"to"}, []string{"payload"}},
	"disconnect_p2p":       {required: []string{"to"}},
	"logout":               {}, "shutdown": {},
}

func validCommandID(id json.RawMessage) bool {
	id = bytes.TrimSpace(id)
	if len(id) == 0 || len(id) > 1024 {
		return false
	}
	if bytes.Equal(id, []byte("null")) || id[0] == '"' || id[0] == '-' || (id[0] >= '0' && id[0] <= '9') {
		return json.Valid(id)
	}
	return false
}

func parseCommand(data []byte) (command, error) {
	var cmd command
	var fields map[string]json.RawMessage
	if !utf8.Valid(data) || json.Unmarshal(data, &fields) != nil {
		return cmd, errors.New("invalid command JSON")
	}
	if validCommandID(fields["id"]) {
		cmd.ID = fields["id"]
	} else {
		return cmd, errors.New("command requires a scalar id of at most 1024 bytes")
	}
	if json.Unmarshal(fields["command"], &cmd.Command) != nil {
		return cmd, errors.New("unknown command")
	}
	if len(data) > maxWire && cmd.Command != "model_sync_send" {
		return cmd, errors.New("command exceeds 64 KiB")
	}
	shape, ok := commandShapes[cmd.Command]
	if !ok {
		return cmd, errors.New("unknown command")
	}
	for key := range fields {
		if key != "id" && key != "command" && !slices.Contains(shape.required, key) && !slices.Contains(shape.optional, key) {
			return cmd, errors.New("unknown command field")
		}
	}
	for _, key := range shape.required {
		if raw, exists := fields[key]; !exists || key != "payload" && key != "package" && bytes.Equal(raw, []byte("null")) {
			return cmd, errors.New("invalid command fields")
		}
	}
	if cmd.Command == "companion_reply" {
		var payload string
		if json.Unmarshal(fields["payload"], &payload) != nil || bytes.Equal(fields["payload"], []byte("null")) {
			return cmd, errors.New("invalid command fields")
		}
	}
	if strictDecode(data, &cmd) != nil {
		return cmd, errors.New("invalid command fields")
	}
	return cmd, nil
}

type localLine struct {
	bytes     []byte
	oversized bool
}

func readLines(ctx context.Context, input io.Reader, output chan<- localLine) {
	defer close(output)
	reader := bufio.NewReader(input)
	for {
		var line localLine
		var err error
		for {
			var chunk []byte
			chunk, err = reader.ReadSlice('\n')
			if !line.oversized {
				if len(line.bytes)+len(chunk) > ipcLimit {
					line.oversized = true
					clear(line.bytes)
					line.bytes = nil
				} else {
					line.bytes = append(line.bytes, chunk...)
				}
			}
			if err != bufio.ErrBufferFull {
				break
			}
		}
		if len(line.bytes) != 0 || line.oversized {
			select {
			case <-ctx.Done():
				return
			case output <- line:
			}
		}
		if err != nil {
			return
		}
	}
}

type bridge struct {
	ctx             context.Context
	opt             Options
	output          chan<- []byte
	pins            map[string]string
	credentials     *credentials
	account         *account
	api             *api
	devices         []directoryDevice
	stun            []string
	status          string
	online, upgrade bool
	generation      uint64
	cancelNet       context.CancelFunc
	wire            chan []byte
	net             chan netEvent
	rtc             chan rtcEvent
	peers           map[string]*peer
	pending         map[string]*pending
	retired         []retiredPeer
	responses       []cachedResponse
	blobs           []cachedBlob
	blobBytes       int
	models          transfers
}

func Run(ctx context.Context, opt Options, input io.Reader, output io.Writer) error {
	if opt.ModelVault && opt.Profile != "" {
		return errors.New("model sync requires a private desktop pipe")
	}
	p, err := loadProfile(opt.Profile)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	out := make(chan []byte, 128)
	writer := make(chan error, 1)
	go func() {
		for line := range out {
			n, err := output.Write(line)
			if err == nil && n != len(line) {
				err = io.ErrShortWrite
			}
			if err != nil {
				writer <- err
				cancel()
				return
			}
		}
		writer <- nil
	}()
	lines := make(chan localLine, 64)
	go readLines(ctx, input, lines)
	b := bridge{ctx: ctx, opt: opt, output: out, pins: p.Pins, devices: []directoryDevice{}, status: "signed_out", net: make(chan netEvent, 256), rtc: make(chan rtcEvent, 256), peers: make(map[string]*peer), pending: make(map[string]*pending)}
	b.state()
	if p.Credentials != nil && b.activate(*p.Credentials) != nil {
		b.reset("resume failed")
		b.status = "login_required"
		b.state()
		b.notice("", "profile resume failed; login required")
	}
	tick := time.NewTicker(50 * time.Millisecond)
	defer tick.Stop()
loop:
	for {
		select {
		case <-ctx.Done():
			break loop
		case line, open := <-lines:
			if !open {
				break loop
			}
			if line.oversized {
				b.result(nil, nil, errors.New("command exceeds 64 KiB"))
				continue
			}
			cmd, err := parseCommand(line.bytes)
			clear(line.bytes)
			if err != nil {
				b.result(cmd.ID, nil, err)
				continue
			}
			if b.command(cmd) {
				break loop
			}
		case event := <-b.net:
			b.network(event)
		case event := <-b.rtc:
			b.rtcUpdate(event)
		case <-tick.C:
			b.tick()
		}
	}
	b.reset("helper shutting down")
	close(out)
	select {
	case err = <-writer:
		return err
	case <-time.After(2 * time.Second):
		return nil
	}
}

func (b *bridge) emit(value object) {
	data, err := marshalWire(value)
	if err != nil {
		return
	}
	limit := maxWire
	if value["event"] == "model_sync_incoming" {
		limit = ipcLimit
	}
	if len(data) >= limit {
		return
	}
	select {
	case <-b.ctx.Done():
	case b.output <- append(data, '\n'):
	}
}
func (b *bridge) result(id json.RawMessage, value any, err error) {
	if err != nil {
		b.emit(object{"event": "result", "id": id, "ok": false, "error": err.Error()})
		return
	}
	b.emit(object{"event": "result", "id": id, "ok": true, "result": value})
}
func (b *bridge) state() {
	server := defaultServer
	var id any
	if b.api != nil {
		server = b.api.origin
	}
	if b.credentials != nil {
		id = b.credentials.DeviceID
	}
	b.emit(object{"event": "state", "server": server, "account": b.account, "device_id": id, "devices": b.devices, "status": b.status, "upgrade_required": b.upgrade})
}
func (b *bridge) notice(peer, message string) {
	var id any
	if peer != "" {
		id = peer
	}
	b.emit(object{"event": "status", "peer_id": id, "message": message})
}
func (b *bridge) persist() error {
	return saveProfile(b.opt.Profile, profile{Credentials: b.credentials, Pins: b.pins})
}
func (b *bridge) send(frame object) error {
	if !b.online {
		return errors.New("central is offline")
	}
	data, err := marshalWire(frame)
	if err != nil || len(data) > maxWire {
		return errors.New("wire frame exceeds 64 KiB")
	}
	select {
	case b.wire <- data:
		return nil
	default:
		return errors.New("central writer busy")
	}
}
func (b *bridge) signal(to, epoch string, signal peerSignal) error {
	return b.send(object{"type": "signal", "to": to, "connection_id": epoch, "body": signal})
}

func (b *bridge) reset(reason string) {
	if b.cancelNet != nil {
		b.cancelNet()
		b.cancelNet = nil
	}
	b.generation++
	b.wire = nil
	b.online = false
	b.upgrade = false
	for id := range b.peers {
		b.removePeer(id)
	}
	for id, p := range b.pending {
		if isModel(p.message.Method) {
			clear(p.message.Payload)
		}
		b.result(p.commandID, nil, errors.New(reason))
		delete(b.pending, id)
	}
	b.credentials = nil
	b.account = nil
	b.api = nil
	b.devices = []directoryDevice{}
	b.stun = nil
	b.retired = nil
	b.responses = nil
	b.models.reset()
	b.blobs = nil
	b.blobBytes = 0
	b.status = "signed_out"
}
func (b *bridge) expire(reason string) {
	b.reset(reason)
	_ = b.persist()
	b.emit(object{"event": "credentials", "credentials": nil})
	b.status = "login_required"
}

func (b *bridge) activate(c credentials) error {
	if err := c.validate(); err != nil {
		return err
	}
	api, err := newAPI(c.Server)
	if err != nil {
		return err
	}
	var account account
	if err = api.request(b.ctx, "GET", "/me", "session check", c.Token, nil, &account); err != nil {
		return err
	}
	if account.ID != c.AccountID || account.Username != c.Username {
		return errors.New("stored account does not match session")
	}
	devices, err := api.devices(b.ctx, c.Token)
	if err != nil {
		return err
	}
	index := slices.IndexFunc(devices, func(d directoryDevice) bool { return d.ID == c.DeviceID })
	if index < 0 {
		return errors.New("device was revoked; login required")
	}
	if !matchesIdentity(&c, devices[index]) {
		return errors.New("device identity mismatch; login required")
	}
	merged := make(map[string]string, len(b.pins)+len(c.Pins))
	for key, public := range b.pins {
		merged[key] = public
	}
	for peer, public := range c.Pins {
		key := pinKey(&c, peer)
		if old, exists := merged[key]; exists && old != public {
			return errors.New("stored peer pins conflict; refusing identity change")
		}
		merged[key] = public
	}
	if len(merged) > 4096 {
		return errors.New("peer pin store full")
	}
	c.Pins = make(map[string]string)
	for key, public := range merged {
		var scope []string
		if json.Unmarshal([]byte(key), &scope) == nil && len(scope) == 3 && scope[0] == c.Server && scope[1] == c.AccountID {
			c.Pins[scope[2]] = public
		}
	}
	if err = c.validate(); err != nil {
		return err
	}
	if err = saveProfile(b.opt.Profile, profile{Credentials: &c, Pins: merged}); err != nil {
		return err
	}
	b.pins = merged
	b.credentials = &c
	b.account = &account
	b.api = api
	b.devices = devices
	b.emit(object{"event": "credentials", "credentials": b.credentials})
	b.status = "connecting"
	b.state()
	ctx, cancel := context.WithCancel(b.ctx)
	b.cancelNet = cancel
	go reconnect(ctx, c, api, b.generation, b.net)
	return nil
}
func matchesIdentity(c *credentials, d directoryDevice) bool {
	if c.DeviceID != d.ID {
		return false
	}
	identity, err := c.identity()
	if err != nil {
		return false
	}
	defer clear(identity)
	return b64.EncodeToString(identity.Public().(ed25519.PublicKey)) == d.PublicKey
}
func pinKey(c *credentials, peer string) string {
	return string(wireTuple(c.Server, c.AccountID, peer))
}
func (b *bridge) lookup(id string) *directoryDevice {
	idx := slices.IndexFunc(b.devices, func(d directoryDevice) bool { return d.ID == id })
	if idx < 0 {
		return nil
	}
	return &b.devices[idx]
}
func (b *bridge) pinnedKey(peer string) (string, error) {
	c := b.credentials
	if c == nil {
		return "", errors.New("login required")
	}
	if peer == c.DeviceID {
		return "", errors.New("cannot connect to self")
	}
	d := b.lookup(peer)
	if d == nil {
		return "", errors.New("peer not in account directory")
	}
	key := pinKey(c, peer)
	if known, exists := b.pins[key]; exists {
		if known != d.PublicKey {
			return "", errors.New("peer identity changed; refusing automatic connection")
		}
		return known, nil
	}
	if len(b.pins) >= 4096 {
		return "", errors.New("peer pin store full")
	}
	b.pins[key] = d.PublicKey
	c.Pins[peer] = d.PublicKey
	err := c.validate()
	if err == nil {
		err = b.persist()
	}
	if err != nil {
		delete(b.pins, key)
		delete(c.Pins, peer)
		return "", err
	}
	b.emit(object{"event": "credentials", "credentials": c})
	return d.PublicKey, nil
}
func (b *bridge) updateDevices(devices []directoryDevice) {
	if b.credentials != nil && !slices.ContainsFunc(devices, func(d directoryDevice) bool { return matchesIdentity(b.credentials, d) }) {
		b.expire("device was revoked; login required")
		return
	}
	if devices == nil {
		devices = []directoryDevice{}
	}
	b.devices = devices
	for id := range b.peers {
		if _, err := b.pinnedKey(id); err != nil {
			b.removePeer(id)
			b.notice(id, "peer removed or key changed; connection rejected")
		}
	}
}
func (b *bridge) refresh() error {
	if b.credentials == nil {
		return errors.New("login required")
	}
	devices, err := b.api.devices(b.ctx, b.credentials.Token)
	if err != nil {
		return err
	}
	b.updateDevices(devices)
	b.state()
	if b.credentials == nil {
		return errors.New("device was revoked; login required")
	}
	return nil
}

func (b *bridge) login(cmd command) (object, error) {
	b.reset("account changed")
	b.emit(object{"event": "credentials", "credentials": nil})
	b.state()
	if err := b.persist(); err != nil {
		return nil, err
	}
	if *cmd.Username == "" || len(*cmd.Username) > 256 || *cmd.Password == "" || len(*cmd.Password) > 4096 {
		return nil, errors.New("invalid username or password length")
	}
	server := defaultServer
	if cmd.Server != nil {
		server = *cmd.Server
	}
	name := ""
	if cmd.DeviceName != nil {
		name = *cmd.DeviceName
		if name == "" || len(name) > 128 {
			return nil, errors.New("invalid device name")
		}
	}
	api, err := newAPI(server)
	if err != nil {
		return nil, err
	}
	c, err := api.login(b.ctx, *cmd.Username, *cmd.Password, name)
	if err != nil {
		return nil, err
	}
	if err = b.activate(c); err != nil {
		return nil, err
	}
	return object{"device_id": c.DeviceID}, nil
}
func (b *bridge) command(cmd command) bool {
	var result any = object{}
	var err error
	if b.upgrade && (cmd.Command == "sync" || cmd.Command == "companion_mode" || cmd.Command == "companion_reply" || cmd.Command == "model_sync_authorize" || cmd.Command == "model_sync_send" || cmd.Command == "model_sync_receipt") {
		b.result(cmd.ID, nil, errors.New("Update Agrippa Central and reconnect to enable encrypted sync and chat sharing."))
		return false
	}
	switch cmd.Command {
	case "login":
		result, err = b.login(cmd)
	case "resume":
		b.reset("account changed")
		b.state()
		err = b.activate(*cmd.Credentials)
		result = object{"resumed": true}
	case "devices":
		err = b.refresh()
		result = object{"devices": b.devices}
	case "sync":
		if b.credentials != nil && !b.online {
			err = errors.New("central is offline; wait for online state")
			break
		}
		if *cmd.Operation == "blob.get" {
			if err = b.getBlob(cmd.ID, cmd.Payload); err == nil {
				return false
			}
			break
		}
		result, err = b.sync(*cmd.Operation, cmd.Payload)
	case "ping":
		_, err = b.queueRequest(cmd.ID, *cmd.To, "ping", cmd.Payload, nil)
		if err == nil {
			return false
		}
	case "disconnect_p2p":
		if p := b.peers[*cmd.To]; p != nil {
			p.failRTC()
			result = object{"peer_id": *cmd.To, "p2p_disconnected": true}
		} else {
			err = errors.New("peer session unavailable")
		}
	case "companion_mode":
		err = b.send(object{"type": "companion_mode", "public_key": cmd.PublicKey})
	case "companion_reply":
		err = b.send(object{"type": "companion_reply", "request_id": *cmd.RequestID, "payload": cmd.Payload})
	case "model_sync_authorize":
		result, err = b.authorizeModels(*cmd.To, *cmd.Password)
	case "model_sync_send":
		err = b.sendModels(cmd.ID, *cmd.To, *cmd.Permit, cmd.Package)
		if err == nil {
			return false
		}
	case "model_sync_receipt":
		result, err = b.modelReceipt(*cmd.Receipt, *cmd.Status, *cmd.Added, *cmd.Skipped)
	case "logout":
		api, c := b.api, b.credentials
		b.reset("logged out")
		clear(b.pins)
		saved := b.persist()
		b.emit(object{"event": "credentials", "credentials": nil})
		b.state()
		if api != nil && c != nil {
			err = api.request(b.ctx, "POST", "/auth/logout", "logout", c.Token, nil, nil)
		}
		if err == nil {
			err = saved
		}
		result = object{"logged_out": true}
	case "shutdown":
		b.result(cmd.ID, object{"shutdown": true}, nil)
		return true
	}
	b.result(cmd.ID, result, err)
	return false
}

func (b *bridge) network(e netEvent) {
	if e.generation != b.generation {
		return
	}
	if e.expired {
		b.expire("session expired; login required")
		b.state()
		return
	}
	if e.disconnected {
		b.models.reset()
		b.online = false
		b.wire = nil
		b.upgrade = false
		b.status = "reconnecting"
		for i := range b.devices {
			b.devices[i].Online = false
		}
		for id := range b.peers {
			b.removePeer(id)
		}
		for id, p := range b.pending {
			delete(b.pending, id)
			if isModel(p.message.Method) {
				clear(p.message.Payload)
			}
			if p.blob != nil {
				b.centralBlob(p.commandID, p.blob.id)
			} else {
				b.result(p.commandID, nil, errors.New("central disconnected; retry request"))
			}
		}
		b.state()
		return
	}
	f := e.frame
	switch f.Type {
	case "ready":
		if b.credentials == nil || f.Account.ID != b.credentials.AccountID || f.DeviceID != b.credentials.DeviceID {
			b.reset("central identity mismatch")
			b.state()
			return
		}
		b.online = true
		b.wire = e.writer
		b.upgrade = f.DesktopProtocol < desktopProtocol
		b.account = &f.Account
		b.stun = f.StunURLs
		b.status = "online"
		if err := b.refresh(); err != nil {
			b.notice("", "device directory refresh failed")
		}
		b.state()
	case "presence":
		b.updateDevices(f.Devices)
		b.state()
	case "companion_request":
		if b.online && !b.upgrade {
			b.emit(object{"event": "companion_request", "request_id": f.RequestID, "payload": f.Payload})
		}
	case "signal":
		var signal peerSignal
		if json.Unmarshal(f.Body, &signal) == nil && b.peerSignal(f.From, f.ConnectionID, signal) != nil {
			b.notice(f.From, "peer signaling rejected")
		}
	case "relay":
		if b.receive(f.From, f.ConnectionID, f.Envelope, false) != nil {
			b.notice(f.From, "invalid encrypted relay rejected")
		}
	case "error":
		b.notice("", "central rejected a frame")
	}
}
