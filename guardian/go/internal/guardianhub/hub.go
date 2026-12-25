package guardianhub

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"agrippa/internal/gap"
)

const sendTimeout = 3 * time.Second
const taskTimeout = 300 * time.Second
const discoveryWait = 2 * time.Second

var ErrUsage = errors.New("usage: guardian-hub <what you want done>   (or speak when prompted)")

type liveConnection struct {
	conn   *gap.Conn
	server string
}
type hub struct {
	ctx              context.Context
	fail             context.CancelCauseFunc
	id, conversation string
	key              gap.Key
	servers          []string
	out, log         io.Writer
	state            *hubState
	settings         *settingsStore
	models           *modelStore
	brain            *cascade
	replies          replies
	connectionMu     sync.Mutex
	connection       *liveConnection
	deviceMu         sync.Mutex
	devices          map[string]object
	jobsMu           sync.Mutex
	jobs             map[jobID]bool
	completed        []jobResult
	completedBytes   int
	jobsWG           sync.WaitGroup
}

func Run(ctx context.Context, args []string, input io.Reader, output, diagnostics io.Writer) error {
	if len(args) > 0 && args[0] == "settings" {
		return settingsCommand(ctx, args[1:], input, output)
	}
	service := envFlag("GUARDIAN_HUB_SERVICE")
	goal := strings.Join(args, " ")
	if !service && strings.TrimSpace(goal) == "" {
		say(ctx, output, "What do you need?", "")
		heard, err := listen(ctx)
		if err != nil || heard == "" {
			return ErrUsage
		}
		goal = heard
		fmt.Fprintln(output, "heard:", goal)
	}
	passphrase, ok := os.LookupEnv("GUARDIAN_KEY")
	if !ok {
		return errors.New("GUARDIAN_KEY must be set")
	}
	key := gap.DeriveKey(passphrase)
	cfg, err := loadConfig()
	if err != nil {
		return err
	}
	settings, err := openSettings(envPath("GUARDIAN_SETTINGS_PROFILE", "settings-profile.json"), passphrase, true)
	if err != nil {
		return err
	}
	defer settings.close()
	if err = settings.bootstrapConfig(cfg.Providers); err != nil {
		return err
	}
	providers, err := settings.providers(cfg.Providers)
	if err != nil {
		return err
	}
	closeProxy, err := startManagedProxy(ctx, cfg.Proxy)
	if err != nil {
		return err
	}
	defer closeProxy()
	models, err := openModels(envPath("GUARDIAN_MODEL_STATE", "models.json"))
	if err != nil {
		return err
	}
	for i := range providers {
		p := &providers[i]
		if len(p.Models) == 0 {
			p.Models = models.discoveredFor(p.ID, p.Base, p.Loopback)
		}
		if err = models.refresh(newCatalog(*p, p.Models, 0)); err != nil {
			return err
		}
	}
	if envFlag("GUARDIAN_REFRESH_MODELS") {
		for _, p := range providers {
			names, err := discoverModels(ctx, p)
			if err != nil {
				fmt.Fprintf(diagnostics, "[models] refresh %s failed\n", p.ID)
				continue
			}
			if err = models.refresh(newCatalog(p, names, 0)); err != nil {
				return err
			}
		}
	}
	if len(models.hierarchy()) == 0 {
		for _, p := range providers {
			for _, name := range p.Models {
				if err = models.enable(modelPreference{ProviderID: p.ID, ModelID: name}); err != nil {
					return err
				}
			}
		}
	}
	brain, err := newCascade(providers, models.hierarchy(), cfg.Proxy)
	if err != nil {
		return err
	}
	state, err := openState(envPath("GUARDIAN_HUB_STATE", "hub-state.json"))
	if err != nil {
		return err
	}
	id, explicit := os.LookupEnv("GUARDIAN_DEVICE_ID")
	if !explicit {
		id = state.device()
	}
	conversation, explicit := os.LookupEnv("GUARDIAN_CONVERSATION_ID")
	if !explicit {
		conversation = gap.NewID()
	}
	if err = state.ensure(conversation); err != nil {
		return err
	}
	runCtx, cancel := context.WithCancelCause(ctx)
	h := &hub{ctx: runCtx, fail: cancel, id: id, conversation: conversation, key: key, servers: gap.ServersFromEnv(), out: output, log: diagnostics, state: state, settings: settings, models: models, brain: brain, devices: make(map[string]object), jobs: make(map[jobID]bool)}
	first, err := h.connect(service)
	if err != nil {
		cancel(err)
		return err
	}
	h.install(first)
	done := make(chan error, 1)
	go func() { err := h.receive(first); cancel(err); done <- err }()
	defer func() { cancel(nil); h.stopConnection(nil); <-done; h.jobsWG.Wait() }()
	inventory, err := h.discover()
	if err != nil && !service {
		return err
	}
	if service {
		<-runCtx.Done()
		if ctx.Err() != nil {
			return nil
		}
		return context.Cause(runCtx)
	}
	return h.coordinate(goal, inventory)
}

