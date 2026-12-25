package worker

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"reflect"
	"slices"
	"sync"
	"time"

	"agrippa/internal/gap"
)

const (
	maxTasks       = 4096
	maxSnapshot    = 32 * 1024 * 1024
	maxTask        = 1024 * 1024
	maxArtifacts   = 128
	maxAttempts    = 128
	maxObjectBytes = 64 * 1024 * 1024
	maxTaskBytes   = 256 * 1024 * 1024
	maxDiskBytes   = 1024 * 1024 * 1024
	maxDiskObjects = 4096
)

type attempt struct {
	ID        string  `json:"attempt_id"`
	Started   int64   `json:"started_at_ms"`
	Finished  *int64  `json:"finished_at_ms,omitempty"`
	Tool      *string `json:"tool,omitempty"`
	SessionID *string `json:"session_id,omitempty"`
	Outcome   *string `json:"outcome,omitempty"`
}

type artifact struct {
	ID           string  `json:"artifact_id"`
	Name         string  `json:"name"`
	MediaType    string  `json:"media_type"`
	Size         uint64  `json:"size"`
	SHA256       string  `json:"sha256"`
	TaskID       *string `json:"task_id,omitempty"`
	WorkspaceID  *string `json:"workspace_id,omitempty"`
	RelativePath *string `json:"relative_path,omitempty"`
}

type task struct {
	ID                    string          `json:"task_id"`
	ConversationID        string          `json:"conversation_id"`
	RequestID             string          `json:"request_frame_id"`
	Requester             string          `json:"requester"`
	State                 string          `json:"state"`
	Request               json.RawMessage `json:"request"`
	Project               *string         `json:"project_identity,omitempty"`
	Tool                  *string         `json:"execution_tool,omitempty"`
	SessionID             *string         `json:"session_id,omitempty"`
	WorkspaceID           *string         `json:"workspace_id,omitempty"`
	Progress              *string         `json:"latest_progress,omitempty"`
	Artifacts             []artifact      `json:"artifacts"`
	CapturedArtifactBytes uint64          `json:"captured_artifact_bytes"`
	CapturedArtifactCount uint64          `json:"captured_artifact_count"`
	Attempts              []attempt       `json:"attempts"`
	Result                json.RawMessage `json:"result"`
	Error                 *string         `json:"error"`
	Created               int64           `json:"created_at_ms"`
	Updated               int64           `json:"updated_at_ms"`
}

func (t task) terminal() bool {
	return t.State == "completed" || t.State == "failed" || t.State == "cancelled"
}

func (t task) response(duplicate bool) map[string]any {
	reply := map[string]any{
		"task_id": t.ID, "state": t.State, "result": t.Result, "error": t.Error,
		"artifacts": t.Artifacts, "attempts": t.Attempts,
	}
	if duplicate {
		reply["duplicate"] = true
	} else {
		reply["conversation_id"] = t.ConversationID
		reply["updated_at_ms"] = t.Updated
	}
	return reply
}

type taskStore struct {
	mu    sync.Mutex
	path  string
	tasks map[string]task
}

