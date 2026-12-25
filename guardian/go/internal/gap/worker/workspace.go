package worker

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"

	"agrippa/internal/gap"
)

const maxChunk = 1024 * 1024
const maxWorkspaceFile = 512 * 1024 * 1024

type workspaceFile struct {
	Path   string  `json:"path"`
	Size   int64   `json:"size"`
	SHA256 string  `json:"sha256"`
	Mode   *uint32 `json:"mode,omitempty"`
}

type chunk struct {
	WorkspaceID string `json:"workspace_id"`
	Path        string `json:"path"`
	Content     string `json:"content_sha256"`
	Hash        string `json:"chunk_sha256"`
	Offset      uint64 `json:"offset"`
	Total       uint64 `json:"total_size"`
	Data        string `json:"data_base64"`
}

func (a *agent) workspace(f gap.Frame, raw json.RawMessage, body requestBody) (gap.Kind, any, error) {
	size := uint64(maxChunk)
	if body.ChunkSize != nil {
		size = *body.ChunkSize
	}
	switch f.Kind {
	case gap.WorkspaceApplied:
		root, err := a.destination(body.Project)
		if err != nil {
			return gap.WorkspaceApplied, nil, err
		}
		if body.DeletedPath != nil {
			removed, err := applyDeletion(root, *body.DeletedPath, body.ExpectedBase)
			return gap.WorkspaceApplied, map[string]any{"deleted": *body.DeletedPath, "removed": removed}, err
		}
		value := chunk{}
		if body.Chunk != nil {
			value = *body.Chunk
		} else if err := json.Unmarshal(raw, &value); err != nil {
			return gap.WorkspaceApplied, nil, errors.New("invalid workspace chunk")
		}
		committed, err := applyChunk(root, value, body.ExpectedBase)
		return gap.WorkspaceApplied, map[string]any{"workspace_id": value.WorkspaceID, "path": value.Path,
			"total_size": value.Total, "content_sha256": value.Content, "committed": committed}, err
	case gap.ArtifactRequest:
		if body.ArtifactID == nil {
			return gap.ArtifactChunk, nil, errors.New("artifact request needs artifact_id")
		}
		a.tasks.mu.Lock()
		metadata, data, err := a.tasks.artifactChunk(*body.ArtifactID, body.Offset, size)
		a.tasks.mu.Unlock()
		return gap.ArtifactChunk, map[string]any{"artifact": metadata, "offset": body.Offset,
			"data_base64": base64.StdEncoding.EncodeToString(data), "chunk_sha256": digest(data)}, err
	}
	response := gap.WorkspaceManifest
	if f.Kind == gap.WorkspaceRequest {
		response = gap.WorkspaceChunk
	}
	if body.Project == nil {
		return response, nil, errors.New("workspace request needs project")
	}
	project, err := a.project(*body.Project)
	if err != nil {
		return response, nil, err
	}
	root, err := os.OpenRoot(project.Path)
	if err != nil {
		return response, nil, err
	}
	defer root.Close()
	if f.Kind == gap.WorkspaceRequest {
		if body.WorkspaceID == nil || body.Path == nil {
			return response, nil, errors.New("workspace request needs workspace_id and path")
		}
		value, err := workspaceChunk(root, *body.WorkspaceID, *body.Path, body.Offset, size)
		return response, value, err
	}
	id := gap.NewID()
	if body.WorkspaceID != nil {
		id = *body.WorkspaceID
	}
	files, err := manifest(root)
	return response, map[string]any{"workspace_id": id, "files": files, "deleted_paths": []string{}}, err
}

func (a *agent) destination(project *string) (string, error) {
	if root, found := os.LookupEnv("GUARDIAN_WORKSPACE_ROOT"); found {
		return root, nil
	}
	file, ok := os.LookupEnv("GUARDIAN_WORKSPACE_DESTINATIONS")
	if !ok {
		file = filepath.Join(a.home, ".guardian", "workspace-destinations.json")
	}
	raw, err := os.ReadFile(file)
	if err != nil && !os.IsNotExist(err) {
		return "", err
	}
	var settings struct {
		DeviceRoots         map[string]string            `json:"device_roots"`
		ProjectDestinations map[string]map[string]string `json:"project_destinations"`
	}
	if err == nil && json.Unmarshal(raw, &settings) != nil {
		return "", errors.New("parse workspace destinations")
	}
	if project != nil {
		if override, ok := settings.ProjectDestinations[*project][a.id]; ok {
			return override, nil
		}
	}
	if root, ok := settings.DeviceRoots[a.id]; ok {
		if project == nil {
			return root, nil
		}
		if validComponent(*project) {
			return filepath.Join(root, *project), nil
		}
	}
	return "", errors.New("no configured workspace destination for this device/project")
}

