package terminalchat

import (
	"strings"

	"golang.org/x/sys/windows/registry"
)

func clockLayout() string {
	key, err := registry.OpenKey(registry.CURRENT_USER, `Control Panel\International`, registry.QUERY_VALUE)
	if err == nil {
		defer key.Close()
		pattern, _, err := key.GetStringValue("sShortTime")
		if err == nil && strings.ContainsRune(pattern, 'h') {
			return "3:04 PM"
		}
	}
	return "15:04"
}
