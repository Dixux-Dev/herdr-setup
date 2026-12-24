import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme, spaces, panes, knownAgents, exec, run, openOverlay, closeOverlay, props, window, shared, setShared } from "herdr";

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

function execTool(tool, args, opts) {
  if (!opts?.on && window()?.platform === "windows") {
    return exec(tool === "wt" ? "git-wt" : tool, args, opts);
  }
  return exec("sh", ["-c", 'PATH="$HOME/.local/bin:$PATH" exec "$@"', "sh", tool, ...args], opts);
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

function fallbackWorktreeDir(repoRoot, branch) {
  const sep = repoRoot.includes("\\") ? "\\" : "/";
  const clean = repoRoot.replace(/[\\/]+$/, "");
  const lastSep = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  const parent = lastSep > 0 ? clean.slice(0, lastSep) : clean;
  const repoName = lastSep >= 0 ? clean.slice(lastSep + 1) : "repo";
  return `${parent}${sep}${repoName}.${branch}`;
}

export default class NewMenu extends View {
  init(_props, cx) {
    const machine = spaces().find(s => s.active)?.machine;
    const where = machine ?? "";
    this.agents = shared(KNOWN)?.[where] ?? [];
    this.launching = null;
    this.error = null;
    this.selectedIndex = this.agents.some(a => a.installed) ? 1 : 0;
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.timer.after(80, () => this.handle.focus());
    cx.spawn(async asyncCx => {
      try {
        this.agents = await knownAgents({ on: machine });
        setShared(KNOWN, { ...shared(KNOWN), [where]: this.agents });
        if (this.selectedIndex === 0 && this.agents.some(a => a.installed)) {
          this.selectedIndex = 1;
        }
      } catch {
        this.failed = true;
      }
      asyncCx.notify();
    });
  }

  launchAgentInWorktree(agent, space, actionCx) {
    if (this.launching) return;
    const argv = resolveAgentArgv(agent);
    const slug = agentSlug(agent);
    const activeSpace = space || spaces().find(s => s.active);
    const spacePanes = panes().filter(p => p.cwd);
    const focusedCwd = panes().find(p => p.focused)?.cwd || activeSpace?.folder || spacePanes[0]?.cwd || "";
    const machine = activeSpace?.machine;
    const overlayId = props().overlay;

    if (!focusedCwd) {
      closeOverlay(overlayId);
      run("tab.new", { ...(activeSpace?.id ? { space: activeSpace.id } : {}), argv, focus: true });
      return;
    }

    this.launching = agent.name || slug;
    this.error = null;
    actionCx.notify();

    actionCx.spawn(async asyncCx => {
      try {
        const rootRes = await exec("git", ["rev-parse", "--show-toplevel"], execOpts(focusedCwd, machine, 5000)).catch(() => null);
        const repoRoot = rootRes?.code === 0 ? rootRes.stdout?.trim() : "";
        if (!repoRoot) {
          closeOverlay(overlayId);
          run("tab.new", {
            ...(activeSpace?.id ? { space: activeSpace.id } : {}),
            folder: focusedCwd,
            argv,
            focus: true,
          });
          return;
        }

        const branch = `${slug}-${timestampSuffix()}`;
        const wtRes = await execTool("wt", ["switch", "--create", branch, "--yes"], execOpts(repoRoot, machine, 30000)).catch(() => null);
        if (!wtRes || wtRes.code !== 0) {
          const fallbackDir = fallbackWorktreeDir(repoRoot, branch);
          const gitRes = await exec("git", ["worktree", "add", "-b", branch, fallbackDir], execOpts(repoRoot, machine, 30000));
          if (!gitRes || gitRes.code !== 0) {
            throw new Error(gitRes?.stderr?.trim() || wtRes?.stderr?.trim() || "Could not create worktree");
          }
        }

        const listRes = await exec("git", ["worktree", "list", "--porcelain"], execOpts(repoRoot, machine, 10000));
        const wtPath = parseWorktreePath(listRes?.stdout, branch);
        if (!wtPath) throw new Error(`Worktree for ${branch} not found`);

        closeOverlay(overlayId);
        run("tab.new", {
          name: branch,
          ...(activeSpace?.id ? { space: activeSpace.id } : {}),
          folder: wtPath,
          argv,
          focus: true,
        });
      } catch (err) {
        this.error = String(err?.message || err || "Failed to create worktree").split(/\r?\n/)[0];
      } finally {
        this.launching = null;
        asyncCx.notify();
      }
    });
  }

  row(id, icon, name, action, hint = "", enabled = true, autoClose = true, selected = false) {
    const t = theme();
    return h_flex().id(id).h(31).px(9).gap(10).rounded(7).items_center().flex_none()
      .text_color(enabled ? t.foreground : t.dim)
      .when(selected && enabled, el => el.bg(t.hover))
      .when(enabled, el => el.cursor_pointer().hover(s => s.bg(t.hover)))
      .on_click((_event, clickCx) => {
        if (!enabled) return;
        if (autoClose) closeOverlay(props().overlay);
        action(clickCx);
      })
      .child(icon).child(div().flex_1().child(name)).child(div().text_size(11).text_color(t.dim).child(hint));
  }

  render() {
    const t = theme();
    const space = spaces().find(s => s.active);
    const startAgent = (agent, actionCx) => this.launchAgentInWorktree(agent, space, actionCx);
    const installed = this.agents.filter(a => a.installed);
    const choices = this.failed ? installed : [...installed, ...this.agents.filter(a => !a.installed).slice(0, 2)];
    const busy = Boolean(this.launching);

    const selectable = [];
    const registerAction = (id, fn, autoClose = true) => {
      const idx = selectable.length;
      selectable.push({ id, fn, autoClose });
      return idx;
    };

    const terminalIdx = registerAction("terminal", () => run("tab.new", { space: space?.id }), true);
    const agentIndexByKey = new Map();
    for (const a of choices) {
      if (a.installed) {
        agentIndexByKey.set(a.key, registerAction(a.key, actionCx => startAgent(a, actionCx), false));
      }
    }
    const spaceIdx = registerAction("space", () => run("space.new"), true);
    const wtNewIdx = space
      ? registerAction("worktree", () => openOverlay({ mod: "worktree", kind: "dialog", width: 460, height: 280, props: { space: space?.id, folder: panes().find(p => p.focused)?.cwd, action: "new" } }), true)
      : -1;
    const wtOpenIdx = space
      ? registerAction("worktree-open", () => openOverlay({ mod: "worktree", kind: "dialog", width: 560, height: 480, props: { space: space?.id, folder: panes().find(p => p.focused)?.cwd, action: "open" } }), true)
      : -1;

    if (this.selectedIndex >= selectable.length) this.selectedIndex = Math.max(0, selectable.length - 1);
    if (this.selectedIndex < 0) this.selectedIndex = 0;

    return v_flex().min_h(0).w_full().h(Math.min(510, 185 + Math.max(1, choices.length + (this.failed ? 1 : 0)) * 31)).bg(t.popover).p(5).text_size(12.8)
      .id("new-menu").track_focus(this.handle)
      .on_key_down((e, keyCx) => {
        const key = String(e.key || "").toLowerCase();
        if (key === "escape") {
          keyCx.stop_propagation();
          closeOverlay(props().overlay);
          return;
        }
        if (busy || e.modifiers.control || e.modifiers.platform || e.modifiers.alt) return;
        if (key === "down" || key === "arrowdown" || key === "j") {
          if (selectable.length > 0) {
            this.selectedIndex = (this.selectedIndex + 1) % selectable.length;
            keyCx.stop_propagation();
            keyCx.notify();
          }
          return;
        }
        if (key === "up" || key === "arrowup" || key === "k") {
          if (selectable.length > 0) {
            this.selectedIndex = (this.selectedIndex - 1 + selectable.length) % selectable.length;
            keyCx.stop_propagation();
            keyCx.notify();
          }
          return;
        }
        if (key === "enter" || key === "return") {
          const item = selectable[this.selectedIndex];
          if (!item) return;
          keyCx.stop_propagation();
          if (item.autoClose) closeOverlay(props().overlay);
          item.fn(keyCx);
          return;
        }
        if (key === "t") {
          keyCx.stop_propagation();
          closeOverlay(props().overlay);
          run("tab.new", { space: space?.id });
          return;
        }
        if (key === "s") {
          keyCx.stop_propagation();
          closeOverlay(props().overlay);
          run("space.new");
          return;
        }
        const agent = /^[1-9]$/.test(key) ? installed[Number(key) - 1] : null;
        if (!agent) return;
        keyCx.stop_propagation();
        startAgent(agent, keyCx);
      })
      .when(Boolean(this.error), el => el.child(div().px(9).py(4).mb(4).rounded(6).bg("#ef444424").text_size(11).text_color("#f87171").child(this.error)))
      .child(this.row("terminal", svg("icons/shell.svg").size(14), "Terminal", () => run("tab.new", { space: space?.id }), "T", !busy, true, this.selectedIndex === terminalIdx))
      .child(div().px(9).pt(8).pb(4).text_size(11).text_color(t.dim).child(busy ? `Creating worktree for ${this.launching}…` : "Start an agent (wt worktree)"))
      .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar()
        .children(choices.map((a, i) => {
          const idx = agentIndexByKey.has(a.key) ? agentIndexByKey.get(a.key) : -1;
          return this.row(
            a.key,
            a.tint ? svg(a.icon).size(14).text_color(t.foreground) : image(a.icon).size(14),
            a.name,
            actionCx => startAgent(a, actionCx),
            a.installed ? (i < 9 ? String(i + 1) : "") : "not installed",
            a.installed && !busy,
            false,
            idx === this.selectedIndex,
          );
        }))
        .when(this.failed || this.agents.length === 0, el => el.child(div().px(9).py(6).text_color(t.dim).child(this.failed ? "Could not check installed agents" : "Checking installed agents…"))))
      .child(div().h(1).mx(4).my(5).bg(t.border))
      .child(this.row("space", div().w(14).child("+"), "New space", () => run("space.new"), "S", !busy, true, this.selectedIndex === spaceIdx))
      .child(this.row("worktree", svg("mods/workspace-chrome/branch.svg").size(14), "New worktree…", () => openOverlay({ mod: "worktree", kind: "dialog", width: 460, height: 280, props: { space: space?.id, folder: panes().find(p => p.focused)?.cwd, action: "new" } }), "", Boolean(space) && !busy, true, this.selectedIndex === wtNewIdx))
      .child(this.row("worktree-open", svg("mods/workspace-chrome/branch.svg").size(14), "Open worktree\u2026", () => openOverlay({ mod: "worktree", kind: "dialog", width: 560, height: 480, props: { space: space?.id, folder: panes().find(p => p.focused)?.cwd, action: "open" } }), "", Boolean(space) && !busy, true, this.selectedIndex === wtOpenIdx));
  }
}
