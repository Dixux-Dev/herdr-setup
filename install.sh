#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HERDR_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/herdr-app"
BIN_DIR="$HOME/.local/bin"
BACKUP_ROOT="$HERDR_DIR/.backups/$(date +%Y%m%d%H%M%S)"

SYSTEMD_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

mkdir -p "$HERDR_DIR/mods" "$HERDR_DIR/layouts" "$BIN_DIR" "$SYSTEMD_DIR"

link_path() {
    local src="$1"
    local dst="$2"
    local label="$3"

    if [ -L "$dst" ]; then
        rm -f "$dst"
    elif [ -e "$dst" ]; then
        mkdir -p "$BACKUP_ROOT"
        local backup="$BACKUP_ROOT/$label"
        mv "$dst" "$backup"
        printf 'Backed up %s -> %s\n' "$dst" "$backup"
    fi

    ln -s "$src" "$dst"
    printf 'Linked %s -> %s\n' "$dst" "$src"
}

link_path "$REPO_DIR/mods/projects" "$HERDR_DIR/mods/projects" "mod-projects"
link_path "$REPO_DIR/mods/git-graph" "$HERDR_DIR/mods/git-graph" "mod-git-graph"
link_path "$REPO_DIR/mods/new-menu" "$HERDR_DIR/mods/new-menu" "mod-new-menu"
link_path "$REPO_DIR/mods/worktree-close" "$HERDR_DIR/mods/worktree-close" "mod-worktree-close"
link_path "$REPO_DIR/accounts/mod" "$HERDR_DIR/mods/accounts" "mod-accounts"
link_path "$REPO_DIR/layouts/projects.json" "$HERDR_DIR/layouts/projects.json" "layout-projects.json"
link_path "$REPO_DIR/accounts/bin/herdr-accounts" "$BIN_DIR/herdr-accounts" "bin-herdr-accounts"
link_path "$REPO_DIR/sync/systemd/herdr-sync.service" "$SYSTEMD_DIR/herdr-sync.service" "systemd-herdr-sync.service"
link_path "$REPO_DIR/sync/systemd/herdr-sync.timer" "$SYSTEMD_DIR/herdr-sync.timer" "systemd-herdr-sync.timer"

systemctl --user daemon-reload
systemctl --user enable --now herdr-sync.timer
printf 'Enabled herdr-sync.timer\n'
