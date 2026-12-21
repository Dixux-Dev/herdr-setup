"""First-class subscription catalog and per-harness availability matrix (S7)."""

from __future__ import annotations

import copy
from typing import Any

from .adapters.base import AdapterContext
from .fs_safe import atomic_write_json, ensure_private_dir, read_json_object
from .models import PROFILE_NAME_RE, AccountError, HarnessStatus, validate_profile_name, validate_provider_id
from .registry import AdapterRegistry
from .usage import collect_subscription_usage

KNOWN_HARNESSES: tuple[str, ...] = ("claude", "pi", "opencode", "hermes", "agy", "dsh", "codex")

BRAND_META: dict[str, dict[str, Any]] = {
    "claude": {"icon": "icons/claude.svg", "icon_tint": False, "accent": "#D97757"},
    "gemini": {"icon": "icons/gemini.svg", "icon_tint": True, "accent": "#4285F4"},
    "opencode": {"icon": "icons/opencode.svg", "icon_tint": True, "accent": "#38BDF8"},
    "antigravity": {"icon": "icons/antigravity.svg", "icon_tint": False, "accent": "#3186FF"},
    "pi": {"icon": "icons/pi.svg", "icon_tint": True, "accent": "#22D3EE"},
    "hermes": {"icon": "icons/hermes.svg", "icon_tint": True, "accent": "#C084FC"},
    "codex": {"icon": "icons/codex.svg", "icon_tint": False, "accent": "#10A37F"},
    "grok": {"icon": "icons/grok.svg", "icon_tint": True, "accent": "#E5E7EB"},
    "ollama": {"icon": "icons/ollama.svg", "icon_tint": True, "accent": "#A3E635"},
    "cursor": {"icon": "icons/cursor.svg", "icon_tint": True, "accent": "#60A5FA"},
    "copilot": {"icon": "icons/copilot.svg", "icon_tint": True, "accent": "#818CF8"},
    "kimi": {"icon": "icons/kimi.svg", "icon_tint": False, "accent": "#38BDF8"},
    "deepseek": {"icon": "icons/dsh-tui.svg", "icon_tint": True, "accent": "#4D6BFE"},
    "custom": {"icon": "icons/agent.svg", "icon_tint": True, "accent": "#94A3B8"},
}

LOGIN_HINTS: dict[str, str] = {
    "claude": "Run 'claude' to sign in, then 'herdr-accounts save claude <profile>'.",
    "pi": "Run 'pi' and authenticate the provider with /login.",
    "opencode": "Run 'opencode auth login' to connect this provider.",
    "hermes": "Run 'hermes auth' to connect this provider.",
    "agy": "Run 'agy' to authenticate a Google/Gemini account.",
    "dsh": "Configure ~/.dsh/.credentials.yaml or run 'dsh web' to set up DeepSeek Harness.",
    "codex": "Run 'codex login' to sign in, then 'herdr-accounts save codex <profile>'.",
}

