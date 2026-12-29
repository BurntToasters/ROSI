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
    cfg!(target_os = "linux") && crate::platform::flatpak()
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
fn writable_mount(table: &str, base: &Path, filesystem: Option<&str>) -> bool {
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
            && filesystem
                .is_none_or(|kind| fields.any(|field| field == "-") && fields.next() == Some(kind))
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

/// Reject missing grants, dangling links and symlinks out of the grant, whose
/// real folder is `base`. Only missing descendants of an existing granted
/// directory may be created.
fn inside_grant(path: &Path, base: &Path, for_creation: bool) -> bool {
    if !base.is_dir() {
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

fn document_locations() -> (PathBuf, Option<PathBuf>) {
    #[cfg(feature = "e2e")]
    if fixture().is_file() {
        let data = crate::app_state::data_dir();
        let run = data.canonicalize().unwrap_or(data).join("e2e-flatpak-run");
        return (run.join("flatpak/doc"), Some(run.join("user/1000/doc")));
    }
    let runtime = std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .filter(|dir| dir.is_absolute() && dir.parent().is_some())
        .map(|dir| dir.join("doc"));
    (PathBuf::from("/run/flatpak/doc"), runtime)
}

/// Return the root as spelled in the request and the sandbox mount it may
/// alias. Loading a preference needs only this lexical check.
pub(super) fn document_root(path: &Path) -> Option<(PathBuf, PathBuf)> {
    let (mount, runtime) = document_locations();
    let root = if path.starts_with(&mount) {
        mount.clone()
    } else {
        runtime.filter(|dir| path.starts_with(dir))?
    };
    (path != root).then_some((root, mount))
}

pub(super) fn granted(path: &Path, for_creation: bool) -> bool {
    let Some(table) = mount_table() else {
        return false;
    };
    let home = crate::app_state::home_dir().and_then(|home| home.canonicalize().ok());
    for base in crate::app_state::media_dirs() {
        // Flatpak recreates a linked folder as a link and mounts its target,
        // so only the real folder is in the mount table.
        let Ok(real) = base.canonicalize() else {
            continue;
        };
        if base.is_absolute()
            && real.parent().is_some()
            && home.as_ref() != Some(&real)
            && (path.starts_with(base) || path.starts_with(&real))
            && writable_mount(&table, &real, None)
            && inside_grant(path, &real, for_creation)
        {
            return true;
        }
    }
    let Some((root, mount)) = document_root(path) else {
        return false;
    };
    // Flatpak links $XDG_RUNTIME_DIR/doc to /run/flatpak/doc. Older
    // sandboxes mount it directly. Resolve only this known root, never
    // the user-supplied document ID or exported folder.
    let Ok(actual) = root.canonicalize() else {
        return false;
    };
    if (actual != root && actual != mount) || !writable_mount(&table, &actual, Some("fuse.portal"))
    {
        return false;
    }
    let Ok(relative) = path.strip_prefix(&root) else {
        return false;
    };
    // The individual grant is doc/<document id>/<exported folder>. The
    // portal mount alone cannot authorize a missing or revoked document.
    let mut parts = relative.iter();
    let (Some(id), Some(folder)) = (parts.next(), parts.next()) else {
        return false;
    };
    let export = actual.join(id).join(folder);
    // A link in place of the export is not the folder the user approved.
    export.canonicalize().is_ok_and(|real| real == export)
        && inside_grant(&actual.join(relative), &export, for_creation)
}
