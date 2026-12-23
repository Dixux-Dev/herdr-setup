import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme, spaces, panes, knownAgents, exec, run, openOverlay, closeOverlay, props, window, keys, shared, setShared } from "herdr";

const KNOWN = "new-menu.agents";

const AGENT_ARGV_OVERRIDES = {
  claude: ["claude", "--allow-dangerously-skip-permissions"],
  "claude-code": ["claude", "--allow-dangerously-skip-permissions"],
  codex: ["codex", "--yolo"],
  antigravity: ["agy", "--dangerously-skip-permissions"],
  agy: ["agy", "--dangerously-skip-permissions"],
  opencode: ["opencode"],
  pi: ["pi"],
  hermes: ["hermes"],
};

function agentSlug(agent) {
  const raw = String(agent?.key || agent?.name || "agent").toLowerCase();
  if (raw.includes("claude")) return "claude";
  if (raw.includes("codex")) return "codex";
  if (raw.includes("antigravity") || raw === "agy") return "agy";
  if (raw.includes("opencode")) return "opencode";
  if (raw === "pi" || raw.startsWith("pi-")) return "pi";
  if (raw.includes("hermes")) return "hermes";
  return raw.replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "") || "agent";
}

function resolveAgentArgv(agent) {
  const key = String(agent?.key || "").toLowerCase();
  const slug = agentSlug(agent);
  return AGENT_ARGV_OVERRIDES[key] || AGENT_ARGV_OVERRIDES[slug] || agent?.run || [slug];
}