DEFAULT_SUBSCRIPTIONS: list[dict[str, Any]] = [
    {
        "id": "claude",
        "name": "Claude",
        "brand": "claude",
        "plan": "Anthropic Claude",
        "compatible_harnesses": ["claude", "pi", "opencode", "hermes"],
        "enabled_harnesses": ["claude"],
        "provider_map": {
            "claude": ["claude", "anthropic"],
            "pi": ["anthropic", "claude"],
            "opencode": ["anthropic", "claude"],
            "hermes": ["anthropic", "claude"],
            "agy": [],
            "dsh": [],
            "codex": [],
        },
        "default_models": {},
        "profile_map": {},
    },
    {
        "id": "gemini",
        "name": "Gemini",
        "brand": "gemini",
        "plan": "Google Gemini / Antigravity",
        "compatible_harnesses": ["agy", "pi", "opencode", "hermes"],
        "enabled_harnesses": ["agy", "pi"],
        "provider_map": {
            "claude": [],
            "pi": ["antigravity", "google", "google-gemini-cli", "gemini"],
            "opencode": ["google", "gemini", "antigravity"],
            "hermes": ["google", "gemini", "antigravity"],
            "agy": ["antigravity", "gemini"],
            "codex": [],
        },
        "default_models": {},
        "profile_map": {},
    },
    {
        "id": "opencode-go",
        "name": "OpenCode Go",
        "brand": "opencode",
        "plan": "OpenCode Go",
        "compatible_harnesses": ["opencode", "hermes", "pi", "dsh"],
        "enabled_harnesses": ["opencode", "hermes", "pi", "dsh"],
        "provider_map": {
            "claude": [],
            "pi": ["opencode-go"],
            "opencode": ["opencode-go"],
            "hermes": ["opencode-go"],
            "agy": [],
            "dsh": ["opencode-go"],
            "codex": [],
        },
        "default_models": {},
        "profile_map": {},
    },
    {
        "id": "codex",
        "name": "Codex",
        "brand": "codex",
        "plan": "OpenAI Codex",
        "compatible_harnesses": ["codex", "pi", "opencode", "hermes"],
        "enabled_harnesses": ["codex"],
        "provider_map": {
            "codex": ["codex", "openai"],
            "claude": [],
            "pi": ["openai-codex", "openai", "codex"],
            "opencode": ["openai", "codex"],
            "hermes": ["openai", "codex"],
            "agy": [],
            "dsh": [],
        },
        "default_models": {},
        "profile_map": {},
    },
]


def _assert_safe_subscriptions_path(ctx: AdapterContext) -> None:
    if ctx.vault_root.is_symlink():
        raise AccountError(f"Refusing symlink vault root: {ctx.vault_root}")
    if ctx.subscriptions_path.is_symlink():
        raise AccountError(f"Refusing symlink subscriptions file: {ctx.subscriptions_path}")


def _normalize_sub_entry(raw: dict[str, Any]) -> dict[str, Any]:
    sid = str(raw.get("id") or "").strip()
    brand = str(raw.get("brand") or "custom").strip().lower()
    if brand not in BRAND_META:
        brand = "custom"
    enabled = [h for h in (raw.get("enabled_harnesses") or []) if h in KNOWN_HARNESSES]
    compat = [h for h in (raw.get("compatible_harnesses") or KNOWN_HARNESSES) if h in KNOWN_HARNESSES]
    pmap_in = raw.get("provider_map") if isinstance(raw.get("provider_map"), dict) else {}
    pmap: dict[str, list[str]] = {}
    for h in KNOWN_HARNESSES:
        vals = pmap_in.get(h, [])
        pmap[h] = [str(v) for v in vals if isinstance(v, str) and v] if isinstance(vals, list) else []
    dmodels = raw.get("default_models") if isinstance(raw.get("default_models"), dict) else {}
    profmap = raw.get("profile_map") if isinstance(raw.get("profile_map"), dict) else {}
    return {
        "id": sid,
        "name": str(raw.get("name") or sid),
        "brand": brand,
        "plan": str(raw.get("plan") or ""),
        "account": str(raw.get("account") or "").strip(),
        "compatible_harnesses": compat,
        "enabled_harnesses": enabled,
        "provider_map": pmap,
        "default_models": {str(k): str(v) for k, v in dmodels.items() if isinstance(k, str) and isinstance(v, str)},
        "profile_map": {str(k): str(v) for k, v in profmap.items() if isinstance(k, str) and isinstance(v, str)},
    }


def _load_catalog(ctx: AdapterContext) -> tuple[list[dict[str, Any]], set[str]]:
    _assert_safe_subscriptions_path(ctx)
    if not ctx.subscriptions_path.exists():
        return [copy.deepcopy(s) for s in DEFAULT_SUBSCRIPTIONS], set()
    data = read_json_object(ctx.subscriptions_path)
    items = data.get("subscriptions")
    if not isinstance(items, list):
        raise AccountError(f"Invalid subscriptions.json format in {ctx.subscriptions_path}: expected 'subscriptions' list.")
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw in items:
        if not isinstance(raw, dict):
            continue
        norm = _normalize_sub_entry(raw)
        if norm["id"] and norm["id"] not in seen:
            seen.add(norm["id"])
            out.append(norm)
    raw_dismissed = data.get("dismissed")
    dismissed_lower = {
        str(x).strip().lower()
        for x in (raw_dismissed if isinstance(raw_dismissed, list) else [])
        if isinstance(x, str) and x.strip()
    }
    seen_lower = {sid.lower() for sid in seen}
    for default_sub in DEFAULT_SUBSCRIPTIONS:
        default_id = str(default_sub["id"])
        if default_id.lower() not in seen_lower and default_id.lower() not in dismissed_lower:
            seen.add(default_id)
            seen_lower.add(default_id.lower())
            out.append(copy.deepcopy(default_sub))
    dismissed = {
        str(x).strip().lower()
        for x in (raw_dismissed if isinstance(raw_dismissed, list) else [])
        if isinstance(x, str) and x.strip()
    }
    return out, dismissed


