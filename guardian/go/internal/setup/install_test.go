//go:build !windows

package setup

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestInstallRunsManifestStagesAndPublishesReceipt(t *testing.T) {
	home := filepath.Join(t.TempDir(), "profile")
	repo := t.TempDir()
	if err := os.Mkdir(filepath.Join(repo, "scripts"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AGRIPPA_SETUP_DEV_REPO_ROOT", repo)
	script := `#!/bin/bash
set -eu
test "$PWD" = "$AGRIPPA_HOME"
case "$1" in
  -Manifest)
    printf '%s\n' '{"protocol_version":1,"stages":[{"name":"repository","title":"Download","category":"runtime","needs_user_input":false},{"name":"setup","title":"Setup","category":"configuration","needs_user_input":true}]}' ;;
  -Stage)
    test "$3" = -NonInteractive && test "$4" = -Json
    case "$2" in
      repository)
        mkdir -p "$AGRIPPA_HOME/agrippa-runtime"
        echo '{"stage":"repository","ok":true}' ;;
      setup) echo '{"stage":"setup","ok":true,"skipped":true}' ;;
      *) exit 1 ;;
    esac ;;
  *) exit 1 ;;
esac`
	if err := os.WriteFile(filepath.Join(repo, "scripts/install.sh"), []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}
	events := make(chan Event, 16)
	controller, err := New(Options{Mode: "install", Pin: Pin{Commit: "0123456", Branch: "main"}}, home, func(event Event) {
		events <- event
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := controller.StartInstall(InstallArgs{}); err != nil {
		t.Fatal(err)
	}
	deadline := time.After(10 * time.Second)
	var succeeded, skipped bool
	for {
		select {
		case event := <-events:
			switch event.Type {
			case "stage":
				succeeded = succeeded || (event.Name == "repository" && event.State == "succeeded")
				skipped = skipped || (event.Name == "setup" && event.State == "skipped")
			case "failed":
				t.Fatal(event.Error)
			case "complete":
				if !succeeded || !skipped || !controller.GetStatus().Completed {
					t.Fatal("setup reported completion before reaching terminal stage states")
				}
				data, err := os.ReadFile(filepath.Join(event.InstallRoot, ".agrippa-bootstrap-complete"))
				if err != nil {
					t.Fatal(err)
				}
				var actual Receipt
				if err := json.Unmarshal(data, &actual); err != nil || actual.PinnedCommit == nil || *actual.PinnedCommit != "0123456" {
					t.Fatalf("invalid receipt: %s (%v)", data, err)
				}
				return
			}
		case <-deadline:
			t.Fatal("setup did not complete")
		}
	}
}
