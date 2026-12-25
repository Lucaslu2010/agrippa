package terminalchat

import (
	"archive/zip"
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"

	"golang.org/x/term"
)

// The release builder supplies the shared host and runtime source. Development
// builds resolve only the compiled-in source location, never a project's files.
var bundle []byte

func unpack(dir string) error {
	z, err := zip.NewReader(bytes.NewReader(bundle), int64(len(bundle)))
	if err != nil {
		return err
	}
	for _, f := range z.File {
		if !filepath.IsLocal(f.Name) {
			return errors.New("invalid agent bundle")
		}
		path := filepath.Join(dir, f.Name)
		if err = os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			return err
		}
		src, err := f.Open()
		if err != nil {
			return err
		}
		dst, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil {
			src.Close()
			return err
		}
		_, err = io.Copy(dst, src)
		src.Close()
		closeErr := dst.Close()
		if err != nil {
			return err
		}
		if closeErr != nil {
			return closeErr
		}
	}
	return nil
}

func agent(args []string, version string) error {
	if len(args) > 0 && (args[0] == "agent" || args[0] == "tui") {
		args = args[1:]
	}
	for _, arg := range args {
		switch arg {
		case "--en", "--zh":
		case "--help", "-h", "help":
			fmt.Println("Agrippa [agent] [--en | --zh]   Local terminal agent · /settings · /help\nAgrippa chat [--zh | --en] [--server HTTPS_ORIGIN]   Remote text companion")
			return nil
		default:
			return errors.New("See Agrippa --help")
		}
	}
	if !term.IsTerminal(int(os.Stdin.Fd())) || !term.IsTerminal(int(os.Stdout.Fd())) {
		return errors.New("Open Agrippa in an interactive terminal")
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	node, err := exec.LookPath("node")
	useElectron := false
	if err != nil && runtime.GOOS != "darwin" && filepath.Base(exe) != "agrippa" && filepath.Base(exe) != "Agrippa.exe" {
		base := filepath.Dir(exe)
		name := "agrippa"
		if runtime.GOOS == "windows" {
			name = "Agrippa.exe"
		}
		if _, statErr := os.Stat(filepath.Join(base, "resources", "app", "host", "desktop.cjs")); statErr == nil {
			node, err = exec.LookPath(filepath.Join(base, name))
			useElectron = err == nil
		}
	}
	if err != nil {
		return errors.New("Install Node.js 22 or newer to run the terminal agent")
	}
	var root string
	if len(bundle) > 0 {
		root, err = os.MkdirTemp("", "agrippa-tui-")
		if err != nil {
			return err
		}
		defer os.RemoveAll(root)
		if err = unpack(root); err != nil {
			return err
		}
	} else {
		_, file, _, ok := runtime.Caller(0)
		if !ok || !filepath.IsAbs(file) {
			return errors.New("Build the CLI with scripts/package-agrippa-release.py")
		}
		root = filepath.Join(filepath.Dir(file), "../../../native/desktop")
	}
	cmd := exec.Command(node, append([]string{filepath.Join(root, "tui", "main.cjs"), exe, version}, args...)...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	if useElectron {
		cmd.Env = append(os.Environ(), "ELECTRON_RUN_AS_NODE=1")
	}
	return cmd.Run()
}
