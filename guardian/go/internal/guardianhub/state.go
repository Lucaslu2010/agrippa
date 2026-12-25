package guardianhub

import (
	"bytes"
	"cmp"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math"
	"os"
	"slices"
	"strings"
	"sync"
	"unicode/utf8"

	"agrippa/internal/agrippajson"
	"agrippa/internal/gap"
)

const maxSnapshot = 32 * 1024 * 1024
const maxEvent = 256 * 1024
const maxRecord = 512 * 1024

type persistenceFailure struct{ wrapped error }

func (e persistenceFailure) Error() string { return "Hub persistence failure: " + e.wrapped.Error() }
func (e persistenceFailure) Unwrap() error { return e.wrapped }

type admissionError string

func (e admissionError) Error() string { return string(e) }

type conversationEvent struct {
	ID           string          `json:"event_id"`
	Conversation string          `json:"conversation_id"`
	Sequence     uint64          `json:"sequence"`
	Timestamp    uint64          `json:"timestamp_ms"`
	Source       string          `json:"source"`
	Kind         string          `json:"kind"`
	Content      json.RawMessage `json:"content"`
	TaskID       *string         `json:"task_id,omitempty"`
	SideTaskID   *string         `json:"side_task_id,omitempty"`
}
type conversation struct {
	ID       string              `json:"conversation_id"`
	Context  string              `json:"compact_context"`
	Events   []conversationEvent `json:"events"`
	Sequence uint64              `json:"next_sequence"`
}
type task struct {
	ID           string            `json:"task_id"`
	Conversation string            `json:"conversation_id"`
	State        string            `json:"state"`
	Cancellation *uint64           `json:"cancellation_requested_at_ms,omitempty"`
	Watermarks   [4]uint64         `json:"status_watermarks"`
	Progress     *string           `json:"latest_progress,omitempty"`
	Request      json.RawMessage   `json:"request,omitempty"`
	Agent        *string           `json:"assigned_agent,omitempty"`
	Coordinator  *string           `json:"coordinator,omitempty"`
	Result       json.RawMessage   `json:"result,omitempty"`
	Error        *string           `json:"error,omitempty"`
	Artifacts    []json.RawMessage `json:"artifacts"`
	Attempts     []json.RawMessage `json:"attempts"`
	Updated      uint64            `json:"updated_at_ms"`
}
type lease struct {
	Task    string `json:"task_id"`
	Owner   string `json:"owner_device_id"`
	Expires uint64 `json:"expires_at_ms"`
}
type sideTask struct {
	ID           string             `json:"side_task_id"`
	Conversation string             `json:"conversation_id"`
	State        string             `json:"state"`
	Context      string             `json:"inherited_context"`
	Instruction  string             `json:"instruction"`
	Messages     []json.RawMessage  `json:"messages"`
	Conclusions  []string           `json:"conclusions"`
	FileChanges  []string           `json:"file_changes"`
	Artifacts    []string           `json:"artifacts"`
	Unresolved   []string           `json:"unresolved"`
	Result       *conversationEvent `json:"result_event,omitempty"`
	Created      uint64             `json:"created_at_ms"`
	Updated      uint64             `json:"updated_at_ms"`
}
type continueReceipt struct {
	Sender       string          `json:"sender"`
	Frame        string          `json:"incoming_frame_id"`
	Parent       string          `json:"parent_task_id"`
	Digest       string          `json:"body_digest"`
	Task         string          `json:"task_id"`
	Conversation string          `json:"conversation_id"`
	Agent        string          `json:"assigned_agent"`
	Request      json.RawMessage `json:"request"`
	RequestFrame string          `json:"request_frame_id"`
	Dispatched   bool            `json:"dispatched"`
}
type identitySet map[string]bool