function timestampSuffix() {
  const now = new Date();
  const pad = n => String(n).padStart(2, "0");
  return `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function execOpts(cwd, machine, timeout = 30000) {
  const opts = { cwd, timeout };
  if (machine) opts.on = machine;
  return opts;
}

function parseWorktreePath(porcelain, targetBranch) {
  const blocks = String(porcelain || "").split(/\r?\n\r?\n/);
  const wantedRef = `refs/heads/${targetBranch}`;
  for (const block of blocks) {
    let wtPath = null;
    let branchRef = null;
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("worktree ")) wtPath = line.slice(9).trim();
      else if (line.startsWith("branch ")) branchRef = line.slice(7).trim();
    }
    if (wtPath && branchRef === wantedRef) return wtPath;
  }
  return null;
}

function formatShortcut(shortcutKeys, mac) {
  const labels = mac
    ? { control: "⌃", alt: "⌥", shift: "⇧", platform: "⌘", function: "Fn" }
    : { control: "Ctrl", alt: "Alt", shift: "⇧", platform: "Super", function: "Fn" };
  const modifier = new Map([
    ["ctrl", "control"], ["alt", "alt"], ["shift", "shift"], ["fn", "function"],
    ["cmd", "platform"], ["super", "platform"], ["win", "platform"],
    ["secondary", mac ? "platform" : "control"],
  ]);
  const keyLabels = new Map([...Object.entries(labels), ["escape", "Esc"], ["pageup", "Page Up"], ["pagedown", "Page Down"]]);
  const lowerAscii = text => text.replace(/[A-Z]/g, letter => letter.toLowerCase());

  return (shortcutKeys ?? "").split(/\p{White_Space}+/u).filter(Boolean).map(stroke => {
    const parts = stroke.split("-");
    const held = new Set();
    let key;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const lower = lowerAscii(part);
      const mod = modifier.get(lower);
      if (mod) {
        held.add(mod);
      } else if (i === parts.length - 1) {
        if (/^[A-Z]$/.test(part)) held.add("shift");
        key = lower;
      } else if (parts[i + 1] === "" && stroke.endsWith("-")) {
        key = "-";
        break;
      } else if (parts[i + 1].length > 1 && parts[i + 1].startsWith(">")) {
        key = part;
        i++;
      } else {
        return stroke;
      }
    }
    if (key === undefined) {
      key = ["shift", "control", "alt", "platform", "function"].find(mod => held.has(mod));
      if (key === undefined) return stroke;
      held.delete(key);
    }
    const first = [...key][0] ?? "";
    const label = keyLabels.get(key) ?? first.toUpperCase() + key.slice(first.length);
    return [...Object.keys(labels).filter(mod => held.has(mod)).map(mod => labels[mod]), label].join(mac ? "" : " ");
  }).join(", ");
}

function shortcut(name) {
  const k = keys().find(b => b.section === "global" && b.action === name);
  return formatShortcut(k?.keys, window()?.platform === "macos");
}

export default class NewMenu extends View {
  init(_props, cx) {
    const machine = spaces().find(s => s.active)?.machine;
    const where = machine ?? "";
    this.agents = shared(KNOWN)?.[where] ?? [];
    this.launching = null;
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.spawn(async asyncCx => {
      try {
        this.agents = await knownAgents({ on: machine });
        setShared(KNOWN, { ...shared(KNOWN), [where]: this.agents });
      } catch {
        this.failed = true;
      }
      asyncCx.notify();
    });
  }

  launchAgentInWorktree(agent, space, cx) {
    if (this.launching) return;
    const argv = resolveAgentArgv(agent);
    const slug = agentSlug(agent);
    const focusedCwd = panes().find(p => p.focused)?.cwd || space?.folder || "";
    const machine = space?.machine;
    const overlayId = props().overlay;

    if (!focusedCwd) {
      closeOverlay(overlayId);
      run("tab.new", { space: space?.id, argv, focus: true });
      return;
    }

    this.launching = agent.name || slug;
    cx.notify();

    cx.spawn(async asyncCx => {
      try {
        const rootRes = await exec("git", ["rev-parse", "--show-toplevel"], execOpts(focusedCwd, machine, 5000)).catch(() => null);
        const repoRoot = rootRes?.stdout?.trim();
        if (!repoRoot) {
          closeOverlay(overlayId);
          run("tab.new", { space: space?.id, folder: focusedCwd, argv, focus: true });
          return;
        }
        const branch = `${slug}-${timestampSuffix()}`;
        await exec("wt", ["switch", "--create", branch, "--yes"], execOpts(repoRoot, machine, 30000));
        const listRes = await exec("git", ["worktree", "list", "--porcelain"], execOpts(repoRoot, machine, 10000));
        const wtPath = parseWorktreePath(listRes?.stdout, branch) || repoRoot;
        closeOverlay(overlayId);
        run("tab.new", {
          name: branch,
          ...(space?.id ? { space: space.id } : {}),
          folder: wtPath,
          argv,
          focus: true,
        });
      } catch {
        closeOverlay(overlayId);
        run("tab.new", {
          ...(space?.id ? { space: space.id } : {}),
          folder: focusedCwd,
          argv,
          focus: true,
        });
      } finally {
        this.launching = null;
        asyncCx.notify();
      }
    });
  }

  row(id, icon, name, action, hint = "", enabled = true, autoClose = true) {
    const t = theme();
    return h_flex().id(id).h(31).px(9).gap(10).rounded(7).items_center().flex_none()
      .text_color(enabled ? t.foreground : t.dim).when(enabled, el => el.hover(s => s.bg(t.selected)))
      .on_click(() => {
        if (!enabled) return;
        if (autoClose) closeOverlay(props().overlay);
        action();
      })
      .child(icon).child(div().flex_1().child(name)).child(div().text_size(11).text_color(t.dim).child(hint));
  }

  render(cx) {
    const t = theme();
    const space = spaces().find(s => s.active);
    const startAgent = agent => this.launchAgentInWorktree(agent, space, cx);
    const installed = this.agents.filter(a => a.installed);
    const choices = this.failed ? installed : [...installed, ...this.agents.filter(a => !a.installed).slice(0, 2)];
    const busy = Boolean(this.launching);

    return v_flex().min_h(0).w_full().h(Math.min(491, 167 + Math.max(1, choices.length + (this.failed ? 1 : 0)) * 31)).bg(t.popover).p(5).text_size(12.8)
      .id("new-menu").track_focus(this.handle)
      .on_key_down((e) => {
        if (e.key === "escape") {
          closeOverlay(props().overlay);
          return;
        }
        if (busy || e.modifiers.control || e.modifiers.platform || e.modifiers.alt) return;
        if (e.key === "t") {
          closeOverlay(props().overlay);
          run("tab.new", { space: space?.id });
          return;
        }
        if (e.key === "s") {
          closeOverlay(props().overlay);
          run("space.new");
          return;
        }
        const agent = /^[1-9]$/.test(e.key) ? installed[Number(e.key) - 1] : null;
        if (!agent) return;
        startAgent(agent);
      })
      .child(this.row("terminal", svg("icons/shell.svg").size(14), "Terminal", () => run("tab.new", { space: space?.id }), "T", !busy))
      .child(div().px(9).pt(8).pb(4).text_size(11).text_color(t.dim).child(busy ? `Creating worktree for ${this.launching}…` : "Start an agent (wt worktree)"))
      .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar()
        .children(choices.map((a, i) => this.row(
          a.key,
          a.tint ? svg(a.icon).size(14).text_color(t.foreground) : image(a.icon).size(14),
          a.name,
          () => startAgent(a),
          a.installed ? (i < 9 ? String(i + 1) : "") : "not installed",
          a.installed && !busy,
          false,
        )))
        .when(this.failed || this.agents.length === 0, el => el.child(div().px(9).py(6).text_color(t.dim).child(this.failed ? "Could not check installed agents" : "Checking installed agents…"))))
      .child(div().h(1).mx(4).my(5).bg(t.border))
      .child(this.row("space", div().w(14).child("+"), "New space", () => run("space.new"), "S", !busy))
      .child(this.row("worktree", svg("mods/workspace-chrome/branch.svg").size(14), "New worktree…", () => openOverlay({ mod: "worktree", kind: "dialog", width: 460, height: 280, props: { space: space?.id, folder: panes().find(p => p.focused)?.cwd, action: "new" } }), "", Boolean(space) && !busy))
      .child(this.row("worktree-open", svg("mods/workspace-chrome/branch.svg").size(14), "Open worktree\u2026", () => openOverlay({ mod: "worktree", kind: "dialog", width: 560, height: 480, props: { space: space?.id, folder: panes().find(p => p.focused)?.cwd, action: "open" } }), "", Boolean(space) && !busy));
  }
}
