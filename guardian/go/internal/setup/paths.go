package setup

import (
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

func Home() string {
	if path := os.Getenv("AGRIPPA_HOME"); strings.TrimSpace(path) != "" {
		return path
	}
	if runtime.GOOS == "windows" {
		if local := os.Getenv("LOCALAPPDATA"); local != "" {
			return filepath.Join(local, "agrippa")
		}
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ".agrippa"
	}
	return filepath.Join(home, ".agrippa")
}

func installRoot(home string) string { return filepath.Join(home, "agrippa-runtime") }

func desktopPath(root string) (string, error) {
	var candidates []string
	switch runtime.GOOS {
	case "windows":
		candidates = []string{"win-unpacked/Agrippa.exe", "win-arm64-unpacked/Agrippa.exe"}
	case "darwin":
		candidates = []string{"mac/Agrippa.app", "mac-arm64/Agrippa.app"}
	default:
		candidates = []string{"linux-unpacked/agrippa"}
	}
	for _, candidate := range candidates {
		path := filepath.Join(root, "apps", "desktop", "release", candidate)
		program := path
		if runtime.GOOS == "darwin" {
			program = filepath.Join(path, "Contents", "MacOS", "Agrippa")
		}
		if info, err := os.Stat(program); err == nil && info.Mode().IsRegular() {
			return path, nil
		}
	}
	return "", errors.New("no built Agrippa desktop app")
}

func LaunchInstalled(home string, requireMarker bool) error {
	root := installRoot(home)
	if requireMarker {
		if _, err := os.Stat(filepath.Join(root, ".agrippa-bootstrap-complete")); err != nil {
			return err
		}
	}
	executable, err := desktopPath(root)
	if err != nil {
		return err
	}
	var command *exec.Cmd
	if runtime.GOOS == "darwin" {
		command = exec.Command("/usr/bin/open", executable)
		command.Dir = home
		return command.Run()
	}
	command = exec.Command(executable)
	command.Dir = filepath.Dir(executable)
	detach(command)
	if err := command.Start(); err != nil {
		return err
	}
	return command.Process.Release()
}

func openDirectory(path string) error {
	if err := os.MkdirAll(path, 0o700); err != nil {
		return err
	}
	var command *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		command = exec.Command("/usr/bin/open", path)
	case "windows":
		command = exec.Command(filepath.Join(windowsRoot(), "explorer.exe"), path)
	default:
		command = exec.Command("xdg-open", path)
	}
	if err := command.Start(); err != nil {
		return err
	}
	return command.Process.Release()
}

func windowsRoot() string {
	if dir := os.Getenv("SystemRoot"); filepath.IsAbs(dir) {
		return dir
	}
	return `C:\Windows`
}

func writeAtomic(path string, mode os.FileMode, source io.Reader) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	file, err := os.CreateTemp(dir, "setup-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	defer file.Close()
	if err := file.Chmod(mode); err != nil {
		return err
	}
	if _, err := io.Copy(file, source); err != nil {
		return err
	}
	if err := file.Sync(); err != nil {
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}

func stageInstaller(home string) error {
	source, err := os.Executable()
	if err != nil {
		return err
	}
	name := "agrippa-setup"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	dest := filepath.Join(home, name)
	input, err := os.Open(source)
	if err != nil {
		return err
	}
	defer input.Close()
	if existing, err := os.Stat(dest); err == nil {
		if running, err := input.Stat(); err == nil && os.SameFile(existing, running) {
			return nil
		}
	}
	return writeAtomic(dest, 0o700, input)
}
