//go:build unix

package device

import (
	"os"
	"syscall"
)

const profileOpenFlags = syscall.O_NOFOLLOW | syscall.O_NONBLOCK

func privateFile(info os.FileInfo) bool { return info.Mode().Perm()&0077 == 0 }
func privateDir(info os.FileInfo) bool {
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && info.IsDir() && stat.Uid == uint32(os.Geteuid()) && info.Mode().Perm()&0077 == 0
}
func regularFile(info os.FileInfo) bool {
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && info.Mode().IsRegular() && stat.Uid == uint32(os.Geteuid()) && stat.Nlink == 1
}
func syncProfileDir(parent *os.Root) error {
	file, err := parent.Open(".")
	if err != nil {
		return err
	}
	defer file.Close()
	return file.Sync()
}
