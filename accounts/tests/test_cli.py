import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BIN = ROOT / "bin" / "herdr-accounts"


class TestCLI(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.vault = self.root / "vault"
        self.stub_bin = self.root / "stubs"
        self.home.mkdir()
        self.stub_bin.mkdir()

        # Fake claude credentials + metadata
        (self.home / ".claude").mkdir()
        (self.home / ".claude" / ".credentials.json").write_text(
            json.dumps({"claudeAiOauth": {"accessToken": "CLI-SECRET-TOKEN"}})
        )
        (self.home / ".claude.json").write_text(
            json.dumps({
                "projects": {"/work": {"trusted": True}},
                "oauthAccount": {"emailAddress": "cli@example.com"},
            })
        )

        # Stub claude binary that prints its received env + args
        stub_claude = self.stub_bin / "claude"
        stub_claude.write_text(
            "#!/usr/bin/env python3\n"
            "import json, os, sys\n"
            "print(json.dumps({'cfg': os.environ.get('CLAUDE_CONFIG_DIR'), 'args': sys.argv[1:]}))\n"
        )
        os.chmod(stub_claude, 0o755)

        self.env = {
            **os.environ,
            "HOME": str(self.home),
            "HERDR_ACCOUNTS_HOME": str(self.vault),
            "PATH": f"{self.stub_bin}:{os.environ.get('PATH', '')}",
        }

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def run_cli(self, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [str(BIN), *args],
            env=self.env,
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )

    def test_help_lists_all_subcommands(self):
        p = self.run_cli("--help")
        self.assertEqual(p.returncode, 0, p.stderr)
        for cmd in [
            "status",
            "list",
            "save",
            "add",
            "use",
            "run",
            "remove",
            "model",
            "subs",
            "sub-toggle",
            "sub-apply",
            "sub-add",
            "sub-remove",
            "doctor",
            "install-herdr",
        ]:
            self.assertIn(cmd, p.stdout)

    def test_status_save_use_run_and_remove_flow(self):
        st = self.run_cli("status", "--json")
        self.assertEqual(st.returncode, 0, st.stderr)
        data = json.loads(st.stdout)
        self.assertEqual([h["harness"] for h in data["harnesses"]], ["claude", "pi", "opencode", "hermes", "agy", "dsh", "codex"])
        self.assertNotIn("CLI-SECRET-TOKEN", st.stdout)

        sv = self.run_cli("save", "claude", "work", "--json")
        self.assertEqual(sv.returncode, 0, sv.stderr)
        self.assertEqual(json.loads(sv.stdout)["profile"], "work")

        ls_p = self.run_cli("list", "claude", "--json")
        self.assertEqual(ls_p.returncode, 0, ls_p.stderr)
        profiles = json.loads(ls_p.stdout)["profiles"]
        self.assertEqual([p["name"] for p in profiles], ["work"])

        use_p = self.run_cli("use", "claude", "work", "--json")
        self.assertEqual(use_p.returncode, 0, use_p.stderr)
        self.assertEqual(json.loads(use_p.stdout)["mode"], "global")

        dry = self.run_cli("run", "claude", "work", "--dry-run", "--json", "--", "--resume")
        self.assertEqual(dry.returncode, 0, dry.stderr)
        spec = json.loads(dry.stdout)
        self.assertIn("CLAUDE_CONFIG_DIR", spec["env_overrides"])
        self.assertEqual(spec["argv"][-1], "--resume")

        # Real isolated exec via os.execvp
        exec_p = self.run_cli("run", "claude", "work", "--", "--hello")
        self.assertEqual(exec_p.returncode, 0, exec_p.stderr)
        exec_out = json.loads(exec_p.stdout)
        self.assertEqual(exec_out["args"], ["--hello"])
        self.assertTrue(exec_out["cfg"].endswith("/profiles/claude/work/config_dir"))

        rm = self.run_cli("remove", "claude", "work", "--json")
        self.assertEqual(rm.returncode, 0, rm.stderr)

    def test_invalid_profile_and_harness_fail_cleanly(self):
        bad = self.run_cli("save", "claude", "../escape", "--json")
        self.assertNotEqual(bad.returncode, 0)
        err = json.loads(bad.stdout)
        self.assertFalse(err["ok"])
        self.assertIn("Invalid profile name", err["error"])

        bad_h = self.run_cli("use", "nonexistent", "work")
        self.assertNotEqual(bad_h.returncode, 0)
        self.assertIn("Unknown harness", bad_h.stderr)

    def test_install_herdr_symlinks_and_patches_keys_idempotently(self):
        bin_dir = self.root / "local_bin"
        herdr_dir = self.root / "herdr_cfg"
        herdr_dir.mkdir()
        keys_path = herdr_dir / "keys.json"
        keys_path.write_text(
            json.dumps({"global": {"ctrl-shift-k": "mod.open:picker"}, "terminal": {"ctrl-v": "terminal.paste"}}, indent=2)
        )

        first = self.run_cli("install-herdr", "--bin-dir", str(bin_dir), "--herdr-dir", str(herdr_dir), "--json")
        self.assertEqual(first.returncode, 0, first.stderr)
        res1 = json.loads(first.stdout)
        self.assertTrue(res1["ok"])
        self.assertTrue((bin_dir / "herdr-accounts").is_symlink())
        self.assertTrue((herdr_dir / "mods" / "accounts").is_symlink())
        keys = json.loads(keys_path.read_text())
        self.assertEqual(keys["global"]["ctrl-shift-k"], "mod.open:picker")
        self.assertEqual(keys["global"]["ctrl-shift-a"], "mod.open:accounts")
        self.assertEqual(keys["terminal"]["ctrl-v"], "terminal.paste")
        backups_after_first = list(herdr_dir.glob("keys.json.bak-*"))
        self.assertEqual(len(backups_after_first), 1)

        # Second run is idempotent and creates no extra backup
        second = self.run_cli("install-herdr", "--bin-dir", str(bin_dir), "--herdr-dir", str(herdr_dir), "--json")
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(len(list(herdr_dir.glob("keys.json.bak-*"))), 1)

    def test_install_herdr_clones_side_panel_layout_and_binds_toggle(self):
        bin_dir = self.root / "local_bin"
        herdr_dir = self.root / "herdr_cfg"
        layouts_dir = herdr_dir / "layouts"
        layouts_dir.mkdir(parents=True)
        main_layout = {
            "id": "root",
            "type": "row",
            "children": [
                {
                    "id": "work",
                    "type": "column",
                    "children": [
                        {
                            "id": "work-body",
                            "type": "row",
                            "children": [
                                {"id": "main", "type": "block", "content": {"tab": "active"}},
                                {"id": "panel", "type": "column", "hidden": True, "children": []},
                            ],
                        }
                    ],
                }
            ],
        }
        main_path = layouts_dir / "main.json"
        main_orig = json.dumps(main_layout, indent=2)
        main_path.write_text(main_orig)
        keys_path = herdr_dir / "keys.json"
        keys_path.write_text(json.dumps({"global": {"ctrl-shift-k": "mod.open:picker"}}, indent=2))

        first = self.run_cli("install-herdr", "--bin-dir", str(bin_dir), "--herdr-dir", str(herdr_dir), "--json")
        self.assertEqual(first.returncode, 0, first.stderr)
        res1 = json.loads(first.stdout)
        self.assertTrue(res1["ok"])
        self.assertTrue(res1["layout_updated"])
        self.assertEqual(res1["layout_name"], "herdr-accounts")
        # Shipped main.json must never be mutated
        self.assertEqual(main_path.read_text(), main_orig)

        cloned_path = layouts_dir / "herdr-accounts.json"
        self.assertTrue(cloned_path.exists())
        cloned = json.loads(cloned_path.read_text())
        work_body = cloned["children"][0]["children"][0]
        child_ids = [c["id"] for c in work_body["children"]]
        self.assertIn("accounts-panel", child_ids)
        acc_node = next(c for c in work_body["children"] if c["id"] == "accounts-panel")
        self.assertEqual(acc_node["content"]["mod"], "accounts")
        self.assertFalse(acc_node.get("hidden", False))

        keys = json.loads(keys_path.read_text())
        self.assertEqual(keys["global"]["ctrl-shift-a"], "mod.open:accounts")
        self.assertEqual(keys["layout:herdr-accounts"]["ctrl-shift-a"], "layout.toggle:accounts-panel")

        # Second run is idempotent
        second = self.run_cli("install-herdr", "--bin-dir", str(bin_dir), "--herdr-dir", str(herdr_dir), "--json")
        self.assertEqual(second.returncode, 0, second.stderr)
        res2 = json.loads(second.stdout)
        self.assertFalse(res2["layout_updated"])
        self.assertFalse(res2["keys_updated"])
        self.assertEqual(len(list(herdr_dir.glob("keys.json.bak-*"))), 1)

    def test_install_herdr_copy_mod_and_corrupt_layout_prevalidation(self):
        bin_dir = self.root / "local_bin"
        herdr_dir = self.root / "herdr_cfg"
        layouts_dir = herdr_dir / "layouts"
        layouts_dir.mkdir(parents=True)
        (layouts_dir / "main.json").write_text("{corrupt")

        # Corrupt main.json must abort before creating any symlinks or keys.json
        bad = self.run_cli("install-herdr", "--bin-dir", str(bin_dir), "--herdr-dir", str(herdr_dir), "--json")
        self.assertNotEqual(bad.returncode, 0)
        self.assertFalse((bin_dir / "herdr-accounts").exists())
        self.assertFalse((herdr_dir / "mods" / "accounts").exists())

        # --no-layout + --copy-mod copies files instead of symlinking
        ok = self.run_cli(
            "install-herdr",
            "--bin-dir", str(bin_dir),
            "--herdr-dir", str(herdr_dir),
            "--no-layout",
            "--copy-mod",
            "--json",
        )
        self.assertEqual(ok.returncode, 0, ok.stderr)
        res = json.loads(ok.stdout)
        self.assertTrue(res["mod_copied"])
        self.assertIsNone(res["layout_path"])
        mod_dir = herdr_dir / "mods" / "accounts"
        self.assertTrue(mod_dir.is_dir() and not mod_dir.is_symlink())
        self.assertTrue((mod_dir / "mod.json").is_file())
        self.assertTrue((mod_dir / "main.js").is_file())

        # Refusing to overwrite shipped layout names (main/terminals/win98)
        shipped = self.run_cli(
            "install-herdr",
            "--bin-dir", str(bin_dir),
            "--herdr-dir", str(herdr_dir),
            "--layout-name", "main",
            "--json",
        )
        self.assertNotEqual(shipped.returncode, 0)
        self.assertIn("shipped layout", json.loads(shipped.stdout)["error"])


if __name__ == "__main__":
    unittest.main()
