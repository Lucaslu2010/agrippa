package worker

import (
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"

	"agrippa/internal/gap"
)

type usage struct{ bytes, count uint64 }

func (s *taskStore) artifactUsage() (map[string]usage, error) {
	result := make(map[string]usage)
	directory := filepath.Join(filepath.Dir(s.path), "artifacts")
	info, err := os.Lstat(directory)
	if os.IsNotExist(err) {
		return result, nil
	}
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, errors.New("unsafe artifacts directory")
	}
	dirs, err := os.ReadDir(directory)
	if err != nil {
		return nil, err
	}
	if len(dirs) > maxTasks {
		return nil, errors.New("unsafe or oversized artifact inventory")
	}
	var total usage
	for _, taskDir := range dirs {
		if !taskDir.IsDir() {
			return nil, errors.New("unsafe artifact inventory")
		}
		files, err := os.ReadDir(filepath.Join(directory, taskDir.Name()))
		if err != nil {
			return nil, err
		}
		var task usage
		for _, file := range files {
			info, err := file.Info()
			if err != nil {
				return nil, err
			}
			if !info.Mode().IsRegular() || info.Size() < 0 || uint64(info.Size()) > maxDiskBytes-total.bytes ||
				total.count >= maxDiskObjects {
				return nil, errors.New("unsafe artifact object or disk quota exhausted; preserve and repair explicitly")
			}
			total.bytes += uint64(info.Size())
			total.count++
			task.bytes += uint64(info.Size())
			task.count++
		}
		result[taskDir.Name()] = task
	}
	return result, nil
}

func (s *taskStore) capture(id, project string, relatives []string) (_ []artifact, failure error) {
	t := s.tasks[id]
	if !validComponent(id) || len(relatives) > maxArtifacts {
		return nil, errors.New("unsafe task_id or artifact count quota exceeded")
	}
	disk, err := s.artifactUsage()
	if err != nil {
		return nil, err
	}
	for _, existing := range s.tasks {
		prior := disk[existing.ID]
		disk[existing.ID] = usage{max(prior.bytes, existing.CapturedArtifactBytes), max(prior.count, existing.CapturedArtifactCount)}
	}
	var total usage
	for _, charged := range disk {
		total.bytes += charged.bytes
		total.count += charged.count
	}
	current := disk[id]
	base := filepath.Dir(s.path)
	artifactRoot := filepath.Join(base, "artifacts")
	if err := gap.EnsurePrivateDir(artifactRoot); err != nil {
		return nil, err
	}
	if err := gap.EnsurePrivateDir(filepath.Join(artifactRoot, id)); err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(project)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	var written []string
	defer func() {
		if failure != nil {
			for _, name := range written {
				_ = os.Remove(name)
			}
		}
	}()
	captured := make([]artifact, 0, len(relatives))
	for _, relative := range relatives {
		if !validArtifactPath(relative) {
			return nil, errors.New("unsafe artifact path")
		}
		data, err := readArtifact(root, relative, nil)
		if err != nil {
			return nil, err
		}
		size := uint64(len(data))
		if current.bytes+size > maxTaskBytes || total.bytes+size > maxDiskBytes ||
			current.count >= maxArtifacts || total.count >= maxDiskObjects {
			return nil, errors.New("cumulative artifact quota exceeded")
		}
		aid := gap.NewID()
		stored := path.Join("artifacts", id, aid+"-"+path.Base(relative))
		absolute := filepath.Join(base, filepath.FromSlash(stored))
		if err := gap.WritePrivateAtomic(absolute, data); err != nil {
			return nil, err
		}
		written = append(written, absolute)
		captured = append(captured, artifact{aid, relative, mediaType(relative), size, digest(data), &id, t.WorkspaceID, &stored})
		current.bytes += size
		total.bytes += size
		current.count++
		total.count++
	}
	t.Artifacts = append(slices.Clone(t.Artifacts), captured...)
	t.CapturedArtifactBytes, t.CapturedArtifactCount = current.bytes, current.count
	if err := s.store(t); err != nil {
		return nil, err
	}
	return captured, nil
}

func validArtifactPath(relative string) bool {
	return fs.ValidPath(relative) && relative != "." && !strings.ContainsAny(relative, "\\\x00") &&
		filepath.VolumeName(relative) == ""
}

func readArtifact(root *os.Root, relative string, size *uint64) ([]byte, error) {
	file, info, err := openRegular(root, relative, false)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	if info.Size() < 0 || info.Size() > maxObjectBytes || size != nil && uint64(info.Size()) != *size {
		return nil, errors.New("artifact exceeds size quota or changed")
	}
	data, err := io.ReadAll(io.LimitReader(file, info.Size()+1))
	if err == nil && int64(len(data)) != info.Size() {
		return nil, errors.New("artifact changed during capture")
	}
	return data, err
}

func (s *taskStore) artifactChunk(id string, offset, size uint64) (artifact, []byte, error) {
	for _, task := range s.tasks {
		for _, artifact := range task.Artifacts {
			if artifact.ID != id {
				continue
			}
			if artifact.RelativePath == nil || !validArtifactPath(*artifact.RelativePath) {
				return artifact, nil, errors.New("artifact has no valid storage path")
			}
			root, err := os.OpenRoot(filepath.Dir(s.path))
			if err != nil {
				return artifact, nil, err
			}
			data, err := readArtifact(root, *artifact.RelativePath, &artifact.Size)
			root.Close()
			if err != nil {
				return artifact, nil, err
			}
			if offset > uint64(len(data)) {
				return artifact, nil, errors.New("artifact offset beyond end")
			}
			return artifact, data[offset:min(offset+min(maxChunk, size), uint64(len(data)))], nil
		}
	}
	return artifact{}, nil, errors.New("artifact not found")
}

func mediaType(name string) string {
	switch strings.ToLower(path.Ext(name)) {
	case ".json":
		return "application/json"
	case ".txt", ".log", ".md":
		return "text/plain"
	case ".html":
		return "text/html"
	case ".png":
		return "image/png"
	case ".jpeg", ".jpg":
		return "image/jpeg"
	case ".pdf":
		return "application/pdf"
	default:
		return "application/octet-stream"
	}
}
