"""OpenCode v2 adapter (native auth switch + isolated XDG_DATA_HOME --standalone)."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path
from typing import Any

from ..fs_safe import (
    backup_files,
    ensure_private_dir,
    patch_json_keys,
    read_json_object,
    resolve_vault_profile_dir,
    sqlite_safe_copy,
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


class OpenCodeAdapter(HarnessAdapter):
    name = "opencode"
    display_name = "OpenCode"
    binary_name = "opencode"
    capabilities = AdapterCapabilities(
        global_swap=True,
        isolated_launch=True,
        native_profiles=True,
        health_check=False,
        model_config=True,
    )

    @property
    def live_data_dir(self) -> Path:
        return self.ctx.home / ".local" / "share" / "opencode"

    @property
    def live_config(self) -> Path:
        return self.ctx.home / ".config" / "opencode" / "opencode.json"

    @property
    def live_db(self) -> Path:
        return self.live_data_dir / "opencode.db"

    def _profile_dir(self, profile: str, *, must_exist: bool = False) -> Path:
        return resolve_vault_profile_dir(self.ctx.vault_root, self.name, profile, must_exist=must_exist)

    def _live_env(self) -> dict[str, str]:
        env = os.environ.copy()
        env["HOME"] = str(self.ctx.home)
        env["XDG_DATA_HOME"] = str(self.ctx.home / ".local" / "share")
        return env

    def _load_native_profiles(self, binary: str | None) -> tuple[list[AccountProfile], list[str]]:
        if not binary:
            return [], []
        warnings: list[str] = []
        try:
            proc = subprocess.run(
                [binary, "auth", "list", "--format", "json"],
                env=self._live_env(),
                capture_output=True,
                text=True,
                timeout=8,
                check=False,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            return [], [f"opencode auth list failed: {exc}"]
        if proc.returncode != 0:
            err = (proc.stderr or proc.stdout).strip().splitlines()[:1]
            msg = err[0] if err else f"exit {proc.returncode}"
            return [], [f"opencode auth list returned error: {msg}"]
        try:
            raw = json.loads(proc.stdout or "[]")
        except json.JSONDecodeError:
            return [], ["opencode auth list did not return valid JSON"]
        if not isinstance(raw, list):
            return [], []
        out: list[AccountProfile] = []
        for integ in raw:
            if not isinstance(integ, dict):
                continue
            integ_id = str(integ.get("id") or "").strip()
            integ_name = str(integ.get("name") or integ_id).strip()
            conns = integ.get("connections")
            if not integ_id or not isinstance(conns, list):
                continue
            any_explicit_active = any(
                isinstance(c, dict) and bool(c.get("active") or c.get("selected") or c.get("isActive"))
                for c in conns
            )
            for idx, conn in enumerate(conns):
                if not isinstance(conn, dict):
                    continue
                conn_id = str(conn.get("id") or "").strip()
                conn_label = str(conn.get("label") or conn_id or f"acct-{idx + 1}").strip()
                is_active = bool(conn.get("active") or conn.get("selected") or conn.get("isActive"))
                if not any_explicit_active and len(conns) == 1:
                    is_active = True
                method = str(conn.get("method") or conn.get("type") or "").strip()
                out.append(
                    AccountProfile(
                        harness=self.name,
                        name=f"{integ_id}:{conn_label}",
                        active=is_active,
                        source="native",
                        label=integ_name,
                        detail=f"{integ_name} ({method})" if method else integ_name,
                        status="ok",
                        can_global_switch=True,
                        can_isolated_launch=False,
                        metadata={
                            "target": integ_id,
                            "credential": conn_id or conn_label,
                            "label": conn_label,
                        },
                    )
                )
        return out, warnings

    def _load_vault_profiles(self, active_vault: str | None) -> list[AccountProfile]:
        root = self.ctx.profiles_dir(self.name)
        out: list[AccountProfile] = []
        if not root.exists() or root.is_symlink():
            return out
        for pdir in sorted([p for p in root.iterdir() if p.is_dir() and not p.is_symlink()], key=lambda p: p.name):
            db_path = pdir / "xdg_data" / "opencode" / "opencode.db"
            has_db = db_path.exists()
            out.append(
                AccountProfile(
                    harness=self.name,
                    name=pdir.name,
                    active=(pdir.name == active_vault),
                    source="vault",
                    label="isolated XDG",
                    detail="isolated opencode.db" if has_db else "empty isolated profile",
                    status="ok" if has_db else "unauthenticated",
                    can_global_switch=has_db,
                    can_isolated_launch=True,
                )
            )
        return out

    def status(self) -> HarnessStatus:
        binary = self.resolve_binary()
        native, warnings = self._load_native_profiles(binary)
        active_vault = self.ctx.get_active(self.name)
        vault = self._load_vault_profiles(active_vault)
        profiles = native + vault
        active = next((p.name for p in profiles if p.active), active_vault)
        default_provider, default_model = self._read_default_model()
        available_models, cfg_providers = self._load_available_models(binary, default_model)
        providers: list[str] = []
        for p in (
            [default_provider] if default_provider else []
        ) + [str(pr.metadata.get("target")) for pr in native if pr.metadata.get("target")] + cfg_providers:
            if p and p not in providers:
                providers.append(p)
        return HarnessStatus(
            harness=self.name,
            display_name=self.display_name,
            installed=binary is not None,
            binary=binary,
            active_profile=active,
            profiles=profiles,
            capabilities=self.capabilities,
            warnings=warnings,
            default_provider=default_provider,
            default_model=default_model,
            available_models=available_models,
            configured_providers=providers,
        )

    def _read_default_model(self) -> tuple[str | None, str | None]:
        if self.live_config.parent.is_symlink() or self.live_config.is_symlink() or not self.live_config.exists():
            return None, None
        try:
            raw = read_json_object(self.live_config)
        except AccountError:
            return None, None
        val = raw.get("model")
        if not isinstance(val, str) or not val.strip():
            return None, None
        full = val.strip()
        prov = full.split("/", 1)[0] if "/" in full else None
        return prov, full

    def _load_available_models(
        self, binary: str | None, default_model: str | None
    ) -> tuple[list[dict[str, Any]], list[str]]:
        out: list[dict[str, Any]] = []
        seen: set[str] = set()
        providers: list[str] = []

        def add(full_id: str, *, track_provider: bool = False) -> None:
            full_id = full_id.strip()
            if not full_id or full_id in seen:
                return
            seen.add(full_id)
            if "/" in full_id:
                prov, short = full_id.split("/", 1)
            else:
                prov, short = None, full_id
            if track_provider and prov and prov not in providers:
                providers.append(prov)
            out.append({"id": full_id, "provider": prov, "label": short})

        if default_model:
            add(default_model)
        if binary:
            try:
                proc = subprocess.run(
                    [binary, "models"],
                    env=self._live_env(),
                    capture_output=True,
                    text=True,
                    timeout=5,
                    check=False,
                )
                if proc.returncode == 0:
                    for ln in proc.stdout.splitlines():
                        s = ln.strip()
                        if s and " " not in s:
                            add(s)
            except (OSError, subprocess.SubprocessError):
                pass
        if self.live_config.exists() and not self.live_config.is_symlink():
            try:
                raw = read_json_object(self.live_config)
                provs = raw.get("provider")
                if isinstance(provs, dict):
                    for prov, pval in provs.items():
                        if isinstance(prov, str) and prov and prov not in providers:
                            providers.append(prov)
                        if isinstance(pval, dict) and isinstance(pval.get("models"), dict):
                            for mid in pval["models"].keys():
                                if isinstance(mid, str) and mid:
                                    add(f"{prov}/{mid}")
            except AccountError:
                pass
        return out, providers

    def set_default_model(self, model: str, provider: str | None = None) -> SwitchResult:
        model_id = validate_model_id(model)
        if provider:
            prov = validate_provider_id(provider)
            full = model_id if model_id.startswith(f"{prov}/") else f"{prov}/{model_id}"
        else:
            full = model_id
            prov = full.split("/", 1)[0] if "/" in full else None
        if self.live_config.parent.is_symlink() or self.live_config.is_symlink():
            raise AccountError(f"Refusing symlink OpenCode config: {self.live_config}")
        with self.ctx.lock():
            backup_dir = backup_files(
                self.ctx.backups_root,
                self.name,
                {"opencode.json": self.live_config},
            )
            self.live_config.parent.mkdir(parents=True, exist_ok=True)
            patch_json_keys(self.live_config, updates={"model": full}, mode=0o600)
        return SwitchResult(
            harness=self.name,
            profile=self.ctx.get_active(self.name) or "default",
            mode="model",
            message=f"Set OpenCode default model to '{full}'.",
            backup_path=str(backup_dir),
            details={"provider": prov, "model": full},
        )

    def save_current(self, profile: str) -> SwitchResult:
        name = validate_profile_name(profile)
        if not self.live_db.exists():
            raise AccountError(f"OpenCode database not found at {self.live_db}.")
        with self.ctx.lock():
            pdir = ensure_private_dir(self._profile_dir(name), root=self.ctx.vault_root)
            xdg_oc = ensure_private_dir(pdir / "xdg_data" / "opencode", root=self.ctx.vault_root)
            sqlite_safe_copy(self.live_db, xdg_oc / "opencode.db", mode=0o600)
            self.ctx.set_active(self.name, name)
        return SwitchResult(
            harness=self.name,
            profile=name,
            mode="global",
            message=f"Saved OpenCode database snapshot as isolated profile '{name}'.",
        )

    def add_profile(self, profile: str) -> SwitchResult:
        name = validate_profile_name(profile)
        pdir = self._profile_dir(name)
        if pdir.exists():
            raise AccountError(f"OpenCode profile '{name}' already exists.")
        with self.ctx.lock():
            ensure_private_dir(pdir, root=self.ctx.vault_root)
            xdg = ensure_private_dir(pdir / "xdg_data", root=self.ctx.vault_root)
            ensure_private_dir(xdg / "opencode", root=self.ctx.vault_root)
        return SwitchResult(
            harness=self.name,
            profile=name,
            mode="isolated",
            message=f"Created empty isolated OpenCode profile '{name}'. Launch with --standalone to sign in.",
            details={"xdg_data_home": str(xdg)},
        )

    def use_profile(self, profile: str) -> SwitchResult:
        binary = self.resolve_binary()
        native, _ = self._load_native_profiles(binary)
        matched = next(
            (
                p
                for p in native
                if p.name == profile
                or p.metadata.get("credential") == profile
                or f"{p.metadata.get('target')}:{p.metadata.get('credential')}" == profile
            ),
            None,
        )
        if matched is not None:
            bin_path = self.require_binary()
            target = str(matched.metadata["target"])
            cred = str(matched.metadata["credential"])
            proc = subprocess.run(
                [bin_path, "auth", "switch", target, cred],
                env=self._live_env(),
                capture_output=True,
                text=True,
                timeout=15,
                check=False,
            )
            if proc.returncode != 0:
                detail = (proc.stderr or proc.stdout).strip() or f"exit {proc.returncode}"
                raise AccountError(f"opencode auth switch failed: {detail}")
            return SwitchResult(
                harness=self.name,
                profile=matched.name,
                mode="global",
                message=f"Switched OpenCode integration '{target}' to '{matched.metadata.get('label', cred)}'.",
            )

        name = validate_profile_name(profile)
        pdir = self._profile_dir(name, must_exist=True)
        snap_db = pdir / "xdg_data" / "opencode" / "opencode.db"
        if not snap_db.exists():
            raise AccountError(f"OpenCode profile '{profile}' has no saved database snapshot yet.")
        with self.ctx.lock():
            backup_dir = backup_files(
                self.ctx.backups_root,
                self.name,
                {"opencode.db": self.live_db},
            )
            self.live_data_dir.mkdir(parents=True, exist_ok=True)
            sqlite_safe_copy(snap_db, self.live_db, mode=0o600)
            self.ctx.set_active(self.name, name)
        return SwitchResult(
            harness=self.name,
            profile=name,
            mode="global",
            message=f"Restored OpenCode vault snapshot '{name}' into live data directory.",
            backup_path=str(backup_dir),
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
            message=f"Removed OpenCode vault profile '{name}'.",
        )

    def launch_spec(self, profile: str, extra_args: list[str] | None = None) -> LaunchSpec:
        if ":" in profile:
            raise AccountError(
                f"Native OpenCode account '{profile}' shares the default DB. Create an isolated vault profile with 'herdr-accounts add opencode <name>' for parallel panes."
            )
        name = validate_profile_name(profile)
        pdir = self._profile_dir(name, must_exist=True)
        xdg = pdir / "xdg_data"
        if xdg.is_symlink() or not xdg.is_dir():
            raise AccountError(f"OpenCode vault profile '{name}' is missing its xdg_data directory.")
        binary = self.require_binary()
        args = list(extra_args or [])
        if "--standalone" not in args:
            args = ["--standalone", *args]
        return LaunchSpec(
            harness=self.name,
            profile=name,
            argv=[binary, *args],
            env_overrides={"XDG_DATA_HOME": str(xdg)},
        )
