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
    ".guardian-transfers",
    "node_modules",
    "target",
    "dist",
    "build",
    ".venv",
    "venv",
    "__pycache__",
];

const BLOCKED_COMPONENTS: &[&str] = &[".git", ".guardian-transfers"];

fn is_safe_single_component(name: &str) -> bool {
    if name.is_empty()
        || name.len() > MAX_RELATIVE_PATH
        || name.contains('\0')
        || name.contains('/')
        || name.contains('\\')
        || BLOCKED_COMPONENTS.contains(&name)
    {
        return false;
    }
    let mut components = Path::new(name).components();
    matches!(components.next(), Some(Component::Normal(_))) && components.next().is_none()
}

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
                let root = self.device_roots.get(device)?.clone();
                match project {
                    Some(p) if is_safe_single_component(p) => Some(root.join(p)),
                    Some(_) => None,
                    None => Some(root),
                }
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
#[cfg(unix)]
pub fn apply_chunk(
    root: &Path,
    chunk: &WorkspaceChunk,
    expected_base_hash: Option<&str>,
) -> Result<gap::WorkspaceApplyReceipt> {
    if chunk.total_size > MAX_FILE_SIZE {
        bail!("workspace file exceeds size quota");
    }
    let relative = validated_relative(&chunk.path)?;
    if !is_safe_single_component(&chunk.workspace_id.0) {
        bail!("unsafe workspace_id");
    }
    let data = B64
        .decode(&chunk.data_base64)
        .context("workspace chunk base64")?;
    if data.len() > MAX_CHUNK_SIZE || hash_bytes(&data) != chunk.chunk_sha256 {
        bail!("workspace chunk integrity check failed");
    }
    if chunk.offset.saturating_add(data.len() as u64) > chunk.total_size {
        bail!("workspace chunk exceeds advertised file size");
    }

    let root = fd_relative::Root::open(root)?;
    let destination = root.parent(relative, true)?.context("destination parent")?;
    if chunk.offset == 0 {
        destination.check_base(&chunk.content_sha256, expected_base_hash, &chunk.path)?;
    }
    let staging = Path::new(".guardian-transfers")
        .join(&chunk.workspace_id.0)
        .join(relative);
    let partial = root.parent(&staging, true)?.context("staging parent")?;
    // All subsequent I/O uses these pinned parents, not reconstructed paths.
    #[cfg(test)]
    mutation_checkpoint();
    let mut out = partial.open_partial()?;
    if out.metadata()?.len() > chunk.total_size {
        out.set_len(chunk.total_size)?;
    }
    out.seek(SeekFrom::Start(chunk.offset))?;
    out.write_all(&data)?;
    out.flush()?;
    let committed = out.metadata()?.len() == chunk.total_size
        && hash_open_file(&mut out)? == chunk.content_sha256;
    if committed {
        destination.check_base(&chunk.content_sha256, expected_base_hash, &chunk.path)?;
        partial.ensure_same_file(&out, true)?;
        partial.rename_to(&destination)?;
    }
    Ok(gap::WorkspaceApplyReceipt {
        workspace_id: chunk.workspace_id.clone(),
        path: chunk.path.clone(),
        total_size: chunk.total_size,
        content_sha256: chunk.content_sha256.clone(),
        committed,
    })
}

#[cfg(not(unix))]
pub fn apply_chunk(
    _root: &Path,
    _chunk: &WorkspaceChunk,
    _expected_base_hash: Option<&str>,
) -> Result<gap::WorkspaceApplyReceipt> {
    bail!("guarded workspace writes require Unix fd-relative operations")
}

/// Removes a manifest-declared file only when the destination still matches
/// the shared base. This prevents a remote deletion from erasing local edits.
#[cfg(unix)]
pub fn apply_deletion(
    root: &Path,
    relative: &str,
    expected_base_hash: Option<&str>,
) -> Result<bool> {
    let relative_path = validated_relative(relative)?;
    let root = fd_relative::Root::open(root)?;
    let Some(destination) = root.parent(relative_path, false)? else {
        return Ok(false);
    };
    #[cfg(test)]
    mutation_checkpoint();
    let Some(mut file) = destination.open_existing()? else {
        return Ok(false);
    };
    let expected = expected_base_hash.context("workspace deletion requires expected_base_hash")?;
    if hash_open_file(&mut file)? != expected {
        bail!("workspace conflict at {relative}");
    }
    destination.ensure_same_file(&file, false)?;
    destination.unlink()?;
    Ok(true)
}

