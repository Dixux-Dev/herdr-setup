"""Tests for S7 (subscriptions & harness availability) and S8 (default model config)."""

from __future__ import annotations

import hashlib
import io
import json
import os
import stat
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from herdr_accounts import cli
from herdr_accounts.adapters.base import AdapterContext
from herdr_accounts.registry import build_registry


def _make_exec_script(path: Path, body: str) -> Path:
    path.write_text(body, encoding="utf-8")
    path.chmod(0o755)
    return path


class TestSubscriptionsAndModels(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.vault = self.root / "vault"
        self.bin_dir = self.root / "bin"
        self.home.mkdir(parents=True)
        self.bin_dir.mkdir(parents=True)

        # Fake claude binary & settings
        self.claude_bin = _make_exec_script(self.bin_dir / "claude", "#!/bin/sh\nexit 0\n")
        (self.home / ".claude").mkdir(parents=True)
        (self.home / ".claude" / "settings.json").write_text(
            json.dumps({"theme": "dark", "enabledPlugins": {"engram": True}}, indent=2) + "\n",
            encoding="utf-8",
        )
        (self.home / ".claude" / ".credentials.json").write_text(
            json.dumps({"claudeAiOauth": {"accessToken": "sk-ant-secret-never-leak"}}),
            encoding="utf-8",
        )

        # Fake pi binary, settings, models.json, models-store.json
        self.pi_bin = _make_exec_script(self.bin_dir / "pi", "#!/bin/sh\nexit 0\n")
        pi_dir = self.home / ".pi" / "agent"
        pi_dir.mkdir(parents=True)
        (pi_dir / "settings.json").write_text(
            json.dumps(
                {
                    "lastChangelogVersion": "1.6.0",
                    "defaultProvider": "antigravity",
                    "defaultModel": "gemini-pro-orchestrator-neon",
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )
        (pi_dir / "models.json").write_text(
            json.dumps(
                {
                    "providers": {
                        "antigravity": {
                            "apiKey": "pi-super-secret-token-xyz",
                            "models": [
                                {"id": "gemini-pro-orchestrator-neon", "name": "Gemini Pro"},
                                {"id": "gemini-4-neon-high", "name": "Gemini 4 High"},
                            ],
                        }
                    }
                }
            ),
            encoding="utf-8",
        )
        (pi_dir / "models-store.json").write_text(
            json.dumps(
                {
                    "opencode-go": {
                        "models": [
                            {"id": "deepseek-v4.1-flash", "name": "DeepSeek Flash"},
                            {"id": "deepseek-v4-pro", "name": "DeepSeek Pro"},
                        ]
                    },
                    "google": {
                        "models": [
                            {"id": "gemini-2.5-pro", "name": "Gemini 2.5 Pro"},
                        ]
                    },
                }
            ),
            encoding="utf-8",
        )
        (pi_dir / "auth.json").write_text(
            json.dumps({"opencode-go": {"key": "pi-auth-secret-abc"}, "antigravity": {"key": "pi-agy-secret"}}),
            encoding="utf-8",
        )

        # Fake opencode binary & opencode.json
        self.opencode_bin = _make_exec_script(
            self.bin_dir / "opencode",
            "#!/bin/sh\n"
            "if [ \"$1\" = \"auth\" ] && [ \"$2\" = \"list\" ]; then\n"
            "  printf '%s' '[{\"id\":\"opencode-go\",\"name\":\"OpenCode Go\",\"connections\":[{\"id\":\"cred_1\",\"label\":\"OpenCode Go\",\"active\":true,\"method\":\"key\"}]}]'\n"
            "  exit 0\n"
            "fi\n"
            "if [ \"$1\" = \"auth\" ] && [ \"$2\" = \"switch\" ]; then\n"
            "  exit 0\n"
            "fi\n"
            "if [ \"$1\" = \"models\" ]; then\n"
            "  printf 'opencode-go/deepseek-v4.1-flash\nopencode-go/deepseek-v4-pro\n'\n"
            "  exit 0\n"
            "fi\n"
            "exit 0\n",
        )
        oc_dir = self.home / ".config" / "opencode"
        oc_dir.mkdir(parents=True)
        (oc_dir / "opencode.json").write_text(
            json.dumps({"$schema": "https://opencode.ai/config.json", "model": "opencode-go/deepseek-v4.1-flash"}, indent=2)
            + "\n",
            encoding="utf-8",
        )

        # Fake hermes binary & config.yaml with comments + duplicate key + secret line
        self.hermes_bin = _make_exec_script(self.bin_dir / "hermes", "#!/bin/sh\nexit 0\n")
        hermes_dir = self.home / ".hermes"
        hermes_dir.mkdir(parents=True)
        (hermes_dir / "config.yaml").write_text(
            "# Top comment\n"
            "cli:\n"
            "  color: true\n"
            "model:\n"
            "  # Default model comment\n"
            "  default: \"deepseek-v4.1-flash\"\n"
            "  provider: \"opencode-go\"\n"
            "  base_url: \"https://opencode.ai/zen/go/v1\"\n"
            "  api_key: \"hermes-secret-never-leak\"\n"
            "cli:\n"
            "  duplicate_key_kept: true\n",
            encoding="utf-8",
        )

        # Fake agy binary
        self.agy_bin = _make_exec_script(self.bin_dir / "agy", "#!/bin/sh\nexit 0\n")
        (self.home / ".gemini" / "agy-pro").mkdir(parents=True)

        self.codex_bin = _make_exec_script(self.bin_dir / "codex", "#!/bin/sh\nexit 0\n")
        codex_dir = self.home / ".codex"
        codex_dir.mkdir(parents=True)
        (codex_dir / "auth.json").write_text(
            json.dumps({
                "auth_mode": "chatgpt",
                "OPENAI_API_KEY": None,
                "tokens": {
                    "id_token": "header.eyJlbWFpbCI6ImNvZGV4QGV4YW1wbGUuY29tIn0.sig",
                    "access_token": "codex-secret-never-leak",
                    "refresh_token": "codex-refresh-never-leak",
                    "account_id": "acct-codex",
                },
                "last_refresh": "2026-01-01T00:00:00Z",
            }),
            encoding="utf-8",
        )
        (codex_dir / "config.toml").write_text(
            'model = "gpt-5.3-codex"\n\n[tui]\ntheme = "dark"\n',
            encoding="utf-8",
        )

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _run_cli(self, argv: list[str]) -> tuple[int, str, str]:
        out_buf = io.StringIO()
        err_buf = io.StringIO()
        env = {
            "HOME": str(self.home),
            "HERDR_ACCOUNTS_HOME": str(self.vault),
            "PATH": f"{self.bin_dir}:{os.environ.get('PATH', '')}",
        }
        with mock.patch.dict(os.environ, env, clear=False):
            with redirect_stdout(out_buf), redirect_stderr(err_buf):
                rc = cli.main(argv)
        return rc, out_buf.getvalue(), err_buf.getvalue()

    def test_status_and_subs_seed_default_subscriptions_and_logos(self) -> None:
        rc, out, err = self._run_cli(["status", "--json"])
        self.assertEqual(rc, 0, err)
        data = json.loads(out)
        self.assertTrue(data["ok"])
        self.assertIn("subscriptions", data)
        subs = {s["id"]: s for s in data["subscriptions"]}
        self.assertIn("claude", subs)
        self.assertIn("gemini", subs)
        self.assertIn("opencode-go", subs)
        self.assertIn("codex", subs)
        self.assertEqual(subs["claude"]["icon"], "icons/claude.svg")
        self.assertEqual(subs["gemini"]["icon"], "icons/gemini.svg")
        self.assertEqual(subs["opencode-go"]["icon"], "icons/opencode.svg")
        self.assertEqual(subs["codex"]["icon"], "icons/codex.svg")
        self.assertEqual(subs["codex"]["brand"], "codex")

        # Verify detection & active flags from live configs
        self.assertTrue(subs["claude"]["harnesses"]["claude"]["detected"])
        self.assertTrue(subs["gemini"]["harnesses"]["pi"]["active"])
        self.assertTrue(subs["opencode-go"]["harnesses"]["opencode"]["active"])
        self.assertTrue(subs["opencode-go"]["harnesses"]["hermes"]["active"])
        self.assertTrue(subs["opencode-go"]["harnesses"]["pi"]["detected"])
        self.assertTrue(subs["codex"]["harnesses"]["codex"]["detected"])
        self.assertTrue(subs["codex"]["harnesses"]["codex"]["active"])

        # Verify zero secret leakage in output
        for secret in ("sk-ant-secret-never-leak", "pi-super-secret-token-xyz", "pi-auth-secret-abc", "hermes-secret-never-leak", "codex-secret-never-leak", "codex-refresh-never-leak"):
            self.assertNotIn(secret, out)

        # Verify harness default models reported
        harnesses = {h["harness"]: h for h in data["harnesses"]}
        self.assertEqual(harnesses["pi"]["default_provider"], "antigravity")
        self.assertEqual(harnesses["pi"]["default_model"], "gemini-pro-orchestrator-neon")
        self.assertEqual(harnesses["opencode"]["default_provider"], "opencode-go")
        self.assertEqual(harnesses["opencode"]["default_model"], "opencode-go/deepseek-v4.1-flash")
        self.assertEqual(harnesses["hermes"]["default_provider"], "opencode-go")
        self.assertEqual(harnesses["hermes"]["default_model"], "deepseek-v4.1-flash")

        # Verify vault subscriptions.json permissions (0600 inside 0700)
        sub_file = self.vault / "subscriptions.json"
        if sub_file.exists():
            self.assertEqual(stat.S_IMODE(os.lstat(sub_file).st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(os.lstat(self.vault).st_mode), 0o700)

    def test_sub_toggle_add_remove_and_invalid_input(self) -> None:
        rc, out, _ = self._run_cli(["sub-toggle", "opencode-go", "pi", "--off", "--json"])
        self.assertEqual(rc, 0)
        res = json.loads(out)
        self.assertTrue(res["ok"])
        self.assertFalse(res["enabled"])
        sub_file = self.vault / "subscriptions.json"
        self.assertTrue(sub_file.exists())
        self.assertEqual(stat.S_IMODE(os.lstat(sub_file).st_mode), 0o600)

        rc, out, _ = self._run_cli(["subs", "--json"])
        self.assertEqual(rc, 0)
        subs = {s["id"]: s for s in json.loads(out)["subscriptions"]}
        self.assertFalse(subs["opencode-go"]["harnesses"]["pi"]["enabled"])

        rc, out, _ = self._run_cli(["sub-toggle", "opencode-go", "pi", "--on", "--json"])
        self.assertEqual(rc, 0)
        self.assertTrue(json.loads(out)["enabled"])

        # Reject enabling incompatible harness without mutating subscriptions.json
        before_incompat = hashlib.sha256(sub_file.read_bytes()).hexdigest()
        rc, out, _ = self._run_cli(["sub-toggle", "claude", "agy", "--on", "--json"])
        self.assertNotEqual(rc, 0)
        self.assertFalse(json.loads(out)["ok"])
        self.assertEqual(hashlib.sha256(sub_file.read_bytes()).hexdigest(), before_incompat)

        # Add & remove custom subscription
        rc, out, _ = self._run_cli(
            ["sub-add", "codex-pro", "--name", "Codex Pro", "--brand", "codex", "--harnesses", "pi,opencode", "--json"]
        )
        self.assertEqual(rc, 0)
        self.assertEqual(json.loads(out)["subscription"]["id"], "codex-pro")

        # Reject invalid slug without mutating subscriptions.json
        before = hashlib.sha256(sub_file.read_bytes()).hexdigest()
        rc, out, _ = self._run_cli(["sub-add", "../bad", "--name", "Bad", "--json"])
        self.assertNotEqual(rc, 0)
        self.assertFalse(json.loads(out)["ok"])
        self.assertEqual(hashlib.sha256(sub_file.read_bytes()).hexdigest(), before)

        rc, out, _ = self._run_cli(["sub-remove", "codex-pro", "--json"])
        self.assertEqual(rc, 0)
        self.assertTrue(json.loads(out)["ok"])

    def test_sub_apply_switches_pi_provider_and_refuses_unconfigured(self) -> None:
        rc, out, err = self._run_cli(
            ["sub-apply", "opencode-go", "pi", "--model", "deepseek-v4-pro", "--json"]
        )
        self.assertEqual(rc, 0, err)
        res = json.loads(out)
        self.assertTrue(res["ok"])
        pi_settings = json.loads((self.home / ".pi" / "agent" / "settings.json").read_text(encoding="utf-8"))
        self.assertEqual(pi_settings["defaultProvider"], "opencode-go")
        self.assertEqual(pi_settings["defaultModel"], "deepseek-v4-pro")
        self.assertEqual(pi_settings["lastChangelogVersion"], "1.6.0")

        # Unconfigured subscription on OpenCode (claude/anthropic not in opencode auth list)
        oc_path = self.home / ".config" / "opencode" / "opencode.json"
        before_oc = oc_path.read_bytes()
        rc, out, _ = self._run_cli(["sub-apply", "claude", "opencode", "--json"])
        self.assertNotEqual(rc, 0)
        self.assertFalse(json.loads(out)["ok"])
        self.assertEqual(oc_path.read_bytes(), before_oc)

    def test_codex_default_catalog_apply_toggle_and_migration(self) -> None:
        rc, out, err = self._run_cli(["subs", "--json"])
        self.assertEqual(rc, 0, err)
        subs = {s["id"]: s for s in json.loads(out)["subscriptions"]}
        self.assertEqual(subs["codex"]["name"], "Codex")
        self.assertEqual(subs["codex"]["plan"], "OpenAI Codex")
        self.assertEqual(subs["codex"]["enabled_harnesses"], ["codex"])
        self.assertEqual(subs["codex"]["compatible_harnesses"], ["codex", "pi", "opencode", "hermes"])

        rc, out, err = self._run_cli(["sub-apply", "codex", "codex", "--model", "gpt-5.4", "--json"])
        self.assertEqual(rc, 0, err)
        res = json.loads(out)
        self.assertTrue(res["ok"])
        self.assertEqual(res["provider"], "codex")
        self.assertEqual(res["model"], "gpt-5.4")
        cfg = (self.home / ".codex" / "config.toml").read_text(encoding="utf-8")
        self.assertTrue(cfg.startswith('model = "gpt-5.4"\n'))
        self.assertIn("[tui]\ntheme = \"dark\"", cfg)

        rc, out, err = self._run_cli(["sub-apply", "codex", "codex", "--json"])
        self.assertEqual(rc, 0, err)
        self.assertEqual(json.loads(out)["provider"], "codex")

        rc, out, err = self._run_cli(["sub-toggle", "codex", "pi", "--on", "--json"])
        self.assertEqual(rc, 0, err)
        self.assertTrue(json.loads(out)["enabled"])
        rc, out, err = self._run_cli(["sub-toggle", "codex", "pi", "--off", "--json"])
        self.assertEqual(rc, 0, err)
        self.assertFalse(json.loads(out)["enabled"])

        self.vault.mkdir(parents=True, exist_ok=True)
        os.chmod(self.vault, 0o700)
        catalog = self.vault / "subscriptions.json"
        catalog.write_text(
            json.dumps({
                "version": 1,
                "subscriptions": [
                    {
                        "id": "my-custom",
                        "name": "My Custom",
                        "brand": "custom",
                        "plan": "Custom",
                        "compatible_harnesses": ["pi"],
                        "enabled_harnesses": ["pi"],
                        "provider_map": {"pi": ["my-custom"]},
                        "default_models": {},
                        "profile_map": {},
                    }
                ],
                "dismissed": ["gemini"],
            }),
            encoding="utf-8",
        )
        os.chmod(catalog, 0o600)
        rc, out, err = self._run_cli(["subs", "--json"])
        self.assertEqual(rc, 0, err)
        ids = [s["id"] for s in json.loads(out)["subscriptions"]]
        self.assertIn("my-custom", ids)
        self.assertIn("claude", ids)
        self.assertIn("opencode-go", ids)
        self.assertIn("codex", ids)
        self.assertNotIn("gemini", ids)
        rc, out, err = self._run_cli(["sub-remove", "claude", "--json"])
        self.assertEqual(rc, 0, err)
        rc, out, err = self._run_cli(["subs", "--json"])
        self.assertEqual(rc, 0, err)
        ids_after = [s["id"] for s in json.loads(out)["subscriptions"]]
        self.assertNotIn("claude", ids_after)
        self.assertIn("codex", ids_after)

    def test_model_updates_claude_pi_opencode_hermes_and_rejects_agy_and_invalid(self) -> None:
        # Claude
        rc, out, err = self._run_cli(["model", "claude", "claude-opus-4-6", "--json"])
        self.assertEqual(rc, 0, err)
        c_cfg = json.loads((self.home / ".claude" / "settings.json").read_text(encoding="utf-8"))
        self.assertEqual(c_cfg["model"], "claude-opus-4-6")
        self.assertEqual(c_cfg["theme"], "dark")
        self.assertTrue(c_cfg["enabledPlugins"]["engram"])

        # Pi
        rc, out, err = self._run_cli(["model", "pi", "gemini-4-neon-high", "--provider", "antigravity", "--json"])
        self.assertEqual(rc, 0, err)
        p_cfg = json.loads((self.home / ".pi" / "agent" / "settings.json").read_text(encoding="utf-8"))
        self.assertEqual(p_cfg["defaultProvider"], "antigravity")
        self.assertEqual(p_cfg["defaultModel"], "gemini-4-neon-high")

        # OpenCode
        rc, out, err = self._run_cli(["model", "opencode", "deepseek-v4-pro", "--provider", "opencode-go", "--json"])
        self.assertEqual(rc, 0, err)
        o_cfg = json.loads((self.home / ".config" / "opencode" / "opencode.json").read_text(encoding="utf-8"))
        self.assertEqual(o_cfg["model"], "opencode-go/deepseek-v4-pro")
        self.assertEqual(o_cfg["$schema"], "https://opencode.ai/config.json")

        # Hermes (preserves comments, duplicate cli key, and unrelated api_key without leaking)
        rc, out, err = self._run_cli(["model", "hermes", "deepseek-v4-pro", "--provider", "opencode-go", "--json"])
        self.assertEqual(rc, 0, err)
        self.assertNotIn("hermes-secret-never-leak", out)
        h_text = (self.home / ".hermes" / "config.yaml").read_text(encoding="utf-8")
        self.assertIn("# Top comment", h_text)
        self.assertIn("# Default model comment", h_text)
        self.assertIn('default: "deepseek-v4-pro"', h_text)
        self.assertIn('provider: "opencode-go"', h_text)
        self.assertIn("duplicate_key_kept: true", h_text)
        self.assertIn("hermes-secret-never-leak", h_text)

        # agy model change refused cleanly
        rc, out, _ = self._run_cli(["model", "agy", "gemini-2.5-pro", "--json"])
        self.assertNotEqual(rc, 0)
        self.assertFalse(json.loads(out)["ok"])

        # Invalid model rejected without mutating file
        before_claude = (self.home / ".claude" / "settings.json").read_bytes()
        rc, out, _ = self._run_cli(["model", "claude", "bad\nmodel", "--json"])
        self.assertNotEqual(rc, 0)
        self.assertEqual((self.home / ".claude" / "settings.json").read_bytes(), before_claude)

    def test_hermes_and_subscriptions_reject_symlinks(self) -> None:
        # Symlinked subscriptions.json refused
        self.vault.mkdir(parents=True, exist_ok=True)
        os.chmod(self.vault, 0o700)
        target = self.root / "outside.json"
        target.write_text("{}", encoding="utf-8")
        (self.vault / "subscriptions.json").symlink_to(target)
        rc, out, _ = self._run_cli(["sub-toggle", "claude", "pi", "--on", "--json"])
        self.assertNotEqual(rc, 0)
        self.assertFalse(json.loads(out)["ok"])
        self.assertEqual(target.read_text(encoding="utf-8"), "{}")
        (self.vault / "subscriptions.json").unlink()

        # Symlinked hermes config.yaml refused
        ext_yaml = self.root / "outside.yaml"
        ext_yaml.write_text("model:\n  default: \"orig\"\n", encoding="utf-8")
        h_cfg = self.home / ".hermes" / "config.yaml"
        h_cfg.unlink()
        h_cfg.symlink_to(ext_yaml)
        rc, out, _ = self._run_cli(["model", "hermes", "new-model", "--json"])
        self.assertNotEqual(rc, 0)
        self.assertIn("orig", ext_yaml.read_text(encoding="utf-8"))

        # Symlinked claude, pi, and opencode configs refused
        for cfg_path, harness in (
            (self.home / ".claude" / "settings.json", "claude"),
            (self.home / ".pi" / "agent" / "settings.json", "pi"),
            (self.home / ".config" / "opencode" / "opencode.json", "opencode"),
        ):
            ext = self.root / f"outside-{harness}.json"
            ext.write_text('{"keep": true}\n', encoding="utf-8")
            cfg_path.unlink()
            cfg_path.symlink_to(ext)
            rc, out, _ = self._run_cli(["model", harness, "some-model", "--json"])
            self.assertNotEqual(rc, 0)
            self.assertFalse(json.loads(out)["ok"])
            self.assertEqual(ext.read_text(encoding="utf-8"), '{"keep": true}\n')

    def test_hermes_nested_yaml_subkeys_preserved(self) -> None:
        h_cfg = self.home / ".hermes" / "config.yaml"
        h_cfg.write_text(
            "model:\n"
            "  default: \"old-model\"\n"
            "  fallback:\n"
            "    provider: \"keep-nested-provider\"\n"
            "    default: \"keep-nested-default\"\n"
            "  provider: \"opencode-go\"\n",
            encoding="utf-8",
        )
        rc, out, err = self._run_cli(["model", "hermes", "new-model", "--provider", "google", "--json"])
        self.assertEqual(rc, 0, err)
        rendered = h_cfg.read_text(encoding="utf-8")
        self.assertIn('  default: "new-model"', rendered)
        self.assertIn('  provider: "google"', rendered)
        self.assertIn('    provider: "keep-nested-provider"', rendered)
        self.assertIn('    default: "keep-nested-default"', rendered)

    # S7 (B1): Auto-seed detected custom providers into the subscriptions catalog and allow toggle/remove
    def test_s7_detected_custom_provider_is_seeded_into_catalog(self) -> None:
        pi_dir = self.home / ".pi" / "agent"
        (pi_dir / "settings.json").write_text(
            json.dumps({"defaultProvider": "openrouter", "defaultModel": "or-model-1"}) + "\n",
            encoding="utf-8",
        )
        (pi_dir / "models-store.json").write_text(
            json.dumps({"openrouter": {"models": [{"id": "or-model-1", "name": "OR Model 1"}]}}) + "\n",
            encoding="utf-8",
        )
        rc, out, err = self._run_cli(["subs", "--json"])
        self.assertEqual(rc, 0, err)
        subs = {s["id"]: s for s in json.loads(out)["subscriptions"]}
        self.assertIn("openrouter", subs)
        or_sub = subs["openrouter"]
        self.assertEqual(or_sub["brand"], "custom")
        self.assertIn("pi", or_sub["detected_harnesses"])
        self.assertIn("pi", or_sub["enabled_harnesses"])
        self.assertIn("pi", or_sub["active_harnesses"])
        self.assertNotIn("pi-super-secret-token-xyz", out)

        # Toggling and removing a detected custom provider works and dismissal sticks
        rc, out, err = self._run_cli(["sub-toggle", "openrouter", "pi", "--off", "--json"])
        self.assertEqual(rc, 0, err)
        self.assertFalse(json.loads(out)["enabled"])
        rc, out, err = self._run_cli(["sub-remove", "openrouter", "--json"])
        self.assertEqual(rc, 0, err)
        rc, out, err = self._run_cli(["subs", "--json"])
        self.assertEqual(rc, 0, err)
        self.assertNotIn("openrouter", {s["id"] for s in json.loads(out)["subscriptions"]})

    # S8 (B2): Hermes YAML surgical edit preserves inline comments on edited lines
    def test_s8_hermes_patch_preserves_inline_comments(self) -> None:
        h_cfg = self.home / ".hermes" / "config.yaml"
        h_cfg.write_text(
            "model:\n"
            "  default: \"old-model\"   # keep me inline\n"
            "  provider: \"opencode-go\"  # keep provider note\n"
            "  params:\n"
            "    temperature: 0.7\n"
            "  api_key: \"hermes-inline-secret-never-leak\"\n",
            encoding="utf-8",
        )
        rc, out, err = self._run_cli(["model", "hermes", "new-model", "--provider", "google", "--json"])
        self.assertEqual(rc, 0, err)
        self.assertNotIn("hermes-inline-secret-never-leak", out)
        rendered = h_cfg.read_text(encoding="utf-8")
        self.assertIn('  default: "new-model"   # keep me inline', rendered)
        self.assertIn('  provider: "google"  # keep provider note', rendered)
        self.assertIn("    temperature: 0.7", rendered)
        self.assertIn('  api_key: "hermes-inline-secret-never-leak"', rendered)

    # Durable S7 (B1) verifier probe: custom provider seeding in status, sticky dismissal, and boundary keys
    def test_s7_seeded_custom_provider_in_status_and_dismissal_sticks(self) -> None:
        pi_dir = self.home / ".pi" / "agent"
        (pi_dir / "settings.json").write_text(
            json.dumps({"defaultProvider": "openrouter", "defaultModel": "or-model-1"}) + "\n",
            encoding="utf-8",
        )
        (pi_dir / "models-store.json").write_text(
            json.dumps(
                {
                    "openrouter": {"models": [{"id": "or-model-1", "name": "OR Model 1"}]},
                    "bad provider/x": {"models": [{"id": "x", "name": "Bad"}]},
                    "": {"models": [{"id": "empty", "name": "Empty"}]},
                }
            )
            + "\n",
            encoding="utf-8",
        )
        (pi_dir / "auth.json").write_text(
            json.dumps({"openrouter": {"key": "zz-placeholder-or-credential"}}),
            encoding="utf-8",
        )

        rc, out, err = self._run_cli(["status", "--json"])
        self.assertEqual(rc, 0, err)
        self.assertNotIn("zz-placeholder-or-credential", out)
        data = json.loads(out)
        self.assertTrue(data["ok"])
        subs = {s["id"]: s for s in data["subscriptions"]}
        self.assertIn("openrouter", subs)
        self.assertNotIn("bad provider/x", subs)
        self.assertNotIn("", subs)
        or_sub = subs["openrouter"]
        self.assertEqual(or_sub["brand"], "custom")
        self.assertEqual(or_sub["detected_harnesses"], ["pi"])
        self.assertEqual(or_sub["active_harnesses"], ["pi"])

        rc, out, err = self._run_cli(["sub-toggle", "openrouter", "pi", "--off", "--json"])
        self.assertEqual(rc, 0, err)
        self.assertFalse(json.loads(out)["enabled"])
        rc, out, err = self._run_cli(["sub-toggle", "openrouter", "pi", "--on", "--json"])
        self.assertEqual(rc, 0, err)
        self.assertTrue(json.loads(out)["enabled"])

        rc, out, err = self._run_cli(["sub-remove", "openrouter", "--json"])
        self.assertEqual(rc, 0, err)

        for _ in range(2):
            rc, out, err = self._run_cli(["subs", "--json"])
            self.assertEqual(rc, 0, err)
            self.assertNotIn("zz-placeholder-or-credential", out)
            self.assertNotIn("openrouter", {s["id"] for s in json.loads(out)["subscriptions"]})

        sub_file = self.vault / "subscriptions.json"
        self.assertEqual(stat.S_IMODE(os.lstat(sub_file).st_mode), 0o600)
        raw_catalog = json.loads(sub_file.read_text(encoding="utf-8"))
        self.assertEqual(raw_catalog.get("dismissed"), ["openrouter"])

        # Post-dismissal toggle refuses cleanly instead of silently re-seeding
        rc, out, _ = self._run_cli(["sub-toggle", "openrouter", "pi", "--on", "--json"])
        self.assertNotEqual(rc, 0)
        self.assertFalse(json.loads(out)["ok"])

        # Explicit sub-add clears dismissal
        rc, out, err = self._run_cli(
            ["sub-add", "openrouter", "--name", "OpenRouter", "--harnesses", "pi", "--json"]
        )
        self.assertEqual(rc, 0, err)
        raw_catalog = json.loads(sub_file.read_text(encoding="utf-8"))
        self.assertNotIn("openrouter", raw_catalog.get("dismissed", []))

    # Durable S8 (B2) verifier probe: quoted hashes, escaped quotes, nested comments, and repeated edits
    def test_s8_hermes_inline_comment_not_confused_by_quoted_hash(self) -> None:
        h_cfg = self.home / ".hermes" / "config.yaml"
        h_cfg.write_text(
            "# Top comment\n"
            "cli:\n"
            "  color: true\n"
            "model:\n"
            "  default: \"model#1\"   # note A\n"
            "  provider: 'prov#2'  # note B\n"
            "  base_url: \"https://example.invalid/v1\"  # keep base\n"
            "  params:\n"
            "    temperature: 0.7  # nested comment\n"
            "  api_key: \"zz-placeholder-hermes-val\"\n"
            "cli:\n"
            "  duplicate_key_kept: true\n",
            encoding="utf-8",
        )
        os.chmod(h_cfg, 0o600)

        rc, out, err = self._run_cli(["model", "hermes", "newmodel", "--provider", "google", "--json"])
        self.assertEqual(rc, 0, err)
        self.assertNotIn("zz-placeholder-hermes-val", out)
        expected = (
            "# Top comment\n"
            "cli:\n"
            "  color: true\n"
            "model:\n"
            "  default: \"newmodel\"   # note A\n"
            "  provider: \"google\"  # note B\n"
            "  base_url: \"https://example.invalid/v1\"  # keep base\n"
            "  params:\n"
            "    temperature: 0.7  # nested comment\n"
            "  api_key: \"zz-placeholder-hermes-val\"\n"
            "cli:\n"
            "  duplicate_key_kept: true\n"
        )
        self.assertEqual(h_cfg.read_text(encoding="utf-8"), expected)
        self.assertEqual(stat.S_IMODE(os.lstat(h_cfg).st_mode), 0o600)
        self.assertTrue(any((self.vault / "backups" / "hermes").iterdir()))

        # Second consecutive patch preserves inline comments as well
        rc, out, err = self._run_cli(["model", "hermes", "m5b", "--provider", "opencode-go", "--json"])
        self.assertEqual(rc, 0, err)
        self.assertIn('  default: "m5b"   # note A', h_cfg.read_text(encoding="utf-8"))
        self.assertIn('  provider: "opencode-go"  # note B', h_cfg.read_text(encoding="utf-8"))

    # Durable S8 (B2) verifier probe: no trailing space without comment, tight comment & provider insert
    def test_s8_hermes_comment_spacing_preserved(self) -> None:
        h_cfg = self.home / ".hermes" / "config.yaml"
        h_cfg.write_text(
            'model:\n  default: "a' + chr(92) + '"b # x"# tight\n',
            encoding="utf-8",
        )
        rc, out, err = self._run_cli(["model", "hermes", "m2", "--provider", "google", "--json"])
        self.assertEqual(rc, 0, err)
        self.assertEqual(
            h_cfg.read_text(encoding="utf-8"),
            'model:\n  default: "m2"# tight\n  provider: "google"\n',
        )

        # Plain line without comment must not gain trailing whitespace
        h_cfg.write_text('model:\n  default: "old"\n', encoding="utf-8")
        rc, out, err = self._run_cli(["model", "hermes", "m3", "--json"])
        self.assertEqual(rc, 0, err)
        self.assertEqual(h_cfg.read_text(encoding="utf-8"), 'model:\n  default: "m3"\n')


if __name__ == "__main__":
    unittest.main()
