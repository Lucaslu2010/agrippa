package setup

import (
	"bytes"
	"context"
	"errors"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
	"unicode/utf8"

	"golang.org/x/text/encoding/charmap"
)

const maxLogLine = 1 << 20

type lineWriter struct {
	data []byte
	read func(string)
}

func (writer *lineWriter) Write(data []byte) (int, error) {
	size := len(data)
	for len(data) > 0 {
		chunk, rest, newline := bytes.Cut(data, []byte{'\n'})
		space := maxLogLine - len(writer.data)
		writer.data = append(writer.data, chunk[:min(space, len(chunk))]...)
		if newline {
			writer.flush()
		}
		data = rest
	}
	return size, nil
}

func (writer *lineWriter) flush() {
	data := bytes.TrimRight(writer.data, "\r")
	if runtime.GOOS == "windows" && !utf8.Valid(data) {
		if decoded, err := charmap.Windows1252.NewDecoder().Bytes(data); err == nil {
			data = decoded
		}
	}
	if len(data) > 0 {
		writer.read(strings.ToValidUTF8(string(data), "\uFFFD"))
	}
	writer.data = writer.data[:0]
}

func scriptCommand(ctx context.Context, script string, args []string) *exec.Cmd {
	if runtime.GOOS == "windows" {
		program := filepath.Join(windowsRoot(), "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
		flags := []string{"-NoProfile", "-NoLogo", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script}
		return exec.CommandContext(ctx, program, append(flags, args...)...)
	}
	return exec.CommandContext(ctx, "/bin/bash", append([]string{script}, args...)...)
}

func runScript(ctx context.Context, home, script string, args []string, log func(stream, line string)) (exit int, err error) {
	cmd := scriptCommand(ctx, script, args)
	cmd.Dir = home
	cmd.Env = append(cmd.Environ(), "AGRIPPA_HOME="+home)
	configureChild(cmd)
	cmd.WaitDelay = 3 * time.Second
	stdout := &lineWriter{read: func(line string) { log("stdout", line) }}
	stderr := &lineWriter{read: func(line string) { log("stderr", line) }}
	cmd.Stdout, cmd.Stderr = stdout, stderr
	err = cmd.Run()
	stdout.flush()
	stderr.flush()
	if ctx.Err() != nil {
		return -1, ctx.Err()
	}
	var result *exec.ExitError
	if errors.As(err, &result) {
		return result.ExitCode(), nil
	}
	// A descendant can still hold a pipe after its interpreter has exited.
	// A successful interpreter with a received result can proceed after the drain limit.
	if errors.Is(err, exec.ErrWaitDelay) {
		return 0, nil
	}
	return 0, err
}
