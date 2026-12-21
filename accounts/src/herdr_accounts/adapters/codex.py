"""OpenAI Codex harness adapter (global auth swap + isolated CODEX_HOME)."""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import re
import shutil
import tomllib
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from ..fs_safe import (
    atomic_copy_file,
    atomic_write_text,
    backup_files,
    ensure_private_dir,
    read_json_object,
    resolve_vault_profile_dir,
    sync_shared_symlinks,
)
from ..models import (
    AccountError,
    AccountProfile,
    AdapterCapabilities,
    HarnessStatus,
    LaunchSpec,
    SwitchResult,
    validate_model_id,
    validate_profile_name,
    validate_provider_id,
)
from .base import HarnessAdapter

SHARED_ENTRIES = ("config.toml", "skills", "plugins", "models_cache.json", "version.json")
CURATED_MODELS = ("gpt-5.4", "gpt-5.3-codex", "o3", "o4-mini")
TOP_LEVEL_MODEL_RE = re.compile(r"^\s*model\s*=")


def _decode_jwt_claims(token: Any) -> dict[str, Any]:
    if not isinstance(token, str):
        return {}
    parts = token.split(".")
    if len(parts) < 2 or not parts[1]:
        return {}
    segment = parts[1]
    padded = segment + "=" * (-len(segment) % 4)
    try:
        raw = base64.urlsafe_b64decode(padded.encode("ascii"))
        data = json.loads(raw.decode("utf-8"))
    except (ValueError, binascii.Error, UnicodeEncodeError, UnicodeDecodeError, json.JSONDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


def _extract_auth_metadata(raw: Any) -> dict[str, Any]:
    empty = {
        "email": "",
        "name": "",
        "plan_type": "",
        "account_id": "",
        "chatgpt_account_id": "",
        "auth_mode": "",
        "account_label": "",
        "configured": False,
    }
    if not isinstance(raw, dict) or not raw:
        return empty
    tokens = raw.get("tokens") if isinstance(raw.get("tokens"), dict) else {}
    api_key = raw.get("OPENAI_API_KEY")
    auth_mode = raw.get("auth_mode") if isinstance(raw.get("auth_mode"), str) else ""
    claims = _decode_jwt_claims(tokens.get("id_token"))
    auth_claim = claims.get("https://api.openai.com/auth")
    if not isinstance(auth_claim, dict):
        auth_claim = {}
    email = claims.get("email") if isinstance(claims.get("email"), str) else ""
    name = claims.get("name") if isinstance(claims.get("name"), str) else ""
    plan_type = auth_claim.get("chatgpt_plan_type") if isinstance(auth_claim.get("chatgpt_plan_type"), str) else ""
    chatgpt_account_id = (
        auth_claim.get("chatgpt_account_id") if isinstance(auth_claim.get("chatgpt_account_id"), str) else ""
    )
    token_account_id = tokens.get("account_id") if isinstance(tokens.get("account_id"), str) else ""
    account_id = token_account_id or chatgpt_account_id
    has_tokens = bool(tokens.get("access_token") or tokens.get("id_token"))
    has_api_key = isinstance(api_key, str) and bool(api_key.strip())
    configured = has_tokens or has_api_key
    if email:
        label = email
    elif account_id:
        label = account_id
    elif has_api_key:
        label = "API Key"
    else:
        label = auth_mode
    return {
        "email": email,
        "name": name,
        "plan_type": plan_type,
        "account_id": account_id,
        "chatgpt_account_id": chatgpt_account_id,
        "auth_mode": auth_mode,
        "account_label": label,
        "configured": configured,
    }


def _identity_key(meta: dict[str, Any]) -> tuple[str, str, str] | None:
    account_id = str(meta.get("account_id") or "")
    email = str(meta.get("email") or "")
    if not account_id and not email:
        return None
    return (account_id, email, str(meta.get("auth_mode") or ""))


class CodexAdapter(HarnessAdapter):
    name = "codex"
    display_name = "Codex"
    binary_name = "codex"
    capabilities = AdapterCapabilities(
        global_swap=True,
        isolated_launch=True,
        native_profiles=False,
        health_check=False,
        model_config=True,
    )

    @property
    def live_dir(self) -> Path:
        return self.ctx.home / ".codex"

    @property
    def live_auth(self) -> Path:
        return self.live_dir / "auth.json"

    @property
    def live_config(self) -> Path:
        return self.live_dir / "config.toml"

    @property
    def live_models_cache(self) -> Path:
        return self.live_dir / "models_cache.json"

    def _profile_dir(self, profile: str, *, must_exist: bool = False) -> Path:
        return resolve_vault_profile_dir(self.ctx.vault_root, self.name, profile, must_exist=must_exist)

    @staticmethod
    def _reject_symlink(*paths: Path) -> None:
        for path in paths:
            if path.is_symlink():
                raise AccountError(f"Refusing symlink for Codex path: {path}")

    def _read_auth_metadata(self, path: Path) -> dict[str, Any]:
        if path.is_symlink() or not path.exists() or not path.is_file():
            return _extract_auth_metadata({})
        try:
            raw = read_json_object(path)
        except AccountError:
            return _extract_auth_metadata({})
        return _extract_auth_metadata(raw)

    def _read_live_metadata(self) -> dict[str, Any]:
        if self.live_dir.is_symlink() or self.live_auth.is_symlink():
            return _extract_auth_metadata({})
        return self._read_auth_metadata(self.live_auth)

    def _fingerprint(self, path: Path) -> str | None:
        if path.is_symlink() or not path.exists() or not path.is_file():
            return None
        try:
            return hashlib.sha256(path.read_bytes()).hexdigest()
        except OSError:
            return None

    def _profile_auth_path(self, pdir: Path) -> Path:
        codex_home = pdir / "codex_home"
        iso_auth = codex_home / "auth.json"
        snap_auth = pdir / "auth.json"
        self._reject_symlink(pdir, codex_home, iso_auth, snap_auth)
        if iso_auth.exists() and (not snap_auth.exists() or iso_auth.stat().st_mtime > snap_auth.stat().st_mtime):
            return iso_auth
        return snap_auth

    def _profile_auth_metadata(self, pdir: Path) -> dict[str, Any]:
        try:
            auth_path = self._profile_auth_path(pdir)
        except AccountError:
            return _extract_auth_metadata({})
        return self._read_auth_metadata(auth_path)

    def _sync_shared_symlinks(self, pdir: Path) -> Path:
        codex_home = ensure_private_dir(pdir / "codex_home", root=self.ctx.vault_root)
        safe_names = [name for name in SHARED_ENTRIES if not (self.live_dir / name).is_symlink()]
        sync_shared_symlinks(self.live_dir, codex_home, safe_names)
        return codex_home

    def _read_default_model(self) -> str | None:
        if self.live_dir.is_symlink() or self.live_config.is_symlink() or not self.live_config.exists():
            return None
        try:
            data = tomllib.loads(self.live_config.read_text(encoding="utf-8"))
        except (OSError, tomllib.TOMLDecodeError, UnicodeDecodeError):
            return None
        value = data.get("model")
        return value.strip() if isinstance(value, str) and value.strip() else None

    def _available_models(self, current: str | None) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        seen: set[tuple[str, str]] = set()

        def add(mid: str, label: str | None = None) -> None:
            clean = mid.strip() if isinstance(mid, str) else ""
            if not clean:
                return
            key = ("codex", clean)
            if key in seen:
                return
            seen.add(key)
            out.append({"id": clean, "name": (label.strip() if isinstance(label, str) and label.strip() else clean), "provider": "codex"})

        if current:
            add(current)
        cache_entries: list[dict[str, Any]] = []
        if not self.live_dir.is_symlink() and not self.live_models_cache.is_symlink() and self.live_models_cache.exists():
            try:
                raw = read_json_object(self.live_models_cache)
            except AccountError:
                raw = {}
            models = raw.get("models")
            if isinstance(models, list):
                for item in models:
                    if not isinstance(item, dict):
                        continue
                    slug = item.get("slug")
                    if not isinstance(slug, str) or not slug.strip():
                        continue
                    display = item.get("display_name") if isinstance(item.get("display_name"), str) else ""
                    cache_entries.append({"id": slug.strip(), "name": display.strip() or slug.strip(), "provider": "codex"})
        if cache_entries:
            for entry in cache_entries:
                key = ("codex", entry["id"])
                if key in seen:
                    continue
                seen.add(key)
                out.append(entry)
        else:
            for mid in CURATED_MODELS:
                add(mid)
        return out

    def status(self) -> HarnessStatus:
        binary = self.resolve_binary()
        live_meta = self._read_live_metadata()
        default_model = self._read_default_model()
        models = self._available_models(default_model)
        live_fp = self._fingerprint(self.live_auth) if not self.live_dir.is_symlink() else None
        live_identity = _identity_key(live_meta)
        root = self.ctx.profiles_dir(self.name)
        profiles: list[AccountProfile] = []
        active_name: str | None = None
        if root.exists() and not root.is_symlink():
            for pdir in sorted([p for p in root.iterdir() if p.is_dir() and not p.is_symlink()], key=lambda p: p.name):
                meta = self._profile_auth_metadata(pdir)
                active = False
                if live_fp is not None:
                    profile_fp = self._fingerprint(self._profile_auth_path_safe(pdir))
                    if profile_fp is not None and profile_fp == live_fp:
                        active = True
                if not active and live_identity is not None:
                    profile_identity = _identity_key(meta)
                    if profile_identity is not None and profile_identity == live_identity:
                        active = True
                if active and active_name is None:
                    active_name = pdir.name
                configured = bool(meta.get("configured"))
                label = str(meta.get("account_label") or "")
                detail = label or ("credentials stored" if configured else "empty — launch isolated to log in")
                profiles.append(
                    AccountProfile(
                        harness=self.name,
                        name=pdir.name,
                        active=active,
                        source="vault",
                        label=label,
                        detail=detail,
                        status="ok" if configured else "unauthenticated",
                        can_global_switch=configured,
                        can_isolated_launch=True,
                    )
                )
        has_creds = bool(live_meta.get("configured"))
        return HarnessStatus(
            harness=self.name,
            display_name=self.display_name,
            installed=binary is not None,
            binary=binary,
            active_profile=active_name,
            profiles=profiles,
            capabilities=self.capabilities,
            default_provider="codex" if has_creds else None,
            default_model=default_model,
            available_models=models,
            configured_providers=["codex", "openai"] if has_creds else [],
        )

    def _profile_auth_path_safe(self, pdir: Path) -> Path:
        try:
            return self._profile_auth_path(pdir)
        except AccountError:
            return pdir / "auth.json"

    def _write_config_model(self, model_id: str) -> None:
        text = self.live_config.read_text(encoding="utf-8") if self.live_config.exists() else ""
        lines = text.splitlines()
        header_index = len(lines)
        for index, line in enumerate(lines):
            if line.lstrip().startswith("["):
                header_index = index
                break
        replacement = f"model = {json.dumps(model_id)}"
        replaced = False
        for index in range(header_index):
            if TOP_LEVEL_MODEL_RE.match(lines[index]):
                lines[index] = replacement
                replaced = True
                break
        if not replaced:
            lines.insert(0, replacement)
        atomic_write_text(self.live_config, "\n".join(lines) + "\n", mode=0o600)

    def set_default_model(self, model: str, provider: str | None = None) -> SwitchResult:
        model_id = validate_model_id(model)
        if provider:
            validate_provider_id(provider)
        self._reject_symlink(self.live_dir, self.live_config)
        with self.ctx.lock():
            backup_path: Path | None = None
            if self.live_config.exists():
                backup_path = backup_files(
                    self.ctx.backups_root,
                    self.name,
                    {"config.toml": self.live_config},
                )
            ensure_private_dir(self.live_dir)
            self._reject_symlink(self.live_config)
            self._write_config_model(model_id)
        return SwitchResult(
            harness=self.name,
            profile=self.ctx.get_active(self.name) or "default",
            mode="model",
            message=f"Set Codex default model to '{model_id}'.",
            backup_path=str(backup_path) if backup_path else None,
            details={"provider": "codex", "model": model_id},
        )

    def save_current(self, profile: str) -> SwitchResult:
        name = validate_profile_name(profile)
        self._reject_symlink(self.live_dir, self.live_auth)
        if not self.live_auth.exists() or not self.live_auth.is_file():
            raise AccountError(f"No active Codex credentials found at {self.live_auth}.")
        with self.ctx.lock():
            pdir = ensure_private_dir(self._profile_dir(name), root=self.ctx.vault_root)
            self._reject_symlink(pdir / "auth.json", pdir / "codex_home" / "auth.json")
            codex_home = ensure_private_dir(pdir / "codex_home", root=self.ctx.vault_root)
            atomic_copy_file(self.live_auth, pdir / "auth.json", mode=0o600)
            atomic_copy_file(self.live_auth, codex_home / "auth.json", mode=0o600)
            self._sync_shared_symlinks(pdir)
            self.ctx.set_active(self.name, name)
            label = str(self._read_auth_metadata(pdir / "auth.json").get("account_label") or "")
        return SwitchResult(
            harness=self.name,
            profile=name,
            mode="global",
            message=f"Saved current Codex credentials as profile '{name}'.",
            details={"label": label} if label else {},
        )

    def add_profile(self, profile: str) -> SwitchResult:
        name = validate_profile_name(profile)
        pdir = self._profile_dir(name)
        if pdir.exists():
            raise AccountError(f"Codex profile '{name}' already exists.")
        with self.ctx.lock():
            pdir = ensure_private_dir(pdir, root=self.ctx.vault_root)
            codex_home = self._sync_shared_symlinks(pdir)
        return SwitchResult(
            harness=self.name,
            profile=name,
            mode="isolated",
            message=f"Created empty Codex profile '{name}'. Run 'herdr-accounts run codex {name} -- login' to sign in.",
            details={"codex_home": str(codex_home)},
        )

    def use_profile(self, profile: str) -> SwitchResult:
        name = validate_profile_name(profile)
        pdir = self._profile_dir(name, must_exist=True)
        self._reject_symlink(self.live_dir, self.live_auth)
        with self.ctx.lock():
            auth_src = self._profile_auth_path(pdir)
            if not auth_src.exists() or not auth_src.is_file():
                raise AccountError(
                    f"Codex profile '{name}' has no saved credentials yet. Launch it isolated to log in first."
                )
            self._reject_symlink(auth_src)
            backup_path: Path | None = None
            if self.live_auth.exists():
                backup_path = backup_files(
                    self.ctx.backups_root,
                    self.name,
                    {"auth.json": self.live_auth},
                )
            ensure_private_dir(self.live_dir)
            self._reject_symlink(self.live_auth)
            atomic_copy_file(auth_src, self.live_auth, mode=0o600)
            snap_auth = pdir / "auth.json"
            self._reject_symlink(snap_auth)
            if auth_src.resolve() != snap_auth.resolve() or not snap_auth.exists():
                atomic_copy_file(auth_src, snap_auth, mode=0o600)
            self.ctx.set_active(self.name, name)
            label = str(self._read_auth_metadata(snap_auth).get("account_label") or "")
        return SwitchResult(
            harness=self.name,
            profile=name,
            mode="global",
            message=f"Switched global Codex account to '{name}'.",
            backup_path=str(backup_path) if backup_path else None,
            details={"label": label} if label else {},
        )

    def remove_profile(self, profile: str) -> SwitchResult:
        name = validate_profile_name(profile)
        pdir = self._profile_dir(name, must_exist=True)
        with self.ctx.lock():
            shutil.rmtree(pdir)
            if self.ctx.get_active(self.name) == name:
                self.ctx.set_active(self.name, None)
        return SwitchResult(
            harness=self.name,
            profile=name,
            mode="global",
            message=f"Removed Codex profile '{name}' from vault (live config untouched).",
        )

    def _launch_spec_named(self, name: str, extra_args: list[str] | None) -> LaunchSpec:
        pdir = self._profile_dir(name, must_exist=True)
        binary = self.require_binary()
        with self.ctx.lock():
            codex_home = self._sync_shared_symlinks(pdir)
            iso_auth = codex_home / "auth.json"
            snap_auth = pdir / "auth.json"
            self._reject_symlink(iso_auth, snap_auth)
            if not iso_auth.exists() and snap_auth.exists():
                atomic_copy_file(snap_auth, iso_auth, mode=0o600)
        return LaunchSpec(
            harness=self.name,
            profile=name,
            argv=[binary, *(extra_args or [])],
            env_overrides={"CODEX_HOME": str(codex_home)},
        )

    def launch_spec(self, profile: str, extra_args: list[str] | None = None) -> LaunchSpec:
        name = validate_profile_name(profile)
        if name == "default":
            binary = self.require_binary()
            return LaunchSpec(
                harness=self.name,
                profile="default",
                argv=[binary, *(extra_args or [])],
                env_overrides={},
            )
        return self._launch_spec_named(name, extra_args)
