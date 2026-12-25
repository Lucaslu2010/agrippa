package setup

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

type Event struct {
	Type            string       `json:"type"`
	Stages          []Stage      `json:"stages,omitempty"`
	ProtocolVersion *int         `json:"protocolVersion"`
	Name            string       `json:"name,omitempty"`
	Stage           string       `json:"stage,omitempty"`
	State           string       `json:"state,omitempty"`
	DurationMS      *int64       `json:"durationMs,omitempty"`
	Result          *StageResult `json:"result,omitempty"`
	Error           string       `json:"error,omitempty"`
	Line            string       `json:"line,omitempty"`
	Stream          string       `json:"stream,omitempty"`
	InstallRoot     string       `json:"installRoot,omitempty"`
	Marker          *Receipt     `json:"marker"`
}

type Status struct {
	Running     bool    `json:"running"`
	Completed   bool    `json:"completed"`
	InstallRoot *string `json:"install_root"`
	LastError   *string `json:"last_error"`
}

type Options struct {
	Mode       string
	Repair     bool
	Pin        Pin
	TargetApp  string
	DesktopPID int
}

type InstallArgs struct {
	Commit         string `json:"commit"`
	Branch         string `json:"branch"`
	IncludeDesktop *bool  `json:"include_desktop"`
}

type Controller struct {
	options Options
	home    string
	emit    func(Event)
	logger  *log.Logger
	mu      sync.Mutex
	status  Status
	cancel  context.CancelFunc
}

func New(options Options, home string, emit func(Event), logger *log.Logger) (*Controller, error) {
	if options.Mode != "install" && options.Mode != "update" {
		return nil, fmt.Errorf("invalid setup mode %q", options.Mode)
	}
	absoluteHome, err := filepath.Abs(home)
	if err != nil {
		return nil, err
	}
	return &Controller{options: options, home: absoluteHome, emit: emit, logger: logger}, nil
}

func (controller *Controller) Mode() string { return controller.options.Mode }
func (controller *Controller) Home() string { return controller.home }
func (controller *Controller) LogPath() string {
	return filepath.Join(controller.home, "logs", "bootstrap-installer.log")
}
func (controller *Controller) OpenLogDir() error {
	return openDirectory(filepath.Dir(controller.LogPath()))
}

func (controller *Controller) GetStatus() Status {
	controller.mu.Lock()
	defer controller.mu.Unlock()
	return controller.status
}

func (controller *Controller) StartInstall(args InstallArgs) error {
	if controller.Mode() != "install" {
		return errors.New("installer was launched in update mode")
	}
	pin := controller.options.Pin
	if args.Commit != "" {
		pin.Commit = args.Commit
	}
	if args.Branch != "" {
		pin.Branch = args.Branch
	}
	if (pin.Commit != "" && !shaPattern.MatchString(pin.Commit)) || (pin.Branch != "" && !validRef(pin.Branch)) {
		return errors.New("invalid install pin")
	}
	includeDesktop := args.IncludeDesktop == nil || *args.IncludeDesktop
	return controller.start(func(ctx context.Context) (*Receipt, error) {
		return controller.install(ctx, pin, includeDesktop)
	})
}

func (controller *Controller) StartUpdate() error {
	if controller.Mode() != "update" {
		return errors.New("installer was launched in install mode")
	}
	return controller.start(func(ctx context.Context) (*Receipt, error) {
		return nil, controller.update(ctx)
	})
}

func (controller *Controller) CancelInstall() error {
	if controller.Mode() != "install" {
		return errors.New("updates cannot be cancelled from the installer")
	}
	controller.mu.Lock()
	defer controller.mu.Unlock()
	if controller.cancel != nil {
		controller.cancel()
	}
	return nil
}

func (controller *Controller) LaunchDesktop(root string) error {
	status := controller.GetStatus()
	if !status.Completed || status.InstallRoot == nil || *status.InstallRoot != root {
		return errors.New("finish installing Agrippa before opening the desktop")
	}
	return LaunchInstalled(controller.home, true)
}

func (controller *Controller) event(event Event) { controller.emit(event) }

func (controller *Controller) output(stage, stream, line string) {
	if controller.logger != nil {
		controller.logger.Printf("%s %s %s", stage, stream, line)
	}
	controller.event(Event{Type: "log", Stage: stage, Line: line, Stream: stream})
}

type stageError struct{ stage, message string }

func (e stageError) Error() string { return e.message }

func (controller *Controller) start(run func(context.Context) (*Receipt, error)) error {
	controller.mu.Lock()
	defer controller.mu.Unlock()
	if controller.status.Running {
		return errors.New("Setup is already running")
	}
	ctx, cancel := context.WithCancel(context.Background())
	controller.cancel = cancel
	controller.status = Status{Running: true}
	go func() {
		defer cancel()
		root := installRoot(controller.home)
		var receipt *Receipt
		err := os.MkdirAll(controller.home, 0o700)
		if err == nil {
			receipt, err = run(ctx)
		}
		controller.mu.Lock()
		controller.cancel = nil
		if err == nil {
			controller.status = Status{Completed: true, InstallRoot: &root}
		} else {
			msg := err.Error()
			controller.status = Status{LastError: &msg}
		}
		controller.mu.Unlock()
		if err == nil {
			controller.event(Event{Type: "complete", InstallRoot: root, Marker: receipt})
			return
		}
		var failure stageError
		errors.As(err, &failure)
		controller.event(Event{Type: "failed", Stage: failure.stage, Error: strings.TrimSpace(err.Error())})
	}()
	return nil
}
