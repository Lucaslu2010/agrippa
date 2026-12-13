//! Local private state primitives. Callers must choose a dedicated application
//! directory; we never change permissions on an arbitrary shared parent.
use anyhow::{Context, Result, ensure};
#[cfg(unix)]
use std::fs::File;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

fn parent(path: &Path) -> &Path {
    path.parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
}

fn regular_owned(metadata: &fs::Metadata) -> Result<()> {
    ensure!(
        metadata.is_file() && !metadata.file_type().is_symlink(),
        "private state must be a regular file, not a symlink"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        ensure!(
            metadata.uid() == unsafe { libc::geteuid() },
            "private state is owned by another user"
        );
        ensure!(
            metadata.nlink() == 1,
            "private state must not have hard links"
        );
    }
    Ok(())
}

fn check_dir(path: &Path, repair: bool) -> Result<()> {
    let metadata = fs::symlink_metadata(path)
        .with_context(|| format!("inspect private directory {}", path.display()))?;
    ensure!(
        metadata.is_dir() && !metadata.file_type().is_symlink(),
        "private parent must be a directory, not a symlink: {}",
        path.display()
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        ensure!(
            metadata.uid() == unsafe { libc::geteuid() },
            "private directory is owned by another user"
        );
        if repair {
            fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
        } else {
            ensure!(
                metadata.permissions().mode() & 0o077 == 0,
                "state parent must be private (0700); use a dedicated state directory: {}",
                path.display()
            );
        }
    }
    #[cfg(not(unix))]
    let _ = repair;
    Ok(())
}

fn create_private_dir(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(_) => return Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    if let Some(p) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        create_private_dir(p)?;
        ensure!(
            !fs::symlink_metadata(p)?.file_type().is_symlink(),
            "private directory parent is a symlink"
        );
    }
    #[cfg(not(unix))]
    let builder = fs::DirBuilder::new();
    #[cfg(unix)]
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    match builder.create(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => check_dir(path, false),
        Err(e) => Err(e.into()),
    }
}

/// Explicitly repair an application-owned directory, not a generic parent.
pub fn ensure_private_dir(path: &Path) -> Result<()> {
    create_private_dir(path)?;
    check_dir(path, true)
}

pub fn check_private_parent(path: &Path) -> Result<()> {
    create_private_dir(parent(path))?;
    check_dir(parent(path), false)
}

fn private_options() -> OpenOptions {
    #[cfg(not(unix))]
    let options = OpenOptions::new();
    #[cfg(unix)]
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
    }
    options
}

/// Check before reading and repair existing owner-only file permissions. Returns
/// false only for a genuinely missing file; permission/IO errors are propagated.
pub fn ensure_private_file(path: &Path) -> Result<bool> {
    check_private_parent(path)?;
    let metadata = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.into()),
    };
    regular_owned(&metadata)?;
    let file = private_options().read(true).open(path)?;
    regular_owned(&file.metadata()?)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    Ok(true)
}

/// Create/validate the SQLite inode then CLOSE the validation fd before opening
/// SQLite. Closing any fd to a POSIX-locked inode later can release SQLite locks.
pub fn prepare_private_database(path: &Path) -> Result<()> {
    check_private_parent(path)?;
    if let Ok(metadata) = fs::symlink_metadata(path) {
        regular_owned(&metadata)?;
    }
    let file = private_options()
        .read(true)
        .write(true)
        .create(true)
        .open(path)?;
    regular_owned(&file.metadata()?)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    drop(file);
    Ok(())
}