func (h *hub) connect(retry bool) (*liveConnection, error) {
	delay := 250 * time.Millisecond
	for {
		if h.ctx.Err() != nil {
			return nil, context.Cause(h.ctx)
		}
		conn, server, err := gap.ConnectBest(h.ctx, h.servers, h.id, h.key, []string{"hub"})
		if err == nil {
			draft := gap.NewDraft(h.id, "bus", gap.SubscribeConversation, object{})
			draft.ConversationID = &h.conversation
			draft.RelayCursor(h.state.cursor(server, h.conversation))
			ctx, done := context.WithTimeout(h.ctx, sendTimeout)
			err = conn.SendDraft(ctx, draft)
			done()
			if err == nil {
				fmt.Fprintf(h.out, "[%s] via %s\n", h.id, server)
				return &liveConnection{conn: conn, server: server}, nil
			}
			_ = conn.Close()
		}
		if !retry {
			return nil, err
		}
		fmt.Fprintf(h.log, "[hub] relay unavailable; retry in %d ms\n", delay.Milliseconds())
		if !wait(h.ctx, delay) {
			return nil, context.Cause(h.ctx)
		}
		delay = min(2*delay, 5*time.Second)
	}
}
func (h *hub) install(live *liveConnection) {
	h.connectionMu.Lock()
	h.connection = live
	h.connectionMu.Unlock()
}
func (h *hub) stopConnection(expect *liveConnection) {
	h.connectionMu.Lock()
	live := h.connection
	if expect != nil && expect != live {
		h.connectionMu.Unlock()
		return
	}
	h.connection = nil
	h.connectionMu.Unlock()
	if live != nil {
		_ = live.conn.Close()
	}
}
func (h *hub) send(frame gap.Frame, server string) error {
	h.connectionMu.Lock()
	current := h.connection
	h.connectionMu.Unlock()
	if current == nil {
		return errors.New("Hub relay disconnected")
	}
	if server != "" && current.server != server {
		return errors.New("delivery belongs to another relay")
	}
	ctx, cancel := context.WithTimeout(h.ctx, sendTimeout)
	defer cancel()
	if err := current.conn.SendFrame(ctx, frame); err != nil {
		h.stopConnection(current)
		return errors.New("Hub relay send failed")
	}
	return nil
}
func (h *hub) ack(frame gap.Frame, server string) error {
	if frame.Kind == gap.DeliveryAck {
		return nil
	}
	draft := gap.NewDraft(h.id, "bus", gap.DeliveryAck, object{})
	draft.ReplyTo = &frame.ID
	draft.ConversationID = frame.ConversationID
	draft.TaskID = frame.TaskID
	ack, err := draft.Seal(h.key)
	if err != nil {
		return err
	}
	return h.send(ack, server)
}
func (h *hub) reply(frame gap.Frame, kind gap.Kind, body any, server string) error {
	response, err := frame.Reply(h.id, kind, body, h.key)
	if err != nil {
		return err
	}
	return h.send(response, server)
}
func (h *hub) eventFrame(event conversationEvent) (gap.Frame, error) {
	draft := gap.NewDraft(h.id, "bus", gap.ConversationEvent, event)
	draft.ConversationID = &event.Conversation
	draft.TaskID = event.TaskID
	draft.EventID = &event.ID
	draft.Sequence = &event.Sequence
	return draft.Seal(h.key)
}
func (h *hub) publish(event conversationEvent) error {
	f, err := h.eventFrame(event)
	if err != nil {
		return err
	}
	return h.send(f, "")
}
func (h *hub) ackDelivery(server string, envelope gap.Envelope) error {
	f := envelope.Frame
	if f.ConversationID != nil && envelope.RelayCursor != nil {
		if err := h.state.recordCursor(server, *f.ConversationID, *envelope.RelayCursor); err != nil {
			return persistenceFailure{err}
		}
	}
	return h.ack(f, server)
}
func wait(ctx context.Context, period time.Duration) bool {
	timer := time.NewTimer(period)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}
