//! 先固定真实目录，再在同一目录句柄下创建和发布，避免再次跟随被替换的链接。
use super::ATOMIC_TMP_SEQ;
use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io::{self, Write};
use std::path::Path;
use std::sync::atomic::Ordering;

pub(crate) struct ScopedFile {
    dir: platform::Directory,
    name: OsString,
}

impl ScopedFile {
    pub(super) fn open(parent: &Path, name: &OsStr, create: bool) -> io::Result<Self> {
        Ok(Self {
            dir: platform::Directory::open(parent, create)?,
            name: name.into(),
        })
    }

    pub(crate) fn check_source(&self) -> io::Result<()> {
        self.dir.regular(&self.name)
    }

    pub(crate) fn reader(&self) -> io::Result<File> {
        self.check_source()?;
        let file = self.dir.read(&self.name)?;
        if !file.metadata()?.is_file() {
            return Err(io::Error::other("资源不是普通文件"));
        }
        Ok(file)
    }

    pub(crate) fn move_to(&self, target: &Self) -> io::Result<()> {
        self.check_source()?;
        self.dir.publish(&self.name, target)
    }

    pub(crate) fn write(&self, bytes: &[u8]) -> io::Result<()> {
        let seq = ATOMIC_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp = OsString::from(format!(".lame-export-{}-{seq}.tmp", std::process::id()));
        if tmp == self.name {
            return Err(io::Error::other("临时文件名冲突"));
        }
        let mut file = self.dir.create(&tmp)?;
        let written = file.write_all(bytes).and_then(|_| file.sync_all());
        drop(file);
        if let Err(error) = written.and_then(|_| self.dir.publish(&tmp, self)) {
            if let Err(cleanup) = self.dir.remove(&tmp) {
                return Err(io::Error::other(format!(
                    "{error}，清理临时文件失败：{cleanup}"
                )));
            }
            return Err(error);
        }
        Ok(())
    }
}

#[cfg(unix)]
mod platform {
    use super::*;
    use rustix::fs::{self, AtFlags, FileType, Mode, OFlags, RenameFlags};
    use rustix::io::Errno;
    use std::os::fd::OwnedFd;

    pub(super) struct Directory(OwnedFd);

    impl Directory {
        pub fn open(path: &Path, create: bool) -> io::Result<Self> {
            let flags = OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::RDONLY;
            let mut fd = fs::open("/", flags, Mode::empty())?;
            for part in path.strip_prefix("/").map_err(io::Error::other)?.iter() {
                fd = match fs::openat(&fd, part, flags, Mode::empty()) {
                    Err(Errno::NOENT) if create => {
                        match fs::mkdirat(&fd, part, Mode::RWXU) {
                            Ok(()) | Err(Errno::EXIST) => (),
                            Err(e) => return Err(e.into()),
                        }
                        fs::openat(&fd, part, flags, Mode::empty())?
                    }
                    result => result?,
                };
            }
            Ok(Self(fd))
        }

        pub fn regular(&self, name: &OsStr) -> io::Result<()> {
            let stat = fs::statat(&self.0, name, AtFlags::SYMLINK_NOFOLLOW)?;
            if FileType::from_raw_mode(stat.st_mode) != FileType::RegularFile {
                return Err(io::Error::other("只允许移动普通文件"));
            }
            Ok(())
        }

        pub fn create(&self, name: &OsStr) -> io::Result<File> {
            let flags =
                OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::WRONLY | OFlags::CLOEXEC;
            Ok(fs::openat(&self.0, name, flags, Mode::RUSR | Mode::WUSR)?.into())
        }

        pub fn read(&self, name: &OsStr) -> io::Result<File> {
            let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK;
            Ok(fs::openat(&self.0, name, flags, Mode::empty())?.into())
        }

        pub fn remove(&self, name: &OsStr) -> io::Result<()> {
            Ok(fs::unlinkat(&self.0, name, AtFlags::empty())?)
        }

