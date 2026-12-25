//go:build unix

package worker

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"agrippa/internal/gap"
)

func testPrivateDirectory(t *testing.T) string {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestTaskRestartDoesNotAcceptReplayAsNewWork(t *testing.T) {
	root := testPrivateDirectory(t)
	state := filepath.Join(root, "agent-tasks.json")
	store, err := openTaskStore(state)
	if err != nil {
		t.Fatal(err)
	}
	frame := gap.Frame{ID: "request", From: "hub", TaskID: gap.Pointer("task"), ConversationID: gap.Pointer("conversation")}
	body := json.RawMessage(`{"project":"test","prompt":"use fixture"}`)
	var fields requestBody
	if err := json.Unmarshal(body, &fields); err != nil {
		t.Fatal(err)
	}
	if err := store.store(newTask(frame, body, fields)); err != nil {
		t.Fatal(err)
	}
	store, err = openTaskStore(state)
	if err != nil {
		t.Fatal(err)
	}
	prior, err := store.existing(frame, json.RawMessage(`{"prompt":"use fixture","project":"test"}`))
	if err != nil || prior == nil || prior.State != "failed" || prior.Attempts[0].Finished == nil {
		t.Fatalf("restart allowed task to run again: %+v, %v", prior, err)
	}
	if _, err := store.existing(frame, json.RawMessage(`{"prompt":"different","project":"test"}`)); err == nil {
		t.Fatal("durable task accepted a conflicting payload")
	}
}

func TestWorkspaceReceivePublishesOnlyFullMatchingContent(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "workspace")
	if err := os.Symlink(testPrivateDirectory(t), dir); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(dir, "folder", "notes.txt")
	before, after := []byte("previous"), []byte("new content")
	if err := os.Mkdir(filepath.Dir(target), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, before, 0o600); err != nil {
		t.Fatal(err)
	}
	expected := digest(before)
	send := func(offset int, data []byte) (bool, error) {
		return applyChunk(dir, chunk{WorkspaceID: "fixture", Path: "folder/notes.txt", Content: digest(after),
			Offset: uint64(offset), Total: uint64(len(after)), Hash: digest(data),
			Data: base64.StdEncoding.EncodeToString(data)}, &expected)
	}
	if committed, err := send(0, after[:3]); committed || err != nil {
		t.Fatalf("first chunk: %v, %v", committed, err)
	}
	if data, err := os.ReadFile(target); err != nil || string(data) != string(before) {
		t.Fatalf("partial upload changed destination: %s, %v", data, err)
	}
	if committed, err := send(3, after[3:]); !committed || err != nil {
		t.Fatalf("final chunk: %v, %v", committed, err)
	}
	if data, err := os.ReadFile(target); err != nil || string(data) != string(after) {
		t.Fatalf("completed upload mismatch: %s, %v", data, err)
	}
	if removed, err := applyDeletion(dir, "folder/notes.txt", &expected); removed || err == nil {
		t.Fatalf("divergent base was deleted: %v, %v", removed, err)
	}
	if removed, err := applyDeletion(dir, "folder/notes.txt", gap.Pointer(digest(after))); !removed || err != nil {
		t.Fatalf("matching base was not deleted: %v, %v", removed, err)
	}
}