func (h *hub) receive(live *liveConnection) error {
	var err error
	delay := 250 * time.Millisecond
	for h.ctx.Err() == nil {
		connected := time.Now()
		for h.ctx.Err() == nil {
			envelope, body, err := live.conn.Receive(h.ctx)
			if err != nil {
				if envelope.Frame.ID != "" || strings.Contains(err.Error(), "bad relay") || strings.Contains(err.Error(), "bad v2 frame") || strings.Contains(err.Error(), "relay rejected delivery") {
					fmt.Fprintln(h.log, "[hub] rejected invalid GAP delivery")
					continue
				}
				break
			}
			if err = h.handle(live.server, envelope, body); err != nil {
				var storage persistenceFailure
				if errors.As(err, &storage) {
					return err
				}
				break
			}
		}
		h.stopConnection(live)
		if h.ctx.Err() != nil {
			break
		}
		fmt.Fprintln(h.log, "[hub] relay disconnected; reconnecting")
		if time.Since(connected) >= 30*time.Second {
			delay = 250 * time.Millisecond
		}
		if !wait(h.ctx, delay) {
			break
		}
		delay = min(2*delay, 5*time.Second)
		live, err = h.connect(true)
		if err != nil {
			return err
		}
		h.install(live)
	}
	return context.Cause(h.ctx)
}
func (h *hub) deviceSeen(frame gap.Frame) {
	h.deviceMu.Lock()
	defer h.deviceMu.Unlock()
	device, found := h.devices[frame.From]
	if !found {
		if len(h.devices) >= 256 {
			return
		}
		device = object{"device_id": frame.From, "capabilities": []string{}}
		h.devices[frame.From] = device
	}
	device["last_seen_ms"] = nowMS()
	device["last_kind"] = frame.Kind
	if len(frame.Caps) > 0 {
		caps := make([]string, 0, min(len(frame.Caps), 32))
		for _, cap := range frame.Caps[:min(len(frame.Caps), 32)] {
			runes := []rune(cap)
			caps = append(caps, string(runes[:min(len(runes), 128)]))
		}
		device["capabilities"] = caps
	}
}
func (h *hub) inventory() []object {
	h.deviceMu.Lock()
	defer h.deviceMu.Unlock()
	items := sortedValues(h.devices)
	for i, row := range items {
		copy := make(object, len(row))
		for key, value := range row {
			copy[key] = value
		}
		items[i] = copy
	}
	return items
}
func (h *hub) discover() ([]json.RawMessage, error) {
	draft := gap.NewDraft(h.id, "all", gap.Ask, object{"q": "projects"})
	f, err := draft.Seal(h.key)
	if err != nil {
		return nil, err
	}
	if _, err = h.replies.register(f, discoveryWait); err != nil {
		return nil, err
	}
	defer h.replies.drop(f.ID)
	if err = h.send(f, ""); err != nil {
		return nil, err
	}
	if !wait(h.ctx, discoveryWait) {
		return nil, context.Cause(h.ctx)
	}
	return h.replies.discovered(f.ID), nil
}
func (h *hub) handle(server string, envelope gap.Envelope, body json.RawMessage) error {
	f := envelope.Frame
	authority := h.replies.authorize(f, body)
	taskUpdate := f.Kind == gap.TaskAccept || f.Kind == gap.TaskStatus || f.Kind == gap.TaskProgress || f.Kind == gap.TaskResult
	assigned := false
	if taskUpdate && f.To == h.id && f.TaskID != nil {
		t, ok := h.state.task(*f.TaskID)
		assigned = ok && f.ConversationID != nil && t.Conversation == *f.ConversationID && pointerValue(t.Agent) == f.From
	}
	bound := f.Kind == gap.Answer || f.Kind == gap.WorkspaceManifest || f.Kind == gap.WorkspaceChunk || f.Kind == gap.WorkspaceApplied || f.Kind == gap.ArtifactChunk
	if authority == rejectedAuthority || taskUpdate && !assigned || f.ReplyTo != nil && authority == unknownAuthority && !assigned || bound && authority != matchedAuthority {
		return h.ackDelivery(server, envelope)
	}
	h.deviceSeen(f)
	if f.ReplyTo != nil && (remoteSettingsWrite(f.Kind) || slices.Contains([]gap.Kind{gap.GetSettingsProfile, gap.SyncSettingsProfile, gap.ListProviders, gap.ListModels, gap.EnableModel, gap.DisableModel, gap.ReorderModel}, f.Kind)) {
		return h.ackDelivery(server, envelope)
	}
	if remoteSettingsWrite(f.Kind) {
		_ = h.reply(f, f.Kind, object{"error": "settings administration is local-only; use guardian-hub settings"}, server)
		return h.ackDelivery(server, envelope)
	}
	if deferred(f.Kind) {
		return h.admitJob(server, envelope, body)
	}
	if taskUpdate || bound {
		var kind string
		switch f.Kind {
		case gap.TaskStatus:
			kind = "task_state"
		case gap.TaskProgress:
			kind = "task_progress"
		case gap.TaskResult:
			kind = "task_result"
		}
		if kind != "" {
			applied, err := h.state.apply(conversationEvent{ID: f.ID, Conversation: *f.ConversationID, Sequence: pointerValue(f.Sequence), Timestamp: nowMS(), Source: f.From, Kind: kind, Content: body, TaskID: f.TaskID}, f.From, true)
			if err != nil {
				return persistenceFailure{err}
			}
			if !applied {
				return h.ackDelivery(server, envelope)
			}
		}
		h.replies.deliver(f, body)
		return h.ackDelivery(server, envelope)
	}
	if f.Kind == gap.ConversationEvent {
		var event conversationEvent
		if json.Unmarshal(body, &event) == nil {
			if _, err := h.state.apply(event, f.From, false); err != nil {
				return persistenceFailure{err}
			}
		}
		return h.ackDelivery(server, envelope)
	}
	payload, kind, err := h.inline(f, body)
	if err != nil {
		var storage persistenceFailure
		if errors.As(err, &storage) {
			return storage
		}
		payload = object{"error": err.Error()}
	}
	if kind != "" {
		if f.Kind == gap.TaskContinue {
			draft := gap.NewDraft(h.id, f.From, kind, payload)
			draft.ReplyTo = &f.ID
			draft.ConversationID = f.ConversationID
			draft.TaskID = f.TaskID
			if item, ok := payload.(object); ok {
				if id, ok := item["task_id"].(string); ok {
					draft.TaskID = &id
				}
			}
			if reply, err := draft.Seal(h.key); err == nil {
				_ = h.send(reply, server)
			}
		} else {
			_ = h.reply(f, kind, payload, server)
		}
	}
	return h.ackDelivery(server, envelope)
}
func (h *hub) inline(f gap.Frame, body json.RawMessage) (any, gap.Kind, error) {
	payload := fields(body)
	taskID := pointerValue(f.TaskID)
	if taskID == "" {
		taskID = rawString(payload["task_id"])
	}
	switch f.Kind {
	case gap.GetSettingsProfile, gap.SyncSettingsProfile, gap.ListProviders:
		return h.settings.metadata(), f.Kind, nil
	case gap.ListModels:
		return h.models.public(), f.Kind, nil
	case gap.EnableModel, gap.DisableModel, gap.ReorderModel:
		var err error
		if f.Kind == gap.ReorderModel {
			var from, to int
			if json.Unmarshal(payload["from"], &from) != nil || json.Unmarshal(payload["to"], &to) != nil {
				return nil, f.Kind, errors.New("reorder requires from and to")
			}
			err = h.models.reorder(from, to)
		} else {
			entry := modelPreference{ProviderID: rawString(payload["provider_id"]), ModelID: rawString(payload["model_id"])}
			if entry.ProviderID == "" || entry.ModelID == "" {
				return nil, f.Kind, errors.New("model operation requires provider_id and model_id")
			}
			if f.Kind == gap.EnableModel {
				err = h.models.enable(entry)
			} else {
				err = h.models.disable(entry)
			}
		}
		if err != nil {
			return nil, f.Kind, err
		}
		h.brain.reconfigure(h.models.hierarchy())
		return h.models.public(), f.Kind, nil
	case gap.ListDevices:
		return object{"devices": h.inventory()}, f.Kind, nil
	case gap.InspectDevice:
		id := rawString(payload["device_id"])
		if id == "" {
			id, _ = strings.CutPrefix(f.To, "device:")
		}
		for _, device := range h.inventory() {
			if device["device_id"] == id {
				return object{"device": device}, f.Kind, nil
			}
		}
		return nil, f.Kind, errors.New("device not found")
	case gap.ListConversations:
		items := []object{}
		for _, c := range h.state.conversations() {
			items = append(items, object{"conversation_id": c.ID, "cursor": c.Sequence, "event_count": len(c.Events)})
		}
		return object{"conversations": items}, f.Kind, nil
	case gap.ListTasks:
		return object{"tasks": h.state.tasks()}, f.Kind, nil
	case gap.InspectTask:
		if taskID == "" {
			return nil, f.Kind, errors.New("task_id is required")
		}
		t, ok := h.state.task(taskID)
		if !ok {
			return nil, f.Kind, errors.New("task not found")
		}
		return object{"task": t}, f.Kind, nil
	case gap.InspectDiagnostics:
		if taskID == "" {
			return nil, f.Kind, errors.New("diagnostics requires task_id")
		}
		t, ok := h.state.task(taskID)
		if !ok {
			return nil, f.Kind, errors.New("task not found")
		}
		c := h.state.conversation(t.Conversation)
		if c.ID == "" {
			return nil, f.Kind, errors.New("conversation not found")
		}
		var last any
		if len(c.Events) > 0 {
			last = c.Events[len(c.Events)-1]
		}
		return object{"task": t, "lease": h.state.lease(taskID), "conversation_cursor": c.Sequence, "last_event": last, "device_id": h.state.device()}, f.Kind, nil
	case gap.ListArtifacts, gap.InspectArtifact:
		items := []json.RawMessage{}
		id := rawString(payload["artifact_id"])
		for _, t := range h.state.tasks() {
			if f.Kind == gap.ListArtifacts && (taskID == "" || t.ID == taskID) {
				items = append(items, t.Artifacts...)
			}
			if f.Kind == gap.InspectArtifact && id != "" {
				for _, a := range t.Artifacts {
					if stringField(a, "artifact_id") == id {
						return object{"artifact": a}, f.Kind, nil
					}
				}
			}
		}
		if f.Kind == gap.InspectArtifact {
			return nil, f.Kind, errors.New("artifact not found")
		}
		return object{"artifacts": items}, f.Kind, nil
	case gap.SendMessage:
		if f.ConversationID == nil {
			return nil, f.Kind, errors.New("message requires conversation_id")
		}
		content := payload["content"]
		if content == nil {
			content = body
		}
		event, err := h.state.append(*f.ConversationID, h.id, "message", object{"sender": f.From, "content": content}, f.TaskID)
		if err == nil {
			err = h.publish(event)
		}
		return event, f.Kind, err
	case gap.TaskCancel:
		if taskID == "" {
			return nil, gap.TaskStatus, errors.New("cancel requires task_id")
		}
		value, err := h.cancelTask(taskID)
		return value, gap.TaskStatus, err
	case gap.TaskContinue:
		if taskID == "" {
			return nil, gap.TaskStatus, errors.New("continue requires task_id")
		}
		value, err := h.continueTask(f, taskID, body)
		return value, gap.TaskStatus, err
	case gap.InspectSideTask:
		side, ok := h.state.side(rawString(payload["side_task_id"]))
		if !ok {
			return nil, gap.SideTaskResult, errors.New("side task not found")
		}
		return object{"side_task": side}, gap.SideTaskResult, nil
	case gap.ListSideTasks:
		filter := f.ConversationID
		if filter == nil {
			filter = optionalString(payload["conversation_id"])
		}
		sides := h.state.sides()
		sides = slices.DeleteFunc(sides, func(s sideTask) bool { return filter != nil && s.Conversation != *filter })
		return object{"side_tasks": sides}, gap.SideTaskResult, nil
	}
	return nil, "", nil
}

