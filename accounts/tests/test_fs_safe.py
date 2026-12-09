import json
import os
import sqlite3
import stat
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from herdr_accounts.fs_safe import (
    atomic_copy_file,
    atomic_write_bytes,
    atomic_write_json,
    backup_files,
    ensure_private_dir,
    patch_json_keys,
    redact_secrets,
    sqlite_safe_copy,
    sync_shared_symlinks,
    vault_lock,
)
from herdr_accounts.models import AccountError, validate_profile_name


class TestProfileValidation(unittest.TestCase):
    def test_accepts_valid_slugs(self):
        for name in ["work", "personal-1", "acc_2.pro", "A0"]:
            self.assertEqual(validate_profile_name(name), name)

    def test_rejects_traversal_and_unsafe_names(self):
        bad = [
            "",
            ".",
            "..",
            "../etc",
            "a/b",
            "a\\b",
            "has space",
            "semi;colon",
            "-leading-dash",
            "a" * 65,
            "bad\x00name",
        ]
        for name in bad:
            with self.assertRaises(AccountError, msg=f"should reject {name!r}"):
                validate_profile_name(name)


class TestFsSafe(unittest.TestCase):
    def test_ensure_private_dir_enforces_0700(self):
        with tempfile.TemporaryDirectory() as td:
            d = Path(td) / "vault"
            d.mkdir(mode=0o755)
            os.chmod(d, 0o755)
            ensure_private_dir(d)
            self.assertEqual(stat.S_IMODE(d.stat().st_mode), 0o700)

    def test_atomic_write_enforces_0600_and_leaves_no_tmp(self):
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "secret.json"
            old_umask = os.umask(0o000)
            try:
                atomic_write_json(p, {"ok": True})
            finally:
                os.umask(old_umask)
            self.assertEqual(stat.S_IMODE(p.stat().st_mode), 0o600)
            self.assertEqual(json.loads(p.read_text()), {"ok": True})
            self.assertEqual([x.name for x in Path(td).iterdir()], ["secret.json"])

    def test_atomic_copy_file_sets_0600(self):
        with tempfile.TemporaryDirectory() as td:
            src = Path(td) / "src.bin"
            dst = Path(td) / "sub" / "dst.bin"
            src.write_bytes(b"payload")
            os.chmod(src, 0o644)
            atomic_copy_file(src, dst, mode=0o600)
            self.assertEqual(dst.read_bytes(), b"payload")
            self.assertEqual(stat.S_IMODE(dst.stat().st_mode), 0o600)

    def test_patch_json_keys_preserves_other_keys_and_rejects_corrupt(self):
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "claude.json"
            p.write_text(json.dumps({
                "projects": {"/repo": {"trusted": True}},
                "mcpServers": {"engram": {}},
                "oauthAccount": {"emailAddress": "old@example.com"},
                "userID": "u1",
            }))
            out = patch_json_keys(
                p,
                updates={"oauthAccount": {"emailAddress": "new@example.com"}},
                remove_keys=["userID"],
            )
            self.assertEqual(out["oauthAccount"]["emailAddress"], "new@example.com")
            self.assertNotIn("userID", out)
            self.assertEqual(out["projects"]["/repo"]["trusted"], True)
            self.assertIn("engram", out["mcpServers"])
            self.assertEqual(stat.S_IMODE(p.stat().st_mode), 0o600)

            bad = Path(td) / "corrupt.json"
            bad.write_text("{broken json")
            with self.assertRaises(AccountError):
                patch_json_keys(bad, updates={"a": 1})
            self.assertEqual(bad.read_text(), "{broken json")

    def test_backup_files_rotates_and_keeps_permissions(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td) / "backups"
            f = Path(td) / "cred.json"
            f.write_text("{\"k\":1}")
            created = []
            for i in range(4):
                b = backup_files(root, "claude", {"cred.json": f}, max_keep=2, stamp=f"20260101-00000{i}")
                created.append(b)
            dirs = sorted((root / "claude").iterdir())
            self.assertEqual(len(dirs), 2)
            self.assertEqual([d.name for d in dirs], ["20260101-000002", "20260101-000003"])
            self.assertEqual(stat.S_IMODE(dirs[-1].stat().st_mode), 0o700)
            self.assertEqual(stat.S_IMODE((dirs[-1] / "cred.json").stat().st_mode), 0o600)

    def test_vault_lock_is_reentrant_after_exit(self):
        with tempfile.TemporaryDirectory() as td:
            lp = Path(td) / "lock"
            with vault_lock(lp):
                self.assertEqual(stat.S_IMODE(lp.stat().st_mode), 0o600)
            with vault_lock(lp):
                self.assertTrue(lp.exists())

    def test_sqlite_safe_copy_preserves_wal_rows(self):
        with tempfile.TemporaryDirectory() as td:
            src = Path(td) / "opencode.db"
            dst = Path(td) / "copy" / "opencode.db"
            conn = sqlite3.connect(src)
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)")
            conn.execute("INSERT INTO items (name) VALUES ('wal-row')")
            conn.commit()
            # Keep connection open so WAL has uncheckpointed state
            sqlite_safe_copy(src, dst, mode=0o600)
            conn.close()
            self.assertEqual(stat.S_IMODE(dst.stat().st_mode), 0o600)
            c2 = sqlite3.connect(dst)
            rows = c2.execute("SELECT name FROM items").fetchall()
            c2.close()
            self.assertEqual(rows, [("wal-row",)])

    def test_sync_shared_symlinks_links_shared_and_preserves_owned(self):
        with tempfile.TemporaryDirectory() as td:
            src = Path(td) / "live"
            dst = Path(td) / "profile"
            src.mkdir()
            dst.mkdir()
            (src / "settings.json").write_text("{}")
            (src / "skills").mkdir()
            (dst / "owned.json").write_text("owned")
            (src / "owned.json").write_text("live")
            sync_shared_symlinks(src, dst, ["settings.json", "skills", "missing", "owned.json"])
            self.assertTrue((dst / "settings.json").is_symlink())
            self.assertTrue((dst / "skills").is_symlink())
            self.assertFalse((dst / "missing").exists())
            self.assertFalse((dst / "owned.json").is_symlink())
            self.assertEqual((dst / "owned.json").read_text(), "owned")

    def test_redact_secrets(self):
        self.assertEqual(
            redact_secrets("failed http://127.0.0.1/?t=SUPERSECRET123 err", ["SUPERSECRET123"]),
            "failed http://127.0.0.1/?t=[REDACTED] err",
        )


if __name__ == "__main__":
    unittest.main()
