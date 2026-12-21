"""Command-line interface for herdr-accounts."""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Any, Sequence

from . import __version__
from .adapters.base import AdapterContext
from .fs_safe import check_vault_permissions
from .installer import install_herdr
from .models import AccountError
from .registry import AdapterRegistry, build_registry
from .subscriptions import (
    add_subscription,
    apply_subscription,
    enrich_subscriptions,
    remove_subscription,
    toggle_subscription_harness,
)
from .usage import collect_subscription_usage


def _add_json_flag(p: argparse.ArgumentParser) -> None:
    p.add_argument("--json", action="store_true", help="Emit machine-readable JSON output")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="herdr-accounts",
        description="Manage and switch accounts across coding agent harnesses (Claude Code, Pi, OpenCode, Hermes, agy, dsh, Codex).",
    )
    parser.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)

    p_status = sub.add_parser("status", help="Show status and profiles for all or one harness")
    p_status.add_argument("--harness", help="Filter to a single harness")
    p_status.add_argument("--refresh-usage", action="store_true", help="Bypass usage cache and fetch live quota/stats")
    _add_json_flag(p_status)

    p_list = sub.add_parser("list", help="List profiles for all harnesses or one harness")
    p_list.add_argument("harness", nargs="?", help="Optional harness name")
    _add_json_flag(p_list)

    p_save = sub.add_parser("save", help="Snapshot the currently active live account into a named profile")
    p_save.add_argument("harness", help="Harness name")
    p_save.add_argument("profile", help="Profile name to save as")
    _add_json_flag(p_save)

    p_add = sub.add_parser("add", help="Initialize a new isolated profile (or start login for agy)")
    p_add.add_argument("harness", help="Harness name")
    p_add.add_argument("profile", help="Profile name to create")
    _add_json_flag(p_add)

    p_use = sub.add_parser("use", help="Switch the global default account for a harness")
    p_use.add_argument("harness", help="Harness name")
    p_use.add_argument("profile", help="Profile name to activate globally")
    _add_json_flag(p_use)

    p_run = sub.add_parser("run", help="Launch a harness isolated to a specific profile (execvp)")
    p_run.add_argument("harness", help="Harness name")
    p_run.add_argument("profile", help="Profile name")
    p_run.add_argument("--dry-run", action="store_true", help="Print launch command and env overrides without executing")
    _add_json_flag(p_run)
    p_run.add_argument("extra", nargs="*", help="Extra arguments forwarded to the harness (use -- before flags)")

    p_rm = sub.add_parser("remove", help="Remove a saved profile from the vault")
    p_rm.add_argument("harness", help="Harness name")
    p_rm.add_argument("profile", help="Profile name to remove")
    _add_json_flag(p_rm)

    p_model = sub.add_parser("model", help="Show or set the default model/provider for a harness")
    p_model.add_argument("harness", help="Harness name")
    p_model.add_argument("model", nargs="?", help="Default model ID to set (omit to inspect current & available models)")
    p_model.add_argument("--provider", help="Optional provider ID (e.g. antigravity, opencode-go, anthropic)")
    _add_json_flag(p_model)

    p_subs = sub.add_parser("subs", help="List subscriptions and per-harness availability")
    p_subs.add_argument("--refresh-usage", action="store_true", help="Bypass usage cache and fetch live quota/stats")
    _add_json_flag(p_subs)

    p_usage = sub.add_parser("usage", help="Show subscription quota and usage metrics (Claude, Gemini Pro, OpenCode Go, Codex)")
    p_usage.add_argument("--refresh", action="store_true", help="Bypass usage cache and fetch live quota/stats")
    _add_json_flag(p_usage)

    p_sub_tog = sub.add_parser("sub-toggle", help="Enable, disable, or toggle a subscription on a harness")
    p_sub_tog.add_argument("subscription", help="Subscription ID (e.g. claude, gemini, opencode-go)")
    p_sub_tog.add_argument("harness", help="Harness name (claude, pi, opencode, hermes, agy, dsh, codex)")
    tog_grp = p_sub_tog.add_mutually_exclusive_group()
    tog_grp.add_argument("--on", action="store_true", help="Explicitly enable")
    tog_grp.add_argument("--off", action="store_true", help="Explicitly disable")
    _add_json_flag(p_sub_tog)

    p_sub_apply = sub.add_parser("sub-apply", help="Apply a subscription as default provider/account on a harness")
    p_sub_apply.add_argument("subscription", help="Subscription ID")
    p_sub_apply.add_argument("harness", help="Target harness name")
    p_sub_apply.add_argument("--model", help="Optional default model ID to set simultaneously")
    p_sub_apply.add_argument("--profile", help="Optional account profile slug to activate")
    _add_json_flag(p_sub_apply)

    p_sub_add = sub.add_parser("sub-add", help="Add a custom subscription to the vault catalog")
    p_sub_add.add_argument("subscription", help="Subscription slug ID")
    p_sub_add.add_argument("--name", required=True, help="Display name")
    p_sub_add.add_argument("--brand", default="custom", help="Logo brand (claude, gemini, opencode, antigravity, codex, grok, ollama, custom)")
    p_sub_add.add_argument("--plan", default="", help="Plan subtitle")
    p_sub_add.add_argument("--account", default="", help="Account identifier (email, username, or profile label)")
    p_sub_add.add_argument("--provider", help="Provider key mapped on harnesses (default: subscription ID)")
    p_sub_add.add_argument("--harnesses", help="Comma-separated enabled harnesses")
    _add_json_flag(p_sub_add)

    p_sub_rm = sub.add_parser("sub-remove", help="Remove a subscription from the vault catalog")
    p_sub_rm.add_argument("subscription", help="Subscription slug ID")
    _add_json_flag(p_sub_rm)

    p_doc = sub.add_parser("doctor", help="Check harness binaries, vault permissions, and adapter health")
    p_doc.add_argument("harness", nargs="?", help="Optional harness name")
    _add_json_flag(p_doc)

    p_inst = sub.add_parser("install-herdr", help="Install CLI, herdr-app side-panel mod, cloned layout, and shortcuts")
    p_inst.add_argument("--bin-dir", type=Path, help="Directory for CLI symlink (default ~/.local/bin)")
    p_inst.add_argument("--herdr-dir", type=Path, help="herdr-app config dir (default ~/.config/herdr-app)")
    p_inst.add_argument("--key", default="ctrl-shift-a", help="Keybinding chord (default ctrl-shift-a)")
    p_inst.add_argument("--layout-name", default="herdr-accounts", help="Cloned layout name with docked side panel (default herdr-accounts)")
    p_inst.add_argument("--no-layout", action="store_true", help="Skip creating the cloned side-panel layout")
    p_inst.add_argument("--copy-mod", action="store_true", help="Copy mod files instead of symlinking")
    _add_json_flag(p_inst)

    return parser


