"""Windows-only private Rx destination. No destination from environment or browser."""
from contextlib import contextmanager, ExitStack
import ctypes as C
from ctypes import wintypes as W
from pathlib import Path
import re

if __package__:
    from .driver_errors import Diagnostic
else:
    from driver_errors import Diagnostic

K = C.WinDLL('kernel32', use_last_error=True)
A = C.WinDLL('advapi32', use_last_error=True)
S = C.WinDLL('shell32', use_last_error=True)
P, H, D, Str = C.c_void_p, W.HANDLE, W.DWORD, W.LPCWSTR


def api(lib, name, result, *args):
    fn = getattr(lib, name)
    fn.argtypes, fn.restype = args, result
    return fn


def check(ok):
    if not ok:
        raise C.WinError(C.get_last_error())


close = api(K, 'CloseHandle', W.BOOL, H)
free = api(K, 'LocalFree', P, P)
open_dir = api(K, 'CreateFileW', H, Str,D,D,P,D,D,H)
attributes = api(K, 'GetFileInformationByHandleEx', W.BOOL, H,D,P,D)
final_path = api(K, 'GetFinalPathNameByHandleW', D, H,W.LPWSTR,D,D)
mkdir = api(K, 'CreateDirectoryW', W.BOOL, Str,P)
move = api(K, 'MoveFileExW', W.BOOL, Str,Str,D)


class Security(C.Structure):
    _fields_ = [('length', D), ('descriptor', P), ('inherit', W.BOOL)]


def current_sid():
    token = H()
    process = api(K, 'GetCurrentProcess', H)()
    check(api(A, 'OpenProcessToken', W.BOOL, H,D,P)(process, 8, C.byref(token)))
    try:
        query = api(A, 'GetTokenInformation', W.BOOL, H,D,P,D,P)
        size = D()
        query(token, 1, None, 0, C.byref(size))
        if not size.value:
            raise C.WinError(C.get_last_error())
        user = C.create_string_buffer(size.value)
        check(query(token, 1, user, len(user), C.byref(size)))
        sid = P.from_buffer(user).value  # TOKEN_USER starts with SID_AND_ATTRIBUTES.Sid
        text = P()
        check(api(A, 'ConvertSidToStringSidW', W.BOOL, P,P)(sid, C.byref(text)))
        try:
            return C.wstring_at(text)
        finally:
            free(text)
    finally:
        close(token)


def create_private(root):
    # Protected DACL at creation, inheritable by files and subdirectories.
    sid = current_sid()
    sddl = f'O:{sid}D:P(A;OICI;FA;;;{sid})(A;OICI;FA;;;SY)'
    convert = api(A, 'ConvertStringSecurityDescriptorToSecurityDescriptorW', W.BOOL, Str,D,P,P)
    sd = P()
    check(convert(sddl, 1, C.byref(sd), None))
    try:
        security = Security(C.sizeof(Security), sd, False)
        check(mkdir(str(root), C.byref(security)))  # never adopt a prior session
    finally:
        free(sd)


def pin(path, stack):
    # OPEN_EXISTING + BACKUP_SEMANTICS + OPEN_REPARSE_POINT. Deny delete sharing.
    h = open_dir(str(path), 0x80, 3, None, 3, 0x02200000, None)
    if h == P(-1).value:
        raise C.WinError(C.get_last_error())
    stack.callback(close, h)
    info = (D * 2)()
    check(attributes(h, 9, info, C.sizeof(info)))  # FileAttributeTagInfo
    if not info[0] & 0x10 or info[0] & 0x400:
        raise ValueError(Diagnostic('record_expected_local_directory', 'expected local directory, no reparse points'))
    buf = C.create_unicode_buffer(512)
    n = final_path(h, buf, len(buf), 0)
    if not 0 < n < len(buf) or buf.value.casefold() != ('\\\\?\\' + str(path)).casefold():
        raise ValueError(Diagnostic('record_redirected_or_inaccessible_path', 'redirected or inaccessible path'))


@contextmanager
def session(name):
    if not re.fullmatch(r'CANoe-Rx-[0-9a-f]{20}', name):
        raise ValueError(Diagnostic('record_bad_session_name', 'bad session name'))
    buf = C.create_unicode_buffer(260)
    folder = api(S, 'SHGetFolderPathW', W.LONG, H,C.c_int,H,D,W.LPWSTR)
    if folder(None, 0x401c, None, 0, buf) != 0:  # local app data, don't probe redirected location
        raise ValueError(Diagnostic('record_local_app_data_unavailable', 'LocalAppData unavailable'))
    parent = Path(buf.value)
    root = parent / name
    if Path(__file__).resolve().parents[1] in (parent, *parent.parents):
        raise ValueError(Diagnostic('record_output_inside_app', 'output must be outside the manager web root'))
    if (not re.fullmatch('[A-Za-z]:', parent.drive) or not parent.is_absolute()
            or '..' in parent.parts or len(str(root)) > 220):
        raise ValueError(Diagnostic('record_expected_short_local_drive_path', 'expected short local drive path'))
    if api(K, 'GetDriveTypeW', W.UINT, Str)(parent.anchor) != 3:
        raise ValueError(Diagnostic('record_fixed_local_drive_required', 'fixed local drive required'))
    volume = api(K, 'GetVolumeInformationW', W.BOOL, Str,P,D,P,P,P,W.LPWSTR,D)
    flags = D()
    check(volume(parent.anchor, None, 0, None, None, C.byref(flags), buf, len(buf)))
    if buf.value.upper() != 'NTFS' or not flags.value & 8:
        raise ValueError(Diagnostic('record_ntfs_with_persistent_acls_required', 'NTFS with persistent ACLs required'))
    with ExitStack() as pins:
        for path in (*reversed(parent.parents), parent):
            pin(path, pins)
            if (path/'.git').exists():
                raise ValueError(Diagnostic('record_repository_location', 'repository location'))
        create_private(root)
        pin(root, pins)
        yield root


def publish_new(stage, final):
    # Same directory, MOVEFILE_WRITE_THROUGH only. No replace or cross-volume copy.
    check(move(str(stage), str(final), 8))


def available(root):
    # First output is quota-aware available bytes for the calling account.
    space = api(K, 'GetDiskFreeSpaceExW', W.BOOL, Str,P,P,P)
    amount = C.c_ulonglong()
    check(space(str(root), C.byref(amount), None, None))
    return amount.value
