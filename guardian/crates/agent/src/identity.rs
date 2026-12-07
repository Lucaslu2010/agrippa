//! Stable local identity, kept private without replacing an existing identity.
use anyhow::{Context, Result, ensure};
use std::path::{Path, PathBuf};

pub fn persistent_agent_id() -> Result<String> {
    let home =
        std::env::var_os("HOME").context("HOME is required for persistent agent identity")?;
    persistent_agent_id_at(&PathBuf::from(home).join(".guardian/agent-device-id"))
}
fn persistent_agent_id_at(path: &Path) -> Result<String> {
    gap::ensure_private_dir(
        path.parent()
            .context("agent identity needs private parent")?,
    )?;
    if gap::ensure_private_file(path)? {
        ensure!(
            std::fs::metadata(path)?.len() <= 1024,
            "agent identity file is too large; preserve and repair it explicitly"
        );
        let id = std::fs::read_to_string(path)
            .with_context(|| format!("read agent identity {}", path.display()))?;
        let id = id.trim();
        ensure!(
            gap::handshake::valid_peer_id(id),
            "existing agent identity is empty or invalid; preserve and repair it explicitly"
        );
        return Ok(id.to_string());
    }
    let id = format!("agent-{}", uuid::Uuid::new_v4());
    gap::write_private_atomic(path, id.as_bytes()).context("persist new agent identity")?;
    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn path() -> PathBuf {
        std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("guardian-id-{}", uuid::Uuid::new_v4()))
            .join("agent-device-id")
    }
    #[test]
    fn identity_is_persisted_and_existing_id_is_kept() {
        let path = path();
        let first = persistent_agent_id_at(&path).unwrap();
        assert_eq!(first, persistent_agent_id_at(&path).unwrap());
        std::fs::write(&path, "previous-device\n").unwrap();
        assert_eq!(persistent_agent_id_at(&path).unwrap(), "previous-device");
        std::fs::write(&path, "").unwrap();
        assert!(persistent_agent_id_at(&path).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"");
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }
    #[cfg(unix)]
    #[test]
    fn owner_permissions_are_repaired_without_regeneration_and_symlinks_refused() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let path = path();
        let parent = path.parent().unwrap();
        std::fs::create_dir(parent).unwrap();
        std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(&path, "kept-id").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(persistent_agent_id_at(&path).unwrap(), "kept-id");
        assert_eq!(
            std::fs::metadata(parent).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let link = parent.join("link");
        symlink(&path, &link).unwrap();
        assert!(persistent_agent_id_at(&link).is_err());
        let link_parent = parent.with_extension("link");
        symlink(parent, &link_parent).unwrap();
        assert!(persistent_agent_id_at(&link_parent.join("id")).is_err());
        std::fs::remove_file(link_parent).unwrap();
        std::fs::remove_dir_all(parent).unwrap();
    }
}