func openTaskStore(path string) (*taskStore, error) {
	s := &taskStore{path: path, tasks: make(map[string]task)}
	raw, err := gap.ReadPrivate(path, maxSnapshot)
	if os.IsNotExist(err) {
		return s, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(raw, &s.tasks); err != nil || s.tasks == nil {
		return nil, errors.New("invalid private task snapshot; preserve and repair explicitly")
	}
	changed := false
	for id, t := range s.tasks {
		var captured uint64
		var count uint64
		for _, a := range t.Artifacts {
			if a.RelativePath != nil {
				if a.Size > maxTaskBytes-captured {
					return nil, errors.New("artifact accounting exceeds quota")
				}
				captured += a.Size
				count++
			}
		}
		t.CapturedArtifactBytes = max(t.CapturedArtifactBytes, captured)
		t.CapturedArtifactCount = max(t.CapturedArtifactCount, count)
		switch t.State {
		case "completed", "failed", "cancelled":
		case "queued", "assigned", "accepted", "running", "waiting":
			changed = true
			t.State = "failed"
			t.Error = gap.Pointer("agent restarted while execution was in progress; task was not rerun automatically")
			t.Updated = time.Now().UnixMilli()
			for i := range t.Attempts {
				if t.Attempts[i].Finished == nil {
					t.Attempts[i].Finished = gap.Pointer(t.Updated)
					t.Attempts[i].Outcome = gap.Pointer("agent_restart_recovery_failure")
				}
			}
		default:
			return nil, errors.New("invalid durable task state")
		}
		s.tasks[id] = t
	}
	if err := s.validate(); err != nil {
		return nil, err
	}
	if changed {
		if err := s.flush(); err != nil {
			return nil, err
		}
	}
	return s, nil
}

func (s *taskStore) validate() error {
	if len(s.tasks) > maxTasks {
		return errors.New("task identity quota exhausted")
	}
	frames := make(map[string]struct{}, len(s.tasks))
	var chargedBytes, chargedCount uint64
	for id, task := range s.tasks {
		if task.ID != id || task.RequestID == "" || task.ConversationID == "" || task.Requester == "" || !json.Valid(task.Request) {
			return errors.New("invalid durable task identity")
		}
		if _, found := frames[task.RequestID]; found {
			return errors.New("duplicate frame identities in durable task store")
		}
		frames[task.RequestID] = struct{}{}
		if len(task.Attempts) > maxAttempts || len(task.Artifacts) > maxArtifacts || task.CapturedArtifactCount > maxArtifacts ||
			task.CapturedArtifactBytes > maxTaskBytes {
			return errors.New("task record exceeds bounded retention quotas")
		}
		chargedBytes += task.CapturedArtifactBytes
		chargedCount += task.CapturedArtifactCount
		if chargedBytes > maxDiskBytes || chargedCount > maxDiskObjects {
			return errors.New("artifact inventory quota exhausted")
		}
		data, err := json.Marshal(task)
		if err != nil {
			return err
		}
		if len(data) > maxTask {
			return errors.New("task record byte quota exhausted")
		}
	}
	return nil
}

func (s *taskStore) flush() error {
	if err := s.validate(); err != nil {
		return err
	}
	raw, err := json.Marshal(s.tasks)
	if err != nil {
		return err
	}
	if len(raw) > maxSnapshot {
		return errors.New("task snapshot byte quota exhausted")
	}
	return gap.WritePrivateAtomic(s.path, raw)
}

func (s *taskStore) store(t task) error {
	previous, existed := s.tasks[t.ID]
	s.tasks[t.ID] = t
	if err := s.flush(); err != nil {
		if existed {
			s.tasks[t.ID] = previous
		} else {
			delete(s.tasks, t.ID)
		}
		return err
	}
	return nil
}

func (s *taskStore) existing(frame gap.Frame, raw json.RawMessage) (*task, error) {
	for _, other := range s.tasks {
		if other.RequestID == frame.ID && other.ID != *frame.TaskID {
			return nil, errors.New("request frame id was already used for a different task")
		}
	}
	if t, exists := s.tasks[*frame.TaskID]; exists {
		if t.RequestID != frame.ID || t.Requester != frame.From || t.ConversationID != *frame.ConversationID ||
			!equalJSON(t.Request, raw) {
			return nil, errors.New("task id conflicts with its persisted request")
		}
		return &t, nil
	}
	if len(s.tasks) == maxTasks {
		return nil, errors.New("task identity quota exhausted; admission closed")
	}
	return nil, nil
}

func equalJSON(a, b json.RawMessage) bool {
	decode := func(raw []byte) any {
		var result any
		d := json.NewDecoder(bytes.NewReader(raw))
		d.UseNumber()
		_ = d.Decode(&result)
		return result
	}
	return reflect.DeepEqual(decode(a), decode(b))
}

func newTask(request gap.Frame, raw json.RawMessage, body requestBody) task {
	now := time.Now().UnixMilli()
	t := task{ID: *request.TaskID, ConversationID: *request.ConversationID, RequestID: request.ID, Requester: request.From,
		Created: now, Updated: now, Request: raw, State: "running", Project: body.Project, Tool: body.Tool,
		SessionID: body.SessionID, WorkspaceID: body.WorkspaceID, Progress: gap.Pointer("execution started"),
		Artifacts: []artifact{}, Attempts: []attempt{{ID: gap.NewID(), Started: now, Tool: body.Tool, SessionID: body.SessionID}}}
	return t
}

func (t *task) finish(state string, result map[string]any, err error) {
	t.State = state
	t.Progress = gap.Pointer(state)
	t.Updated = time.Now().UnixMilli()
	if err != nil {
		t.Error = gap.Pointer(err.Error())
	}
	if result != nil {
		if session, ok := result["session"].(string); ok && session != "" {
			t.SessionID = gap.Pointer(session)
		}
		t.Result, _ = json.Marshal(result)
	}
	t.Attempts = slices.Clone(t.Attempts)
	for i := range t.Attempts {
		a := &t.Attempts[i]
		if a.Finished == nil {
			a.Finished = gap.Pointer(t.Updated)
			a.Outcome = gap.Pointer(state)
			a.SessionID = t.SessionID
		}
	}
}

func (s *taskStore) complete(id string, result map[string]any, failure error) (*task, error) {
	t, ok := s.tasks[id]
	if !ok {
		return nil, fmt.Errorf("unknown task %q", id)
	}
	if t.terminal() {
		return nil, nil
	}
	state := "completed"
	if failure != nil {
		state = "failed"
	}
	t.finish(state, result, failure)
	if err := s.store(t); err != nil {
		return nil, err
	}
	return &t, nil
}
