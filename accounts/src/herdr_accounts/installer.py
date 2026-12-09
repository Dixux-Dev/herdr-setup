"""Idempotent installer wiring CLI, herdr-app mod, side-panel layout, and keys.json shortcuts."""

from __future__ import annotations

import copy
import datetime
import os
from pathlib import Path
from typing import Any

from .fs_safe import atomic_copy_file, atomic_write_json, read_json_object
from .models import AccountError, validate_profile_name

MOD_FILES = ("mod.json", "main.js")
SHIPPED_LAYOUTS = frozenset({"main", "terminals", "win98"})


def _ensure_symlink(link_path: Path, target: Path, *, expect_dir: bool) -> bool:
    if expect_dir and not target.is_dir():
        raise AccountError(f"Expected directory target does not exist: {target}")
    if not expect_dir and not target.exists():
        raise AccountError(f"Expected file target does not exist: {target}")
    link_path.parent.mkdir(parents=True, exist_ok=True)
    resolved_target = str(target.resolve())
    if link_path.is_symlink():
        if os.readlink(link_path) == resolved_target:
            return False
        link_path.unlink()
        os.symlink(resolved_target, link_path)
        return True
    if link_path.exists():
        raise AccountError(
            f"Refusing to overwrite existing non-symlink at {link_path}. Move or remove it first."
        )
    os.symlink(resolved_target, link_path)
    return True


def _sync_mod_copy(mod_dest: Path, mod_src: Path) -> bool:
    if mod_dest.is_symlink():
        mod_dest.unlink()
    mod_dest.mkdir(parents=True, exist_ok=True)
    changed = False
    for fname in MOD_FILES:
        src = mod_src / fname
        dst = mod_dest / fname
        src_bytes = src.read_bytes()
        if dst.exists() and not dst.is_symlink() and dst.read_bytes() == src_bytes:
            continue
        if dst.is_symlink():
            dst.unlink()
        atomic_copy_file(src, dst, mode=0o644)
        changed = True
    return changed


def _find_node(node: dict[str, Any], target_id: str) -> dict[str, Any] | None:
    if node.get("id") == target_id:
        return node
    children = node.get("children")
    if isinstance(children, list):
        for child in children:
            if isinstance(child, dict):
                found = _find_node(child, target_id)
                if found is not None:
                    return found
    return None


def _find_mod_block_id(node: dict[str, Any], panel_id: str, mod_name: str) -> tuple[bool, str | None]:
    node_id = node.get("id")
    if node_id == panel_id:
        return True, panel_id
    content = node.get("content")
    if isinstance(content, dict) and content.get("mod") == mod_name:
        return True, node_id if isinstance(node_id, str) and node_id else None
    children = node.get("children")
    if isinstance(children, list):
        for child in children:
            if isinstance(child, dict):
                found, matched_id = _find_mod_block_id(child, panel_id, mod_name)
                if found:
                    return True, matched_id
    return False, None


def _inject_panel_node(layout: dict[str, Any], panel_id: str, mod_name: str) -> tuple[dict[str, Any], bool, str | None]:
    found, existing_id = _find_mod_block_id(layout, panel_id, mod_name)
    if found:
        return layout, False, existing_id
    cloned = copy.deepcopy(layout)
    container = _find_node(cloned, "work-body") or cloned
    children = container.get("children")
    if not isinstance(children, list):
        raise AccountError(f"Layout container '{container.get('id', 'root')}' has no children list.")
    children.append(
        {
            "id": panel_id,
            "type": "block",
            "size": {"px": 340},
            "min": 260,
            "max": 640,
            "content": {"mod": mod_name},
        }
    )
    return cloned, True, panel_id


