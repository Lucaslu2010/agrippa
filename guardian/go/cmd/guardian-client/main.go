package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"agrippa/internal/gap"
	"github.com/coder/websocket"
)

var operations = map[string]struct{ request, response gap.Kind }{
	"list-conversations":   {gap.ListConversations, gap.ListConversations},
	"list-tasks":           {gap.ListTasks, gap.ListTasks},
	"inspect-task":         {gap.InspectTask, gap.InspectTask},
	"inspect-diagnostics":  {gap.InspectDiagnostics, gap.InspectDiagnostics},
	"list-artifacts":       {gap.ListArtifacts, gap.ListArtifacts},
	"inspect-artifact":     {gap.InspectArtifact, gap.InspectArtifact},
	"get-artifact":         {gap.ArtifactRequest, gap.ArtifactChunk},
	"list-devices":         {gap.ListDevices, gap.ListDevices},
	"list-models":          {gap.ListModels, gap.ListModels},
	"enable-model":         {gap.EnableModel, gap.EnableModel},
	"disable-model":        {gap.DisableModel, gap.DisableModel},
	"reorder-model":        {gap.ReorderModel, gap.ReorderModel},
	"list-providers":       {gap.ListProviders, gap.ListProviders},
	"get-settings-profile": {gap.GetSettingsProfile, gap.GetSettingsProfile},
	"sync-conversation":    {gap.SyncConversation, gap.ConversationEvent},
	"inspect-device":       {gap.InspectDevice, gap.InspectDevice},
	"send-message":         {gap.SendMessage, gap.SendMessage},
	"cancel-task":          {gap.TaskCancel, gap.TaskStatus},
	"continue-task":        {gap.TaskContinue, gap.TaskStatus},
	"sync-workspace":       {gap.SyncWorkspace, gap.SyncWorkspace},
	"start-side-task":      {gap.SideTaskStart, gap.SideTaskResult},
	"message-side-task":    {gap.SideTaskMessage, gap.SideTaskResult},
	"inspect-side-task":    {gap.InspectSideTask, gap.SideTaskResult},
	"list-side-tasks":      {gap.ListSideTasks, gap.SideTaskResult},
	"stop-side-task":       {gap.SideTaskStop, gap.SideTaskResult},
}

func rejectSettings(operation string) error {
	switch operation {
	case "put-settings-profile", "pull-settings-profile", "sync-settings-profile", "refresh-models",
		"create-provider", "update-provider", "pause-provider", "delete-provider", "test-provider",
		"provider-auth-start", "provider-auth-poll", "provider-auth-disconnect":
		return errors.New("settings mutations and credentials are local-settings-only; use guardian-hub settings show/import/refresh on the Hub host (import reads stdin)")
	}
	return nil
}

type client struct {
	conn   *gap.Conn
	server string
	key    gap.Key
}

func command(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return errors.New("usage: guardian-client <operation> [JSON]")
	}
	operation := args[0]
	if err := rejectSettings(operation); err != nil {
		return err
	}
	body := json.RawMessage("{}")
	if len(args) > 1 {
		body = json.RawMessage(args[1])
		if !json.Valid(body) {
			return errors.New("body must be valid JSON")
		}
	}
	selected, ok := operations[operation]
	if !ok {
		return fmt.Errorf("unknown operation %q", operation)
	}
	passphrase, ok := os.LookupEnv("GUARDIAN_KEY")
	if !ok {
		return errors.New("GUARDIAN_KEY is required")
	}
	id, ok := os.LookupEnv("GUARDIAN_CLIENT_ID")
	if !ok {
		id = "client-" + gap.NewID()
	}
	key := gap.DeriveKey(passphrase)
	conn, server, err := gap.ConnectBest(ctx, gap.ServersFromEnv(), id, key, []string{"client"})
	if err != nil {
		return err
	}
	defer conn.Close()
	fmt.Fprintln(os.Stderr, "connected to", server)
	c := client{conn, server, key}
	var fields struct {
		ConversationID *string `json:"conversation_id"`
		TaskID         *string `json:"task_id"`
		Cursor         *uint64 `json:"cursor"`
		Offset         uint64  `json:"offset"`
	}
	_ = json.Unmarshal(body, &fields)
	request := gap.NewDraft(id, "cap:hub", selected.request, body)
	request.ConversationID, request.TaskID = fields.ConversationID, fields.TaskID
	var response any
	switch operation {
	case "sync-conversation":
		if fields.ConversationID == nil {
			return errors.New("sync-conversation requires conversation_id")
		}
		cursor := loadCursor(server, *fields.ConversationID)
		if fields.Cursor != nil {
			cursor = *fields.Cursor
		}
		request.To = "bus"
		request.RelayCursor(cursor)
		response, err = c.sync(ctx, request, *fields.ConversationID, cursor)
	case "get-artifact":
		response, err = c.artifact(ctx, body, fields.TaskID, fields.Offset)
	default:
		response, err = c.request(ctx, request, selected.response, "client request")
	}
	if err != nil {
		return err
	}
	encoder := json.NewEncoder(os.Stdout)
	encoder.SetEscapeHTML(false)
	encoder.SetIndent("", "  ")
	return encoder.Encode(response)
}

