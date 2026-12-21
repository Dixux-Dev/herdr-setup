"""Atomic, permission-enforced filesystem primitives for credential management."""

from __future__ import annotations

import contextlib
import datetime
import fcntl
import json
import os
import secrets
import shutil
import sqlite3
import stat
import urllib.parse
from pathlib import Path
from typing import Any, Iterable, Iterator

from .models import AccountError, validate_profile_name


def ensure_private_dir(path: Path, *, root: Path | None = None) -> Path:
    """Create directory (and any missing ancestors) and strictly enforce 0o700 permissions."""
    if root is not None:
        ensure_private_dir(root)
        try:
            rel = path.relative_to(root)
        except ValueError:
            raise AccountError(f"Private directory {path} escapes root {root}") from None
        cur = root
        for part in rel.parts:
            cur = cur / part
            if cur.is_symlink():
                raise AccountError(f"Refusing symlink for private directory: {cur}")
            if not cur.exists():
                os.mkdir(cur, 0o700)
            elif not cur.is_dir():
                raise AccountError(f"Expected directory at {cur}")
            os.chmod(cur, 0o700)
        return path

    if path.is_symlink():
        raise AccountError(f"Refusing symlink for private directory: {path}")
    missing: list[Path] = []
    cur = path
    while not cur.exists():
        if cur.is_symlink():
            raise AccountError(f"Refusing symlink for private directory: {cur}")
        missing.append(cur)
        parent = cur.parent
        if parent == cur:
            break
        cur = parent
    for target in reversed(missing):
        os.mkdir(target, 0o700)
        os.chmod(target, 0o700)
    if path.is_symlink() or not path.is_dir():
        raise AccountError(f"Expected non-symlink directory at {path}")
    os.chmod(path, 0o700)
    return path


def resolve_vault_profile_dir(
    vault_root: Path,
    harness: str,
    profile: str,
    *,
    must_exist: bool = False,
) -> Path:
    """Validate profile slug and return a non-symlink directory strictly inside vault_root."""
    name = validate_profile_name(profile)
    profiles_base = vault_root / "profiles"
    harness_dir = profiles_base / harness
    for ancestor in (vault_root, profiles_base, harness_dir):
        if ancestor.is_symlink():
            raise AccountError(f"Refusing symlink in vault path: {ancestor}")
    pdir = harness_dir / name
    if pdir.is_symlink():
        raise AccountError(f"Refusing symlink profile directory: {pdir}")
    if must_exist:
        if not pdir.is_dir():
            raise AccountError(f"{harness} profile '{name}' not found.")
        try:
            pdir.resolve().relative_to(vault_root.resolve())
        except ValueError:
            raise AccountError(f"Profile directory escapes vault: {pdir}") from None
    return pdir


def check_vault_permissions(vault_root: Path) -> list[str]:
    """Audit vault directory (0o700) and file (0o600) permissions without following symlinks."""
    warnings: list[str] = []
    if not vault_root.exists():
        return warnings
    if vault_root.is_symlink():
        return [f"Vault root is a symlink: {vault_root}"]
    for root_str, dirnames, filenames in os.walk(vault_root, followlinks=False):
        root_path = Path(root_str)
        try:
            mode = stat.S_IMODE(os.lstat(root_path).st_mode)
        except OSError as exc:
            warnings.append(f"Could not stat {root_path}: {exc}")
            continue
        if mode != 0o700:
            warnings.append(f"Vault directory {root_path} has mode {oct(mode)} (expected 0o700)")
        rel_parts = root_path.relative_to(vault_root).parts
        in_isolated = len(rel_parts) >= 4 and rel_parts[0] == "profiles" and rel_parts[3] in ("config_dir", "agent_dir", "codex_home")
        for dname in list(dirnames):
            dp = root_path / dname
            if dp.is_symlink():
                dirnames.remove(dname)
                if not in_isolated:
                    warnings.append(f"Unexpected symlink directory in vault: {dp}")
        for fname in filenames:
            fp = root_path / fname
            if fp.is_symlink():
                if not in_isolated:
                    warnings.append(f"Unexpected symlink file in vault: {fp}")
                continue
            try:
                fmode = stat.S_IMODE(os.lstat(fp).st_mode)
            except OSError as exc:
                warnings.append(f"Could not stat {fp}: {exc}")
                continue
            if fmode != 0o600:
                warnings.append(f"Vault file {fp} has mode {oct(fmode)} (expected 0o600)")
    return warnings


def atomic_write_bytes(path: Path, data: bytes, mode: int = 0o600) -> None:
    """Atomically write bytes with explicit permissions, immune to umask."""
    parent = path.parent
    parent.mkdir(parents=True, exist_ok=True)
    tmp_name = f".{path.name}.{os.getpid()}.{secrets.token_hex(6)}.tmp"
    tmp_path = parent / tmp_name
    fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp_path, mode)
        os.replace(tmp_path, path)
    except BaseException:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def atomic_write_text(path: Path, text: str, mode: int = 0o600) -> None:
    atomic_write_bytes(path, text.encode("utf-8"), mode=mode)


def atomic_write_json(path: Path, payload: Any, mode: int = 0o600) -> None:
    rendered = json.dumps(payload, indent=2, sort_keys=False) + "\n"
    atomic_write_text(path, rendered, mode=mode)


def atomic_copy_file(src: Path, dst: Path, mode: int = 0o600) -> None:
    if not src.exists():
        raise AccountError(f"Source file does not exist: {src}")
    atomic_write_bytes(dst, src.read_bytes(), mode=mode)