def load_subscriptions(ctx: AdapterContext) -> list[dict[str, Any]]:
    subs, _ = _load_catalog(ctx)
    return subs


def _save_catalog(ctx: AdapterContext, subs: list[dict[str, Any]], dismissed: set[str]) -> None:
    _assert_safe_subscriptions_path(ctx)
    ensure_private_dir(ctx.vault_root)
    payload: dict[str, Any] = {"version": 1, "subscriptions": subs}
    if dismissed:
        payload["dismissed"] = sorted(dismissed)
    atomic_write_json(ctx.subscriptions_path, payload, mode=0o600)


def save_subscriptions(ctx: AdapterContext, subs: list[dict[str, Any]]) -> None:
    _, dismissed = _load_catalog(ctx)
    _save_catalog(ctx, subs, dismissed)


def _merge_detected_custom_providers(
    subs: list[dict[str, Any]],
    harness_statuses: list[HarnessStatus],
    dismissed: set[str],
) -> list[dict[str, Any]]:
    covered: set[str] = set()
    for sub in subs:
        if sub.get("id"):
            covered.add(str(sub["id"]).lower())
        for plist in (sub.get("provider_map") or {}).values():
            for p in plist:
                covered.add(str(p).lower())

    detected: dict[str, dict[str, Any]] = {}
    for hst in harness_statuses:
        label_by_target: dict[str, str] = {}
        for prof in hst.profiles:
            tgt = str(prof.metadata.get("target") or "").strip().lower()
            if tgt and prof.label and tgt not in label_by_target:
                label_by_target[tgt] = prof.label
        for raw_prov in hst.configured_providers:
            prov = str(raw_prov or "").strip()
            sid = prov.lower()
            if not sid or sid in covered or sid in dismissed:
                continue
            if not PROFILE_NAME_RE.match(sid):
                continue
            info = detected.setdefault(
                sid,
                {"raw": prov, "name": label_by_target.get(sid) or prov, "harnesses": []},
            )
            if hst.harness not in info["harnesses"]:
                info["harnesses"].append(hst.harness)

    merged = list(subs)
    for sid, info in detected.items():
        raw_prov = info["raw"]
        brand = sid if sid in BRAND_META else ("codex" if sid == "openai" else "custom")
        compat = [
            h
            for h in KNOWN_HARNESSES
            if h in info["harnesses"] or h in ("pi", "opencode", "hermes")
        ]
        merged.append(
            _normalize_sub_entry(
                {
                    "id": sid,
                    "name": info["name"],
                    "brand": brand,
                    "plan": "Detected custom provider",
                    "compatible_harnesses": compat,
                    "enabled_harnesses": list(info["harnesses"]),
                    "provider_map": {h: ([raw_prov] if h in compat else []) for h in KNOWN_HARNESSES},
                    "default_models": {},
                    "profile_map": {},
                }
            )
        )
    return merged


def _read_claude_live_identity(ctx: AdapterContext) -> str:
    meta_path = ctx.home / ".claude.json"
    if meta_path.is_symlink() or not meta_path.exists():
        return ""
    try:
        raw = read_json_object(meta_path)
    except AccountError:
        return ""
    oauth = raw.get("oauthAccount")
    if not isinstance(oauth, dict):
        return ""
    for key in ("emailAddress", "displayName"):
        val = oauth.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return ""


