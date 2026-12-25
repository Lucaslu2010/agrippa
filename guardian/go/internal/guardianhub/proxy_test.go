//go:build unix

package guardianhub

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const proxyFixtureEnv = "AGRIPPA_TEST_HUB_PROXY_LISTEN"

func TestManagedProxyWaitsForAndClosesOwnedProcess(t *testing.T) {
	reserved, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := reserved.Addr().String()
	if err := reserved.Close(); err != nil {
		t.Fatal(err)
	}
	t.Setenv(proxyFixtureEnv, address)
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	testPath := "'" + strings.ReplaceAll(program, "'", "'\\''") + "'"
	script := filepath.Join(t.TempDir(), "proxy.sh")
	if err := os.WriteFile(script, []byte("exec "+testPath+" -test.run '^TestHubProxyFixtureProcess$'\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	stop, err := startManagedProxy(ctx, &proxyConfig{
		Mode: proxyGuardian, Route: routeProxy, Executable: "/bin/sh", ConfigPath: script,
		ProxyURL: "http://" + address, ReadinessAddr: address,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	conn, err := net.DialTimeout("tcp", address, time.Second)
	if err != nil {
		t.Fatalf("readiness returned before a live listener: %v", err)
	}
	conn.Close()
	stop()
	conn, err = net.DialTimeout("tcp", address, 100*time.Millisecond)
	if err == nil {
		conn.Close()
		t.Fatal("managed child survived stop")
	}
}

func TestHubProxyFixtureProcess(t *testing.T) {
	address, present := os.LookupEnv(proxyFixtureEnv)
	if !present {
		return
	}
	listener, err := net.Listen("tcp", address)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	for {
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		conn.Close()
	}
}
