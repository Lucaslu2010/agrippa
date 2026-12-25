package worker

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode"

	"agrippa/internal/gap"
)

const taskTimeout = 10 * time.Minute
const maxActiveTasks = 8

type requestBody struct {
	TaskID       *string  `json:"task_id"`
	Project      *string  `json:"project"`
	Prompt       *string  `json:"prompt"`
	Tool         *string  `json:"tool"`
	SessionID    *string  `json:"session"`
	Terminal     *string  `json:"terminal"`
	WorkspaceID  *string  `json:"workspace_id"`
	ArtifactID   *string  `json:"artifact_id"`
	ArtifactPath []string `json:"artifact_paths"`
	Path         *string  `json:"path"`
	DeletedPath  *string  `json:"deleted_path"`
	ExpectedBase *string  `json:"expected_base_hash"`
	Offset       uint64   `json:"offset"`
	ChunkSize    *uint64  `json:"chunk_size"`
	Chunk        *chunk   `json:"chunk"`
}

type agent struct {
	id, home   string
	key        gap.Key
	servers    []string
	tasks      *taskStore
	slots      chan struct{}
	cancel     map[string]context.CancelFunc
	projects   []project
	projectsMu sync.RWMutex
}

func Main(ctx context.Context) error {
	passphrase, ok := os.LookupEnv("GUARDIAN_KEY")
	if !ok {
		return errors.New("GUARDIAN_KEY (shared passphrase) must be set")
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	id, found := os.LookupEnv("GUARDIAN_ID")
	if !found {
		id, err = persistentID(home)
		if err != nil {
			return err
		}
	}
	state, found := os.LookupEnv("GUARDIAN_AGENT_STATE")
	if !found {
		state = filepath.Join(home, ".guardian", "agent-tasks.json")
	}
	tasks, err := openTaskStore(state)
	if err != nil {
		return err
	}
	a := &agent{
		id: id, home: home, key: gap.DeriveKey(passphrase), servers: gap.ServersFromEnv(), tasks: tasks,
		slots: make(chan struct{}, maxActiveTasks), cancel: make(map[string]context.CancelFunc), projects: index(home, id),
	}
	fmt.Printf("[%s] indexed %d projects\n", a.id, len(a.projects))
	events := make(chan int, 1)
	go a.reindex(ctx, events)
	backoff := time.Second
	for ctx.Err() == nil {
		conn, server, err := gap.ConnectBest(ctx, a.servers, id, a.key, []string{"exec", "index"})
		if err != nil {
			fmt.Fprintf(os.Stderr, "[%s] no server (%v); retry in %s\n", id, err, backoff)
			if !sleep(ctx, backoff) {
				break
			}
			backoff = min(30*time.Second, backoff*2)
			continue
		}
		backoff = time.Second
		fmt.Printf("[%s] connected to %s\n", id, server)
		a.serve(ctx, conn, events)
		conn.Close()
		if ctx.Err() == nil {
			fmt.Fprintf(os.Stderr, "[%s] lost %s, reselecting\n", id, server)
		}
	}
	return nil
}

func (a *agent) reindex(ctx context.Context, events chan<- int) {
	for sleep(ctx, time.Minute) {
		a.projectsMu.RLock()
		projects := a.projects
		a.projectsMu.RUnlock()
		summaries := loadSummaries(a.home)
		attempts := 0
		for _, p := range projects {
			if p.Summary != "" || !p.Exists {
				continue
			}
			attempts++
			summaryCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
			cmd := toolCommand(summaryCtx, p.Path, "claude", "-p", "In one sentence under 15 words, what does this project do? Reply with only the sentence.", "--output-format", "json")
			output, err := cmd.Output()
			cancel()
			var answer claudeAnswer
			if err == nil && json.Unmarshal(output, &answer) == nil && !answer.IsError && strings.TrimSpace(answer.Result) != "" {
				summaries[p.Path] = strings.TrimSpace(answer.Result)
				data, _ := json.MarshalIndent(summaries, "", "  ")
				_ = gap.WritePrivateAtomic(filepath.Join(a.home, ".guardian", "summaries.json"), data)
			}
			if attempts == 2 {
				break
			}
		}
		newProjects := index(a.home, a.id)
		a.projectsMu.Lock()
		a.projects = newProjects
		a.projectsMu.Unlock()
		if len(projects) != len(newProjects) {
			select {
			case events <- len(newProjects):
			default:
			}
		}
	}
}

func (a *agent) serve(ctx context.Context, conn *gap.Conn, events <-chan int) {
	connection, closeConnection := context.WithCancel(ctx)
	defer closeConnection()
	defer conn.Close()
	go func() {
		for {
			select {
			case <-connection.Done():
				return
			case n := <-events:
				out, cancel := context.WithTimeout(connection, 10*time.Second)
				_ = conn.Send(out, "all", gap.Event, map[string]any{"event": "index_changed", "count": n})
				cancel()
			}
		}
	}()
	for {
		message, raw, err := conn.Receive(connection)
		if err != nil {
			// A rejected or invalid peer message does not terminate the
			// already-authenticated WebSocket.
			if message.Frame.ID != "" || strings.HasPrefix(err.Error(), "relay rejected delivery:") {
				continue
			}
			return
		}
		frame := message.Frame
		var body requestBody
		_ = json.Unmarshal(raw, &body)
		if a.handle(ctx, conn, frame, raw, body) && frame.Kind != gap.DeliveryAck {
			out, cancel := context.WithTimeout(ctx, 10*time.Second)
			_ = conn.Acknowledge(out, frame)
			cancel()
		}
	}
}

func send(ctx context.Context, conn *gap.Conn, frame gap.Frame, kind gap.Kind, body any) {
	out, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	_ = conn.Reply(out, frame, kind, body)
}

func (a *agent) handle(ctx context.Context, conn *gap.Conn, f gap.Frame, raw json.RawMessage, body requestBody) bool {
	switch f.Kind {
	case gap.Ask:
		a.projectsMu.RLock()
		projects := a.projects
		a.projectsMu.RUnlock()
		send(ctx, conn, f, gap.Answer, map[string]any{"projects": projects, "terminals": sessions(ctx)})
	case gap.TaskSend:
		return a.admit(ctx, conn, f, raw, body)
	case gap.TaskCancel, gap.TaskStatus:
		return a.taskStatus(ctx, conn, f, body)
	case gap.WorkspaceManifest, gap.WorkspaceRequest, gap.WorkspaceApplied, gap.ArtifactRequest:
		kind, response, err := a.workspace(f, raw, body)
		if err != nil {
			response = map[string]string{"error": err.Error()}
		}
		send(ctx, conn, f, kind, response)
	}
	return true
}

func (a *agent) admit(ctx context.Context, conn *gap.Conn, f gap.Frame, raw json.RawMessage, body requestBody) bool {
	if f.TaskID == nil || f.ConversationID == nil || *f.TaskID == "" || *f.ConversationID == "" {
		send(ctx, conn, f, gap.TaskStatus, map[string]any{"error": "TaskSend requires authenticated task_id and conversation_id"})
		return true
	}
	a.tasks.mu.Lock()
	prior, err := a.tasks.existing(f, raw)
	if err != nil || prior != nil {
		a.tasks.mu.Unlock()
		if err != nil {
			send(ctx, conn, f, gap.TaskStatus, map[string]any{"task_id": f.TaskID, "error": err.Error(), "conflict": true})
		} else {
			kind := gap.TaskStatus
			if prior.terminal() {
				kind = gap.TaskResult
			}
			send(ctx, conn, f, kind, prior.response(true))
		}
		return true
	}
	select {
	case a.slots <- struct{}{}:
	default:
		a.tasks.mu.Unlock()
		send(ctx, conn, f, gap.TaskStatus, map[string]any{"task_id": f.TaskID, "error": "agent task capacity exhausted; durable request was not accepted", "retryable": true})
		return false
	}
	t := newTask(f, raw, body)
	err = a.tasks.store(t)
	execution, cancel := context.WithCancel(ctx)
	if err == nil {
		a.cancel[t.ID] = cancel
	}
	a.tasks.mu.Unlock()
	if err != nil {
		cancel()
		<-a.slots
		fmt.Fprintf(os.Stderr, "[%s] persist task: %v\n", a.id, err)
		return false
	}
	go a.execute(execution, cancel, conn, f, body)
	return true
}

func (a *agent) taskStatus(ctx context.Context, conn *gap.Conn, f gap.Frame, body requestBody) bool {
	id := f.TaskID
	if id == nil {
		id = body.TaskID
	}
	if id == nil || strings.TrimSpace(*id) == "" {
		message := "task not found"
		if f.Kind == gap.TaskCancel {
			message = "TaskCancel requires a nonempty task_id"
		}
		send(ctx, conn, f, gap.TaskStatus, map[string]any{"error": message})
		return true
	}
	a.tasks.mu.Lock()
	task, present := a.tasks.tasks[*id]
	var err error
	if present && f.Kind == gap.TaskCancel && !task.terminal() {
		task.finish("cancelled", nil, nil)
		err = a.tasks.store(task)
		if err == nil && a.cancel[task.ID] != nil {
			a.cancel[task.ID]()
		}
	}
	a.tasks.mu.Unlock()
	switch {
	case err != nil:
		send(ctx, conn, f, gap.TaskStatus, map[string]any{"task_id": id, "error": "could not persist task cancellation", "retryable": true})
		return false
	case !present:
		send(ctx, conn, f, gap.TaskStatus, map[string]any{"task_id": id, "error": "task not found"})
	case f.Kind == gap.TaskCancel:
		send(ctx, conn, f, gap.TaskStatus, map[string]any{"task_id": id, "state": task.State})
	default:
		send(ctx, conn, f, gap.TaskStatus, task.response(false))
	}
	return true
}

func (a *agent) execute(ctx context.Context, cancel context.CancelFunc, conn *gap.Conn, frame gap.Frame, body requestBody) {
	id := *frame.TaskID
	defer func() {
		a.tasks.mu.Lock()
		delete(a.cancel, id)
		a.tasks.mu.Unlock()
		cancel()
		<-a.slots
	}()
	send(ctx, conn, frame, gap.TaskAccept, map[string]any{"task_id": id, "state": "accepted"})
	send(ctx, conn, frame, gap.TaskProgress, map[string]any{"task_id": id, "state": "running", "progress": "execution started"})
	result, root, failure := a.run(ctx, body)
	a.tasks.mu.Lock()
	if failure == nil {
		if root != "" && len(body.ArtifactPath) != 0 && !a.tasks.tasks[id].terminal() {
			captured, err := a.tasks.capture(id, root, body.ArtifactPath)
			if err != nil {
				result["artifact_error"] = err.Error()
			} else {
				result["artifacts"] = captured
			}
		}
		result["ok"] = true
	}
	stored, err := a.tasks.complete(id, result, failure)
	a.tasks.mu.Unlock()
	if err != nil {
		fmt.Fprintf(os.Stderr, "[%s] persist task result: %v\n", a.id, err)
		return
	}
	if stored == nil {
		return
	}
	if failure != nil {
		result = map[string]any{"ok": false, "error": failure.Error()}
	}
	result["attempts"] = stored.Attempts
	send(ctx, conn, frame, gap.TaskResult, result)
}

func (a *agent) project(wanted string) (project, error) {
	a.projectsMu.RLock()
	defer a.projectsMu.RUnlock()
	for _, p := range a.projects {
		if p.Name == wanted || p.Path == wanted {
			if p.Exists {
				return p, nil
			}
			return project{}, errors.New("project directory no longer exists")
		}
	}
	return project{}, errors.New("not an indexed project on this device")
}

func (a *agent) run(ctx context.Context, body requestBody) (map[string]any, string, error) {
	if body.Prompt == nil {
		return nil, "", errors.New("task needs `prompt`")
	}
	if body.Terminal != nil {
		terminalCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		err := sendTerminal(terminalCtx, *body.Terminal, *body.Prompt)
		return map[string]any{"output": "sent to " + *body.Terminal, "mode": "terminal"}, "", err
	}
	if body.Project == nil {
		return nil, "", errors.New("task needs `project`")
	}
	p, err := a.project(*body.Project)
	if err != nil {
		return nil, "", err
	}
	tool := "claude"
	if body.Tool != nil {
		tool = *body.Tool
	}
	switch tool {
	case "claude":
		out, err := runClaude(ctx, p.Path, *body.Prompt, body.SessionID)
		return out, p.Path, err
	case "codex":
		ctx, cancel := context.WithTimeout(ctx, taskTimeout)
		defer cancel()
		cmd := toolCommand(ctx, p.Path, "codex", "exec", "--", *body.Prompt)
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		output, err := cmd.Output()
		if err != nil {
			return nil, "", fmt.Errorf("codex exited: %w: %s", err, strings.TrimSpace(stderr.String()))
		}
		return map[string]any{"output": strings.TrimSpace(string(output))}, p.Path, nil
	default:
		return nil, "", errors.New("unknown tool (expected claude or codex)")
	}
}

type claudeAnswer struct {
	Result    string   `json:"result"`
	SessionID *string  `json:"session_id"`
	Cost      *float64 `json:"total_cost_usd"`
	IsError   bool     `json:"is_error"`
}

func runClaude(ctx context.Context, dir, prompt string, session *string) (map[string]any, error) {
	validSession := func(id string) bool {
		return id != "" && !strings.HasPrefix(id, "-") && strings.IndexFunc(id, func(r rune) bool {
			return unicode.IsControl(r) || unicode.IsSpace(r)
		}) == -1
	}
	if session != nil && !validSession(*session) {
		return nil, errors.New("invalid claude session id")
	}
	observed := false
	failure := ""
	for i := range 4 {
		child, cancel := context.WithTimeout(ctx, taskTimeout)
		args := []string{"-p", "--output-format", "json"}
		if session != nil {
			args = append(args, "--resume", *session)
		}
		line := prompt
		if i != 0 && observed && session != nil {
			line = "continue"
		}
		cmd := toolCommand(child, dir, "claude", append(args, "--", line)...)
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		data, err := cmd.Output()
		if child.Err() != nil {
			cancel()
			return nil, child.Err()
		}
		cancel()
		var response claudeAnswer
		if json.Unmarshal(data, &response) == nil {
			if response.SessionID != nil && validSession(*response.SessionID) {
				session, observed = response.SessionID, true
			}
			if err == nil && !response.IsError {
				result := map[string]any{"output": response.Result, "session": session, "cost_usd": response.Cost, "continues": i}
				if session != nil {
					result["session"] = *session
				}
				return result, nil
			}
			failure = response.Result
		} else if err == nil || stderr.Len() > 0 {
			failure = strings.TrimSpace(stderr.String())
		} else {
			return nil, fmt.Errorf("spawning claude: %w", err)
		}
		if i < 3 && !sleep(ctx, time.Duration(2<<i)*time.Second) {
			return nil, ctx.Err()
		}
	}
	return nil, fmt.Errorf("claude failed after 3 retries: %s", failure)
}

func toolCommand(ctx context.Context, dir, program string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, program, args...)
	cmd.Dir = dir
	if value := os.Getenv("GUARDIAN_PROXY_URL"); strings.TrimSpace(value) != "" {
		cmd.Env = cmd.Environ()
		for _, name := range []string{"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"} {
			cmd.Env = append(cmd.Env, name+"="+value)
		}
	}
	return cmd
}

func sleep(ctx context.Context, delay time.Duration) bool {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}
