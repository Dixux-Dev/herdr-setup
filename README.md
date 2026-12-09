# herdr-setup

Personal mods, layouts, and account-switching CLI for [Herdr](https://herdr.app).

## Contents

- `mods/projects/` — Space-grouped project sidebar with auto-detected rasterized logos and open agent/terminal trees.
- `mods/git-graph/` — Compact visual Git commit graph with Bezier lane curves, GitHub PR badges, infinite scroll, and commit inspection drawer.
- `accounts/` — Local CLI (`herdr-accounts`) and Herdr panel mod for managing AI subscription accounts, usage bars, and harness toggles. See [accounts/README.md](accounts/README.md).
- `layouts/projects.json` — Workspace layout pairing the `projects` sidebar on the left with `git-graph` and `accounts` stacked on the right.

## Requirements

- [Herdr](https://herdr.app) (`herdr-app`)
- Python 3 (for `accounts` CLI and PNG rasterization in `git-graph`)
- `rsvg-convert`, `resvg`, or ImageMagick `magick` (optional, for SVG project logo rasterization in `projects`)
- GitHub CLI (`gh`, optional, for PR badges in `git-graph`)

## Install

```bash
git clone https://github.com/Dixux-Dev/herdr-setup.git
cd herdr-setup
chmod +x install.sh
./install.sh
```

`install.sh` symlinks the mods, layout, and `herdr-accounts` CLI into `~/.config/herdr-app/` and `~/.local/bin/`, backing up any existing non-symlink targets.

Switch to the layout in Herdr:

```bash
herdr-app do layout.switch --name projects
```

## Verify

```bash
herdr-app check ~/.config/herdr-app/mods/projects
herdr-app check ~/.config/herdr-app/mods/git-graph
herdr-app check ~/.config/herdr-app/mods/accounts
cd accounts && python3 -m unittest discover -s tests
```
