import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  spaces,
  panes,
  agents,
  home,
  appHome,
  run,
  exec,
  readTextFile,
  writeTextFile,
  checking,
  theme,
  shared,
  setAgentOrder,
  window,
  layout,
} from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

const CANDIDATES = [
  "favicon.svg",
  "icon.svg",
  "apple-touch-icon.png",
  "icon.png",
  "favicon.png",
  "public/favicon.svg",
  "public/icon.svg",
  "public/apple-touch-icon.png",
  "public/icon.png",
  "public/favicon.png",
  "assets/icon.svg",
  "assets/icon.png",
  "src/assets/icon.svg",
  "src/app/icon.svg",
  "app/icon.svg",
  "app/icon.png",
  "site/public/favicon.svg",
  "site/dist/favicon.svg",
  "site/dist/apple-touch-icon.png",
  "web/public/favicon.svg",
  "static/favicon.svg",
  "logo.svg",
  "logo.png",
  "public/logo.svg",
  "public/logo.png",
  "assets/logo.svg",
  "assets/logo.png",
  "src/assets/logo.svg",
  "site/public/logo.svg",
  "site/dist/logo.svg",
  "web/public/logo.svg",
  "static/logo.svg",
];

const FOLDED_KEY = "projects.folded";
const DURATION_MS = 30000;
const LOGO_RETRY_MS = 60000;

function isWindowsHost() {
  return window()?.platform === "windows" || /^[A-Za-z]:[\\/]/.test(String(appHome() || ""));
}

function joinHostPath(...parts) {
  const sep = isWindowsHost() ? "\\" : "/";
  return parts
    .filter(Boolean)
    .map((p, i) => {
      const s = String(p).replace(/[\\/]+/g, sep);
      return i === 0 ? s.replace(/[\\/]+$/, "") : s.replace(/^[\\/]+|[\\/]+$/g, "");
    })
    .join(sep);
}

function logoCacheKey(root, machine) {
  return `${machine || ""}:${root}`;
}

function logoFileKey(root, machine) {
  return String(hash(machine ? `${machine}:${root}` : root));
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

async function ensureDirLocal(dir) {
  if (isWindowsHost()) await exec("cmd", ["/c", "if", "not", "exist", dir, "mkdir", dir], { timeout: 10000 });
  else await exec("mkdir", ["-p", dir], { timeout: 10000 });
}

async function writeBase64Local(cacheDir, dstPath, b64) {
  await ensureDirLocal(cacheDir);
  const tmpPath = `${dstPath}.b64`;
  let existing = null;
  try {
    existing = await readTextFile(tmpPath);
  } catch {}
  await writeTextFile(tmpPath, b64, existing);
  const result = isWindowsHost()
    ? await exec(
        "powershell",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `[IO.File]::WriteAllBytes(${psQuote(dstPath)}, [Convert]::FromBase64String([IO.File]::ReadAllText(${psQuote(tmpPath)}))); Remove-Item -LiteralPath ${psQuote(tmpPath)} -Force -ErrorAction SilentlyContinue`,
        ],
        { timeout: 15000 },
      )
    : await exec("sh", ["-c", 'base64 -d "$1" > "$2" && rm -f "$1"', "sh", tmpPath, dstPath], { timeout: 15000 });
  return result.code === 0;
}

function joinPath(base, relative) {
  if (!base) return String(relative ?? "");
  return `${String(base).replace(/\/+$/, "")}/${String(relative ?? "").replace(/^\/+/, "")}`;
}

function normalize(path) {
  if (!path) return "";
  let value = String(path).replace(/\\/g, "/");
  if (value === "~") value = home();
  else if (value.startsWith("~/")) value = joinPath(home(), value.slice(2));
  if (/^[A-Za-z]:\//.test(value)) {
    const drive = value.slice(0, 2);
    const parts = [];
    for (const part of value.slice(2).split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") {
        if (parts.length && parts.at(-1) !== "..") parts.pop();
        else parts.push("..");
      } else parts.push(part);
    }
    return `${drive}/${parts.join("/")}`;
  }
  const absolute = value.startsWith("/");
  const parts = [];
  for (const part of value.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length && parts.at(-1) !== "..") parts.pop();
      else if (!absolute) parts.push("..");
    } else parts.push(part);
  }
  const result = parts.join("/");
  return absolute ? `/${result}`.replace(/\/+$/, "") || "/" : result || ".";
}

function basename(path) {
  const value = normalize(path);
  if (value === "/" || value === ".") return value;
  return value.split("/").at(-1) || value;
}

