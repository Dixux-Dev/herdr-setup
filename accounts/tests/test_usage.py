"""Tests for subscription usage monitoring and OpenCode provider deduplication."""

from __future__ import annotations

import io
import json
import os
import stat
import tempfile
import time
import unittest
from contextlib import redirect_stdout
from pathlib import Path

from herdr_accounts.adapters.base import AdapterContext
from herdr_accounts.adapters.opencode import OpenCodeAdapter
from herdr_accounts.cli import main
from herdr_accounts.models import AccountProfile, AdapterCapabilities, HarnessStatus
from herdr_accounts.subscriptions import add_subscription, enrich_subscriptions
from herdr_accounts.usage import collect_subscription_usage


def make_stub_script(directory: Path, name: str, body: str) -> Path:
    p = directory / name
    p.write_text("#!/usr/bin/env python3\n" + body, encoding="utf-8")
    p.chmod(0o755)
    return p


class TestOpenCodeProviderDeduplication(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.vault = self.root / "vault"
        self.bin_dir = self.root / "bin"
        self.bin_dir.mkdir(parents=True)
        (self.home / ".config" / "opencode").mkdir(parents=True)
        (self.home / ".config" / "opencode" / "opencode.json").write_text(
            json.dumps({"model": "opencode-go/deepseek-v4.1-flash", "provider": {"custom-local": {"models": {"m1": {}}}}}),
            encoding="utf-8",
        )
        self.stub = make_stub_script(
            self.bin_dir,
            "opencode",
            """import json, sys
args = sys.argv[1:]
if args[:3] == ['auth', 'list', '--format']:
    print(json.dumps([
        {'id': 'opencode-go', 'name': 'OpenCode Go', 'connections': [
            {'id': 'c1', 'label': 'OpenCode Go', 'method': 'key', 'type': 'credential'}
        ]}
    ]))
    sys.exit(0)
if args == ['models']:
    print('opencode/big-pickle')
    print('opencode-go/deepseek-v4.1-flash')
    sys.exit(0)
sys.exit(1)
""",
        )
        self.ctx = AdapterContext(home=self.home, vault_root=self.vault)
        self.adapter = OpenCodeAdapter(self.ctx, binary=str(self.stub))

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_opencode_models_builtin_prefix_does_not_leak_into_configured_providers(self):
        st = self.adapter.status()
        # Built-in opencode/... model remains selectable in available_models
        model_ids = [m["id"] for m in st.available_models]
        self.assertIn("opencode/big-pickle", model_ids)
        self.assertIn("opencode-go/deepseek-v4.1-flash", model_ids)
        # Bare 'opencode' must NOT leak into configured_providers
        self.assertNotIn("opencode", st.configured_providers)
        self.assertIn("opencode-go", st.configured_providers)
        self.assertIn("custom-local", st.configured_providers)

        subs = enrich_subscriptions(self.ctx, [st], include_usage=False)
        sub_ids = [s["id"] for s in subs]
        self.assertIn("opencode-go", sub_ids)
        self.assertIn("custom-local", sub_ids)
        self.assertNotIn("opencode", sub_ids)


class TestSubscriptionUsageCollectors(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.vault = self.root / "vault"
        self.bin_dir = self.root / "bin"
        self.bin_dir.mkdir(parents=True)
        self.ctx = AdapterContext(home=self.home, vault_root=self.vault)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _mk_status(self, harness: str, binary: str | None) -> HarnessStatus:
        return HarnessStatus(
            harness=harness,
            display_name=harness,
            installed=binary is not None,
            binary=binary,
            active_profile="default",
            profiles=[],
            capabilities=AdapterCapabilities(global_swap=True, isolated_launch=False),
            configured_providers=[harness],
        )

    def test_claude_sub_meter_reads_latest_store_and_flags_stale(self):
        store = self.home / ".claude" / "plugins" / "store"
        store.mkdir(parents=True)
        now_ms = int(time.time() * 1000)
        (store / "sub-meter_better-claude-old.json").write_text(
            json.dumps({"limits": [{"kind": "five_hour", "percentUsed": 99, "resetsAt": "2026-11-24T05:00:00Z"}], "at": now_ms - 7200_000}),
            encoding="utf-8",
        )
        (store / "sub-meter_better-claude-new.json").write_text(
            json.dumps({
                "limits": [
                    {"kind": "seven_day", "percentUsed": 16, "resetsAt": "2026-11-29T15:00:00.000Z"},
                    {"kind": "five_hour", "percentUsed": 7, "resetsAt": "2026-11-24T07:10:00.000Z"},
                ],
                "at": now_ms - 60_000,
            }),
            encoding="utf-8",
        )
        usage = collect_subscription_usage(self.ctx, [], refresh=True)
        cl = usage["claude"]
        self.assertTrue(cl["available"])
        self.assertEqual(cl["kind"], "quota")
        self.assertEqual(cl["source"], "claude-sub-meter")
        self.assertFalse(cl["stale"])
        self.assertEqual([w["id"] for w in cl["windows"]], ["5h", "week"])
        self.assertEqual(cl["windows"][0]["percent_used"], 7)
        self.assertEqual(cl["windows"][1]["percent_used"], 16)

    def test_gemini_agy_usage_converts_remaining_fraction_and_caches(self):
        counter = self.root / "agy_calls.txt"
        agy_stub = make_stub_script(
            self.bin_dir,
            "agy",
            f"""import json, sys
from pathlib import Path
c = Path({str(counter)!r})
n = int(c.read_text()) if c.exists() else 0
c.write_text(str(n + 1))
if sys.argv[1:] == ['-p', '/usage', '--output-format', 'json']:
    print(json.dumps({{
        'status': 'SUCCESS',
        'command': {{'name': 'usage', 'data': {{'groups': [
            {{'name': 'Gemini Models', 'buckets': [
                {{'id': 'gemini-weekly', 'window': 'weekly', 'remaining_fraction': 0.5857, 'reset_time': '2026-11-30T20:08:12Z'}},
                {{'id': 'gemini-5h', 'window': '5h', 'remaining_fraction': 0.35, 'reset_time': '2026-11-24T06:08:12Z'}},
            ]}},
            {{'name': 'Claude and GPT models', 'buckets': [
                {{'id': '3p-5h', 'window': '5h', 'remaining_fraction': 0.69, 'reset_time': '2026-11-24T05:20:45Z'}},
            ]}},
        ]}}}}
    }}))
    sys.exit(0)
sys.exit(1)
""",
        )
        statuses = [self._mk_status("agy", str(agy_stub))]
        usage = collect_subscription_usage(self.ctx, statuses, refresh=False)
        gm = usage["gemini"]
        self.assertTrue(gm["available"])
        self.assertEqual(gm["kind"], "quota")
        self.assertEqual(gm["source"], "agy-usage")
        self.assertEqual([w["id"] for w in gm["windows"]], ["5h", "week"])
        self.assertEqual(gm["windows"][0]["percent_used"], 65)
        self.assertEqual(gm["windows"][1]["percent_used"], 41)
        self.assertEqual(len(gm.get("groups", [])), 1)
        self.assertEqual(counter.read_text(), "1")

        # Second call within TTL hits cache without re-invoking agy
        usage2 = collect_subscription_usage(self.ctx, statuses, refresh=False)
        self.assertEqual(counter.read_text(), "1")
        self.assertEqual(usage2["gemini"]["windows"][0]["percent_used"], 65)

        # Cache file permissions are 0600
        cache_path = self.vault / "usage_cache.json"
        self.assertTrue(cache_path.exists())
        self.assertEqual(stat.S_IMODE(cache_path.stat().st_mode), 0o600)

        # Force refresh invokes agy again
        collect_subscription_usage(self.ctx, statuses, refresh=True)
        self.assertEqual(counter.read_text(), "2")

    def test_opencode_go_api_returns_rolling_weekly_monthly_quota_and_redacts_key(self):
        from http.server import BaseHTTPRequestHandler, HTTPServer
        import threading

        secret_key = 'sk-opencode-test-secret-999'
        seen_auth = []

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                seen_auth.append(self.headers.get('Authorization'))
                body = json.dumps({
                    'usage': {
                        'rolling': {'status': 'ok', 'percent': 12, 'resetsAt': '2026-11-24T08:41:15.000Z'},
                        'weekly': {'status': 'ok', 'percent': 34, 'resetsAt': '2026-11-30T00:00:00.000Z'},
                        'monthly': {'status': 'ok', 'percent': 61, 'resetsAt': '2026-12-08T18:48:39.000Z'},
                    }
                }).encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format, *args):
                pass

        srv = HTTPServer(('127.0.0.1', 0), Handler)
        port = srv.server_address[1]
        th = threading.Thread(target=srv.serve_forever, daemon=True)
        th.start()
        oc_stub = make_stub_script(
            self.bin_dir,
            'opencode',
            f"""import json, sys
if sys.argv[1:] == ['auth', 'export']:
    print(json.dumps([{{
        'id': 'cred_1',
        'integrationID': 'opencode-go',
        'label': 'OpenCode Go',
        'active': True,
        'value': {{'type': 'key', 'key': {secret_key!r}}},
    }}]))
    sys.exit(0)
sys.exit(1)
""",
        )
        old_url = os.environ.get('OPENCODE_GO_USAGE_URL')
        os.environ['OPENCODE_GO_USAGE_URL'] = f'http://127.0.0.1:{port}/zen/go/v1/usage'
        try:
            statuses = [self._mk_status('opencode', str(oc_stub))]
            usage = collect_subscription_usage(self.ctx, statuses, refresh=True)
            oc = usage['opencode-go']
            self.assertTrue(oc['available'])
            self.assertEqual(oc['kind'], 'quota')
            self.assertEqual(oc['source'], 'opencode-go-api')
            self.assertEqual([w['id'] for w in oc['windows']], ['5h', 'week', 'month'])
            self.assertEqual([w['percent_used'] for w in oc['windows']], [12, 34, 61])
            self.assertEqual(seen_auth, [f'Bearer {secret_key}'])
            # Secret must never appear in returned payload or cache file
            self.assertNotIn(secret_key, json.dumps(oc))
            cache_text = (self.vault / 'usage_cache.json').read_text(encoding='utf-8')
            self.assertNotIn(secret_key, cache_text)
        finally:
            srv.shutdown()
            srv.server_close()
            if old_url is None:
                os.environ.pop('OPENCODE_GO_USAGE_URL', None)
            else:
                os.environ['OPENCODE_GO_USAGE_URL'] = old_url

    def test_opencode_go_stats_filters_provider_and_exposes_metrics(self):
        oc_stub = make_stub_script(
            self.bin_dir,
            "opencode",
            """import json, sys
if sys.argv[1:] == ['stats', '--days', '7', '--models', '--json']:
    print(json.dumps({
        'sessions': 3,
        'prompts': 24,
        'steps': 195,
        'tokens': {'input': 900000, 'output': 60000, 'reasoning': 80000, 'cache': {'read': 18336128, 'write': 0}},
        'cost': 0,
        'models': [
            {
                'model': {'id': 'deepseek-v4.1-flash', 'providerID': 'opencode-go'},
                'steps': 195,
                'tokens': {'input': 734713, 'output': 52185, 'reasoning': 80273, 'cache': {'read': 18336128, 'write': 0}},
                'cost': 0,
            },
            {
                'model': {'id': 'other', 'providerID': 'modelis'},
                'steps': 10,
                'tokens': {'input': 165287, 'output': 7815, 'reasoning': 0, 'cache': {'read': 0, 'write': 0}},
                'cost': 1.2,
            },
        ],
    }))
    sys.exit(0)
sys.exit(1)
""",
        )
        statuses = [self._mk_status("opencode", str(oc_stub))]
        usage = collect_subscription_usage(self.ctx, statuses, refresh=True)
        oc = usage["opencode-go"]
        self.assertTrue(oc["available"])
        self.assertEqual(oc["kind"], "stats")
        self.assertEqual(oc["source"], "opencode-stats")
        self.assertEqual(oc["metrics"]["input_tokens"], 734713)
        self.assertEqual(oc["metrics"]["output_tokens"], 52185)
        self.assertEqual(oc["metrics"]["reasoning_tokens"], 80273)
        self.assertEqual(oc["metrics"]["cache_read_tokens"], 18336128)
        self.assertEqual(oc["metrics"]["prompts"], 24)
        self.assertEqual(oc["metrics"]["sessions"], 3)

    def test_cli_usage_command_returns_json(self):
        old_env = os.environ.get("HERDR_ACCOUNTS_HOME")
        old_no_live = os.environ.get("HERDR_ACCOUNTS_NO_LIVE_USAGE")
        os.environ["HERDR_ACCOUNTS_HOME"] = str(self.vault)
        os.environ["HERDR_ACCOUNTS_NO_LIVE_USAGE"] = "1"
        try:
            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = main(["usage", "--json"])
            self.assertEqual(rc, 0)
            payload = json.loads(buf.getvalue())
            self.assertTrue(payload["ok"])
            self.assertIn("usage", payload)
        finally:
            if old_env is None:
                os.environ.pop("HERDR_ACCOUNTS_HOME", None)
            else:
                os.environ["HERDR_ACCOUNTS_HOME"] = old_env
            if old_no_live is None:
                os.environ.pop("HERDR_ACCOUNTS_NO_LIVE_USAGE", None)
            else:
                os.environ["HERDR_ACCOUNTS_NO_LIVE_USAGE"] = old_no_live


class TestSubscriptionAccountLabel(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.home.mkdir(parents=True)
        self.vault = self.root / "vault"
        self.ctx = AdapterContext(home=self.home, vault_root=self.vault)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_auto_resolves_account_labels_for_claude_gemini_and_opencode(self):
        (self.home / ".claude.json").write_text(
            json.dumps({"oauthAccount": {"emailAddress": "dev@example.com", "displayName": "Dev"}}),
            encoding="utf-8",
        )
        statuses = [
            HarnessStatus(
                harness="claude",
                display_name="Claude Code",
                installed=True,
                binary="/bin/claude",
                active_profile="work",
                profiles=[
                    AccountProfile(
                        harness="claude",
                        name="work",
                        active=True,
                        source="vault",
                        label="dev@example.com",
                    )
                ],
                capabilities=AdapterCapabilities(global_swap=True, isolated_launch=True),
                default_provider="anthropic",
                configured_providers=["claude", "anthropic"],
            ),
            HarnessStatus(
                harness="agy",
                display_name="Antigravity",
                installed=True,
                binary="/bin/agy",
                active_profile="pro",
                profiles=[
                    AccountProfile(
                        harness="agy",
                        name="pro",
                        active=True,
                        source="native",
                        label="~/.gemini/antigravity-cli",
                    )
                ],
                capabilities=AdapterCapabilities(global_swap=True, isolated_launch=False),
                configured_providers=["antigravity", "gemini"],
            ),
            HarnessStatus(
                harness="opencode",
                display_name="OpenCode",
                installed=True,
                binary="/bin/opencode",
                active_profile="opencode-go:Work Go",
                profiles=[
                    AccountProfile(
                        harness="opencode",
                        name="opencode-go:Work Go",
                        active=True,
                        source="native",
                        label="OpenCode Go",
                        metadata={"target": "opencode-go", "credential": "cred_1", "label": "Work Go"},
                    )
                ],
                capabilities=AdapterCapabilities(global_swap=True, isolated_launch=True),
                default_provider="opencode-go",
                configured_providers=["opencode-go"],
            ),
        ]
        subs = {s["id"]: s for s in enrich_subscriptions(self.ctx, statuses, include_usage=False)}
        self.assertEqual(subs["claude"]["account"], "work · dev@example.com")
        self.assertEqual(subs["gemini"]["account"], "pro")
        self.assertEqual(subs["opencode-go"]["account"], "Work Go")

    def test_claude_falls_back_to_live_email_when_no_vault_profile(self):
        (self.home / ".claude.json").write_text(
            json.dumps({"oauthAccount": {"emailAddress": "solo@example.com"}}),
            encoding="utf-8",
        )
        statuses = [
            HarnessStatus(
                harness="claude",
                display_name="Claude Code",
                installed=True,
                binary="/bin/claude",
                active_profile=None,
                profiles=[],
                capabilities=AdapterCapabilities(global_swap=True, isolated_launch=True),
                default_provider="anthropic",
                configured_providers=["claude", "anthropic"],
            )
        ]
        subs = {s["id"]: s for s in enrich_subscriptions(self.ctx, statuses, include_usage=False)}
        self.assertEqual(subs["claude"]["account"], "solo@example.com")

    def test_explicit_account_label_via_add_subscription(self):
        res = add_subscription(
            self.ctx,
            "claude-work",
            name="Claude",
            brand="claude",
            plan="Max",
            account="work@acme.io",
        )
        self.assertTrue(res["ok"])
        self.assertEqual(res["subscription"]["account"], "work@acme.io")
        subs = {s["id"]: s for s in enrich_subscriptions(self.ctx, [], include_usage=False)}
        self.assertEqual(subs["claude-work"]["account"], "work@acme.io")


if __name__ == "__main__":
    unittest.main()
