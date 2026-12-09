"""Pi coding agent harness adapter (global swap + isolated PI_CODING_AGENT_DIR)."""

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
    validate_provider_id,
)
from .base import HarnessAdapter

SHARED_ENTRIES = (
    "models.json",
    "models-store.json",
    "mcp.json",
    "agents",
    "gentle-agents",
    "gentle-ai",
    "extensions",
    "bin",
    "install",
    "themes",
    "prompts",
)

SETTING_KEYS = ("defaultProvider", "defaultModel")


class PiAdapter(HarnessAdapter):
    name = "pi"
    display_name = "Pi"
    binary_name = "pi"
    capabilities = AdapterCapabilities(
        global_swap=True,
        isolated_launch=True,
        native_profiles=False,
        health_check=False,
        model_config=True,
    )

    @property
    def live_dir(self) -> Path:
        return self.ctx.home / ".pi" / "agent"

    @property
    def live_auth(self) -> Path:
        return self.live_dir / "auth.json"

    @property
    def live_settings(self) -> Path:
        return self.live_dir / "settings.json"

    @property
    def live_sessions(self) -> Path:
        return self.live_dir / "sessions"

    @property
    def live_models_json(self) -> Path:
        return self.live_dir / "models.json"

    @property
    def live_models_store(self) -> Path:
        return self.live_dir / "models-store.json"

    def _profile_dir(self, profile: str, *, must_exist: bool = False) -> Path:
        return resolve_vault_profile_dir(self.ctx.vault_root, self.name, profile, must_exist=must_exist)

    def _has_credentials(self, auth_path: Path) -> bool:
        if not auth_path.exists():
            return False
        try:
            raw = read_json_object(auth_path)
        except AccountError:
            return False
        return bool(raw)

    def _provider_summary(self, auth_path: Path) -> str:
        if not auth_path.exists():
            return ""
        try:
            raw = read_json_object(auth_path)
        except AccountError:
            return ""
        keys = sorted(str(k) for k in raw.keys())
        return ", ".join(keys)

    def _extract_settings(self, path: Path) -> dict[str, Any]:
        if not path.exists():
            return {}
        raw = read_json_object(path)
        return {k: raw[k] for k in SETTING_KEYS if k in raw}

    def _sync_to_isolated(self, pdir: Path, *, force: bool = False) -> Path:
        agent_dir = ensure_private_dir(pdir / "agent_dir", root=self.ctx.vault_root)
        sync_shared_symlinks(self.live_dir, agent_dir, SHARED_ENTRIES)
        snap_auth = pdir / "auth.json"
        iso_auth = agent_dir / "auth.json"
        if snap_auth.exists() and (
            force
            or not iso_auth.exists()
            or (self._has_credentials(snap_auth) and snap_auth.stat().st_mtime > iso_auth.stat().st_mtime)
        ):
            atomic_copy_file(snap_auth, iso_auth, mode=0o600)
        snap_settings = pdir / "account_settings.json"
        iso_settings = agent_dir / "settings.json"
        if not iso_settings.exists() and self.live_settings.exists():
            atomic_copy_file(self.live_settings, iso_settings, mode=0o600)
        if snap_settings.exists():
            extracted = read_json_object(snap_settings)
            if extracted:
                patch_json_keys(iso_settings, updates=extracted, mode=0o600)
        return agent_dir

    def _pull_from_isolated_if_newer(self, pdir: Path) -> None:
        agent_dir = pdir / "agent_dir"
        snap_auth = pdir / "auth.json"
        iso_auth = agent_dir / "auth.json"
        if self._has_credentials(iso_auth) and (
            not self._has_credentials(snap_auth) or iso_auth.stat().st_mtime > snap_auth.stat().st_mtime
        ):
            atomic_copy_file(iso_auth, snap_auth, mode=0o600)
        iso_settings = agent_dir / "settings.json"
        snap_settings = pdir / "account_settings.json"
        if iso_settings.exists() and (
            not snap_settings.exists() or iso_settings.stat().st_mtime > snap_settings.stat().st_mtime
        ):
            extracted = self._extract_settings(iso_settings)
            if extracted:
                atomic_write_json(snap_settings, extracted, mode=0o600)

    def status(self) -> HarnessStatus:
        binary = self.resolve_binary()
        active = self.ctx.get_active(self.name)
        root = self.ctx.profiles_dir(self.name)
        profiles: list[AccountProfile] = []
        if root.exists() and not root.is_symlink():
            for pdir in sorted([p for p in root.iterdir() if p.is_dir() and not p.is_symlink()], key=lambda p: p.name):
                snap_auth = pdir / "auth.json"
                iso_auth = pdir / "agent_dir" / "auth.json"
                if self._has_credentials(iso_auth) and (
                    not self._has_credentials(snap_auth) or iso_auth.stat().st_mtime > snap_auth.stat().st_mtime
                ):
                    auth_path = iso_auth
                else:
                    auth_path = snap_auth
                providers = self._provider_summary(auth_path)
                has_auth = self._has_credentials(auth_path)
                profiles.append(
                    AccountProfile(
                        harness=self.name,
                        name=pdir.name,
                        active=(pdir.name == active),
                        source="vault",
                        label=providers,
                        detail=f"providers: {providers}" if providers else "empty — run to sign in",
                        status="ok" if has_auth else "unauthenticated",
                        can_global_switch=has_auth,
                        can_isolated_launch=True,
                    )
                )
        live_cfg = self._extract_settings(self.live_settings)
        default_provider = live_cfg.get("defaultProvider") if isinstance(live_cfg.get("defaultProvider"), str) else None
        default_model = live_cfg.get("defaultModel") if isinstance(live_cfg.get("defaultModel"), str) else None
        available_models, configured_providers = self._discover_models_and_providers(default_provider, default_model)
        return HarnessStatus(
            harness=self.name,
            display_name=self.display_name,
            installed=binary is not None,
            binary=binary,
            active_profile=active,
            profiles=profiles,
            capabilities=self.capabilities,
            default_provider=default_provider,
            default_model=default_model,
            available_models=available_models,
            configured_providers=configured_providers,
        )

    def _discover_models_and_providers(
        self, default_provider: str | None, default_model: str | None
    ) -> tuple[list[dict[str, Any]], list[str]]:
        providers_order: list[str] = []
        seen_provs: set[str] = set()
        models_by_prov: dict[str, list[dict[str, Any]]] = {}
        seen_models: set[tuple[str | None, str]] = set()

        def add_prov(prov: str | None) -> None:
            if prov and prov not in seen_provs:
                seen_provs.add(prov)
                providers_order.append(prov)

        def add_model(prov: str | None, mid: str, label: str | None = None) -> None:
            key = (prov, mid)
            if not mid or key in seen_models:
                return
            seen_models.add(key)
            models_by_prov.setdefault(prov or "", []).append(
                {"id": mid, "provider": prov, "label": label or mid}
            )

        if default_provider:
            add_prov(default_provider)
        if default_model:
            add_model(default_provider, default_model, default_model)

        # Read provider names (keys only, never credential values) from live auth.json
        if self.live_auth.exists() and not self.live_auth.is_symlink():
            try:
                raw_auth = read_json_object(self.live_auth)
                for k in sorted(raw_auth.keys()):
                    if isinstance(k, str) and k:
                        add_prov(k)
            except AccountError:
                pass

        # Read only provider names and model id/name from models.json (never apiKey/headers)
        if self.live_models_json.exists() and not self.live_models_json.is_symlink():
            try:
                raw_mj = read_json_object(self.live_models_json)
                provs = raw_mj.get("providers")
                if isinstance(provs, dict):
                    for prov, pval in provs.items():
                        if not isinstance(prov, str) or not prov:
                            continue
                        add_prov(prov)
                        if isinstance(pval, dict) and isinstance(pval.get("models"), list):
                            for item in pval["models"]:
                                if isinstance(item, dict) and isinstance(item.get("id"), str):
                                    mid = item["id"].strip()
                                    lbl = item.get("name") if isinstance(item.get("name"), str) else mid
                                    add_model(prov, mid, lbl)
            except AccountError:
                pass

        # Read only provider names and model id/name from models-store.json
        if self.live_models_store.exists() and not self.live_models_store.is_symlink():
            try:
                raw_ms = read_json_object(self.live_models_store)
                for prov, pval in raw_ms.items():
                    if not isinstance(prov, str) or not prov:
                        continue
                    add_prov(prov)
                    if isinstance(pval, dict) and isinstance(pval.get("models"), list):
                        for item in pval["models"]:
                            if isinstance(item, dict) and isinstance(item.get("id"), str):
                                mid = item["id"].strip()
                                lbl = item.get("name") if isinstance(item.get("name"), str) else mid
                                add_model(prov, mid, lbl)
            except AccountError:
                pass

        ordered_models: list[dict[str, Any]] = []
        if default_provider and default_provider in models_by_prov:
            ordered_models.extend(models_by_prov.pop(default_provider))
        for prov in providers_order:
            if prov in models_by_prov:
                ordered_models.extend(models_by_prov.pop(prov))
        for rest in models_by_prov.values():
            ordered_models.extend(rest)
        return ordered_models, providers_order

    def set_default_model(self, model: str, provider: str | None = None) -> SwitchResult:
        model_id = validate_model_id(model)
        prov = validate_provider_id(provider) if provider else None
        if self.live_dir.is_symlink() or self.live_settings.is_symlink():
            raise AccountError(f"Refusing symlink Pi settings: {self.live_settings}")
        live_cfg = self._extract_settings(self.live_settings)
        cur_prov = live_cfg.get("defaultProvider") if isinstance(live_cfg.get("defaultProvider"), str) else None
        _, known_provs = self._discover_models_and_providers(cur_prov, None)
        if prov is None and "/" in model_id:
            prefix, rest = model_id.split("/", 1)
            if prefix in known_provs:
                prov = validate_provider_id(prefix)
                model_id = validate_model_id(rest)
        resolved_prov = prov or cur_prov
        updates: dict[str, Any] = {"defaultModel": model_id}
        if resolved_prov:
            updates["defaultProvider"] = resolved_prov
        with self.ctx.lock():
            backup_dir = backup_files(
                self.ctx.backups_root,
                self.name,
                {"settings.json": self.live_settings},
            )
            self.live_dir.mkdir(parents=True, exist_ok=True)
            patch_json_keys(self.live_settings, updates=updates, mode=0o600)
            active = self.ctx.get_active(self.name)
            if active:
                try:
                    pdir = self._profile_dir(active, must_exist=True)
                    patch_json_keys(pdir / "account_settings.json", updates=updates, mode=0o600)
                except AccountError:
                    pass
        label = f"{resolved_prov}/{model_id}" if resolved_prov else model_id
        return SwitchResult(
            harness=self.name,
            profile=self.ctx.get_active(self.name) or "default",
            mode="model",
            message=f"Set Pi default model to '{label}'.",
            backup_path=str(backup_dir),
            details={"provider": resolved_prov, "model": model_id},
        )

    def save_current(self, profile: str) -> SwitchResult:
        name = validate_profile_name(profile)
        if not self.live_auth.exists():
            raise AccountError(f"No active Pi auth file found at {self.live_auth}.")
        with self.ctx.lock():
            pdir = ensure_private_dir(self._profile_dir(name), root=self.ctx.vault_root)
            atomic_copy_file(self.live_auth, pdir / "auth.json", mode=0o600)
            extracted = self._extract_settings(self.live_settings)
            if extracted:
                atomic_write_json(pdir / "account_settings.json", extracted, mode=0o600)
            self._sync_to_isolated(pdir, force=True)
            self.ctx.set_active(self.name, name)
            providers = self._provider_summary(pdir / "auth.json")
        return SwitchResult(
            harness=self.name,
            profile=name,
            mode="global",
            message=f"Saved current Pi credentials as profile '{name}'.",
            details={"providers": providers} if providers else {},
        )

    def add_profile(self, profile: str) -> SwitchResult:
        name = validate_profile_name(profile)
        pdir = self._profile_dir(name)
        if pdir.exists():
            raise AccountError(f"Pi profile '{name}' already exists.")
        with self.ctx.lock():
            ensure_private_dir(pdir, root=self.ctx.vault_root)
            atomic_write_json(pdir / "auth.json", {}, mode=0o600)
            agent_dir = self._sync_to_isolated(pdir, force=True)
        return SwitchResult(
            harness=self.name,
            profile=name,
            mode="isolated",
            message=f"Created empty Pi profile '{name}'. Run 'herdr-accounts run pi {name} -- auth login <provider>' to sign in.",
            details={"agent_dir": str(agent_dir)},
        )

    def use_profile(self, profile: str) -> SwitchResult:
        name = validate_profile_name(profile)
        pdir = self._profile_dir(name, must_exist=True)
        with self.ctx.lock():
            self._pull_from_isolated_if_newer(pdir)
            snap_auth = pdir / "auth.json"
            if not self._has_credentials(snap_auth):
                raise AccountError(
                    f"Pi profile '{name}' has no provider credentials stored yet. Sign in isolated first before switching globally."
                )
            backup_dir = backup_files(
                self.ctx.backups_root,
                self.name,
                {"auth.json": self.live_auth, "settings.json": self.live_settings},
            )
            self.live_dir.mkdir(parents=True, exist_ok=True)
            atomic_copy_file(snap_auth, self.live_auth, mode=0o600)
            snap_settings = pdir / "account_settings.json"
            if snap_settings.exists():
                updates = read_json_object(snap_settings)
                if updates:
                    patch_json_keys(self.live_settings, updates=updates, mode=0o600)
            self.ctx.set_active(self.name, name)
            providers = self._provider_summary(snap_auth)
        return SwitchResult(
            harness=self.name,
            profile=name,
            mode="global",
            message=f"Switched global Pi account to '{name}'.",
            backup_path=str(backup_dir),
            details={"providers": providers} if providers else {},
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
            message=f"Removed Pi profile '{name}' from vault (live config untouched).",
        )

    def launch_spec(self, profile: str, extra_args: list[str] | None = None) -> LaunchSpec:
        name = validate_profile_name(profile)
        pdir = self._profile_dir(name, must_exist=True)
        binary = self.require_binary()
        with self.ctx.lock():
            agent_dir = self._sync_to_isolated(pdir)
        return LaunchSpec(
            harness=self.name,
            profile=name,
            argv=[binary, *(extra_args or [])],
            env_overrides={
                "PI_CODING_AGENT_DIR": str(agent_dir),
                "PI_CODING_AGENT_SESSION_DIR": str(self.live_sessions),
            },
        )
