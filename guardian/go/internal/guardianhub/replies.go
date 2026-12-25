package guardianhub

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"agrippa/internal/gap"
)

type authority int

const (
	unknownAuthority authority = iota
	matchedAuthority
	rejectedAuthority
)

type expectation struct {
	request     gap.Frame
	kind        gap.Kind
	deadline    time.Time
	result      chan json.RawMessage
	answers     map[string]json.RawMessage
	answerBytes int
}
type replies struct {
	mu      sync.Mutex
	pending map[string]*expectation
}

func (r *replies) register(f gap.Frame, lifetime time.Duration) (*expectation, error) {
	var kind gap.Kind
	switch f.Kind {
	case gap.TaskSend:
		kind = gap.TaskResult
	case gap.TaskCancel, gap.TaskStatus:
		kind = gap.TaskStatus
	case gap.WorkspaceManifest:
		kind = gap.WorkspaceManifest
	case gap.WorkspaceRequest:
		kind = gap.WorkspaceChunk
	case gap.WorkspaceApplied:
		kind = gap.WorkspaceApplied
	case gap.ArtifactRequest:
		kind = gap.ArtifactChunk
	case gap.Ask:
		kind = gap.Answer
	default:
		return nil, errors.New("unsupported request reply policy")
	}
	if f.To == "all" && f.Kind != gap.Ask {
		return nil, errors.New("only discovery may broadcast")
	}
	entry := &expectation{request: f, kind: kind, deadline: time.Now().Add(lifetime), result: make(chan json.RawMessage, 1)}
	if f.To == "all" {
		entry.answers = make(map[string]json.RawMessage)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	for id, p := range r.pending {
		if time.Now().After(p.deadline) && p.answers == nil {
			delete(r.pending, id)
		}
	}
	if len(r.pending) >= 128 {
		return nil, errors.New("outstanding request capacity exhausted")
	}
	if r.pending[f.ID] != nil {
		return nil, errors.New("request already outstanding")
	}
	if r.pending == nil {
		r.pending = make(map[string]*expectation)
	}
	r.pending[f.ID] = entry
	return entry, nil
}
func (r *replies) drop(id string) { r.mu.Lock(); defer r.mu.Unlock(); delete(r.pending, id) }
func (r *replies) discovered(id string) []json.RawMessage {
	r.mu.Lock()
	defer r.mu.Unlock()
	entry := r.pending[id]
	if entry == nil {
		return nil
	}
	return sortedValues(entry.answers)
}
func (r *replies) authorize(f gap.Frame, body json.RawMessage) authority {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.check(f, body)
}
func (r *replies) check(f gap.Frame, body json.RawMessage) authority {
	entry := r.pending[pointerValue(f.ReplyTo)]
	if entry == nil || time.Now().After(entry.deadline) {
		return unknownAuthority
	}
	kind := f.Kind == entry.kind || entry.kind == gap.TaskResult && (f.Kind == gap.TaskAccept || f.Kind == gap.TaskStatus || f.Kind == gap.TaskProgress)
	request := entry.request
	if !kind || f.To != request.From || entry.answers == nil && f.From != request.To || !samePtr(request.ConversationID, f.ConversationID) || !samePtr(request.TaskID, f.TaskID) || len(body) > gap.MaxFrameBytes {
		return rejectedAuthority
	}
	return matchedAuthority
}
func (r *replies) deliver(f gap.Frame, body json.RawMessage) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.check(f, body) != matchedAuthority {
		return
	}
	entry := r.pending[*f.ReplyTo]
	if entry.answers != nil {
		if _, exists := entry.answers[f.From]; !exists && len(entry.answers) < 128 && entry.answerBytes+len(body) <= gap.MaxFrameBytes {
			entry.answers[f.From] = body
			entry.answerBytes += len(body)
		}
		return
	}
	if f.Kind == entry.kind {
		entry.result <- body
		delete(r.pending, *f.ReplyTo)
	}
}
func (e *expectation) receive(ctx context.Context) (json.RawMessage, error) {
	ctx, cancel := context.WithDeadline(ctx, e.deadline)
	defer cancel()
	select {
	case response := <-e.result:
		return response, nil
	case <-ctx.Done():
		return nil, errors.New("peer request timed out")
	}
}
