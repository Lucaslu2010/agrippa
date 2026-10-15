//! Project indexing: every Claude and Codex project on this device, as
//! `device · name · what it does · directory · last visited · last changed`.
//!
//! Both tools record the real working directory as a `cwd` field inside their
//! session JSONL. We read that rather than demangling the directory name,
//! because the mangling is lossy — `quant_intern` and `quant-intern` both
//! become `quant-intern`.

use serde::Serialize;
use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// `cwd` appears in the first handful of lines; don't read megabytes of transcript.
const SCAN_LINES: usize = 50;
/// Depth to walk when dating a project. Deep enough to catch `src/`, shallow
/// enough that a big repo doesn't stall the index.
const CHANGE_SCAN_DEPTH: usize = 2;
/// Directories that churn constantly and would mask real edits.
const IGNORED: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "venv",
    ".venv",
    "dist",
    "build",
    "__pycache__",
];

#[derive(Debug, Clone, Serialize)]
pub struct Project {
    /// Which machine this lives on.
    pub device: String,
    pub name: String,
    /// One line on what it does. From project files when they say, AI otherwise.
    pub summary: String,
    pub path: String,
    /// Last time an agent session touched it.
    pub last_visited: u64,
    /// Last time a file in it actually changed.
    pub last_changed: u64,
    /// "claude" | "codex" | "claude,codex"
    pub tools: String,
    pub exists: bool,
}

/// Index every project, most recently visited first. Paths that no longer exist
/// are kept but flagged, so a stale entry is visible rather than silently gone.
pub fn index(device: &str) -> Vec<Project> {
    let home = home();
    let summaries = Summaries::load();
    let mut found: HashMap<String, (u64, Vec<&'static str>)> = HashMap::new();

    for (root, tool, depth) in [
        (home.join(".claude/projects"), "claude", 2),
        (home.join(".codex/sessions"), "codex", 5),
    ] {
        for file in jsonl_files(&root, depth) {
            let Some(cwd) = scan_cwd(&file) else { continue };
            let visited = mtime(&file);
            let e = found.entry(cwd).or_insert((0, Vec::new()));
            e.0 = e.0.max(visited);
            if !e.1.contains(&tool) {
                e.1.push(tool);
            }
        }
    }

    let mut out: Vec<Project> = found
        .into_iter()
        .map(|(path, (last_visited, mut tools))| {
            tools.sort_unstable();
            let p = Path::new(&path);
            Project {
                device: device.to_string(),
                name: p
                    .file_name()
                    .map_or_else(|| path.clone(), |s| s.to_string_lossy().into_owned()),
                summary: summaries
                    .get(&path)
                    .unwrap_or_else(|| describe_from_files(p)),
                exists: p.is_dir(),
                last_changed: last_changed(p),
                tools: tools.join(","),
                last_visited,
                path,
            }
        })
        .collect();
    out.sort_unstable_by_key(|project| std::cmp::Reverse(project.last_visited));
    out
}

/// Projects still lacking a description, oldest-touched last — the queue for
/// AI summarization.
pub fn needs_summary(projects: &[Project]) -> Vec<String> {
    projects
        .iter()
        .filter(|p| p.exists && p.summary.is_empty())
        .map(|p| p.path.clone())
        .collect()
}

/// Cache of generated summaries, so each project is described once, ever.
pub struct Summaries(HashMap<String, String>);

impl Summaries {
    fn file() -> PathBuf {
        home().join(".guardian/summaries.json")
    }

    pub fn load() -> Self {
        Self(
            std::fs::read_to_string(Self::file())
                .ok()
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_default(),
        )
    }

    fn get(&self, path: &str) -> Option<String> {
        self.0.get(path).filter(|s| !s.is_empty()).cloned()
    }

    pub fn put(path: &str, summary: &str) {
        let mut all = Self::load().0;
        all.insert(path.to_string(), summary.trim().to_string());
        let f = Self::file();
        if let Some(dir) = f.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(json) = serde_json::to_string_pretty(&all) {
            let _ = std::fs::write(f, json);
        }
    }
}

/// Free description, when the project already states its purpose. Cheaper and
/// more accurate than asking a model to guess.
fn describe_from_files(dir: &Path) -> String {
    // A manifest `description` is the most reliable single line available.
    for (file, key) in [
        ("Cargo.toml", "description"),
        ("pyproject.toml", "description"),
    ] {
        if let Ok(text) = std::fs::read_to_string(dir.join(file))
            && let Some(v) = toml_str(&text, key)
        {
            return v;
        }
    }
    if let Ok(text) = std::fs::read_to_string(dir.join("package.json"))
        && let Some(d) = serde_json::from_str::<serde_json::Value>(&text)
            .ok()
            .and_then(|v| v["description"].as_str().map(str::to_string))
        && !d.is_empty()
    {
        return d;
    }
    // First real prose line of the README — skip headings, badges, blank lines.
    if let Ok(text) = std::fs::read_to_string(dir.join("README.md")) {
        for line in text.lines().take(40) {
            let l = line.trim();
            if l.is_empty()
                || l.starts_with('#')
                || l.starts_with('[')
                || l.starts_with('!')
                || l.starts_with('<')
            {
                continue;
            }
            return l.chars().take(200).collect();
        }
    }
    String::new()
}

/// Minimal `key = "value"` lookup — enough for one manifest field, and avoids
/// pulling a TOML parser into the side client.
fn toml_str(text: &str, key: &str) -> Option<String> {
    text.lines()
        .map(str::trim)
        .find(|l| l.starts_with(key) && l.contains('='))
        .and_then(|l| l.split_once('='))
        .map(|(_, v)| v.trim().trim_matches('"').trim().to_string())
        .filter(|v| !v.is_empty())
}

fn home() -> PathBuf {
    // ponytail: std has no non-deprecated home_dir; these two cover every
    // platform we ship to (HOME on unix, USERPROFILE on Windows).
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_default()
}

/// Newest file mtime in the project, ignoring build and vendor noise.
fn last_changed(dir: &Path) -> u64 {
    let mut newest = 0;
    let mut stack = vec![(dir.to_path_buf(), CHANGE_SCAN_DEPTH)];
    while let Some((d, depth)) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&d) else {
            continue;
        };
        for e in entries.flatten() {
            let name = e.file_name();
            let name = name.to_string_lossy();
            if name.starts_with('.') && name != ".env" || IGNORED.contains(&name.as_ref()) {
                continue;
            }
            let p = e.path();
            if p.is_dir() {
                if depth > 0 {
                    stack.push((p, depth - 1));
                }
            } else {
                newest = newest.max(mtime(&p));
            }
        }
    }
    newest
}