func (s identitySet) MarshalJSON() ([]byte, error) {
	ids := slices.Sorted(maps.Keys(s))
	if ids == nil {
		ids = []string{}
	}
	return json.Marshal(ids)
}
func (s *identitySet) UnmarshalJSON(data []byte) error {
	var ids []string
	if err := json.Unmarshal(data, &ids); err != nil {
		return err
	}
	*s = make(identitySet, len(ids))
	for _, id := range ids {
		(*s)[id] = true
	}
	return nil
}

type hubSnapshot struct {
	DeviceID      string                       `json:"device_id"`
	Conversations map[string]conversation      `json:"conversations"`
	Tasks         map[string]task              `json:"tasks"`
	Leases        map[string]lease             `json:"leases"`
	SideTasks     map[string]sideTask          `json:"side_tasks"`
	Seen          identitySet                  `json:"seen_event_ids"`
	Cursors       map[string]map[string]uint64 `json:"relay_cursors"`
	Receipts      map[string]continueReceipt   `json:"continue_receipts"`
}
type hubState struct {
	mu    sync.Mutex
	path  string
	inner hubSnapshot
}

func emptySnapshot() hubSnapshot {
	return hubSnapshot{DeviceID: gap.NewID(), Conversations: make(map[string]conversation), Tasks: make(map[string]task), Leases: make(map[string]lease), SideTasks: make(map[string]sideTask), Seen: make(identitySet), Cursors: make(map[string]map[string]uint64), Receipts: make(map[string]continueReceipt)}
}
func openState(path string) (*hubState, error) {
	if err := gap.CheckPrivateParent(path); err != nil {
		return nil, err
	}
	raw, err := gap.ReadPrivate(path, maxSnapshot)
	missing := errors.Is(err, os.ErrNotExist)
	if err != nil && !missing {
		return nil, err
	}
	s := &hubState{path: path, inner: emptySnapshot()}
	if !missing && json.Unmarshal(raw, &s.inner) != nil {
		return nil, errors.New("invalid hub state JSON")
	}
	s.inner.initMaps()
	changed := missing
	for id, c := range s.inner.Conversations {
		for _, e := range c.Events {
			if !s.inner.Seen[e.ID] {
				s.inner.Seen[e.ID] = true
				changed = true
			}
			if e.Sequence > c.Sequence {
				c.Sequence = e.Sequence
				changed = true
			}
		}
		s.inner.Conversations[id] = c
	}
	for id, t := range s.inner.Tasks {
		for _, e := range s.inner.Conversations[t.Conversation].Events {
			if e.Kind == "task_state" && pointerValue(e.TaskID) == t.ID && stringField(e.Content, "state") == "assigned" {
				agent := stringField(e.Content, "agent")
				if agent == "" || t.Agent != nil && *t.Agent != agent {
					continue
				}
				if t.Agent == nil {
					t.Agent = &agent
					changed = true
				}
				if t.Coordinator == nil {
					t.Coordinator = gap.Pointer(e.Source)
					changed = true
				}
				break
			}
		}
		if l, ok := s.inner.Leases[id]; ok && t.Coordinator == nil {
			t.Coordinator = gap.Pointer(l.Owner)
			changed = true
		}
		s.inner.Tasks[id] = t
	}
	if err = s.inner.validate(); err != nil {
		return nil, err
	}
	if s.inner.prune() {
		changed = true
	}
	if _, err := s.inner.encode(); err != nil {
		return nil, err
	}
	if changed {
		if err = s.write(s.inner); err != nil {
			return nil, err
		}
	}
	return s, nil
}
func (s *hubSnapshot) initMaps() {
	if s.DeviceID == "" {
		s.DeviceID = gap.NewID()
	}
	if s.Conversations == nil {
		s.Conversations = make(map[string]conversation)
	}
	if s.Tasks == nil {
		s.Tasks = make(map[string]task)
	}
	if s.Leases == nil {
		s.Leases = make(map[string]lease)
	}
	if s.SideTasks == nil {
		s.SideTasks = make(map[string]sideTask)
	}
	if s.Seen == nil {
		s.Seen = make(identitySet)
	}
	if s.Cursors == nil {
		s.Cursors = make(map[string]map[string]uint64)
	}
	if s.Receipts == nil {
		s.Receipts = make(map[string]continueReceipt)
	}
}
func (s hubSnapshot) encode() ([]byte, error) {
	data, err := agrippajson.Marshal(s)
	if err != nil {
		return nil, err
	}
	if len(data) > maxSnapshot {
		return nil, admissionError("hub snapshot byte quota exhausted")
	}
	return data, nil
}
func (s *hubState) write(next hubSnapshot) error {
	if err := next.validate(); err != nil {
		return err
	}
	data, err := next.encode()
	if err != nil {
		return err
	}
	if err = gap.WritePrivateAtomic(s.path, data); err != nil {
		return persistenceFailure{err}
	}
	return nil
}
func (s *hubState) mutate(change func(*hubSnapshot) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	before, err := s.inner.encode()
	if err != nil {
		return err
	}
	var next hubSnapshot
	if err = json.Unmarshal(before, &next); err != nil {
		return persistenceFailure{err}
	}
	next.initMaps()
	if err = change(&next); err != nil {
		return err
	}
	next.prune()
	if err = s.write(next); err != nil {
		return err
	}
	s.inner = next
	return nil
}
func (s *hubSnapshot) ensure(id string) conversation {
	if c, ok := s.Conversations[id]; ok {
		return c
	}
	c := conversation{ID: id, Events: []conversationEvent{}}
	s.Conversations[id] = c
	return c
}
func (s *hubState) ensure(id string) error {
	s.mu.Lock()
	_, found := s.inner.Conversations[id]
	s.mu.Unlock()
	if found {
		return nil
	}
	return s.mutate(func(next *hubSnapshot) error { next.ensure(id); return nil })
}
func (s *hubState) cursor(server, id string) uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.inner.Cursors[server][id]
}
func (s *hubState) recordCursor(server, id string, cursor uint64) error {
	if cursor <= s.cursor(server, id) {
		return nil
	}
	return s.mutate(func(next *hubSnapshot) error {
		if next.Cursors[server] == nil {
			next.Cursors[server] = make(map[string]uint64)
		}
		next.Cursors[server][id] = max(next.Cursors[server][id], cursor)
		return nil
	})
}
func (s *hubState) device() string { s.mu.Lock(); defer s.mu.Unlock(); return s.inner.DeviceID }
func (s *hubState) conversation(id string) conversation {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.inner.Conversations[id]
}
func (s *hubState) conversations() []conversation {
	s.mu.Lock()
	defer s.mu.Unlock()
	return sortedValues(s.inner.Conversations)
}
func (s *hubState) task(id string) (task, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.inner.Tasks[id]
	return t, ok
}
func (s *hubState) tasks() []task {
	s.mu.Lock()
	defer s.mu.Unlock()
	return sortedValues(s.inner.Tasks)
}
func (s *hubState) lease(id string) *lease {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, ok := s.inner.Leases[id]
	if !ok {
		return nil
	}
	return &l
}
func (s *hubState) side(id string) (sideTask, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.inner.SideTasks[id]
	return t, ok
}
func (s *hubState) sides() []sideTask {
	s.mu.Lock()
	defer s.mu.Unlock()
	return sortedValues(s.inner.SideTasks)
}
func sortedValues[T any](values map[string]T) []T {
	result := make([]T, 0, len(values))
	for _, key := range slices.Sorted(maps.Keys(values)) {
		result = append(result, values[key])
	}
	return result
}
func pointerValue[T any](ptr *T) (v T) {
	if ptr != nil {
		return *ptr
	}
	return v
}
func data(value any) json.RawMessage { raw, _ := agrippajson.Marshal(value); return raw }
func fields(raw json.RawMessage) map[string]json.RawMessage {
	var dst map[string]json.RawMessage
	_ = json.Unmarshal(raw, &dst)
	return dst
}
func rawString(raw json.RawMessage) string               { var dst string; _ = json.Unmarshal(raw, &dst); return dst }
func stringField(raw json.RawMessage, key string) string { return rawString(fields(raw)[key]) }
func optionalString(raw json.RawMessage) *string {
	var dst *string
	_ = json.Unmarshal(raw, &dst)
	return dst
}
func stringsField(raw json.RawMessage, key string) []string {
	var array []json.RawMessage
	_ = json.Unmarshal(fields(raw)[key], &array)
	result := make([]string, 0, len(array))
	for _, v := range array {
		if s := optionalString(v); s != nil {
			result = append(result, *s)
		}
	}
	return result
}
func sameJSON(left, right json.RawMessage) bool {
	a, e := agrippajson.CanonicalPayload(left)
	b, f := agrippajson.CanonicalPayload(right)
	return e == nil && f == nil && bytes.Equal(a, b)
}
func digest(raw []byte) string { hash := sha256.Sum256(raw); return hex.EncodeToString(hash[:]) }

