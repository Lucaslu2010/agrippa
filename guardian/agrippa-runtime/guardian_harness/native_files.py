"""Native filesystem operations used by Agrippa's private storage and snapshots."""
from __future__ import annotations

from contextlib import ExitStack, contextmanager
import os
import ntpath
from pathlib import Path, PureWindowsPath
import stat

if os.name == 'nt':
    import msvcrt
    import pywintypes
    import win32api
    import win32con
    import win32file
    import win32security as security

    # These Win32 SDK flags are missing from pywin32's win32con module.
    FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000
    MOVEFILE_WRITE_THROUGH = 0x8
else:
    import fcntl


def linked(path):
    return path.is_symlink() or (os.name == 'nt' and path.exists() and bool(getattr(path.lstat(), 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT))


def private_storage_name(name):
    name = name.casefold()
    return (name in {'credentialvault', 'guardian-sync', 'device-v2.json', 'workspace-history'}
            or name.startswith(('credentials.v1.enc', '.credentials.v1.enc', '.vault-',
                                'credentials.bin', '.credentials.bin', '.agrippa-tmp.', '.agrippa-restore-')))


def portable_name(name):
    # File names are interpreted by the receiving OS too. ntpath also works on Unix.
    if hasattr(ntpath, 'isreserved'):
        return not ntpath.isreserved(name)
    return (not PureWindowsPath(name).is_reserved() and not name.endswith((' ', '.'))
            and not any(ch in '<>:"/\\|?*' or ord(ch) < 32 for ch in name))


@contextmanager
def _closing_handle(handle):
    try:
        yield handle
    finally:
        if handle:
            handle.Close()


def _current_user():
    with _closing_handle(security.OpenProcessToken(win32api.GetCurrentProcess(), win32con.TOKEN_QUERY)) as token:
        return security.GetTokenInformation(token, security.TokenUser)[0]


def _windows_owner(handle, *, private):
    user = _current_user()
    mask = security.OWNER_SECURITY_INFORMATION
    if private:
        mask |= security.DACL_SECURITY_INFORMATION
    descriptor = security.GetSecurityInfo(handle, security.SE_FILE_OBJECT, mask)
    admins = security.CreateWellKnownSid(security.WinBuiltinAdministratorsSid, None)
    if descriptor.GetSecurityDescriptorOwner() not in (user, admins):
        return False
    if not private:
        return True
    acl = descriptor.GetSecurityDescriptorDacl()
    if acl is None:
        return False
    # Python's mode 0700 directory ACL grants access to Owner Rights, which
    # represents the owner already checked above.
    owner_rights = security.ConvertStringSidToSid('S-1-3-4')
    allowed = (user, admins, security.CreateWellKnownSid(security.WinLocalSystemSid, None),
               security.CreateWellKnownSid(security.WinCreatorOwnerSid, None), owner_rights)
    for index in range(acl.GetAceCount()):
        header, _, *details = acl.GetAce(index)
        if header[0] == security.ACCESS_DENIED_ACE_TYPE or header[1] & win32con.INHERIT_ONLY_ACE:
            continue
        if header[0] != security.ACCESS_ALLOWED_ACE_TYPE or details[-1] not in allowed:
            return False
    return True


def _handle(path, *, directory=False, read=False):
    access = win32con.GENERIC_READ if read else win32con.READ_CONTROL
    flags = FILE_FLAG_OPEN_REPARSE_POINT
    if directory:
        flags |= win32con.FILE_FLAG_BACKUP_SEMANTICS
    try:
        handle = win32file.CreateFile(str(path), access,
                                      win32con.FILE_SHARE_READ | win32con.FILE_SHARE_WRITE,
                                      None, win32con.OPEN_EXISTING, flags, None)
    except pywintypes.error as error:
        if error.winerror in (2, 3):
            raise FileNotFoundError(path) from error
        raise PermissionError('Cannot open local file') from error
    try:
        attrs = win32file.GetFileInformationByHandle(handle)[0]
        if (attrs & stat.FILE_ATTRIBUTE_REPARSE_POINT or
                bool(attrs & stat.FILE_ATTRIBUTE_DIRECTORY) != directory):
            raise PermissionError('Expected a local entry without redirection')
        return handle
    except BaseException:
        handle.Close()
        raise


def private_entry(path, info, fd=None):
    if os.name != 'nt':
        return info.st_uid == os.getuid() and not info.st_mode & 0o077
    if fd is not None:
        return _windows_owner(msvcrt.get_osfhandle(fd), private=True)
    with _closing_handle(_handle(path, directory=stat.S_ISDIR(info.st_mode))) as handle:
        return _windows_owner(handle, private=True)


def open_regular(path):
    if os.name != 'nt':
        return os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    handle = _handle(path, read=True)
    raw = handle.Detach()
    try:
        return msvcrt.open_osfhandle(raw, os.O_RDONLY | os.O_BINARY)
    except OSError:
        win32api.CloseHandle(raw)
        raise


@contextmanager
def pinned_directory(home, parts):
    """Keep the directory selected by the user open across reads and edits."""
    with ExitStack() as stack:
        if os.name == 'nt':
            current = Path(home)
            for component in ('', *parts):
                current /= component
                stack.enter_context(_closing_handle(_handle(current, directory=True)))
            yield current
        else:
            flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
            fd = os.open(home, flags)
            stack.callback(os.close, fd)
            for part in parts:
                fd = os.open(part, flags, dir_fd=fd)
                stack.callback(os.close, fd)
            yield fd


@contextmanager
def open_owned(home, parts):
    """Pin parent directories until the leaf has been opened, including on NTFS."""
    with pinned_directory(home, parts[:-1]) as parent:
        if os.name == 'nt':
            fd = open_regular(parent / parts[-1])
        else:
            fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        with os.fdopen(fd, 'rb') as stream:
            if os.name == 'nt':
                owned = _windows_owner(msvcrt.get_osfhandle(fd), private=False)
            else:
                owned = os.fstat(fd).st_uid == os.getuid()
            if not owned:
                raise PermissionError('Scan input belongs to a different user')
            yield stream


def exclusive(fd):
    """The lock follows the descriptor lifetime on both platforms."""
    if os.name == 'nt':
        os.lseek(fd, 0, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_LOCK, 1)
    else:
        fcntl.flock(fd, fcntl.LOCK_EX)


def sync_dir(directory):
    if os.name != 'nt':
        fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def private_temp(directory):
    if os.name != 'nt':
        import tempfile
        return tempfile.mkstemp(prefix='.write-', dir=directory)

    import uuid
    name = str(directory / ('.write-' + uuid.uuid4().hex))
    return create_private(name), name


def create_private(path):
    if os.name != 'nt':
        return os.open(path, os.O_CREAT | os.O_EXCL | os.O_RDWR | os.O_NOFOLLOW, 0o600)

    # Apply the ACL at CREATE_NEW. An inherited ACL may include other accounts.
    import ntsecuritycon
    attrs = pywintypes.SECURITY_ATTRIBUTES()
    acl = security.ACL()
    for sid in (_current_user(), security.CreateWellKnownSid(security.WinLocalSystemSid, None)):
        acl.AddAccessAllowedAce(security.ACL_REVISION, ntsecuritycon.FILE_ALL_ACCESS, sid)
    attrs.SECURITY_DESCRIPTOR.SetSecurityDescriptorDacl(True, acl, False)
    try:
        handle = win32file.CreateFile(str(path), win32con.GENERIC_WRITE | win32con.GENERIC_READ,
                                      0, attrs, win32con.CREATE_NEW, win32con.FILE_ATTRIBUTE_NORMAL, None)
    except pywintypes.error as error:
        if error.winerror in (80, 183):
            raise FileExistsError(path) from error
        raise
    with _closing_handle(handle):
        if not _windows_owner(handle, private=True):
            raise PermissionError('Private file permissions unavailable')
        raw = handle.Detach()
        try:
            return msvcrt.open_osfhandle(raw, os.O_RDWR | os.O_BINARY)
        except OSError:
            win32api.CloseHandle(raw)
            raise


def replace_private(source, target):
    if os.name == 'nt':
        win32file.MoveFileEx(str(source), str(target),
                             win32con.MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)
    else:
        os.replace(source, target)
        sync_dir(target.parent)


def apply_mode(file, mode):
    # On Windows, private files inherit the application directory's restricted ACL.
    if os.name != 'nt':
        os.fchmod(file.fileno(), mode)


def staged_mode_matches(info, mode):
    if os.name == 'nt':
        return not info.st_mode & stat.S_IWRITE
    return stat.S_IMODE(info.st_mode) == mode & 0o555
