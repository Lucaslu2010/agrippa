package main

import (
	"fmt"
	"os"

	"agrippa/internal/terminalchat"
)

var version = "dev"

func main() {
	if err := terminalchat.Run(os.Args[1:], version); err != nil {
		fmt.Fprintln(os.Stderr, "Agrippa:", err)
		os.Exit(1)
	}
}