func (h *hub) cancelTask(id string) (object, error) {
	t, err := h.state.cancel(id)
	if err != nil {
		return nil, err
	}
	response := object{"task_id": id, "state": t.State, "cancellation_pending": !terminal(t.State)}
	if terminal(t.State) {
		return response, nil
	}
	response["cancellation_requested_at_ms"] = t.Cancellation
	response["retryable"] = true
	draft := gap.NewDraft(h.id, pointerValue(t.Agent), gap.TaskCancel, object{"task_id": id})
	draft.ConversationID = &t.Conversation
	draft.TaskID = &id
	frame, err := draft.Seal(h.key)
	if err == nil {
		_, err = h.replies.register(frame, taskTimeout)
	}
	if err == nil {
		if err = h.send(frame, ""); err != nil {
			h.replies.drop(frame.ID)
		}
	}
	if err != nil {
		response["error"] = err.Error()
	}
	return response, nil
}
func (h *hub) continueTask(frame gap.Frame, id string, body json.RawMessage) (object, error) {
	t, ok := h.state.task(id)
	if !ok {
		return nil, errors.New("task not found")
	}
	if t.Agent == nil {
		return nil, errors.New("task has no assigned agent")
	}
	value := fields(body)
	previous := fields(t.Request)
	project := optionalString(value["project"])
	if project == nil {
		project = optionalString(previous["project"])
	}
	if project == nil {
		return nil, errors.New("continue requires project")
	}
	prompt := optionalString(value["prompt"])
	if prompt == nil {
		return nil, errors.New("continue requires prompt")
	}
	tool := optionalString(value["tool"])
	if tool == nil {
		tool = optionalString(previous["tool"])
	}
	if tool == nil {
		tool = gap.Pointer("claude")
	}
	session := optionalString(value["session"])
	if session == nil {
		session = optionalString(fields(t.Result)["session"])
	}
	request := object{"project": *project, "prompt": *prompt, "tool": *tool, "parent_task_id": id}
	if session != nil {
		request["session"] = *session
	}
	receipt, created, err := h.state.continueTask(frame, id, h.id, body, data(request))
	if err != nil {
		return nil, err
	}
	if !created && receipt.Dispatched {
		current, _ := h.state.task(receipt.Task)
		return object{"task_id": receipt.Task, "state": current.State, "continued_from": id, "duplicate": true}, nil
	}
	if created {
		e, err := h.state.append(receipt.Conversation, h.id, "task_state", object{"state": "assigned", "agent": receipt.Agent, "continued_from": id}, &receipt.Task)
		if err != nil {
			return nil, err
		}
		if err = h.publish(e); err != nil {
			return nil, err
		}
	}
	draft := gap.NewDraft(h.id, receipt.Agent, gap.TaskSend, receipt.Request)
	draft.ID = receipt.RequestFrame
	draft.ConversationID = &receipt.Conversation
	draft.TaskID = &receipt.Task
	out, err := draft.Seal(h.key)
	if err != nil {
		return nil, err
	}
	if _, err = h.replies.register(out, taskTimeout); err != nil {
		return nil, err
	}
	if err = h.send(out, ""); err != nil {
		h.replies.drop(out.ID)
		return nil, err
	}
	if err = h.state.markDispatched(frame); err != nil {
		return nil, err
	}
	return object{"task_id": receipt.Task, "state": "assigned", "continued_from": id}, nil
}