def _print_json(payload: Any) -> None:
    print(json.dumps(payload, indent=2))


def _print_status_human(statuses: list[dict[str, Any]]) -> None:
    for st in statuses:
        inst = "installed" if st["installed"] else "not installed"
        active = st["active_profile"] or "none"
        model_part = ""
        if st.get("default_model"):
            prov = st.get("default_provider")
            m = st["default_model"]
            model_part = f" | model: {m}" if (not prov or m.startswith(f"{prov}/")) else f" | model: {prov}/{m}"
        print(f"{st['display_name']} ({st['harness']}) [{inst}] — active: {active}{model_part}")
        if not st["profiles"]:
            print("  (no profiles yet)")
        for p in st["profiles"]:
            mark = "*" if p["active"] else " "
            detail = f" — {p['detail']}" if p.get("detail") else ""
            print(f"  {mark} {p['name']} [{p['source']}]{detail}")
        for w in st.get("warnings", []):
            print(f"  ! {w}")


def _repo_root() -> Path:
    return Path(__file__).resolve().parents[2]


def dispatch(args: argparse.Namespace, reg: AdapterRegistry, ctx: AdapterContext) -> int:
    cmd = args.command
    as_json = bool(getattr(args, "json", False))

    if cmd == "status":
        all_objs = [a.status() for a in reg.all()]
        if args.harness:
            target = reg.get(args.harness)
            shown = [st.to_dict() for st in all_objs if st.harness == target.name]
        else:
            shown = [st.to_dict() for st in all_objs]
        subs = enrich_subscriptions(ctx, all_objs, refresh_usage=bool(getattr(args, "refresh_usage", False)))
        if as_json:
            _print_json({"ok": True, "harnesses": shown, "subscriptions": subs})
        else:
            _print_status_human(shown)
        return 0

    if cmd == "list":
        if args.harness:
            st = reg.get(args.harness).status().to_dict()
            if as_json:
                _print_json({"ok": True, **st})
            else:
                _print_status_human([st])
            return 0
        statuses = [a.status().to_dict() for a in reg.all()]
        if as_json:
            _print_json({"ok": True, "harnesses": statuses})
        else:
            _print_status_human(statuses)
        return 0

    if cmd == "save":
        res = reg.get(args.harness).save_current(args.profile).to_dict()
        if as_json:
            _print_json({"ok": True, **res})
        else:
            print(res["message"])
        return 0

    if cmd == "add":
        res = reg.get(args.harness).add_profile(args.profile).to_dict()
        if as_json:
            _print_json({"ok": True, **res})
        else:
            print(res["message"])
            if res.get("details", {}).get("url"):
                print(f"Login URL: {res['details']['url']}")
        return 0

    if cmd == "use":
        res = reg.get(args.harness).use_profile(args.profile).to_dict()
        if as_json:
            _print_json({"ok": True, **res})
        else:
            print(res["message"])
        return 0

    if cmd == "remove":
        res = reg.get(args.harness).remove_profile(args.profile).to_dict()
        if as_json:
            _print_json({"ok": True, **res})
        else:
            print(res["message"])
        return 0

    if cmd == "run":
        extra = list(args.extra or [])
        if extra and extra[0] == "--":
            extra = extra[1:]
        spec = reg.get(args.harness).launch_spec(args.profile, extra)
        if args.dry_run:
            if as_json:
                _print_json({"ok": True, **spec.to_dict()})
            else:
                env_parts = [f"{k}={v}" for k, v in spec.env_overrides.items()]
                prefix = (" ".join(env_parts) + " ") if env_parts else ""
                print(f"{prefix}{' '.join(spec.argv)}")
            return 0
        env = os.environ.copy()
        env.update(spec.env_overrides)
        os.execvpe(spec.argv[0], spec.argv, env)
        return 0

    if cmd == "model":
        adapter = reg.get(args.harness)
        if not args.model:
            st = adapter.status()
            payload = {
                "ok": True,
                "harness": st.harness,
                "default_provider": st.default_provider,
                "default_model": st.default_model,
                "available_models": st.available_models,
                "configured_providers": st.configured_providers,
            }
            if as_json:
                _print_json(payload)
            else:
                cur = st.default_model or "none"
                prov = st.default_provider or "none"
                print(f"{st.display_name}: provider={prov}, model={cur} ({len(st.available_models)} available)")
            return 0
        res = adapter.set_default_model(args.model, provider=args.provider).to_dict()
        if as_json:
            _print_json({"ok": True, **res})
        else:
            print(res["message"])
        return 0

    if cmd == "subs":
        all_objs = [a.status() for a in reg.all()]
        subs = enrich_subscriptions(ctx, all_objs, refresh_usage=bool(getattr(args, "refresh_usage", False)))
        if as_json:
            _print_json({"ok": True, "subscriptions": subs})
        else:
            for s in subs:
                en = ", ".join(s["enabled_harnesses"]) or "none"
                act = ", ".join(s["active_harnesses"]) or "none"
                u = s.get("usage")
                usage_part = ""
                if isinstance(u, dict) and u.get("available"):
                    if u.get("kind") == "quota" and u.get("windows"):
                        usage_part = " | " + ", ".join(f"{w['label']} {w['percent_used']}%" for w in u["windows"])
                    elif u.get("kind") == "stats" and isinstance(u.get("metrics"), dict):
                        m = u["metrics"]
                        tot = m.get("input_tokens", 0) + m.get("output_tokens", 0) + m.get("reasoning_tokens", 0)
                        usage_part = f" | 7d: {tot:,} tok ({m.get('prompts', 0)} prompts)"
                acct_part = f" [{s['account']}]" if s.get("account") else ""
                print(f"{s['name']}{acct_part} ({s['id']}) — enabled: [{en}] | active: [{act}]{usage_part}")
        return 0

    if cmd == "usage":
        all_objs = [a.status() for a in reg.all()]
        usage_map = collect_subscription_usage(ctx, all_objs, refresh=bool(getattr(args, "refresh", False)))
        if as_json:
            _print_json({"ok": True, "usage": usage_map})
        else:
            if not usage_map:
                print("No usage data available.")
            for sid, u in usage_map.items():
                if u.get("kind") == "quota":
                    parts = ", ".join(f"{w['label']} {w['percent_used']}%" for w in u.get("windows", []))
                    stale = " (stale)" if u.get("stale") else ""
                    print(f"{sid}: {parts}{stale} [{u.get('source')}]")
                elif u.get("kind") == "stats":
                    m = u.get("metrics", {})
                    tot = m.get("input_tokens", 0) + m.get("output_tokens", 0) + m.get("reasoning_tokens", 0)
                    print(f"{sid}: 7d {tot:,} tok, {m.get('cache_read_tokens', 0):,} cache, {m.get('prompts', 0)} prompts [{u.get('source')}]")
        return 0

    if cmd == "sub-toggle":
        desired = True if args.on else (False if args.off else None)
        res = toggle_subscription_harness(ctx, args.subscription, args.harness, state=desired, reg=reg)
        if as_json:
            _print_json(res)
        else:
            print(res["message"])
        return 0

    if cmd == "sub-apply":
        res = apply_subscription(
            ctx,
            reg,
            args.subscription,
            args.harness,
            model=args.model,
            profile=args.profile,
        )
        if as_json:
            _print_json(res)
        else:
            print(res["message"])
        return 0

    if cmd == "sub-add":
        harnesses_arg = [h.strip() for h in args.harnesses.split(",") if h.strip()] if args.harnesses else None
        res = add_subscription(
            ctx,
            args.subscription,
            name=args.name,
            brand=args.brand,
            plan=args.plan,
            account=args.account,
            harnesses=harnesses_arg,
            provider=args.provider,
        )
        if as_json:
            _print_json(res)
        else:
            print(res["message"])
        return 0

    if cmd == "sub-remove":
        res = remove_subscription(ctx, args.subscription, reg=reg)
        if as_json:
            _print_json(res)
        else:
            print(res["message"])
        return 0

    if cmd == "doctor":
        adapters = [reg.get(args.harness)] if args.harness else reg.all()
        checks = [a.doctor() for a in adapters]
        vault_warnings = check_vault_permissions(ctx.vault_root)
        payload = {
            "ok": True,
            "vault_root": str(ctx.vault_root),
            "vault_warnings": vault_warnings,
            "checks": checks,
        }
        if as_json:
            _print_json(payload)
        else:
            print(f"Vault: {ctx.vault_root}")
            for vw in vault_warnings:
                print(f"  ! {vw}")
            for c in checks:
                state = "ok" if c["installed"] else "missing"
                print(f"- {c['harness']}: {state} (profiles: {c['profile_count']}, active: {c['active_profile'] or 'none'})")
                for w in c.get("warnings", []):
                    print(f"    ! {w}")
        return 0

    if cmd == "install-herdr":
        bin_dir = args.bin_dir or (ctx.home / ".local" / "bin")
        herdr_dir = args.herdr_dir or (ctx.home / ".config" / "herdr-app")
        res = install_herdr(
            _repo_root(),
            bin_dir=bin_dir,
            herdr_dir=herdr_dir,
            key_chord=args.key,
            layout_name=args.layout_name,
            install_layout=not args.no_layout,
            copy_mod=bool(args.copy_mod),
        )
        if as_json:
            _print_json(res)
        else:
            print(f"CLI:    {res['cli_link']}")
            print(f"Mod:    {res['mod_link']}")
            if res.get("layout_path"):
                print(f"Layout: {res['layout_path']} (switch via Ctrl+Shift+L or herdr-app do layout.switch --name {res['layout_name']})")
            print(f"Keys:   {res['keys_path']} ({res['key_chord']} -> {res['action']})")
            if res.get("layout_action"):
                print(f"Panel:  layout:{res['layout_name']} ({res['key_chord']} -> {res['layout_action']})")
            if res["keys_backup"]:
                print(f"Backup: {res['keys_backup']}")
        return 0

    raise AccountError(f"Unknown command: {cmd}")


