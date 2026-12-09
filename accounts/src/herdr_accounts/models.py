"""Core data models and strict input validation for herdr-accounts."""

from __future__ import annotations

import re
from dataclasses import asdict, dataclass, field
from typing import Any

PROFILE_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
MODEL_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,159}$")


class AccountError(Exception):
    """Domain error raised by vault, adapters, or CLI commands."""

    def __init__(self, message: str, exit_code: int = 1) -> None:
        super().__init__(message)
        self.exit_code = exit_code


def validate_profile_name(name: str) -> str:
    """Validate a profile slug to prevent traversal, injection, or shell issues."""
    if not isinstance(name, str) or not name:
        raise AccountError("Profile name must be a non-empty string.")
    if "\x00" in name or ".." in name or "/" in name or "\\" in name:
        raise AccountError(f"Invalid profile name: {name!r}")
    if not PROFILE_NAME_RE.match(name):
        raise AccountError(
            f"Invalid profile name {name!r}: must start with alphanumeric and use only [A-Za-z0-9._-] (max 64 chars)."
        )
    return name


def validate_provider_id(provider: str) -> str:
    """Validate a provider identifier slug."""
    if not isinstance(provider, str) or not provider:
        raise AccountError("Provider name must be a non-empty string.")
    if "\x00" in provider or ".." in provider or "/" in provider or "\\" in provider:
        raise AccountError(f"Invalid provider name: {provider!r}")
    if not PROFILE_NAME_RE.match(provider):
        raise AccountError(
            f"Invalid provider name {provider!r}: must start with alphanumeric and use only [A-Za-z0-9._-] (max 64 chars)."
        )
    return provider


def validate_model_id(model: str) -> str:
    """Validate a model identifier (rejecting control chars, whitespace, or traversal)."""
    if not isinstance(model, str) or not model:
        raise AccountError("Model ID must be a non-empty string.")
    if any(ch in model for ch in ("\x00", "\n", "\r", "\t", " ")) or ".." in model or "\\" in model:
        raise AccountError(f"Invalid model ID: {model!r}")
    if not MODEL_ID_RE.match(model):
        raise AccountError(
            f"Invalid model ID {model!r}: must start with alphanumeric and use only [A-Za-z0-9._:/@-] (max 160 chars)."
        )
    return model


@dataclass
class AdapterCapabilities:
    global_swap: bool
    isolated_launch: bool
    native_profiles: bool = False
    health_check: bool = False
    model_config: bool = False

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class AccountProfile:
    harness: str
    name: str
    active: bool
    source: str  # "vault" | "native"
    label: str = ""
    detail: str = ""
    status: str = "ok"
    can_global_switch: bool = True
    can_isolated_launch: bool = True
    metadata: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class HarnessStatus:
    harness: str
    display_name: str
    installed: bool
    binary: str | None
    active_profile: str | None
    profiles: list[AccountProfile]
    capabilities: AdapterCapabilities
    warnings: list[str] = field(default_factory=list)
    default_provider: str | None = None
    default_model: str | None = None
    available_models: list[dict[str, Any]] = field(default_factory=list)
    configured_providers: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "harness": self.harness,
            "display_name": self.display_name,
            "installed": self.installed,
            "binary": self.binary,
            "active_profile": self.active_profile,
            "profiles": [p.to_dict() for p in self.profiles],
            "capabilities": self.capabilities.to_dict(),
            "warnings": list(self.warnings),
            "default_provider": self.default_provider,
            "default_model": self.default_model,
            "available_models": list(self.available_models),
            "configured_providers": list(self.configured_providers),
        }


@dataclass
class SwitchResult:
    harness: str
    profile: str
    mode: str  # "global" | "isolated"
    message: str
    backup_path: str | None = None
    details: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class LaunchSpec:
    harness: str
    profile: str
    argv: list[str]
    env_overrides: dict[str, str] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)
