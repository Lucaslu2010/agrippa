package main

import (
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"os"

	"agrippa/internal/central"
)

var assets fs.FS

func run() error {
	path := flag.String("assets", "", "Serve a local directory containing the website assets")
	flag.Parse()
	frontend := assets
	if *path != "" {
		frontend = os.DirFS(*path)
	}
	if frontend == nil {
		return errors.New("website assets are missing. Use build-agrippa-go.py central or pass --assets")
	}
	return central.Run(frontend)
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "Agrippa central:", err)
		os.Exit(1)
	}
}