def _parse_run_args(parser: argparse.ArgumentParser, raw_argv: list[str]) -> argparse.Namespace:
    """Parse 'run' own flags without reordering forwarded harness flags/values."""
    rest = raw_argv[1:]
    run_flags: list[str] = []
    positionals: list[str] = []
    extra: list[str] = []
    i = 0
    while i < len(rest):
        tok = rest[i]
        if tok == "--":
            extra = rest[i + 1 :]
            break
        if tok in ("-h", "--help"):
            return parser.parse_args(["run", tok])
        if tok in ("--dry-run", "--json"):
            run_flags.append(tok)
            i += 1
            continue
        if len(positionals) < 2 and not tok.startswith("-"):
            positionals.append(tok)
            i += 1
            continue
        extra = rest[i:]
        break
    args = parser.parse_args(["run", *run_flags, *positionals])
    args.extra = extra
    return args


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    raw_argv = list(argv) if argv is not None else sys.argv[1:]
    if raw_argv and raw_argv[0] == "run":
        args = _parse_run_args(parser, raw_argv)
    else:
        args = parser.parse_args(raw_argv)
    as_json = bool(getattr(args, "json", False))
    ctx = AdapterContext()
    reg = build_registry(ctx)
    try:
        return dispatch(args, reg, ctx)
    except AccountError as exc:
        if as_json:
            _print_json({"ok": False, "error": str(exc)})
        else:
            print(f"error: {exc}", file=sys.stderr)
        return exc.exit_code
