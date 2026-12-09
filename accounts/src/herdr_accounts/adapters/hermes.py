"""Hermes Agent adapter (native profiles under ~/.hermes/profiles + hermes -p)."""

from __future__ import annotations

import json
import re
import subprocess
from pathlib import Path
from typing import Any

from ..fs_safe import atomic_copy_file, atomic_write_text, backup_files, ensure_private_dir, read_json_object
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

IDENTITY_FILES = ("config.yaml", ".env", "SOUL.md", "profile.yaml", "auth.json", "state.db")


class HermesAdapter(HarnessAdapter):
    name = "hermes"
    display_name = "Hermes Agent"
    binary_name = "hermes"
    capabilities = AdapterCapabilities(
        global_swap=True,
        isolated_launch=True,
        native_profiles=True,
        health_check=False,
        model_config=True,
    )

    @property
    def live_dir(self) -> Path:
        return self.ctx.home / ".hermes"

    @property
    def profiles_dir(self) -> Path:
        return self.live_dir / "profiles"

    @property
    def active_file(self) -> Path:
        return self.live_dir / "active_profile"

    def _is_valid_profile_dir(self, path: Path) -> bool:
        return path.is_dir() and any((path / f).exists() for f in IDENTITY_FILES)

    def _active_name(self) -> str:
        if self.active_file.exists():
            try:
                raw = self.active_file.read_text(encoding="utf-8").strip()
                if raw:
                    return raw
            except OSError:
                pass
        return "default"

    def _named_profiles(self) -> list[str]:
        if not self.profiles_dir.is_dir():
            return []
        return sorted(p.name for p in self.profiles_dir.iterdir() if self._is_valid_profile_dir(p))

    def status(self) -> HarnessStatus:
        binary = self.resolve_binary()
        active = self._active_name()
        profiles: list[AccountProfile] = []
        if self.live_dir.exists() or binary is not None:
            profiles.append(
                AccountProfile(
                    harness=self.name,
                    name="default",
                    active=(active == "default"),
                    source="native",
                    label="~/.hermes",
                    detail="default Hermes home",
                    status="ok" if self.live_dir.exists() else "unauthenticated",
                    can_global_switch=True,
                    can_isolated_launch=True,
                )
            )
        for pname in self._named_profiles():
            pdir = self.profiles_dir / pname
            has_auth = (pdir / ".env").exists() or (pdir / "auth.json").exists()
            profiles.append(
                AccountProfile(
                    harness=self.name,
                    name=pname,
                    active=(active == pname),
                    source="native",
                    label=f"profiles/{pname}",
                    detail="isolated auth" if has_auth else "inherits root auth",
                    status="ok",
                    can_global_switch=True,
                    can_isolated_launch=True,
                )
            )
        cfg_path = self._active_config_path()
        default_provider, default_model = self._read_yaml_model_block(cfg_path)
        available_models = self._discover_available_models(default_provider, default_model)
        configured_providers = [default_provider] if default_provider else []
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

    def _active_config_path(self) -> Path:
        active = self._active_name()
        if active != "default":
            p_cfg = self.profiles_dir / active / "config.yaml"
            if p_cfg.is_symlink() or p_cfg.exists():
                return p_cfg
        return self.live_dir / "config.yaml"

    @staticmethod
    def _extract_yaml_inline_comment(val: str) -> str:
        in_single = False
        in_double = False
        escaped = False
        for idx, ch in enumerate(val):
            if in_double:
                if escaped:
                    escaped = False
                elif ch == "\\":
                    escaped = True
                elif ch == '"':
                    in_double = False
                continue
            if in_single:
                if ch == "'":
                    in_single = False
                continue
            if ch == '"':
                in_double = True
            elif ch == "'":
                in_single = True
            elif ch == "#":
                ws_start = idx
                while ws_start > 0 and val[ws_start - 1] in (" ", "\t"):
                    ws_start -= 1
                return val[ws_start:]
        return ""

    @staticmethod
    def _unquote_yaml_scalar(raw: str) -> str | None:
        s = raw.strip()
        if not s:
            return None
        if s[0] in ('"', "'"):
            quote = s[0]
            end = s.find(quote, 1)
            if end > 0:
                return s[1:end].strip() or None
        if "#" in s:
            s = s.split("#", 1)[0].strip()
        return s or None

    def _read_yaml_model_block(self, cfg_path: Path) -> tuple[str | None, str | None]:
        if cfg_path.is_symlink() or not cfg_path.exists():
            return None, None
        try:
            lines = cfg_path.read_text(encoding="utf-8").splitlines()
        except OSError:
            return None, None
        in_model = False
        block_indent: str | None = None
        default_model: str | None = None
        default_provider: str | None = None
        for line in lines:
            if not in_model:
                if re.match(r"^model:\s*(#.*)?$", line):
                    in_model = True
                continue
            stripped = line.strip()
            if not stripped or stripped.startswith("#"):
                continue
            if not line[0].isspace():
                break
            m = re.match(r"^(\s+)([A-Za-z0-9_]+):\s*(.*)$", line)
            if not m:
                continue
            cur_indent, key, val = m.group(1), m.group(2), m.group(3)
            if block_indent is None:
                block_indent = cur_indent
            if cur_indent != block_indent:
                continue
            if key == "default" and default_model is None:
                default_model = self._unquote_yaml_scalar(val)
            elif key == "provider" and default_provider is None:
                default_provider = self._unquote_yaml_scalar(val)
        return default_provider, default_model

    def _patch_yaml_model_block(self, cfg_path: Path, model_id: str, provider: str | None) -> None:
        if cfg_path.is_symlink():
            raise AccountError(f"Refusing symlink Hermes config: {cfg_path}")
        if cfg_path.exists():
            orig = cfg_path.read_text(encoding="utf-8")
            ends_nl = orig.endswith("\n")
            lines = orig.splitlines()
        else:
            ends_nl = True
            lines = []

        model_idx: int | None = None
        for idx, line in enumerate(lines):
            if re.match(r"^model:\s*(#.*)?$", line):
                model_idx = idx
                break

        quoted_model = json.dumps(model_id)
        quoted_provider = json.dumps(provider) if provider else None

        if model_idx is None:
            if lines and lines[-1].strip():
                lines.append("")
            lines.append("model:")
            lines.append(f"  default: {quoted_model}")
            if quoted_provider:
                lines.append(f"  provider: {quoted_provider}")
        else:
            end_idx = len(lines)
            block_indent: str | None = None
            default_line: int | None = None
            provider_line: int | None = None
            default_comment = ""
            provider_comment = ""
            for idx in range(model_idx + 1, len(lines)):
                ln = lines[idx]
                stripped = ln.strip()
                if not stripped or stripped.startswith("#"):
                    continue
                if not ln[0].isspace():
                    end_idx = idx
                    break
                m = re.match(r"^(\s+)([A-Za-z0-9_]+):\s*(.*)$", ln)
                if m:
                    cur_indent, key, raw_val = m.group(1), m.group(2), m.group(3)
                    if block_indent is None:
                        block_indent = cur_indent
                    if cur_indent != block_indent:
                        continue
                    if key == "default" and default_line is None:
                        default_line = idx
                        default_comment = self._extract_yaml_inline_comment(raw_val)
                    elif key == "provider" and provider_line is None:
                        provider_line = idx
                        provider_comment = self._extract_yaml_inline_comment(raw_val)
            indent = block_indent or "  "
            if default_line is not None:
                lines[default_line] = f"{indent}default: {quoted_model}{default_comment}"
            else:
                lines.insert(model_idx + 1, f"{indent}default: {quoted_model}")
                if provider_line is not None and provider_line >= model_idx + 1:
                    provider_line += 1
                end_idx += 1
            if quoted_provider is not None:
                if provider_line is not None:
                    lines[provider_line] = f"{indent}provider: {quoted_provider}{provider_comment}"
                else:
                    insert_at = (default_line + 1) if default_line is not None else (model_idx + 2)
                    lines.insert(insert_at, f"{indent}provider: {quoted_provider}")

        rendered = "\n".join(lines) + ("\n" if ends_nl or not lines else "")
        cfg_path.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_text(cfg_path, rendered, mode=0o600)

    def _discover_available_models(
        self, default_provider: str | None, default_model: str | None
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
        # Reuse non-secret model catalogs from local Pi models-store if present for shared providers
        pi_store = self.ctx.home / ".pi" / "agent" / "models-store.json"
        if pi_store.exists() and not pi_store.is_symlink():
            try:
                raw = read_json_object(pi_store)
                priority = [default_provider] if default_provider else []
                for p in priority + ["opencode-go", "google", "anthropic"]:
                    if not p or p not in raw or not isinstance(raw[p], dict):
                        continue
                    for item in raw[p].get("models", []):
                        if isinstance(item, dict) and isinstance(item.get("id"), str):
                            mid = item["id"].strip()
                            lbl = item.get("name") if isinstance(item.get("name"), str) else mid
                            add(p, mid, lbl)
            except AccountError:
                pass
        return out

    def set_default_model(self, model: str, provider: str | None = None) -> SwitchResult:
        model_id = validate_model_id(model)
        prov = validate_provider_id(provider) if provider else None
        cfg_path = self._active_config_path()
        if cfg_path.is_symlink():
            raise AccountError(f"Refusing symlink Hermes config: {cfg_path}")
        with self.ctx.lock():
            backup_dir = backup_files(
                self.ctx.backups_root,
                self.name,
                {"config.yaml": cfg_path},
            )
            self._patch_yaml_model_block(cfg_path, model_id, prov)
        cur_prov, cur_model = self._read_yaml_model_block(cfg_path)
        label = f"{cur_prov}/{cur_model}" if cur_prov else (cur_model or model_id)
        return SwitchResult(
            harness=self.name,
            profile=self._active_name(),
            mode="model",
            message=f"Set Hermes default model to '{label}'.",
            backup_path=str(backup_dir),
            details={"provider": cur_prov, "model": cur_model or model_id},
        )

    def _run_hermes(self, args: list[str]) -> subprocess.CompletedProcess[str]:
        binary = self.require_binary()
        try:
            return subprocess.run(
                [binary, *args],
                capture_output=True,
                text=True,
                timeout=20,
                check=False,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            raise AccountError(f"Failed to run hermes: {exc}") from exc

    def add_profile(self, profile: str) -> SwitchResult:
        name = validate_profile_name(profile)
        if name == "default":
            raise AccountError("'default' is reserved for the root Hermes profile.")
        if self._is_valid_profile_dir(self.profiles_dir / name):
            raise AccountError(f"Hermes profile '{name}' already exists.")
        proc = self._run_hermes(["profile", "create", name])
        if proc.returncode != 0:
            detail = (proc.stderr or proc.stdout).strip().splitlines()[-1:] or [f"exit {proc.returncode}"]
            raise AccountError(f"hermes profile create failed: {detail[0]}")
        return SwitchResult(
            harness=self.name,
            profile=name,
            mode="isolated",
            message=f"Created Hermes profile '{name}'. Run 'hermes -p {name} auth add <provider>' for isolated OAuth.",
        )

    def save_current(self, profile: str) -> SwitchResult:
        name = validate_profile_name(profile)
        if name == "default":
            raise AccountError("'default' cannot be used as a snapshot target name.")
        target = self.profiles_dir / name
        if not self._is_valid_profile_dir(target):
            self.add_profile(name)
        active = self._active_name()
        active_dir = self.profiles_dir / active
        src_dir = active_dir if (active != "default" and self._is_valid_profile_dir(active_dir)) else self.live_dir
        with self.ctx.lock():
            ensure_private_dir(target)
            if src_dir.resolve() != target.resolve():
                for fname in ("config.yaml", ".env", "auth.json"):
                    src = src_dir / fname
                    if src.exists():
                        atomic_copy_file(src, target / fname, mode=0o600)
        return SwitchResult(
            harness=self.name,
            profile=name,
            mode="global",
            message=f"Copied active Hermes ({active}) config/auth into profile '{name}'.",
        )

    def use_profile(self, profile: str) -> SwitchResult:
        name = validate_profile_name(profile)
        if name != "default" and not self._is_valid_profile_dir(self.profiles_dir / name):
            raise AccountError(f"Hermes profile '{name}' not found under {self.profiles_dir}.")
        proc = self._run_hermes(["profile", "use", name])
        if proc.returncode != 0:
            detail = (proc.stderr or proc.stdout).strip().splitlines()[-1:] or [f"exit {proc.returncode}"]
            raise AccountError(f"hermes profile use failed: {detail[0]}")
        return SwitchResult(
            harness=self.name,
            profile=name,
            mode="global",
            message=f"Switched global Hermes profile to '{name}'.",
        )

    def remove_profile(self, profile: str) -> SwitchResult:
        name = validate_profile_name(profile)
        if name == "default":
            raise AccountError("Cannot delete the default Hermes profile.")
        if not self._is_valid_profile_dir(self.profiles_dir / name):
            raise AccountError(f"Hermes profile '{name}' not found.")
        proc = self._run_hermes(["profile", "delete", name, "--yes"])
        if proc.returncode != 0:
            detail = (proc.stderr or proc.stdout).strip().splitlines()[-1:] or [f"exit {proc.returncode}"]
            raise AccountError(f"hermes profile delete failed: {detail[0]}")
        return SwitchResult(
            harness=self.name,
            profile=name,
            mode="global",
            message=f"Deleted Hermes profile '{name}'.",
        )

    def launch_spec(self, profile: str, extra_args: list[str] | None = None) -> LaunchSpec:
        name = validate_profile_name(profile)
        if name != "default" and not self._is_valid_profile_dir(self.profiles_dir / name):
            raise AccountError(f"Hermes profile '{name}' not found.")
        binary = self.require_binary()
        args = list(extra_args or [])
        if name == "default":
            return LaunchSpec(harness=self.name, profile=name, argv=[binary, *args])
        return LaunchSpec(harness=self.name, profile=name, argv=[binary, "-p", name, *args])
