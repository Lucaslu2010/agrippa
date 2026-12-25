package device

import (
	"encoding/json"
	"errors"
	"time"
)

type peer struct {
	epoch     string
	ephemeral ephemeral
	hello     *peerHello
	cipher    *sessionCipher
	rtc       *rtcSession
	rtcFailed bool
	touched   time.Time
}
type retiredPeer struct {
	id, epoch string
	at        time.Time
}
type cachedResponse struct {
	id, peer string
	message  peerMessage
	at       time.Time
}
type pending struct {
	commandID          json.RawMessage
	peer               string
	message            peerMessage
	start, sent        time.Time
	p2pSent, relaySent bool
	reason, sentEpoch  string
	blob               *blobFetch
}

func (p *peer) failRTC() {
	p.rtcFailed = true
	if p.rtc != nil {
		p.rtc.close()
		p.rtc = nil
	}
}
func (b *bridge) removePeer(id string) {
	if p := b.peers[id]; p != nil {
		p.failRTC()
		delete(b.peers, id)
		if len(b.retired) >= 1024 {
			b.retired = b.retired[1:]
		}
		b.retired = append(b.retired, retiredPeer{id, p.epoch, time.Now()})
	}
}
func (b *bridge) newPeer(id, epoch string) (*peer, error) {
	c := b.credentials
	if c == nil {
		return nil, errors.New("login required")
	}
	identity, err := c.identity()
	if err != nil {
		return nil, err
	}
	defer clear(identity)
	eph, err := ephemeralFor(identity, c.AccountID, c.DeviceID, id, epoch)
	if err != nil {
		return nil, err
	}
	return &peer{epoch: epoch, ephemeral: eph, rtcFailed: b.opt.DisableP2P, touched: time.Now()}, nil
}
func (b *bridge) installPeer(id string, p *peer) error {
	if len(b.peers) >= maxPeers {
		return errors.New("too many peer connections")
	}
	if err := b.signal(id, p.epoch, peerSignal{Kind: "hello", Hello: &p.ephemeral.hello}); err != nil {
		return err
	}
	b.peers[id] = p
	return nil
}
func (b *bridge) ensurePeer(id string) error {
	if b.peers[id] != nil {
		return nil
	}
	p, err := b.newPeer(id, uuid())
	if err != nil {
		return err
	}
	return b.installPeer(id, p)
}
func (b *bridge) queueRequest(commandID json.RawMessage, to, method string, payload json.RawMessage, blob *blobFetch) (string, error) {
	if !b.online {
		return "", errors.New("central is offline; wait for online state")
	}
	if len(b.pending) >= maxPending {
		return "", errors.New("too many pending requests")
	}
	if _, err := b.pinnedKey(to); err != nil {
		return "", err
	}
	id := uuid()
	msg := peerMessage{Type: "request", ID: id, Method: method, Payload: payload}
	data, err := marshalWire(msg.wire())
	if err != nil || len(data) > maxPayload {
		return "", errors.New("peer payload exceeds 16 KiB protocol bound")
	}
	clear(data)
	if err = b.ensurePeer(to); err != nil {
		return "", err
	}
	b.pending[id] = &pending{commandID: commandID, peer: to, message: msg, start: time.Now(), blob: blob}
	return id, nil
}
func (b *bridge) peerSignal(id, epoch string, signal peerSignal) error {
	if !isUUID(epoch) {
		return errors.New("invalid connection epoch")
	}
	key, err := b.pinnedKey(id)
	if err != nil {
		return err
	}
	for _, retired := range b.retired {
		if retired.id == id && retired.epoch == epoch {
			return nil
		}
	}
	p := b.peers[id]
	if signal.Kind != "hello" {
		if p == nil || p.epoch != epoch || p.cipher == nil || p.rtc == nil {
			return nil
		}
		answer, err := p.rtc.signal(signal)
		if err != nil {
			p.failRTC()
			b.notice(id, "P2P negotiation failed; encrypted relay available")
			return nil
		}
		if answer != nil {
			return b.signal(id, epoch, *answer)
		}
		return nil
	}
	if signal.Hello == nil {
		return errors.New("invalid peer hello")
	}
	c := b.credentials
	public, err := verifyHello(key, c.AccountID, c.DeviceID, id, epoch, *signal.Hello)
	if err != nil {
		return err
	}
	if p != nil && p.epoch == epoch && p.hello != nil {
		if *p.hello != *signal.Hello {
			return errors.New("hello changed inside connection epoch")
		}
		return nil
	}
	newEpoch := p == nil || p.epoch != epoch
	if newEpoch {
		if p != nil && p.cipher == nil && p.epoch < epoch {
			return nil
		}
		p, err = b.newPeer(id, epoch)
		if err != nil {
			return err
		}
	}
	cipher, err := p.ephemeral.establish(public, *signal.Hello, c.AccountID, c.DeviceID, id, epoch)
	if err != nil {
		return err
	}
	if newEpoch {
		b.removePeer(id)
		if err = b.installPeer(id, p); err != nil {
			return err
		}
	}
	p.cipher = &cipher
	p.hello = signal.Hello
	p.touched = time.Now()
	if b.opt.DisableP2P {
		return nil
	}
	p.rtc, err = newRTC(id, epoch, b.stun, b.rtc)
	if err != nil {
		p.failRTC()
		return nil
	}
	if c.DeviceID < id {
		offer, err := p.rtc.offer(id, epoch, b.rtc)
		if err != nil {
			p.failRTC()
			return nil
		}
		return b.signal(id, epoch, offer)
	}
	return nil
}
func (b *bridge) rtcUpdate(event rtcEvent) {
	p := b.peers[event.peer]
	if p == nil || p.epoch != event.epoch {
		return
	}
	if event.failed {
		p.failRTC()
		return
	}
	if event.signal != nil {
		_ = b.signal(event.peer, event.epoch, *event.signal)
	}
	if event.envelope != nil && b.receive(event.peer, event.epoch, *event.envelope, true) != nil {
		b.notice(event.peer, "invalid encrypted P2P frame rejected")
	}
}
func (b *bridge) sendMessage(id string, m peerMessage, p2p bool) error {
	p := b.peers[id]
	if p == nil || p.cipher == nil {
		return errors.New("peer session unavailable")
	}
	e, err := p.cipher.seal(m)
	if err != nil {
		return err
	}
	if p2p {
		if p.rtc == nil {
			return errors.New("P2P unavailable")
		}
		return p.rtc.send(e)
	}
	return b.send(object{"type": "relay", "to": id, "connection_id": p.epoch, "envelope": e})
}
func (b *bridge) pruneResponses(now time.Time) {
	for len(b.responses) > 0 && now.Sub(b.responses[0].at) >= peerTTL {
		b.responses[0] = cachedResponse{}
		b.responses = b.responses[1:]
	}
}
func (b *bridge) cachedResponse(peer, id string) (peerMessage, bool) {
	b.pruneResponses(time.Now())
	for _, r := range b.responses {
		if r.peer == peer && r.id == id {
			return r.message, true
		}
	}
	return peerMessage{}, false
}
func (b *bridge) cacheResponse(peer string, m peerMessage) {
	now := time.Now()
	b.pruneResponses(now)
	if len(b.responses) >= 1024 {
		b.responses[0] = cachedResponse{}
		b.responses = b.responses[1:]
	}
	b.responses = append(b.responses, cachedResponse{m.ID, peer, m, now})
}
func failureMessage(id, message string) peerMessage {
	return peerMessage{Type: "response", ID: id, Error: &message}
}