        pub fn publish(&self, name: &OsStr, dest: &ScopedFile) -> io::Result<()> {
            if fs::fstat(&self.0)?.st_dev != fs::fstat(&dest.dir.0)?.st_dev {
                return Err(io::ErrorKind::CrossesDevices.into());
            }
            // macOS 允许同一文件重命名到自身。先拒绝别名和原路径，
            // 再用排他改名防止检查后另一写者抢占目标。
            match fs::statat(&dest.dir.0, &dest.name, AtFlags::SYMLINK_NOFOLLOW) {
                Ok(_) => return Err(io::ErrorKind::AlreadyExists.into()),
                Err(Errno::NOENT) => (),
                Err(e) => return Err(e.into()),
            }
            fs::renameat_with(
                &self.0,
                name,
                &dest.dir.0,
                &dest.name,
                RenameFlags::NOREPLACE,
            )?;
            Ok(())
        }
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::fs::{self, OpenOptions};
    use std::os::windows::{
        ffi::OsStrExt,
        fs::{MetadataExt, OpenOptionsExt},
    };
    use std::path::{Component, PathBuf};
    use windows_sys::Win32::Storage::FileSystem::*;

    pub(super) struct Directory {
        path: PathBuf,
        // 不共享删除权限，持有各级目录直到操作完成。
        _locks: Vec<File>,
    }

    impl Directory {
        pub fn open(path: &Path, create: bool) -> io::Result<Self> {
            let mut current = PathBuf::new();
            let mut locks = Vec::new();
            for part in path.components() {
                current.push(part);
                if !matches!(part, Component::Normal(_)) {
                    continue;
                }
                if create {
                    match fs::create_dir(&current) {
                        Ok(()) => (),
                        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
                        Err(e) => return Err(e),
                    }
                }
                let file = OpenOptions::new()
                    .read(true)
                    .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
                    .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
                    .open(&current)?;
                let meta = file.metadata()?;
                if !meta.is_dir() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                    return Err(io::Error::other("不安全的目录链接"));
                }
                locks.push(file);
            }
            Ok(Self {
                path: current,
                _locks: locks,
            })
        }
        pub fn regular(&self, name: &OsStr) -> io::Result<()> {
            let meta = fs::symlink_metadata(self.path.join(name))?;
            if !meta.is_file() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return Err(io::Error::other("只允许移动普通文件"));
            }
            Ok(())
        }
        pub fn create(&self, name: &OsStr) -> io::Result<File> {
            File::create_new(self.path.join(name))
        }
        pub fn read(&self, name: &OsStr) -> io::Result<File> {
            let file = OpenOptions::new().read(true).custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                .open(self.path.join(name))?;
            if file.metadata()?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return Err(io::Error::other("不安全的资源链接"));
            }
            Ok(file)
        }
        pub fn remove(&self, name: &OsStr) -> io::Result<()> {
            fs::remove_file(self.path.join(name))
        }
        pub fn publish(&self, name: &OsStr, dest: &ScopedFile) -> io::Result<()> {
            match fs::symlink_metadata(dest.dir.path.join(&dest.name)) {
                Ok(_) => return Err(io::ErrorKind::AlreadyExists.into()),
                Err(e) if e.kind() == io::ErrorKind::NotFound => (),
                Err(e) => return Err(e),
            }
            let wide = |p: PathBuf| p.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
            let src = wide(self.path.join(name));
            let dst = wide(dest.dir.path.join(&dest.name));
            // SAFETY: 两个以 NUL 结尾的缓冲区在调用期间有效。零标志禁止覆盖和跨卷复制。
            if unsafe { MoveFileExW(src.as_ptr(), dst.as_ptr(), 0) } == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }
    }
}

#[cfg(all(test, unix))]
#[test]
fn workspace_rejects_cross_volume_before_publish() {
    use std::fs;
    use std::os::unix::fs::MetadataExt;
    let ws = tempfile::tempdir().unwrap();
    let parent = ws.path().canonicalize().unwrap();
    fs::write(parent.join("note"), "unchanged").unwrap();
    // 只读取第二个文件系统的设备号。既有的 null 节点也受排他发布保护。
    let other = Path::new("/dev");
    assert_ne!(
        parent.metadata().unwrap().dev(),
        other.metadata().unwrap().dev()
    );
    let source = ScopedFile::open(&parent, "note".as_ref(), false).unwrap();
    let target = ScopedFile::open(other, "null".as_ref(), false).unwrap();
    assert_eq!(
        source.move_to(&target).unwrap_err().kind(),
        std::io::ErrorKind::CrossesDevices
    );
    assert_eq!(
        fs::read_to_string(parent.join("note")).unwrap(),
        "unchanged"
    );
}
