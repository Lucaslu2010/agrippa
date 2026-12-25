package gap

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

func createDirectory(path string) error {
	if _, err := os.Lstat(path); err == nil {
		return nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	parent := filepath.Dir(path)
	if err := createDirectory(parent); err != nil {
		return err
	}
	info, err := os.Lstat(parent)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return errors.New("private directory parent must be a directory, not a symlink")
	}
	if err := os.Mkdir(path, 0o700); err != nil {
		if errors.Is(err, os.ErrExist) {
			return checkDirectory(path, false)
		}
		return err
	}
	return nil
}

func checkDirectory(path string, repair bool) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return errors.New("private parent must be a directory, not a symlink")
	}
	return checkDirectoryMode(path, info, repair)
}

func EnsurePrivateDir(path string) error {
	if err := createDirectory(path); err != nil {
		return err
	}
	return checkDirectory(path, true)
}

func CheckPrivateParent(path string) error {
	parent := filepath.Dir(path)
	if err := createDirectory(parent); err != nil {
		return err
	}
	return checkDirectory(parent, false)
}

func regularOwned(info os.FileInfo) error {
	if !info.Mode().IsRegular() {
		return errors.New("private state must be a regular file, not a symlink")
	}
	return checkOwnerAndLinks(info)
}

func checkExisting(path string) (bool, error) {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, regularOwned(info)
}

func openedPrivate(file *os.File) error {
	info, err := file.Stat()
	if err != nil {
		return err
	}
	if err := regularOwned(info); err != nil {
		return err
	}
	return setPrivateMode(file)
}

func EnsurePrivateFile(path string) (bool, error) {
	if err := CheckPrivateParent(path); err != nil {
		return false, err
	}
	exists, err := checkExisting(path)
	if err != nil || !exists {
		return exists, err
	}
	file, err := openPrivate(path, os.O_RDONLY)
	if err != nil {
		return false, err
	}
	defer file.Close()
	return true, openedPrivate(file)
}

// PreparePrivateDatabase closes the validation descriptor before SQLite opens
// the same inode. This preserves its POSIX record locks.
func PreparePrivateDatabase(path string) error {
	if err := CheckPrivateParent(path); err != nil {
		return err
	}
	if _, err := checkExisting(path); err != nil {
		return err
	}
	file, err := openPrivate(path, os.O_RDWR|os.O_CREATE)
	if err != nil {
		return err
	}
	defer file.Close()
	return openedPrivate(file)
}

func WritePrivateAtomic(path string, data []byte) error {
	if _, err := EnsurePrivateFile(path); err != nil {
		return err
	}
	parent := filepath.Dir(path)
	file, err := os.CreateTemp(parent, filepath.Base(path)+".*.tmp")
	if err != nil {
		return err
	}
	tmp := file.Name()
	defer os.Remove(tmp)
	if _, err := file.Write(data); err != nil {
		file.Close()
		return err
	}
	if err := file.Sync(); err != nil {
		file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	if _, err := checkExisting(path); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	return syncDirectory(parent)
}

func readPrivate(path string) (*os.File, error) {
	file, err := openPrivate(path, os.O_RDONLY)
	if err != nil {
		return nil, err
	}
	if err := openedPrivate(file); err != nil {
		file.Close()
		return nil, err
	}
	return file, nil
}

func ReadPrivate(path string, limit int64) ([]byte, error) {
	if err := CheckPrivateParent(path); err != nil {
		return nil, err
	}
	file, err := readPrivate(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err == nil && int64(len(data)) > limit {
		return nil, errors.New("private file exceeds size limit")
	}
	return data, err
}

func QuarantinePrivateFile(path, destination string) (string, error) {
	const max = 128 * 1024 * 1024
	if err := CheckPrivateParent(filepath.Join(destination, "backup")); err != nil {
		return "", err
	}
	input, err := readPrivate(path)
	if err != nil {
		return "", err
	}
	defer input.Close()
	before, err := input.Stat()
	if err != nil {
		return "", err
	}
	if before.Size() > max {
		return "", errors.New("legacy file exceeds bounded quarantine size; back it up manually")
	}
	backup := filepath.Join(destination, filepath.Base(path)+".quarantine-"+NewID())
	output, err := openPrivate(backup, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
	if err != nil {
		return "", err
	}
	defer output.Close()
	n, err := io.Copy(output, io.LimitReader(input, max+1))
	if err != nil {
		return backup, err
	}
	if err := output.Sync(); err != nil {
		return backup, err
	}
	if err := output.Close(); err != nil {
		return backup, err
	}
	if err := syncDirectory(destination); err != nil {
		return backup, err
	}
	after, err := os.Lstat(path)
	if err != nil || !os.SameFile(before, after) || before.ModTime() != after.ModTime() ||
		n != before.Size() || n != after.Size() {
		return backup, fmt.Errorf("legacy state changed during quarantine; stop old writers and retry (backup retained)")
	}
	if err := input.Close(); err != nil {
		return backup, err
	}
	if err := os.Remove(path); err != nil {
		return backup, err
	}
	return backup, syncDirectory(filepath.Dir(path))
}
