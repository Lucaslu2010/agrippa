package guardianhub

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"time"

	"agrippa/internal/gap"
)

const secretaryPrompt = `You are a secretary coordinating coding agents across the user's devices.

You decide, on your own:
- whether a task is finished,
- whether something must be escalated to the user,
- or whether you can drive an agent to resolve it yourself.

Prefer solving it yourself. Escalate only when the user's intent is genuinely
ambiguous, when the action is destructive or irreversible, or when you are
blocked without their input.

Two ways to delegate:
- project — run a fresh agent in that project directory by default.
- terminal — type into a terminal session the user already has open when work belongs to it.

Reply with ONLY a JSON object:
{"action":"delegate","agent":"<id>","project":"<name>","prompt":"<instruction>","tool":"claude|codex","say":"<short spoken line>","tone":"neutral|bright|concerned|calm|urgent"}
{"action":"delegate","agent":"<id>","terminal":"<session>","prompt":"<one line to type>","say":"...","tone":"..."}
{"action":"report","say":"<what to tell the user>","tone":"..."}
{"action":"ask","say":"<the question>","tone":"..."}
{"action":"done","say":"<closing line>","tone":"..."}

Keep say to one sentence.`

type decision struct {
	Action   string
	Agent    string
	Project  string
	Terminal string
	Prompt   string
	Tool     string
	Say      string
	Tone     string
}

