package device

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
)

const profileLimit = 1024 * 1024

type profile struct {
	Credentials *credentials      `json:"credentials"`
	Pins        map[string]string `json:"pins"`
}

func loadProfile(path string) (profile, error) {
	result := profile{Pins: make(map[string]string)}
	if path == "" {
		return result, nil
	}
	parent, err := os.OpenRoot(filepath.Dir(path))
	if errors.Is(err, os.ErrNotExist) {
		return result, nil
	}
	if err != nil {
		return result, errors.New("cannot read profile")
	}
	defer parent.Close()
	file, err := openProfile(parent, filepath.Base(path))
	if errors.Is(err, os.ErrNotExist) {
		return result, nil
	}
	if err != nil {
		return result, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || info.Size() > profileLimit {
		return result, errors.New("unsafe profile file")
	}
	if !privateFile(info) {
		return result, errors.New("profile must have private 0600 permissions")
	}
	data, err := io.ReadAll(io.LimitReader(file, profileLimit+1))
	if err != nil || len(data) > profileLimit {
		return result, errors.New("cannot read profile")
	}
	defer clear(data)
	if json.Unmarshal(data, &result) != nil || len(result.Pins) > 4096 {
		return result, errors.New("invalid profile")
	}
	if result.Pins == nil {
		result.Pins = make(map[string]string)
	}
	if result.Credentials != nil {
		err = result.Credentials.validate()
	}
	return result, err
}

func saveProfile(path string, p profile) error {
	if path == "" {
		return nil
	}
	data, err := marshalWire(p)
	if err != nil {
		return errors.New("cannot save private profile")
	}
	defer clear(data)
	if len(data) > profileLimit {
		return errors.New("profile exceeds size bound")
	}
	if err = writeProfile(path, data); err != nil {
		return errors.New("cannot save private profile")
	}
	return nil
}

func writeProfile(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	info, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if !privateDir(info) {
		return errors.New("unsafe profile directory")
	}
	parent, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer parent.Close()
	rootInfo, err := parent.Stat(".")
	if err != nil || !os.SameFile(info, rootInfo) {
		return errors.New("unsafe profile directory")
	}
	name := filepath.Base(path)
	if file, err := openProfile(parent, name); err == nil {
		file.Close()
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	tmp := name + "." + uuid() + ".tmp"
	file, err := parent.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer parent.Remove(tmp)
	if _, err = file.Write(data); err != nil {
		file.Close()
		return err
	}
	if err = file.Sync(); err != nil {
		file.Close()
		return err
	}
	if err = file.Close(); err != nil {
		return err
	}
	if err = parent.Rename(tmp, name); err != nil {
		return err
	}
	return syncProfileDir(parent)
}

func openProfile(parent *os.Root, name string) (*os.File, error) {
	info, err := parent.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !regularFile(info) {
		return nil, errors.New("unsafe profile file")
	}
	file, err := parent.OpenFile(name, os.O_RDONLY|profileOpenFlags, 0)
	if err != nil {
		return nil, errors.New("cannot read profile")
	}
	opened, err := file.Stat()
	if err != nil || !regularFile(opened) || !os.SameFile(info, opened) {
		file.Close()
		return nil, errors.New("unsafe profile file")
	}
	return file, nil
}