/// Recursive walk bounded by `depth`, collecting `*.jsonl`.
fn jsonl_files(root: &Path, depth: usize) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut stack = vec![(root.to_path_buf(), depth)];
    while let Some((dir, d)) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for e in entries.flatten() {
            let p = e.path();
            if p.is_dir() {
                if d > 0 {
                    stack.push((p, d - 1));
                }
            } else if p.extension().is_some_and(|x| x == "jsonl") {
                out.push(p);
            }
        }
    }
    out
}

fn scan_cwd(file: &Path) -> Option<String> {
    let f = std::fs::File::open(file).ok()?;
    for line in BufReader::new(f)
        .lines()
        .take(SCAN_LINES)
        .map_while(Result::ok)
    {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        // Claude puts cwd at the top level; Codex nests it under session_meta.
        let cwd = v.get("cwd").or_else(|| v.pointer("/payload/cwd"));
        if let Some(s) = cwd.and_then(|c| c.as_str())
            && !s.is_empty()
        {
            return Some(s.to_string());
        }
    }
    None
}

fn mtime(p: &Path) -> u64 {
    std::fs::metadata(p)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_secs())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_manifest_and_readme_descriptions() {
        assert_eq!(
            toml_str("description = \"a tool\"", "description").unwrap(),
            "a tool"
        );
        assert!(toml_str("name = \"x\"", "description").is_none());

        let d = std::env::temp_dir().join("guardian_idx_test");
        let _ = std::fs::create_dir_all(&d);
        // Headings and badges must be skipped in favour of the first real line.
        std::fs::write(
            d.join("README.md"),
            "# Title\n\n[![badge](x)]\n\nDoes a thing.\n",
        )
        .unwrap();
        assert_eq!(describe_from_files(&d), "Does a thing.");

        // A manifest description outranks the README.
        std::fs::write(d.join("Cargo.toml"), "description = \"the real one\"\n").unwrap();
        assert_eq!(describe_from_files(&d), "the real one");
        let _ = std::fs::remove_dir_all(&d);
    }
}
