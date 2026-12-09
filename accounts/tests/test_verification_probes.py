import json
import os
import sqlite3
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BIN = ROOT / "bin" / "herdr-accounts"
sys.path.insert(0, str(ROOT / "src"))

from herdr_accounts.adapters.agy import AgyAdapter
from herdr_accounts.adapters.base import AdapterContext
from herdr_accounts.adapters.claude import ClaudeAdapter
from herdr_accounts.adapters.opencode import OpenCodeAdapter
from herdr_accounts.adapters.pi import PiAdapter
from herdr_accounts.models import AccountError


class TestVerificationProbes(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.vault = self.root / "vault"
        self.home.mkdir()

    def tearDown(self) -> None:
        self.tmp.cleanup()

    # S4: Every directory inside the vault (including intermediate dirs) must be 0o700
    def test_s4_all_vault_dirs_enforce_0700_under_permissive_umask(self):
        (self.home / ".claude").mkdir(parents=True)
        (self.home / ".claude" / ".credentials.json").write_text('{"claudeAiOauth":{"accessToken":"T1"}}')
        (self.home / ".local" / "share" / "opencode").mkdir(parents=True)
        conn = sqlite3.connect(self.home / ".local" / "share" / "opencode" / "opencode.db")
        conn.execute("CREATE TABLE t(x TEXT)")
        conn.commit()
        conn.close()

        old_umask = os.umask(0o000)
        try:
            ctx = AdapterContext(home=self.home, vault_root=self.vault)
            ClaudeAdapter(ctx, binary="/usr/bin/true").save_current("work")
            OpenCodeAdapter(ctx, binary="/usr/bin/true").save_current("snap1")
        finally:
            os.umask(old_umask)

        for root_d, _dirs, files in os.walk(self.vault):
            rp = Path(root_d)
            self.assertEqual(stat.S_IMODE(rp.stat().st_mode), 0o700, f"dir {rp} must be 0700")
            for fn in files:
                fp = rp / fn
                if not fp.is_symlink():
                    self.assertEqual(stat.S_IMODE(fp.stat().st_mode), 0o600, f"file {fp} must be 0600")

    # S4: OpenCode global restore must invalidate stale -wal/-shm sidecars and wrap corrupt DB errors
    def test_s4_opencode_restore_does_not_replay_stale_wal(self):
        oc_dir = self.home / ".local" / "share" / "opencode"
        oc_dir.mkdir(parents=True)
        live_db = oc_dir / "opencode.db"
        c1 = sqlite3.connect(live_db)
        c1.execute("PRAGMA journal_mode=WAL")
        c1.execute("CREATE TABLE cred (id INT PRIMARY KEY, acct TEXT)")
        c1.execute("INSERT INTO cred VALUES (1, 'account-A')")
        c1.commit()
        c1.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        c1.close()

        ctx = AdapterContext(home=self.home, vault_root=self.vault)
        oc = OpenCodeAdapter(ctx, binary="/usr/bin/true")
        oc.save_current("acct_a")

        c2 = sqlite3.connect(live_db)
        c2.execute("PRAGMA wal_autocheckpoint=0")
        c2.execute("UPDATE cred SET acct='account-B' WHERE id=1")
        c2.commit()
        wal_path = oc_dir / "opencode.db-wal"
        wal_bytes = wal_path.read_bytes()
        c2.close()
        wal_path.write_bytes(wal_bytes)

        oc.use_profile("acct_a")
        self.assertFalse(wal_path.exists())
        c3 = sqlite3.connect(live_db)
        rows = c3.execute("SELECT acct FROM cred").fetchall()
        c3.close()
        self.assertEqual(rows, [("account-A",)])

    # S4: Corrupt SQLite DB must raise AccountError, not raw sqlite3.DatabaseError
    def test_s4_opencode_corrupt_db_raises_account_error(self):
        oc_dir = self.home / ".local" / "share" / "opencode"
        oc_dir.mkdir(parents=True)
        (oc_dir / "opencode.db").write_bytes(b"not a sqlite database")
        oc = OpenCodeAdapter(AdapterContext(home=self.home, vault_root=self.vault), binary="/usr/bin/true")
        with self.assertRaises(AccountError):
            oc.save_current("bad")

    # S3: Agy isolated launch uses 'agy acp --app-data-dir' and rejects invalid top-level flag
    def test_s3_agy_isolated_launch_requires_acp_for_non_default(self):
        ctx = AdapterContext(home=self.home, vault_root=self.vault)
        agy = AgyAdapter(ctx, binary="/usr/bin/true")
        self.assertEqual(agy.launch_spec("default", ["--print", "hi"]).argv, ["/usr/bin/true", "--print", "hi"])
        self.assertEqual(
            agy.launch_spec("work", ["acp", "--sandbox"]).argv,
            ["/usr/bin/true", "acp", "--app-data-dir", "agy-work", "--sandbox"],
        )
        with self.assertRaises(AccountError):
            agy.launch_spec("work", ["--print", "hi"])

    # S4: Empty Pi profile created by add_profile must NOT be globally switchable or wipe live auth
    def test_s4_empty_pi_profile_cannot_wipe_live_auth(self):
        pi_dir = self.home / ".pi" / "agent"
        pi_dir.mkdir(parents=True)
        live_auth = pi_dir / "auth.json"
        live_auth.write_text(json.dumps({"anthropic": {"type": "api_key", "key": "LIVE_KEY"}}))
        pi = PiAdapter(AdapterContext(home=self.home, vault_root=self.vault), binary="/usr/bin/true")
        pi.add_profile("fresh")

        fresh = next(p for p in pi.status().profiles if p.name == "fresh")
        self.assertFalse(fresh.can_global_switch)
        with self.assertRaises(AccountError):
            pi.use_profile("fresh")
        self.assertIn("LIVE_KEY", live_auth.read_text())

    # S4: Claude switch to profile without account_meta must clear stale oauthAccount/userID
    def test_s4_claude_use_without_meta_clears_stale_identity_keys(self):
        (self.home / ".claude").mkdir(parents=True)
        (self.home / ".claude" / ".credentials.json").write_text('{"claudeAiOauth":{"accessToken":"TOK_W"}}')
        (self.home / ".claude.json").write_text(json.dumps({
            "oauthAccount": {"emailAddress": "work@example.com"},
            "userID": "uid-work",
            "projects": {"/repo": {"trusted": True}},
        }))
        cl = ClaudeAdapter(AdapterContext(home=self.home, vault_root=self.vault), binary="/usr/bin/true")
        cl.add_profile("alt")
        (self.vault / "profiles" / "claude" / "alt" / "config_dir" / ".credentials.json").write_text(
            '{"claudeAiOauth":{"accessToken":"TOK_ALT"}}'
        )
        cl.use_profile("alt")
        live_meta = json.loads((self.home / ".claude.json").read_text())
        self.assertNotIn("oauthAccount", live_meta)
        self.assertNotIn("userID", live_meta)
        self.assertEqual(live_meta["projects"]["/repo"]["trusted"], True)

    # S4: Symlinked profile dirs inside vault must be rejected by use, launch, and remove
    def test_s4_profile_dir_symlinks_rejected(self):
        (self.home / ".claude").mkdir(parents=True)
        (self.home / ".claude" / ".credentials.json").write_text('{"claudeAiOauth":{"accessToken":"TOK"}}')
        cl = ClaudeAdapter(AdapterContext(home=self.home, vault_root=self.vault), binary="/usr/bin/true")
        cl.save_current("legit")
        outside = self.root / "outside"
        outside.mkdir()
        (outside / "credentials.json").write_text('{"claudeAiOauth":{"accessToken":"EVIL"}}')
        os.symlink(outside, self.vault / "profiles" / "claude" / "symprof")
        for fn in (
            lambda: cl.use_profile("symprof"),
            lambda: cl.launch_spec("symprof"),
            lambda: cl.remove_profile("symprof"),
        ):
            with self.assertRaises(AccountError):
                fn()

    # S3: CLI run must preserve argument order (never scramble -p value into value -p)
    def test_s3_cli_run_preserves_flag_value_order(self):
        stubs = self.root / "stubs"
        stubs.mkdir()
        stub = stubs / "opencode"
        stub.write_text("#!/usr/bin/env python3" + chr(10) + "import json, sys; print(json.dumps(sys.argv[1:]))" + chr(10))
        os.chmod(stub, 0o755)
        ctx = AdapterContext(home=self.home, vault_root=self.vault)
        OpenCodeAdapter(ctx, binary=str(stub)).add_profile("iso")
        env = {
            "PATH": f"{stubs}:/usr/local/bin:/usr/bin:/bin",
            "HOME": str(self.home),
            "HERDR_ACCOUNTS_HOME": str(self.vault),
        }
        p = subprocess.run(
            [str(BIN), "run", "opencode", "iso", "--dry-run", "--json", "-p", "hello", "--model", "sonnet"],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(p.returncode, 0, p.stderr)
        argv = json.loads(p.stdout)["argv"]
        self.assertEqual(argv[-4:], ["-p", "hello", "--model", "sonnet"])

    # S6: Installer must validate keys.json before creating symlinks
    def test_s6_installer_validates_keys_before_mutating_symlinks(self):
        bin_dir = self.root / "bin"
        herdr_dir = self.root / "herdr"
        herdr_dir.mkdir()
        (herdr_dir / "keys.json").write_text("{corrupt")
        env = {
            "PATH": "/usr/local/bin:/usr/bin:/bin",
            "HOME": str(self.home),
            "HERDR_ACCOUNTS_HOME": str(self.vault),
        }
        p = subprocess.run(
            [str(BIN), "install-herdr", "--bin-dir", str(bin_dir), "--herdr-dir", str(herdr_dir), "--json"],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertNotEqual(p.returncode, 0)
        self.assertFalse((bin_dir / "herdr-accounts").exists())
        self.assertFalse((herdr_dir / "mods" / "accounts").exists())

    # S4/S6: doctor checks vault directory/file permissions
    def test_s4_doctor_reports_vault_permission_warnings(self):
        (self.home / ".claude").mkdir(parents=True)
        (self.home / ".claude" / ".credentials.json").write_text('{"claudeAiOauth":{"accessToken":"T1"}}')
        ctx = AdapterContext(home=self.home, vault_root=self.vault)
        ClaudeAdapter(ctx, binary="/usr/bin/true").save_current("work")
        env = {
            "PATH": "/usr/local/bin:/usr/bin:/bin",
            "HOME": str(self.home),
            "HERDR_ACCOUNTS_HOME": str(self.vault),
        }
        clean = subprocess.run([str(BIN), "doctor", "claude", "--json"], env=env, capture_output=True, text=True, check=False)
        self.assertEqual(clean.returncode, 0, clean.stderr)
        self.assertEqual(json.loads(clean.stdout)["vault_warnings"], [])

        os.chmod(self.vault / "profiles", 0o755)
        dirty = subprocess.run([str(BIN), "doctor", "claude", "--json"], env=env, capture_output=True, text=True, check=False)
        self.assertEqual(dirty.returncode, 0, dirty.stderr)
        self.assertTrue(json.loads(dirty.stdout)["vault_warnings"])

    # S6 (B3): Malformed layout JSON with children=null or non-list must return clean AccountError JSON without mutations
    def test_s6_installer_rejects_null_and_non_list_children_cleanly(self):
        env = {
            "PATH": "/usr/local/bin:/usr/bin:/bin",
            "HOME": str(self.home),
            "HERDR_ACCOUNTS_HOME": str(self.vault),
        }
        for tag, target_name, payload in (
            ("main_null", "main.json", {"id": "root", "type": "row", "children": None}),
            ("main_int", "main.json", {"id": "root", "type": "row", "children": 123}),
            ("target_null", "herdr-accounts.json", {"id": "root", "type": "row", "children": None}),
        ):
            case_dir = self.root / tag
            bin_dir = case_dir / "bin"
            herdr_dir = case_dir / "herdr"
            layouts_dir = herdr_dir / "layouts"
            layouts_dir.mkdir(parents=True)
            (layouts_dir / target_name).write_text(json.dumps(payload), encoding="utf-8")
            p = subprocess.run(
                [str(BIN), "install-herdr", "--bin-dir", str(bin_dir), "--herdr-dir", str(herdr_dir), "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(p.returncode, 0, tag)
            self.assertEqual(p.stderr.strip(), "", f"{tag} raised unhandled traceback: {p.stderr}")
            data = json.loads(p.stdout)
            self.assertFalse(data["ok"], tag)
            self.assertFalse((bin_dir / "herdr-accounts").exists(), tag)
            self.assertFalse((herdr_dir / "mods" / "accounts").exists(), tag)

    # S6: Symlink target layout, shipped layouts, traversal names, custom block id, and symlink->copy-mod transition
    def test_s6_installer_symlink_layout_shipped_names_and_copy_mod_transition(self):
        env = {
            "PATH": "/usr/local/bin:/usr/bin:/bin",
            "HOME": str(self.home),
            "HERDR_ACCOUNTS_HOME": str(self.vault),
        }
        main_layout = {"id": "root", "type": "row", "children": [{"id": "work-body", "type": "row", "children": []}]}

        for tag, make_target in (("sym_valid", True), ("sym_dangling", False)):
            c = self.root / tag
            b, h = c / "bin", c / "herdr"
            (h / "layouts").mkdir(parents=True)
            (h / "layouts" / "main.json").write_text(json.dumps(main_layout), encoding="utf-8")
            outside = c / "outside.json"
            if make_target:
                outside.write_text(json.dumps(main_layout), encoding="utf-8")
            os.symlink(outside, h / "layouts" / "herdr-accounts.json")
            p = subprocess.run(
                [str(BIN), "install-herdr", "--bin-dir", str(b), "--herdr-dir", str(h), "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(p.returncode, 0)
            self.assertFalse(json.loads(p.stdout)["ok"])
            self.assertFalse((b / "herdr-accounts").exists())

        for bad_name in ("main", "terminals", "win98", "../escape", "a/b"):
            c = self.root / f"bad_{abs(hash(bad_name))}"
            b, h = c / "bin", c / "herdr"
            (h / "layouts").mkdir(parents=True)
            (h / "layouts" / "main.json").write_text(json.dumps(main_layout), encoding="utf-8")
            p = subprocess.run(
                [str(BIN), "install-herdr", "--bin-dir", str(b), "--herdr-dir", str(h), "--layout-name", bad_name, "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(p.returncode, 0, bad_name)
            self.assertFalse(json.loads(p.stdout)["ok"], bad_name)
            self.assertFalse((b / "herdr-accounts").exists(), bad_name)

        # Existing custom layout with custom node id binds toggle to that actual id
        custom_c = self.root / "custom_id"
        cb, ch = custom_c / "bin", custom_c / "herdr"
        (ch / "layouts").mkdir(parents=True)
        (ch / "layouts" / "herdr-accounts.json").write_text(
            json.dumps({"id": "root", "type": "row", "children": [{"id": "my-acc-pane", "type": "block", "content": {"mod": "accounts"}}]}),
            encoding="utf-8",
        )
        rc = subprocess.run([str(BIN), "install-herdr", "--bin-dir", str(cb), "--herdr-dir", str(ch), "--json"], env=env, capture_output=True, text=True, check=False)
        self.assertEqual(rc.returncode, 0, rc.stderr)
        dc = json.loads(rc.stdout)
        self.assertFalse(dc["layout_updated"])
        self.assertEqual(dc["layout_action"], "layout.toggle:my-acc-pane")

        # Symlink -> --copy-mod transition and idempotency
        c = self.root / "copy_transition"
        b, h = c / "bin", c / "herdr"
        (h / "layouts").mkdir(parents=True)
        (h / "layouts" / "main.json").write_text(json.dumps(main_layout), encoding="utf-8")
        r1 = subprocess.run([str(BIN), "install-herdr", "--bin-dir", str(b), "--herdr-dir", str(h), "--json"], env=env, capture_output=True, text=True, check=False)
        self.assertEqual(r1.returncode, 0, r1.stderr)
        self.assertTrue((h / "mods" / "accounts").is_symlink())
        r2 = subprocess.run([str(BIN), "install-herdr", "--bin-dir", str(b), "--herdr-dir", str(h), "--copy-mod", "--json"], env=env, capture_output=True, text=True, check=False)
        self.assertEqual(r2.returncode, 0, r2.stderr)
        d2 = json.loads(r2.stdout)
        self.assertTrue(d2["mod_copied"] and d2["mod_changed"])
        self.assertTrue((h / "mods" / "accounts").is_dir() and not (h / "mods" / "accounts").is_symlink())
        r3 = subprocess.run([str(BIN), "install-herdr", "--bin-dir", str(b), "--herdr-dir", str(h), "--copy-mod", "--json"], env=env, capture_output=True, text=True, check=False)
        self.assertEqual(r3.returncode, 0, r3.stderr)
        self.assertFalse(json.loads(r3.stdout)["mod_changed"])


if __name__ == "__main__":
    unittest.main()
