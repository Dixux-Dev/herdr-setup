#!/usr/bin/env bash
set -euo pipefail
export ALLOW_MAIN=1

REPO_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)"
HERDR_DIR="${HERDR_APP_HOME:-${XDG_CONFIG_HOME:-$HOME/.config}/herdr-app}"

cd "$REPO_DIR"

[ "$(git branch --show-current)" = "main" ] || exit 0
if [ -d .git/rebase-merge ] || [ -d .git/rebase-apply ] || [ -f .git/MERGE_HEAD ]; then
    exit 0
fi

mkdir -p config/themes
for f in keys.json settings.json; do
    if [ -f "$HERDR_DIR/$f" ]; then
        cp -p "$HERDR_DIR/$f" "config/$f"
    fi
done
if [ -d "$HERDR_DIR/themes" ]; then
    rsync -a --delete "$HERDR_DIR/themes/" config/themes/
fi

git add -A
if ! git diff --cached --quiet; then
    git commit -q -m "chore(sync): auto-sync herdr config"
fi

git pull -q --rebase=merges --autostash
if [ "$(git rev-list --count '@{u}..HEAD')" -gt 0 ]; then
    git push -q
fi
