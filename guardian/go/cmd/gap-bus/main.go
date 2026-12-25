package main

import (
	"fmt"
	"os"

	"agrippa/internal/gap"
)

func main() {
	if err := gap.BusMain(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "gap-bus:", err)
		os.Exit(1)
	}
}
