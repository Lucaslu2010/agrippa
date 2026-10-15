//! Portable workspace manifests and guarded file access.
//!
//! Network callers identify a project and a relative path only. This module
//! never accepts an arbitrary destination path, and it intentionally excludes
//! caches/build output from the portable workspace.

use anyhow::{Context, Result, bail};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use gap::{WorkspaceChunk, WorkspaceFile, WorkspaceId, WorkspaceManifest};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};

pub const MAX_CHUNK_SIZE: usize = 1024 * 1024;
pub const MAX_FILE_SIZE: u64 = 512 * 1024 * 1024;
const MAX_RELATIVE_PATH: usize = 4096;
const IGNORED: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    ".venv",
    "venv",
    "__pycache__",
];

/// Device-local download destinations. A project-specific entry always wins
/// over a generic root, and this file is never supplied by a remote message.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct DestinationMap {
    #[serde(default)]
    pub device_roots: BTreeMap<String, PathBuf>,
    #[serde(default)]
    pub project_destinations: BTreeMap<String, BTreeMap<String, PathBuf>>,
}

impl DestinationMap {
    pub fn open(path: &Path) -> Result<Self> {
        if !path.exists() {
            return Ok(Self::default());
        }
        serde_json::from_slice(&fs::read(path)?).context("parse workspace destinations")
    }
    #[allow(dead_code)]
    pub fn save(&self, path: &Path) -> Result<()> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(path, serde_json::to_vec_pretty(self)?)?;
        Ok(())
    }
    pub fn destination(&self, device: &str, project: Option<&str>) -> Option<PathBuf> {
        project
            .and_then(|project| {
                self.project_destinations
                    .get(project)
                    .and_then(|entries| entries.get(device))
                    .cloned()
            })
            .or_else(|| {
                self.device_roots
                    .get(device)
                    .cloned()
                    .map(|root| project.map(|p| root.join(p)).unwrap_or(root))
            })
    }
}

pub fn manifest(root: &Path, workspace_id: WorkspaceId) -> Result<WorkspaceManifest> {
    let root = root
        .canonicalize()
        .with_context(|| format!("workspace root {}", root.display()))?;
    let mut files = Vec::new();
    collect(&root, &root, &mut files)?;
    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(WorkspaceManifest {
        workspace_id,
        base_identity: None,
        files,
        deleted_paths: Vec::new(),
    })
}

fn collect(root: &Path, dir: &Path, files: &mut Vec<WorkspaceFile>) -> Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        let path = entry.path();
        if ty.is_symlink() {
            continue;
        }
        if ty.is_dir() {
            if !IGNORED
                .iter()
                .any(|ignored| path.file_name().and_then(|n| n.to_str()) == Some(*ignored))
            {
                collect(root, &path, files)?;
            }
        } else if ty.is_file() {
            let relative = path.strip_prefix(root).expect("walk stays below root");
            let meta = entry.metadata()?;
            files.push(WorkspaceFile {
                path: relative_string(relative)?,
                size: meta.len(),
                sha256: hash_file(&path)?,
                #[cfg(unix)]
                mode: Some(std::os::unix::fs::PermissionsExt::mode(&meta.permissions())),
                #[cfg(not(unix))]
                mode: None,
            });
        }
    }
    Ok(())
}

pub fn chunk(
    root: &Path,
    workspace_id: WorkspaceId,
    relative: &str,
    offset: u64,
    requested_size: usize,
) -> Result<WorkspaceChunk> {
    let path = resolve_relative(root, relative)?;
    let metadata = fs::metadata(&path)?;
    if !metadata.is_file() {
        bail!("workspace path is not a regular file");
    }
    if metadata.len() > MAX_FILE_SIZE {
        bail!("workspace file exceeds size quota");
    }
    if offset > metadata.len() {
        bail!("chunk offset exceeds file size");
    }
    let mut file = fs::File::open(&path)?;
    file.seek(SeekFrom::Start(offset))?;
    let mut data = vec![
        0;
        requested_size
            .clamp(1, MAX_CHUNK_SIZE)
            .min((metadata.len() - offset) as usize)
    ];
    file.read_exact(&mut data)?;
    Ok(WorkspaceChunk {
        workspace_id,
        path: relative.to_string(),
        content_sha256: hash_file(&path)?,
        chunk_sha256: hash_bytes(&data),
        offset,
        total_size: metadata.len(),
        data_base64: B64.encode(data),
    })
}

/// Applies a single verified chunk under a caller-selected, device-local root.
/// Existing complete files may only be replaced when their hash matches the
/// advertised base; a divergent local file is reported as a conflict.
pub fn apply_chunk(
    root: &Path,
    chunk: &WorkspaceChunk,
    expected_base_hash: Option<&str>,
) -> Result<PathBuf> {
    if chunk.total_size > MAX_FILE_SIZE {
        bail!("workspace file exceeds size quota");
    }
    let destination = resolve_relative(root, &chunk.path)?;
    let data = B64
        .decode(&chunk.data_base64)
        .context("workspace chunk base64")?;
    if data.len() > MAX_CHUNK_SIZE || hash_bytes(&data) != chunk.chunk_sha256 {
        bail!("workspace chunk integrity check failed");
    }
    if chunk.offset.saturating_add(data.len() as u64) > chunk.total_size {
        bail!("workspace chunk exceeds advertised file size");
    }
    if destination.exists() && chunk.offset == 0 && destination.is_file() {
        let actual = hash_file(&destination)?;
        if actual != chunk.content_sha256 && expected_base_hash != Some(actual.as_str()) {
            bail!("workspace conflict at {}", chunk.path);
        }
    }
    let partial = partial_path(root, &chunk.workspace_id, &chunk.path)?;
    if let Some(parent) = partial.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut out = fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(&partial)?;
    out.seek(SeekFrom::Start(chunk.offset))?;
    out.write_all(&data)?;
    out.flush()?;
    if fs::metadata(&partial)?.len() == chunk.total_size
        && hash_file(&partial)? == chunk.content_sha256
    {
        if let Some(parent) = destination.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::rename(&partial, &destination)?;
    }
    Ok(destination)
}

