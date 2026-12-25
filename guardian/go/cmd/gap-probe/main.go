package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"

	"agrippa/internal/gap"
	"github.com/coder/websocket"
)

func command(ctx context.Context, args []string) error {
	passphrase, ok := os.LookupEnv("GUARDIAN_KEY")
	if !ok {
		return errors.New("GUARDIAN_KEY must be set")
	}
	key := gap.DeriveKey(passphrase)
	id, ok := os.LookupEnv("GUARDIAN_PROBE_ID")
	if !ok {
		id = "probe-" + gap.NewID()
	}
	server := "ws://127.0.0.1:9500"
	if value, ok := os.LookupEnv("GUARDIAN_BUS"); ok {
		server = value
	}
	connection, err := gap.Connect(ctx, server, id, key, nil, gap.EnvTransportPolicy())
	if err != nil {
		return err
	}
	defer connection.Close()
	target := args[1]
	if args[0] == "ask" {
		if err := connection.Send(ctx, target, gap.Ask, map[string]string{"q": "projects"}); err != nil {
			return err
		}
	} else {
		var body map[string]string
		switch args[0] {
		case "task":
			if len(args) < 4 {
				return errors.New("need <project> and <prompt>")
			}
			tool := "claude"
			if len(args) > 4 {
				tool = args[4]
			}
			body = map[string]string{"project": args[2], "prompt": args[3], "tool": tool}
			if session, ok := os.LookupEnv("GUARDIAN_SESSION"); ok {
				body["session"] = session
			}
		case "term":
			if len(args) < 4 {
				return errors.New("need <session> and <line>")
			}
			body = map[string]string{"terminal": args[2], "prompt": args[3]}
		default:
			return errors.New("unknown probe command")
		}
		task := gap.NewDraft(id, target, gap.TaskSend, body)
		task.ConversationID = gap.Pointer(gap.NewID())
		task.TaskID = gap.Pointer(gap.NewID())
		if err := connection.SendDraft(ctx, task); err != nil {
			return err
		}
	}
	for {
		delivery, body, err := connection.Receive(ctx)
		if err != nil {
			if status := websocket.CloseStatus(err); status == websocket.StatusNormalClosure || status == websocket.StatusGoingAway {
				return nil
			}
			return err
		}
		frame := delivery.Frame
		if frame.Kind != gap.DeliveryAck {
			_ = connection.Acknowledge(ctx, frame)
		}
		var formatted bytes.Buffer
		if err := json.Indent(&formatted, body, "", "  "); err != nil {
			return err
		}
		var diagnosticName strings.Builder
		for part := range strings.SplitSeq(string(frame.Kind), "_") {
			diagnosticName.WriteString(strings.ToUpper(part[:1]))
			diagnosticName.WriteString(part[1:])
		}
		fmt.Printf("%s %s\n", diagnosticName.String(), formatted.Bytes())
		if frame.Kind == gap.Answer || frame.Kind == gap.TaskResult {
			return nil
		}
	}
}

func main() {
	if len(os.Args) < 3 {
		fmt.Fprintln(os.Stderr, "usage: gap-probe ask <agent> | gap-probe task <agent> <project> <prompt> [tool]")
		os.Exit(2)
	}
	if err := command(context.Background(), os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "gap-probe:", err)
		os.Exit(1)
	}
}
