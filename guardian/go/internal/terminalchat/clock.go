package terminalchat

import (
	"sync"
	"time"
)

var localClockLayout = sync.OnceValue(clockLayout)

func localTime(ms *int64) string {
	if ms == nil || *ms < 1 || *ms > 253_402_300_799_999 {
		return ""
	}
	return time.UnixMilli(*ms).Local().Format(localClockLayout())
}
