package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"

	"agrippa/internal/gap/worker"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	if err := worker.Main(ctx); err != nil {
		fmt.Fprintln(os.Stderr, "guardian-agent:", err)
		os.Exit(1)
	}
}
