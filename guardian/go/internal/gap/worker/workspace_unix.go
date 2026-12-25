//go:build unix

package worker

import (
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
)

const noFollow = unix.O_NOFOLLOW | unix.O_NONBLOCK

func hasSingleLink(info os.FileInfo) bool {
	return info.Sys().(*syscall.Stat_t).Nlink == 1
}

func fileMode(info os.FileInfo) *uint32 {
	mode := uint32(info.Sys().(*syscall.Stat_t).Mode)
	return &mode
}

func mutationRoot(path string) (*os.Root, error) {
	absolute, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	// The configured workspace may sit under a system alias such as /var on
	// macOS. Resolve that root before pinning every directory used for writes.
	absolute, err = filepath.EvalSymlinks(absolute)
	if err != nil {
		return nil, err
	}
	root, err := os.OpenRoot("/")
	if err != nil {
		return nil, err
	}
	for part := range strings.SplitSeq(strings.TrimPrefix(absolute, "/"), "/") {
		if part == "" {
			continue
		}
		next, err := pinDirectory(root, part, false)
		root.Close()
		if err != nil {
			return nil, err
		}
		root = next
	}
	return root, nil
}

func sameFile(root *os.Root, name string, file *os.File, singleLink bool) error {
	before, err := file.Stat()
	if err != nil {
		return err
	}
	after, err := root.Lstat(name)
	if err != nil {
		return err
	}
	if !os.SameFile(before, after) || !after.Mode().IsRegular() || singleLink && !hasSingleLink(after) {
		return errors.New("workspace file changed or contains unsafe links")
	}
	return nil
}

func checkBase(root *os.Root, name, content string, expected *string) error {
	file, _, err := openRegular(root, name, false)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	defer file.Close()
	hash, err := hashFile(file)
	if err != nil {
		return err
	}
	if hash != content && (expected == nil || hash != *expected) {
		return fmt.Errorf("workspace conflict at %s", name)
	}
	return sameFile(root, name, file, false)
}

func applyChunk(rootPath string, value chunk, expected *string) (bool, error) {
	if !validRelative(value.Path) || !validComponent(value.WorkspaceID) {
		return false, errors.New("unsafe workspace path or workspace_id")
	}
	if value.Total > maxWorkspaceFile {
		return false, errors.New("workspace file exceeds size quota")
	}
	data, err := base64.StdEncoding.Strict().DecodeString(value.Data)
	if err != nil || len(data) > maxChunk || digest(data) != value.Hash {
		return false, errors.New("workspace chunk integrity check failed")
	}
	if value.Offset > value.Total || uint64(len(data)) > value.Total-value.Offset {
		return false, errors.New("workspace chunk exceeds advertised file size")
	}
	root, err := mutationRoot(rootPath)
	if err != nil {
		return false, err
	}
	defer root.Close()
	destination, name, err := pinParent(root, value.Path, true)
	if err != nil {
		return false, err
	}
	defer destination.Close()
	if value.Offset == 0 {
		if err := checkBase(destination, name, value.Content, expected); err != nil {
			return false, err
		}
	}
	staging, stagingName, err := pinParent(root, ".guardian-transfers/"+value.WorkspaceID+"/"+value.Path, true)
	if err != nil {
		return false, err
	}
	defer staging.Close()
	file, err := staging.OpenFile(stagingName, os.O_RDWR|os.O_CREATE|noFollow, 0o600)
	if err != nil {
		return false, err
	}
	defer file.Close()
	if err := sameFile(staging, stagingName, file, true); err != nil {
		return false, err
	}
	info, err := file.Stat()
	if err != nil {
		return false, err
	}
	if uint64(info.Size()) > value.Total {
		if err := file.Truncate(int64(value.Total)); err != nil {
			return false, err
		}
	}
	if _, err := file.WriteAt(data, int64(value.Offset)); err != nil {
		return false, err
	}
	info, err = file.Stat()
	if err != nil || uint64(info.Size()) != value.Total {
		return false, err
	}
	hash, err := hashFile(file)
	if err != nil || hash != value.Content {
		return false, err
	}
	if err := checkBase(destination, name, value.Content, expected); err != nil {
		return false, err
	}
	if err := sameFile(staging, stagingName, file, true); err != nil {
		return false, err
	}
	sourceFD, err := staging.Open(".")
	if err != nil {
		return false, err
	}
	defer sourceFD.Close()
	targetFD, err := destination.Open(".")
	if err != nil {
		return false, err
	}
	defer targetFD.Close()
	if err := file.Sync(); err != nil {
		return false, err
	}
	if err := unix.Renameat(int(sourceFD.Fd()), stagingName, int(targetFD.Fd()), name); err != nil {
		return false, err
	}
	return true, targetFD.Sync()
}

func applyDeletion(rootPath, relative string, expected *string) (bool, error) {
	if !validRelative(relative) {
		return false, errors.New("unsafe workspace path")
	}
	root, err := mutationRoot(rootPath)
	if err != nil {
		return false, err
	}
	defer root.Close()
	parent, name, err := pinParent(root, relative, false)
	if os.IsNotExist(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer parent.Close()
	file, _, err := openRegular(parent, name, false)
	if os.IsNotExist(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer file.Close()
	if expected == nil {
		return false, errors.New("workspace deletion requires expected_base_hash")
	}
	hash, err := hashFile(file)
	if err != nil {
		return false, err
	}
	if hash != *expected {
		return false, fmt.Errorf("workspace conflict at %s", relative)
	}
	if err := sameFile(parent, name, file, false); err != nil {
		return false, err
	}
	fd, err := parent.Open(".")
	if err != nil {
		return false, err
	}
	defer fd.Close()
	if err := unix.Unlinkat(int(fd.Fd()), name, 0); err != nil {
		return false, err
	}
	return true, fd.Sync()
}
