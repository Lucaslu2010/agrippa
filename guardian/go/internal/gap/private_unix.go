//go:build unix

package gap

import (
	"errors"
	"os"
	"syscall"

	"golang.org/x/sys/unix"
)

func checkDirectoryMode(path string, info os.FileInfo, repair bool) error {
	if int(info.Sys().(*syscall.Stat_t).Uid) != os.Geteuid() {
		return errors.New("private directory is owned by another user")
	}
	if repair {
		return os.Chmod(path, 0o700)
	}
	if info.Mode().Perm()&0o077 != 0 {
		return errors.New("state parent must be private (0700); use a dedicated state directory")
	}
	return nil
}

func checkOwnerAndLinks(info os.FileInfo) error {
	stat := info.Sys().(*syscall.Stat_t)
	if int(stat.Uid) != os.Geteuid() || stat.Nlink != 1 {
		return errors.New("private state must be owned by the current user and have no hard links")
	}
	return nil
}

func openPrivate(path string, flags int) (*os.File, error) {
	fd, err := unix.Open(path, flags|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0o600)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: path, Err: err}
	}
	return os.NewFile(uintptr(fd), path), nil
}
func setPrivateMode(file *os.File) error { return file.Chmod(0o600) }

func syncDirectory(path string) error {
	dir, err := os.Open(path)
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}
