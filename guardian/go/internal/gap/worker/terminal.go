package worker

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"unicode"
)

type terminalSession struct {
	Mux     string `json:"mux"`
	Name    string `json:"name"`
	Running string `json:"running,omitempty"`
}

const listTerminal = `
tell application "Terminal"
  set out to ""
  repeat with w in windows
    try
      set t to selected tab of w
      set out to out & (id of w as text) & tab & (processes of t as text) & linefeed
    end try
  end repeat
  return out
end tell`

func sessions(ctx context.Context) []terminalSession {
	out := []terminalSession{}
	if data, err := exec.CommandContext(ctx, "tmux", "list-sessions", "-F", "#{session_name}").Output(); err == nil {
		for raw := range strings.SplitSeq(string(data), "\n") {
			if name := strings.TrimSpace(raw); name != "" {
				out = append(out, terminalSession{Mux: "tmux", Name: name})
			}
		}
	}
	if data, err := exec.CommandContext(ctx, "screen", "-ls").Output(); err == nil || data != nil {
		for raw := range strings.SplitSeq(string(data), "\n") {
			fields := strings.Fields(raw)
			if len(fields) != 0 && strings.Contains(fields[0], ".") {
				out = append(out, terminalSession{Mux: "screen", Name: fields[0]})
			}
		}
	}
	if runtime.GOOS == "darwin" {
		if data, err := exec.CommandContext(ctx, "osascript", "-e", listTerminal).Output(); err == nil {
			for raw := range strings.SplitSeq(string(data), "\n") {
				id, running, ok := strings.Cut(raw, "\t")
				if _, err := strconv.ParseUint(strings.TrimSpace(id), 10, 64); ok && err == nil {
					out = append(out, terminalSession{"terminalapp", "term:" + strings.TrimSpace(id), strings.TrimSpace(running)})
				}
			}
		}
	}
	return out
}

func sendTerminal(ctx context.Context, session, text string) error {
	if strings.IndexFunc(text, unicode.IsControl) != -1 {
		return errors.New("send one line at a time without control characters")
	}
	for _, target := range sessions(ctx) {
		if target.Name != session {
			continue
		}
		run := func(command string, args ...string) error {
			data, err := exec.CommandContext(ctx, command, args...).CombinedOutput()
			if err != nil {
				return fmt.Errorf("%s: %s", target.Mux, strings.TrimSpace(string(data)))
			}
			return nil
		}
		switch target.Mux {
		case "tmux":
			if err := run("tmux", "send-keys", "-l", "-t", session, "--", text); err != nil {
				return err
			}
			return run("tmux", "send-keys", "-t", session, "Enter")
		case "screen":
			if strings.ContainsRune(text, '^') {
				return errors.New("screen stuff refuses caret (`^`) control-escape characters")
			}
			return run("screen", "-S", session, "-p", "0", "-X", "stuff", text+"\n")
		case "terminalapp":
			id, err := strconv.ParseUint(strings.TrimPrefix(session, "term:"), 10, 64)
			if err != nil {
				return errors.New("invalid Terminal window")
			}
			escaped := strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(text)
			return run("osascript", "-e", fmt.Sprintf(`tell application "Terminal" to do script "%s" in selected tab of window id %d`, escaped, id))
		}
	}
	return fmt.Errorf("no live session named %q", session)
}
