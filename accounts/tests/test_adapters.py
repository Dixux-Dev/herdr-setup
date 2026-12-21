import base64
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

from herdr_accounts.adapters.agy import AgyAdapter
from herdr_accounts.adapters.claude import ClaudeAdapter
from herdr_accounts.adapters.codex import CodexAdapter
from herdr_accounts.adapters.hermes import HermesAdapter
from herdr_accounts.adapters.opencode import OpenCodeAdapter
from herdr_accounts.adapters.pi import PiAdapter
from herdr_accounts.models import AccountError
from herdr_accounts.registry import AdapterContext, build_registry


def make_stub_script(directory: Path, name: str, body: str) -> Path:
    p = directory / name
    p.write_text("#!/usr/bin/env python3\n" + body, encoding="utf-8")
    os.chmod(p, 0o755)
    return p


class TestClaudeAdapter(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.vault = self.root / "vault"
        self.home.mkdir()
        self.claude_dir = self.home / ".claude"
        self.claude_dir.mkdir()
        (self.claude_dir / "settings.json").write_text('{"theme": "dark"}')
        (self.claude_dir / "CLAUDE.md").write_text("# rules\n")
        (self.claude_dir / ".credentials.json").write_text(
            json.dumps({"claudeAiOauth": {"accessToken": "SECRET_A"}})
        )
        (self.home / ".claude.json").write_text(
            json.dumps({
                "projects": {"/repo": {"hasTrustDialogAccepted": True}},
                "mcpServers": {"engram": {"command": "engram"}},
                "oauthAccount": {"emailAddress": "work@example.com", "accountUuid": "uuid-a"},
            })
        )
        self.ctx = AdapterContext(home=self.home, vault_root=self.vault)
        self.adapter = ClaudeAdapter(self.ctx, binary="/usr/bin/true")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_save_add_use_and_isolated_launch(self):
        res_save = self.adapter.save_current("work")
        self.assertEqual(res_save.profile, "work")
        self.assertNotIn("SECRET_A", json.dumps(res_save.to_dict()))

        # Simulate switching live creds to account B and saving as personal
        (self.claude_dir / ".credentials.json").write_text(
            json.dumps({"claudeAiOauth": {"accessToken": "SECRET_B"}})
        )
        (self.home / ".claude.json").write_text(
            json.dumps({
                "projects": {"/repo": {"hasTrustDialogAccepted": True}},
                "mcpServers": {"engram": {"command": "engram"}},
                "oauthAccount": {"emailAddress": "personal@example.com", "accountUuid": "uuid-b"},
            })
        )
        self.adapter.save_current("personal")

        # Global switch back to work: must patch ONLY oauthAccount and keep projects/mcpServers
        sw = self.adapter.use_profile("work")
        self.assertEqual(sw.mode, "global")
        self.assertIsNotNone(sw.backup_path)
        self.assertTrue(Path(sw.backup_path).is_dir())
        live_creds = json.loads((self.claude_dir / ".credentials.json").read_text())
        self.assertEqual(live_creds["claudeAiOauth"]["accessToken"], "SECRET_A")
        self.assertEqual(stat.S_IMODE((self.claude_dir / ".credentials.json").stat().st_mode), 0o600)
        live_meta = json.loads((self.home / ".claude.json").read_text())
        self.assertEqual(live_meta["oauthAccount"]["emailAddress"], "work@example.com")
        self.assertEqual(live_meta["projects"]["/repo"]["hasTrustDialogAccepted"], True)
        self.assertIn("engram", live_meta["mcpServers"])

        # Isolated launch spec for personal while global is work
        spec = self.adapter.launch_spec("personal", ["--resume"])
        self.assertEqual(spec.argv, ["/usr/bin/true", "--resume"])
        cfg_dir = Path(spec.env_overrides["CLAUDE_CONFIG_DIR"])
        self.assertTrue((cfg_dir / "settings.json").is_symlink())
        self.assertTrue((cfg_dir / ".credentials.json").exists())
        iso_creds = json.loads((cfg_dir / ".credentials.json").read_text())
        self.assertEqual(iso_creds["claudeAiOauth"]["accessToken"], "SECRET_B")

        # Add empty profile for fresh login
        add_res = self.adapter.add_profile("fresh")
        self.assertEqual(add_res.profile, "fresh")
        status = self.adapter.status()
        names = [p.name for p in status.profiles]
        self.assertEqual(names, ["fresh", "personal", "work"])
        self.assertEqual(status.active_profile, "work")
        self.assertNotIn("SECRET_A", json.dumps(status.to_dict()))
        self.assertNotIn("SECRET_B", json.dumps(status.to_dict()))

        # Remove profile without touching live files
        self.adapter.remove_profile("fresh")
        self.assertNotIn("fresh", [p.name for p in self.adapter.status().profiles])
        self.assertTrue((self.claude_dir / ".credentials.json").exists())


class TestPiAdapter(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.vault = self.root / "vault"
        self.pi_dir = self.home / ".pi" / "agent"
        self.pi_dir.mkdir(parents=True)
        (self.pi_dir / "models.json").write_text('{"providers": {}}')
        (self.pi_dir / "auth.json").write_text(
            json.dumps({"anthropic": {"type": "api_key", "key": "SK-ANT-SECRET-1"}})
        )
        (self.pi_dir / "settings.json").write_text(
            json.dumps({"defaultProvider": "anthropic", "defaultModel": "claude-sonnet", "theme": "dark"})
        )
        self.ctx = AdapterContext(home=self.home, vault_root=self.vault)
        self.adapter = PiAdapter(self.ctx, binary="/usr/bin/true")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_save_switch_and_isolated_launch(self):
        self.adapter.save_current("anthropic-main")
        (self.pi_dir / "auth.json").write_text(
            json.dumps({"openai": {"type": "api_key", "key": "SK-OAI-SECRET-2"}})
        )
        (self.pi_dir / "settings.json").write_text(
            json.dumps({"defaultProvider": "openai", "defaultModel": "gpt-5", "theme": "dark"})
        )
        self.adapter.save_current("openai-alt")

        sw = self.adapter.use_profile("anthropic-main")
        self.assertEqual(sw.mode, "global")
        live_auth = json.loads((self.pi_dir / "auth.json").read_text())
        self.assertIn("anthropic", live_auth)
        self.assertEqual(stat.S_IMODE((self.pi_dir / "auth.json").stat().st_mode), 0o600)
        live_settings = json.loads((self.pi_dir / "settings.json").read_text())
        self.assertEqual(live_settings["defaultProvider"], "anthropic")
        self.assertEqual(live_settings["theme"], "dark")

        spec = self.adapter.launch_spec("openai-alt", ["-p", "hi"])
        self.assertEqual(spec.argv, ["/usr/bin/true", "-p", "hi"])
        agent_dir = Path(spec.env_overrides["PI_CODING_AGENT_DIR"])
        self.assertTrue((agent_dir / "models.json").is_symlink())
        self.assertIn("openai", json.loads((agent_dir / "auth.json").read_text()))
        self.assertEqual(spec.env_overrides["PI_CODING_AGENT_SESSION_DIR"], str(self.pi_dir / "sessions"))

        status = self.adapter.status()
        self.assertEqual(status.active_profile, "anthropic-main")
        self.assertNotIn("SK-ANT-SECRET-1", json.dumps(status.to_dict()))
        self.assertNotIn("SK-OAI-SECRET-2", json.dumps(status.to_dict()))


class TestOpenCodeAdapter(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.vault = self.root / "vault"
        self.bin_dir = self.root / "bin"
        self.bin_dir.mkdir()
        self.oc_data = self.home / ".local" / "share" / "opencode"
        self.oc_data.mkdir(parents=True)
        conn = sqlite3.connect(self.oc_data / "opencode.db")
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("CREATE TABLE credential (id TEXT PRIMARY KEY, label TEXT)")
        conn.execute("INSERT INTO credential VALUES ('c1', 'acct-one')")
        conn.commit()
        conn.close()

        self.log_file = self.root / "oc_calls.log"
        self.stub = make_stub_script(
            self.bin_dir,
            "opencode",
            f"""import json, sys
from pathlib import Path
args = sys.argv[1:]
if args[:3] == ['auth', 'list', '--format'] and len(args) > 3 and args[3] == 'json':
    print(json.dumps([
        {{"id": "opencode-go", "name": "OpenCode Go", "connections": [
            {{"id": "conn-1", "label": "work", "method": "oauth", "type": "oauth", "active": True}},
            {{"id": "conn-2", "label": "personal", "method": "oauth", "type": "oauth", "active": False}},
        ]}}
    ]))
    sys.exit(0)
if args[:2] == ['auth', 'switch']:
    Path({str(self.log_file)!r}).write_text(json.dumps(args))
    sys.exit(0)
sys.exit(1)
""",
        )
        self.ctx = AdapterContext(home=self.home, vault_root=self.vault)
        self.adapter = OpenCodeAdapter(self.ctx, binary=str(self.stub))

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_native_list_switch_and_vault_isolated_profile(self):
        st = self.adapter.status()
        native_names = [p.name for p in st.profiles if p.source == "native"]
        self.assertEqual(native_names, ["opencode-go:work", "opencode-go:personal"])
        self.assertEqual(st.active_profile, "opencode-go:work")

        sw = self.adapter.use_profile("opencode-go:personal")
        self.assertEqual(sw.mode, "global")
        self.assertEqual(json.loads(self.log_file.read_text()), ["auth", "switch", "opencode-go", "conn-2"])

        # Vault snapshot + isolated launch
        self.adapter.save_current("snap1")
        spec = self.adapter.launch_spec("snap1", [])
        self.assertEqual(spec.argv, [str(self.stub), "--standalone"])
        xdg = Path(spec.env_overrides["XDG_DATA_HOME"])
        self.assertTrue((xdg / "opencode" / "opencode.db").exists())


class TestHermesAdapter(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.vault = self.root / "vault"
        self.bin_dir = self.root / "bin"
        self.bin_dir.mkdir()
        self.hermes_dir = self.home / ".hermes"
        (self.hermes_dir / "profiles" / "work").mkdir(parents=True)
        (self.hermes_dir / "profiles" / "work" / "config.yaml").write_text("model: x\n")
        (self.hermes_dir / "profiles" / "empty_junk").mkdir(parents=True)
        (self.hermes_dir / "config.yaml").write_text("model: y\n")

        self.log_file = self.root / "hermes_calls.log"
        self.stub = make_stub_script(
            self.bin_dir,
            "hermes",
            f"""import json, sys
from pathlib import Path
args = sys.argv[1:]
print('WARNING: duplicate key cli at line 1522', file=sys.stderr)
if args[:2] == ['profile', 'use']:
    Path({str(self.hermes_dir / 'active_profile')!r}).write_text(args[2] + chr(10))
    Path({str(self.log_file)!r}).write_text(json.dumps(args))
    sys.exit(0)
if args[:2] == ['profile', 'create']:
    d = Path({str(self.hermes_dir / 'profiles')!r}) / args[2]
    d.mkdir(parents=True, exist_ok=True)
    (d / 'config.yaml').write_text('model: new' + chr(10))
    sys.exit(0)
sys.exit(1)
""",
        )
        self.ctx = AdapterContext(home=self.home, vault_root=self.vault)
        self.adapter = HermesAdapter(self.ctx, binary=str(self.stub))

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_native_profiles_switch_add_and_launch(self):
        st = self.adapter.status()
        self.assertEqual([p.name for p in st.profiles], ["default", "work"])
        self.assertEqual(st.active_profile, "default")

        self.adapter.use_profile("work")
        self.assertEqual(self.adapter.status().active_profile, "work")

        self.adapter.add_profile("lab")
        self.assertIn("lab", [p.name for p in self.adapter.status().profiles])

        spec_default = self.adapter.launch_spec("default", ["chat"])
        self.assertEqual(spec_default.argv, [str(self.stub), "chat"])
        spec_work = self.adapter.launch_spec("work", ["chat"])
        self.assertEqual(spec_work.argv, [str(self.stub), "-p", "work", "chat"])


class TestAgyAdapter(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.vault = self.root / "vault"
        self.home.mkdir()
        self.ctx = AdapterContext(home=self.home, vault_root=self.vault)
        self.adapter = AgyAdapter(self.ctx, binary="/usr/bin/true")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_native_disk_profiles_status_and_launch(self):
        (self.home / ".gemini" / "antigravity-cli").mkdir(parents=True)
        (self.home / ".gemini" / "agy-backup").mkdir()

        st = self.adapter.status()
        self.assertEqual(st.active_profile, "default")
        self.assertEqual(st.warnings, [])
        by_name = {p.name: p for p in st.profiles}
        self.assertTrue(by_name["default"].active)
        self.assertEqual(by_name["default"].source, "native")
        self.assertEqual(by_name["default"].status, "ok")
        self.assertFalse(by_name["backup"].active)
        self.assertEqual(by_name["backup"].source, "native")
        self.assertEqual(by_name["backup"].status, "ok")

        self.assertEqual(self.adapter.launch_spec("default", []).argv, ["/usr/bin/true"])
        self.assertEqual(
            self.adapter.launch_spec("backup", ["acp", "--sandbox"]).argv,
            ["/usr/bin/true", "acp", "--app-data-dir", "agy-backup", "--sandbox"],
        )
        with self.assertRaises(AccountError):
            self.adapter.launch_spec("backup", ["--sandbox"])

    def test_native_no_profiles_and_unsupported_mutations(self):
        (self.home / ".gemini").mkdir()

        st = self.adapter.status()
        self.assertEqual(st.profiles, [])
        self.assertIsNone(st.active_profile)
        self.assertEqual(st.warnings, [])

        with self.assertRaises(AccountError):
            self.adapter.use_profile("backup")
        with self.assertRaises(AccountError) as add_ctx:
            self.adapter.add_profile("backup")
        self.assertIn("agy acp --login --app-data-dir agy-backup", str(add_ctx.exception))
        with self.assertRaises(AccountError) as default_ctx:
            self.adapter.add_profile("default")
        self.assertIn("agy", str(default_ctx.exception))


class TestDshAdapter(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.vault = self.root / "vault"
        self.dsh_dir = self.home / ".dsh"
        (self.dsh_dir / "profiles" / "web").mkdir(parents=True)
        (self.dsh_dir / "profiles" / "headless").mkdir(parents=True)
        self.secret = "sk-dsh-secret-12345"
        (self.dsh_dir / ".credentials.yaml").write_text(
            f"version: 1\nrefs:\n  OPENCODE_API_KEY: {self.secret}\n",
            encoding="utf-8",
        )
        (self.dsh_dir / "profiles" / "web" / "cordis.patch.yml").write_text(
            "- id: ui-settings-general\n"
            "  config:\n"
            "    welcomeNoticeVersion: 2026-09-28.1\n"
            "- id: llm-pi-ai\n"
            "  config:\n"
            "    providers:\n"
            "      opencode-go:\n"
            "        apiKeyEnv: OPENCODE_API_KEY\n"
            "- id: agent-default-model\n"
            "  name: \"@deepseek-ai/dsh-agent-default-model\"\n"
            "  config:\n"
            "    provider: opencode-go\n"
            "    model: deepseek-v4.1-flash\n",
            encoding="utf-8",
        )
        (self.dsh_dir / "profiles" / "headless" / "cordis.patch.yml").write_text(
            "- id: llm-pi-ai\n"
            "  config:\n"
            "    providers:\n"
            "      opencode-go:\n"
            "        apiKeyEnv: OPENCODE_API_KEY\n"
            "- id: agent-default-model\n"
            "  config:\n"
            "    provider: opencode-go\n"
            "    model: deepseek-v4.1-flash\n",
            encoding="utf-8",
        )
        self.ctx = AdapterContext(home=self.home, vault_root=self.vault)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_dsh_status_model_switch_and_profile_isolation(self):
        from herdr_accounts.adapters.dsh import DshAdapter

        adapter = DshAdapter(self.ctx, binary="/usr/bin/true")
        st = adapter.status()
        self.assertTrue(st.installed)
        self.assertEqual(st.default_provider, "opencode-go")
        self.assertEqual(st.default_model, "deepseek-v4.1-flash")
        self.assertIn("opencode-go", st.configured_providers)
        self.assertNotIn(self.secret, json.dumps(st.to_dict()))

        # Save, switch, and isolated launch
        adapter.save_current("primary")
        spec = adapter.launch_spec("primary", ["web"])
        self.assertEqual(spec.argv, ["/usr/bin/true", "web"])
        self.assertIn("DSH_HOME", spec.env_overrides)
        self.assertTrue(Path(spec.env_overrides["DSH_HOME"]).is_dir())

        # Set default model updates both web and headless patch overlays
        res = adapter.set_default_model("deepseek-v4-reasoner", provider="opencode-go")
        self.assertEqual(res.details["model"], "deepseek-v4-reasoner")
        st2 = adapter.status()
        self.assertEqual(st2.default_model, "deepseek-v4-reasoner")
        headless_txt = (self.dsh_dir / "profiles" / "headless" / "cordis.patch.yml").read_text(encoding="utf-8")
        self.assertIn("deepseek-v4-reasoner", headless_txt)
        web_txt = (self.dsh_dir / "profiles" / "web" / "cordis.patch.yml").read_text(encoding="utf-8")
        self.assertIn("welcomeNoticeVersion: 2026-09-28.1", web_txt)


class TestCodexAdapter(unittest.TestCase):
    def _jwt(self, payload):
        encoded = base64.urlsafe_b64encode(json.dumps(payload, separators=(",", ":")).encode("utf-8")).rstrip(b"=").decode("ascii")
        return f"eyJhbGciOiJub25lIn0.{encoded}.signature"

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.vault = self.root / "vault"
        self.home.mkdir()
        self.codex_dir = self.home / ".codex"
        self.codex_dir.mkdir()
        (self.codex_dir / "skills").mkdir()
        (self.codex_dir / "version.json").write_text('{"version": "1"}', encoding="utf-8")
        (self.codex_dir / "config.toml").write_text(
            'model = "gpt-5.3-codex"\n\n[tui]\ntheme = "dark"\n\n[projects."/repo"]\ntrust_level = "trusted"\n',
            encoding="utf-8",
        )
        (self.codex_dir / "models_cache.json").write_text(
            json.dumps({
                "models": [
                    {"slug": "gpt-5.4", "display_name": "GPT-5.4"},
                    {"slug": "gpt-5.3-codex", "display_name": "GPT-5.3 Codex"},
                    {"slug": "", "display_name": "Bad"},
                    {"slug": "o3"},
                ]
            }),
            encoding="utf-8",
        )
        self.id_token = self._jwt({
            "email": "codex@example.com",
            "name": "Codex User",
            "https://api.openai.com/auth": {
                "chatgpt_plan_type": "plus",
                "chatgpt_account_id": "acct-123",
            },
        })
        self.auth = {
            "auth_mode": "chatgpt",
            "OPENAI_API_KEY": None,
            "tokens": {
                "id_token": self.id_token,
                "access_token": "SECRET_ACCESS_TOKEN",
                "refresh_token": "SECRET_REFRESH_TOKEN",
                "account_id": "acct-123",
            },
            "last_refresh": "2026-01-01T00:00:00Z",
        }
        (self.codex_dir / "auth.json").write_text(json.dumps(self.auth), encoding="utf-8")
        self.ctx = AdapterContext(home=self.home, vault_root=self.vault)
        self.adapter = CodexAdapter(self.ctx, binary="/usr/bin/true")

    def tearDown(self):
        self.tmp.cleanup()

    def test_status_and_metadata_without_secret_leakage(self):
        st = self.adapter.status()
        self.assertTrue(st.installed)
        self.assertEqual(st.display_name, "Codex")
        self.assertEqual(st.default_provider, "codex")
        self.assertEqual(st.configured_providers, ["codex", "openai"])
        self.assertEqual(st.default_model, "gpt-5.3-codex")
        model_ids = [m["id"] for m in st.available_models]
        self.assertEqual(model_ids, ["gpt-5.3-codex", "gpt-5.4", "o3"])
        self.assertEqual(st.available_models[1], {"id": "gpt-5.4", "name": "GPT-5.4", "provider": "codex"})
        dumped = json.dumps(st.to_dict())
        for secret in ("SECRET_ACCESS_TOKEN", "SECRET_REFRESH_TOKEN", self.id_token):
            self.assertNotIn(secret, dumped)

        (self.codex_dir / "auth.json").write_text(
            json.dumps({"auth_mode": "apikey", "OPENAI_API_KEY": "sk-live-secret-key", "tokens": {}}),
            encoding="utf-8",
        )
        st_key = self.adapter.status()
        self.assertEqual(st_key.default_provider, "codex")
        self.assertEqual(st_key.configured_providers, ["codex", "openai"])
        self.assertNotIn("sk-live-secret-key", json.dumps(st_key.to_dict()))

    def test_models_cache_fallback_and_custom_model_inclusion(self):
        (self.codex_dir / "models_cache.json").write_text("not json", encoding="utf-8")
        st = self.adapter.status()
        ids = [m["id"] for m in st.available_models]
        self.assertEqual(ids, ["gpt-5.3-codex", "gpt-5.4", "o3", "o4-mini"])
        (self.codex_dir / "config.toml").write_text('model = "custom-model"\n', encoding="utf-8")
        (self.codex_dir / "models_cache.json").unlink()
        st_custom = self.adapter.status()
        self.assertEqual(st_custom.available_models[0], {"id": "custom-model", "name": "custom-model", "provider": "codex"})
        self.assertIn("gpt-5.4", [m["id"] for m in st_custom.available_models])

    def test_save_use_launch_remove_and_active_matching(self):
        saved = self.adapter.save_current("work")
        self.assertEqual(saved.profile, "work")
        self.assertNotIn("SECRET_ACCESS_TOKEN", json.dumps(saved.to_dict()))
        pdir = self.vault / "profiles" / "codex" / "work"
        self.assertEqual(stat.S_IMODE((pdir / "auth.json").stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE((pdir / "codex_home" / "auth.json").stat().st_mode), 0o600)
        self.assertTrue((pdir / "codex_home" / "config.toml").is_symlink())
        self.assertTrue((pdir / "codex_home" / "skills").is_symlink())
        status = self.adapter.status()
        self.assertEqual(status.active_profile, "work")
        self.assertEqual(status.profiles[0].label, "codex@example.com")

        refreshed = dict(self.auth)
        refreshed["tokens"] = dict(self.auth["tokens"], access_token="REFRESHED_ACCESS_TOKEN")
        (self.codex_dir / "auth.json").write_text(json.dumps(refreshed), encoding="utf-8")
        self.assertEqual(self.adapter.status().active_profile, "work")

        add_res = self.adapter.add_profile("fresh")
        self.assertEqual(add_res.profile, "fresh")
        self.assertTrue((self.vault / "profiles" / "codex" / "fresh" / "codex_home").is_dir())

        used = self.adapter.use_profile("work")
        self.assertEqual(used.mode, "global")
        self.assertIsNotNone(used.backup_path)
        self.assertTrue(Path(used.backup_path).is_dir())
        self.assertEqual(stat.S_IMODE((self.codex_dir / "auth.json").stat().st_mode), 0o600)
        live_auth = json.loads((self.codex_dir / "auth.json").read_text())
        self.assertEqual(live_auth["tokens"]["access_token"], "SECRET_ACCESS_TOKEN")
        self.assertNotIn("SECRET_ACCESS_TOKEN", json.dumps(used.to_dict()))

        spec = self.adapter.launch_spec("work", ["--resume"])
        self.assertEqual(spec.argv, ["/usr/bin/true", "--resume"])
        codex_home = Path(spec.env_overrides["CODEX_HOME"])
        self.assertEqual(codex_home, pdir / "codex_home")
        self.assertTrue((codex_home / "config.toml").is_symlink())
        self.assertTrue((codex_home / "auth.json").exists())
        default_spec = self.adapter.launch_spec("default", ["login"])
        self.assertEqual(default_spec.argv, ["/usr/bin/true", "login"])
        self.assertEqual(default_spec.env_overrides, {})

        self.adapter.remove_profile("fresh")
        self.assertNotIn("fresh", [p.name for p in self.adapter.status().profiles])
        self.assertTrue((self.codex_dir / "auth.json").exists())

    def test_use_prefers_newer_isolated_auth_and_rejects_symlinks(self):
        self.adapter.save_current("work")
        pdir = self.vault / "profiles" / "codex" / "work"
        newer = dict(self.auth)
        newer["tokens"] = dict(self.auth["tokens"], access_token="ISOLATED_NEWER")
        iso_auth = pdir / "codex_home" / "auth.json"
        iso_auth.write_text(json.dumps(newer), encoding="utf-8")
        os.utime(pdir / "auth.json", (1000, 1000))
        os.utime(iso_auth, (2000, 2000))
        self.adapter.use_profile("work")
        self.assertEqual(json.loads((self.codex_dir / "auth.json").read_text())["tokens"]["access_token"], "ISOLATED_NEWER")
        self.assertEqual(json.loads((pdir / "auth.json").read_text())["tokens"]["access_token"], "ISOLATED_NEWER")

        outside = self.root / "outside.json"
        outside.write_text("[tui]\n", encoding="utf-8")
        (self.codex_dir / "config.toml").unlink()
        (self.codex_dir / "config.toml").symlink_to(outside)
        with self.assertRaises(AccountError):
            self.adapter.set_default_model("gpt-5.4")

    def test_set_default_model_surgically_updates_config_toml(self):
        result = self.adapter.set_default_model("gpt-5.4", provider="codex")
        self.assertEqual(result.details, {"provider": "codex", "model": "gpt-5.4"})
        self.assertIsNotNone(result.backup_path)
        text = (self.codex_dir / "config.toml").read_text(encoding="utf-8")
        self.assertTrue(text.startswith('model = "gpt-5.4"\n'))
        self.assertIn('[tui]\ntheme = "dark"', text)
        self.assertIn('[projects."/repo"]\ntrust_level = "trusted"', text)
        self.assertEqual(stat.S_IMODE((self.codex_dir / "config.toml").stat().st_mode), 0o600)

        (self.codex_dir / "config.toml").write_text('[tui]\ntheme = "light"\n', encoding="utf-8")
        self.adapter.set_default_model("o3")
        updated = (self.codex_dir / "config.toml").read_text(encoding="utf-8")
        self.assertEqual(updated, 'model = "o3"\n[tui]\ntheme = "light"\n')


class TestRegistry(unittest.TestCase):
    def test_registry_has_all_seven_harnesses(self):
        with tempfile.TemporaryDirectory() as td:
            reg = build_registry(AdapterContext(home=Path(td), vault_root=Path(td) / "v"))
            self.assertEqual(reg.names(), ["claude", "pi", "opencode", "hermes", "agy", "dsh", "codex"])
            with self.assertRaises(AccountError):
                reg.get("unknown")


if __name__ == "__main__":
    unittest.main()