func validComponent(value string) bool {
	return value != "." && value != ".." && value != ".git" && value != ".guardian-transfers" &&
		value != "" && len(value) <= 4096 && !strings.ContainsAny(value, "/\\\x00") && filepath.VolumeName(value) == ""
}

func validRelative(value string) bool {
	if !fs.ValidPath(value) || value == "." || len(value) > 4096 || strings.ContainsAny(value, "\\\x00") {
		return false
	}
	for component := range strings.SplitSeq(value, "/") {
		if !validComponent(component) {
			return false
		}
	}
	return true
}

func manifest(root *os.Root) ([]workspaceFile, error) {
	files := []workspaceFile{}
	err := fs.WalkDir(root.FS(), ".", func(name string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			if slices.Contains(ignored, path.Base(name)) || path.Base(name) == ".guardian-transfers" {
				return fs.SkipDir
			}
			return nil
		}
		if !entry.Type().IsRegular() {
			return nil
		}
		f, info, err := openRegular(root, name, false)
		if err != nil {
			return err
		}
		hash, err := hashFile(f)
		f.Close()
		if err != nil {
			return err
		}
		files = append(files, workspaceFile{name, info.Size(), hash, fileMode(info)})
		return nil
	})
	return files, err
}

func workspaceChunk(root *os.Root, id, relative string, offset, requested uint64) (chunk, error) {
	if !validRelative(relative) {
		return chunk{}, errors.New("unsafe workspace path")
	}
	file, info, err := openRegular(root, relative, false)
	if err != nil {
		return chunk{}, err
	}
	defer file.Close()
	size := uint64(info.Size())
	if size > maxWorkspaceFile || offset > size {
		return chunk{}, errors.New("workspace file exceeds size quota or offset exceeds file size")
	}
	data := make([]byte, min(max(1, requested), maxChunk, size-offset))
	if len(data) != 0 {
		if _, err := file.ReadAt(data, int64(offset)); err != nil {
			return chunk{}, err
		}
	}
	hash, err := hashFile(file)
	if err != nil {
		return chunk{}, err
	}
	return chunk{id, relative, hash, digest(data), offset, size, base64.StdEncoding.EncodeToString(data)}, nil
}

func openRegular(root *os.Root, relative string, singleLink bool) (*os.File, os.FileInfo, error) {
	// Pin every directory before opening a regular file. A parent replacement
	// cannot turn the relative path into a link to an unrelated workspace.
	parent, name, err := pinParent(root, relative, false)
	if err != nil {
		return nil, nil, err
	}
	defer parent.Close()
	before, err := parent.Lstat(name)
	if err != nil {
		return nil, nil, err
	}
	if !before.Mode().IsRegular() {
		return nil, nil, errors.New("workspace path is not a regular file")
	}
	f, err := parent.OpenFile(name, os.O_RDONLY|noFollow, 0)
	if err != nil {
		return nil, nil, err
	}
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || !os.SameFile(info, before) || singleLink && !hasSingleLink(info) {
		f.Close()
		return nil, nil, errors.New("workspace file changed or contains unsafe links")
	}
	return f, info, nil
}

func pinParent(root *os.Root, relative string, create bool) (*os.Root, string, error) {
	current, err := root.OpenRoot(".")
	if err != nil {
		return nil, "", err
	}
	parts := strings.Split(relative, "/")
	for _, part := range parts[:len(parts)-1] {
		next, err := pinDirectory(current, part, create)
		current.Close()
		if err != nil {
			return nil, "", err
		}
		current = next
	}
	return current, parts[len(parts)-1], nil
}

func pinDirectory(root *os.Root, name string, create bool) (*os.Root, error) {
	before, err := root.Lstat(name)
	if os.IsNotExist(err) && create {
		if err := root.Mkdir(name, 0o700); err != nil && !os.IsExist(err) {
			return nil, err
		}
		before, err = root.Lstat(name)
	}
	if err != nil {
		return nil, err
	}
	if !before.IsDir() {
		return nil, errors.New("workspace parent contains a symlink or non-directory")
	}
	next, err := root.OpenRoot(name)
	if err != nil {
		return nil, err
	}
	after, err := next.Stat(".")
	if err != nil || !os.SameFile(before, after) {
		next.Close()
		return nil, errors.New("workspace parent changed while opening")
	}
	return next, nil
}

func hashFile(file *os.File) (string, error) {
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return "", err
	}
	hash := sha256.New()
	if _, err := io.Copy(hash, file); err != nil {
		return "", err
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}

func digest(data []byte) string { return fmt.Sprintf("%x", sha256.Sum256(data)) }
