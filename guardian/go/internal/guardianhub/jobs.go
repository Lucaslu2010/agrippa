package guardianhub

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"agrippa/internal/gap"
)

type jobID struct{ server, peer, id string }
type jobResult struct {
	origin                jobID
	request               gap.Frame
	publication, response *gap.Frame
	size                  int
}

func deferred(kind gap.Kind) bool {
	switch kind {
	case gap.ArtifactRequest, gap.SyncWorkspace, gap.SideTaskStart, gap.SideTaskMessage, gap.SideTaskStop:
		return true
	}
	return false
}
func sideJob(kind gap.Kind) bool {
	return kind == gap.SideTaskStart || kind == gap.SideTaskMessage || kind == gap.SideTaskStop
}
func jobReply(kind gap.Kind) gap.Kind {
	switch kind {
	case gap.ArtifactRequest:
		return gap.ArtifactChunk
	case gap.SyncWorkspace:
		return gap.SyncWorkspace
	default:
		return gap.SideTaskResult
	}
}
func (h *hub) admitJob(server string, envelope gap.Envelope, body json.RawMessage) error {
	if envelope.RelayCursor != nil {
		return persistenceFailure{errors.New("deferred delivery unexpectedly has an archive cursor")}
	}
	f := envelope.Frame
	origin := jobID{server, f.From, f.ID}
	h.jobsMu.Lock()
	if _, active := h.jobs[origin]; active {
		h.jobsMu.Unlock()
		return nil
	}
	for _, result := range h.completed {
		if result.origin == origin {
			h.jobsMu.Unlock()
			_ = h.complete(result)
			return nil
		}
	}
	busy := len(h.jobs) >= 8
	if sideJob(f.Kind) {
		for _, side := range h.jobs {
			if side {
				busy = true
				break
			}
		}
	}
	if busy {
		h.jobsMu.Unlock()
		_ = h.reply(f, jobReply(f.Kind), object{"error": "Hub background work busy; retry later"}, server)
		return h.ack(f, server)
	}
	h.jobs[origin] = sideJob(f.Kind)
	h.jobsWG.Add(1)
	h.jobsMu.Unlock()
	go func() {
		defer h.jobsWG.Done()
		result, publication, err := h.background(f, body)
		var storage persistenceFailure
		if errors.As(err, &storage) {
			h.fail(storage)
			return
		}
		if err != nil {
			result = object{"error": err.Error()}
		}
		var publish *gap.Frame
		if publication != nil {
			event, err := h.eventFrame(*publication)
			if err == nil {
				publish = &event
			} else {
				result = object{"error": err.Error()}
			}
		}
		var response *gap.Frame
		reply, err := f.Reply(h.id, jobReply(f.Kind), result, h.key)
		if err != nil {
			reply, err = f.Reply(h.id, jobReply(f.Kind), object{"error": "background response exceeds frame or identity limits"}, h.key)
		}
		if err == nil {
			response = &reply
		} else {
			fmt.Fprintln(h.log, "[hub] background response cannot fit authenticated routing metadata")
		}
		size := len(data(f)) + len(data(response)) + len(data(publish)) + len(server) + len(f.From) + len(f.ID)
		finished := jobResult{origin: origin, request: f, publication: publish, response: response, size: size}
		// Keep the request active through publication, reply, and ACK. A replay
		// cannot start a second copy while its original response is being sent.
		if h.complete(finished) != nil {
			fmt.Fprintln(h.log, "[hub] deferred completion delivery failed")
		}
		h.jobsMu.Lock()
		defer h.jobsMu.Unlock()
		delete(h.jobs, origin)
		const cacheBound = 4 * 1024 * 1024
		for len(h.completed) > 0 && (len(h.completed) >= 128 || h.completedBytes+size > cacheBound) {
			h.completedBytes -= h.completed[0].size
			h.completed[0] = jobResult{}
			h.completed = h.completed[1:]
		}
		if size <= cacheBound {
			h.completed = append(h.completed, finished)
			h.completedBytes += size
		}
	}()
	return nil
}
func (h *hub) complete(job jobResult) error {
	if job.publication != nil {
		if err := h.send(*job.publication, job.origin.server); err != nil {
			return err
		}
	}
	if job.response != nil {
		if err := h.send(*job.response, job.origin.server); err != nil {
			return err
		}
	}
	return h.ack(job.request, job.origin.server)
}
func (h *hub) request(to string, kind gap.Kind, body any, taskID *string) (json.RawMessage, error) {
	draft := gap.NewDraft(h.id, to, kind, body)
	draft.TaskID = taskID
	frame, err := draft.Seal(h.key)
	if err != nil {
		return nil, err
	}
	entry, err := h.replies.register(frame, 120*time.Second)
	if err != nil {
		return nil, err
	}
	defer h.replies.drop(frame.ID)
	if err = h.send(frame, ""); err != nil {
		return nil, err
	}
	reply, err := entry.receive(h.ctx)
	if err != nil {
		return nil, err
	}
	if message := optionalString(fields(reply)["error"]); message != nil {
		return nil, fmt.Errorf("workspace request failed: %s", *message)
	}
	return reply, nil
}

