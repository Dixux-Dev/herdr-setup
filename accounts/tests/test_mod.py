import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MOD_DIR = ROOT / "mod"


class TestHerdrMod(unittest.TestCase):
    def test_mod_json_manifest_supports_docked_panel_and_overlay(self):
        manifest_path = MOD_DIR / "mod.json"
        self.assertTrue(manifest_path.exists(), "mod/mod.json must exist")
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        self.assertEqual(manifest.get("place"), "right")
        self.assertGreaterEqual(manifest.get("size", 0), 280)
        self.assertTrue(manifest.get("focusable"))
        self.assertIn("overlay", manifest)
        self.assertEqual(manifest["overlay"].get("kind"), "popup")

    def test_main_js_has_required_guards_and_actions(self):
        src = (MOD_DIR / "main.js").read_text(encoding="utf-8")
        self.assertIn("checking()", src)
        self.assertIn("herdr-accounts", src)
        self.assertIn("closeOverlay", src)
        self.assertIn("layout.hide", src)

    def test_cli_timeout_guard_uses_timer_race(self):
        src = (MOD_DIR / "main.js").read_text(encoding="utf-8")
        self.assertIn("const CLI_TIMEOUT_MS = 20000;", src)
        self.assertIn("Command timed out", src)
        self.assertIn("Promise.race", src)
        self.assertIn("timer.after(CLI_TIMEOUT_MS", src)
        self.assertIn(".cancel()", src)
        self.assertNotIn("setTimeout(", src)

    def test_herdr_app_check_passes(self):
        herdr_app = shutil.which("herdr-app")
        if not herdr_app:
            self.skipTest("herdr-app binary not installed")
        proc = subprocess.run(
            [herdr_app, "check", str(MOD_DIR)],
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, f"herdr-app check failed:\n{proc.stdout}\n{proc.stderr}")
        self.assertNotIn("stranded script tasks", proc.stderr)

    def test_s5_mod_notify_object_and_key_scroll_contracts(self):
        src = (MOD_DIR / "main.js").read_text(encoding="utf-8")
        self.assertNotIn('notify("Accounts",', src, "herdr notify() takes an object {title, body, level}")
        self.assertIn("notify({", src)
        self.assertIn('k === "escape"', src)
        self.assertIn("overflow_y_scrollbar", src)

    def test_s5_docked_panel_and_remote_machine_contracts(self):
        src = (MOD_DIR / "main.js").read_text(encoding="utf-8")
        self.assertIn("panes", src, "mod must read panes() for active location/cwd")
        self.assertIn("nextCommand", src, "focusable docked mod must handle nextCommand() focus")
        self.assertIn("layout.hide", src, "docked panel close action must run layout.hide")
        self.assertIn("accounts-panel", src, "docked panel must target accounts-panel node id")
        self.assertIn("size_full()", src, "docked panel must fill its layout block with size_full()")
        self.assertRegex(src, r"\{\s*on\b", "exec must forward { on } for remote herdr-core machines")
        self.assertIn("render(cx)", src, "render(cx) must detect space/machine changes and refresh")
        self.assertNotIn("f?.folder", src, "focused() exposes cwd, not folder")

    def test_s5_machine_switch_refresh_in_render_passes_herdr_check(self):
        herdr_app = shutil.which("herdr-app")
        if not herdr_app:
            self.skipTest("herdr-app binary not installed")
        src = (MOD_DIR / "main.js").read_text(encoding="utf-8")
        manifest = (MOD_DIR / "mod.json").read_text(encoding="utf-8")
        with tempfile.TemporaryDirectory() as td:
            probe_dir = Path(td)
            (probe_dir / "mod.json").write_text(manifest, encoding="utf-8")
            patched = (
                src.replace(
                    "this.targetMachine = checking() ? null : activeLocation().on;",
                    'this.targetMachine = "previous-remote-host";',
                    1,
                )
                .replace("if (!checking()) {", "if (true) {", 1)
                .replace("if (checking()) return;\n    const on = targetOn ?? null;", "const on = targetOn ?? null;", 1)
                .replace(
                    "async runCli(args, targetOn = this.targetMachine) {",
                    "async runCli(args, targetOn = this.targetMachine) { return { ok: true, data: { harnesses: [] }, error: null };",
                    1,
                )
            )
            (probe_dir / "main.js").write_text(patched, encoding="utf-8")
            proc = subprocess.run(
                [herdr_app, "check", str(probe_dir)],
                capture_output=True,
                text=True,
                timeout=20,
                check=False,
            )
            self.assertEqual(
                proc.returncode,
                0,
                f"machine-switch refresh in render() failed gpui-shell check:\n{proc.stdout}\n{proc.stderr}",
            )
            self.assertNotIn("stranded script tasks", proc.stderr)

    def test_s5_next_command_awaited_in_init_not_called_in_render(self):
        src = (MOD_DIR / "main.js").read_text(encoding="utf-8")
        self.assertRegex(src, r"await\s+nextCommand\s*\(\s*\)", "nextCommand() must be awaited in an async loop")
        render_src = src[src.index("render(") :]
        self.assertNotIn("nextCommand(", render_src, "render() must not call nextCommand() synchronously")

    def test_s9_aesthetic_logos_tabs_and_model_picker_contracts(self):
        src = (MOD_DIR / "main.js").read_text(encoding="utf-8")
        self.assertIn("svg", src, "mod must import svg() from gpui-kit for monochrome brand logos")
        self.assertIn("image", src, "mod must import image() from gpui-kit for full-color brand logos")
        for logo in (
            "icons/claude.svg",
            "icons/gemini.svg",
            "icons/opencode.svg",
            "icons/pi.svg",
            "icons/hermes.svg",
            "icons/antigravity.svg",
            "icons/dsh-tui.svg",
            "icons/codex.svg",
        ):
            self.assertIn(logo, src, f"mod must reference official logo {logo}")
        for cli_verb in ("sub-toggle", "sub-apply", "sub-add", "sub-remove", "model"):
            self.assertIn(cli_verb, src, f"mod must wire CLI action '{cli_verb}'")
        self.assertIn("Configure", src)
        self.assertIn('codex: { label: "Codex"', src)
        self.assertIn('KNOWN_HARNESSES = ["claude", "pi", "opencode", "hermes", "agy", "dsh", "codex"]', src)
        self.assertIn("expandedSubs", src)

    def test_s9_populated_views_pass_herdr_check(self):
        herdr_app = shutil.which("herdr-app")
        if not herdr_app:
            self.skipTest("herdr-app binary not installed")
        src = (MOD_DIR / "main.js").read_text(encoding="utf-8")
        manifest = (MOD_DIR / "mod.json").read_text(encoding="utf-8")
        sample_harnesses = json.dumps([
            {
                "harness": "claude",
                "display_name": "Claude Code",
                "installed": True,
                "active_profile": "work",
                "default_provider": "anthropic",
                "default_model": "claude-opus-4-6",
                "capabilities": {"model_config": True},
                "available_models": [
                    {"id": "claude-opus-4-6", "provider": "anthropic", "label": "Claude Opus 4.6"},
                    {"id": "claude-sonnet-4-6", "provider": "anthropic", "label": "Claude Sonnet 4.6"},
                ],
                "profiles": [
                    {
                        "name": "work",
                        "active": True,
                        "source": "vault",
                        "label": "work",
                        "detail": "work@example.com",
                        "can_global_switch": True,
                        "can_isolated_launch": True,
                    }
                ],
                "warnings": [],
            },
            {
                "harness": "pi",
                "display_name": "Pi",
                "installed": True,
                "active_profile": None,
                "default_provider": "antigravity",
                "default_model": "gemini-pro",
                "capabilities": {"model_config": True},
                "available_models": [
                    {"id": "gemini-pro", "provider": "antigravity", "label": "Gemini Pro"},
                ],
                "profiles": [],
                "warnings": [],
            },
        ])
        sample_subs = json.dumps([
            {
                "id": "claude",
                "name": "Claude",
                "brand": "claude",
                "plan": "Anthropic Claude",
                "icon": "icons/claude.svg",
                "icon_tint": False,
                "accent": "#D97757",
                "compatible_harnesses": ["claude", "pi", "opencode", "hermes"],
                "enabled_harnesses": ["claude", "pi"],
                "detected_harnesses": ["claude"],
                "active_harnesses": ["claude"],
                "harnesses": {
                    "claude": {"harness": "claude", "installed": True, "compatible": True, "enabled": True, "detected": True, "active": True, "current_model": "claude-opus-4-6", "login_hint": "Run claude"},
                    "pi": {"harness": "pi", "installed": True, "compatible": True, "enabled": True, "detected": False, "active": False, "current_model": None, "login_hint": "Run pi"},
                    "opencode": {"harness": "opencode", "installed": True, "compatible": True, "enabled": False, "detected": False, "active": False, "current_model": None, "login_hint": "Run opencode"},
                    "hermes": {"harness": "hermes", "installed": True, "compatible": True, "enabled": False, "detected": False, "active": False, "current_model": None, "login_hint": "Run hermes"},
                },
            },
            {
                "id": "gemini",
                "name": "Gemini",
                "brand": "gemini",
                "plan": "Google Gemini / Antigravity",
                "icon": "icons/gemini.svg",
                "icon_tint": True,
                "accent": "#4285F4",
                "compatible_harnesses": ["agy", "pi", "opencode", "hermes"],
                "enabled_harnesses": ["agy", "pi"],
                "detected_harnesses": ["agy", "pi"],
                "active_harnesses": ["pi"],
                "harnesses": {
                    "agy": {"harness": "agy", "installed": True, "compatible": True, "enabled": True, "detected": True, "active": False, "current_model": None, "login_hint": "Run agy"},
                    "pi": {"harness": "pi", "installed": True, "compatible": True, "enabled": True, "detected": True, "active": True, "current_model": "gemini-pro", "login_hint": "Run pi"},
                },
            },
            {
                "id": "opencode-go",
                "name": "OpenCode Go",
                "brand": "opencode",
                "plan": "OpenCode Go",
                "icon": "icons/opencode.svg",
                "icon_tint": True,
                "accent": "#38BDF8",
                "compatible_harnesses": ["opencode", "hermes", "pi"],
                "enabled_harnesses": ["opencode", "hermes"],
                "detected_harnesses": ["opencode"],
                "active_harnesses": ["opencode"],
                "harnesses": {
                    "opencode": {"harness": "opencode", "installed": True, "compatible": True, "enabled": True, "detected": True, "active": True, "current_model": "opencode-go/deepseek-v4.1-flash", "login_hint": "Run opencode"},
                    "hermes": {"harness": "hermes", "installed": True, "compatible": True, "enabled": True, "detected": False, "active": False, "current_model": None, "login_hint": "Run hermes"},
                },
            },
        ])
        self.assertIn("this.subscriptions = [];", src)
        self.assertIn("this.expandedSubs = new Set();", src)
        self.assertIn("this.modelPickerHarness = null;", src)
        self.assertIn("this.modelPickerSubId = null;", src)
        variants = (
            ("compact", "new Set()", "null", "null"),
            ("configure-and-picker", 'new Set(["claude"])', '"claude"', '"claude"'),
        )
        for label, expanded_expr, picker_harness, picker_sub in variants:
            with tempfile.TemporaryDirectory() as td:
                probe_dir = Path(td)
                (probe_dir / "mod.json").write_text(manifest, encoding="utf-8")
                patched = (
                    src.replace("this.harnesses = [];", f"this.harnesses = {sample_harnesses};", 1)
                    .replace("this.subscriptions = [];", f"this.subscriptions = {sample_subs};", 1)
                    .replace("this.expandedSubs = new Set();", f"this.expandedSubs = {expanded_expr};", 1)
                    .replace("this.modelPickerHarness = null;", f"this.modelPickerHarness = {picker_harness};", 1)
                    .replace("this.modelPickerSubId = null;", f"this.modelPickerSubId = {picker_sub};", 1)
                )
                (probe_dir / "main.js").write_text(patched, encoding="utf-8")
                proc = subprocess.run(
                    [herdr_app, "check", str(probe_dir)],
                    capture_output=True,
                    text=True,
                    timeout=20,
                    check=False,
                )
                self.assertEqual(
                    proc.returncode,
                    0,
                    f"populated {label} view failed herdr-app check:\n{proc.stdout}\n{proc.stderr}",
                )
                self.assertNotIn("stranded script tasks", proc.stderr)

    def test_unslop_craft_contracts(self):
        src = (MOD_DIR / "main.js").read_text(encoding="utf-8")
        for forbidden in (
            "AVAILABLE IN HARNESSES",
            "DEFAULT MODEL",
            "SELECT DEFAULT MODEL",
            "rounded(99)",
            "text_size(9.5)",
            "text_size(10)",
            "text_size(10.5)",
            "Tap harness logos",
            "⌕",
        ):
            self.assertNotIn(forbidden, src, f"unslop regression: found '{forbidden}' in mod/main.js")
        for required in ("t.muted", "t.solid", "t.solid_foreground", "font_medium()"):
            self.assertIn(required, src, f"mod must use native Herdr token/weight '{required}'")

        herdr_app = shutil.which("herdr-app")
        if not herdr_app:
            return
        manifest = (MOD_DIR / "mod.json").read_text(encoding="utf-8")
        for create_mode in ("sub", "save"):
            with tempfile.TemporaryDirectory() as td:
                probe_dir = Path(td)
                (probe_dir / "mod.json").write_text(manifest, encoding="utf-8")
                patched = (
                    src.replace("this.showCreate = false;", "this.showCreate = true;", 1)
                    .replace('this.createMode = "save";', f'this.createMode = "{create_mode}";', 1)
                )
                (probe_dir / "main.js").write_text(patched, encoding="utf-8")
                proc = subprocess.run(
                    [herdr_app, "check", str(probe_dir)],
                    capture_output=True,
                    text=True,
                    timeout=20,
                    check=False,
                )
                self.assertEqual(
                    proc.returncode,
                    0,
                    f"create drawer ({create_mode}) failed herdr-app check:\n{proc.stdout}\n{proc.stderr}",
                )
                self.assertNotIn("stranded script tasks", proc.stderr)


if __name__ == "__main__":
    unittest.main()
