//go:build !unix

package device

import "os"

const profileOpenFlags = 0

func privateFile(info os.FileInfo) bool { return info.Mode().IsRegular() }
func privateDir(info os.FileInfo) bool  { return info.IsDir() }
func regularFile(info os.FileInfo) bool { return info.Mode().IsRegular() }
func syncProfileDir(*os.Root) error     { return nil }
