package worker

import (
	"bufio"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"agrippa/internal/gap"
)

type project struct {
	Device      string `json:"device"`
	Name        string `json:"name"`
	Summary     string `json:"summary"`
	Path        string `json:"path"`
	LastVisited int64  `json:"last_visited"`
	LastChanged int64  `json:"last_changed"`
	Tools       string `json:"tools"`
	Exists      bool   `json:"exists"`
}

var ignored = []string{".git", "node_modules", "target", "venv", ".venv", "dist", "build", "__pycache__"}

func walk(dir string, depth int, skip func(string) bool, visit func(string, os.DirEntry)) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if skip(entry.Name()) {
			continue
		}
		path := filepath.Join(dir, entry.Name())
		if entry.IsDir() && depth > 0 {
			walk(path, depth-1, skip, visit)
		} else if !entry.IsDir() {
			visit(path, entry)
		}
	}
}

func lastModified(file string) int64 {
	if info, err := os.Stat(file); err == nil {
		return max(0, info.ModTime().Unix())
	}
	return 0
}

func scanProject(file string) string {
	handle, err := os.Open(file)
	if err != nil {
		return ""
	}
	defer handle.Close()
	scanner := bufio.NewScanner(handle)
	scanner.Buffer(make([]byte, 64*1024), 2*1024*1024)
	for i := 0; i < 50 && scanner.Scan(); i++ {
		var entry struct {
			CWD     string `json:"cwd"`
			Payload struct {
				CWD string `json:"cwd"`
			} `json:"payload"`
		}
		if err := json.Unmarshal(scanner.Bytes(), &entry); err != nil {
			continue
		}
		if entry.CWD != "" {
			return entry.CWD
		}
		if entry.Payload.CWD != "" {
			return entry.Payload.CWD
		}
	}
	return ""
}

func index(home, device string) []project {
	type visit struct {
		time  int64
		tools []string
	}
	found := make(map[string]visit)
	for _, source := range []struct {
		dir, tool string
		depth     int
	}{{".claude/projects", "claude", 2}, {".codex/sessions", "codex", 5}} {
		walk(filepath.Join(home, source.dir), source.depth, func(string) bool { return false }, func(path string, _ os.DirEntry) {
			if filepath.Ext(path) != ".jsonl" {
				return
			}
			cwd := scanProject(path)
			if cwd == "" {
				return
			}
			current := found[cwd]
			current.time = max(current.time, lastModified(path))
			if !slices.Contains(current.tools, source.tool) {
				current.tools = append(current.tools, source.tool)
			}
			found[cwd] = current
		})
	}
	summaries := loadSummaries(home)
	result := make([]project, 0, len(found))
	for path, current := range found {
		slices.Sort(current.tools)
		summary := summaries[path]
		if summary == "" {
			summary = describe(path)
		}
		info, err := os.Stat(path)
		entry := project{Device: device, Name: filepath.Base(path), Summary: summary, Path: path,
			LastVisited: current.time, Tools: strings.Join(current.tools, ","), Exists: err == nil && info.IsDir()}
		if entry.Exists {
			walk(path, 2, func(name string) bool {
				return name != ".env" && strings.HasPrefix(name, ".") || slices.Contains(ignored, name)
			}, func(path string, _ os.DirEntry) { entry.LastChanged = max(entry.LastChanged, lastModified(path)) })
		}
		result = append(result, entry)
	}
	slices.SortFunc(result, func(a, b project) int {
		if a.LastVisited < b.LastVisited {
			return 1
		}
		if a.LastVisited > b.LastVisited {
			return -1
		}
		return strings.Compare(a.Path, b.Path)
	})
	return result
}

func loadSummaries(home string) map[string]string {
	result := make(map[string]string)
	raw, err := gap.ReadPrivate(filepath.Join(home, ".guardian", "summaries.json"), 16*1024*1024)
	if err == nil {
		_ = json.Unmarshal(raw, &result)
	}
	if result == nil {
		return make(map[string]string)
	}
	return result
}

func describe(dir string) string {
	for _, file := range []string{"Cargo.toml", "pyproject.toml"} {
		data, err := os.ReadFile(filepath.Join(dir, file))
		if err != nil {
			continue
		}
		for raw := range strings.SplitSeq(string(data), "\n") {
			key, value, found := strings.Cut(strings.TrimSpace(raw), "=")
			if found && strings.TrimSpace(key) == "description" {
				if value = strings.Trim(strings.TrimSpace(value), "\""); value != "" {
					return strings.TrimSpace(value)
				}
			}
		}
	}
	if data, err := os.ReadFile(filepath.Join(dir, "package.json")); err == nil {
		var pack struct{ Description string }
		if err := json.Unmarshal(data, &pack); err == nil && pack.Description != "" {
			return pack.Description
		}
	}
	if file, err := os.Open(filepath.Join(dir, "README.md")); err == nil {
		defer file.Close()
		scanner := bufio.NewScanner(file)
		for i := 0; i < 40 && scanner.Scan(); i++ {
			line := strings.TrimSpace(scanner.Text())
			if line == "" || strings.ContainsRune("#[!<", rune(line[0])) {
				continue
			}
			runes := []rune(line)
			return string(runes[:min(len(runes), 200)])
		}
	}
	return ""
}

func persistentID(home string) (string, error) {
	directory := filepath.Join(home, ".guardian")
	if err := gap.EnsurePrivateDir(directory); err != nil {
		return "", err
	}
	path := filepath.Join(directory, "agent-device-id")
	data, err := gap.ReadPrivate(path, 1024)
	if os.IsNotExist(err) {
		id := "agent-" + gap.NewID()
		if err := gap.WritePrivateAtomic(path, []byte(id)); err != nil {
			return "", err
		}
		return id, nil
	}
	if err != nil {
		return "", err
	}
	id := strings.TrimSpace(string(data))
	if !gap.ValidPeerID(id) {
		return "", errors.New("existing agent identity is empty or invalid; preserve and repair it explicitly")
	}
	return id, nil
}
