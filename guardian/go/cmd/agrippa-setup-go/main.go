//go:build agrippa_setup

package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"time"

	"agrippa/internal/setup"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	wailsruntime "github.com/wailsapp/wails/v2/pkg/runtime"
)

var assets fs.FS
var buildCommit, buildBranch string

type Installer struct {
	controller *setup.Controller
	ctx        context.Context
}

func (app *Installer) GetMode() string         { return app.controller.Mode() }
func (app *Installer) GetLogPath() string      { return app.controller.LogPath() }
func (app *Installer) GetHome() string         { return app.controller.Home() }
func (app *Installer) GetStatus() setup.Status { return app.controller.GetStatus() }
func (app *Installer) OpenLogDir() error       { return app.controller.OpenLogDir() }
func (app *Installer) StartUpdate() error      { return app.controller.StartUpdate() }
func (app *Installer) CancelInstall() error    { return app.controller.CancelInstall() }
func (app *Installer) StartInstall(args setup.InstallArgs) error {
	return app.controller.StartInstall(args)
}
func (app *Installer) LaunchDesktop(root string) error {
	if err := app.controller.LaunchDesktop(root); err != nil {
		return err
	}
	wailsruntime.Quit(app.ctx)
	return nil
}

func (app *Installer) emit(event setup.Event) {
	wailsruntime.EventsEmit(app.ctx, "bootstrap", event)
	if app.controller.Mode() == "update" && event.Type == "complete" {
		time.AfterFunc(600*time.Millisecond, func() { wailsruntime.Quit(app.ctx) })
	}
}

func run(args []string) error {
	var update, repair, reinstall bool
	var appAssets string
	settings := setup.Options{Mode: "install", Pin: setup.Pin{Commit: buildCommit, Branch: buildBranch}}
	flags := flag.NewFlagSet("Agrippa Setup", flag.ContinueOnError)
	flags.BoolVar(&update, "update", false, "Update the installed desktop")
	flags.BoolVar(&repair, "repair", false, "Open setup even when Agrippa is installed")
	flags.BoolVar(&reinstall, "reinstall", false, "Open setup even when Agrippa is installed")
	flags.StringVar(&settings.Pin.Commit, "commit", buildCommit, "Install a pinned commit")
	flags.StringVar(&settings.Pin.Branch, "branch", buildBranch, "Install or update a branch")
	flags.StringVar(&settings.TargetApp, "target-app", "", "App to reopen after updating")
	flags.IntVar(&settings.DesktopPID, "desktop-pid", 0, "Desktop process to wait for before updating")
	flags.StringVar(&appAssets, "assets", "", "Use a local directory containing the installer UI")
	if err := flags.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	settings.Repair = repair || reinstall
	if update {
		settings.Mode = "update"
	}
	home, err := filepath.Abs(setup.Home())
	if err != nil {
		return err
	}
	if runtime.GOOS == "darwin" && !update && !settings.Repair {
		if err := setup.LaunchInstalled(home, true); err == nil {
			return nil
		}
	}
	var frontend = assets
	if appAssets != "" {
		frontend = os.DirFS(appAssets)
	}
	if frontend == nil {
		return errors.New("installer UI assets are missing. Use build-agrippa-go.py setup or pass --assets")
	}
	if _, err := fs.Stat(frontend, "index.html"); err != nil {
		return fmt.Errorf("installer UI index.html: %w", err)
	}
	var logOutput io.Writer = os.Stderr
	logDir := filepath.Join(home, "logs")
	if err := os.MkdirAll(logDir, 0o700); err == nil {
		if file, err := os.OpenFile(filepath.Join(logDir, "bootstrap-installer.log"), os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600); err == nil {
			defer file.Close()
			logOutput = file
		}
	}
	app := &Installer{}
	app.controller, err = setup.New(settings, home, app.emit, log.New(logOutput, "", log.LstdFlags))
	if err != nil {
		return err
	}
	return wails.Run(&options.App{
		Title: "Agrippa", Width: 880, Height: 620, MinWidth: 720, MinHeight: 520,
		StartHidden: true,
		AssetServer: &assetserver.Options{Assets: frontend},
		Bind:        []any{app},
		OnStartup:   func(ctx context.Context) { app.ctx = ctx },
		OnDomReady:  wailsruntime.WindowShow,
	})
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "Agrippa Setup:", err)
		os.Exit(1)
	}
}
