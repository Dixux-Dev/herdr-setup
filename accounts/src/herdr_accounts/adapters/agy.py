"""Native Antigravity (agy) CLI adapter."""

from __future__ import annotations

from pathlib import Path

from ..models import (
    AccountError,
    AccountProfile,
    AdapterCapabilities,
    HarnessStatus,
    LaunchSpec,
    SwitchResult,
    validate_profile_name,
)
from .base import HarnessAdapter


class AgyAdapter(HarnessAdapter):
    name = "agy"
    display_name = "Antigravity (agy)"
    binary_name = "agy"
    capabilities = AdapterCapabilities(
        global_swap=False,
        isolated_launch=False,
        native_profiles=True,
        health_check=False,
    )

    @property
    def gemini_dir(self) -> Path:
        return self.ctx.home / ".gemini"

    def _scan_disk_profiles(self) -> list[AccountProfile]:
        profiles: list[AccountProfile] = []
        if (self.gemini_dir / "antigravity-cli").is_dir():
            profiles.append(
                AccountProfile(
                    harness=self.name,
                    name="default",
                    active=True,
                    source="native",
                    label="~/.gemini/antigravity-cli",
                    detail="native agy CLI",
                    status="ok",
                    can_global_switch=False,
                    can_isolated_launch=True,
                )
            )
        if not self.gemini_dir.is_dir():
            return profiles
        for p in sorted(self.gemini_dir.iterdir(), key=lambda x: x.name):
            if p.is_dir() and p.name.startswith("agy-") and len(p.name) > 4:
                pname = p.name[4:]
                profiles.append(
                    AccountProfile(
                        harness=self.name,
                        name=pname,
                        active=False,
                        source="native",
                        label=f"~/.gemini/{p.name}",
                        detail="native ACP profile",
                        status="ok",
                        can_global_switch=False,
                        can_isolated_launch=False,
                    )
                )
        return profiles

    def status(self) -> HarnessStatus:
        binary = self.resolve_binary()
        profiles = self._scan_disk_profiles()
        active_profile = next((p.name for p in profiles if p.active), None)
        return HarnessStatus(
            harness=self.name,
            display_name=self.display_name,
            installed=binary is not None,
            binary=binary,
            warnings=[],
            active_profile=active_profile,
            profiles=profiles,
            capabilities=self.capabilities,
            default_provider="antigravity" if profiles else None,
            default_model=None,
            available_models=[],
            configured_providers=["antigravity", "gemini"] if profiles else [],
        )

    def set_default_model(self, model: str, provider: str | None = None) -> SwitchResult:
        raise AccountError("Antigravity (agy) manages its default model natively inside the agy CLI.")

    def use_profile(self, profile: str) -> SwitchResult:
        name = validate_profile_name(profile)
        raise AccountError(
            f"Antigravity (agy) manages OAuth credentials natively in the OS keyring and does not support global profile switching to '{name}'. "
            f"Use 'agy' to switch accounts or 'herdr-accounts run agy {name} -- acp' for an isolated ACP profile."
        )

    def add_profile(self, profile: str) -> SwitchResult:
        name = validate_profile_name(profile)
        cmd = "agy" if name == "default" else f"agy acp --login --app-data-dir agy-{name}"
        raise AccountError(f"Authenticate Antigravity profile '{name}' natively by running: {cmd}")

    def save_current(self, profile: str) -> SwitchResult:
        name = validate_profile_name(profile)
        cmd = "agy" if name == "default" else f"agy acp --login --app-data-dir agy-{name}"
        raise AccountError(
            f"agy >= 1.5 stores OAuth credentials in the OS keyring rather than a copyable file. "
            f"Authenticate natively by running: {cmd}"
        )

    def remove_profile(self, profile: str) -> SwitchResult:
        name = validate_profile_name(profile)
        raise AccountError(
            f"Refusing automatic deletion of agy profile '{name}' because credentials live in the OS keyring and ~/.gemini/agy-{name}. Remove manually if intended."
        )

    def launch_spec(self, profile: str, extra_args: list[str] | None = None) -> LaunchSpec:
        name = validate_profile_name(profile)
        binary = self.require_binary()
        args = list(extra_args or [])
        if args and args[0] == "acp":
            if name == "default":
                return LaunchSpec(harness=self.name, profile=name, argv=[binary, *args])
            sub_args = args[1:]
            if "--app-data-dir" in sub_args or "--app_data_dir" in sub_args:
                return LaunchSpec(harness=self.name, profile=name, argv=[binary, *args])
            return LaunchSpec(
                harness=self.name,
                profile=name,
                argv=[binary, "acp", "--app-data-dir", f"agy-{name}", *sub_args],
            )
        if name == "default":
            return LaunchSpec(harness=self.name, profile=name, argv=[binary, *args])
        raise AccountError(
            f"agy 1.5+ top-level CLI does not support --app-data-dir for profile '{name}'. "
            f"Launch ACP isolated with 'herdr-accounts run agy {name} -- acp'."
        )
