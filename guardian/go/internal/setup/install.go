package setup

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"
)

type Stage struct {
	Name           string `json:"name"`
	Title          string `json:"title"`
	Category       string `json:"category"`
	NeedsUserInput bool   `json:"needs_user_input"`
}

type Manifest struct {
	Stages          []Stage `json:"stages"`
	ProtocolVersion *int    `json:"protocol_version"`
}

type StageResult struct {
	Stage   string          `json:"stage"`
	OK      *bool           `json:"ok"`
	Skipped bool            `json:"skipped"`
	Reason  string          `json:"reason,omitempty"`
	Data    json.RawMessage `json:"data,omitempty"`
}

type Receipt struct {
	SchemaVersion   int     `json:"schemaVersion"`
	PinnedCommit    *string `json:"pinnedCommit"`
	PinnedBranch    *string `json:"pinnedBranch"`
	CompletedAtUnix int64   `json:"completedAtUnix"`
}

var stageName = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

func (controller *Controller) install(ctx context.Context, pin Pin, includeDesktop bool) (*Receipt, error) {
	path, err := resolveInstallScript(ctx, controller.home, pin, func(line string) {
		controller.output("", "stdout", line)
	})
	if err != nil {
		return nil, err
	}
	common := pin.flags()
	if includeDesktop {
		common = append(common, "-IncludeDesktop")
	}
	manifest, err := controller.readManifest(ctx, path, common)
	if err != nil {
		return nil, err
	}
	controller.event(Event{Type: "manifest", Stages: manifest.Stages, ProtocolVersion: manifest.ProtocolVersion})
	for _, stage := range manifest.Stages {
		if !includeDesktop && strings.EqualFold(stage.Name, "desktop") {
			duration := int64(0)
			controller.event(Event{Type: "stage", Name: stage.Name, State: "skipped", DurationMS: &duration})
			continue
		}
		if err := controller.installStage(ctx, path, stage.Name, common); err != nil {
			return nil, err
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	receipt, err := writeReceipt(installRoot(controller.home), pin)
	if err != nil {
		return nil, fmt.Errorf("write bootstrap marker: %w", err)
	}
	if err := stageInstaller(controller.home); err != nil {
		controller.output("", "stderr", "could not stage updater binary: "+err.Error())
	}
	return receipt, nil
}

func (controller *Controller) readManifest(ctx context.Context, path string, common []string) (Manifest, error) {
	var manifest Manifest
	exit, err := runScript(ctx, controller.home, path, append([]string{"-Manifest"}, common...), func(stream, line string) {
		controller.output("__manifest__", stream, line)
		if stream == "stdout" {
			var candidate Manifest
			if json.Unmarshal([]byte(line), &candidate) == nil && candidate.Stages != nil {
				manifest = candidate
			}
		}
	})
	if err != nil {
		return manifest, fmt.Errorf("run install manifest: %w", err)
	}
	if exit != 0 || len(manifest.Stages) == 0 || len(manifest.Stages) > 80 {
		return manifest, fmt.Errorf("install script returned no valid manifest (exit %d)", exit)
	}
	seen := make(map[string]bool, len(manifest.Stages))
	for _, stage := range manifest.Stages {
		key := strings.ToLower(stage.Name)
		if !stageName.MatchString(stage.Name) || strings.HasPrefix(stage.Name, "-") || seen[key] {
			return manifest, errors.New("install script returned invalid or duplicate stage names")
		}
		seen[key] = true
	}
	return manifest, nil
}

func (controller *Controller) installStage(ctx context.Context, path, name string, common []string) error {
	start := time.Now()
	controller.event(Event{Type: "stage", Name: name, State: "running"})
	args := append([]string{"-Stage", name, "-NonInteractive", "-Json"}, common...)
	var result *StageResult
	var exit int
	var err error
	for attempt := 1; attempt <= 3; attempt++ {
		exit, err = runScript(ctx, controller.home, path, args, func(stream, line string) {
			controller.output(name, stream, line)
			if stream == "stdout" {
				var candidate StageResult
				if json.Unmarshal([]byte(line), &candidate) == nil && candidate.OK != nil && candidate.Stage == name {
					result = &candidate
				}
			}
		})
		if err != nil || result != nil || attempt == 3 || runtime.GOOS != "windows" || uint32(exit) != 0xffffffff {
			break
		}
		select {
		case <-ctx.Done():
			err = ctx.Err()
		case <-time.After(500 * time.Millisecond):
			controller.output(name, "stderr", "stage host exited before reporting a result. Retrying")
			continue
		}
		break
	}
	duration := time.Since(start).Milliseconds()
	event := Event{Type: "stage", Name: name, State: "failed", DurationMS: &duration, Result: result}
	switch {
	case errors.Is(err, context.Canceled):
		event.Error = "cancelled by user"
	case err != nil:
		event.Error = err.Error()
	case result == nil:
		event.Error = fmt.Sprintf("install stage produced no result frame (exit %d)", exit)
	case !*result.OK || exit != 0:
		event.Error = result.Reason
		if event.Error == "" {
			event.Error = fmt.Sprintf("install stage failed (exit %d)", exit)
		}
	case result.Skipped:
		event.State = "skipped"
	default:
		event.State = "succeeded"
	}
	controller.event(event)
	if event.Error != "" {
		return stageError{stage: name, message: event.Error}
	}
	return nil
}

func writeReceipt(root string, pin Pin) (*Receipt, error) {
	if pin.Commit == "" {
		command := exec.Command("git", "rev-parse", "HEAD")
		command.Dir = root
		if output, err := command.Output(); err == nil {
			pin.Commit = strings.TrimSpace(string(output))
		}
	}
	receipt := &Receipt{SchemaVersion: 1, CompletedAtUnix: time.Now().Unix()}
	if pin.Commit != "" {
		receipt.PinnedCommit = &pin.Commit
	}
	if pin.Branch != "" {
		receipt.PinnedBranch = &pin.Branch
	}
	body, err := json.MarshalIndent(receipt, "", "  ")
	if err != nil {
		return nil, err
	}
	if err := writeAtomic(filepath.Join(root, ".agrippa-bootstrap-complete"), 0o600, bytes.NewReader(append(body, '\n'))); err != nil {
		return nil, err
	}
	return receipt, nil
}
