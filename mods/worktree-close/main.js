import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme, spaces, exec, run, closeOverlay, props, window } from "herdr";

const RESUME_AGENTS = [
  { key: "claude", label: "Resume with Claude", icon: "icons/claude.svg", argv: ["claude", "--allow-dangerously-skip-permissions"] },
  { key: "codex", label: "Resume with Codex", icon: "icons/codex.svg", argv: ["codex", "--yolo"] },
  { key: "agy", label: "Resume with Antigravity", icon: "icons/antigravity.svg", argv: ["agy", "--dangerously-skip-permissions"] },
];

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

async function resolveMainRoot(p) {
  const cwd = p.repoRoot || p.path;
  try {
    const res = await exec("git", ["worktree", "list", "--porcelain"], execOpts(cwd, p.machine, 10000));
    if (res && res.code === 0) {
      const block = String(res.stdout || "").replace(/\r\n/g, "\n").split(/\n\s*\n/)[0] || "";
      const line = block.split("\n").map(item => item.trim()).find(item => item.startsWith("worktree "));
      if (line) return line.slice(9).trim();
    }
  } catch {}
  return cwd;
}

export default class WorktreeCloseDialog extends View {
  init(_props, cx) {
    this.selectedIndex = 0;
    this.busy = null;
    this.error = null;
    this.confirmDrop = false;
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.timer.after(80, () => this.handle.focus());
  }

  close() {
    closeOverlay(props().overlay);
  }

  resumeWith(agent, p) {
    const activeSpaceId = p.space || spaces().find(s => s.active)?.id;
    this.close();
    run("tab.new", {
      name: p.branch || "worktree",
      ...(activeSpaceId ? { space: activeSpaceId } : {}),
      folder: p.path,
      argv: agent.argv,
      focus: true,
    });
  }

  mergeWorktree(p, actionCx) {
    if (this.busy || p.detached || p.operation) return;
    this.busy = "Merging into main…";
    this.error = null;
    this.confirmDrop = false;
    actionCx.notify();
    actionCx.spawn(async asyncCx => {
      try {
        const res = await execTool("wt", ["merge", "--yes", "--no-ff", "--no-squash"], execOpts(p.path, p.machine, 300000));
        if (!res || res.code !== 0) {
          throw new Error(res?.stderr?.trim() || res?.stdout?.trim() || "wt merge failed");
        }
        this.close();
      } catch (err) {
        this.error = String(err?.message || err || "Merge failed").split(/\r?\n/)[0];
      } finally {
        this.busy = null;
        asyncCx.notify();
      }
    });
  }

  dropWorktree(p, actionCx) {
    if (this.busy) return;
    if (!this.confirmDrop) {
      this.confirmDrop = true;
      actionCx.notify();
      return;
    }
    this.busy = "Deleting worktree…";
    this.error = null;
    actionCx.notify();
    actionCx.spawn(async asyncCx => {
      try {
        const mainRoot = await resolveMainRoot(p);
        let removed = false;
        if (p.branch && !p.detached) {
          try {
            const res = await execTool("wt", ["remove", "--force", "-D", p.branch], execOpts(mainRoot, p.machine, 30000));
            removed = Boolean(res && res.code === 0);
          } catch {}
        }
        if (!removed) {
          let res = null;
          let removeError = null;
          try {
            res = await exec("git", ["worktree", "remove", "--force", p.path], execOpts(mainRoot, p.machine, 30000));
          } catch (err) {
            removeError = err;
          }
          if (p.branch && !p.detached) {
            try {
              await exec("git", ["branch", "-D", p.branch], execOpts(mainRoot, p.machine, 30000));
            } catch {}
          }
          if (removeError) throw removeError;
          if (!res || res.code !== 0) {
            throw new Error(res?.stderr?.trim() || res?.stdout?.trim() || "Could not remove worktree");
          }
        }
        this.close();
      } catch (err) {
        this.error = String(err?.message || err || "Drop failed").split(/\r?\n/)[0];
        this.confirmDrop = false;
      } finally {
        this.busy = null;
        asyncCx.notify();
      }
    });
  }

  row(id, iconNode, label, hint, selected, danger, enabled, onRun) {
    const t = theme();
    return h_flex()
      .id(id)
      .h(32)
      .px(10)
      .gap(10)
      .rounded(7)
      .items_center()
      .flex_none()
      .text_color(enabled ? (danger ? t.blocked : t.foreground) : t.dim)
      .when(selected && enabled, el => el.bg(danger ? "#ef444426" : t.hover))
      .when(enabled, el => el.cursor_pointer().hover(s => s.bg(danger ? "#ef444426" : t.hover)))
      .on_click((_e, clickCx) => {
        if (!enabled) return;
        onRun(clickCx);
      })
      .child(iconNode)
      .child(div().flex_1().child(label))
      .child(div().text_size(11).text_color(t.dim).child(hint));
  }