def _resolve_subscription_account(
    ctx: AdapterContext,
    sub: dict[str, Any],
    by_harness: dict[str, HarnessStatus],
) -> str:
    explicit = str(sub.get("account") or "").strip()
    if explicit:
        return explicit
    sub_name_low = str(sub.get("name") or "").strip().lower()
    pmap = sub.get("provider_map") or {}

    # 1) Claude: active vault profile + email (or live ~/.claude.json email)
    claude_st = by_harness.get("claude")
    if claude_st and _resolve_provider_for_harness(sub, claude_st) is not None:
        prof_name = str(claude_st.active_profile or "").strip()
        email = ""
        if prof_name:
            active_prof = next((p for p in claude_st.profiles if p.name == prof_name), None)
            if active_prof and active_prof.label:
                email = active_prof.label.strip()
        if not email:
            email = _read_claude_live_identity(ctx)
        if prof_name and email and prof_name.lower() != email.lower():
            return f"{prof_name} · {email}"
        if email or prof_name:
            return email or prof_name

    # 2) Antigravity / Gemini: active agy profile name
    agy_st = by_harness.get("agy")
    if agy_st and _resolve_provider_for_harness(sub, agy_st) is not None:
        prof_name = str(agy_st.active_profile or "").strip()
        if prof_name:
            return prof_name

    # 3) OpenCode native connection label (only when distinct from subscription name)
    oc_st = by_harness.get("opencode")
    oc_candidates = {str(p).lower() for p in pmap.get("opencode", [])}
    if oc_st and oc_candidates:
        matching = [
            p for p in oc_st.profiles
            if str(p.metadata.get("target") or "").lower() in oc_candidates
        ]
        chosen = next((p for p in matching if p.active), matching[0] if matching else None)
        if chosen is not None:
            conn_label = str(chosen.metadata.get("label") or "").strip()
            if conn_label and conn_label.lower() != sub_name_low:
                return conn_label

    # 4) Linked profile from profile_map
    for prof in (sub.get("profile_map") or {}).values():
        if isinstance(prof, str) and prof.strip():
            return prof.strip()
    return ""


def _resolve_provider_for_harness(sub: dict[str, Any], hst: HarnessStatus) -> str | None:
    candidates = [p.lower() for p in sub.get("provider_map", {}).get(hst.harness, [])]
    if not candidates:
        return None
    # Prefer active default provider if it matches
    if hst.default_provider and hst.default_provider.lower() in candidates:
        return hst.default_provider
    for configured in hst.configured_providers:
        if configured.lower() in candidates:
            return configured
    # Check native profile targets (e.g. OpenCode)
    for prof in hst.profiles:
        tgt = str(prof.metadata.get("target") or "")
        if tgt and tgt.lower() in candidates:
            return tgt
    return None