const sidePrompt = "You are a lightweight local side agent. Work only on this side task and do not discuss unrelated conversation state."

func (h *hub) background(frame gap.Frame, body json.RawMessage) (any, *conversationEvent, error) {
	payload := fields(body)
	switch frame.Kind {
	case gap.ArtifactRequest:
		id := frame.TaskID
		if id == nil {
			id = optionalString(payload["task_id"])
		}
		target := optionalString(payload["device_id"])
		if target == nil && id != nil {
			if task, ok := h.state.task(*id); ok {
				target = task.Agent
			}
		}
		if target == nil {
			return nil, nil, errors.New("artifact request requires task_id or device_id")
		}
		value, err := h.request(*target, gap.ArtifactRequest, body, id)
		return value, nil, err
	case gap.SyncWorkspace:
		value, err := h.transferWorkspace(body)
		return value, nil, err
	case gap.SideTaskStart:
		if frame.ConversationID == nil {
			return nil, nil, errors.New("side task requires conversation_id")
		}
		instruction := optionalString(payload["instruction"])
		if instruction == nil {
			return nil, nil, errors.New("side task requires instruction")
		}
		side, err := h.state.startSide(*frame.ConversationID, *instruction)
		if err != nil {
			return nil, nil, err
		}
		if err = h.state.sideMessage(side.ID, data(object{"role": "user", "content": side.Instruction})); err != nil {
			return nil, nil, err
		}
		answer, _, err := h.brain.chat(h.ctx, sidePrompt, fmt.Sprintf("Inherited context:\n%s\n\nSide-task instruction: %s", side.Context, side.Instruction))
		if err != nil {
			return nil, nil, err
		}
		if err = h.state.sideMessage(side.ID, data(object{"role": "assistant", "content": answer})); err != nil {
			return nil, nil, err
		}
		return object{"side_task_id": side.ID, "state": side.State, "inherited_context": side.Context, "response": answer}, nil, nil
	case gap.SideTaskMessage:
		id := optionalString(payload["side_task_id"])
		if id == nil {
			return nil, nil, errors.New("side task message requires side_task_id")
		}
		message := payload["message"]
		if message == nil {
			return nil, nil, errors.New("side task message requires message")
		}
		if err := h.state.sideMessage(*id, message); err != nil {
			return nil, nil, err
		}
		side, ok := h.state.side(*id)
		if !ok {
			return nil, nil, errors.New("side task not found")
		}
		answer, _, err := h.brain.chat(h.ctx, sidePrompt, fmt.Sprintf("Inherited context:\n%s\n\nSide-task instruction: %s\n\nNew side-task message: %s", side.Context, side.Instruction, message))
		if err != nil {
			return nil, nil, err
		}
		if err = h.state.sideMessage(*id, data(object{"role": "assistant", "content": answer})); err != nil {
			return nil, nil, err
		}
		return object{"side_task_id": *id, "accepted": true, "response": answer}, nil, nil
	case gap.SideTaskStop:
		id := optionalString(payload["side_task_id"])
		if id == nil {
			return nil, nil, errors.New("side task stop requires side_task_id")
		}
		side, ok := h.state.side(*id)
		if !ok {
			return nil, nil, errors.New("unknown side task")
		}
		if event, err := completedSide(side, h.id); event != nil || err != nil {
			return event, event, err
		}
		conclusions, files, artifacts, unresolved := stringsField(body, "conclusions"), stringsField(body, "file_changes"), stringsField(body, "artifacts"), stringsField(body, "unresolved")
		if len(conclusions)+len(files)+len(artifacts)+len(unresolved) == 0 {
			prompt := fmt.Sprintf("Instruction: %s\nSide-task messages: %s\nReturn JSON with arrays: conclusions, file_changes, artifacts, unresolved.", side.Instruction, data(side.Messages))
			answer, _, err := h.brain.chat(h.ctx, "Compact only this side task's work. Do not summarize inherited context.", prompt)
			if err != nil {
				return nil, nil, err
			}
			raw := json.RawMessage(answer)
			if !json.Valid(raw) {
				a, b := strings.IndexByte(answer, '{'), strings.LastIndexByte(answer, '}')
				if a < 0 || b < a || !json.Valid([]byte(answer[a:b+1])) {
					return nil, nil, errors.New("invalid side summary JSON")
				}
				raw = json.RawMessage(answer[a : b+1])
			}
			conclusions, files, artifacts, unresolved = stringsField(raw, "conclusions"), stringsField(raw, "file_changes"), stringsField(raw, "artifacts"), stringsField(raw, "unresolved")
		}
		event, err := h.state.compactSide(*id, h.id, conclusions, files, artifacts, unresolved)
		if err != nil {
			return nil, nil, err
		}
		return event, &event, nil
	}
	return nil, nil, errors.New("unknown background request")
}

