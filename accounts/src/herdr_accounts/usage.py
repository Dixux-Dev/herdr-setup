from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import json
import os
import subprocess
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .adapters.base import AdapterContext
from .fs_safe import atomic_write_json, ensure_private_dir, read_json_object
from .models import AccountError, HarnessStatus

DEFAULT_USAGE_CACHE_TTL = 60.0
CLAUDE_STALE_AFTER_SECONDS = 1800.0
OPENCODE_GO_USAGE_URL = "https://opencode.ai/zen/go/v1/usage"
CLAUDE_OAUTH_USAGE_URL = "https://api.anthropic.com/api/oauth/usage"
CODEX_OAUTH_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"


def _utc_iso(ts: float | None = None) -> str:
    dt = datetime.fromtimestamp(time.time() if ts is None else ts, tz=timezone.utc)
    return dt.isoformat().replace("+00:00", "Z")


def _clamp_pct(value: float) -> int:
    return max(0, min(100, int(round(value))))


def _window_sort_key(win: dict[str, Any]) -> tuple[int, str]:
    wid = str(win.get("id") or "").lower()
    order = {"5h": 0, "week": 1, "month": 2}
    return (order.get(wid, 9), wid)


def _load_usage_cache(ctx: AdapterContext) -> dict[str, Any]:
    if ctx.vault_root.is_symlink() or ctx.usage_cache_path.is_symlink():
        return {}
    if not ctx.usage_cache_path.exists():
        return {}
    try:
        data = read_json_object(ctx.usage_cache_path)
        entries = data.get("entries")
        return entries if isinstance(entries, dict) else {}
    except AccountError:
        return {}


def _save_usage_cache(ctx: AdapterContext, entries: dict[str, Any]) -> None:
    if ctx.vault_root.is_symlink() or ctx.usage_cache_path.is_symlink():
        return
    try:
        ensure_private_dir(ctx.vault_root)
        atomic_write_json(ctx.usage_cache_path, {"version": 1, "entries": entries}, mode=0o600)
    except (OSError, AccountError):
        pass


def _normalize_iso_reset(value: Any) -> str | None:
    if isinstance(value, str) and value.strip():
        text = value.strip()
        if text.endswith("+00:00"):
            text = text[:-6] + "Z"
        return text
    return None


def _oauth_file_path(path: Path) -> Path | None:
    if path.parent.is_symlink() or path.is_symlink():
        return None
    if not path.exists() or not path.is_file():
        return None
    return path