pub fn write_private_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    check_private_parent(path)?;
    // Repair regular existing files, but refuse links (including dangling links).
    ensure_private_file(path)?;
    let mut name = path
        .file_name()
        .context("private file needs a filename")?
        .to_os_string();
    name.push(format!(
        ".{}.{}.tmp",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let tmp = path.with_file_name(name);
    let mut file = private_options()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .with_context(|| format!("create private temporary file {}", tmp.display()))?;
    let result = (|| -> Result<()> {
        file.write_all(bytes)?;
        file.sync_all()?;
        // Recheck immediately before replacement; never replace a symlink.
        if let Ok(metadata) = fs::symlink_metadata(path) {
            regular_owned(&metadata)?;
        }
        fs::rename(&tmp, path).with_context(|| format!("replace {}", path.display()))?;
        #[cfg(unix)]
        File::open(parent(path))?.sync_all()?;
        Ok(())
    })();
    drop(file);
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// Explicit operator backup, never automatic import/replay. Exclusive creation
/// prevents replacing another backup; the source remains until the copy is fsynced.
pub fn quarantine_private_file_to(path: &Path, destination: &Path) -> Result<PathBuf> {
    check_private_parent(&destination.join("backup"))?;
    let metadata = fs::symlink_metadata(path)?;
    regular_owned(&metadata)?;
    ensure!(
        metadata.len() <= 128 * 1024 * 1024,
        "legacy file exceeds bounded quarantine size; back it up manually"
    );
    let mut name = path
        .file_name()
        .context("legacy file needs filename")?
        .to_os_string();
    name.push(format!(".quarantine-{}", uuid::Uuid::new_v4()));
    let backup = destination.join(name);
    let mut input = private_options().read(true).open(path)?;
    regular_owned(&input.metadata()?)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        input.set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    let mut output = private_options()
        .write(true)
        .create_new(true)
        .open(&backup)?;
    let copied = std::io::copy(
        &mut std::io::Read::by_ref(&mut input).take(128 * 1024 * 1024 + 1),
        &mut output,
    )?;
    ensure!(
        copied == metadata.len(),
        "legacy state changed during quarantine; stop old writers and retry (backup retained)"
    );
    output.sync_all()?;
    drop(output);
    drop(input);
    #[cfg(unix)]
    File::open(destination)?.sync_all()?;
    fs::remove_file(path)?;
    #[cfg(unix)]
    File::open(parent(path))?.sync_all()?;
    Ok(backup)
}

pub fn quarantine_private_file(path: &Path) -> Result<Option<PathBuf>> {
    if !ensure_private_file(path)? {
        return Ok(None);
    }
    quarantine_private_file_to(path, parent(path)).map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn dir() -> PathBuf {
        let path = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("gap-private-{}", uuid::Uuid::new_v4()));
        ensure_private_dir(&path).unwrap();
        path
    }
    #[test]
    fn atomic_replacement_and_explicit_quarantine_preserve_data() {
        let directory = dir();
        let path = directory.join("state");
        write_private_atomic(&path, b"first").unwrap();
        write_private_atomic(&path, b"second").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"second");
        assert!(write_private_atomic(&directory, b"not a file").is_err());
        let backup = quarantine_private_file(&path).unwrap().unwrap();
        assert!(!path.exists());
        assert_eq!(fs::read(backup).unwrap(), b"second");
        fs::remove_dir_all(directory).unwrap();
    }
    #[cfg(unix)]
    #[test]
    fn repairs_owned_files_rejects_links_and_shared_parents() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let directory = dir();
        let path = directory.join("state");
        fs::write(&path, b"original").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(ensure_private_file(&path).unwrap());
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(fs::read(&path).unwrap(), b"original");
        let link = directory.join("link");
        symlink(&path, &link).unwrap();
        assert!(write_private_atomic(&link, b"bad").is_err());
        let hard = directory.join("hard");
        fs::hard_link(&path, &hard).unwrap();
        assert!(write_private_atomic(&hard, b"bad").is_err());
        fs::remove_file(hard).unwrap();
        let shared = directory.join("shared");
        fs::create_dir(&shared).unwrap();
        fs::set_permissions(&shared, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(write_private_atomic(&shared.join("state"), b"bad").is_err());
        assert_eq!(
            fs::metadata(shared).unwrap().permissions().mode() & 0o777,
            0o755
        );
        fs::remove_dir_all(directory).unwrap();
    }
}
