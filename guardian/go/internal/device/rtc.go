package device

import (
	"encoding/json"
	"errors"
	"io"
	"net"
	"strings"
	"sync/atomic"

	"github.com/pion/logging"
	"github.com/pion/webrtc/v4"
)

type rtcEvent struct {
	peer, epoch string
	signal      *peerSignal
	envelope    *envelope
	failed      bool
}

type rtcSession struct {
	pc         *webrtc.PeerConnection
	channel    atomic.Pointer[webrtc.DataChannel]
	remoteSet  bool
	candidates []webrtc.ICECandidateInit
}

var rtcAPI = newRTCAPI()

func newRTCAPI() *webrtc.API {
	settings := webrtc.SettingEngine{LoggerFactory: &logging.DefaultLoggerFactory{
		Writer: io.Discard, DefaultLogLevel: logging.LogLevelDisabled,
	}}
	// An IPv6 link-local candidate has an interface scope that is only
	// meaningful on its owning machine. Older helpers cannot negotiate it
	// reliably against Pion, even when ICE marks the pair as reachable.
	usableIP := func(ip net.IP) bool { return ip.To4() != nil || !ip.IsLinkLocalUnicast() }
	settings.SetIPFilter(usableIP)
	settings.SetRemoteIPFilter(usableIP)
	return webrtc.NewAPI(webrtc.WithSettingEngine(settings))
}

func newRTC(peer, epoch string, stun []string, events chan<- rtcEvent) (*rtcSession, error) {
	var urls []string
	for _, s := range stun {
		if strings.HasPrefix(s, "stun:") || strings.HasPrefix(s, "stuns:") {
			urls = append(urls, s)
		}
		if len(urls) == 8 {
			break
		}
	}
	var config webrtc.Configuration
	if len(urls) != 0 {
		config.ICEServers = []webrtc.ICEServer{{URLs: urls}}
	}
	pc, err := rtcAPI.NewPeerConnection(config)
	if err != nil {
		return nil, err
	}
	r := &rtcSession{pc: pc}
	emit := func(event rtcEvent) {
		event.peer, event.epoch = peer, epoch
		select {
		case events <- event:
		default:
		}
	}
	pc.OnICECandidate(func(candidate *webrtc.ICECandidate) {
		if candidate != nil {
			raw, err := marshalWire(candidate.ToJSON())
			if err == nil {
				emit(rtcEvent{signal: &peerSignal{Kind: "candidate", Candidate: raw}})
			}
		}
	})
	pc.OnDataChannel(func(ch *webrtc.DataChannel) {
		if ch.Label() == "agrippa-v1" {
			r.bind(ch, emit)
		}
	})
	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		if state == webrtc.PeerConnectionStateFailed {
			emit(rtcEvent{failed: true})
		}
	})
	return r, nil
}
func (r *rtcSession) bind(channel *webrtc.DataChannel, emit func(rtcEvent)) {
	if !r.channel.CompareAndSwap(nil, channel) {
		_ = channel.Close()
		return
	}
	channel.OnMessage(func(msg webrtc.DataChannelMessage) {
		var data envelope
		if len(msg.Data) <= maxWire && json.Unmarshal(msg.Data, &data) == nil {
			emit(rtcEvent{envelope: &data})
		}
	})
}
func (r *rtcSession) offer(peer, epoch string, events chan<- rtcEvent) (peerSignal, error) {
	channel, err := r.pc.CreateDataChannel("agrippa-v1", nil)
	if err != nil {
		return peerSignal{}, err
	}
	r.bind(channel, func(event rtcEvent) {
		event.peer, event.epoch = peer, epoch
		select {
		case events <- event:
		default:
		}
	})
	desc, err := r.pc.CreateOffer(nil)
	if err != nil {
		return peerSignal{}, err
	}
	return peerSignal{Kind: "offer", SDP: desc.SDP}, r.pc.SetLocalDescription(desc)
}
func (r *rtcSession) remote(description webrtc.SessionDescription) error {
	if err := r.pc.SetRemoteDescription(description); err != nil {
		return err
	}
	r.remoteSet = true
	for _, candidate := range r.candidates {
		if err := r.pc.AddICECandidate(candidate); err != nil {
			return err
		}
	}
	r.candidates = nil
	return nil
}
func (r *rtcSession) signal(signal peerSignal) (*peerSignal, error) {
	switch signal.Kind {
	case "offer":
		if err := r.remote(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: signal.SDP}); err != nil {
			return nil, err
		}
		answer, err := r.pc.CreateAnswer(nil)
		if err != nil {
			return nil, err
		}
		return &peerSignal{Kind: "answer", SDP: answer.SDP}, r.pc.SetLocalDescription(answer)
	case "answer":
		return nil, r.remote(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: signal.SDP})
	case "candidate":
		if len(signal.Candidate) > 4096 {
			return nil, errors.New("ICE candidate too large")
		}
		var candidate webrtc.ICECandidateInit
		if json.Unmarshal(signal.Candidate, &candidate) != nil {
			return nil, errors.New("invalid ICE candidate")
		}
		if r.remoteSet {
			return nil, r.pc.AddICECandidate(candidate)
		}
		if len(r.candidates) >= 128 {
			return nil, errors.New("too many ICE candidates")
		}
		r.candidates = append(r.candidates, candidate)
	}
	return nil, nil
}
func (r *rtcSession) open() bool {
	if r == nil {
		return false
	}
	channel := r.channel.Load()
	return channel != nil && channel.ReadyState() == webrtc.DataChannelStateOpen
}
func (r *rtcSession) send(e envelope) error {
	channel := r.channel.Load()
	if channel == nil || channel.ReadyState() != webrtc.DataChannelStateOpen || channel.BufferedAmount() > maxWire*16 {
		return errors.New("P2P unavailable")
	}
	data, err := marshalWire(e)
	if err != nil || len(data) > maxWire {
		return errors.New("envelope too large")
	}
	return channel.Send(data)
}
func (r *rtcSession) close() { _ = r.pc.Close() }