def _collect_claude_oauth_usage(ctx: AdapterContext) -> dict[str, Any] | None:
    path = _oauth_file_path(ctx.home / ".claude" / ".credentials.json")
    if path is None:
        return None
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError, json.JSONDecodeError):
        return None
    if not isinstance(raw, dict):
        return None
    oauth = raw.get("claudeAiOauth")
    if not isinstance(oauth, dict):
        return None
    token = oauth.get("accessToken")
    if not isinstance(token, str) or not token.strip():
        return None
    expires_raw = oauth.get("expiresAt")
    if isinstance(expires_raw, (int, float)) and not isinstance(expires_raw, bool):
        expires_sec = float(expires_raw)
        if expires_sec > 1e11:
            expires_sec /= 1000.0
        if expires_sec <= time.time():
            return None
    req = urllib.request.Request(
        CLAUDE_OAUTH_USAGE_URL,
        headers={
            "Authorization": f"Bearer {token}",
            "anthropic-beta": "oauth-2025-04-20",
            "Accept": "application/json",
            "User-Agent": "claude-code/2.0",
        },
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            if getattr(resp, "status", 200) != 200:
                return None
            payload = json.loads(resp.read().decode("utf-8"))
    except (OSError, urllib.error.URLError, urllib.error.HTTPError, TimeoutError, ValueError, json.JSONDecodeError):
        return None
    if not isinstance(payload, dict):
        return None
    key_map = {"five_hour": ("5h", "5h"), "seven_day": ("week", "week")}
    windows: list[dict[str, Any]] = []
    for raw_key, (wid, label) in key_map.items():
        item = payload.get(raw_key)
        if not isinstance(item, dict):
            continue
        pct_raw = item.get("utilization")
        if not isinstance(pct_raw, (int, float)) or isinstance(pct_raw, bool):
            continue
        windows.append(
            {
                "id": wid,
                "label": label,
                "percent_used": _clamp_pct(float(pct_raw)),
                "resets_at": _normalize_iso_reset(item.get("resets_at")),
            }
        )
    if not windows:
        return None
    windows.sort(key=_window_sort_key)
    return {
        "available": True,
        "kind": "quota",
        "source": "claude-oauth",
        "updated_at": _utc_iso(),
        "stale": False,
        "windows": windows,
    }


def _codex_oauth_window(item: Any, default_minutes: float) -> dict[str, Any] | None:
    if not isinstance(item, dict):
        return None
    pct_raw = item.get("used_percent")
    if not isinstance(pct_raw, (int, float)) or isinstance(pct_raw, bool):
        return None
    limit_raw = item.get("limit_window_seconds")
    if isinstance(limit_raw, (int, float)) and not isinstance(limit_raw, bool):
        minutes = float(limit_raw) / 60.0
    else:
        minutes = default_minutes
    if abs(minutes - 300.0) < 0.001:
        wid, label = "5h", "5h"
    elif abs(minutes - 10080.0) < 0.001:
        wid, label = "week", "week"
    else:
        text = f"{int(round(minutes))}m"
        wid, label = text, text
    reset_raw = item.get("reset_at")
    if reset_raw is None:
        reset_raw = item.get("resets_at")
    if isinstance(reset_raw, (int, float)) and not isinstance(reset_raw, bool):
        resets_at = _utc_iso(float(reset_raw))
    else:
        resets_at = _normalize_iso_reset(reset_raw)
    return {
        "id": wid,
        "label": label,
        "percent_used": _clamp_pct(float(pct_raw)),
        "resets_at": resets_at,
    }


def _collect_codex_oauth_usage(ctx: AdapterContext) -> dict[str, Any] | None:
    path = _oauth_file_path(ctx.home / ".codex" / "auth.json")
    if path is None:
        return None
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError, json.JSONDecodeError):
        return None
    if not isinstance(raw, dict):
        return None
    tokens = raw.get("tokens")
    if not isinstance(tokens, dict):
        return None
    token = tokens.get("access_token")
    if not isinstance(token, str) or not token.strip():
        return None
    account_id = tokens.get("account_id")
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/json",
        "User-Agent": "codex-cli",
    }
    if isinstance(account_id, str) and account_id.strip():
        headers["ChatGPT-Account-Id"] = account_id.strip()
    req = urllib.request.Request(CODEX_OAUTH_USAGE_URL, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            if getattr(resp, "status", 200) != 200:
                return None
            payload = json.loads(resp.read().decode("utf-8"))
    except (OSError, urllib.error.URLError, urllib.error.HTTPError, TimeoutError, ValueError, json.JSONDecodeError):
        return None
    if not isinstance(payload, dict):
        return None
    rate_limit = payload.get("rate_limit")
    if not isinstance(rate_limit, dict):
        return None
    windows: list[dict[str, Any]] = []
    for key, default_minutes in (("primary_window", 300.0), ("secondary_window", 10080.0)):
        window = _codex_oauth_window(rate_limit.get(key), default_minutes)
        if window is not None:
            windows.append(window)
    if not windows:
        return None
    windows.sort(key=_window_sort_key)
    return {
        "available": True,
        "kind": "quota",
        "source": "codex-oauth",
        "updated_at": _utc_iso(),
        "stale": False,
        "windows": windows,
    }


def _collect_claude_sub_meter(ctx: AdapterContext) -> dict[str, Any] | None:
    store_dir = ctx.home / ".claude" / "plugins" / "store"
    if not store_dir.exists() or store_dir.is_symlink() or not store_dir.is_dir():
        return None
    best_data: dict[str, Any] | None = None
    best_at: float = -1.0
    for path in sorted(store_dir.glob("sub-meter_better-claude-*.json")):
        if path.is_symlink() or not path.is_file():
            continue
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(raw, dict):
            continue
        limits = raw.get("limits")
        if not isinstance(limits, list):
            continue
        at_val = raw.get("at")
        at_ms = float(at_val) if isinstance(at_val, (int, float)) else 0.0
        if best_data is None or at_ms > best_at:
            best_data = raw
            best_at = at_ms
    if best_data is None:
        return None

    kind_map = {"five_hour": ("5h", "5h"), "seven_day": ("week", "week")}
    windows: list[dict[str, Any]] = []
    for item in best_data.get("limits", []):
        if not isinstance(item, dict):
            continue
        raw_kind = str(item.get("kind") or "")
        if raw_kind not in kind_map:
            continue
        pct_raw = item.get("percentUsed")
        if not isinstance(pct_raw, (int, float)):
            continue
        wid, label = kind_map[raw_kind]
        resets_at = item.get("resetsAt")
        windows.append(
            {
                "id": wid,
                "label": label,
                "percent_used": _clamp_pct(float(pct_raw)),
                "resets_at": str(resets_at) if isinstance(resets_at, str) and resets_at else None,
            }
        )
    if not windows:
        return None
    windows.sort(key=_window_sort_key)
    at_sec = best_at / 1000.0 if best_at > 1e11 else best_at
    now = time.time()
    stale = bool(at_sec > 0 and (now - at_sec) > CLAUDE_STALE_AFTER_SECONDS)
    return {
        "available": True,
        "kind": "quota",
        "source": "claude-sub-meter",
        "updated_at": _utc_iso(at_sec if at_sec > 0 else now),
        "stale": stale,
        "windows": windows,
    }


def _parse_codex_timestamp(value: Any, fallback: float) -> float:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        ts = float(value)
        return ts / 1000.0 if ts > 1e11 else ts
    if isinstance(value, str) and value.strip():
        text = value.strip()
        try:
            parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError:
            return fallback
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed.timestamp()
    return fallback


def _codex_window(slot: str, item: Any, default_minutes: float) -> dict[str, Any] | None:
    if not isinstance(item, dict):
        return None
    pct_raw = item.get("used_percent")
    if not isinstance(pct_raw, (int, float)) or isinstance(pct_raw, bool):
        return None
    raw_minutes = item.get("window_minutes")
    if isinstance(raw_minutes, (int, float)) and not isinstance(raw_minutes, bool):
        minutes = float(raw_minutes)
    else:
        minutes = default_minutes
    if abs(minutes - 300.0) < 0.001:
        wid, label = "5h", "5h"
    elif abs(minutes - 10080.0) < 0.001:
        wid, label = "week", "week"
    else:
        text = str(int(minutes)) if minutes.is_integer() else str(minutes)
        wid, label = f"{text}m", f"{text}m"
    resets_raw = item.get("resets_at")
    if isinstance(resets_raw, (int, float)) and not isinstance(resets_raw, bool):
        resets_at = _utc_iso(float(resets_raw))
    elif isinstance(resets_raw, str) and resets_raw.strip():
        resets_at = resets_raw.strip()
    else:
        resets_at = None
    return {
        "id": wid,
        "label": label,
        "percent_used": _clamp_pct(float(pct_raw)),
        "resets_at": resets_at,
        "slot": slot,
    }


def _collect_codex_usage(ctx: AdapterContext) -> dict[str, Any] | None:
    codex_dir = ctx.home / ".codex"
    sessions_dir = codex_dir / "sessions"
    if codex_dir.is_symlink() or sessions_dir.is_symlink():
        return None
    if not sessions_dir.exists() or not sessions_dir.is_dir():
        return None
    files: list[Path] = []
    try:
        for path in sessions_dir.rglob("*.jsonl"):
            if path.is_symlink() or not path.is_file():
                continue
            try:
                mtime = path.stat().st_mtime
            except OSError:
                continue
            files.append(path)
    except OSError:
        return None
    files.sort(key=lambda p: p.stat().st_mtime, reverse=True)
    now = time.time()
    for path in files[:10]:
        try:
            fallback_mtime = path.stat().st_mtime
            content = path.read_text(encoding="utf-8")
        except OSError:
            continue
        for line in reversed(content.splitlines()):
            if not line.strip():
                continue
            try:
                entry = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(entry, dict):
                continue
            payload = entry.get("payload")
            if not isinstance(payload, dict):
                continue
            rate_limits = payload.get("rate_limits")
            if not isinstance(rate_limits, dict):
                continue
            if "primary" not in rate_limits and "secondary" not in rate_limits:
                continue
            windows: list[dict[str, Any]] = []
            primary = _codex_window("primary", rate_limits.get("primary"), 300.0)
            if primary is not None:
                windows.append(primary)
            secondary = _codex_window("secondary", rate_limits.get("secondary"), 10080.0)
            if secondary is not None:
                windows.append(secondary)
            if not windows:
                continue
            for win in windows:
                win.pop("slot", None)
            windows.sort(key=_window_sort_key)
            ts = _parse_codex_timestamp(entry.get("timestamp"), fallback_mtime)
            stale = bool(ts > 0 and (now - ts) > CLAUDE_STALE_AFTER_SECONDS)
            return {
                "available": True,
                "kind": "quota",
                "source": "codex-sessions",
                "updated_at": _utc_iso(ts if ts > 0 else now),
                "stale": stale,
                "windows": windows,
            }
    return None


def _parse_agy_buckets(raw_buckets: Any) -> list[dict[str, Any]]:
    if not isinstance(raw_buckets, list):
        return []
    win_map = {"5h": ("5h", "5h"), "weekly": ("week", "week"), "week": ("week", "week")}
    windows: list[dict[str, Any]] = []
    for b in raw_buckets:
        if not isinstance(b, dict):
            continue
        raw_win = str(b.get("window") or "").lower()
        if raw_win not in win_map:
            continue
        rem = b.get("remaining_fraction")
        if not isinstance(rem, (int, float)):
            continue
        wid, label = win_map[raw_win]
        reset = b.get("reset_time")
        windows.append(
            {
                "id": wid,
                "label": label,
                "percent_used": _clamp_pct((1.0 - float(rem)) * 100.0),
                "resets_at": str(reset) if isinstance(reset, str) and reset else None,
            }
        )
    windows.sort(key=_window_sort_key)
    return windows


def _collector_env(ctx: AdapterContext) -> dict[str, str]:
    env = os.environ.copy()
    env["HOME"] = str(ctx.home)
    env["XDG_DATA_HOME"] = str(ctx.home / ".local" / "share")
    return env


def _collect_gemini_agy_usage(ctx: AdapterContext, agy_binary: str | None) -> dict[str, Any] | None:
    if not agy_binary:
        return None
    try:
        proc = subprocess.run(
            [agy_binary, "-p", "/usage", "--output-format", "json"],
            env=_collector_env(ctx),
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=6,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0 or not proc.stdout.strip():
        return None
    try:
        payload = json.loads(proc.stdout)
    except json.JSONDecodeError:
        return None
    if not isinstance(payload, dict):
        return None
    cmd_data = payload.get("command")
    if not isinstance(cmd_data, dict):
        return None
    data = cmd_data.get("data")
    if not isinstance(data, dict):
        return None
    groups_raw = data.get("groups")
    if not isinstance(groups_raw, list) or not groups_raw:
        return None

    primary_group: dict[str, Any] | None = None
    other_groups: list[dict[str, Any]] = []
    for grp in groups_raw:
        if not isinstance(grp, dict):
            continue
        name = str(grp.get("name") or "")
        wins = _parse_agy_buckets(grp.get("buckets"))
        if not wins:
            continue
        if primary_group is None and "gemini" in name.lower():
            primary_group = {"name": name, "windows": wins}
        else:
            other_groups.append({"name": name, "windows": wins})

    if primary_group is None:
        if not other_groups:
            return None
        primary_group = other_groups.pop(0)

    result: dict[str, Any] = {
        "available": True,
        "kind": "quota",
        "source": "agy-usage",
        "updated_at": _utc_iso(),
        "stale": False,
        "windows": primary_group["windows"],
    }
    if other_groups:
        result["groups"] = other_groups
    return result


def _extract_opencode_go_api_key(ctx: AdapterContext, opencode_binary: str | None) -> str | None:
    if not opencode_binary:
        return None
    try:
        proc = subprocess.run(
            [opencode_binary, "auth", "export"],
            env=_collector_env(ctx),
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=4,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0 or not proc.stdout.strip():
        return None
    try:
        raw = json.loads(proc.stdout)
    except json.JSONDecodeError:
        return None
    if not isinstance(raw, list):
        return None
    matches = [
        item
        for item in raw
        if isinstance(item, dict) and str(item.get("integrationID") or "").strip().lower() == "opencode-go"
    ]
    if not matches:
        return None
    chosen = next((m for m in matches if m.get("active")), matches[0])
    val = chosen.get("value")
    if isinstance(val, dict):
        key = val.get("key")
        if isinstance(key, str) and key.strip():
            return key.strip()
    return None


def _collect_opencode_go_quota(ctx: AdapterContext, opencode_binary: str | None) -> dict[str, Any] | None:
    api_key = _extract_opencode_go_api_key(ctx, opencode_binary)
    if not api_key:
        return None
    url = os.environ.get("OPENCODE_GO_USAGE_URL", OPENCODE_GO_USAGE_URL)
    req = urllib.request.Request(
        url,
        headers={
            "Authorization": f"Bearer {api_key}",
            "Accept": "application/json",
            "User-Agent": "herdr-accounts",
        },
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=4) as resp:
            if getattr(resp, "status", 200) != 200:
                return None
            payload = json.loads(resp.read().decode("utf-8"))
    except (urllib.error.URLError, OSError, ValueError, json.JSONDecodeError):
        return None
    if not isinstance(payload, dict):
        return None
    usage = payload.get("usage")
    if not isinstance(usage, dict):
        return None

    key_map = {
        "rolling": ("5h", "5h"),
        "weekly": ("week", "week"),
        "monthly": ("month", "month"),
    }
    windows: list[dict[str, Any]] = []
    for raw_key, (wid, label) in key_map.items():
        item = usage.get(raw_key)
        if not isinstance(item, dict):
            continue
        pct_raw = item.get("percent")
        if not isinstance(pct_raw, (int, float)):
            continue
        resets_at = item.get("resetsAt")
        windows.append(
            {
                "id": wid,
                "label": label,
                "percent_used": _clamp_pct(float(pct_raw)),
                "resets_at": str(resets_at) if isinstance(resets_at, str) and resets_at else None,
            }
        )
    if not windows:
        return None
    windows.sort(key=_window_sort_key)
    return {
        "available": True,
        "kind": "quota",
        "source": "opencode-go-api",
        "updated_at": _utc_iso(),
        "stale": False,
        "windows": windows,
    }


def _collect_opencode_go_usage(ctx: AdapterContext, opencode_binary: str | None) -> dict[str, Any] | None:
    quota = _collect_opencode_go_quota(ctx, opencode_binary)
    if quota is not None:
        return quota
    return _collect_opencode_stats(ctx, opencode_binary)


def _collect_opencode_stats(ctx: AdapterContext, opencode_binary: str | None) -> dict[str, Any] | None:
    if not opencode_binary:
        return None
    try:
        proc = subprocess.run(
            [opencode_binary, "stats", "--days", "7", "--models", "--json"],
            env=_collector_env(ctx),
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=4,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0 or not proc.stdout.strip():
        return None
    try:
        payload = json.loads(proc.stdout)
    except json.JSONDecodeError:
        return None
    if not isinstance(payload, dict):
        return None

    models = payload.get("models")
    matched_models = [
        m
        for m in (models if isinstance(models, list) else [])
        if isinstance(m, dict)
        and isinstance(m.get("model"), dict)
        and str(m["model"].get("providerID") or "").lower() == "opencode-go"
    ]

    if matched_models:
        in_tok = 0
        out_tok = 0
        reas_tok = 0
        cache_read = 0
        cost = 0.0
        steps = 0
        for m in matched_models:
            tok = m.get("tokens") if isinstance(m.get("tokens"), dict) else {}
            cache = tok.get("cache") if isinstance(tok.get("cache"), dict) else {}
            in_tok += int(tok.get("input") or 0)
            out_tok += int(tok.get("output") or 0)
            reas_tok += int(tok.get("reasoning") or 0)
            cache_read += int(cache.get("read") or 0)
            cost += float(m.get("cost") or 0.0)
            steps += int(m.get("steps") or 0)
    else:
        tok = payload.get("tokens") if isinstance(payload.get("tokens"), dict) else {}
        cache = tok.get("cache") if isinstance(tok.get("cache"), dict) else {}
        in_tok = int(tok.get("input") or 0)
        out_tok = int(tok.get("output") or 0)
        reas_tok = int(tok.get("reasoning") or 0)
        cache_read = int(cache.get("read") or 0)
        cost = float(payload.get("cost") or 0.0)
        steps = int(payload.get("steps") or 0)

    return {
        "available": True,
        "kind": "stats",
        "source": "opencode-stats",
        "updated_at": _utc_iso(),
        "stale": False,
        "metrics": {
            "days": 7,
            "sessions": int(payload.get("sessions") or 0),
            "prompts": int(payload.get("prompts") or 0),
            "steps": steps,
            "input_tokens": in_tok,
            "output_tokens": out_tok,
            "reasoning_tokens": reas_tok,
            "cache_read_tokens": cache_read,
            "cost": round(cost, 4),
        },
        "note": "7d local stats (5h/week % quota is web-only)",
    }


def collect_subscription_usage(
    ctx: AdapterContext,
    harness_statuses: list[HarnessStatus],
    *,
    refresh: bool = False,
    ttl_seconds: float = DEFAULT_USAGE_CACHE_TTL,
) -> dict[str, dict[str, Any]]:
    by_harness = {st.harness: st for st in harness_statuses}
    now = time.time()
    cache = _load_usage_cache(ctx)
    cache_dirty = False
    disable_live = os.environ.get("HERDR_ACCOUNTS_NO_LIVE_USAGE") == "1"
    result: dict[str, dict[str, Any]] = {}

    agy_st = by_harness.get("agy")
    agy_configured = bool(agy_st and agy_st.binary and (agy_st.profiles or agy_st.active_profile or agy_st.configured_providers))
    oc_st = by_harness.get("opencode")
    oc_db = ctx.home / ".local" / "share" / "opencode" / "opencode.db"
    oc_configured = bool(oc_st and oc_st.binary and (oc_st.profiles or oc_st.configured_providers or oc_db.exists()))

    claude_creds = ctx.home / ".claude" / ".credentials.json"
    claude_creds_usable = bool(claude_creds.exists() and not claude_creds.is_symlink() and not claude_creds.parent.is_symlink())
    codex_auth = ctx.home / ".codex" / "auth.json"
    codex_auth_usable = bool(codex_auth.exists() and not codex_auth.is_symlink() and not codex_auth.parent.is_symlink())

    sub_collectors = [
        (
            "claude",
            (lambda: _collect_claude_oauth_usage(ctx)) if claude_creds_usable else None,
            lambda: _collect_claude_sub_meter(ctx),
        ),
        (
            "codex",
            (lambda: _collect_codex_oauth_usage(ctx)) if codex_auth_usable else None,
            lambda: _collect_codex_usage(ctx),
        ),
        (
            "gemini",
            (lambda: _collect_gemini_agy_usage(ctx, agy_st.binary)) if agy_configured else None,
            None,
        ),
        (
            "opencode-go",
            (lambda: _collect_opencode_go_usage(ctx, oc_st.binary)) if oc_configured else None,
            None,
        ),
    ]

    pending: list[tuple[str, Any, dict[str, Any] | None, Any]] = []
    for sub_id, fn, local_fallback in sub_collectors:
        cached = cache.get(sub_id) if isinstance(cache.get(sub_id), dict) else None
        cached_ts = float(cached.get("fetched_at", 0.0)) if cached else 0.0
        cached_data = cached.get("data") if cached and isinstance(cached.get("data"), dict) else None
        fresh_cache = bool(cached_data and not refresh and (now - cached_ts) < ttl_seconds)

        if fresh_cache and cached_data is not None:
            result[sub_id] = dict(cached_data)
            continue
        if fn is None or disable_live:
            if cached_data is not None:
                stale_copy = dict(cached_data)
                stale_copy["stale"] = True
                result[sub_id] = stale_copy
            elif local_fallback is not None:
                fallback_data = local_fallback()
                if fallback_data is not None:
                    result[sub_id] = fallback_data
            continue
        pending.append((sub_id, fn, cached_data, local_fallback))

    if pending:
        with ThreadPoolExecutor(max_workers=len(pending)) as pool:
            futs = [
                (sub_id, cached_data, local_fallback, pool.submit(fn))
                for sub_id, fn, cached_data, local_fallback in pending
            ]
            for sub_id, cached_data, local_fallback, fut in futs:
                try:
                    live = fut.result()
                except Exception:
                    live = None
                if live is not None:
                    result[sub_id] = live
                    cache[sub_id] = {"fetched_at": time.time(), "data": live}
                    cache_dirty = True
                elif cached_data is not None:
                    stale_copy = dict(cached_data)
                    stale_copy["stale"] = True
                    result[sub_id] = stale_copy
                elif local_fallback is not None:
                    fallback_data = local_fallback()
                    if fallback_data is not None:
                        result[sub_id] = fallback_data

    if cache_dirty:
        _save_usage_cache(ctx, cache)
    return result


collect_all_usage = collect_subscription_usage
