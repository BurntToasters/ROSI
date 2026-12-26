//! A writable path inside the sandbox can be a temporary copy of a host
//! folder. Check the live bind mount or document grant before creating it.

use std::path::{Path, PathBuf};

#[cfg(feature = "e2e")]
fn fixture() -> PathBuf {
    crate::app_state::data_dir().join("e2e-flatpak-mountinfo")
}

pub(super) fn active() -> bool {
    #[cfg(feature = "e2e")]
    if fixture().is_file() {
        return true;
    }
    crate::platform::flatpak()
}

fn mount_table() -> Option<String> {
    #[cfg(feature = "e2e")]
    if fixture().is_file() {
        return std::fs::read_to_string(fixture()).ok();
    }
    let bytes = std::fs::read("/proc/self/mountinfo").ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

/// The mount point is field five. Kernel escaping keeps whitespace and
/// backslashes in a path distinct from field separators.
fn writable_mount(table: &str, base: &Path) -> bool {
    let Some(base) = base.to_str() else {
        return false;
    };
    let escaped = base
        .replace('\\', "\\134")
        .replace(' ', "\\040")
        .replace('\t', "\\011")
        .replace('\n', "\\012");
    table.lines().any(|line| {
        let mut fields = line.split_ascii_whitespace();
        fields.nth(4) == Some(escaped.as_str())
            && fields
                .next()
                .is_some_and(|flags| flags.split(',').any(|flag| flag == "rw"))
    })
}

/// The shared document mount can be writable even after one folder's
/// write grant was withdrawn. Check the directory where creation starts.
fn can_create(directory: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;

    if !directory
        .metadata()
        .is_ok_and(|meta| meta.is_dir() && !meta.permissions().readonly())
    {
        return false;
    }
    let Ok(path) = std::ffi::CString::new(directory.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: `path` is a live, NUL-terminated string for the duration of the call.
    unsafe {
        libc::faccessat(
            libc::AT_FDCWD,
            path.as_ptr(),
            libc::W_OK | libc::X_OK,
            libc::AT_EACCESS,
        ) == 0
    }
}

/// Reject missing grants, dangling links and symlinks out of the grant.
/// Only missing descendants of an existing granted directory may be created.
fn inside_grant(path: &Path, base: &Path, for_creation: bool) -> bool {
    if !path.starts_with(base) || !base.is_dir() {
        return false;
    }
    let Ok(real_base) = base.canonicalize() else {
        return false;
    };
    if real_base != base {
        return false;
    }
    for ancestor in path.ancestors() {
        match ancestor.symlink_metadata() {
            Ok(_) => {
                return ancestor.canonicalize().is_ok_and(|real| {
                    real.starts_with(base) && (!for_creation || can_create(&real))
                })
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return false,
        }
    }
    false
}

pub(super) fn granted(path: &Path, for_creation: bool) -> bool {
    let Some(table) = mount_table() else {
        return false;
    };
    let home = crate::app_state::home_dir();
    for base in crate::app_state::media_dirs() {
        if base.is_absolute()
            && base.parent().is_some()
            && home.as_ref() != Some(base)
            && path.starts_with(base)
            && writable_mount(&table, base)
            && inside_grant(path, base, for_creation)
        {
            return true;
        }
    }
    let Some(runtime) = std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from) else {
        return false;
    };
    let root = runtime.join("doc");
    let Ok(relative) = path.strip_prefix(&root) else {
        return false;
    };
    // The individual grant is doc/<document id>/<exported folder>. The
    // portal mount alone cannot authorize a missing or revoked document.
    let mut parts = relative.iter();
    let (Some(id), Some(folder)) = (parts.next(), parts.next()) else {
        return false;
    };
    writable_mount(&table, &root) && inside_grant(path, &root.join(id).join(folder), for_creation)
}