#[cfg(not(unix))]
pub fn apply_deletion(
    _root: &Path,
    _relative: &str,
    _expected_base_hash: Option<&str>,
) -> Result<bool> {
    bail!("guarded workspace deletions require Unix fd-relative operations")
}

fn validated_relative(relative: &str) -> Result<&Path> {
    if relative.contains('\0') {
        bail!("unsafe workspace path");
    }
    let relative = Path::new(relative);
    if relative.as_os_str().is_empty()
        || relative.as_os_str().len() > MAX_RELATIVE_PATH
        || relative.is_absolute()
        || relative.components().any(|c| match c {
            Component::Normal(name) => name
                .to_str()
                .map(|s| BLOCKED_COMPONENTS.contains(&s))
                .unwrap_or(false),
            _ => true,
        })
    {
        bail!("unsafe workspace path");
    }
    Ok(relative)
}

pub fn resolve_relative(root: &Path, relative: &str) -> Result<PathBuf> {
    let relative = validated_relative(relative)?;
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

// These descriptors prevent symlink substitution from redirecting path traversal.
// They are not a sandbox against a hostile same-user process: an open directory
// can be renamed out of the root, file contents can change while hashing, and
// basename identity checks cannot make rename/unlink conditional atomically.
#[cfg(unix)]
mod fd_relative {
    use super::*;
    use std::ffi::{CStr, CString, OsStr};
    use std::io;
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::MetadataExt;

    pub(super) struct Root {
        directory: fs::File,
    }

    pub(super) struct Parent {
        directory: fs::File,
        name: CString,
    }

    fn name(value: &OsStr) -> Result<CString> {
        CString::new(value.as_bytes()).context("NUL in workspace component")
    }

    fn open_at(directory: &fs::File, name: &CStr, flags: libc::c_int) -> io::Result<fs::File> {
        // SAFETY: the directory fd and NUL-terminated name remain live throughout
        // the syscall. The mode is used only with O_CREAT; a successful fd is owned.
        let fd = unsafe {
            libc::openat(
                directory.as_raw_fd(),
                name.as_ptr(),
                flags | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0o600 as libc::c_uint,
            )
        };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: openat returned a new descriptor, owned exclusively here.
        Ok(unsafe { fs::File::from_raw_fd(fd) })
    }

    fn directory_at(parent: &fs::File, name: &CStr, create: bool) -> Result<Option<fs::File>> {
        let flags = libc::O_RDONLY | libc::O_DIRECTORY;
        match open_at(parent, name, flags) {
            Ok(dir) => return Ok(Some(dir)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error).context("open workspace directory without symlinks"),
        }
        if !create {
            return Ok(None);
        }
        // SAFETY: valid pinned parent and component name. Only newly created
        // directories receive this mode; existing project permissions are untouched.
        let result = unsafe { libc::mkdirat(parent.as_raw_fd(), name.as_ptr(), 0o700) };
        if result < 0 {
            let error = io::Error::last_os_error();
            if error.kind() != io::ErrorKind::AlreadyExists {
                return Err(error).context("create workspace directory");
            }
        }
        // Always reopen with NOFOLLOW, including after mkdirat/EEXIST: another
        // process may have substituted the component since our first open.
        Ok(Some(
            open_at(parent, name, flags).context("reopen workspace directory")?,
        ))
    }

    impl Root {
        pub(super) fn open(root: &Path) -> Result<Self> {
            let path = root
                .canonicalize()
                .with_context(|| format!("workspace root {}", root.display()))?;
            // Walk the canonical absolute path too, so its ancestors cannot be
            // silently followed if replaced with symlinks after canonicalize.
            let mut directory = fs::File::options()
                .read(true)
                .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
                .open("/")?;
            for component in path.components() {
                match component {
                    Component::RootDir => {}
                    Component::Normal(part) => {
                        directory = directory_at(&directory, &name(part)?, false)?
                            .context("workspace root disappeared")?;
                    }
                    _ => bail!("invalid canonical workspace root"),
                }
            }
            Ok(Self { directory })
        }

        pub(super) fn parent(&self, relative: &Path, create: bool) -> Result<Option<Parent>> {
            let mut components = relative.components().peekable();
            let mut directory = self.directory.try_clone()?;
            while let Some(component) = components.next() {
                let Component::Normal(part) = component else {
                    bail!("unsafe workspace component");
                };
                let name = name(part)?;
                if components.peek().is_none() {
                    return Ok(Some(Parent { directory, name }));
                }
                let Some(next) = directory_at(&directory, &name, create)? else {
                    return Ok(None);
                };
                directory = next;
            }
            bail!("empty workspace path")
        }
    }

    use std::os::unix::fs::OpenOptionsExt;

    fn validate_file(file: &fs::File, single_link: bool) -> Result<()> {
        let metadata = file.metadata()?;
        if !metadata.is_file() || (single_link && metadata.nlink() != 1) {
            bail!("workspace file must be regular with an unshared staging inode");
        }
        Ok(())
    }

    impl Parent {
        pub(super) fn open_existing(&self) -> Result<Option<fs::File>> {
            // NONBLOCK prevents a substituted FIFO from blocking before fstat.
            match open_at(
                &self.directory,
                &self.name,
                libc::O_RDONLY | libc::O_NONBLOCK,
            ) {
                Ok(file) => {
                    validate_file(&file, false)?;
                    Ok(Some(file))
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
                Err(error) => Err(error).context("open workspace file without symlinks"),
            }
        }

        pub(super) fn open_partial(&self) -> Result<fs::File> {
            let file = open_at(
                &self.directory,
                &self.name,
                libc::O_RDWR | libc::O_CREAT | libc::O_NONBLOCK,
            )?;
            // In particular, check before truncation, seeking or writing.
            validate_file(&file, true)?;
            Ok(file)
        }

        pub(super) fn check_base(
            &self,
            content_hash: &str,
            base_hash: Option<&str>,
            relative: &str,
        ) -> Result<()> {
            if let Some(mut file) = self.open_existing()? {
                let actual = hash_open_file(&mut file)?;
                if actual != content_hash && base_hash != Some(actual.as_str()) {
                    bail!("workspace conflict at {relative}");
                }
            }
            Ok(())
        }

        pub(super) fn ensure_same_file(&self, file: &fs::File, single_link: bool) -> Result<()> {
            validate_file(file, single_link)?;
            let current = self
                .open_existing()?
                .context("workspace file disappeared")?;
            validate_file(&current, single_link)?;
            let opened = file.metadata()?;
            let named = current.metadata()?;
            if opened.dev() != named.dev() || opened.ino() != named.ino() {
                bail!("workspace file changed during transfer");
            }
            Ok(())
        }

        pub(super) fn rename_to(&self, destination: &Self) -> Result<()> {
            // SAFETY: both parent fds and component strings are live and pinned.
            let result = unsafe {
                libc::renameat(
                    self.directory.as_raw_fd(),
                    self.name.as_ptr(),
                    destination.directory.as_raw_fd(),
                    destination.name.as_ptr(),
                )
            };
            if result < 0 {
                return Err(io::Error::last_os_error()).context("commit workspace file");
            }
            Ok(())
        }

        pub(super) fn unlink(&self) -> Result<()> {
            // SAFETY: valid parent fd, component string and file-only flags.
            let result =
                unsafe { libc::unlinkat(self.directory.as_raw_fd(), self.name.as_ptr(), 0) };
            if result < 0 {
                return Err(io::Error::last_os_error()).context("delete workspace file");
            }
            Ok(())
        }
    }
}

#[cfg(test)]
thread_local! {
    static MUTATION_CHECKPOINT: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        std::cell::RefCell::new(None);
}

#[cfg(test)]
fn mutation_checkpoint() {
    let hook = MUTATION_CHECKPOINT.with(|slot| slot.borrow_mut().take());
    if let Some(hook) = hook {
        hook();
    }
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
    hash_open_file(&mut fs::File::open(path)?)
}

fn hash_open_file(file: &mut fs::File) -> Result<String> {
    file.seek(SeekFrom::Start(0))?;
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
    #[cfg(unix)]
    fn incoming(path: &str, data: &[u8]) -> WorkspaceChunk {
        WorkspaceChunk {
            workspace_id: WorkspaceId::new(),
            path: path.into(),
            content_sha256: hash_bytes(data),
            chunk_sha256: hash_bytes(data),
            offset: 0,
            total_size: data.len() as u64,
            data_base64: B64.encode(data),
        }
    }

    #[cfg(unix)]
    #[test]
    fn empty_file_chunk_creates_and_reapplies_through_staging() {
        let source = dir();
        fs::write(source.join("empty.txt"), b"").unwrap();
        let id = WorkspaceId::new();
        let manifest = manifest(&source, id.clone()).unwrap();
        assert_eq!(manifest.files.len(), 1);
        assert_eq!(manifest.files[0].size, 0);
        assert_eq!(manifest.files[0].sha256, hash_bytes(b""));
        let chunk = chunk(&source, id, "empty.txt", 0, MAX_CHUNK_SIZE).unwrap();
        assert_eq!(chunk.offset, 0);
        assert_eq!(chunk.total_size, 0);
        assert_eq!(chunk.data_base64, "");
        assert_eq!(chunk.content_sha256, manifest.files[0].sha256);
        assert_eq!(chunk.chunk_sha256, hash_bytes(b""));
        let dest = dir();
        for _ in 0..2 {
            assert!(apply_chunk(&dest, &chunk, None).unwrap().committed);
            assert_eq!(fs::read(dest.join(&chunk.path)).unwrap(), b"");
            assert!(fs::metadata(dest.join(&chunk.path)).unwrap().is_file());
            assert!(
                !dest
                    .join(".guardian-transfers")
                    .join(&chunk.workspace_id.0)
                    .join(&chunk.path)
                    .exists()
            );
        }
        fs::remove_dir_all(source).unwrap();
        fs::remove_dir_all(dest).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn empty_file_truncation_requires_current_base_and_rechecks_before_commit() {
        let root = dir();
        let chunk = incoming("nested/empty.txt", b"");
        fs::create_dir(root.join("nested")).unwrap();
        fs::write(root.join(&chunk.path), b"old").unwrap();
        let base = hash_bytes(b"old");
        for expected in [None, Some("wrong")] {
            let error = apply_chunk(&root, &chunk, expected).unwrap_err();
            assert!(error.to_string().contains("workspace conflict"));
            assert_eq!(fs::read(root.join(&chunk.path)).unwrap(), b"old");
        }
        // A stale nonempty partial must be truncated, not renamed as-is.
        let partial = root
            .join(".guardian-transfers")
            .join(&chunk.workspace_id.0)
            .join(&chunk.path);
        fs::create_dir_all(partial.parent().unwrap()).unwrap();
        fs::write(&partial, b"stale partial").unwrap();
        let changed = root.join(&chunk.path);
        MUTATION_CHECKPOINT.with(|slot| {
            *slot.borrow_mut() = Some(Box::new(move || {
                fs::write(changed, b"local edit").unwrap();
            }));
        });
        assert!(
            apply_chunk(&root, &chunk, Some(&base))
                .unwrap_err()
                .to_string()
                .contains("workspace conflict")
        );
        assert_eq!(fs::read(root.join(&chunk.path)).unwrap(), b"local edit");
        assert_eq!(fs::read(&partial).unwrap(), b"");
        apply_chunk(&root, &chunk, Some(&hash_bytes(b"local edit"))).unwrap();
        assert_eq!(fs::read(root.join(&chunk.path)).unwrap(), b"");
        assert!(!partial.exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn empty_file_hashes_and_symlinks_cannot_replace_destination() {
        use std::os::unix::fs::symlink;
        let root = dir();
        let outside = dir();
        fs::write(root.join("file.txt"), b"old").unwrap();
        let base = hash_bytes(b"old");
        let mut chunk = incoming("file.txt", b"");
        chunk.chunk_sha256 = hash_bytes(b"wrong");
        assert!(apply_chunk(&root, &chunk, Some(&base)).is_err());
        chunk.chunk_sha256 = hash_bytes(b"");
        chunk.content_sha256 = hash_bytes(b"wrong");
        apply_chunk(&root, &chunk, Some(&base)).unwrap();
        assert_eq!(fs::read(root.join(&chunk.path)).unwrap(), b"old");
        chunk.content_sha256 = hash_bytes(b"");
        fs::write(outside.join("victim"), b"untouched").unwrap();
        fs::remove_file(root.join(&chunk.path)).unwrap();
        symlink(outside.join("victim"), root.join(&chunk.path)).unwrap();
        assert!(apply_chunk(&root, &chunk, Some(&hash_bytes(b"untouched"))).is_err());
        assert_eq!(fs::read(outside.join("victim")).unwrap(), b"untouched");
        fs::remove_dir_all(root).unwrap();
        fs::remove_dir_all(outside).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn nested_transfer_resumes_and_checks_final_base() {
        let root = dir();
        let mut first = incoming("nested/deeper/file.txt", b"hello world");
        let mut second = first.clone();
        first.data_base64 = B64.encode(b"hello");
        first.chunk_sha256 = hash_bytes(b"hello");
        second.offset = 5;
        second.data_base64 = B64.encode(b" world");
        second.chunk_sha256 = hash_bytes(b" world");
        assert!(!apply_chunk(&root, &second, None).unwrap().committed);
        assert!(!root.join(&first.path).exists());
        let receipt = apply_chunk(&root, &first, None).unwrap();
        assert!(receipt.committed);
        assert_eq!(receipt.content_sha256, first.content_sha256);
        assert_eq!(receipt.path, first.path);
        assert_eq!(fs::read(root.join(&first.path)).unwrap(), b"hello world");

        let mut replacement = incoming(&first.path, b"replacement");
        assert!(apply_chunk(&root, &replacement, None).is_err());
        let base = hash_bytes(b"hello world");
        let mut tail = replacement.clone();
        replacement.data_base64 = B64.encode(b"replace");
        replacement.chunk_sha256 = hash_bytes(b"replace");
        tail.offset = 7;
        tail.data_base64 = B64.encode(b"ment");
        tail.chunk_sha256 = hash_bytes(b"ment");
        apply_chunk(&root, &replacement, Some(&base)).unwrap();
        fs::write(root.join(&first.path), b"local edit").unwrap();
        assert!(apply_chunk(&root, &tail, Some(&base)).is_err());
        assert_eq!(fs::read(root.join(&first.path)).unwrap(), b"local edit");
        apply_chunk(&root, &tail, Some(&hash_bytes(b"local edit"))).unwrap();
        assert_eq!(fs::read(root.join(&first.path)).unwrap(), b"replacement");
        // Reapplying an already-current file does not need an advertised base.
        apply_chunk(&root, &tail, None).unwrap();
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinks_at_each_staging_directory_level() {
        use std::os::unix::fs::symlink;
        for level in 0..3 {
            let root = dir();
            let outside = dir();
            fs::write(outside.join("file.txt"), b"untouched").unwrap();
            let chunk = incoming("nested/file.txt", b"new");
            let components = [".guardian-transfers", &chunk.workspace_id.0, "nested"];
            let mut target = root.clone();
            for component in &components[..level] {
                target.push(component);
                fs::create_dir(&target).unwrap();
            }
            target.push(components[level]);
            symlink(&outside, &target).unwrap();
            assert!(apply_chunk(&root, &chunk, None).is_err(), "level {level}");
            assert_eq!(fs::read(outside.join("file.txt")).unwrap(), b"untouched");
            assert_eq!(fs::read_dir(&outside).unwrap().count(), 1);
            fs::remove_dir_all(root).unwrap();
            fs::remove_dir_all(outside).unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn rejects_partial_symlinks_including_dangling_links() {
        use std::os::unix::fs::symlink;
        for existing in [false, true] {
            let root = dir();
            let outside = dir();
            let victim = outside.join("victim");
            if existing {
                fs::write(&victim, b"untouched").unwrap();
            }
            let chunk = incoming("nested/file.txt", b"new");
            let partial = root
                .join(".guardian-transfers")
                .join(&chunk.workspace_id.0)
                .join(&chunk.path);
            fs::create_dir_all(partial.parent().unwrap()).unwrap();
            symlink(&victim, &partial).unwrap();
            assert!(apply_chunk(&root, &chunk, None).is_err());
            if existing {
                assert_eq!(fs::read(&victim).unwrap(), b"untouched");
            } else {
                assert!(!victim.exists());
            }
            assert!(!root.join(&chunk.path).exists());
            fs::remove_dir_all(root).unwrap();
            fs::remove_dir_all(outside).unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn rejects_partial_hardlink_before_truncation_or_write() {
        let root = dir();
        let outside = dir();
        let victim = outside.join("victim");
        fs::write(&victim, b"untouched and longer than incoming").unwrap();
        let chunk = incoming("nested/file.txt", b"new");
        let partial = root
            .join(".guardian-transfers")
            .join(&chunk.workspace_id.0)
            .join(&chunk.path);
        fs::create_dir_all(partial.parent().unwrap()).unwrap();
        fs::hard_link(&victim, &partial).unwrap();
        assert!(apply_chunk(&root, &chunk, None).is_err());
        assert_eq!(
            fs::read(&victim).unwrap(),
            b"untouched and longer than incoming"
        );
        assert!(!root.join(&chunk.path).exists());
        fs::remove_dir_all(root).unwrap();
        fs::remove_dir_all(outside).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn rejects_nonregular_partial_without_blocking() {
        use std::os::unix::ffi::OsStrExt;
        let root = dir();
        let chunk = incoming("file.txt", b"new");
        let partial = root
            .join(".guardian-transfers")
            .join(&chunk.workspace_id.0)
            .join(&chunk.path);
        fs::create_dir_all(partial.parent().unwrap()).unwrap();
        let name = std::ffi::CString::new(partial.as_os_str().as_bytes()).unwrap();
        // SAFETY: a live NUL-terminated path in this test's private directory.
        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
        assert!(apply_chunk(&root, &chunk, None).is_err());
        fs::remove_file(&partial).unwrap();
        fs::create_dir(&partial).unwrap();
        assert!(apply_chunk(&root, &chunk, None).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn destination_parent_symlink_swap_uses_pinned_directory() {
        use std::os::unix::fs::symlink;
        let root = dir();
        let outside = dir();
        fs::create_dir(root.join("nested")).unwrap();
        fs::write(root.join("nested/file.txt"), b"old").unwrap();
        fs::write(outside.join("file.txt"), b"old").unwrap();
        let chunk = incoming("nested/file.txt", b"new");
        let swap_root = root.clone();
        let swap_outside = outside.clone();
        MUTATION_CHECKPOINT.with(|slot| {
            *slot.borrow_mut() = Some(Box::new(move || {
                fs::rename(swap_root.join("nested"), swap_root.join("pinned")).unwrap();
                symlink(swap_outside, swap_root.join("nested")).unwrap();
            }));
        });
        apply_chunk(&root, &chunk, Some(&hash_bytes(b"old"))).unwrap();
        assert_eq!(fs::read(root.join("pinned/file.txt")).unwrap(), b"new");
        assert_eq!(fs::read(outside.join("file.txt")).unwrap(), b"old");
        fs::remove_dir_all(root).unwrap();
        fs::remove_dir_all(outside).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn staging_parent_symlink_swap_uses_pinned_directory() {
        use std::os::unix::fs::symlink;
        let root = dir();
        let outside = dir();
        fs::write(outside.join("file.txt"), b"untouched").unwrap();
        let chunk = incoming("nested/file.txt", b"new");
        let staging_parent = root
            .join(".guardian-transfers")
            .join(&chunk.workspace_id.0)
            .join("nested");
        let held = root.join("pinned-staging");
        let swap_held = held.clone();
        let swap_outside = outside.clone();
        MUTATION_CHECKPOINT.with(|slot| {
            *slot.borrow_mut() = Some(Box::new(move || {
                fs::rename(&staging_parent, swap_held).unwrap();
                symlink(swap_outside, &staging_parent).unwrap();
            }));
        });
        apply_chunk(&root, &chunk, None).unwrap();
        assert_eq!(fs::read(root.join(&chunk.path)).unwrap(), b"new");
        assert_eq!(fs::read(outside.join("file.txt")).unwrap(), b"untouched");
        assert!(!held.join("file.txt").exists());
        fs::remove_dir_all(root).unwrap();
        fs::remove_dir_all(outside).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn deletion_parent_symlink_swap_uses_pinned_directory() {
        use std::os::unix::fs::symlink;
        let root = dir();
        let outside = dir();
        fs::create_dir(root.join("nested")).unwrap();
        fs::write(root.join("nested/file.txt"), b"old").unwrap();
        fs::write(outside.join("file.txt"), b"old").unwrap();
        let swap_root = root.clone();
        let swap_outside = outside.clone();
        MUTATION_CHECKPOINT.with(|slot| {
            *slot.borrow_mut() = Some(Box::new(move || {
                fs::rename(swap_root.join("nested"), swap_root.join("pinned")).unwrap();
                symlink(swap_outside, swap_root.join("nested")).unwrap();
            }));
        });
        assert!(apply_deletion(&root, "nested/file.txt", Some(&hash_bytes(b"old"))).unwrap());
        assert!(!root.join("pinned/file.txt").exists());
        assert_eq!(fs::read(outside.join("file.txt")).unwrap(), b"old");
        fs::remove_dir_all(root).unwrap();
        fs::remove_dir_all(outside).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn receiver_rejects_destination_symlinks_and_preserves_permissions() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let root = dir();
        let outside = dir();
        fs::write(outside.join("file.txt"), b"old").unwrap();
        symlink(&outside, root.join("nested")).unwrap();
        let chunk = incoming("nested/file.txt", b"new");
        let base = hash_bytes(b"old");
        assert!(apply_chunk(&root, &chunk, Some(&base)).is_err());
        assert!(apply_deletion(&root, &chunk.path, Some(&base)).is_err());
        fs::remove_file(root.join("nested")).unwrap();
        fs::create_dir(root.join("nested")).unwrap();
        symlink(outside.join("file.txt"), root.join(&chunk.path)).unwrap();
        assert!(apply_chunk(&root, &chunk, Some(&base)).is_err());
        assert!(apply_deletion(&root, &chunk.path, Some(&base)).is_err());
        fs::remove_file(root.join(&chunk.path)).unwrap();
        fs::set_permissions(root.join("nested"), fs::Permissions::from_mode(0o750)).unwrap();
        apply_chunk(&root, &chunk, None).unwrap();
        assert_eq!(
            fs::metadata(root.join("nested"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o750
        );
        assert_eq!(fs::read(outside.join("file.txt")).unwrap(), b"old");
        assert!(!apply_deletion(&root, "missing/child/file.txt", None).unwrap());
        fs::remove_dir_all(root).unwrap();
        fs::remove_dir_all(outside).unwrap();
    }

    #[cfg(not(unix))]
    #[test]
    fn receiver_fails_closed_without_unix() {
        let root = dir();
        fs::write(root.join("file.txt"), b"old").unwrap();
        let chunk = chunk(&root, WorkspaceId::new(), "file.txt", 0, 16).unwrap();
        assert!(apply_chunk(&root, &chunk, None).is_err());
        assert!(apply_deletion(&root, "file.txt", Some(&hash_bytes(b"old"))).is_err());
        assert_eq!(fs::read(root.join("file.txt")).unwrap(), b"old");
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn invalid_hashes_never_replace_destination() {
        let root = dir();
        fs::write(root.join("file.txt"), b"old").unwrap();
        let mut chunk = incoming("file.txt", b"new");
        chunk.chunk_sha256 = hash_bytes(b"wrong");
        assert!(apply_chunk(&root, &chunk, Some(&hash_bytes(b"old"))).is_err());
        chunk.chunk_sha256 = hash_bytes(b"new");
        chunk.content_sha256 = hash_bytes(b"wrong");
        let receipt = apply_chunk(&root, &chunk, Some(&hash_bytes(b"old"))).unwrap();
        assert!(!receipt.committed);
        assert_eq!(fs::read(root.join("file.txt")).unwrap(), b"old");
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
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

    #[cfg(unix)]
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
        assert!(map.destination("mac", Some("../escape")).is_none());
        let _ = fs::remove_file(file);
    }

    #[test]
    fn rejects_git_dir_unsafe_workspace_id_and_unverified_deletion() {
        let root = dir();
        assert!(resolve_relative(&root, ".git/hooks/post-checkout").is_err());
        assert!(resolve_relative(&root, ".git/config").is_err());
        assert!(resolve_relative(&root, ".guardian-transfers/x").is_err());

        fs::write(root.join("keep.txt"), b"keep").unwrap();
        assert!(apply_deletion(&root, "keep.txt", None).is_err());
        assert!(root.join("keep.txt").exists());

        let bad_chunk =
            chunk(&root, WorkspaceId("../../escape".into()), "keep.txt", 0, 16).unwrap();
        assert!(apply_chunk(&root, &bad_chunk, None).is_err());
        let _ = fs::remove_dir_all(root);
    }
}
