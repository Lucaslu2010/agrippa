package guardianhub

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	proxyGuardian        = "guardian"
	routeProxy           = "proxy"
	routeDirectThenProxy = "direct_then_proxy"
)

type proxyConfig struct {
	Mode          string `toml:"mode"`
	Route         string `toml:"route"`
	Executable    string `toml:"executable"`
	ConfigPath    string `toml:"config_path"`
	ProxyURL      string `toml:"proxy_url"`
	ReadinessAddr string `toml:"readiness_addr"`
}

func parseProxyURL(value string) (*url.URL, error) {
	invalid := errors.New("refusing invalid or non-loopback proxy URL")
	raw := strings.TrimSpace(value)
	proxy, err := url.Parse(raw)
	if err != nil || proxy.Opaque != "" {
		return nil, invalid
	}
	switch proxy.Scheme {
	case "http", "https", "socks5", "socks5h":
	default:
		return nil, invalid
	}
	if !strings.HasPrefix(raw, proxy.Scheme+"://") {
		return nil, invalid
	}
	switch proxy.Hostname() {
	case "localhost", "127.0.0.1", "::1":
	default:
		return nil, invalid
	}
	if port := proxy.Port(); port != "" {
		if n, err := strconv.ParseUint(port, 10, 16); err != nil || n == 0 {
			return nil, invalid
		}
	}
	return proxy, nil
}

func validateProxyConfig(config *proxyConfig) error {
	if config == nil {
		return nil
	}
	switch config.Mode {
	case "", "disabled", proxyGuardian:
	default:
		return errors.New("invalid Hub proxy mode")
	}
	switch config.Route {
	case "", "direct", routeProxy, routeDirectThenProxy:
	default:
		return errors.New("invalid Hub proxy route")
	}
	addr, err := netip.ParseAddrPort(config.ReadinessAddr)
	if err != nil || config.Executable == "" || config.ConfigPath == "" || config.ProxyURL == "" {
		return errors.New("invalid Hub proxy configuration")
	}
	if config.Mode != proxyGuardian {
		return nil
	}
	if !addr.Addr().IsLoopback() {
		return errors.New("refusing non-loopback proxy readiness address")
	}
	_, err = parseProxyURL(config.ProxyURL)
	return err
}

// Start and supervise only the process this Hub creates. No system proxy
// setting or process environment is changed.
func startManagedProxy(ctx context.Context, config *proxyConfig) (func(), error) {
	if err := validateProxyConfig(config); err != nil {
		return nil, err
	}
	if config == nil || config.Mode != proxyGuardian {
		return func() {}, nil
	}
	settings := *config
	ctx, cancel := context.WithCancel(ctx)
	current, err := launchProxy(ctx, settings)
	if err != nil {
		cancel()
		return nil, err
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		tick := time.NewTicker(5 * time.Second)
		defer tick.Stop()
		for ctx.Err() == nil {
			select {
			case <-ctx.Done():
			case <-tick.C:
				if current.running() {
					continue
				}
				replacement, err := launchProxy(ctx, settings)
				if err == nil {
					current = replacement
					fmt.Fprintln(os.Stderr, "[proxy] Guardian-managed mihomo restarted")
				} else if ctx.Err() == nil {
					fmt.Fprintf(os.Stderr, "[proxy] health/restart failed: %v\n", err)
				}
			}
		}
		current.close()
	}()
	stop := sync.OnceFunc(func() {
		cancel()
		<-done
	})
	return stop, nil
}

type proxyChild struct {
	process *os.Process
	done    chan struct{}
	err     error
}

func (p *proxyChild) running() bool {
	select {
	case <-p.done:
		return false
	default:
		return true
	}
}

func (p *proxyChild) close() {
	if p.running() {
		_ = p.process.Kill()
	}
	<-p.done
}

func launchProxy(ctx context.Context, config proxyConfig) (*proxyChild, error) {
	command := exec.CommandContext(ctx, config.Executable, "-f", config.ConfigPath)
	if err := command.Start(); err != nil {
		return nil, errors.New("start mihomo")
	}
	child := &proxyChild{process: command.Process, done: make(chan struct{})}
	go func() {
		child.err = command.Wait()
		close(child.done)
	}()
	ready, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	dialer := net.Dialer{Timeout: 200 * time.Millisecond}
	for {
		if !child.running() {
			return nil, earlyExit(child.err)
		}
		conn, err := dialer.DialContext(ready, "tcp", config.ReadinessAddr)
		if err == nil {
			conn.Close()
			if !child.running() {
				return nil, earlyExit(child.err)
			}
			return child, nil
		}
		select {
		case <-child.done:
			return nil, earlyExit(child.err)
		case <-ready.Done():
			child.close()
			return nil, fmt.Errorf("mihomo did not become ready at %s", config.ReadinessAddr)
		case <-tick.C:
		}
	}
}

func earlyExit(err error) error {
	var status *exec.ExitError
	if errors.As(err, &status) {
		return fmt.Errorf("mihomo exited before becoming ready (status %d)", status.ExitCode())
	}
	return errors.New("mihomo exited before becoming ready")
}
