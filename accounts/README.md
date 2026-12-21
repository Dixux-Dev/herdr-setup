# herdr-accounts

Multi-harness subscriptions, default model, and account manager CLI + native `herdr-app` GPUI mod for Linux (`fish`/`bash`).

## Architecture

`herdr-accounts` separates credential/config management from UI into two layers:

1. **Standalone CLI (`bin/herdr-accounts`)**: Python 3 standard-library engine with pluggable harness adapters, a persistent subscription catalog (`subscriptions.json`), safe default model/provider configuration, atomic `0600` writes, `0700` vault storage (`~/.local/share/herdr-accounts`), `flock` serialization, and rolling backups before global swaps or config updates.
2. **Native `herdr-app` Mod (`mod/`)**: Polished GPUI side panel and fallback overlay (`~/.config/herdr-app/mods/accounts/`) using official shipped SVG logos (`icons/claude.svg`, `icons/gemini.svg`, `icons/opencode.svg`, `icons/pi.svg`, `icons/hermes.svg`, `icons/antigravity.svg`). Reads live status via `herdr-accounts status --json` (including on remote `herdr-core` hosts via `exec(..., { on: space.machine })`), toggles subscription availability per harness, switches default providers/models/accounts in 1 click, and launches isolated tabs/splits via `herdr-accounts run <harness> <profile>`.

## Supported Harnesses

| Harness | Global Switch (`use`) | Default Model (`model`) | Isolated Pane Launch (`run`) |
| --- | --- | --- | --- |
| `claude` | Swaps `~/.claude/.credentials.json` + patches only `oauthAccount`/`userID` in `~/.claude.json` | Patches `model` in `~/.claude/settings.json` | `CLAUDE_CONFIG_DIR=<vault>/profiles/claude/<name>/config_dir claude` (symlinks shared `settings.json`, `CLAUDE.md`, `skills/`, `plugins/`, `projects/`) |
| `pi` | Swaps `~/.pi/agent/auth.json` + patches `defaultProvider`/`defaultModel` in `settings.json` | Patches `defaultProvider`/`defaultModel` in `~/.pi/agent/settings.json` | `PI_CODING_AGENT_DIR=<vault>/profiles/pi/<name>/agent_dir PI_CODING_AGENT_SESSION_DIR=~/.pi/agent/sessions pi` |
| `opencode` | Native `opencode auth switch <target> <credential>` (or SQLite WAL-safe restore for vault snapshots) | Patches `model` in `~/.config/opencode/opencode.json` | `XDG_DATA_HOME=<vault>/profiles/opencode/<name>/xdg_data opencode --standalone` |
| `hermes` | Native `hermes profile use <name>` | Surgical update of `model:` block in `~/.hermes/config.yaml` (preserving comments) | `hermes -p <name>` (or `hermes` for `default`) |
| `agy` | Native `agy` CLI only (no global swap; OAuth credentials live in the OS keyring, default account at `~/.gemini/antigravity-cli`) | Native (managed inside the `agy` CLI) | `agy acp --app-data-dir agy-<name>` via `run agy <name> -- acp` (`default` launches `agy`; top-level `agy` 1.5+ has no `--app-data-dir`) |
| `codex` | Swaps `~/.codex/auth.json` | Patches top-level `model` in `~/.codex/config.toml` | `CODEX_HOME=<vault>/profiles/codex/<name>/codex_home codex` (symlinks shared `config.toml`, `skills/`, `plugins/`, `models_cache.json`, `version.json`) |

## Quick Start

```fish
# 1. Link CLI (~/.local/bin/herdr-accounts), mod (~/.config/herdr-app/mods/accounts), cloned layout, and ctrl-shift-a
./bin/herdr-accounts install-herdr

# 2. View subscriptions, harness availability, accounts, and default models
herdr-accounts status
herdr-accounts subs

# 3. Toggle which harnesses can use a subscription, or apply it as default
herdr-accounts sub-toggle opencode-go pi --on
herdr-accounts sub-apply opencode-go pi --model deepseek-v4-pro
herdr-accounts sub-add codex-pro --name "Codex Pro" --brand codex --harnesses pi,opencode
herdr-accounts sub-remove codex-pro

# 4. Inspect or change a harness's default model/provider
herdr-accounts model pi
herdr-accounts model pi gemini-4-neon-high --provider antigravity
herdr-accounts model claude claude-opus-4-6
herdr-accounts model opencode deepseek-v4-pro --provider opencode-go
herdr-accounts model hermes deepseek-v4-pro --provider opencode-go

# 5. Save active logins, create isolated profiles, switch global defaults, or open isolated panes
herdr-accounts save claude work
herdr-accounts add claude personal
herdr-accounts use claude personal
herdr-accounts run claude work

# 6. Check binaries, vault permissions, and adapter health
herdr-accounts doctor
```

## Inside `herdr-app`

`install-herdr` installs the mod and clones `layouts/main.json` into a personal `layouts/herdr-accounts.json` with a docked right-hand **`Accounts`** side panel (`accounts-panel`), without touching the shipped `main.json` layout:

- Switch to the docked layout with **`Ctrl+Shift+L`** (or `herdr-app do layout.switch --name herdr-accounts`).
- Press **`Ctrl+Shift+A`** to toggle the docked side panel (`layout.toggle:accounts-panel`) in `herdr-accounts`, or open the popup overlay (`mod.open:accounts`) in any other layout.
- **Remote `herdr-core` support:** The mod automatically targets the active space's machine (`exec(..., { on: space.machine })`) and refreshes when you switch between local and remote spaces. Because `herdr-app` loads `mods/` and `layouts/` from the client machine running the GUI window, copy `mod/{mod.json,main.js}` into `~/.config/herdr-app/mods/accounts/` (and optionally `layouts/herdr-accounts.json` + `keys.json` binding) on any remote client machine you connect from.

### Panel Views & Controls

- **`Subscriptions` tab**: Visual cards for each subscription (`Claude`, `Gemini`, `OpenCode Go`, plus custom subs via **`+ Sub`**) with official SVG logos, status pills (`active` / `Ready` / `Setup`), interactive harness logo chips to toggle availability on/off, and 1-click **`Use on <Harness>`** default switching.
- **`Harnesses` tab**: Per-harness cards with official SVG logos, current default account and default model bar, expandable **`Model ▾`** quick picker (discovered models + custom model ID input), profile switching (**`Default`**), isolated **`Tab`** / **`Split`** launches, and quick **`+ Save`** / **`+ New`** actions.
- **Keyboard shortcuts**: `Enter` (set default), `Ctrl+Enter` (isolated tab), `Ctrl+S` (isolated split), `Tab` (switch view / filter harness), `Ctrl+N` (open Save/New/Sub drawer), `Ctrl+R` (refresh), `Esc` (close drawer/picker/overlay).

## Security Invariants

- Vault directories enforce `0700`; credential, backup, and catalog files enforce `0600` (immune to process `umask`) and reject symlinks.
- Global swaps and config/model updates take an exclusive `flock`, create rolling backups (last 10), and write atomically via temp file + `fsync` + `os.replace`.
- OpenCode SQLite snapshots use SQLite's online backup API to stay WAL-consistent.
- No command or JSON output ever prints raw API keys or OAuth tokens.

## Tests

```fish
python3 -W error::ResourceWarning -m unittest discover -s tests -v
herdr-app check mod
```
