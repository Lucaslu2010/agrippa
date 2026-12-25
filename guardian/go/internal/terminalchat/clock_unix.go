//go:build !windows

package terminalchat

import (
	"os"
	"os/exec"
	"runtime"
	"strings"
)

func clockLayout() string {
	if runtime.GOOS == "darwin" {
		out, err := exec.Command("/usr/bin/defaults", "read", "-g", "AppleICUForce24HourTime").Output()
		if err == nil {
			switch strings.TrimSpace(string(out)) {
			case "1":
				return "15:04"
			case "0":
				return "3:04 PM"
			}
		}
	}
	desktop := strings.ToLower(os.Getenv("XDG_CURRENT_DESKTOP"))
	var schema string
	switch {
	case strings.Contains(desktop, "cinnamon"):
		schema = "org.cinnamon.desktop.interface"
	case strings.Contains(desktop, "gnome"), strings.Contains(desktop, "unity"), strings.Contains(desktop, "pantheon"):
		schema = "org.gnome.desktop.interface"
	}
	if schema != "" {
		out, err := exec.Command("/usr/bin/gsettings", "get", schema, "clock-format").Output()
		if err == nil {
			switch strings.TrimSpace(string(out)) {
			case "'12h'":
				return "3:04 PM"
			case "'24h'":
				return "15:04"
			}
		}
	}
	if out, err := exec.Command("/usr/bin/locale", "t_fmt").Output(); err == nil {
		for _, directive := range []string{"%r", "%I", "%l", "%p", "%P"} {
			if strings.Contains(string(out), directive) {
				return "3:04 PM"
			}
		}
	}
	return "15:04"
}