func (b *bridge) receive(id, epoch string, e envelope, p2p bool) error {
	if !b.online {
		return errors.New("peer authorization unavailable while central is offline")
	}
	if _, err := b.pinnedKey(id); err != nil {
		return err
	}
	p := b.peers[id]
	if p == nil || p.epoch != epoch {
		return nil
	}
	if p.cipher == nil {
		return errors.New("peer handshake incomplete")
	}
	m, err := p.cipher.open(e)
	if err != nil {
		return err
	}
	if m.ID != e.MessageID {
		return errors.New("invalid peer message id")
	}
	p.touched = time.Now()
	switch m.Type {
	case "request":
		return b.peerRequest(id, epoch, m, p2p)
	case "response":
		b.peerResponse(id, epoch, m, p2p)
	case "ack":
	default:
		return errors.New("invalid peer message type")
	}
	return nil
}
func (b *bridge) peerRequest(peer, epoch string, m peerMessage, p2p bool) error {
	if isModel(m.Method) {
		b.modelRequest(peer, epoch, m, p2p)
		return nil
	}
	if m.Method == "blob.get" {
		_ = b.sendMessage(peer, b.serveBlob(peer, epoch, m.ID, m.Payload, p2p), p2p)
		return nil
	}
	response, cached := b.cachedResponse(peer, m.ID)
	if !cached {
		if m.Method == "ping" || m.Method == "echo" {
			response = peerMessage{Type: "response", ID: m.ID, OK: true, Result: m.Payload}
		} else {
			response = failureMessage(m.ID, "method not allowed")
		}
		data, err := marshalWire(response.wire())
		if err != nil {
			return err
		}
		if len(data) > maxPayload {
			response = failureMessage(m.ID, "response exceeds payload bound")
		}
		b.cacheResponse(peer, response)
	}
	_ = b.sendMessage(peer, peerMessage{Type: "ack", ID: m.ID}, p2p)
	if err := b.sendMessage(peer, response, p2p); err != nil && p2p {
		return b.sendMessage(peer, response, false)
	}
	return nil
}
func (b *bridge) peerResponse(peer, epoch string, m peerMessage, p2p bool) {
	p := b.pending[m.ID]
	if p == nil || p.peer != peer || p.sentEpoch != epoch || !p.p2pSent && !p.relaySent {
		return
	}
	delete(b.pending, m.ID)
	if isModel(p.message.Method) {
		b.modelResponse(p, m)
		return
	}
	if p.blob != nil {
		b.blobResponse(p, peer, epoch, m, p2p)
		return
	}
	if !m.OK {
		b.result(p.commandID, nil, errors.New("peer rejected request"))
		return
	}
	path := "relay"
	if p2p && p.p2pSent {
		path = "p2p"
	}
	var reason any
	if p.reason != "" {
		reason = p.reason
	}
	b.result(p.commandID, object{"path": path, "peer_id": peer, "rtt_ms": time.Since(p.start).Milliseconds(), "payload": m.Result, "reason": reason}, nil)
}
func (b *bridge) tick() {
	b.expireModels()
	now := time.Now()
	for id, p := range b.pending {
		if p.blob != nil {
			b.tickBlob(id, p, now)
			continue
		}
		if now.Sub(p.start) > 25*time.Second {
			delete(b.pending, id)
			reason := "peer request timed out"
			if isModel(p.message.Method) {
				clear(p.message.Payload)
				b.models.clearSending()
				reason = "model_timeout"
			}
			b.result(p.commandID, nil, errors.New(reason))
			continue
		}
		peer := b.peers[p.peer]
		if peer == nil || peer.cipher == nil {
			continue
		}
		ready := peer.rtc.open() && !peer.rtcFailed
		fallback := b.opt.DisableP2P || (isModel(p.message.Method) && !ready) || peer.rtcFailed || now.Sub(p.start) >= 10*time.Second || p.p2pSent && !p.sent.IsZero() && now.Sub(p.sent) >= 3*time.Second
		retry := p.relaySent && !p.sent.IsZero() && now.Sub(p.sent) >= 3*time.Second
		p2p := ready && !fallback && !p.p2pSent
		if !p2p && !(fallback && !p.relaySent || retry) {
			continue
		}
		if err := b.sendMessage(p.peer, p.message, p2p); err != nil {
			if p2p {
				peer.failRTC()
			}
			continue
		}
		p.sentEpoch = peer.epoch
		p.sent = now
		if p2p {
			p.p2pSent = true
			continue
		}
		p.relaySent = true
		p.reason = "p2p_unavailable_or_timeout"
		if b.opt.DisableP2P {
			p.reason = "p2p_disabled"
		} else if p.p2pSent {
			p.reason = "datachannel_response_timeout"
		}
	}
	for len(b.retired) > 0 && now.Sub(b.retired[0].at) >= peerTTL {
		b.retired = b.retired[1:]
	}
	b.pruneResponses(now)
	b.pruneBlobs(now)
	for id, p := range b.peers {
		if now.Sub(p.touched) < peerTTL {
			continue
		}
		active := false
		for _, q := range b.pending {
			if q.peer == id {
				active = true
				break
			}
		}
		if !active {
			b.removePeer(id)
		}
	}
}