func terminal(state string) bool {
	return state == "completed" || state == "failed" || state == "cancelled"
}

var taskTransitions = map[string][]string{
	"queued": {"assigned", "cancelled"}, "assigned": {"accepted", "cancelled"}, "accepted": {"running", "cancelled"},
	"running": {"waiting", "completed", "failed", "cancelled"}, "waiting": {"running", "completed", "failed", "cancelled"},
}

func observedAllowed(current, next string) bool {
	if terminal(current) {
		return false
	}
	pending := []string{current}
	seen := make(map[string]bool)
	for len(pending) > 0 {
		first := pending[0]
		pending = pending[1:]
		if first == next {
			return true
		}
		if !seen[first] {
			seen[first] = true
			pending = append(pending, taskTransitions[first]...)
		}
	}
	return false
}
func isTaskEvent(kind string) bool {
	return kind == "task_state" || kind == "task_progress" || kind == "task_result"
}
func outcome(content json.RawMessage) string {
	if string(fields(content)["ok"]) == "false" {
		return "failed"
	}
	return "completed"
}
func (s *hubSnapshot) eventAllowed(e conversationEvent) bool {
	if e.TaskID == nil {
		return !isTaskEvent(e.Kind)
	}
	t, known := s.Tasks[*e.TaskID]
	body := fields(e.Content)
	agent := optionalString(body["agent"])
	if !known {
		return e.Kind == "task_state" && rawString(body["state"]) == "assigned" && pointerValue(agent) != ""
	}
	if t.Conversation != e.Conversation || pointerValue(t.Agent) != e.Source && pointerValue(t.Coordinator) != e.Source {
		return false
	}
	if agent != nil && !samePtr(agent, t.Agent) {
		return false
	}
	if e.Kind == "task_state" {
		return observedAllowed(t.State, rawString(body["state"]))
	}
	if terminal(t.State) {
		if e.Kind == "task_progress" {
			return false
		}
		if e.Kind == "task_result" {
			return t.State == outcome(e.Content) && (t.Result == nil || sameJSON(t.Result, e.Content))
		}
	}
	return true
}
func validEvent(kind string) bool {
	switch kind {
	case "message", "task_state", "task_progress", "task_result", "workspace_update", "side_task_result", "system":
		return true
	}
	return false
}
func compareEvents(a, b conversationEvent) int {
	if n := cmp.Compare(a.Sequence, b.Sequence); n != 0 {
		return n
	}
	if n := cmp.Compare(a.Timestamp, b.Timestamp); n != 0 {
		return n
	}
	return cmp.Compare(a.ID, b.ID)
}
func (s *hubSnapshot) insert(e conversationEvent, watermark uint64, slot int) error {
	if len(data(e)) > maxEvent {
		return admissionError("event byte quota exceeded")
	}
	if len(s.Seen) >= 131072 {
		return admissionError("event identity quota exhausted; admission closed")
	}
	s.Seen[e.ID] = true
	c := s.ensure(e.Conversation)
	c.Sequence = max(c.Sequence, e.Sequence)
	c.Events = append(c.Events, e)
	slices.SortFunc(c.Events, compareEvents)
	s.Conversations[c.ID] = c
	if e.TaskID == nil || !isTaskEvent(e.Kind) {
		return nil
	}
	id := *e.TaskID
	t, exists := s.Tasks[id]
	body := fields(e.Content)
	if !exists {
		t = newTask(id, e.Conversation, rawString(body["agent"]), e.Source, nil)
	}
	switch e.Kind {
	case "task_state":
		t.State = rawString(body["state"])
		if watermark > 0 {
			t.Watermarks[slot] = watermark
		}
	case "task_progress":
		t.Progress = optionalString(body["progress"])
		if t.Progress == nil {
			t.Progress = optionalString(e.Content)
		}
	case "task_result":
		t.State = outcome(e.Content)
		t.Result = e.Content
		t.Error = optionalString(body["error"])
		var artifacts []json.RawMessage
		if json.Unmarshal(body["artifacts"], &artifacts) == nil && artifacts != nil {
			t.Artifacts = artifacts
		}
	}
	if terminal(t.State) {
		t.Cancellation = nil
	}
	var attempts []json.RawMessage
	if json.Unmarshal(body["attempts"], &attempts) == nil && attempts != nil {
		t.Attempts = attempts
	}
	t.Updated = e.Timestamp
	s.Tasks[id] = t
	return nil
}
func (s *hubSnapshot) append(conversationID, source, kind string, content json.RawMessage, taskID, sideID *string) (conversationEvent, error) {
	seq := s.Conversations[conversationID].Sequence
	if seq == math.MaxUint64 {
		return conversationEvent{}, errors.New("conversation sequence exhausted")
	}
	e := conversationEvent{ID: gap.NewID(), Conversation: conversationID, Sequence: seq + 1, Timestamp: nowMS(), Source: source, Kind: kind, Content: content, TaskID: taskID, SideTaskID: sideID}
	if !s.eventAllowed(e) {
		return conversationEvent{}, errors.New("task event violates assignment policy")
	}
	return e, s.insert(e, 0, 0)
}
func (s *hubState) append(conversationID, source, kind string, content any, taskID *string) (event conversationEvent, err error) {
	err = s.mutate(func(next *hubSnapshot) error {
		if taskID != nil {
			if t, ok := next.Tasks[*taskID]; ok && t.Coordinator == nil {
				t.Coordinator = &source
				next.Tasks[*taskID] = t
			}
		}
		var err error
		event, err = next.append(conversationID, source, kind, data(content), taskID, nil)
		return err
	})
	return event, err
}