func parseDecision(raw string) (decision, error) {
	var d decision
	a, b := strings.IndexByte(raw, '{'), strings.LastIndexByte(raw, '}')
	if a < 0 || b < a || json.Unmarshal([]byte(raw[a:b+1]), &d) != nil || d.Action == "" {
		return d, errors.New("invalid model decision")
	}
	return d, nil
}
func listen(ctx context.Context) (string, error) {
	if runtime.GOOS != "darwin" {
		return "", errors.New("speech input is not available on this platform")
	}
	cmd := os.Getenv("GUARDIAN_STT")
	if cmd == "" {
		cmd = "guardian-stt"
	}
	out, err := exec.CommandContext(ctx, cmd).Output()
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(out)), nil
}
func say(ctx context.Context, out io.Writer, text, tone string) {
	if strings.TrimSpace(text) == "" {
		return
	}
	if runtime.GOOS != "darwin" {
		fmt.Fprintln(out, "[voice]", text)
		return
	}
	rate, pitch, volume := 180, 50, 1.0
	switch tone {
	case "bright":
		rate, pitch = 210, 62
	case "concerned":
		rate, pitch = 185, 44
	case "calm":
		rate, pitch, volume = 160, 46, 0.9
	case "urgent":
		rate, pitch = 235, 66
	}
	phrase := fmt.Sprintf("[[pbas %d; volm %.2f]]%s", pitch, volume, strings.ReplaceAll(text, "[[", "( "))
	if err := exec.CommandContext(ctx, "say", "-r", fmt.Sprint(rate), phrase).Run(); err != nil {
		fmt.Fprintln(out, "[voice]", text)
	}
}
func (h *hub) coordinate(goal string, inventory []json.RawMessage) error {
	var prompt strings.Builder
	for _, event := range h.state.conversation(h.conversation).Events {
		fmt.Fprintf(&prompt, "%s: %s\n", event.Source, event.Content)
	}
	fmt.Fprintf(&prompt, "\nUser's goal: %s\n", goal)
	event, err := h.state.append(h.conversation, h.id, "message", object{"text": goal}, nil)
	if err != nil {
		return err
	}
	if err = h.publish(event); err != nil {
		return err
	}
	agents := make([]string, 0)
	for _, device := range h.inventory() {
		if id, ok := device["device_id"].(string); ok {
			agents = append(agents, id)
		}
	}
	fmt.Fprintf(&prompt, "Agents online: %s\n", data(agents))
	for _, reply := range inventory {
		payload := fields(reply)
		var projects, terminals []json.RawMessage
		_ = json.Unmarshal(payload["projects"], &projects)
		_ = json.Unmarshal(payload["terminals"], &terminals)
		var compact strings.Builder
		count := 0
		for _, project := range projects {
			p := fields(project)
			if string(p["exists"]) != "true" {
				continue
			}
			name := rawString(p["name"])
			if name == "" {
				name = "?"
			}
			fmt.Fprintf(&compact, "\n  %s [%s]", name, rawString(p["tools"]))
			if summary := rawString(p["summary"]); summary != "" {
				fmt.Fprintf(&compact, " — %s", summary)
			}
			count++
			if count >= 40 {
				break
			}
		}
		if compact.Len() > 0 {
			fmt.Fprintf(&prompt, "Projects: %s\n", compact.String())
		}
		var names []string
		for _, terminal := range terminals {
			if name := stringField(terminal, "name"); name != "" {
				names = append(names, name)
			}
		}
		if len(names) > 0 {
			fmt.Fprintf(&prompt, "Open terminals: %s\n", strings.Join(names, ", "))
		}
	}
	sessions := make(map[string]string)
	for step := 1; step <= 12; step++ {
		reply, attempts, err := h.brain.chat(h.ctx, secretaryPrompt, prompt.String())
		for _, attempt := range attempts {
			_ = attempt.record(h.models)
		}
		if err != nil {
			say(h.ctx, h.out, "I can't reach a model right now.", "concerned")
			return err
		}
		d, err := parseDecision(reply)
		if err != nil {
			say(h.ctx, h.out, "I can't reach a model right now.", "concerned")
			return err
		}
		fmt.Fprintf(h.out, "[%d] %s — %s\n", step, d.Action, d.Say)
		say(h.ctx, h.out, d.Say, d.Tone)
		if d.Action != "delegate" {
			break
		}
		known := false
		for _, device := range h.inventory() {
			if device["device_id"] == d.Agent {
				known = true
				break
			}
		}
		if !known {
			fmt.Fprintln(h.log, "[hub] unknown agent in model decision")
			break
		}
		if d.Terminal == "" && d.Project == "" {
			fmt.Fprintln(h.log, "[hub] delegate needs a project or terminal")
			break
		}
		request := object{"prompt": d.Prompt}
		if d.Terminal != "" {
			request["terminal"] = d.Terminal
		} else {
			tool := d.Tool
			if tool == "" {
				tool = "claude"
			}
			request["project"], request["tool"] = d.Project, tool
		}
		if session := sessions[d.Project]; session != "" {
			request["session"] = session
		}
		id := gap.NewID()
		if err = h.state.assign(id, h.conversation, d.Agent, h.id, data(request)); err != nil {
			return err
		}
		event, err := h.state.append(h.conversation, h.id, "task_state", object{"state": "assigned", "agent": d.Agent}, &id)
		if err != nil {
			return err
		}
		if err = h.publish(event); err != nil {
			return err
		}
		draft := gap.NewDraft(h.id, d.Agent, gap.TaskSend, request)
		draft.ConversationID = &h.conversation
		draft.TaskID = &id
		frame, err := draft.Seal(h.key)
		if err != nil {
			return err
		}
		pending, err := h.replies.register(frame, taskTimeout)
		if err != nil {
			return err
		}
		if err = h.send(frame, ""); err != nil {
			h.replies.drop(frame.ID)
			return err
		}
		fmt.Fprintf(&prompt, "\nDelegated to %s: %s\n", d.Agent, d.Prompt)
		result := h.waitTask(pending, id)
		h.replies.drop(frame.ID)
		_ = h.state.renew(id, h.id, true)
		if result != nil {
			if session := stringField(result, "session"); session != "" {
				sessions[d.Project] = session
			}
			shown := stringField(result, "output")
			if shown == "" {
				shown = string(result)
			}
			fmt.Fprintf(&prompt, "Result: %s\n", shown)
			event, err = h.state.append(h.conversation, h.id, "task_result", result, &id)
		} else {
			prompt.WriteString("Result: agent did not respond in time.\n")
			event, err = h.state.append(h.conversation, h.id, "task_progress", object{"status": "waiting_for_agent"}, &id)
		}
		if err != nil {
			return err
		}
		if err = h.publish(event); err != nil {
			return err
		}
	}
	return nil
}
func (h *hub) waitTask(pending *expectation, id string) json.RawMessage {
	ctx, cancel := context.WithDeadline(h.ctx, pending.deadline)
	defer cancel()
	renew := time.NewTicker(20 * time.Second)
	defer renew.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case result := <-pending.result:
			return result
		case <-renew.C:
			if h.state.renew(id, h.id, false) != nil {
				return nil
			}
		}
	}
}
