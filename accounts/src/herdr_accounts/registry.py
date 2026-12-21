"""Adapter registry wiring all supported harnesses."""

from __future__ import annotations

from .adapters.agy import AgyAdapter
from .adapters.base import AdapterContext, HarnessAdapter
from .adapters.claude import ClaudeAdapter
from .adapters.codex import CodexAdapter
from .adapters.dsh import DshAdapter
from .adapters.hermes import HermesAdapter
from .adapters.opencode import OpenCodeAdapter
from .adapters.pi import PiAdapter
from .models import AccountError


class AdapterRegistry:
    def __init__(self, adapters: list[HarnessAdapter]) -> None:
        self._adapters: dict[str, HarnessAdapter] = {a.name: a for a in adapters}
        self._order: list[str] = [a.name for a in adapters]

    def names(self) -> list[str]:
        return list(self._order)

    def all(self) -> list[HarnessAdapter]:
        return [self._adapters[name] for name in self._order]

    def get(self, harness: str) -> HarnessAdapter:
        key = harness.strip().lower()
        if key not in self._adapters:
            known = ", ".join(self._order)
            raise AccountError(f"Unknown harness {harness!r}. Supported harnesses: {known}.")
        return self._adapters[key]


def build_registry(ctx: AdapterContext | None = None) -> AdapterRegistry:
    resolved = ctx or AdapterContext()
    return AdapterRegistry(
        [
            ClaudeAdapter(resolved),
            PiAdapter(resolved),
            OpenCodeAdapter(resolved),
            HermesAdapter(resolved),
            AgyAdapter(resolved),
            DshAdapter(resolved),
            CodexAdapter(resolved),
        ]
    )