func (c client) request(ctx context.Context, draft gap.Draft, response gap.Kind, label string) (json.RawMessage, error) {
	ctx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	if err := c.conn.SendDraft(ctx, draft); err != nil {
		return nil, err
	}
	for {
		delivery, body, err := c.conn.Receive(ctx)
		if err != nil {
			if ctx.Err() != nil {
				return nil, fmt.Errorf("%s timed out", label)
			}
			return nil, err
		}
		frame := delivery.Frame
		if frame.Kind != gap.DeliveryAck {
			_ = c.conn.Acknowledge(ctx, frame)
		}
		if frame.ReplyTo != nil && *frame.ReplyTo == draft.ID && frame.Kind == response {
			return body, nil
		}
	}
}

func (c client) sync(ctx context.Context, draft gap.Draft, conversation string, cursor uint64) (any, error) {
	if err := c.conn.SendDraft(ctx, draft); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	events := []json.RawMessage{}
	for ctx.Err() == nil {
		message, body, err := c.conn.Receive(ctx)
		if err != nil {
			if ctx.Err() != nil || websocket.CloseStatus(err) != -1 {
				break
			}
			return nil, err
		}
		frame := message.Frame
		if frame.ConversationID != nil && *frame.ConversationID == conversation {
			if frame.Kind == gap.ConversationEvent {
				events = append(events, body)
			}
			if message.RelayCursor != nil {
				cursor = max(cursor, *message.RelayCursor)
			}
		}
		if frame.Kind != gap.DeliveryAck {
			_ = c.conn.Acknowledge(ctx, frame)
		}
	}
	if err := saveCursor(c.server, conversation, cursor); err != nil {
		return nil, err
	}
	return map[string]any{"events": events, "cursor": cursor}, nil
}

func (c client) artifact(ctx context.Context, body json.RawMessage, task *string, offset uint64) (any, error) {
	var fields map[string]json.RawMessage
	if json.Unmarshal(body, &fields) != nil || fields == nil {
		return nil, errors.New("artifact request body must be a JSON object")
	}
	var data []byte
	for {
		fields["offset"], _ = json.Marshal(offset)
		fields["chunk_size"] = json.RawMessage("1048576")
		draft := gap.NewDraft(c.conn.ID(), "cap:hub", gap.ArtifactRequest, fields)
		draft.TaskID = task
		raw, err := c.request(ctx, draft, gap.ArtifactChunk, "artifact chunk request")
		if err != nil {
			return nil, err
		}
		var chunk struct {
			Error    string          `json:"error"`
			Artifact json.RawMessage `json:"artifact"`
			Offset   *uint64         `json:"offset"`
			Data     *string         `json:"data_base64"`
		}
		var artifact struct {
			Size *uint64 `json:"size"`
		}
		if err := json.Unmarshal(raw, &chunk); err != nil {
			return nil, err
		}
		if chunk.Error != "" {
			return nil, fmt.Errorf("artifact download failed: %s", chunk.Error)
		}
		if json.Unmarshal(chunk.Artifact, &artifact) != nil || artifact.Size == nil || chunk.Offset == nil || chunk.Data == nil {
			return nil, errors.New("artifact chunk omitted metadata, offset or data")
		}
		if *chunk.Offset != offset {
			return nil, fmt.Errorf("artifact chunk offset mismatch: requested %d, got %d", offset, *chunk.Offset)
		}
		part, err := base64.StdEncoding.Strict().DecodeString(*chunk.Data)
		if err != nil {
			return nil, errors.New("invalid artifact chunk base64")
		}
		if len(part) == 0 && offset < *artifact.Size {
			return nil, errors.New("artifact chunk made no progress")
		}
		if offset > *artifact.Size || uint64(len(part)) > *artifact.Size-offset {
			return nil, errors.New("artifact chunk exceeds advertised size")
		}
		data = append(data, part...)
		offset += uint64(len(part))
		if offset == *artifact.Size {
			return map[string]any{"artifact": chunk.Artifact, "offset": 0, "data_base64": base64.StdEncoding.EncodeToString(data)}, nil
		}
	}
}

func cursorPath() string {
	if configured, found := os.LookupEnv("GUARDIAN_CLIENT_STATE"); found {
		return configured
	}
	home, err := os.UserHomeDir()
	if err != nil {
		home = "."
	}
	return filepath.Join(home, ".guardian", "client-cursors.json")
}

func cursorKey(server, conversation string) string {
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	enc.SetEscapeHTML(false)
	_ = enc.Encode([]string{"relay-v2", server, conversation})
	return string(bytes.TrimSuffix(out.Bytes(), []byte("\n")))
}

func readCursors() (map[string]uint64, error) {
	cursors := make(map[string]uint64)
	raw, err := gap.ReadPrivate(cursorPath(), 16*1024*1024)
	if errors.Is(err, os.ErrNotExist) {
		return cursors, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(raw, &cursors); err != nil || cursors == nil {
		return nil, errors.New("parse client relay cursors (preserve malformed state for explicit repair)")
	}
	return cursors, nil
}

func loadCursor(server, conversation string) uint64 {
	cursors, _ := readCursors()
	return cursors[cursorKey(server, conversation)]
}

func saveCursor(server, conversation string, cursor uint64) error {
	cursors, err := readCursors()
	if err != nil {
		return err
	}
	key := cursorKey(server, conversation)
	cursors[key] = max(cursors[key], cursor)
	raw, err := json.MarshalIndent(cursors, "", "  ")
	if err != nil {
		return err
	}
	return gap.WritePrivateAtomic(cursorPath(), raw)
}

func main() {
	if err := command(context.Background(), os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "guardian-client:", err)
		os.Exit(1)
	}
}