type workspaceFile struct {
	Path   string `json:"path"`
	Size   uint64 `json:"size"`
	Digest string `json:"sha256"`
}
type workspaceManifest struct {
	ID      string          `json:"workspace_id"`
	Files   []workspaceFile `json:"files"`
	Deleted []string        `json:"deleted_paths"`
}
type workspaceChunk struct {
	ID        string `json:"workspace_id"`
	Path      string `json:"path"`
	Digest    string `json:"content_sha256"`
	ChunkHash string `json:"chunk_sha256"`
	Offset    uint64 `json:"offset"`
	Size      uint64 `json:"total_size"`
	Data      string `json:"data_base64"`
}
type workspaceReceipt struct {
	ID        string `json:"workspace_id"`
	Path      string `json:"path"`
	Size      uint64 `json:"total_size"`
	Digest    string `json:"content_sha256"`
	Committed *bool  `json:"committed"`
}

func (h *hub) transferWorkspace(body json.RawMessage) (object, error) {
	payload := fields(body)
	source, target, project, id := optionalString(payload["source_device"]), optionalString(payload["target_device"]), optionalString(payload["project"]), optionalString(payload["workspace_id"])
	if source == nil || target == nil || project == nil || id == nil {
		return nil, errors.New("workspace sync requires source_device, target_device, project and workspace_id")
	}
	raw, err := h.request(*source, gap.WorkspaceManifest, object{"workspace_id": *id, "project": *project}, nil)
	if err != nil {
		return nil, err
	}
	var manifest workspaceManifest
	if json.Unmarshal(raw, &manifest) != nil || manifest.Files == nil {
		return nil, errors.New("source returned invalid workspace manifest")
	}
	if manifest.ID != *id {
		return nil, errors.New("source returned a different workspace manifest")
	}
	bases := fields(payload["base_hashes"])
	var size uint64
	for _, file := range manifest.Files {
		count, err := h.transferWorkspaceFile(*source, *target, *project, *id, file, optionalString(bases[file.Path]))
		if err != nil {
			return nil, err
		}
		if next := size + count; next >= size {
			size = next
		} else {
			size = ^uint64(0)
		}
	}
	for _, path := range manifest.Deleted {
		if _, err = h.request(*target, gap.WorkspaceApplied, object{"project": *project, "deleted_path": path, "expected_base_hash": optionalString(bases[path])}, nil); err != nil {
			return nil, err
		}
	}
	return object{"workspace_id": *id, "source_device": *source, "target_device": *target, "files": len(manifest.Files), "bytes": size, "deleted": len(manifest.Deleted)}, nil
}
func (h *hub) transferWorkspaceFile(source, target, project, id string, file workspaceFile, base *string) (uint64, error) {
	var offset uint64
	for {
		raw, err := h.request(source, gap.WorkspaceRequest, object{"workspace_id": id, "project": project, "path": file.Path, "offset": offset, "chunk_size": 1024 * 1024}, nil)
		if err != nil {
			return 0, err
		}
		var chunk workspaceChunk
		if json.Unmarshal(raw, &chunk) != nil {
			return 0, errors.New("source returned invalid workspace chunk")
		}
		decoded, err := base64.StdEncoding.Strict().DecodeString(chunk.Data)
		if err != nil || base64.StdEncoding.EncodeToString(decoded) != chunk.Data {
			return 0, errors.New("invalid workspace chunk encoding")
		}
		next := chunk.Offset + uint64(len(decoded))
		if chunk.Offset != offset || next < offset || next > file.Size || file.Size > 0 && next == offset {
			return 0, errors.New("source returned non-advancing workspace chunk")
		}
		if chunk.ID != id || chunk.Path != file.Path || chunk.Size != file.Size || chunk.Digest != file.Digest || chunk.ChunkHash != digest(decoded) || file.Size == 0 && chunk.ChunkHash != chunk.Digest {
			return 0, errors.New("source returned invalid or changed workspace chunk")
		}
		raw, err = h.request(target, gap.WorkspaceApplied, object{"project": project, "chunk": chunk, "expected_base_hash": base}, nil)
		if err != nil {
			return 0, err
		}
		var receipt workspaceReceipt
		if json.Unmarshal(raw, &receipt) != nil || receipt.Committed == nil {
			return 0, errors.New("target did not confirm workspace application; upgrade the target agent")
		}
		if receipt.ID != id || receipt.Path != file.Path || receipt.Size != file.Size || receipt.Digest != file.Digest {
			return 0, errors.New("target workspace receipt does not match manifest")
		}
		offset = next
		if *receipt.Committed {
			return offset, nil
		}
		if offset == file.Size {
			return 0, errors.New("target staged but did not commit workspace file")
		}
	}
}
