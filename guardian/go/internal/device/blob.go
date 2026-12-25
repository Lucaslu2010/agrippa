package device

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"
)

const maxBlobBytes = 12 * 1024
const maxCachedBlobBytes = 4 * 1024 * 1024
const blobBudget = 10 * time.Second

type blobData struct {
	ID   string `json:"id"`
	Data string `json:"data"`
}
type blobID struct {
	ID string `json:"id"`
}
type cachedBlob struct {
	blobData
	at time.Time
}
type blobFetch struct {
	id         string
	candidates []string
	start      time.Time
	attempts   int
}

func validBlobID(id string) bool {
	if len(id) != 64 || id != strings.ToLower(id) {
		return false
	}
	_, err := hex.DecodeString(id)
	return err == nil
}
func parseBlob(raw json.RawMessage, id string) (blobData, error) {
	var blob blobData
	if strictDecode(raw, &blob) != nil || !validBlobID(blob.ID) || blob.ID != id {
		return blob, errors.New("invalid blob identity or length")
	}
	if _, err := decode64Bound(blob.Data, 1, maxBlobBytes); err != nil {
		return blob, errors.New("invalid blob ciphertext length or encoding")
	}
	return blob, nil
}
func (b *bridge) popBlob() {
	b.blobBytes -= len(b.blobs[0].ID) + len(b.blobs[0].Data)
	b.blobs[0] = cachedBlob{}
	b.blobs = b.blobs[1:]
}
func (b *bridge) pruneBlobs(now time.Time) {
	for len(b.blobs) > 0 && now.Sub(b.blobs[0].at) >= peerTTL {
		b.popBlob()
	}
}
func (b *bridge) saveBlob(blob blobData) {
	now := time.Now()
	b.pruneBlobs(now)
	if slices.ContainsFunc(b.blobs, func(cached cachedBlob) bool { return blob.ID == cached.ID }) {
		return
	}
	size := len(blob.ID) + len(blob.Data)
	for len(b.blobs) >= 256 || b.blobBytes+size > maxCachedBlobBytes {
		b.popBlob()
	}
	b.blobBytes += size
	b.blobs = append(b.blobs, cachedBlob{blob, now})
}
func (b *bridge) sync(operation string, payload json.RawMessage) (json.RawMessage, error) {
	var upload *blobData
	if operation == "blob.put" {
		var info blobID
		if json.Unmarshal(payload, &info) != nil {
			return nil, errors.New("invalid blob upload")
		}
		blob, err := parseBlob(payload, info.ID)
		if err != nil {
			return nil, err
		}
		upload = &blob
	}
	if b.credentials == nil {
		return nil, errors.New("login required")
	}
	if !syncOps[operation] {
		return nil, errors.New("invalid sync operation or payload")
	}
	result, err := b.api.sync(b.ctx, b.credentials, operation, payload)
	if err != nil {
		return nil, err
	}
	if upload != nil {
		var reply struct {
			ID     string `json:"id"`
			Stored *bool  `json:"stored"`
		}
		if json.Unmarshal(result, &reply) != nil || reply.ID != upload.ID || reply.Stored == nil {
			return nil, errors.New("invalid durable blob acknowledgement")
		}
		b.saveBlob(*upload)
	}
	return result, nil
}
func (b *bridge) blobResult(id json.RawMessage, blob blobData, transport string) {
	b.emit(object{"event": "result", "id": id, "ok": true, "result": blob, "transport": transport})
}
func (b *bridge) centralBlob(commandID json.RawMessage, id string) {
	payload, _ := marshalWire(blobID{id})
	reply, err := b.sync("blob.get", payload)
	if err != nil {
		b.result(commandID, nil, err)
		return
	}
	blob, err := parseBlob(reply, id)
	if err != nil {
		b.result(commandID, nil, err)
		return
	}
	b.saveBlob(blob)
	b.blobResult(commandID, blob, "central")
}
func (b *bridge) getBlob(commandID json.RawMessage, payload json.RawMessage) error {
	var request blobID
	if strictDecode(payload, &request) != nil || !validBlobID(request.ID) {
		return errors.New("invalid blob request")
	}
	if b.credentials == nil {
		return errors.New("login required")
	}
	if len(b.pending) >= maxPending {
		return errors.New("too many pending requests")
	}
	var ids []string
	if b.refresh() == nil && b.online && !b.opt.DisableP2P {
		for _, device := range b.devices {
			if device.Online && device.ID != b.credentials.DeviceID {
				ids = append(ids, device.ID)
			}
		}
		ready := func(id string) bool { p := b.peers[id]; return p != nil && !p.rtcFailed && p.rtc.open() }
		slices.SortFunc(ids, func(a, c string) int {
			if ready(a) != ready(c) {
				if ready(a) {
					return -1
				}
				return 1
			}
			return strings.Compare(a, c)
		})
		ids = ids[:min(len(ids), 3)]
	}
	b.nextBlob(commandID, &blobFetch{id: request.ID, candidates: ids, start: time.Now()})
	return nil
}
func (b *bridge) nextBlob(commandID json.RawMessage, blob *blobFetch) {
	payload, _ := marshalWire(blobID{blob.id})
	for len(blob.candidates) > 0 && time.Since(blob.start) < blobBudget && b.online {
		peer := blob.candidates[0]
		blob.candidates = blob.candidates[1:]
		blob.attempts = 0
		if _, err := b.queueRequest(commandID, peer, "blob.get", payload, blob); err == nil {
			return
		}
	}
	b.centralBlob(commandID, blob.id)
}
func (b *bridge) peerAuthorized(id, epoch string) bool {
	p, d := b.peers[id], b.lookup(id)
	return b.online && d != nil && d.Online && p != nil && p.epoch == epoch && p.cipher != nil
}
func (b *bridge) serveBlob(peer, epoch, requestID string, payload json.RawMessage, p2p bool) peerMessage {
	bad := failureMessage(requestID, "blob unavailable")
	var request blobID
	if !p2p || !b.online || strictDecode(payload, &request) != nil || !validBlobID(request.ID) || b.refresh() != nil {
		return bad
	}
	if _, err := b.pinnedKey(peer); err != nil || !b.peerAuthorized(peer, epoch) {
		return bad
	}
	b.pruneBlobs(time.Now())
	for _, cached := range b.blobs {
		if cached.ID != request.ID {
			continue
		}
		data, _ := marshalWire(cached.blobData)
		reply := peerMessage{Type: "response", ID: requestID, OK: true, Result: data}
		wire, _ := marshalWire(reply.wire())
		if len(wire) > maxPayload {
			return failureMessage(requestID, "blob exceeds peer frame bound")
		}
		return reply
	}
	return bad
}
func (b *bridge) blobResponse(p *pending, peer, epoch string, m peerMessage, p2p bool) {
	if p2p && p.p2pSent && m.OK && m.Error == nil {
		if blob, err := parseBlob(m.Result, p.blob.id); err == nil && b.refresh() == nil {
			if _, err = b.pinnedKey(peer); err == nil && b.peerAuthorized(peer, epoch) {
				b.blobResult(p.commandID, blob, "p2p")
				return
			}
		}
	}
	b.nextBlob(p.commandID, p.blob)
}
func (b *bridge) tickBlob(id string, p *pending, now time.Time) {
	peer, device := b.peers[p.peer], b.lookup(p.peer)
	unavailable := !b.online || device == nil || !device.Online || peer != nil && peer.rtcFailed
	expired := now.Sub(p.blob.start) >= blobBudget || now.Sub(p.start) >= 4*time.Second || !p.sent.IsZero() && now.Sub(p.sent) >= 2*time.Second
	if unavailable || expired {
		delete(b.pending, id)
		b.nextBlob(p.commandID, p.blob)
		return
	}
	ready := peer != nil && peer.cipher != nil && peer.rtc.open()
	retry := p.sent.IsZero() || p.blob.attempts < 2 && now.Sub(p.sent) >= 500*time.Millisecond
	if ready && retry {
		if err := b.sendMessage(p.peer, p.message, true); err != nil {
			peer.failRTC()
			return
		}
		p.p2pSent = true
		p.sentEpoch = peer.epoch
		if p.sent.IsZero() {
			p.sent = now
		}
		p.blob.attempts++
	}
}
