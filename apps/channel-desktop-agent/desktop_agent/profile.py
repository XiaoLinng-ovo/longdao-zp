"""Bounded profile snapshots: never copy a running browser or extract archive paths."""
import base64
import io
from pathlib import PurePosixPath
import tarfile

from .protocol import AgentError

MAX_ARCHIVE = 4 * 1024 * 1024
MAX_EXPANDED = 32 * 1024 * 1024
MAX_FILES = 4096
ROOT_FILES = {"Local State"}
DEFAULT_FILES = {"Cookies", "Preferences", "Secure Preferences", "Web Data"}
DEFAULT_TREES = {"Network", "Local Storage", "Session Storage", "IndexedDB"}


def allowed(name):
    path = PurePosixPath(name)
    parts = path.parts
    if not parts or path.is_absolute() or ".." in parts or "\\" in name or "\x00" in name:
        return False
    return (len(parts) == 1 and name in ROOT_FILES or
            len(parts) == 2 and parts[0] == "Default" and parts[1] in DEFAULT_FILES or
            len(parts) >= 3 and parts[0] == "Default" and parts[1] in DEFAULT_TREES)


def export_profile(root):
    output = io.BytesIO()
    total = count = 0
    with tarfile.open(fileobj=output, mode="w:gz") as archive:
        for path in sorted(root.rglob("*")):
            name = path.relative_to(root).as_posix()
            if path.is_symlink() or not path.is_file() or not allowed(name):
                continue
            # Reject symlinked ancestors too; the browser owns this untrusted directory.
            if any(parent.is_symlink() for parent in path.parents if parent != root):
                raise AgentError("DESKTOP_PROFILE_INVALID")
            total += path.stat().st_size
            count += 1
            if total > MAX_EXPANDED or count > MAX_FILES:
                raise AgentError("DESKTOP_PROFILE_TOO_LARGE")
            archive.add(path, arcname=name, recursive=False)
    data = output.getvalue()
    if not data or len(data) > MAX_ARCHIVE:
        raise AgentError("DESKTOP_PROFILE_TOO_LARGE")
    return base64.b64encode(data).decode("ascii")


def restore_profile(root, encoded):
    try:
        if not isinstance(encoded, str) or len(encoded) > 4 * ((MAX_ARCHIVE + 2) // 3):
            raise ValueError()
        data = base64.b64decode(encoded, validate=True)
        if not data or len(data) > MAX_ARCHIVE:
            raise ValueError()
        seen = set()
        total = 0
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
            for member in archive:
                if not member.isfile() or not allowed(member.name) or member.name in seen:
                    raise ValueError()
                seen.add(member.name)
                total += member.size
                if member.size < 0 or total > MAX_EXPANDED or len(seen) > MAX_FILES:
                    raise ValueError()
                target = root.joinpath(*PurePosixPath(member.name).parts)
                target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                with archive.extractfile(member) as source, target.open("xb") as destination:
                    remaining = member.size
                    while remaining:
                        chunk = source.read(min(remaining, 65536))
                        if not chunk:
                            raise ValueError()
                        destination.write(chunk)
                        remaining -= len(chunk)
                target.chmod(0o600)
    except Exception:
        raise AgentError("DESKTOP_PROFILE_INVALID") from None