def enrich_subscriptions(
    ctx: AdapterContext,
    harness_statuses: list[HarnessStatus],
    *,
    include_usage: bool = True,
    refresh_usage: bool = False,
) -> list[dict[str, Any]]:
    base_subs, dismissed = _load_catalog(ctx)
    subs = _merge_detected_custom_providers(base_subs, harness_statuses, dismissed)
    by_harness = {st.harness: st for st in harness_statuses}
    usage_map = (
        collect_subscription_usage(ctx, harness_statuses, refresh=refresh_usage)
        if include_usage
        else {}
    )
    enriched: list[dict[str, Any]] = []
    for sub in subs:
        meta = BRAND_META.get(sub["brand"], BRAND_META["custom"])
        h_map: dict[str, dict[str, Any]] = {}
        active_harnesses: list[str] = []
        detected_harnesses: list[str] = []
        for hname in KNOWN_HARNESSES:
            hst = by_harness.get(hname)
            compat = hname in sub.get("compatible_harnesses", [])
            enabled = hname in sub.get("enabled_harnesses", [])
            candidates = [p.lower() for p in sub.get("provider_map", {}).get(hname, [])]
            resolved_prov = _resolve_provider_for_harness(sub, hst) if hst else None
            detected = resolved_prov is not None
            active = False
            if hst and detected:
                if hst.default_provider and hst.default_provider.lower() in candidates:
                    active = True
                elif hname == "claude" and (hst.active_profile or hst.configured_providers):
                    active = True
                elif hname == "agy" and bool(hst.active_profile):
                    active = True
            suggested: list[dict[str, Any]] = []
            if hst and candidates:
                for m in hst.available_models:
                    mp = str(m.get("provider") or "").lower()
                    if mp in candidates:
                        suggested.append(m)
            if detected:
                detected_harnesses.append(hname)
            if active:
                active_harnesses.append(hname)
            h_map[hname] = {
                "harness": hname,
                "installed": bool(hst.installed) if hst else False,
                "compatible": compat,
                "enabled": enabled,
                "detected": detected,
                "active": active,
                "provider": resolved_prov or (sub.get("provider_map", {}).get(hname, [None])[0] if sub.get("provider_map", {}).get(hname) else None),
                "current_model": hst.default_model if (hst and active) else None,
                "preferred_model": sub.get("default_models", {}).get(hname),
                "linked_profile": sub.get("profile_map", {}).get(hname),
                "suggested_models": suggested[:24],
                "login_hint": LOGIN_HINTS.get(hname, "Authenticate this harness first."),
            }
        enriched.append(
            {
                "id": sub["id"],
                "name": sub["name"],
                "brand": sub["brand"],
                "plan": sub["plan"],
                "account": _resolve_subscription_account(ctx, sub, by_harness),
                "icon": meta["icon"],
                "icon_tint": meta["icon_tint"],
                "accent": meta["accent"],
                "compatible_harnesses": list(sub["compatible_harnesses"]),
                "enabled_harnesses": list(sub["enabled_harnesses"]),
                "detected_harnesses": detected_harnesses,
                "active_harnesses": active_harnesses,
                "harnesses": h_map,
                "usage": usage_map.get(sub["id"]),
            }
        )
    return enriched


def toggle_subscription_harness(
    ctx: AdapterContext,
    sub_id: str,
    harness: str,
    *,
    state: bool | None = None,
    reg: AdapterRegistry | None = None,
) -> dict[str, Any]:
    sid = validate_profile_name(sub_id)
    if harness not in KNOWN_HARNESSES:
        raise AccountError(f"Unknown harness '{harness}'. Available: {', '.join(KNOWN_HARNESSES)}")
    with ctx.lock():
        subs, dismissed = _load_catalog(ctx)
        target = next((s for s in subs if s["id"] == sid), None)
        if target is None and reg is not None:
            merged = _merge_detected_custom_providers(subs, [a.status() for a in reg.all()], dismissed)
            detected_target = next((s for s in merged if s["id"] == sid), None)
            if detected_target is not None:
                subs.append(detected_target)
                target = detected_target
        if target is None:
            raise AccountError(f"Subscription '{sid}' not found.")
        enabled_list = list(target["enabled_harnesses"])
        currently_on = harness in enabled_list
        desired = (not currently_on) if state is None else bool(state)
        if desired and harness not in target.get("compatible_harnesses", KNOWN_HARNESSES):
            raise AccountError(f"Subscription '{target['name']}' is not compatible with {harness}.")
        if desired and harness not in enabled_list:
            enabled_list.append(harness)
        elif not desired and harness in enabled_list:
            enabled_list.remove(harness)
        target["enabled_harnesses"] = enabled_list
        _save_catalog(ctx, subs, dismissed)
    action = "Enabled" if desired else "Disabled"
    return {
        "ok": True,
        "subscription": sid,
        "harness": harness,
        "enabled": desired,
        "enabled_harnesses": enabled_list,
        "message": f"{action} '{target['name']}' for {harness}.",
    }


