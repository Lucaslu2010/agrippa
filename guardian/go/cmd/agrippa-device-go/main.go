package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"agrippa/internal/device"
	"agrippa/internal/terminalchat"
)

var version = "dev"

const usage = "agrippa-device bridge [--profile PATH] [--disable-p2p] [--model-vault]"

func run(args []string) error {
	if len(args) == 0 || args[0] == "chat" || args[0] == "--server" || args[0] == "agent" || args[0] == "tui" || args[0] == "--en" || args[0] == "--zh" {
		return terminalchat.Run(args, version)
	}
	switch args[0] {
	case "--version", "-V":
		fmt.Println("Agrippa " + version)
		return nil
	case "--help", "-h", "help":
		fmt.Fprintln(os.Stderr, "Agrippa [agent] [--zh | --en]   Local terminal agent · /settings · /help\nAgrippa chat [--zh | --en] [--server HTTPS_ORIGIN]\n"+usage+"\nJSON-lines helper: login/resume/devices/sync/ping/logout/shutdown.")
		return nil
	case "bridge":
	default:
		return errors.New(usage)
	}
	var options device.Options
	for i := 1; i < len(args); i++ {
		switch args[i] {
		case "--profile":
			if options.Profile != "" || i+1 == len(args) || args[i+1] == "" {
				return errors.New("--profile requires one path")
			}
			i++
			options.Profile = args[i]
		case "--disable-p2p":
			options.DisableP2P = true
		case "--model-vault":
			options.ModelVault = true
		default:
			return errors.New("unknown bridge option")
		}
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	return device.Run(ctx, options, os.Stdin, os.Stdout)
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "Agrippa:", err)
		os.Exit(1)
	}
}