def read_json_object(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise AccountError(f"Failed to read JSON file {path}: {exc}") from exc
    if not isinstance(raw, dict):
        raise AccountError(f"Expected JSON object in {path}, got {type(raw).__name__}.")
    return raw


def patch_json_keys(
    path: Path,
    updates: dict[str, Any] | None = None,
    remove_keys: Iterable[str] = (),
    mode: int = 0o600,
) -> dict[str, Any]:
    """Patch top-level keys of a JSON file atomically without disturbing other keys."""
    data = read_json_object(path)
    for key in remove_keys:
        data.pop(key, None)
    if updates:
        for key, value in updates.items():
            data[key] = value
    atomic_write_json(path, data, mode=mode)
    return data


@contextlib.contextmanager
def vault_lock(lock_path: Path) -> Iterator[None]:
    """Acquire an exclusive advisory flock to serialize concurrent switches."""
    ensure_private_dir(lock_path.parent)
    fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        os.chmod(lock_path, 0o600)
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)


def sqlite_safe_copy(src: Path, dst: Path, mode: int = 0o600) -> None:
    """Copy a SQLite database safely (WAL-consistent) using the online backup API."""
    if not src.exists():
        raise AccountError(f"SQLite source does not exist: {src}")
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp_name = f".{dst.name}.{os.getpid()}.{secrets.token_hex(6)}.tmp"
    tmp_path = dst.parent / tmp_name
    # Pre-create temp file with strict permissions before SQLite opens it.
    fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
    os.close(fd)
    os.chmod(tmp_path, mode)
    src_conn: sqlite3.Connection | None = None
    dst_conn: sqlite3.Connection | None = None
    try:
        encoded_src = urllib.parse.quote(str(src), safe="/")
        src_uri = f"file:{encoded_src}?mode=ro"
        src_conn = sqlite3.connect(src_uri, uri=True, timeout=5.0)
        dst_conn = sqlite3.connect(tmp_path)
        src_conn.backup(dst_conn)
        dst_conn.execute("PRAGMA journal_mode=DELETE")
        dst_conn.commit()
        dst_conn.close()
        dst_conn = None
        src_conn.close()
        src_conn = None
        os.chmod(tmp_path, mode)
        os.replace(tmp_path, dst)
        # Remove any stale WAL/SHM sidecars so SQLite cannot replay old frames onto dst.
        for suffix in ("-wal", "-shm"):
            Path(f"{dst}{suffix}").unlink(missing_ok=True)
            Path(f"{tmp_path}{suffix}").unlink(missing_ok=True)
    except (sqlite3.Error, OSError) as exc:
        if dst_conn is not None:
            dst_conn.close()
        if src_conn is not None:
            src_conn.close()
        for cleanup in (tmp_path, Path(f"{tmp_path}-wal"), Path(f"{tmp_path}-shm")):
            try:
                cleanup.unlink(missing_ok=True)
            except OSError:
                pass
        raise AccountError(f"Failed to copy SQLite database {src}: {exc}") from exc
    except BaseException:
        if dst_conn is not None:
            dst_conn.close()
        if src_conn is not None:
            src_conn.close()
        for cleanup in (tmp_path, Path(f"{tmp_path}-wal"), Path(f"{tmp_path}-shm")):
            try:
                cleanup.unlink(missing_ok=True)
            except OSError:
                pass
        raise


def backup_files(
    backup_root: Path,
    harness: str,
    files: dict[str, Path],
    max_keep: int = 10,
    stamp: str | None = None,
) -> Path:
    """Snapshot live files into a 0o700 rolling backup directory before global swap."""
    ensure_private_dir(backup_root)
    harness_dir = ensure_private_dir(backup_root / harness, root=backup_root)
    ts = stamp or datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%d-%H%M%S-%f")
    target_dir = ensure_private_dir(harness_dir / ts, root=backup_root)
    for rel_name, src in files.items():
        if not src.exists():
            continue
        dst = target_dir / rel_name
        if src.suffix == ".db":
            sqlite_safe_copy(src, dst, mode=0o600)
        else:
            atomic_copy_file(src, dst, mode=0o600)
    existing = sorted([p for p in harness_dir.iterdir() if p.is_dir()], key=lambda p: p.name)
    while len(existing) > max_keep:
        old = existing.pop(0)
        shutil.rmtree(old, ignore_errors=True)
    return target_dir


def sync_shared_symlinks(src_dir: Path, dst_dir: Path, names: Iterable[str]) -> None:
    """Link shared non-auth entries from live harness dir into an isolated profile dir."""
    if not src_dir.exists():
        return
    dst_dir.mkdir(parents=True, exist_ok=True)
    for name in names:
        src = src_dir / name
        dst = dst_dir / name
        if not src.exists():
            continue
        if dst.is_symlink():
            if os.readlink(dst) != str(src):
                dst.unlink()
                os.symlink(src, dst)
        elif not dst.exists():
            os.symlink(src, dst)


def redact_secrets(text: str, secret_values: Iterable[str]) -> str:
    """Remove raw and URL-encoded secret substrings from logs or error messages."""
    out = text
    for val in secret_values:
        if not val:
            continue
        out = out.replace(val, "[REDACTED]")
        quoted = urllib.parse.quote(val, safe="")
        if quoted and quoted != val:
            out = out.replace(quoted, "[REDACTED]")
    return out
