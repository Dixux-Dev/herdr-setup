"""Base adapter interface and shared vault context."""

from __future__ import annotations

import abc
import os
import shutil
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ..fs_safe import ensure_private_dir, patch_json_keys, read_json_object, vault_lock
from ..models import (
    AccountError,
    AdapterCapabilities,
    HarnessStatus,
    LaunchSpec,
    SwitchResult,
)


@dataclass
class AdapterContext:
    home: Path | None = None
    vault_root: Path | None = None

    def __post_init__(self) -> None:
        if self.home is None:
            self.home = Path.home()
        if self.vault_root is None:
            env_vault = os.environ.get("HERDR_ACCOUNTS_HOME")
            self.vault_root = Path(env_vault) if env_vault else (self.home / ".local" / "share" / "herdr-accounts")

    @property
    def state_path(self) -> Path:
        return self.vault_root / "state.json"

    @property
    def subscriptions_path(self) -> Path:
        return self.vault_root / "subscriptions.json"

    @property
    def usage_cache_path(self) -> Path:
        return self.vault_root / "usage_cache.json"

    @property
    def lock_path(self) -> Path:
        return self.vault_root / "lock"

    @property
    def backups_root(self) -> Path:
        return self.vault_root / "backups"

    def profiles_dir(self, harness: str) -> Path:
        return self.vault_root / "profiles" / harness

    def read_state(self) -> dict[str, Any]:
        if not self.state_path.exists():
            return {"active": {}}
        data = read_json_object(self.state_path)
        if "active" not in data or not isinstance(data["active"], dict):
            data["active"] = {}
        return data

    def get_active(self, harness: str) -> str | None:
        val = self.read_state().get("active", {}).get(harness)
        return val if isinstance(val, str) and val else None

    def set_active(self, harness: str, profile: str | None) -> None:
        ensure_private_dir(self.vault_root)
        state = self.read_state()
        active = dict(state.get("active", {}))
        if profile is None:
            active.pop(harness, None)
        else:
            active[harness] = profile
        patch_json_keys(self.state_path, updates={"active": active}, mode=0o600)

    def lock(self):
        ensure_private_dir(self.vault_root)
        return vault_lock(self.lock_path)


class HarnessAdapter(abc.ABC):
    name: str
    display_name: str
    binary_name: str
    capabilities: AdapterCapabilities

    def __init__(self, ctx: AdapterContext, binary: str | None = None) -> None:
        self.ctx = ctx
        self._binary_override = binary

    def resolve_binary(self) -> str | None:
        if self._binary_override:
            return self._binary_override
        return shutil.which(self.binary_name)

    def require_binary(self) -> str:
        b = self.resolve_binary()
        if not b:
            raise AccountError(f"{self.display_name} binary ({self.binary_name!r}) not found in PATH.")
        return b

    @abc.abstractmethod
    def status(self) -> HarnessStatus:
        raise NotImplementedError

    @abc.abstractmethod
    def save_current(self, profile: str) -> SwitchResult:
        raise NotImplementedError

    @abc.abstractmethod
    def add_profile(self, profile: str) -> SwitchResult:
        raise NotImplementedError

    @abc.abstractmethod
    def use_profile(self, profile: str) -> SwitchResult:
        raise NotImplementedError

    @abc.abstractmethod
    def remove_profile(self, profile: str) -> SwitchResult:
        raise NotImplementedError

    @abc.abstractmethod
    def launch_spec(self, profile: str, extra_args: list[str] | None = None) -> LaunchSpec:
        raise NotImplementedError

    def set_default_model(self, model: str, provider: str | None = None) -> SwitchResult:
        raise AccountError(f"{self.display_name} does not support setting a default model via herdr-accounts.")

    def doctor(self) -> dict[str, Any]:
        st = self.status()
        return {
            "harness": st.harness,
            "installed": st.installed,
            "binary": st.binary,
            "active_profile": st.active_profile,
            "default_provider": st.default_provider,
            "default_model": st.default_model,
            "profile_count": len(st.profiles),
            "warnings": st.warnings,
        }