def add_subscription(
    ctx: AdapterContext,
    sub_id: str,
    *,
    name: str,
    brand: str = "custom",
    plan: str = "",
    account: str = "",
    harnesses: list[str] | None = None,
    provider: str | None = None,
) -> dict[str, Any]:
    sid = validate_profile_name(sub_id)
    clean_name = (name or "").strip()
    if not clean_name:
        raise AccountError("Subscription display name cannot be empty.")
    clean_brand = (brand or "custom").strip().lower()
    if clean_brand not in BRAND_META:
        raise AccountError(f"Unknown brand '{brand}'. Supported: {', '.join(sorted(BRAND_META))}")
    prov = validate_provider_id(provider) if provider else sid
    enabled: list[str] = []
    for h in harnesses or ["pi", "opencode", "hermes"]:
        if h not in KNOWN_HARNESSES:
            raise AccountError(f"Unknown harness '{h}'. Available: {', '.join(KNOWN_HARNESSES)}")
        if h not in enabled:
            enabled.append(h)
    with ctx.lock():
        subs, dismissed = _load_catalog(ctx)
        if any(s["id"] == sid for s in subs):
            raise AccountError(f"Subscription '{sid}' already exists.")
        entry = _normalize_sub_entry(
            {
                "id": sid,
                "name": clean_name,
                "brand": clean_brand,
                "plan": plan.strip(),
                "account": account.strip(),
                "compatible_harnesses": list(KNOWN_HARNESSES),
                "enabled_harnesses": enabled,
                "provider_map": {h: [prov] for h in KNOWN_HARNESSES},
                "default_models": {},
                "profile_map": {},
            }
        )
        subs.append(entry)
        dismissed.discard(sid.lower())
        _save_catalog(ctx, subs, dismissed)
    return {
        "ok": True,
        "subscription": entry,
        "message": f"Added subscription '{clean_name}' ({sid}).",
    }


def remove_subscription(
    ctx: AdapterContext, sub_id: str, *, reg: AdapterRegistry | None = None
) -> dict[str, Any]:
    sid = validate_profile_name(sub_id)
    with ctx.lock():
        subs, dismissed = _load_catalog(ctx)
        kept = [s for s in subs if s["id"] != sid]
        found_detected = False
        if len(kept) == len(subs) and reg is not None:
            merged = _merge_detected_custom_providers(subs, [a.status() for a in reg.all()], dismissed)
            found_detected = any(s["id"] == sid for s in merged)
        if len(kept) == len(subs) and not found_detected:
            raise AccountError(f"Subscription '{sid}' not found.")
        dismissed.add(sid.lower())
        _save_catalog(ctx, kept, dismissed)
    return {
        "ok": True,
        "subscription": sid,
        "message": f"Removed subscription '{sid}' from vault catalog.",
    }


