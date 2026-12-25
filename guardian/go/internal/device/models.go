package device

import (
	"encoding/json"
	"errors"
	"time"
)

const modelChunk = 10 * 1024
const modelOffer = "models.offer.v1"
const modelPart = "models.part.v1"
const modelLifetime = 90 * time.Second

var modelOffline = errors.New("model_offline")
var modelBusy = errors.New("model_busy")
var modelUnauthorized = errors.New("model_unauthorized")
var modelTimeout = errors.New("model_timeout")

type transfers struct {
	permit    *modelPermit
	sending   *modelSending
	receiving *modelReceiving
}
type modelPermit struct {
	to, grant, handle string
	start             time.Time
}
type modelSending struct {
	to, transfer, request string
	start                 time.Time
	data                  []byte
	offset, count         int
}
type modelReceiving struct {
	peer, epoch, transfer string
	start                 time.Time
	size                  int
	data                  []byte
	receipt               *modelReceipt
}
type modelReceipt struct {
	handle, request string
	p2p             bool
	count           int
}

func isModel(method string) bool { return method == modelOffer || method == modelPart }
func (t *transfers) clearSending() {
	if t.sending != nil {
		clear(t.sending.data)
		t.sending = nil
	}
}
func (t *transfers) clearReceiving() {
	if t.receiving != nil {
		clear(t.receiving.data)
		t.receiving = nil
	}
}
func (t *transfers) reset() { t.permit = nil; t.clearSending(); t.clearReceiving() }
func (b *bridge) modelPeer(id string) bool {
	d := b.lookup(id)
	return b.online && !b.upgrade && b.credentials != nil && b.credentials.DeviceID != id && d != nil && d.Online
}
func (b *bridge) authorizeModels(to, password string) (any, error) {
	if b.models.sending != nil {
		return nil, modelBusy
	}
	b.models.permit = nil
	if len(password) < 12 || len(password) > 128 {
		return nil, errors.New("model_password")
	}
	if err := b.refresh(); err != nil {
		return nil, err
	}
	if !b.modelPeer(to) {
		return nil, modelOffline
	}
	if _, err := b.pinnedKey(to); err != nil {
		return nil, errors.New("model_identity")
	}
	payload, _ := marshalWire(object{"recipient": to, "password": password})
	defer clear(payload)
	response, err := b.api.sync(b.ctx, b.credentials, "model.authorize", payload)
	if err != nil {
		return nil, err
	}
	var result struct {
		Grant string `json:"grant"`
	}
	if json.Unmarshal(response, &result) != nil || len(result.Grant) != 43 {
		return nil, errors.New("model_upgrade")
	}
	handle := uuid()
	b.models.permit = &modelPermit{to: to, grant: result.Grant, handle: handle, start: time.Now()}
	return object{"permit": handle}, nil
}
func (b *bridge) sendModels(commandID json.RawMessage, to, handle string, pkg json.RawMessage) error {
	defer clear(pkg)
	permit := b.models.permit
	b.models.permit = nil
	if permit == nil || permit.to != to || permit.handle != handle || time.Since(permit.start) >= 30*time.Second {
		return modelUnauthorized
	}
	if b.models.sending != nil {
		return modelBusy
	}
	if !b.modelPeer(to) {
		return modelOffline
	}
	var bundle modelBundle
	if strictDecode(pkg, &bundle) != nil {
		return modelInvalid
	}
	if err := bundle.validate(); err != nil {
		return err
	}
	data, err := marshalWire(bundle)
	if err != nil {
		return modelInvalid
	}
	if len(data) > modelLimit {
		clear(data)
		return modelLarge
	}
	transfer := uuid()
	payload, _ := marshalWire(object{"transfer": transfer, "size": len(data), "grant": permit.grant})
	request, err := b.queueRequest(commandID, to, modelOffer, payload, nil)
	if err != nil {
		clear(payload)
		clear(data)
		return err
	}
	b.models.sending = &modelSending{to: to, transfer: transfer, request: request, start: time.Now(), data: data, count: len(bundle.Providers)}
	return nil
}
func (b *bridge) modelResponse(p *pending, message peerMessage) {
	defer clear(p.message.Payload)
	sending := b.models.sending
	b.models.sending = nil
	if sending == nil {
		return
	}
	value, next, err := b.advanceModels(sending, p, message)
	if next {
		return
	}
	clear(sending.data)
	b.result(p.commandID, value, err)
}
func (b *bridge) advanceModels(s *modelSending, p *pending, message peerMessage) (any, bool, error) {
	if s.request != message.ID || s.to != p.peer || !b.modelPeer(p.peer) {
		return nil, false, modelOffline
	}
	if time.Since(s.start) >= modelLifetime {
		return nil, false, modelTimeout
	}
	if !message.OK || message.Error != nil {
		return nil, false, errors.New("model_upgrade")
	}
	var reply struct {
		Status  string `json:"status"`
		Offset  *int   `json:"offset"`
		Added   *int   `json:"added"`
		Skipped *int   `json:"skipped"`
	}
	if json.Unmarshal(message.Result, &reply) != nil {
		return nil, false, modelInvalid
	}
	switch reply.Status {
	case "next":
		if reply.Offset == nil || *reply.Offset != s.offset || s.offset >= len(s.data) {
			return nil, false, modelInvalid
		}
		end := min(s.offset+modelChunk, len(s.data))
		payload, _ := marshalWire(object{"transfer": s.transfer, "offset": s.offset, "data": b64.EncodeToString(s.data[s.offset:end])})
		request, err := b.queueRequest(p.commandID, p.peer, modelPart, payload, nil)
		if err != nil {
			clear(payload)
			return nil, false, err
		}
		s.offset, s.request = end, request
		b.models.sending = s
		return nil, true, nil
	case "saved":
		if s.offset != len(s.data) || reply.Added == nil || reply.Skipped == nil || !validModelReceipt("saved", *reply.Added, *reply.Skipped, s.count) {
			return nil, false, modelInvalid
		}
		return object{"added": *reply.Added, "skipped": *reply.Skipped}, false, nil
	case "busy":
		return nil, false, modelBusy
	case "vault":
		return nil, false, errors.New("model_target_vault")
	case "unauthorized":
		return nil, false, modelUnauthorized
	case "invalid":
		return nil, false, modelInvalid
	default:
		return nil, false, errors.New("model_failed")
	}
}
func (b *bridge) modelAnswer(peer, id string, p2p bool, result object) {
	data, _ := marshalWire(result)
	response := peerMessage{Type: "response", ID: id, OK: true, Result: data}
	b.cacheResponse(peer, response)
	if err := b.sendMessage(peer, response, p2p); err != nil && p2p {
		_ = b.sendMessage(peer, response, false)
	}
}
func (b *bridge) modelRequest(peer, epoch string, message peerMessage, p2p bool) {
	defer clear(message.Payload)
	if !b.modelPeer(peer) {
		return
	}
	if response, ok := b.cachedResponse(peer, message.ID); ok {
		_ = b.sendMessage(peer, response, p2p)
		return
	}
	if receive := b.models.receiving; receive != nil && receive.peer == peer && receive.epoch == epoch && receive.receipt != nil && receive.receipt.request == message.ID {
		return
	}
	var reply object
	var err error
	if message.Method == modelOffer {
		reply, err = b.receiveOffer(peer, epoch, message.Payload)
	} else {
		reply, err = b.receivePart(peer, epoch, message.ID, message.Payload, p2p)
	}
	if err != nil {
		status := "invalid"
		switch err.Error() {
		case "model_vault":
			status = "vault"
		case "model_busy":
			status = "busy"
		case "model_unauthorized":
			status = "unauthorized"
		}
		reply = object{"status": status}
	}
	if reply != nil {
		b.modelAnswer(peer, message.ID, p2p, reply)
	}
}
func (b *bridge) receiveOffer(peer, epoch string, payload json.RawMessage) (object, error) {
	if !b.opt.ModelVault {
		return nil, errors.New("model_vault")
	}
	var offer struct {
		Transfer string `json:"transfer"`
		Size     int    `json:"size"`
		Grant    string `json:"grant"`
	}
	if strictDecode(payload, &offer) != nil || offer.Size < 1 || offer.Size > modelLimit || len(offer.Grant) != 43 || !isUUID(offer.Transfer) {
		return nil, modelInvalid
	}
	if b.models.receiving != nil {
		return nil, modelBusy
	}
	if _, err := b.pinnedKey(peer); err != nil {
		return nil, err
	}
	request, _ := marshalWire(object{"sender": peer, "grant": offer.Grant})
	defer clear(request)
	reply, err := b.api.sync(b.ctx, b.credentials, "model.consume", request)
	var response struct {
		Accepted bool `json:"accepted"`
	}
	if err != nil || json.Unmarshal(reply, &response) != nil || !response.Accepted {
		return nil, modelUnauthorized
	}
	b.models.receiving = &modelReceiving{peer: peer, epoch: epoch, transfer: offer.Transfer, size: offer.Size, data: make([]byte, 0, offer.Size), start: time.Now()}
	return object{"status": "next", "offset": 0}, nil
}
func (b *bridge) receivePart(peer, epoch, requestID string, payload json.RawMessage, p2p bool) (object, error) {
	var part struct {
		Transfer string `json:"transfer"`
		Offset   *int   `json:"offset"`
		Data     string `json:"data"`
	}
	if strictDecode(payload, &part) != nil || part.Offset == nil {
		return nil, modelInvalid
	}
	r := b.models.receiving
	if r == nil || r.peer != peer || r.epoch != epoch || r.transfer != part.Transfer || r.receipt != nil || time.Since(r.start) >= modelLifetime {
		return nil, modelInvalid
	}
	n := min(modelChunk, r.size-len(r.data))
	data, err := decode64(part.Data, n)
	if err != nil || *part.Offset != len(r.data) {
		return nil, modelInvalid
	}
	defer clear(data)
	r.data = append(r.data, data...)
	if len(r.data) < r.size {
		return object{"status": "next", "offset": len(r.data)}, nil
	}
	b.models.receiving = nil
	defer clear(r.data)
	var bundle modelBundle
	if strictDecode(r.data, &bundle) != nil {
		return nil, modelInvalid
	}
	clear(r.data)
	r.data = nil
	if err = bundle.validate(); err != nil {
		return nil, err
	}
	if err = b.refresh(); err != nil {
		return nil, err
	}
	if !b.modelPeer(peer) || !b.peerAuthorized(peer, epoch) {
		return nil, modelUnauthorized
	}
	handle := uuid()
	r.receipt = &modelReceipt{handle: handle, request: requestID, p2p: p2p, count: len(bundle.Providers)}
	b.models.receiving = r
	b.emit(object{"event": "model_sync_incoming", "receipt": handle, "from": peer, "account_id": b.credentials.AccountID, "device_id": b.credentials.DeviceID, "package": bundle})
	return nil, nil
}
func validModelReceipt(status string, added, skipped, count int) bool {
	switch status {
	case "saved":
		return 0 <= added && added <= count && skipped == count-added
	case "vault", "failed", "busy", "invalid":
		return added == 0 && skipped == 0
	default:
		return false
	}
}
func (b *bridge) modelReceipt(handle, status string, added, skipped int) (object, error) {
	r := b.models.receiving
	if r == nil || r.receipt == nil || r.receipt.handle != handle || !validModelReceipt(status, added, skipped, r.receipt.count) {
		return nil, modelInvalid
	}
	if !b.modelPeer(r.peer) || !b.peerAuthorized(r.peer, r.epoch) {
		return nil, modelOffline
	}
	b.models.clearReceiving()
	b.modelAnswer(r.peer, r.receipt.request, r.receipt.p2p, object{"status": status, "added": added, "skipped": skipped})
	return object{}, nil
}
func (b *bridge) expireModels() {
	if p := b.models.permit; p != nil && (time.Since(p.start) >= 30*time.Second || !b.modelPeer(p.to)) {
		b.models.permit = nil
	}
	if r := b.models.receiving; r != nil && (time.Since(r.start) >= modelLifetime || !b.modelPeer(r.peer) || !b.peerAuthorized(r.peer, r.epoch)) {
		b.models.clearReceiving()
	}
	if s := b.models.sending; s != nil {
		var err error
		if !b.modelPeer(s.to) {
			err = modelOffline
		} else if time.Since(s.start) >= modelLifetime {
			err = modelTimeout
		}
		if err != nil {
			if p := b.pending[s.request]; p != nil {
				delete(b.pending, s.request)
				clear(p.message.Payload)
				b.result(p.commandID, nil, err)
			}
			b.models.clearSending()
		}
	}
}
