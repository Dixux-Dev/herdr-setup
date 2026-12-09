"""Claude Code harness adapter (global swap + isolated CLAUDE_CONFIG_DIR)."""

from __future__ import annotations

import shutil
from pathlib import Path
from typing import Any

from ..fs_safe import (
    atomic_copy_file,
    atomic_write_json,
    backup_files,
    ensure_private_dir,
    patch_json_keys,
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
)
from .base import HarnessAdapter

SHARED_ENTRIES = (
    "settings.json",
    "CLAUDE.md",
    "skills",
    "plugins",
    "projects",
    "agents",
    "hooks",
    "commands",
)

META_KEYS = ("oauthAccount", "userID")

CURATED_MODELS: tuple[tuple[str, str], ...] = (
    ("claude-opus-4-6", "Claude Opus 4.6"),
    ("claude-sonnet-4-6", "Claude Sonnet 4.6"),
    ("claude-haiku-4-5", "Claude Haiku 4.5"),
    ("opus", "Opus (alias)"),
    ("sonnet", "Sonnet (alias)"),
    ("haiku", "Haiku (alias)"),
)


class ClaudeAdapter(HarnessAdapter):
    name = "claude"
    display_name = "Claude Code"
    binary_name = "claude"
    capabilities = AdapterCapabilities(
        global_swap=True,
        isolated_launch=True,
        native_profiles=False,
        health_check=False,
        model_config=True,
    )

    @property
    def live_dir(self) -> Path:
        return self.ctx.home / ".claude"

    @property
    def live_settings(self) -> Path:
        return self.live_dir / "settings.json"

    @property
    def live_creds(self) -> Path:
        return self.live_dir / ".credentials.json"

    @property
    def live_meta(self) -> Path:
        return self.ctx.home / ".claude.json"

    def _profile_dir(self, profile: str, *, must_exist: bool = False) -> Path:
        return resolve_vault_profile_dir(self.ctx.vault_root, self.name, profile, must_exist=must_exist)

    def _extract_meta(self, path: Path) -> dict[str, Any]:
        if not path.exists():
            return {}
        raw = read_json_object(path)
        return {k: raw[k] for k in META_KEYS if k in raw}

    def _profile_label(self, pdir: Path) -> str:
        for candidate in (pdir / "account_meta.json", pdir / "config_dir" / ".claude.json"):
            if candidate.exists():
                try:
                    meta = read_json_object(candidate)
                except AccountError:
                    continue
                oauth = meta.get("oauthAccount")
                if isinstance(oauth, dict):
                    email = oauth.get("emailAddress")
                    if isinstance(email, str) and email:
                        return email
        return ""

    def _sync_to_isolated(self, pdir: Path, *, force: bool = False) -> Path:
        cfg_dir = ensure_private_dir(pdir / "config_dir", root=self.ctx.vault_root)
        sync_shared_symlinks(self.live_dir, cfg_dir, SHARED_ENTRIES)
        snap_creds = pdir / "credentials.json"
        iso_creds = cfg_dir / ".credentials.json"
        if snap_creds.exists() and (
            force or not iso_creds.exists() or snap_creds.stat().st_mtime > iso_creds.stat().st_mtime
        ):
            atomic_copy_file(snap_creds, iso_creds, mode=0o600)
        snap_meta = pdir / "account_meta.json"
        iso_meta = cfg_dir / ".claude.json"
        if snap_meta.exists() and (
            force or not iso_meta.exists() or snap_meta.stat().st_mtime > iso_meta.stat().st_mtime
        ):
            meta = read_json_object(snap_meta)
            updates = {k: meta[k] for k in META_KEYS if k in meta}
            remove = [k for k in META_KEYS if k not in meta]
            patch_json_keys(iso_meta, updates=updates, remove_keys=remove, mode=0o600)
        elif force and iso_meta.exists():
            patch_json_keys(iso_meta, updates={}, remove_keys=META_KEYS, mode=0o600)
        return cfg_dir

    def _pull_from_isolated_if_newer(self, pdir: Path) -> None:
        cfg_dir = pdir / "config_dir"
        snap_creds = pdir / "credentials.json"
        iso_creds = cfg_dir / ".credentials.json"
        if iso_creds.exists() and (
            not snap_creds.exists() or iso_creds.stat().st_mtime > snap_creds.stat().st_mtime
        ):
            atomic_copy_file(iso_creds, snap_creds, mode=0o600)
        iso_meta = cfg_dir / ".claude.json"
        snap_meta = pdir / "account_meta.json"
        if iso_meta.exists() and (
            not snap_meta.exists() or iso_meta.stat().st_mtime > snap_meta.stat().st_mtime
        ):
            extracted = self._extract_meta(iso_meta)
            if extracted:
                atomic_write_json(snap_meta, extracted, mode=0o600)

    def status(self) -> HarnessStatus:
        binary = self.resolve_binary()
        active = self.ctx.get_active(self.name)
        root = self.ctx.profiles_dir(self.name)
        profiles: list[AccountProfile] = []
        if root.exists() and not root.is_symlink():
            for pdir in sorted([p for p in root.iterdir() if p.is_dir() and not p.is_symlink()], key=lambda p: p.name):
                has_creds = (pdir / "credentials.json").exists() or (pdir / "config_dir" / ".credentials.json").exists()
                label = self._profile_label(pdir)
                detail = label or ("credentials stored" if has_creds else "empty — run to sign in")
                profiles.append(
                    AccountProfile(
                        harness=self.name,
                        name=pdir.name,
                        active=(pdir.name == active),
                        source="vault",
                        label=label,
                        detail=detail,
                        status="ok" if has_creds else "unauthenticated",
                        can_global_switch=has_creds,
                        can_isolated_launch=True,
                    )
                )
        default_model = self._read_default_model()
        has_creds = self.live_creds.exists() or any(p.can_global_switch for p in profiles)
        models = self._available_models(default_model)
        return HarnessStatus(
            harness=self.name,
            display_name=self.display_name,
            installed=binary is not None,
            binary=binary,
            active_profile=active,
            profiles=profiles,
            capabilities=self.capabilities,
            default_provider="anthropic" if has_creds else None,
            default_model=default_model,
            available_models=models,
            configured_providers=["claude", "anthropic"] if has_creds else [],
        )

    def _read_default_model(self) -> str | None:
        if self.live_dir.is_symlink() or self.live_settings.is_symlink() or not self.live_settings.exists():
            return None
        try:
            raw = read_json_object(self.live_settings)
        except AccountError:
            return None
        val = raw.get("model")
        return val.strip() if isinstance(val, str) and val.strip() else None

    def _available_models(self, current: str | None) -> list[dict[str, Any]]:
        seen: set[str] = set()
        out: list[dict[str, Any]] = []
        if current:
            seen.add(current)
            out.append({"id": current, "provider": "anthropic", "label": current})
        for mid, label in CURATED_MODELS:
            if mid in seen:
                continue
            seen.add(mid)
            out.append({"id": mid, "provider": "anthropic", "label": label})
        return out

    def set_default_model(self, model: str, provider: str | None = None) -> SwitchResult:
        model_id = validate_model_id(model)
        if provider and provider.lower() not in ("anthropic", "claude"):
            raise AccountError(
                f"Claude Code uses Anthropic/Claude accounts; provider {provider!r} is not supported."
            )
        if self.live_dir.is_symlink() or self.live_settings.is_symlink():
            raise AccountError(f"Refusing symlink Claude settings: {self.live_settings}")
        with self.ctx.lock():
            backup_dir = backup_files(
                self.ctx.backups_root,
                self.name,
                {"settings.json": self.live_settings},
            )
            self.live_dir.mkdir(parents=True, exist_ok=True)
            patch_json_keys(self.live_settings, updates={"model": model_id}, mode=0o600)
        return SwitchResult(
            harness=self.name,
            profile=self.ctx.get_active(self.name) or "default",
            mode="model",
            message=f"Set Claude Code default model to '{model_id}'.",
            backup_path=str(backup_dir),
            details={"provider": "anthropic", "model": model_id},
        )

    def save_current(self, profile: str) -> SwitchResult:
        name = validate_profile_name(profile)
        if not self.live_creds.exists():
            raise AccountError(f"No active Claude Code credentials found at {self.live_creds}.")
        with self.ctx.lock():
            pdir = ensure_private_dir(self._profile_dir(name), root=self.ctx.vault_root)
            atomic_copy_file(self.live_creds, pdir / "credentials.json", mode=0o600)
            meta = self._extract_meta(self.live_meta)
            if meta:
                atomic_write_json(pdir / "account_meta.json", meta, mode=0o600)
            else:
                (pdir / "account_meta.json").unlink(missing_ok=True)
            self._sync_to_isolated(pdir, force=True)
            self.ctx.set_active(self.name, name)
            label = self._profile_label(pdir)
        return SwitchResult(
            harness=self.name,
            profile=name,
            mode="global",
            message=f"Saved current Claude Code credentials as profile '{name}'.",
            details={"label": label} if label else {},
        )

    def add_profile(self, profile: str) -> SwitchResult:
        name = validate_profile_name(profile)
        pdir = self._profile_dir(name)
        if pdir.exists():
            raise AccountError(f"Claude profile '{name}' already exists.")
        with self.ctx.lock():
            ensure_private_dir(pdir, root=self.ctx.vault_root)
            cfg_dir = ensure_private_dir(pdir / "config_dir", root=self.ctx.vault_root)
            sync_shared_symlinks(self.live_dir, cfg_dir, SHARED_ENTRIES)
            atomic_write_json(pdir / "profile.json", {"harness": self.name, "initialized": True}, mode=0o600)
        return SwitchResult(
            harness=self.name,
            profile=name,
            mode="isolated",
            message=f"Created empty Claude profile '{name}'. Launch it isolated to sign in.",
            details={"config_dir": str(cfg_dir)},
        )

    def use_profile(self, profile: str) -> SwitchResult:
        name = validate_profile_name(profile)
        pdir = self._profile_dir(name, must_exist=True)
        with self.ctx.lock():
            self._pull_from_isolated_if_newer(pdir)
            snap_creds = pdir / "credentials.json"
            if not snap_creds.exists():
                raise AccountError(
                    f"Claude profile '{name}' has no saved credentials yet. Launch it isolated to sign in first."
                )
            backup_dir = backup_files(
                self.ctx.backups_root,
                self.name,
                {".credentials.json": self.live_creds, ".claude.json": self.live_meta},
            )
            self.live_dir.mkdir(parents=True, exist_ok=True)
            atomic_copy_file(snap_creds, self.live_creds, mode=0o600)
            snap_meta = pdir / "account_meta.json"
            if snap_meta.exists():
                meta = read_json_object(snap_meta)
                updates = {k: meta[k] for k in META_KEYS if k in meta}
                remove = [k for k in META_KEYS if k not in meta]
                patch_json_keys(self.live_meta, updates=updates, remove_keys=remove, mode=0o600)
            elif self.live_meta.exists():
                patch_json_keys(self.live_meta, updates={}, remove_keys=META_KEYS, mode=0o600)
            self.ctx.set_active(self.name, name)
            label = self._profile_label(pdir)
        return SwitchResult(
            harness=self.name,
            profile=name,
            mode="global",
            message=f"Switched global Claude Code account to '{name}'.",
            backup_path=str(backup_dir),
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
            message=f"Removed Claude profile '{name}' from vault (live config untouched).",
        )

    def launch_spec(self, profile: str, extra_args: list[str] | None = None) -> LaunchSpec:
        name = validate_profile_name(profile)
        pdir = self._profile_dir(name, must_exist=True)
        binary = self.require_binary()
        with self.ctx.lock():
            cfg_dir = self._sync_to_isolated(pdir)
        return LaunchSpec(
            harness=self.name,
            profile=name,
            argv=[binary, *(extra_args or [])],
            env_overrides={"CLAUDE_CONFIG_DIR": str(cfg_dir)},
        )
