//go:build !unix

package worker

import (
	"errors"
	"os"
)

const noFollow = 0

func hasSingleLink(os.FileInfo) bool { return true }
func fileMode(os.FileInfo) *uint32   { return nil }

func applyChunk(string, chunk, *string) (bool, error) {
	return false, errors.New("guarded workspace writes require Unix fd-relative operations")
}

func applyDeletion(string, string, *string) (bool, error) {
	return false, errors.New("guarded workspace deletions require Unix fd-relative operations")
}