  render() {
    const t = theme();
    const p = props() || {};
    const branch = p.branch || "worktree";
    const dirtyCount = Number(p.dirtyCount || 0);
    const ahead = Number(p.ahead || 0);
    const canMerge = !p.detached && !p.operation;
    const summaryParts = [];
    if (p.operation) summaryParts.push(`${p.operation} in progress`);
    else if (p.detached) summaryParts.push("on no branch");
    if (dirtyCount > 0) summaryParts.push(`${dirtyCount} uncommitted`);
    if (ahead > 0) summaryParts.push(`+${ahead} commits`);
    const summary = summaryParts.join(" · ") || "pending work";
    const enabled = !this.busy;

    const actions = [
      ...RESUME_AGENTS.map((a, i) => ({
        id: `wtc-resume-${a.key}`,
        icon: image(a.icon).size(14),
        label: a.label,
        hint: String(i + 1),
        danger: false,
        run: () => this.resumeWith(a, p),
      })),
      ...(canMerge ? [{
        id: "wtc-merge",
        icon: svg("mods/workspace-chrome/branch.svg").size(14).text_color(t.done),
        label: "Merge to main",
        hint: "M",
        danger: false,
        run: cx => this.mergeWorktree(p, cx),
      }] : []),
      {
        id: "wtc-keep",
        icon: div().w(14).text_size(12).text_color(t.muted).child("•"),
        label: "Keep for later",
        hint: "Esc",
        danger: false,
        run: () => this.close(),
      },
      {
        id: "wtc-drop",
        icon: div().w(14).text_size(13).text_color(this.confirmDrop ? t.blocked : t.muted).child("×"),
        label: this.confirmDrop ? "Confirm discard & delete" : "Discard & delete worktree",
        hint: "D",
        danger: this.confirmDrop,
        run: cx => this.dropWorktree(p, cx),
      },
    ];

    if (this.selectedIndex >= actions.length) this.selectedIndex = actions.length - 1;
    if (this.selectedIndex < 0) this.selectedIndex = 0;

    return v_flex()
      .id("worktree-close-dialog")
      .track_focus(this.handle)
      .size_full()
      .bg(t.popover)
      .p(14)
      .gap(6)
      .text_size(12.8)
      .on_key_down((e, keyCx) => {
        const k = String(e.key || "").toLowerCase();
        if (k === "escape") {
          keyCx.stop_propagation();
          this.close();
          return;
        }
        if (!enabled || e.modifiers.control || e.modifiers.platform || e.modifiers.alt) return;
        if (k === "down" || k === "arrowdown" || k === "j") {
          this.selectedIndex = (this.selectedIndex + 1) % actions.length;
          this.confirmDrop = false;
          keyCx.stop_propagation();
          keyCx.notify();
          return;
        }
        if (k === "up" || k === "arrowup" || k === "k") {
          this.selectedIndex = (this.selectedIndex - 1 + actions.length) % actions.length;
          this.confirmDrop = false;
          keyCx.stop_propagation();
          keyCx.notify();
          return;
        }
        if (k === "enter" || k === "return") {
          keyCx.stop_propagation();
          actions[this.selectedIndex]?.run(keyCx);
          return;
        }
        if (k === "1" || k === "2" || k === "3") {
          keyCx.stop_propagation();
          actions[Number(k) - 1]?.run(keyCx);
          return;
        }
        if (k === "m") {
          keyCx.stop_propagation();
          this.mergeWorktree(p, keyCx);
          return;
        }
        if (k === "d") {
          keyCx.stop_propagation();
          this.dropWorktree(p, keyCx);
        }
      })
      .child(
        h_flex()
          .items_center()
          .gap(8)
          .px(4)
          .child(svg("mods/workspace-chrome/branch.svg").size(15).text_color(t.accent))
          .child(div().flex_1().truncate().font_semibold().text_color(t.foreground).child(branch))
          .child(div().text_size(11).text_color(t.muted).child(summary)),
      )
      .child(div().px(4).pb(4).text_size(11.5).text_color(t.dim).child(this.busy || "Tab closed with unfinished work. Choose what to do:"))
      .when(Boolean(this.error), el =>
        el.child(div().px(8).py(5).rounded(6).bg("#ef444424").text_size(11).text_color("#f87171").child(this.error)),
      )
      .child(
        v_flex()
          .flex_1()
          .gap(2)
          .children(actions.map((a, i) => this.row(a.id, a.icon, a.label, a.hint, i === this.selectedIndex, a.danger, enabled, a.run))),
      );
  }
}
