# herdr-setup

Personal mods, layouts, and account-switching CLI for [Herdr](https://herdr.app).

## Contents

- `mods/projects/` — Space-grouped project sidebar with auto-detected rasterized logos and open agent/terminal trees.
- `mods/git-graph/` — Compact visual Git commit graph with Bezier lane curves, GitHub PR badges, infinite scroll, commit inspection drawer, and a `?` legend button. A strip on top shows how many commits are waiting to be pushed or pulled, and a cloud marks the remote in the graph. Agents show on their branch with the same marks as the `projects` sidebar, and hovering one lights up the other.
  It also tidies linked worktrees of the repository it shows: closing the tab of a clean one removes it, an empty one nobody uses goes after 30 minutes, and unfinished work is announced and stays listed for review. A worktree with ignored files that have no identical copy in the main checkout, such as an edited `.env`, is kept and announced; rebuildable folders like `node_modules` do not count.
  Live worktree relationships show as a capsule for shared commits, a faded node for branches already inside another, a dotted green link from a branch to the merge that brought in its newer copy, and a gutter bracket for overlapping or conflicting edits. Paused rebases, merges, cherry-picks, reverts, patches and bisects, commits on no branch, unreadable folders and stashes are drawn too, and none of them is ever cleaned up automatically.
- `mods/worktree-close/` — Dialog to resume, merge, keep or discard a worktree with unfinished work.
- `accounts/` — Local CLI (`herdr-accounts`) and Herdr panel mod for managing AI subscription accounts, usage bars, and harness toggles. See [accounts/README.md](accounts/README.md).
- `config/` — `keys.json`, `settings.json` and `themes/`, copied from `~/.config/herdr-app` by the sync job.
- `sync/` — Linux auto-sync: `herdr-sync.sh` commits and pushes config changes every 2 minutes through a systemd user timer.
- `windows/` — Windows receiver: `sync.ps1` pulls the repo and copies mods, layout and config into Herdr; `install.ps1` registers it as the `HerdrSync` scheduled task (every 5 minutes and at logon).
- `layouts/projects.json` — Workspace layout pairing the `projects` sidebar on the left with `git-graph` and `accounts` stacked on the right.

## Requirements

- [Herdr](https://herdr.app) (`herdr-app`)
- Python 3 (for `accounts` CLI and PNG rasterization in `git-graph`)
- `rsvg-convert`, `resvg`, or ImageMagick `magick` (optional, for SVG project logo rasterization in `projects`)
- [Worktrunk](https://worktrunk.dev) for merging worktrees: `wt` on Linux, `git-wt` on Windows, where `wt` is Windows Terminal
- GitHub CLI (`gh`, optional, for PR badges in `git-graph`)

## Install

```bash
git clone https://github.com/Dixux-Dev/herdr-setup.git
cd herdr-setup
chmod +x install.sh
./install.sh
```

`install.sh` symlinks the mods, layout, and `herdr-accounts` CLI into `~/.config/herdr-app/` and `~/.local/bin/`, backing up any existing non-symlink targets.

`install.sh` also enables `herdr-sync.timer`. Check it with `systemctl --user list-timers herdr-sync.timer` and `journalctl --user -u herdr-sync`.

### Windows

```powershell
git clone https://github.com/Dixux-Dev/herdr-setup.git "$HOME\code\herdr-setup"
powershell -NoProfile -ExecutionPolicy Bypass -File "$HOME\code\herdr-setup\windows\install.ps1"
```

The last run is logged to `%LOCALAPPDATA%\herdr-sync\sync.log`. Existing `keys.json` and `settings.json` are backed up to `.backups\<timestamp>` on install.

Switch to the layout in Herdr:

```bash
herdr-app do layout.switch --name projects
```

## Verify

```bash
node --test tests/*.test.mjs
herdr-app check ~/.config/herdr-app/mods/projects
herdr-app check ~/.config/herdr-app/mods/git-graph
herdr-app check ~/.config/herdr-app/mods/accounts
cd accounts && python3 -m unittest discover -s tests
```
