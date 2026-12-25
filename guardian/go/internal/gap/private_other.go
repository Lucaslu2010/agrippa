//go:build !unix

package gap

import "os"

func checkDirectoryMode(string, os.FileInfo, bool) error { return nil }
func checkOwnerAndLinks(os.FileInfo) error               { return nil }
func syncDirectory(string) error                         { return nil }
func setPrivateMode(*os.File) error                      { return nil }
func openPrivate(path string, flags int) (*os.File, error) {
	if _, err := checkExisting(path); err != nil {
		return nil, err
	}
	return os.OpenFile(path, flags, 0o600)
}