def apply_subscription(
    ctx: AdapterContext,
    reg: AdapterRegistry,
    sub_id: str,
    harness: str,
    *,
    model: str | None = None,
    profile: str | None = None,
) -> dict[str, Any]:
    sid = validate_profile_name(sub_id)
    adapter = reg.get(harness)
    base_subs, dismissed = _load_catalog(ctx)
    sub = next((s for s in base_subs if s["id"] == sid), None)
    if sub is None:
        merged = _merge_detected_custom_providers(base_subs, [a.status() for a in reg.all()], dismissed)
        sub = next((s for s in merged if s["id"] == sid), None)
    if sub is None:
        raise AccountError(f"Subscription '{sid}' not found.")
    if harness not in sub.get("compatible_harnesses", KNOWN_HARNESSES):
        raise AccountError(f"Subscription '{sub['name']}' is not compatible with {harness}.")

    st = adapter.status()
    resolved_prov = _resolve_provider_for_harness(sub, st)
    target_profile = profile or sub.get("profile_map", {}).get(harness)

    # Verify credentials/provider exist before mutating any live config
    if harness == "claude":
        if target_profile:
            sw = adapter.use_profile(target_profile)
        elif not resolved_prov:
            raise AccountError(
                f"Claude Code has no active credentials for '{sub['name']}'. {LOGIN_HINTS['claude']}"
            )
        else:
            sw = None
        model_res = None
        chosen_model = model or sub.get("default_models", {}).get(harness)
        if chosen_model:
            model_res = adapter.set_default_model(chosen_model, provider="anthropic")
        _ensure_enabled_and_remember(ctx, sid, harness, chosen_model, target_profile, sub)
        return {
            "ok": True,
            "subscription": sid,
            "harness": harness,
            "provider": "anthropic",
            "model": (model_res.details.get("model") if model_res else st.default_model),
            "profile": (sw.profile if sw else st.active_profile),
            "message": model_res.message if model_res else (sw.message if sw else f"Claude Code is using '{sub['name']}'."),
        }

    if harness == "codex":
        if target_profile:
            sw = adapter.use_profile(target_profile)
        elif not resolved_prov:
            raise AccountError(
                f"Codex has no active credentials for '{sub['name']}'. {LOGIN_HINTS['codex']}"
            )
        else:
            sw = None
        model_res = None
        chosen_model = model or sub.get("default_models", {}).get(harness)
        if chosen_model:
            model_res = adapter.set_default_model(chosen_model, provider="codex")
        _ensure_enabled_and_remember(ctx, sid, harness, chosen_model, target_profile, sub)
        return {
            "ok": True,
            "subscription": sid,
            "harness": harness,
            "provider": "codex",
            "model": (model_res.details.get("model") if model_res else st.default_model),
            "profile": (sw.profile if sw else st.active_profile),
            "message": model_res.message if model_res else (sw.message if sw else f"Codex is using '{sub['name']}'."),
        }

    if harness == "agy":
        if not resolved_prov and not target_profile:
            raise AccountError(
                f"No Antigravity profile found for '{sub['name']}'. {LOGIN_HINTS['agy']}"
            )
        sw = adapter.use_profile(target_profile) if target_profile else None
        _ensure_enabled_and_remember(ctx, sid, harness, None, target_profile, sub)
        return {
            "ok": True,
            "subscription": sid,
            "harness": harness,
            "provider": "antigravity",
            "profile": sw.profile if sw else st.active_profile,
            "message": sw.message if sw else f"Antigravity is active with '{sub['name']}' ({st.active_profile or 'default'}).",
        }

    if resolved_prov is None:
        hint = LOGIN_HINTS.get(harness, "Authenticate this provider in the harness first.")
        raise AccountError(
            f"{adapter.display_name} does not have '{sub['name']}' configured yet. {hint}"
        )

    chosen_model = model or sub.get("default_models", {}).get(harness)
    if not chosen_model:
        # Keep current model if harness is already on this provider, else pick first matching model
        if st.default_provider and st.default_provider.lower() == resolved_prov.lower() and st.default_model:
            chosen_model = st.default_model
        else:
            matching = [
                m["id"]
                for m in st.available_models
                if str(m.get("provider") or "").lower() == resolved_prov.lower()
            ]
            if matching:
                chosen_model = matching[0]
    if not chosen_model:
        raise AccountError(
            f"No models discovered for provider '{resolved_prov}' on {adapter.display_name}. Pass --model <model_id>."
        )

    # Optional profile swap only after model resolution succeeds
    sw_msg: str | None = None
    if target_profile:
        sw_res = adapter.use_profile(target_profile)
        sw_msg = sw_res.message
    elif harness == "opencode":
        # Switch native integration connection if an inactive connection matches this provider
        cand_profs = [p for p in st.profiles if str(p.metadata.get("target") or "").lower() == resolved_prov.lower()]
        if cand_profs and not any(p.active for p in cand_profs):
            sw_res = adapter.use_profile(cand_profs[0].name)
            sw_msg = sw_res.message

    model_res = adapter.set_default_model(chosen_model, provider=resolved_prov)
    _ensure_enabled_and_remember(ctx, sid, harness, model_res.details.get("model"), target_profile, sub)
    return {
        "ok": True,
        "subscription": sid,
        "harness": harness,
        "provider": model_res.details.get("provider") or resolved_prov,
        "model": model_res.details.get("model") or chosen_model,
        "backup_path": model_res.backup_path,
        "message": f"{sw_msg} {model_res.message}" if sw_msg else model_res.message,
    }


def _ensure_enabled_and_remember(
    ctx: AdapterContext,
    sub_id: str,
    harness: str,
    model: str | None,
    profile: str | None,
    sub_template: dict[str, Any] | None = None,
) -> None:
    with ctx.lock():
        subs, dismissed = _load_catalog(ctx)
        target = next((s for s in subs if s["id"] == sub_id), None)
        if target is None and sub_template is not None:
            target = copy.deepcopy(sub_template)
            subs.append(target)
        if target is None:
            return
        if harness not in target["enabled_harnesses"]:
            target["enabled_harnesses"].append(harness)
        if model:
            target["default_models"][harness] = model
        if profile:
            target["profile_map"][harness] = profile
        _save_catalog(ctx, subs, dismissed)
