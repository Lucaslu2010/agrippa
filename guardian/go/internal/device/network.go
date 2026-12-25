package device

import (
	"context"
	"encoding/json"
	"errors"
	"math/rand/v2"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/coder/websocket"
)

type netEvent struct {
	generation            uint64
	frame                 frame
	writer                chan []byte
	disconnected, expired bool
}

func emitNet(ctx context.Context, queue chan<- netEvent, event netEvent) bool {
	select {
	case <-ctx.Done():
		return false
	case queue <- event:
		return true
	}
}

func reconnect(ctx context.Context, c credentials, a *api, generation uint64, events chan<- netEvent) {
	identity, err := c.identity()
	if err != nil {
		return
	}
	defer clear(identity)
	url := "ws" + strings.TrimPrefix(c.Server, "http") + "/v1/ws"
	var attempts uint
	for ctx.Err() == nil {
		connectCtx, endConnect := context.WithTimeout(ctx, 15*time.Second)
		socket, response, err := websocket.Dial(connectCtx, url, &websocket.DialOptions{HTTPClient: a.http})
		endConnect()
		expired := err != nil && response != nil && (response.StatusCode == 401 || response.StatusCode == 403)
		if err == nil {
			socket.SetReadLimit(maxWire)
			handshake, endHandshake := context.WithTimeout(ctx, 10*time.Second)
			var challenge, ready frame
			if challenge, err = readNetworkFrame(handshake, socket); err == nil && challenge.Type == "challenge" {
				proof := sign(identity, wireTuple("agrippa-websocket-v1", c.DeviceID, challenge.Challenge))
				data, _ := marshalWire(object{"type": "auth", "token": c.Token, "device_id": c.DeviceID, "proof": proof})
				err = socket.Write(handshake, websocket.MessageText, data)
				clear(data)
				if err == nil {
					ready, err = readNetworkFrame(handshake, socket)
				}
			}
			endHandshake()
			if err == nil && ready.Type == "ready" {
				attempts = 0
				outgoing := make(chan []byte, 256)
				if emitNet(ctx, events, netEvent{generation: generation, frame: ready, writer: outgoing}) {
					expired = connected(ctx, socket, generation, outgoing, events)
				}
			} else if err == nil && ready.Type == "error" {
				expired = true
			}
			_ = socket.CloseNow()
		}
		if expired {
			emitNet(ctx, events, netEvent{generation: generation, expired: true})
			return
		}
		if !emitNet(ctx, events, netEvent{generation: generation, disconnected: true}) {
			return
		}
		base := 500 * time.Millisecond * (1 << min(attempts, 6))
		attempts++
		timer := time.NewTimer(base + time.Duration(rand.Int64N(int64(base/2)+1)))
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}

func readNetworkFrame(ctx context.Context, socket *websocket.Conn) (frame, error) {
	var value frame
	kind, data, err := socket.Read(ctx)
	if err != nil {
		return value, err
	}
	if kind != websocket.MessageText || !utf8.Valid(data) {
		return value, errors.New("expected a text frame")
	}
	err = json.Unmarshal(data, &value)
	return value, err
}

func connected(ctx context.Context, socket *websocket.Conn, generation uint64, outgoing <-chan []byte, events chan<- netEvent) bool {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	incoming := make(chan frame, 1)
	go func() {
		defer close(incoming)
		for {
			readCtx, endRead := context.WithTimeout(ctx, 65*time.Second)
			kind, data, err := socket.Read(readCtx)
			endRead()
			if err != nil || kind != websocket.MessageText || !utf8.Valid(data) {
				return
			}
			var value frame
			if json.Unmarshal(data, &value) != nil {
				continue
			}
			select {
			case <-ctx.Done():
				return
			case incoming <- value:
			}
		}
	}()
	heartbeat := time.NewTicker(20 * time.Second)
	defer heartbeat.Stop()
	write := func(data []byte) bool {
		deadline, done := context.WithTimeout(ctx, 5*time.Second)
		defer done()
		return socket.Write(deadline, websocket.MessageText, data) == nil
	}
	if !write([]byte(`{"type":"heartbeat"}`)) {
		return false
	}
	for {
		select {
		case <-ctx.Done():
			return false
		case <-heartbeat.C:
			if !write([]byte(`{"type":"heartbeat"}`)) {
				return false
			}
		case data := <-outgoing:
			if !write(data) {
				return false
			}
		case value, open := <-incoming:
			if !open {
				return false
			}
			if value.Type == "error" && (value.Code == "unauthorized" || value.Code == "session_expired" || value.Code == "auth_failed") {
				return true
			}
			if !emitNet(ctx, events, netEvent{generation: generation, frame: value}) {
				return false
			}
		}
	}
}