/// Removes a manifest-declared file only when the destination still matches
/// the shared base. This prevents a remote deletion from erasing local edits.
pub fn apply_deletion(
    root: &Path,
    relative: &str,
    expected_base_hash: Option<&str>,
) -> Result<bool> {
    let destination = resolve_relative(root, relative)?;
    if !destination.exists() {
        return Ok(false);
    }
    if let Some(expected) = expected_base_hash {
        let actual = hash_file(&destination)?;
        if actual != expected {
            bail!("workspace conflict at {relative}");
        }
    }
    let metadata = fs::symlink_metadata(&destination)?;
    if !metadata.file_type().is_file() {
        bail!("refusing to delete non-file workspace path {relative}");
    }
    fs::remove_file(&destination)?;
    Ok(true)
}

pub fn resolve_relative(root: &Path, relative: &str) -> Result<PathBuf> {
    let relative = Path::new(relative);
    if relative.as_os_str().is_empty()
        || relative.as_os_str().len() > MAX_RELATIVE_PATH
        || relative.is_absolute()
        || relative
            .components()
            .any(|c| !matches!(c, Component::Normal(_)))
    {
        bail!("unsafe workspace path");
    }
    let root = root
        .canonicalize()
        .with_context(|| format!("workspace root {}", root.display()))?;
    let mut resolved = root;
    // A normal-looking `safe/file` must still be rejected when `safe` is an
    // existing symlink to somewhere outside the approved root.
    for component in relative.components() {
        let Component::Normal(name) = component else {
            unreachable!("validated above")
        };
        resolved.push(name);
        if let Ok(metadata) = fs::symlink_metadata(&resolved)
            && metadata.file_type().is_symlink()
        {
            bail!("workspace path crosses a symlink");
        }
    }
    Ok(resolved)
}

fn partial_path(root: &Path, id: &WorkspaceId, path: &str) -> Result<PathBuf> {
    Ok(resolve_relative(root, ".guardian-transfers")?
        .join(&id.0)
        .join(path))
}
fn relative_string(path: &Path) -> Result<String> {
    path.to_str()
        .map(|p| p.replace('\\', "/"))
        .context("workspace path is not UTF-8")
}
fn hash_bytes(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}
fn hash_file(path: &Path) -> Result<String> {
    let mut file = fs::File::open(path)?;
    let mut h = Sha256::new();
    let mut buf = [0; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("guardian-workspace-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }
    #[test]
    fn manifest_chunks_and_resumes_without_traversal() {
        let source = dir();
        fs::write(source.join("a.txt"), b"hello world").unwrap();
        fs::create_dir_all(source.join("target")).unwrap();
        fs::write(source.join("target/no"), b"no").unwrap();
        let id = WorkspaceId::new();
        assert_eq!(manifest(&source, id.clone()).unwrap().files.len(), 1);
        let first = chunk(&source, id.clone(), "a.txt", 0, 5).unwrap();
        let second = chunk(&source, id, "a.txt", 5, 99).unwrap();
        let dest = dir();
        apply_chunk(&dest, &second, None).unwrap();
        apply_chunk(&dest, &first, None).unwrap();
        assert_eq!(fs::read(dest.join("a.txt")).unwrap(), b"hello world");
        assert!(resolve_relative(&dest, "../escape").is_err());
        let _ = fs::remove_dir_all(source);
        let _ = fs::remove_dir_all(dest);
    }

    #[test]
    fn deletion_requires_matching_base_hash() {
        let root = dir();
        fs::write(root.join("old.txt"), b"old").unwrap();
        let hash = hash_file(&root.join("old.txt")).unwrap();
        assert!(apply_deletion(&root, "old.txt", Some("wrong")).is_err());
        assert!(apply_deletion(&root, "old.txt", Some(&hash)).unwrap());
        assert!(!root.join("old.txt").exists());
        let _ = fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_existing_symlink_component() {
        use std::os::unix::fs::symlink;
        let root = dir();
        let outside = dir();
        symlink(&outside, root.join("linked")).unwrap();
        assert!(resolve_relative(&root, "linked/escape.txt").is_err());
        let _ = fs::remove_dir_all(root);
        let _ = fs::remove_dir_all(outside);
    }
    #[test]
    fn project_destination_overrides_device_root_and_persists() {
        let file = dir().join("destinations.json");
        let mut map = DestinationMap::default();
        map.device_roots
            .insert("mac".into(), PathBuf::from("/work"));
        map.project_destinations
            .entry("app".into())
            .or_default()
            .insert("mac".into(), PathBuf::from("/special/app"));
        map.save(&file).unwrap();
        let map = DestinationMap::open(&file).unwrap();
        assert_eq!(
            map.destination("mac", Some("app")).unwrap(),
            PathBuf::from("/special/app")
        );
        assert_eq!(
            map.destination("mac", Some("other")).unwrap(),
            PathBuf::from("/work/other")
        );
        let _ = fs::remove_file(file);
    }
}