def install_herdr(
    repo_root: Path,
    bin_dir: Path,
    herdr_dir: Path,
    key_chord: str = "ctrl-shift-a",
    mod_name: str = "accounts",
    layout_name: str = "herdr-accounts",
    install_layout: bool = True,
    copy_mod: bool = False,
) -> dict[str, Any]:
    """Install CLI symlink, herdr-app mod, optional side-panel layout, and keybindings safely."""
    validate_profile_name(mod_name)
    if install_layout:
        validate_profile_name(layout_name)
        if layout_name in SHIPPED_LAYOUTS:
            raise AccountError(
                f"Refusing to modify shipped layout '{layout_name}'. Choose a personal layout name (e.g. 'herdr-accounts')."
            )

    cli_src = repo_root / "bin" / "herdr-accounts"
    mod_src = repo_root / "mod"
    cli_link = bin_dir / "herdr-accounts"
    mod_link = herdr_dir / "mods" / mod_name
    keys_path = herdr_dir / "keys.json"
    layouts_dir = herdr_dir / "layouts"
    main_layout_path = layouts_dir / "main.json"
    target_layout_path = layouts_dir / f"{layout_name}.json"
    panel_node_id = f"{mod_name}-panel"
    action = f"mod.open:{mod_name}"
    layout_section = f"layout:{layout_name}"
    layout_action = f"layout.toggle:{panel_node_id}"

    # Validate ALL preconditions before mutating any symlinks, layouts, or keys.json.
    if not cli_src.exists():
        raise AccountError(f"Expected CLI executable target does not exist: {cli_src}")
    if copy_mod:
        for fname in MOD_FILES:
            if not (mod_src / fname).is_file():
                raise AccountError(f"Expected mod file does not exist: {mod_src / fname}")
        if mod_link.exists() and not mod_link.is_dir() and not mod_link.is_symlink():
            raise AccountError(f"Refusing to overwrite non-directory at {mod_link}.")
    else:
        if mod_link.exists() and not mod_link.is_symlink():
            raise AccountError(
                f"Refusing to overwrite existing non-symlink at {mod_link}. Move or remove it first."
            )
    if cli_link.exists() and not cli_link.is_symlink():
        raise AccountError(
            f"Refusing to overwrite existing non-symlink at {cli_link}. Move or remove it first."
        )

    if keys_path.exists():
        keys_data = read_json_object(keys_path)
    else:
        keys_data = {}
    global_map = keys_data.get("global")
    if global_map is None:
        global_map = {}
        keys_data["global"] = global_map
    if not isinstance(global_map, dict):
        raise AccountError(f"Expected 'global' object in {keys_path}.")

    planned_layout: dict[str, Any] | None = None
    layout_will_write = False
    has_panel_layout = False
    effective_panel_id: str | None = None
    if install_layout:
        if target_layout_path.is_symlink():
            raise AccountError(f"Refusing to overwrite symlink layout at {target_layout_path}.")
        if target_layout_path.exists():
            existing_layout = read_json_object(target_layout_path)
            planned_layout, layout_will_write, effective_panel_id = _inject_panel_node(
                existing_layout, panel_node_id, mod_name
            )
            has_panel_layout = True
        elif main_layout_path.exists():
            base_layout = read_json_object(main_layout_path)
            planned_layout, layout_will_write, effective_panel_id = _inject_panel_node(
                base_layout, panel_node_id, mod_name
            )
            has_panel_layout = True

    layout_action = f"layout.toggle:{effective_panel_id}" if effective_panel_id else None
    if has_panel_layout and layout_action:
        existing_layout_keys = keys_data.get(layout_section)
        if existing_layout_keys is not None and not isinstance(existing_layout_keys, dict):
            raise AccountError(f"Expected '{layout_section}' object in {keys_path}.")

    # Apply validated mutations.
    os.chmod(cli_src, 0o755)
    cli_changed = _ensure_symlink(cli_link, cli_src, expect_dir=False)
    if not mod_src.is_dir():
        mod_src.mkdir(parents=True, exist_ok=True)
    if copy_mod:
        mod_changed = _sync_mod_copy(mod_link, mod_src)
    else:
        mod_changed = _ensure_symlink(mod_link, mod_src, expect_dir=True)

    layout_updated = False
    layout_backup: str | None = None
    if layout_will_write and planned_layout is not None:
        layouts_dir.mkdir(parents=True, exist_ok=True)
        if target_layout_path.exists():
            stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%d-%H%M%S")
            backup_path = layouts_dir / f"{layout_name}.json.bak-{stamp}"
            atomic_copy_file(target_layout_path, backup_path, mode=0o644)
            layout_backup = str(backup_path)
        atomic_write_json(target_layout_path, planned_layout, mode=0o644)
        layout_updated = True

    keys_need_update = global_map.get(key_chord) != action
    if has_panel_layout and layout_action:
        layout_map = keys_data.get(layout_section)
        if not isinstance(layout_map, dict) or layout_map.get(key_chord) != layout_action:
            keys_need_update = True

    keys_updated = False
    keys_backup: str | None = None
    if keys_need_update:
        if keys_path.exists():
            stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%d-%H%M%S")
            backup_path = herdr_dir / f"keys.json.bak-{stamp}"
            atomic_copy_file(keys_path, backup_path, mode=0o644)
            keys_backup = str(backup_path)
        global_map[key_chord] = action
        if has_panel_layout and layout_action:
            layout_map = keys_data.setdefault(layout_section, {})
            layout_map[key_chord] = layout_action
        atomic_write_json(keys_path, keys_data, mode=0o644)
        keys_updated = True

    return {
        "ok": True,
        "cli_link": str(cli_link),
        "cli_changed": cli_changed,
        "mod_link": str(mod_link),
        "mod_changed": mod_changed,
        "mod_copied": copy_mod,
        "layout_name": layout_name if has_panel_layout else None,
        "layout_path": str(target_layout_path) if has_panel_layout else None,
        "layout_updated": layout_updated,
        "layout_backup": layout_backup,
        "keys_path": str(keys_path),
        "key_chord": key_chord,
        "action": action,
        "layout_action": layout_action if has_panel_layout else None,
        "keys_updated": keys_updated,
        "keys_backup": keys_backup,
    }
