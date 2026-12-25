package guardianhub

import (
	"path/filepath"
	"testing"

	"agrippa/internal/gap"
)

func TestCancellationIsAnIntentUntilTheAssignedAgentReportsItsOutcome(t *testing.T) {
	path := filepath.Join(t.TempDir(), "private", "hub.json")
	store, err := openState(path)
	if err != nil {
		t.Fatal(err)
	}
	const id, conversation, assigned = "job", "conversation", "worker"
	if err := store.assign(id, conversation, assigned, "hub", data(object{"prompt": "fixture"})); err != nil {
		t.Fatal(err)
	}
	pending, err := store.cancel(id)
	if err != nil || pending.Cancellation == nil || pending.State != "assigned" {
		t.Fatalf("task cancellation was not saved as pending: %v", err)
	}
	store, err = openState(path)
	if err != nil {
		t.Fatal(err)
	}
	forged := conversationEvent{ID: "untrusted", Conversation: conversation, Source: "other-worker", Kind: "task_result", Content: data(object{"ok": true}), TaskID: gap.Pointer(id)}
	accepted, err := store.apply(forged, forged.Source, true)
	if err != nil || accepted {
		t.Fatalf("unassigned agent could change task state: %v", err)
	}
	outcome := conversationEvent{ID: "cancelled", Conversation: conversation, Source: assigned, Kind: "task_state", Content: data(object{"state": "cancelled"}), TaskID: gap.Pointer(id)}
	accepted, err = store.apply(outcome, assigned, true)
	if err != nil || !accepted {
		t.Fatalf("assigned agent's cancellation was not applied: %v", err)
	}
	finished, ok := store.task(id)
	if !ok || finished.State != "cancelled" || finished.Cancellation != nil {
		t.Fatal("terminal task did not clear cancellation intent")
	}
}

func TestSideCompletionReplaysTheSameEventAfterRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "private", "hub.json")
	store, err := openState(path)
	if err != nil {
		t.Fatal(err)
	}
	side, err := store.startSide("conversation", "synthetic instruction")
	if err != nil {
		t.Fatal(err)
	}
	original, err := store.compactSide(side.ID, "hub", []string{"completed"}, []string{}, []string{}, []string{})
	if err != nil {
		t.Fatal(err)
	}
	store, err = openState(path)
	if err != nil {
		t.Fatal(err)
	}
	replayed, err := store.compactSide(side.ID, "hub", []string{"replayed input"}, []string{}, []string{}, []string{})
	if err != nil || replayed.ID != original.ID || !sameJSON(replayed.Content, original.Content) {
		t.Fatalf("side completion did not reuse its original event: %v", err)
	}
	if count := len(store.conversation("conversation").Events); count != 1 {
		t.Fatalf("side completion replay inserted %d events", count)
	}
}