function parentOf(path) {
  const value = normalize(path);
  if (value === "/" || value === ".") return value;
  const index = value.lastIndexOf("/");
  return index <= 0 ? "/" : value.slice(0, index);
}

function resolveFrom(value, folder) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  if (text.startsWith("/") || /^[A-Za-z]:[\\/]/.test(text)) return normalize(text);
  return normalize(joinPath(folder, text));
}

function displayPath(path) {
  const value = normalize(path);
  const base = normalize(home());
  if (value === base) return "~";
  if (value.startsWith(base + "/")) return `~${value.slice(base.length)}`;
  return value;
}

function appRelative(path) {
  const value = normalize(path);
  if (!value.startsWith("/")) return value;
  const target = value.split("/").filter(Boolean);
  const base = normalize(appHome()).split("/").filter(Boolean);
  let same = 0;
  while (same < target.length && same < base.length && target[same] === base[same]) same++;
  return [...Array(base.length - same).fill(".."), ...target.slice(same)].join("/") || ".";
}

function folderOf(space, allPanes) {
  const tabs = new Set((space.tabs ?? []).map((tab) => tab.id));
  return allPanes.find((pane) => tabs.has(pane.tab) && pane.cwd)?.cwd || space.folder || "";
}

function clean(text) {
  return (text ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();
}

function duration(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

function hash(text) {
  let value = 0;
  for (const char of String(text)) value = (value * 31 + (char.codePointAt(0) ?? 0)) | 0;
  return Math.abs(value);
}

function programIcon(program, size, color) {
  if (!program?.icon) return null;
  return program.tint
    ? svg(program.icon).size(size).flex_none().text_color(color)
    : image(program.icon).w(size).h(size).flex_none();
}

function projectRoot(common) {
  const value = normalize(common);
  return basename(value) === ".git" ? parentOf(value) : value;
}

export default class Projects extends View {
  init(_props, cx) {
    this.roots = {};
    this.resolving = new Set();
    this.logos = {};
    this.logoCheckedAt = {};
    this.detecting = new Set();
    this.config = null;
    this.configLoaded = false;
    this.hovered = null;
    try {
      const saved = JSON.parse(localStorage.getItem(FOLDED_KEY) ?? "[]");
      this.folded = new Set(Array.isArray(saved) ? saved : []);
    } catch {
      this.folded = new Set();
    }
    this.visible = window()?.visible !== false;
    if (!checking()) this.arm(cx);
  }

  arm(cx) {
    this.stopTimer();
    this.visible = true;
    this.timer = cx.timer.every(DURATION_MS, (timerCx) => this.tick(timerCx));
  }

  stopTimer() {
    if (!this.timer) return;
    this.timer.cancel();
    this.timer = null;
  }

  tick(cx) {
    if (window()?.visible === false) {
      this.visible = false;
      this.stopTimer();
      return;
    }
    cx.notify();
  }

  loadConfig(cx) {
    if (this.configLoaded || checking()) return;
    this.configLoaded = true;
    cx.spawn(async (asyncCx) => {
      let config = {};
      try {
        const text = await readTextFile(`${appHome()}/projects.json`);
        const parsed = text ? JSON.parse(text) : {};
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) config = parsed;
      } catch {}
      this.config = config;
      asyncCx.notify();
    });
  }

  resolveRoot(folder, machine, cx) {
    const cacheKey = `${machine || ""}:${folder}`;
    if (checking() || this.resolving.has(cacheKey)) return;
    this.resolving.add(cacheKey);
    cx.spawn(async (asyncCx) => {
      let root = this.roots[cacheKey] || folder;
      try {
        const opts = machine ? { cwd: folder, on: machine } : { cwd: folder };
        const result = await exec("git", ["rev-parse", "--git-common-dir"], opts);
        if (result.code === 0) {
          const common = resolveFrom(result.stdout, folder);
          if (common) root = projectRoot(common);
        }
      } catch {}
      this.roots[cacheKey] = root;
      this.resolving.delete(cacheKey);
      this.ensureLogo(root, machine, asyncCx);
      asyncCx.notify();
    });
  }

  ensureLogo(root, machine, cx) {
    const key = logoCacheKey(root, machine);
    if (!root || checking() || this.detecting.has(key)) return;
    if (Object.prototype.hasOwnProperty.call(this.logos, key)) {
      if (this.logos[key]) return;
      if (Date.now() - (this.logoCheckedAt[key] ?? 0) < LOGO_RETRY_MS) return;
    }
    this.detecting.add(key);
    const fileKey = logoFileKey(root, machine);
    const cacheDir = joinHostPath(appHome(), "data", "projects-logos");
    cx.spawn(async (asyncCx) => {
      let logo = null;
      try {
        if (machine) {
          const script = [
            'root=$1; shift 1',
            'found=""',
            'for f in "$@"; do if [ -f "$root/$f" ]; then found="$root/$f"; break; fi; done',
            'if [ -z "$found" ] && [ "$root" != "$HOME" ]; then',
            '  matches=$(find "$root" -maxdepth 4 \\( -name node_modules -o -name .git -o -name .next -o -name dist -o -name build -o -name target -o -name .venv -o -name vendor \\) -prune -o -type f \\( -name favicon.svg -o -name app-icon.svg -o -name icon.svg -o -name apple-touch-icon.png -o -name icon.png -o -name favicon.png -o -name logo.svg -o -name logo.png \\) -print 2>/dev/null)',
            '  for name in favicon.svg app-icon.svg icon.svg apple-touch-icon.png icon.png favicon.png logo.svg logo.png; do',
            '    while IFS= read -r m; do',
            '      case "$m" in */"$name") found="$m"; break 2 ;; esac',
            '    done <<EOF',
            '$matches',
            'EOF',
            '  done',
            'fi',
            'if [ -n "$found" ]; then',
            '  ext=$(printf "%s" "${found##*.}" | tr "A-Z" "a-z")',
            '  if [ "$ext" = "svg" ]; then',
            '    if command -v rsvg-convert >/dev/null 2>&1; then',
            '      printf "png\\n"',
            '      rsvg-convert -w 64 -h 64 --keep-aspect-ratio "$found" | base64 | tr -d "\\r\\n"',
            '    elif command -v resvg >/dev/null 2>&1; then',
            '      tmp=$(mktemp)',
            '      resvg -w 64 -h 64 "$found" "$tmp" && printf "png\\n" && base64 "$tmp" | tr -d "\\r\\n"; rm -f "$tmp"',
            '    else',
            '      printf "svg\\n"',
            '      base64 "$found" | tr -d "\\r\\n"',
            '    fi',
            '  else',
            '    printf "%s\\n" "$ext"',
            '    base64 "$found" | tr -d "\\r\\n"',
            '  fi',
            'fi',
          ].join("\n");
          const result = await exec("sh", ["-c", script, "sh", root, ...CANDIDATES], { cwd: root, on: machine, timeout: 15000 });
          if (result.code === 0 && result.stdout.trim()) {
            const text = result.stdout.trim();
            const nl = text.indexOf("\n");
            const ext = (nl === -1 ? text : text.slice(0, nl)).trim().toLowerCase();
            const b64 = (nl === -1 ? "" : text.slice(nl + 1)).replace(/\s+/g, "");
            if (/^[a-z0-9]+$/.test(ext) && b64) {
              const dstPath = joinHostPath(cacheDir, `${fileKey}.${ext}`);
              if (await writeBase64Local(cacheDir, dstPath, b64)) logo = `data/projects-logos/${fileKey}.${ext}`;
            }
          }
        } else if (isWindowsHost()) {
          const script = [
            `$root=${psQuote(root)}; $cache=${psQuote(cacheDir)}; $key=${psQuote(fileKey)}; $cands=@(${CANDIDATES.map(psQuote).join(",")})`,
            "$found=$null",
            "foreach ($c in $cands) { $p=Join-Path $root $c; if (Test-Path -LiteralPath $p -PathType Leaf) { $found=$p; break } }",
            "if (-not $found) {",
            "  $skip=@('node_modules','.git','.next','dist','build','target','.venv','vendor')",
            "  $names=@('favicon.svg','app-icon.svg','icon.svg','apple-touch-icon.png','icon.png','favicon.png','logo.svg','logo.png')",
            "  $items=Get-ChildItem -LiteralPath $root -Recurse -Depth 3 -File -ErrorAction SilentlyContinue | Where-Object { $names -contains $_.Name -and -not (($_.FullName -split '[\\\\/]') | Where-Object { $skip -contains $_ }) }",
            "  foreach ($n in $names) { $m=$items | Where-Object { $_.Name -eq $n } | Select-Object -First 1; if ($m) { $found=$m.FullName; break } }",
            "}",
            "if ($found) {",
            "  $ext=[IO.Path]::GetExtension($found).TrimStart('.').ToLowerInvariant()",
            "  if ($ext) {",
            "    New-Item -ItemType Directory -Force -Path $cache | Out-Null",
            "    $dst=Join-Path $cache ($key + '.' + $ext)",
            "    Copy-Item -LiteralPath $found -Destination $dst -Force",
            "    Write-Output ('data/projects-logos/' + $key + '.' + $ext)",
            "  }",
            "}",
          ].join("\n");
          const result = await exec("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { timeout: 15000 });
          const cached = result.code === 0 ? result.stdout.trim() : "";
          if (cached) logo = cached;
        } else {
          const script = [
            'root=$1; cache=$2; key=$3; home_dir=$4; shift 4',
            'found=""',
            'for f in "$@"; do if [ -f "$root/$f" ]; then found="$root/$f"; break; fi; done',
            'if [ -z "$found" ] && [ "$root" != "$home_dir" ]; then',
            '  matches=$(find "$root" -maxdepth 4 \\( -name node_modules -o -name .git -o -name .next -o -name dist -o -name build -o -name target -o -name .venv -o -name vendor \\) -prune -o -type f \\( -name favicon.svg -o -name app-icon.svg -o -name icon.svg -o -name apple-touch-icon.png -o -name icon.png -o -name favicon.png -o -name logo.svg -o -name logo.png \\) -print 2>/dev/null)',
            '  for name in favicon.svg app-icon.svg icon.svg apple-touch-icon.png icon.png favicon.png logo.svg logo.png; do',
            '    while IFS= read -r m; do',
            '      case "$m" in */"$name") found="$m"; break 2 ;; esac',
            '    done <<EOF',
            '$matches',
            'EOF',
            '  done',
            'fi',
            'if [ -n "$found" ]; then',
            '  ext="${found##*.}"',
            '  mkdir -p "$cache"',
            '  if [ "$ext" = "svg" ]; then',
            '    dst="$cache/$key.png"',
            '    if [ ! -f "$dst" ] || [ "$found" -nt "$dst" ]; then',
            '      if command -v rsvg-convert >/dev/null 2>&1; then rsvg-convert -w 64 -h 64 --keep-aspect-ratio "$found" -o "$dst"',
            '      elif command -v resvg >/dev/null 2>&1; then resvg -w 64 -h 64 "$found" -o "$dst"',
            '      else cp -f "$found" "$cache/$key.svg"; printf "data/projects-logos/%s.svg" "$key"; exit 0; fi',
            '    fi',
            '    printf "data/projects-logos/%s.png" "$key"',
            '  else',
            '    dst="$cache/$key.$ext"',
            '    if [ ! -f "$dst" ] || ! cmp -s "$found" "$dst"; then cp -f "$found" "$dst"; fi',
            '    printf "data/projects-logos/%s.%s" "$key" "$ext"',
            '  fi',
            'fi',
          ].join("\n");
          const result = await exec("sh", ["-c", script, "sh", root, cacheDir, fileKey, normalize(home()), ...CANDIDATES], { cwd: root });
          const cached = result.code === 0 ? result.stdout.trim() : "";
          if (cached) logo = cached;
        }
      } catch {}
      this.logos[key] = logo;
      this.logoCheckedAt[key] = Date.now();
      this.detecting.delete(key);
      asyncCx.notify();
    });
  }

  overrideFor(project) {
    const config = this.config ?? {};
    const names = [];
    if (project.rootPath) names.push(project.rootPath, displayPath(project.rootPath));
    if (project.key) names.push(project.key);
    if (project.baseName) names.push(project.baseName);
    for (const name of names) {
      const entry = config[name];
      if (entry && typeof entry === "object" && !Array.isArray(entry)) return entry;
    }
    return null;
  }

  logoFor(project) {
    const override = this.overrideFor(project);
    if (override?.icon) return override.icon;
    if (!project.rootPath) return null;
    return this.logos[logoCacheKey(project.rootPath, project.machine)] ?? null;
  }

  projectColor(project, t) {
    const override = this.overrideFor(project);
    if (override?.color) {
      const color = String(override.color);
      return color.startsWith("#") ? color : t[color] ?? color;
    }
    const colors = shared("space.colors") ?? {};
    const stored = project.primary ? colors[project.primary.id] : null;
    if (stored) {
      const color = String(stored);
      return color.startsWith("#") ? color : t[color] ?? color;
    }
    return t[`ansi${(hash(project.rootPath || project.key) % 6) + 1}`] ?? t.accent;
  }

  initial(project) {
    if (project.name === "~") return "~";
    return [...String(project.name || "?")][0]?.toUpperCase() ?? "?";
  }

  collectProjects(cx) {
    this.loadConfig(cx);
    const allPanes = panes();
    const bySpace = new Map();
    for (const agent of agents()) {
      if (!bySpace.has(agent.space)) bySpace.set(agent.space, []);
      bySpace.get(agent.space).push(agent);
    }

    const projects = [];
    for (const space of spaces()) {
      const folder = folderOf(space, allPanes);
      const actual = normalize(folder) || normalize(home());
      const cacheKey = `${space.machine || ""}:${actual}`;
      if (!Object.prototype.hasOwnProperty.call(this.roots, cacheKey)) {
        const wtMatch = /[\\/]worktrees[\\/]([^\\/]+)[\\/][^\\/]+$/.exec(actual);
        this.roots[cacheKey] = wtMatch ? actual.replace(/[\\/]worktrees[\\/]([^\\/]+)[\\/][^\\/]+$/, `/code/${wtMatch[1]}`) : actual;
        if (folder && folder !== "~") this.resolveRoot(actual, space.machine ?? null, cx);
      }
      const rootPath = this.roots[cacheKey];
      const baseName = folder === "~" || (!space.machine && normalize(rootPath) === normalize(home()))
        ? "~"
        : basename(rootPath) || basename(folder) || space.name;
      const items = this.itemsForSpace(space, allPanes, bySpace.get(space.id) ?? []);
      const project = {
        key: space.id,
        machine: space.machine ?? null,
        rootPath,
        spaces: [space],
        spaceItems: [{ space, items }],
        items,
        primary: space,
        name: "",
        baseName,
      };
      const override = this.overrideFor(project);
      project.name = space.named ? space.name : override?.name ? String(override.name) : baseName || space.name;
      if (project.rootPath) this.ensureLogo(project.rootPath, project.machine, cx);
      projects.push(project);
    }
    return projects;
  }

  itemsForSpace(space, allPanes, spaceAgents) {
    const tabs = new Set((space.tabs ?? []).map((tab) => tab.id));
    const tabIndex = new Map((space.tabs ?? []).map((tab, index) => [tab.id, tab.index ?? index]));
    const paneIndex = new Map(allPanes.map((pane, index) => [pane.pane, index]));
    const paneById = new Map(allPanes.map((pane) => [pane.pane, pane]));
    const paneByTerminal = new Map(allPanes.filter((pane) => pane.terminal).map((pane) => [pane.terminal, pane]));
    const agentPanes = new Set(spaceAgents.map((agent) => agent.pane));
    const agentTerminals = new Set(spaceAgents.map((agent) => agent.address));
    const items = [];
    for (const agent of spaceAgents) {
      const pane = paneById.get(agent.pane) ?? paneByTerminal.get(agent.address) ?? null;
      items.push({
        kind: "agent",
        agent,
        branch: pane?.branch || null,
        sort: [tabIndex.get(agent.tab) ?? agent.tab_index ?? 0, paneIndex.get(agent.pane) ?? 0],
      });
    }
    for (const pane of allPanes) {
      if (!pane.terminal || !tabs.has(pane.tab)) continue;
      if (agentPanes.has(pane.pane) || agentTerminals.has(pane.terminal)) continue;
      items.push({
        kind: "terminal",
        pane,
        space,
        branch: pane.branch || null,
        sort: [tabIndex.get(pane.tab) ?? 0, paneIndex.get(pane.pane) ?? 0],
      });
    }
    items.sort((a, b) => a.sort[0] - b.sort[0] || a.sort[1] - b.sort[1]);
    return items;
  }

  agentTitle(agent) {
    if (agent.pane_name) return agent.pane_name;
    const title = clean(agent.title);
    const dup = title.match(/^([a-z0-9_-]+)\s*[-·]\s*\1$/i);
    if (dup) return agent.program?.name || dup[1];
    if (title && title !== agent.address && title.toLowerCase() !== (agent.program?.key ?? "").toLowerCase()) return title;
    if (agent.tab_name) return clean(agent.tab_name) || agent.tab_name;
    return agent.program?.name || agent.app || "Agent";
  }

  terminalTitle(pane) {
    if (pane.name) return pane.name;
    return clean(pane.title) || pane.program?.name || "Terminal";
  }

  statusDot(t, status) {
    if (status === "working") {
      return svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900);
    }
    if (status === "blocked") return div().size(7).flex_none().rounded(4).bg(t.blocked);
    if (status === "done") return div().size(7).flex_none().rounded(4).bg(t.done ?? t.accent);
    return div().size(7).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
  }

  projectStatus(project) {
    const statuses = project.items.filter((item) => item.kind === "agent").map((item) => item.agent.status);
    if (statuses.includes("blocked")) return "blocked";
    if (statuses.includes("done")) return "done";
    if (statuses.includes("working")) return "working";
    return null;
  }

  logo(project, size, t) {
    const source = this.logoFor(project);
    if (source) {
      const path = String(source);
      if (path.toLowerCase().endsWith(".svg")) return svg(path).size(size).flex_none().text_color(t.foreground);
      return image(appRelative(path)).w(size).h(size).rounded(size >= 24 ? 7 : 4).flex_none();
    }
    return div()
      .size(size)
      .flex_none()
      .rounded(size >= 24 ? 7 : 5)
      .bg(this.projectColor(project, t))
      .flex()
      .items_center()
      .justify_center()
      .text_size(size >= 24 ? 13 : 10.5)
      .font_bold()
      .text_color(t.accent_foreground)
      .child(this.initial(project));
  }

  glyph(t, size) {
    return div().size(size).flex_none().flex().items_center().justify_center().text_size(size - 3).text_color(t.dim).child("›");
  }

  branchTick(t, top) {
    return div().absolute().left(-9).top(top).w(6).h(1).flex_none().bg(t.border);
  }

  needsYou(t) {
    return div().flex_none().px(6).h(17).rounded(5).bg(t.blocked + "26").text_size(10).font_semibold().text_color(t.blocked).flex().items_center().child("Needs you");
  }

  mini(item, t) {
    const program = item.kind === "agent" ? item.agent.program : item.pane.program;
    const status = item.kind === "agent" ? item.agent.status : null;
    const icon = programIcon(program, 12, t.muted);
    return div()
      .relative()
      .size(12)
      .flex_none()
      .child(icon ?? div().size(12).rounded(3).bg(t.raised).flex().items_center().justify_center().text_size(7).text_color(t.dim).child("•"))
      .when(status === "working" || status === "blocked", (el) =>
        el.child(div().absolute().right(-1).bottom(-1).size(4).rounded(2).bg(t[status] ?? t.dim)),
      );
  }

  addButton(project, index, t) {
    return div()
      .id(`project-add-${index}`)
      .size(18)
      .flex_none()
      .flex()
      .items_center()
      .justify_center()
      .rounded(4)
      .cursor_pointer()
      .hover((el) => el.bg(t.hover).text_color(t.foreground))
      .tooltip(`New tab in ${project.name}`)
      .on_click((_event, cx) => {
        cx.stop_propagation();
        run("tab.new", { space: project.primary.id });
      })
      .child(svg("mods/workspace-chrome/plus.svg").size(12));
  }

  chevron(project, index, folded, t) {
    return div()
      .id(`project-fold-${index}`)
      .size(16)
      .flex_none()
      .flex()
      .items_center()
      .justify_center()
      .rounded(4)
      .cursor_pointer()
      .hover((el) => el.bg(t.hover))
      .on_click((_event, cx) => {
        cx.stop_propagation();
        folded ? this.folded.delete(project.key) : this.folded.add(project.key);
        localStorage.setItem(FOLDED_KEY, JSON.stringify([...this.folded]));
        cx.notify();
      })
      .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11).text_color(t.dim));
  }

  projectRow(project, index, t) {
    const folded = this.folded.has(project.key);
    const active = project.spaces.some((space) => space.active);
    const blocked = project.items.some((item) => item.kind === "agent" && item.agent.status === "blocked");
    const done = project.items.some((item) => item.kind === "agent" && item.agent.status === "done");
    const extras = folded ? Math.max(0, project.items.length - 4) : 0;
    const subtitle = project.machine;
    return h_flex()
      .id(`project-${index}`)
      .relative()
      .min_h(subtitle ? 38 : 34)
      .px(6)
      .py(4)
      .gap(8)
      .rounded(8)
      .flex_none()
      .items_center()
      .cursor_pointer()
      .hover((style) => style.bg(t.hover))
      .on_hover((on, cx) => {
        if (on) this.hovered = project.key;
        else if (this.hovered === project.key) this.hovered = null;
        cx.notify();
      })
      .on_click(() => run("space.select", { id: project.primary.id }))
      .child(this.logo(project, 30, t))
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(1)
          .child(
            div()
              .truncate()
              .text_size(13)
              .when(active, (el) => el.font_semibold().text_color(t.foreground))
              .when(!active, (el) => el.font_medium().text_color(t.muted))
              .child(project.name),
          )
          .when(Boolean(subtitle), (el) =>
            el.child(
              div().truncate().text_size(11).text_color(t.dim).child(subtitle),
            ),
          ),
      )
      .when(blocked, (el) => el.child(this.needsYou(t)))
      .when(!blocked && done && folded, (el) => el.child(div().size(7).flex_none().rounded(4).bg(t.done ?? t.accent)))
      .when(folded && project.items.length > 0, (el) =>
        el.child(h_flex().flex_none().gap(3).items_center().children(project.items.slice(0, 4).map((item) => this.mini(item, t)))),
      )
      .when(folded && extras > 0, (el) => el.child(div().flex_none().text_size(10).text_color(t.dim).child(`+${extras}`)))
      .when(this.hovered === project.key, (el) => el.child(this.addButton(project, index, t)))
      .child(this.chevron(project, index, folded, t));
  }

  spaceRow(space, t) {
    const label = space.branch || space.name;
    return h_flex()
      .id(`project-space-${hash(space.id)}`)
      .relative()
      .h(25)
      .flex_none()
      .px(6)
      .gap(6)
      .rounded(6)
      .items_center()
      .cursor_pointer()
      .when(space.active, (el) => el.bg(t.selected))
      .when(!space.active, (el) => el.hover((style) => style.bg(t.hover)))
      .on_click(() => run("space.select", { id: space.id }))
      .child(this.branchTick(t, 12))
      .child(svg("mods/workspace-chrome/branch.svg").size(11).flex_none().text_color(t.dim))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(space.active ? t.foreground : t.muted).child(label))
      .when(space.status === "blocked" || space.status === "working" || space.status === "done", (el) =>
        el.child(this.statusDot(t, space.status)),
      );
  }

  itemRow(item, t, now, nested) {
    const agent = item.kind === "agent" ? item.agent : null;
    const pane = item.kind === "terminal" ? item.pane : null;
    const program = agent ? agent.program : pane.program;
    const focused = agent ? agent.focused : pane.focused;
    const title = agent ? this.agentTitle(agent) : this.terminalTitle(pane);
    const branch = item.branch;
    const icon = programIcon(program, 15, focused ? t.foreground : t.muted);
    return h_flex()
      .id(`project-item-${hash(agent ? agent.address : pane.terminal)}`)
      .relative()
      .min_h(branch ? 38 : 30)
      .when(Boolean(branch), (el) => el.py(4))
      .flex_none()
      .items_center()
      .gap(8)
      .rounded(8)
      .cursor_pointer()
      .when(nested, (el) => el.pl(12))
      .when(!nested, (el) => el.pl(8))
      .pr(8)
      .when(focused, (el) => el.bg(t.selected))
      .when(!focused, (el) => el.hover((style) => style.bg(t.hover)))
      .on_click(() => {
        if (agent) {
          run("agent.focus", { terminal: agent.address });
          return;
        }
        run("space.select", { id: item.space.id });
        run("tab.select", { id: pane.tab });
        run("pane.focus", { pane: pane.pane });
      })
      .child(this.branchTick(t, branch ? 19 : 15))
      .child(icon ?? this.glyph(t, 15))
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(1)
          .child(
            div()
              .truncate()
              .text_size(12.5)
              .when(focused, (el) => el.font_medium().text_color(t.foreground))
              .when(!focused, (el) => el.text_color(t.muted))
              .child(title),
          )
          .when(Boolean(branch), (el) =>
            el.child(
              h_flex()
                .items_center()
                .gap(4)
                .min_w(0)
                .child(svg("mods/workspace-chrome/branch.svg").size(9.5).flex_none().text_color(t.dim))
                .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(branch)),
            ),
          ),
      )
      .when(Boolean(agent && agent.since), (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(duration(now - agent.since))))
      .child(agent ? this.statusDot(t, agent.status) : div().size(5).flex_none().rounded(3).bg(pane.focused ? t.accent : t.dim));
  }

  projectChildren(project, t, now) {
    const groups = project.spaceItems;
    if (!groups.length) return [];
    const distinctSpaces =
      project.spaces.length > 1 &&
      project.spaces.some((space) => Boolean(space.branch) || (space.named && space.name !== project.baseName));
    if (!distinctSpaces) {
      if (!project.items.length) return [];
      return [
        v_flex()
          .flex_none()
          .ml(20)
          .pl(9)
          .gap(2)
          .border_l_1()
          .border_color(t.border)
          .children(project.items.map((item) => this.itemRow(item, t, now, false))),
      ];
    }
    return groups.map((group) =>
      v_flex()
        .flex_none()
        .ml(17)
        .pl(9)
        .gap(2)
        .border_l_1()
        .border_color(t.border)
        .child(this.spaceRow(group.space, t))
        .children(group.items.map((item) => this.itemRow(item, t, now, true))),
    );
  }

  projectCard(project, index, t, now) {
    const active = project.spaces.some((space) => space.active);
    const expanded = !this.folded.has(project.key);
    const children = expanded ? this.projectChildren(project, t, now) : [];
    return v_flex()
      .flex_none()
      .p(5)
      .gap(4)
      .rounded(11)
      .when(active, (el) => el.bg(t.surface).border_1().border_color(t.border))
      .when(!active, (el) => el.border_1().border_color(t.chrome))
      .child(this.projectRow(project, index, t))
      .children(children);
  }

  header(t) {
    return h_flex()
      .h(31)
      .pl(16)
      .pr(10)
      .items_center()
      .justify_between()
      .flex_none()
      .child(div().text_size(11.5).font_medium().text_color(t.dim).child("Projects"))
      .child(
        div()
          .id("projects-new")
          .size(26)
          .flex_none()
          .flex()
          .items_center()
          .justify_center()
          .rounded(6)
          .cursor_pointer()
          .hover((el) => el.bg(t.hover).text_color(t.foreground))
          .tooltip("New space")
          .on_click(() => run("space.new"))
          .child(svg("mods/workspace-chrome/plus.svg").size(14)),
      );
  }

  railTile(project, t) {
    const active = project.spaces.some((space) => space.active);
    const status = this.projectStatus(project);
    return h_flex()
      .id(`project-rail-${hash(project.key)}`)
      .w(36)
      .h(34)
      .flex_none()
      .items_center()
      .justify_center()
      .rounded(8)
      .cursor_pointer()
      .when(active, (el) => el.bg(t.selected))
      .when(!active, (el) => el.hover((style) => style.bg(t.hover)))
      .tooltip(project.name)
      .on_click(() => run("space.select", { id: project.primary.id }))
      .child(
        div()
          .relative()
          .flex_none()
          .child(this.logo(project, 28, t))
          .when(Boolean(status), (el) =>
            el.child(div().absolute().right(-1).bottom(-1).size(7).rounded(4).border_1().border_color(t.chrome).bg(t[status] ?? t.dim)),
          ),
      );
  }

  rail(t, projects) {
    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .text_size(13)
      .child(
        h_flex()
          .h(31)
          .flex_none()
          .items_center()
          .justify_center()
          .child(
            div()
              .id("projects-new-rail")
              .size(26)
              .flex_none()
              .flex()
              .items_center()
              .justify_center()
              .rounded(6)
              .cursor_pointer()
              .hover((el) => el.bg(t.hover).text_color(t.foreground))
              .tooltip("New space")
              .on_click(() => run("space.new"))
              .child(svg("mods/workspace-chrome/plus.svg").size(14)),
          ),
      )
      .child(
        v_flex()
          .id("projects-rail")
          .flex_1()
          .min_h(0)
          .py(2)
          .gap(3)
          .items_center()
          .overflow_y_scrollbar()
          .mode("always")
          .children(projects.map((project) => this.railTile(project, t))),
      );
  }

  render(cx) {
    const t = theme();
    if (!this.visible && window()?.visible !== false && !checking()) this.arm(cx);
    const projects = this.collectProjects(cx);
    const order = projects.flatMap((project) =>
      project.spaceItems.flatMap((group) => group.items.filter((item) => item.kind === "agent").map((item) => item.agent.address)),
    );
    setAgentOrder(order);
    if (narrow()) return this.rail(t, projects);

    const now = Date.now();
    const cards = projects.map((project, index) => this.projectCard(project, index, t, now));

    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .text_size(13)
      .child(this.header(t))
      .child(
        v_flex()
          .id("projects-list")
          .flex_1()
          .min_h(0)
          .px(8)
          .pt(4)
          .pb(14)
          .gap(8)
          .overflow_y_scrollbar()
          .mode("always")
          .children(cards),
      );
  }
}
