package setup

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

func (controller *Controller) update(ctx context.Context) error {
	root := installRoot(controller.home)
	branch := controller.options.Pin.Branch
	if branch == "" {
		branch = installedBranch(root)
	}
	if !validRef(branch) {
		return fmt.Errorf("invalid update branch %q", branch)
	}
	target := controller.options.TargetApp
	if target == "" {
		target, _ = desktopPath(root)
	}
	stage := Stage{Name: "update", Title: "Update Agrippa", Category: "runtime"}
	version := 1
	controller.event(Event{Type: "manifest", Stages: []Stage{stage}, ProtocolVersion: &version})
	controller.event(Event{Type: "stage", Name: stage.Name, State: "running"})
	start := time.Now()
	path, args := updateCommand(root, branch, target, controller.options.DesktopPID)
	if _, err := os.Stat(path); err != nil {
		return stageError{stage.Name, "The installed runtime is missing its update script. Repair the installation first."}
	}
	exit, err := runScript(ctx, controller.home, path, args, func(stream, line string) {
		controller.output(stage.Name, stream, line)
	})
	duration := time.Since(start).Milliseconds()
	if err != nil || exit != 0 {
		message := fmt.Sprintf("Agrippa update failed (exit %d). See the installer log.", exit)
		if err != nil {
			message = err.Error()
		}
		controller.event(Event{Type: "stage", Name: stage.Name, State: "failed", DurationMS: &duration, Error: message})
		return stageError{stage.Name, message}
	}
	controller.event(Event{Type: "stage", Name: stage.Name, State: "succeeded", DurationMS: &duration})
	return nil
}

func installedBranch(root string) string {
	cmd := exec.Command("git", "symbolic-ref", "--short", "HEAD")
	cmd.Dir = root
	if output, err := cmd.Output(); err == nil {
		if branch := strings.TrimSpace(string(output)); validRef(branch) {
			return branch
		}
	}
	return "main"
}

func updateCommand(root, branch, target string, pid int) (string, []string) {
	dir := filepath.Join(root, "scripts", "desktop-update")
	if runtime.GOOS == "windows" {
		args := []string{"-InstallRoot", root, "-Branch", branch, "-DesktopPid", strconv.Itoa(pid), "-NoUi"}
		if target != "" {
			args = append(args, "-RelaunchExe", target)
		}
		return filepath.Join(dir, "windows.ps1"), args
	}
	// The installer remains alive while the callback reads events and exit status.
	args := []string{"--daemonized", "--install-root", root, "--branch", branch, "--desktop-pid", strconv.Itoa(pid), "--no-ui"}
	if target != "" {
		args = append(args, "--relaunch-target", target)
	}
	return filepath.Join(dir, "posix.sh"), args
}