var discardEvent = errors.New("inapplicable conversation event")

func (s *hubState) apply(event conversationEvent, source string, direct bool) (bool, error) {
	if !validEvent(event.Kind) || event.ID == "" || event.Conversation == "" || event.TaskID != nil && event.Source != source {
		return false, nil
	}
	err := s.mutate(func(next *hubSnapshot) error {
		if next.Seen[event.ID] || !next.eventAllowed(event) {
			return discardEvent
		}
		t, hasTask := next.Tasks[pointerValue(event.TaskID)]
		if direct && (!hasTask || t.Conversation != event.Conversation || pointerValue(t.Agent) != source) {
			return discardEvent
		}
		order, slot := event.Sequence, 0
		if hasTask && pointerValue(t.Agent) != source {
			slot = 1
		}
		if direct {
			slot += 2
		}
		if hasTask && event.Kind == "task_state" && order > 0 && order <= t.Watermarks[slot] {
			return discardEvent
		}
		if direct && order == 0 {
			seq := next.Conversations[event.Conversation].Sequence
			if seq == math.MaxUint64 {
				return discardEvent
			}
			event.Sequence = seq + 1
		}
		return next.insert(event, order, slot)
	})
	var admission admissionError
	if errors.Is(err, discardEvent) || errors.As(err, &admission) {
		return false, nil
	}
	return err == nil, err
}
func newTask(id, conversationID, agent, owner string, request json.RawMessage) task {
	t := task{ID: id, Conversation: conversationID, State: "assigned", Agent: &agent, Request: request, Artifacts: []json.RawMessage{}, Attempts: []json.RawMessage{}, Updated: nowMS()}
	if owner != "" {
		t.Coordinator = &owner
	}
	return t
}
func (s *hubState) assign(id, conversationID, agent, owner string, request json.RawMessage) error {
	return s.mutate(func(next *hubSnapshot) error {
		if _, exists := next.Tasks[id]; exists {
			return errors.New("task identity already exists")
		}
		next.Tasks[id] = newTask(id, conversationID, agent, owner, request)
		next.Leases[id] = lease{Task: id, Owner: owner, Expires: nowMS() + 60000}
		return nil
	})
}
func (s *hubState) renew(id, owner string, release bool) error {
	return s.mutate(func(next *hubSnapshot) error {
		current, ok := next.Leases[id]
		if !ok || current.Owner != owner || !release && current.Expires <= nowMS() {
			return errors.New("task lease unavailable")
		}
		if release {
			delete(next.Leases, id)
			return nil
		}
		current.Expires = nowMS() + 60000
		next.Leases[id] = current
		return nil
	})
}
func (s *hubState) cancel(id string) (result task, err error) {
	err = s.mutate(func(next *hubSnapshot) error {
		t, ok := next.Tasks[id]
		if !ok {
			return errors.New("unknown task")
		}
		result = t
		if terminal(t.State) || t.Cancellation != nil {
			return discardEvent
		}
		if t.Agent == nil {
			return errors.New("task has no assigned agent")
		}
		t.Updated = nowMS()
		t.Cancellation = gap.Pointer(t.Updated)
		next.Tasks[id] = t
		result = t
		return nil
	})
	if errors.Is(err, discardEvent) {
		err = nil
	}
	return result, err
}
func (s *hubState) continueTask(frame gap.Frame, parent, owner string, body, request json.RawMessage) (result continueReceipt, created bool, err error) {
	if frame.From == "" || frame.ID == "" {
		return result, false, errors.New("missing authenticated continuation identity")
	}
	key := digest(data([]string{frame.From, frame.ID}))
	canonical, err := agrippajson.CanonicalPayload(body)
	if err != nil {
		return result, false, err
	}
	bodyDigest := digest(canonical)
	err = s.mutate(func(next *hubSnapshot) error {
		if found, ok := next.Receipts[key]; ok {
			if found.Sender != frame.From || found.Parent != parent || found.Digest != bodyDigest {
				return errors.New("continuation frame identity conflict")
			}
			result = found
			return discardEvent
		}
		t, ok := next.Tasks[parent]
		if !ok {
			return errors.New("parent task not found")
		}
		if t.Agent == nil {
			return errors.New("parent has no assigned agent")
		}
		child := gap.NewID()
		result = continueReceipt{Sender: frame.From, Frame: frame.ID, Parent: parent, Digest: bodyDigest, Task: child, Conversation: t.Conversation, Agent: *t.Agent, Request: request, RequestFrame: gap.NewID()}
		next.Tasks[child] = newTask(child, t.Conversation, *t.Agent, owner, request)
		next.Leases[child] = lease{Task: child, Owner: owner, Expires: nowMS() + 60000}
		next.Receipts[key] = result
		created = true
		return nil
	})
	if errors.Is(err, discardEvent) {
		err = nil
	}
	return result, created, err
}
func (s *hubState) markDispatched(frame gap.Frame) error {
	key := digest(data([]string{frame.From, frame.ID}))
	return s.mutate(func(next *hubSnapshot) error {
		receipt, ok := next.Receipts[key]
		if !ok {
			return errors.New("unknown continuation receipt")
		}
		receipt.Dispatched = true
		next.Receipts[key] = receipt
		return nil
	})
}
func (s *hubState) startSide(id, instruction string) (result sideTask, err error) {
	err = s.mutate(func(next *hubSnapshot) error {
		c := next.Conversations[id]
		var text strings.Builder
		text.WriteString(c.Context)
		for _, event := range c.Events[max(0, len(c.Events)-12):] {
			fmt.Fprintf(&text, "\n%s: %s", event.Source, event.Content)
		}
		context := text.String()
		if len(context) > 8192 {
			end := 8192
			for end > 0 && !utf8.RuneStart(context[end]) {
				end--
			}
			context = context[:end]
		}
		stamp := nowMS()
		result = sideTask{ID: gap.NewID(), Conversation: id, State: "running", Context: context, Instruction: instruction, Messages: []json.RawMessage{}, Conclusions: []string{}, FileChanges: []string{}, Artifacts: []string{}, Unresolved: []string{}, Created: stamp, Updated: stamp}
		next.SideTasks[result.ID] = result
		return nil
	})
	return result, err
}
func (s *hubState) sideMessage(id string, message json.RawMessage) error {
	return s.mutate(func(next *hubSnapshot) error {
		side, ok := next.SideTasks[id]
		if !ok {
			return errors.New("unknown side task")
		}
		if side.State != "running" {
			return errors.New("side task is not running")
		}
		side.Messages = append(side.Messages, message)
		side.Updated = nowMS()
		next.SideTasks[id] = side
		return nil
	})
}
func sideContent(side sideTask) json.RawMessage {
	return data(object{"side_task_id": side.ID, "conclusions": side.Conclusions, "file_changes": side.FileChanges, "artifacts": side.Artifacts, "unresolved": side.Unresolved})
}
func completedSide(side sideTask, source string) (*conversationEvent, error) {
	if side.State == "running" {
		return nil, nil
	}
	if side.State != "completed" {
		return nil, errors.New("side task is not running")
	}
	if side.Result == nil {
		return nil, errors.New("legacy side completion has no publication receipt; explicit recovery required")
	}
	if side.Result.Source != source {
		return nil, errors.New("side result belongs to another publishing identity")
	}
	return side.Result, nil
}
func (s *hubState) compactSide(id, source string, conclusions, files, artifacts, unresolved []string) (result conversationEvent, err error) {
	err = s.mutate(func(next *hubSnapshot) error {
		side, ok := next.SideTasks[id]
		if !ok {
			return errors.New("unknown side task")
		}
		old, err := completedSide(side, source)
		if err != nil {
			return err
		}
		if old != nil {
			result = *old
			return discardEvent
		}
		side.State = "completed"
		side.Conclusions = conclusions
		side.FileChanges = files
		side.Artifacts = artifacts
		side.Unresolved = unresolved
		side.Updated = nowMS()
		result, err = next.append(side.Conversation, source, "side_task_result", sideContent(side), nil, &side.ID)
		if err != nil {
			return err
		}
		side.Result = &result
		next.SideTasks[id] = side
		return nil
	})
	if errors.Is(err, discardEvent) {
		err = nil
	}
	return result, err
}
func (s *hubSnapshot) prune() bool {
	type sized struct {
		id, conversation    string
		sequence, timestamp uint64
		size                int
	}
	var all []sized
	size := 0
	changed := false
	for id, c := range s.Conversations {
		cost := make([]int, len(c.Events))
		total := 0
		for i, e := range c.Events {
			cost[i] = len(data(e))
			total += cost[i]
		}
		start := 0
		for len(c.Events)-start > 512 || total > 1024*1024 {
			total -= cost[start]
			start++
		}
		for i, e := range c.Events[start:] {
			all = append(all, sized{e.ID, id, e.Sequence, e.Timestamp, cost[start+i]})
		}
		size += total
		if start > 0 {
			changed = true
			c.Events = slices.Clone(c.Events[start:])
			s.Conversations[id] = c
		}
	}
	slices.SortFunc(all, func(a, b sized) int {
		if n := cmp.Compare(a.timestamp, b.timestamp); n != 0 {
			return n
		}
		if n := cmp.Compare(a.sequence, b.sequence); n != 0 {
			return n
		}
		if n := cmp.Compare(a.id, b.id); n != 0 {
			return n
		}
		return cmp.Compare(a.conversation, b.conversation)
	})
	removed := make(map[[2]string]bool)
	for i := 0; len(all)-i > 8192 || size > 8*1024*1024; i++ {
		r := all[i]
		removed[[2]string{r.conversation, r.id}] = true
		size -= r.size
	}
	if len(removed) > 0 {
		changed = true
		for id, c := range s.Conversations {
			c.Events = slices.DeleteFunc(c.Events, func(e conversationEvent) bool { return removed[[2]string{id, e.ID}] })
			s.Conversations[id] = c
		}
	}
	for id, side := range s.SideTasks {
		if len(side.Messages) > 128 {
			changed = true
			side.Messages = slices.Clone(side.Messages[len(side.Messages)-128:])
			s.SideTasks[id] = side
		}
	}
	return changed
}
func (s *hubSnapshot) validate() error {
	if len(s.Conversations) > 1024 || len(s.Tasks) > 4096 || len(s.Leases) > 4096 || len(s.SideTasks) > 256 || len(s.Receipts) > 4096 || len(s.Seen) > 131072 {
		return admissionError("Hub identity quota exhausted")
	}
	cursorCount := 0
	for _, cursors := range s.Cursors {
		cursorCount += len(cursors)
	}
	if cursorCount > 4096 || len(s.Cursors) > 4096 {
		return admissionError("relay cursor quota exhausted")
	}
	for id, c := range s.Conversations {
		if id != c.ID || len(c.Context) > maxRecord {
			return admissionError("invalid/oversize conversation")
		}
		for _, e := range c.Events {
			if e.Conversation != id || e.ID == "" || !validEvent(e.Kind) || len(data(e)) > maxEvent {
				return admissionError("invalid/oversize retained event")
			}
		}
	}
	for id, t := range s.Tasks {
		if id != t.ID || len(t.Artifacts) > 128 || len(t.Attempts) > 128 || terminal(t.State) && t.Cancellation != nil || len(data(t)) > maxRecord {
			return admissionError("invalid/oversize task record")
		}
	}
	for _, side := range s.SideTasks {
		if len(side.Conclusions) > 128 || len(side.FileChanges) > 128 || len(side.Artifacts) > 128 || len(side.Unresolved) > 128 || len(data(side)) > maxRecord {
			return admissionError("side-task record quota exceeded")
		}
		if e := side.Result; e != nil && (side.State != "completed" || e.Kind != "side_task_result" || e.Conversation != side.Conversation || pointerValue(e.SideTaskID) != side.ID || e.TaskID != nil || e.Source == "" || e.ID == "" || e.Sequence == 0 || !s.Seen[e.ID] || !sameJSON(e.Content, sideContent(side)) || len(data(e)) > maxEvent) {
			return admissionError("invalid/oversize side-result publication receipt")
		}
	}
	for _, receipt := range s.Receipts {
		if _, ok := s.Tasks[receipt.Task]; !ok || len(data(receipt)) > maxRecord {
			return admissionError("invalid/oversize continuation receipt")
		}
	}
	return nil
}
