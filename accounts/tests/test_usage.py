from __future__ import annotations

import io
import json
import os
import stat
import tempfile
import time
import unittest
import urllib.error
from unittest.mock import patch
from contextlib import redirect_stdout
from pathlib import Path

from herdr_accounts.adapters.base import AdapterContext
from herdr_accounts.adapters.opencode import OpenCodeAdapter
from herdr_accounts.cli import main
from herdr_accounts.models import AccountProfile, AdapterCapabilities, HarnessStatus
from herdr_accounts.subscriptions import add_subscription, enrich_subscriptions
from herdr_accounts.usage import (
    _collect_claude_oauth_usage,
    _collect_codex_oauth_usage,
    collect_all_usage,
    collect_subscription_usage,
)


def make_stub_script(directory: Path, name: str, body: str) -> Path:
    p = directory / name
    p.write_text("#!/usr/bin/env python3\n" + body, encoding="utf-8")
    p.chmod(0o755)
    return p


class FakeUrlResponse:
    def __init__(self, payload, status=200):
        self.status = status
        self._body = json.dumps(payload).encode("utf-8")

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False


def lower_headers(req):
    return {k.lower(): v for k, v in req.header_items()}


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
        model_ids = [m["id"] for m in st.available_models]
        self.assertIn("opencode/big-pickle", model_ids)
        self.assertIn("opencode-go/deepseek-v4.1-flash", model_ids)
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

    def test_codex_sessions_usage_parses_rate_limits_and_attaches(self):
        sessions = self.home / ".codex" / "sessions" / "2026" / "01"
        sessions.mkdir(parents=True)
        now = time.time()
        stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now))
        session_file = sessions / "session.jsonl"
        session_file.write_text(
            json.dumps({
                "timestamp": stamp,
                "payload": {"rate_limits": {"primary": {"used_percent": 90, "window_minutes": 300, "resets_at": 1760000000}}},
            }) + "\n"
            + json.dumps({
                "timestamp": stamp,
                "payload": {
                    "rate_limits": {
                        "primary": {"used_percent": 12, "window_minutes": 300, "resets_at": 1760000000},
                        "secondary": {"used_percent": 40, "window_minutes": 10080, "resets_at": "2026-12-01T00:00:00Z"},
                    }
                },
            })
            + "\n",
            encoding="utf-8",
        )
        outside = self.root / "outside.jsonl"
        outside.write_text(
            json.dumps({"payload": {"rate_limits": {"primary": {"used_percent": 99, "window_minutes": 300}}}}) + "\n",
            encoding="utf-8",
        )
        link = sessions / "linked.jsonl"
        link.symlink_to(outside)
        usage = collect_subscription_usage(self.ctx, [], refresh=True)
        codex = usage["codex"]
        self.assertTrue(codex["available"])
        self.assertEqual(codex["kind"], "quota")
        self.assertEqual(codex["source"], "codex-sessions")
        self.assertFalse(codex["stale"])
        self.assertEqual([w["id"] for w in codex["windows"]], ["5h", "week"])
        self.assertEqual([w["percent_used"] for w in codex["windows"]], [12, 40])
        self.assertEqual(codex["windows"][0]["resets_at"], "2025-10-09T08:53:20Z")
        self.assertEqual(codex["windows"][1]["resets_at"], "2026-12-01T00:00:00Z")
        self.assertTrue(codex["updated_at"].endswith("Z"))

    def test_codex_usage_marks_stale_session_data(self):
        sessions = self.home / ".codex" / "sessions"
        sessions.mkdir(parents=True)
        old_ts = time.time() - 7200
        stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(old_ts))
        session_file = sessions / "old.jsonl"
        session_file.write_text(
            json.dumps({
                "timestamp": stamp,
                "payload": {
                    "rate_limits": {
                        "primary": {"used_percent": 5, "window_minutes": 300, "resets_at": 1760000000},
                        "secondary": {"used_percent": 15, "window_minutes": 10080, "resets_at": None},
                    }
                },
            }) + "\n",
            encoding="utf-8",
        )
        usage = collect_subscription_usage(self.ctx, [], refresh=True)
        codex = usage["codex"]
        self.assertTrue(codex["stale"])
        self.assertEqual(codex["windows"][0]["label"], "5h")
        self.assertEqual(codex["windows"][1]["label"], "week")
        self.assertIsNone(codex["windows"][1]["resets_at"])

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

        usage2 = collect_subscription_usage(self.ctx, statuses, refresh=False)
        self.assertEqual(counter.read_text(), "1")
        self.assertEqual(usage2["gemini"]["windows"][0]["percent_used"], 65)

        cache_path = self.vault / "usage_cache.json"
        self.assertTrue(cache_path.exists())
        self.assertEqual(stat.S_IMODE(cache_path.stat().st_mode), 0o600)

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

    def _write_claude_credentials(self, token="claude-secret-token", expires_ms=None):
        claude_dir = self.home / ".claude"
        claude_dir.mkdir(parents=True, exist_ok=True)
        if expires_ms is None:
            expires_ms = int((time.time() + 3600) * 1000)
        (claude_dir / ".credentials.json").write_text(
            json.dumps({"claudeAiOauth": {"accessToken": token, "expiresAt": expires_ms}}),
            encoding="utf-8",
        )

    def _write_codex_auth(self, token="codex-secret-token", account_id="acct-123"):
        codex_dir = self.home / ".codex"
        codex_dir.mkdir(parents=True, exist_ok=True)
        tokens = {"access_token": token}
        if account_id is not None:
            tokens["account_id"] = account_id
        (codex_dir / "auth.json").write_text(json.dumps({"tokens": tokens}), encoding="utf-8")

    def _write_claude_sub_meter(self):
        store = self.home / ".claude" / "plugins" / "store"
        store.mkdir(parents=True, exist_ok=True)
        now_ms = int(time.time() * 1000)
        (store / "sub-meter_better-claude-local.json").write_text(
            json.dumps({
                "limits": [{"kind": "five_hour", "percentUsed": 21, "resetsAt": "2026-12-15T12:00:00Z"}],
                "at": now_ms,
            }),
            encoding="utf-8",
        )

    def _write_codex_session(self):
        sessions = self.home / ".codex" / "sessions"
        sessions.mkdir(parents=True, exist_ok=True)
        stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time()))
        (sessions / "session.jsonl").write_text(
            json.dumps({
                "timestamp": stamp,
                "payload": {
                    "rate_limits": {
                        "primary": {"used_percent": 33, "window_minutes": 300, "resets_at": 1760000000},
                    }
                },
            }) + "\n",
            encoding="utf-8",
        )

    def _write_usage_cache(self, entries):
        self.vault.mkdir(parents=True, exist_ok=True)
        (self.vault / "usage_cache.json").write_text(
            json.dumps({"version": 1, "entries": entries}),
            encoding="utf-8",
        )

    def test_claude_oauth_usage_parses_windows_headers_and_clamps_percentages(self):
        self._write_claude_credentials(token="claude-secret-token")
        payload = {
            "five_hour": {"utilization": 42.6, "resets_at": "2026-12-15T12:00:00+00:00"},
            "seven_day": {"utilization": 140.2, "resets_at": "2026-12-20T00:00:00.000Z"},
        }
        with patch("herdr_accounts.usage.urllib.request.urlopen", return_value=FakeUrlResponse(payload)) as urlopen:
            result = _collect_claude_oauth_usage(self.ctx)
        self.assertIsNotNone(result)
        self.assertTrue(result["available"])
        self.assertEqual(result["kind"], "quota")
        self.assertEqual(result["source"], "claude-oauth")
        self.assertFalse(result["stale"])
        self.assertTrue(result["updated_at"].endswith("Z"))
        self.assertEqual([w["id"] for w in result["windows"]], ["5h", "week"])
        self.assertEqual([w["percent_used"] for w in result["windows"]], [43, 100])
        self.assertEqual(result["windows"][0]["resets_at"], "2026-12-15T12:00:00Z")
        self.assertEqual(result["windows"][1]["resets_at"], "2026-12-20T00:00:00.000Z")
        req = urlopen.call_args.args[0]
        self.assertEqual(urlopen.call_args.kwargs["timeout"], 10)
        headers = lower_headers(req)
        self.assertEqual(headers["authorization"], "Bearer claude-secret-token")
        self.assertEqual(headers["anthropic-beta"], "oauth-2025-04-20")
        self.assertEqual(headers["accept"], "application/json")
        self.assertEqual(headers["user-agent"], "claude-code/2.0")
        self.assertNotIn("claude-secret-token", json.dumps(result))

    def test_claude_oauth_usage_rejects_expired_token(self):
        now = time.time()
        for expired in (now - 60, (now - 60) * 1000):
            self._write_claude_credentials(expires_ms=expired)
            with patch("herdr_accounts.usage.urllib.request.urlopen") as urlopen:
                result = _collect_claude_oauth_usage(self.ctx)
            self.assertIsNone(result)
            urlopen.assert_not_called()

    def test_claude_oauth_usage_rejects_symlinked_credentials(self):
        outside = self.root / "outside-claude-creds.json"
        outside.write_text(
            json.dumps({"claudeAiOauth": {"accessToken": "claude-secret-token", "expiresAt": int((time.time() + 3600) * 1000)}}),
            encoding="utf-8",
        )
        claude_dir = self.home / ".claude"
        claude_dir.mkdir(parents=True)
        (claude_dir / ".credentials.json").symlink_to(outside)
        with patch("herdr_accounts.usage.urllib.request.urlopen") as urlopen:
            result = _collect_claude_oauth_usage(self.ctx)
        self.assertIsNone(result)
        urlopen.assert_not_called()

    def test_claude_oauth_http_error_falls_back_to_stale_cache_or_sub_meter(self):
        self._write_claude_credentials()
        self._write_claude_sub_meter()
        err = urllib.error.HTTPError("https://api.anthropic.com/api/oauth/usage", 500, "Server Error", None, None)
        with patch("herdr_accounts.usage.urllib.request.urlopen", side_effect=err):
            usage = collect_subscription_usage(self.ctx, [], refresh=True)
        self.assertEqual(usage["claude"]["source"], "claude-sub-meter")
        self.assertEqual(usage["claude"]["windows"][0]["percent_used"], 21)

        cached_data = {
            "available": True,
            "kind": "quota",
            "source": "claude-oauth",
            "updated_at": "2026-12-15T00:00:00Z",
            "stale": False,
            "windows": [{"id": "5h", "label": "5h", "percent_used": 55, "resets_at": None}],
        }
        self._write_usage_cache({"claude": {"fetched_at": 1.0, "data": cached_data}})
        with patch("herdr_accounts.usage.urllib.request.urlopen", side_effect=err):
            usage = collect_subscription_usage(self.ctx, [], refresh=True)
        self.assertEqual(usage["claude"]["source"], "claude-oauth")
        self.assertTrue(usage["claude"]["stale"])
        self.assertEqual(usage["claude"]["windows"][0]["percent_used"], 55)

    def test_codex_oauth_usage_parses_windows_headers_and_defaults(self):
        self._write_codex_auth(token="codex-secret-token", account_id="acct-123")
        payload = {
            "rate_limit": {
                "primary_window": {
                    "used_percent": 67.8,
                    "limit_window_seconds": 18000,
                    "reset_at": 1760000000,
                },
                "secondary_window": {
                    "used_percent": 23.2,
                    "limit_window_seconds": 604800,
                    "resets_at": "2026-12-20T00:00:00+00:00",
                },
            }
        }
        with patch("herdr_accounts.usage.urllib.request.urlopen", return_value=FakeUrlResponse(payload)) as urlopen:
            result = _collect_codex_oauth_usage(self.ctx)
        self.assertIsNotNone(result)
        self.assertEqual(result["source"], "codex-oauth")
        self.assertEqual([w["id"] for w in result["windows"]], ["5h", "week"])
        self.assertEqual([w["percent_used"] for w in result["windows"]], [68, 23])
        self.assertEqual(result["windows"][0]["resets_at"], "2025-10-09T08:53:20Z")
        self.assertEqual(result["windows"][1]["resets_at"], "2026-12-20T00:00:00Z")
        req = urlopen.call_args.args[0]
        self.assertEqual(urlopen.call_args.kwargs["timeout"], 10)
        headers = lower_headers(req)
        self.assertEqual(headers["authorization"], "Bearer codex-secret-token")
        self.assertEqual(headers["accept"], "application/json")
        self.assertEqual(headers["user-agent"], "codex-cli")
        self.assertEqual(headers["chatgpt-account-id"], "acct-123")
        self.assertNotIn("codex-secret-token", json.dumps(result))

        default_payload = {
            "rate_limit": {
                "primary_window": {"used_percent": 10},
                "secondary_window": {"used_percent": 20},
            }
        }
        with patch("herdr_accounts.usage.urllib.request.urlopen", return_value=FakeUrlResponse(default_payload)):
            default_result = _collect_codex_oauth_usage(self.ctx)
        self.assertEqual([w["id"] for w in default_result["windows"]], ["5h", "week"])

    def test_codex_oauth_usage_rejects_symlinked_auth(self):
        outside = self.root / "outside-codex-auth.json"
        outside.write_text(json.dumps({"tokens": {"access_token": "codex-secret-token"}}), encoding="utf-8")
        codex_dir = self.home / ".codex"
        codex_dir.mkdir(parents=True)
        (codex_dir / "auth.json").symlink_to(outside)
        with patch("herdr_accounts.usage.urllib.request.urlopen") as urlopen:
            result = _collect_codex_oauth_usage(self.ctx)
        self.assertIsNone(result)
        urlopen.assert_not_called()

    def test_codex_oauth_http_error_falls_back_to_stale_cache_or_sessions(self):
        self._write_codex_auth()
        self._write_codex_session()
        err = urllib.error.HTTPError("https://chatgpt.com/backend-api/wham/usage", 500, "Server Error", None, None)
        with patch("herdr_accounts.usage.urllib.request.urlopen", side_effect=err):
            usage = collect_subscription_usage(self.ctx, [], refresh=True)
        self.assertEqual(usage["codex"]["source"], "codex-sessions")
        self.assertEqual(usage["codex"]["windows"][0]["percent_used"], 33)

        cached_data = {
            "available": True,
            "kind": "quota",
            "source": "codex-oauth",
            "updated_at": "2026-12-15T00:00:00Z",
            "stale": False,
            "windows": [{"id": "5h", "label": "5h", "percent_used": 44, "resets_at": None}],
        }
        self._write_usage_cache({"codex": {"fetched_at": 1.0, "data": cached_data}})
        with patch("herdr_accounts.usage.urllib.request.urlopen", side_effect=err):
            usage = collect_subscription_usage(self.ctx, [], refresh=True)
        self.assertEqual(usage["codex"]["source"], "codex-oauth")
        self.assertTrue(usage["codex"]["stale"])
        self.assertEqual(usage["codex"]["windows"][0]["percent_used"], 44)

    def test_collect_all_usage_refresh_updates_cache_with_post_fetch_timestamp(self):
        self._write_claude_credentials()
        old_cache = {
            "claude": {
                "fetched_at": 999.0,
                "data": {
                    "available": True,
                    "kind": "quota",
                    "source": "claude-old",
                    "updated_at": "2026-12-15T00:00:00Z",
                    "stale": False,
                    "windows": [{"id": "5h", "label": "5h", "percent_used": 1, "resets_at": None}],
                },
            }
        }
        self._write_usage_cache(old_cache)
        live = {
            "available": True,
            "kind": "quota",
            "source": "claude-oauth",
            "updated_at": "2026-12-15T01:00:00Z",
            "stale": False,
            "windows": [{"id": "5h", "label": "5h", "percent_used": 80, "resets_at": None}],
        }
        with patch("herdr_accounts.usage._collect_claude_oauth_usage", return_value=live), patch(
            "herdr_accounts.usage.time.time", side_effect=[1000.0, 1005.0]
        ) as fake_time:
            usage = collect_all_usage(self.ctx, [], refresh=True)
        self.assertEqual(usage["claude"]["source"], "claude-oauth")
        self.assertEqual(usage["claude"]["windows"][0]["percent_used"], 80)
        self.assertEqual(fake_time.call_count, 2)
        cache = json.loads((self.vault / "usage_cache.json").read_text(encoding="utf-8"))
        self.assertEqual(cache["entries"]["claude"]["fetched_at"], 1005.0)

    def test_no_live_usage_skips_http_and_uses_local_fallbacks(self):
        self._write_claude_credentials()
        self._write_codex_auth()
        self._write_claude_sub_meter()
        self._write_codex_session()
        with patch.dict(os.environ, {"HERDR_ACCOUNTS_NO_LIVE_USAGE": "1"}), patch(
            "herdr_accounts.usage.urllib.request.urlopen"
        ) as urlopen:
            usage = collect_subscription_usage(self.ctx, [], refresh=True)
        urlopen.assert_not_called()
        self.assertEqual(usage["claude"]["source"], "claude-sub-meter")
        self.assertEqual(usage["codex"]["source"], "codex-sessions")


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
