"""DeepSeek Harness (dsh) adapter (vault credential snapshots + isolated DSH_HOME)."""

from __future__ import annotations

import re
import shutil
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

SHARED_ENTRIES = ("profiles", "cache")
PROFILE_OVERLAYS = ("web", "headless")
CURATED_MODELS = (
    ("deepseek-v4.1-flash", "DeepSeek V4.1 Flash"),
    ("deepseek-v4", "DeepSeek V4"),
    ("deepseek-v4-reasoner", "DeepSeek V4 Reasoner"),
)


def _unquote_yaml(raw: str) -> str | None:
    s = raw.strip()
    if not s:
        return None
    if s[0] in ('"', "'"):
        q = s[0]
        end = s.find(q, 1)
        if end > 0:
            return s[1:end].strip() or None
    if "#" in s:
        s = s.split("#", 1)[0].strip()
    return s or None


class DshAdapter(HarnessAdapter):
    name = "dsh"
    display_name = "DeepSeek Harness"
    binary_name = "dsh"
    capabilities = AdapterCapabilities(
        global_swap=True,
        isolated_launch=True,
        native_profiles=False,
        health_check=False,
        model_config=True,
    )

    @property
    def live_dir(self) -> Path:
        return self.ctx.home / ".dsh"

    @property
    def live_creds(self) -> Path:
        return self.live_dir / ".credentials.yaml"

    def _patch_files(self) -> list[Path]:
        return [
            self.live_dir / "profiles" / prof / "cordis.patch.yml"
            for prof in PROFILE_OVERLAYS
        ]

    def _profile_dir(self, profile: str, *, must_exist: bool = False) -> Path:
        return resolve_vault_profile_dir(self.ctx.vault_root, self.name, profile, must_exist=must_exist)

    def _parse_patch_file(self, path: Path) -> tuple[str | None, str | None, list[str]]:
        if path.is_symlink() or not path.exists():
            return None, None, []
        try:
            lines = path.read_text(encoding="utf-8").splitlines()
        except OSError:
            return None, None, []

        current_id: str | None = None
        in_providers = False
        providers_indent: int | None = None
        default_provider: str | None = None
        default_model: str | None = None
        configured: list[str] = []

        for line in lines:
            stripped = line.strip()
            if not stripped or stripped.startswith("#"):
                continue
            m_id = re.match(r"^-\s+id:\s*(.+)$", line)
            if m_id:
                current_id = _unquote_yaml(m_id.group(1))
                in_providers = False
                providers_indent = None
                continue
            if current_id == "agent-default-model":
                m_kv = re.match(r"^\s+(provider|model):\s*(.*)$", line)
                if m_kv:
                    key, val = m_kv.group(1), _unquote_yaml(m_kv.group(2))
                    if key == "provider" and val and default_provider is None:
                        default_provider = val
                    elif key == "model" and val and default_model is None:
                        default_model = val
            elif current_id == "llm-pi-ai":
                indent = len(line) - len(line.lstrip(" "))
                if re.match(r"^\s+providers:\s*(#.*)?$", line):
                    in_providers = True
                    providers_indent = indent
                    continue
                if in_providers and providers_indent is not None:
                    if indent <= providers_indent:
                        in_providers = False
                    elif indent == providers_indent + 2:
                        m_prov = re.match(r"^\s+([A-Za-z0-9._-]+):\s*(#.*)?$", line)
                        if m_prov:
                            pname = m_prov.group(1)
                            if pname not in configured:
                                configured.append(pname)

        return default_provider, default_model, configured

    def _read_default_model_and_providers(self) -> tuple[str | None, str | None, list[str]]:
        default_provider: str | None = None
        default_model: str | None = None
        providers: list[str] = []
        for pfile in self._patch_files():
            prov, mod, found = self._parse_patch_file(pfile)
            if default_provider is None and prov:
                default_provider = prov
            if default_model is None and mod:
                default_model = mod
            for p in found:
                if p not in providers:
                    providers.append(p)
        if default_provider and default_provider not in providers:
            providers.insert(0, default_provider)
        return default_provider, default_model, providers

    def _patch_default_model_file(self, path: Path, model_id: str, provider: str | None) -> None:
        if path.is_symlink():
            raise AccountError(f"Refusing symlink dsh patch file: {path}")
        if path.exists():
            orig = path.read_text(encoding="utf-8")
            ends_nl = orig.endswith("\n")
            lines = orig.splitlines()
        else:
            ends_nl = True
            lines = []

        block_start: int | None = None
        block_end = len(lines)
        for idx, line in enumerate(lines):
            m_id = re.match(r"^-\s+id:\s*(.+)$", line)
            if m_id:
                if block_start is not None:
                    block_end = idx
                    break
                if _unquote_yaml(m_id.group(1)) == "agent-default-model":
                    block_start = idx

        if block_start is None:
            lines.append("- id: agent-default-model")
            lines.append("  config:")
            if provider:
                lines.append(f"    provider: {provider}")
            lines.append(f"    model: {model_id}")
        else:
            config_idx: int | None = None
            prov_idx: int | None = None
            model_idx: int | None = None
            indent = "    "
            for idx in range(block_start + 1, block_end):
                ln = lines[idx]
                if re.match(r"^\s+config:\s*(#.*)?$", ln):
                    config_idx = idx
                    continue
                m_kv = re.match(r"^(\s+)(provider|model):\s*(.*)$", ln)
                if m_kv:
                    indent = m_kv.group(1)
                    if m_kv.group(2) == "provider" and prov_idx is None:
                        prov_idx = idx
                    elif m_kv.group(2) == "model" and model_idx is None:
                        model_idx = idx
            if model_idx is not None:
                lines[model_idx] = f"{indent}model: {model_id}"
            elif config_idx is not None:
                lines.insert(config_idx + 1, f"{indent}model: {model_id}")
                if prov_idx is not None and prov_idx >= config_idx + 1:
                    prov_idx += 1
                block_end += 1
            else:
                lines.insert(block_end, "  config:")
                lines.insert(block_end + 1, f"    model: {model_id}")
                config_idx = block_end
                block_end += 2
            if provider:
                if prov_idx is not None:
                    lines[prov_idx] = f"{indent}provider: {provider}"
                elif config_idx is not None:
                    lines.insert(config_idx + 1, f"{indent}provider: {provider}")

        rendered = "\n".join(lines) + ("\n" if ends_nl or not lines else "")
        path.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_text(path, rendered, mode=0o600)

    def _discover_available_models(
        self, default_provider: str | None, default_model: str | None, providers: list[str]
    ) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        seen: set[tuple[str | None, str]] = set()

        def add(prov: str | None, mid: str, label: str | None = None) -> None:
            key = (prov, mid)
            if not mid or key in seen:
                return
            seen.add(key)
            out.append({"id": mid, "provider": prov, "label": label or mid})

        if default_model:
            add(default_provider, default_model, default_model)
        pi_store = self.ctx.home / ".pi" / "agent" / "models-store.json"
        if pi_store.exists() and not pi_store.is_symlink():
            try:
                raw = read_json_object(pi_store)
                for p in providers + ["opencode-go"]:
                    if not p or p not in raw or not isinstance(raw[p], dict):
                        continue
                    for item in raw[p].get("models", []):
                        if isinstance(item, dict) and isinstance(item.get("id"), str):
                            mid = item["id"].strip()
                            lbl = item.get("name") if isinstance(item.get("name"), str) else mid
                            add(p, mid, lbl)
            except AccountError:
                pass
        fallback_prov = default_provider or (providers[0] if providers else "opencode-go")
        for mid, lbl in CURATED_MODELS:
            add(fallback_prov, mid, lbl)
        return out

    def _sync_to_isolated(self, pdir: Path, *, force: bool = False) -> Path:
        iso_home = ensure_private_dir(pdir / "dsh_home", root=self.ctx.vault_root)
        if self.live_dir.exists() and not self.live_dir.is_symlink():
            sync_shared_symlinks(self.live_dir, iso_home, SHARED_ENTRIES)
        snap_creds = pdir / "credentials.yaml"
        iso_creds = iso_home / ".credentials.yaml"
        if snap_creds.exists() and (
            force or not iso_creds.exists() or snap_creds.stat().st_mtime > iso_creds.stat().st_mtime
        ):
            atomic_copy_file(snap_creds, iso_creds, mode=0o600)
        return iso_home

    def status(self) -> HarnessStatus:
        binary = self.resolve_binary()
        active = self.ctx.get_active(self.name)
        root = self.ctx.profiles_dir(self.name)
        profiles: list[AccountProfile] = []
        if root.exists() and not root.is_symlink():
            for pdir in sorted([p for p in root.iterdir() if p.is_dir() and not p.is_symlink()], key=lambda p: p.name):
                has_creds = (pdir / "credentials.yaml").exists() or (pdir / "dsh_home" / ".credentials.yaml").exists()
                profiles.append(
                    AccountProfile(
                        harness=self.name,
                        name=pdir.name,
                        active=(pdir.name == active),
                        source="vault",
                        label="DSH_HOME",
                        detail="credentials stored" if has_creds else "empty — configure DSH_HOME",
                        status="ok" if has_creds else "unauthenticated",
                        can_global_switch=has_creds,
                        can_isolated_launch=True,
                    )
                )
        default_provider, default_model, providers = self._read_default_model_and_providers()
        models = self._discover_available_models(default_provider, default_model, providers)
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
            available_models=models,
            configured_providers=providers,
        )

    def set_default_model(self, model: str, provider: str | None = None) -> SwitchResult:
        model_id = validate_model_id(model)
        prov = validate_provider_id(provider) if provider else None
        if self.live_dir.is_symlink():
            raise AccountError(f"Refusing symlink dsh directory: {self.live_dir}")
        existing = [p for p in self._patch_files() if p.exists() or p.is_symlink()]
        targets = existing if existing else [self._patch_files()[0]]
        for p in targets:
            if p.is_symlink():
                raise AccountError(f"Refusing symlink dsh patch file: {p}")
        with self.ctx.lock():
            backup_map = {f"{p.parent.name}_cordis.patch.yml": p for p in targets}
            backup_dir = backup_files(self.ctx.backups_root, self.name, backup_map)
            for p in targets:
                self._patch_default_model_file(p, model_id, prov)
        cur_prov, cur_model, _ = self._read_default_model_and_providers()
        label = f"{cur_prov}/{cur_model}" if cur_prov else (cur_model or model_id)
        return SwitchResult(
            harness=self.name,
            profile=self.ctx.get_active(self.name) or "default",
            mode="model",
            message=f"Set DeepSeek Harness default model to '{label}'.",
            backup_path=str(backup_dir),
            details={"provider": cur_prov, "model": cur_model or model_id},
        )

    def save_current(self, profile: str) -> SwitchResult:
        name = validate_profile_name(profile)
        if not self.live_creds.exists() or self.live_creds.is_symlink():
            raise AccountError(f"No active DeepSeek Harness credentials found at {self.live_creds}.")
        with self.ctx.lock():
            pdir = ensure_private_dir(self._profile_dir(name), root=self.ctx.vault_root)
            atomic_copy_file(self.live_creds, pdir / "credentials.yaml", mode=0o600)
            self._sync_to_isolated(pdir, force=True)
            self.ctx.set_active(self.name, name)
        return SwitchResult(
            harness=self.name,
            profile=name,
            mode="global",
            message=f"Saved current DeepSeek Harness credentials as profile '{name}'.",
        )

    def add_profile(self, profile: str) -> SwitchResult:
        name = validate_profile_name(profile)
        pdir = self._profile_dir(name)
        if pdir.exists():
            raise AccountError(f"DeepSeek Harness profile '{name}' already exists.")
        with self.ctx.lock():
            pdir = ensure_private_dir(pdir, root=self.ctx.vault_root)
            iso_home = self._sync_to_isolated(pdir, force=False)
        return SwitchResult(
            harness=self.name,
            profile=name,
            mode="isolated",
            message=f"Initialized isolated DeepSeek Harness profile '{name}' at {iso_home}.",
        )

    def use_profile(self, profile: str) -> SwitchResult:
        name = validate_profile_name(profile)
        pdir = self._profile_dir(name, must_exist=True)
        snap_creds = pdir / "credentials.yaml"
        if not snap_creds.exists():
            raise AccountError(f"DeepSeek Harness profile '{name}' has no saved credentials.")
        if self.live_dir.is_symlink() or self.live_creds.is_symlink():
            raise AccountError(f"Refusing symlink dsh credentials path: {self.live_creds}")
        with self.ctx.lock():
            backup_dir = backup_files(
                self.ctx.backups_root,
                self.name,
                {".credentials.yaml": self.live_creds},
            )
            self.live_dir.mkdir(parents=True, exist_ok=True)
            atomic_copy_file(snap_creds, self.live_creds, mode=0o600)
            self.ctx.set_active(self.name, name)
        return SwitchResult(
            harness=self.name,
            profile=name,
            mode="global",
            message=f"Switched global DeepSeek Harness credentials to profile '{name}'.",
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
            message=f"Removed DeepSeek Harness profile '{name}'.",
        )

    def launch_spec(self, profile: str, extra_args: list[str] | None = None) -> LaunchSpec:
        name = validate_profile_name(profile)
        pdir = self._profile_dir(name, must_exist=True)
        binary = self.require_binary()
        iso_home = self._sync_to_isolated(pdir, force=False)
        return LaunchSpec(
            harness=self.name,
            profile=name,
            argv=[binary, *(extra_args or [])],
            env_overrides={"DSH_HOME": str(iso_home)},
        )
