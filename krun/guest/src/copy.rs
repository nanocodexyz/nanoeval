use std::{
    ffi::OsStr,
    fs, io,
    os::unix::{ffi::OsStrExt, fs::symlink},
    path::Path,
    sync::{Mutex, PoisonError},
};

use nix::mount::{MntFlags, MsFlags, mount, umount2};

use crate::{NONE, namespace, step};

const EXCHANGE: &str = "/.nanoeval-io";

static SHARE: Mutex<()> = Mutex::new(());

pub(crate) fn into_guest(from: &[u8], to: &[u8]) -> io::Result<()> {
    with_share(|share| {
        tree(
            &share.join(OsStr::from_bytes(from)),
            Path::new(OsStr::from_bytes(to)),
        )
    })
}

pub(crate) fn out_of_guest(from: &[u8], to: &[u8]) -> io::Result<()> {
    with_share(|share| {
        tree(
            Path::new(OsStr::from_bytes(from)),
            &share.join(OsStr::from_bytes(to)),
        )
    })
}

fn with_share(work: impl FnOnce(&Path) -> io::Result<()>) -> io::Result<()> {
    let _guard = SHARE.lock().unwrap_or_else(PoisonError::into_inner);
    if namespace::active() {
        return work(Path::new(wire::NAMESPACE_EXCHANGE));
    }
    fs::create_dir(EXCHANGE)?;
    let result = step(
        "mount the exchange share",
        mount(
            Some(wire::IO_TAG),
            EXCHANGE,
            Some("virtiofs"),
            MsFlags::empty(),
            NONE,
        ),
    )
    .and_then(|()| {
        let result = work(Path::new(EXCHANGE));
        step(
            "unmount the exchange share",
            umount2(EXCHANGE, MntFlags::MNT_DETACH),
        )
        .and(result)
    });
    fs::remove_dir(EXCHANGE)?;
    result
}

fn tree(from: &Path, to: &Path) -> io::Result<()> {
    let metadata = step(&from.display().to_string(), fs::symlink_metadata(from))?;
    let kind = metadata.file_type();
    if kind.is_symlink() {
        if fs::symlink_metadata(to).is_ok() {
            let _ = fs::remove_file(to);
        }
        symlink(fs::read_link(from)?, to)
    } else if kind.is_dir() {
        fs::create_dir_all(to)?;
        for entry in fs::read_dir(from)? {
            let entry = entry?;
            tree(&entry.path(), &to.join(entry.file_name()))?;
        }
        fs::set_permissions(to, metadata.permissions())
    } else if kind.is_file() {
        if let Ok(dest) = fs::symlink_metadata(to) {
            if dest.file_type().is_symlink() || dest.permissions().readonly() {
                let _ = fs::remove_file(to);
            }
        }
        fs::copy(from, to).map(|_| ())
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::os::unix::net::UnixListener;

    use super::*;

    #[test]
    fn tree_skips_unix_sockets_without_failing_directory_copy() {
        let root = std::env::temp_dir().join(format!("nanoeval-copy-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let src = root.join("src");
        let dst = root.join("dst");
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("keep.txt"), b"ok").unwrap();
        symlink("keep.txt", src.join("link.txt")).unwrap();
        let _sock = UnixListener::bind(src.join("supervisor.sock")).unwrap();

        tree(&src, &dst).unwrap();

        assert_eq!(fs::read(dst.join("keep.txt")).unwrap(), b"ok");
        assert_eq!(
            fs::read_link(dst.join("link.txt")).unwrap(),
            Path::new("keep.txt")
        );
        assert!(!dst.join("supervisor.sock").exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn tree_overwrites_existing_symlink_and_readonly_file() {
        use std::os::unix::fs::PermissionsExt;

        let root = std::env::temp_dir().join(format!(
            "nanoeval-copy-overwrite-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let src = root.join("src");
        let dst = root.join("dst");
        fs::create_dir_all(&src).unwrap();
        fs::create_dir_all(&dst).unwrap();

        symlink("old_target", dst.join("link.txt")).unwrap();
        fs::write(dst.join("ro.txt"), b"old").unwrap();
        fs::set_permissions(dst.join("ro.txt"), fs::Permissions::from_mode(0o444)).unwrap();
        fs::write(root.join("outside.txt"), b"keep_outside").unwrap();
        symlink(root.join("outside.txt"), dst.join("file.txt")).unwrap();

        symlink("new_target", src.join("link.txt")).unwrap();
        fs::write(src.join("ro.txt"), b"new_ro").unwrap();
        fs::write(src.join("file.txt"), b"new_file").unwrap();

        tree(&src, &dst).unwrap();

        assert_eq!(
            fs::read_link(dst.join("link.txt")).unwrap(),
            Path::new("new_target")
        );
        assert_eq!(fs::read(dst.join("ro.txt")).unwrap(), b"new_ro");
        assert_eq!(fs::read(dst.join("file.txt")).unwrap(), b"new_file");
        assert_eq!(
            fs::read(root.join("outside.txt")).unwrap(),
            b"keep_outside"
        );
        let _ = fs::remove_dir_all(&root);
    }
}
