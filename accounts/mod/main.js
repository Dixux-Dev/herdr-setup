import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import {
  checking,
  closeOverlay,
  exec,
  focused,
  nextCommand,
  notify,
  panes,
  props,
  run,
  setShared,
  settings,
  spaces,
  theme,
} from "herdr";

const PANEL_NODE_ID = "accounts-panel";
const CLI_TIMEOUT_MS = 20000;
const KNOWN_HARNESSES = ["claude", "pi", "opencode", "hermes", "agy", "dsh", "codex"];
const DEFAULT_SUB_IDS = new Set(["claude", "gemini", "opencode-go", "codex"]);

const HARNESS_META = {
  claude: { label: "Claude", icon: "icons/claude.svg", tint: false, colorKey: "ansi3", accent: "#D97757" },
  pi: { label: "Pi", icon: "icons/pi.svg", tint: true, colorKey: "ansi6", accent: "#22D3EE" },
  opencode: { label: "OpenCode", icon: "icons/opencode.svg", tint: true, colorKey: "ansi4", accent: "#38BDF8" },
  hermes: { label: "Hermes", icon: "icons/hermes.svg", tint: true, colorKey: "ansi5", accent: "#C084FC" },
  agy: { label: "agy", icon: "icons/antigravity.svg", tint: false, colorKey: "ansi2", accent: "#3186FF" },
  dsh: { label: "dsh", icon: "icons/dsh-tui.svg", tint: true, colorKey: "ansi4", accent: "#4D6BFE" },
  codex: { label: "Codex", icon: "icons/codex.svg", tint: false, colorKey: "ansi2", accent: "#10A37F" },
};

const BRAND_OPTIONS = [
  { id: "claude", label: "Claude", icon: "icons/claude.svg", tint: false, accent: "#D97757" },
  { id: "gemini", label: "Gemini", icon: "icons/gemini.svg", tint: true, accent: "#4285F4" },
  { id: "opencode", label: "OpenCode", icon: "icons/opencode.svg", tint: true, accent: "#38BDF8" },
  { id: "antigravity", label: "Antigravity", icon: "icons/antigravity.svg", tint: false, accent: "#3186FF" },
  { id: "codex", label: "Codex", icon: "icons/codex.svg", tint: false, accent: "#10A37F" },
  { id: "grok", label: "Grok", icon: "icons/grok.svg", tint: true, accent: null },
  { id: "ollama", label: "Ollama", icon: "icons/ollama.svg", tint: true, accent: "#A3E635" },
  { id: "deepseek", label: "DeepSeek", icon: "icons/dsh-tui.svg", tint: true, accent: "#4D6BFE" },
  { id: "custom", label: "Custom", icon: "icons/agent.svg", tint: true, accent: null },
];

function parseJsonOutput(stdout) {
  const text = (stdout ?? "").trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function monoFont() {
  try {
    const f = settings()?.font_family;
    return typeof f === "string" && f.length > 0 ? f : null;
  } catch {
    return null;
  }
}

function applyMono(el, mono) {
  return mono ? el.font_family(mono) : el;
}

function harnessTint(t, harness) {
  const meta = HARNESS_META[harness];
  if (meta?.accent) return meta.accent;
  return (meta?.colorKey && t[meta.colorKey]) || t.muted;
}

function renderLogo(iconPath, tint, size, color, alpha = 1) {
  if (!iconPath) return div().size(size).flex_none();
  const el = tint
    ? svg(iconPath).size(size).flex_none().text_color(color)
    : image(iconPath).w(size).h(size).flex_none();
  return alpha < 1 ? el.opacity(alpha) : el;
}

function renderSignalDot(state, t) {
  if (state === "active") {
    return div().size(6).rounded(3).flex_none().bg(t.done);
  }
  if (state === "error") {
    return div().size(6).rounded(3).flex_none().bg(t.blocked);
  }
  if (state === "warning") {
    return div().size(6).rounded(3).flex_none().bg(t.working);
  }
  if (state === "standby") {
    return div().size(6).rounded(3).flex_none().border_1().border_color(t.muted);
  }
  return div().size(6).rounded(3).flex_none().bg(t.border);
}

function renderSwitch(id, on, tooltipText, onClick, t) {
  return h_flex()
    .id(id)
    .w(24)
    .h(14)
    .p(2)
    .rounded(7)
    .flex_none()
    .items_center()
    .cursor_pointer()
    .tooltip(tooltipText)
    .when(on, (el) =>
      el
        .justify_end()
        .bg(t.muted)
        .child(div().size(10).rounded(5).bg(t.background)),
    )
    .when(!on, (el) =>
      el
        .justify_start()
        .bg(t.background)
        .border_1()
        .border_color(t.border)
        .hover((s) => s.border_color(t.muted))
        .child(div().size(8).rounded(4).bg(t.dim)),
    )
    .on_click(onClick);
}

function formatResetCountdown(iso) {
  if (!iso || typeof iso !== "string") return "";
  const target = Date.parse(iso);
  if (Number.isNaN(target)) return "";
  const diffMs = target - Date.now();
  if (diffMs <= 0) return "now";
  const totalMins = Math.max(1, Math.round(diffMs / 60000));
  if (totalMins < 60) return `${totalMins}m`;
  const totalHours = Math.floor(totalMins / 60);
  const remMins = totalMins % 60;
  if (totalHours < 24) return remMins > 0 ? `${totalHours}h ${remMins}m` : `${totalHours}h`;
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

function formatCompactTokens(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 100_000) return `${Math.round(v / 1_000)}K`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return String(Math.round(v));
}

function renderUsageSection(sub, t, mono) {
  const usage = sub?.usage;
  if (!usage || !usage.available) return null;
  const accent = sub.accent || t.muted;

  if (usage.kind === "quota" && Array.isArray(usage.windows) && usage.windows.length > 0) {
    const rows = usage.windows.map((w) => {
      const pct = Math.max(0, Math.min(100, Number(w.percent_used || 0)));
      const filled = Math.round(pct / 10);
      const barColor = pct >= 90 ? t.blocked : pct >= 75 ? t.working : accent;
      const pctColor = pct >= 90 ? t.blocked : pct >= 75 ? t.working : t.foreground;
      const reset = formatResetCountdown(w.resets_at);
      const cells = [];
      for (let i = 0; i < 10; i++) {
        cells.push(
          div()
            .flex_1()
            .h(4)
            .rounded(2)
            .bg(i < filled ? barColor : t.border),
        );
      }
      return h_flex()
        .gap(8)
        .items_center()
        .child(applyMono(div().w(38).flex_none().text_size(11).text_color(t.muted), mono).child(String(w.label || w.id)))
        .child(h_flex().flex_1().min_w(48).gap(2).items_center().children(cells))
        .child(applyMono(div().w(32).flex_none().text_size(11).text_color(pctColor), mono).child(`${pct}%`))
        .when(Boolean(reset), (el) =>
          el.child(applyMono(div().flex_none().text_size(11).text_color(t.dim), mono).child(reset)),
        );
    });

    const extraTip = Array.isArray(usage.groups)
      ? usage.groups
          .map((g) => `${g.name}: ${(g.windows || []).map((w) => `${w.label} ${w.percent_used}%`).join(", ")}`)
          .join(" | ")
      : "";
    const tip = [`Source: ${usage.source || "quota"}`, usage.stale ? "cached (stale)" : null, extraTip || null]
      .filter(Boolean)
      .join(" — ");

    return v_flex()
      .gap(6)
      .tooltip(tip)
      .children(rows)
      .when(Boolean(usage.stale), (el) =>
        el.child(div().text_size(11).text_color(t.dim).child("Cached reading — press Reload to refresh")),
      );
  }

  if (usage.kind === "stats" && usage.metrics) {
    const m = usage.metrics;
    const activeTok = Number(m.input_tokens || 0) + Number(m.output_tokens || 0) + Number(m.reasoning_tokens || 0);
    const cacheTok = Number(m.cache_read_tokens || 0);
    const prompts = Number(m.prompts || 0);
    const days = Number(m.days || 7);
    const summary = `${formatCompactTokens(activeTok)} tok · ${formatCompactTokens(cacheTok)} cache · ${prompts} prompts`;
    const tip = usage.note || `Local ${days}d stats from ${usage.source || "cli"}`;
    return h_flex()
      .gap(8)
      .items_center()
      .tooltip(tip)
      .child(applyMono(div().flex_none().text_size(11).text_color(t.muted), mono).child(`${days}d`))
      .child(applyMono(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.foreground), mono).child(summary));
  }

  return null;
}

function shortModel(model) {
  if (!model) return "";
  const parts = String(model).split("/");
  return parts[parts.length - 1];
}

function activeLocation() {
  const allSpaces = spaces() ?? [];
  const space = allSpaces.find((s) => s.active) ?? allSpaces[0] ?? null;
  const f = focused();
  const pane = f?.pane ? (panes() ?? []).find((p) => p.pane === f.pane) : null;
  const on =
    f?.pane === null
      ? f.terminal?.includes("/")
        ? f.terminal.split("/")[0]
        : null
      : space?.machine ?? null;
  const cwd = pane?.cwd || f?.cwd || space?.folder || null;
  return { on, cwd, space: space?.id ?? null };
}

export default class Accounts extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.harnesses = [];
    this.subscriptions = [];
    this.expandedSubs = new Set();
    this.modelPickerHarness = null;
    this.modelPickerSubId = null;
    this.loading = false;
    this.busy = false;
    this.banner = null;
    this.reqSeq = 0;
    this.cliCx = cx;
    this.targetMachine = checking() ? null : activeLocation().on;

    this.showCreate = false;
    this.createMode = "sub";
    this.createHarness = "claude";
    this.createName = "";
    this.customModelText = "";
    this.newSubId = "";
    this.newSubName = "";
    this.newSubProvider = "";
    this.newSubBrand = "claude";
    this.newSubHarnesses = new Set(["pi", "opencode", "hermes"]);

    this.nameInput = InputState.new({ placeholder: "Profile name" });
    this.nameInput.on("change", (_e, cx) => {
      this.createName = this.nameInput.value();
      cx.notify();
    });
    this.nameInput.on("submit", (_e, cx) => this.submitCreate(cx));

    this.modelInput = InputState.new({ placeholder: "Model ID" });
    this.modelInput.on("change", (_e, cx) => {
      this.customModelText = this.modelInput.value();
      cx.notify();
    });
    this.modelInput.on("submit", (_e, cx) => {
      if (this.modelPickerHarness) this.submitCustomModel(this.modelPickerHarness, cx);
    });

    this.subIdInput = InputState.new({ placeholder: "Slug" });
    this.subIdInput.on("change", (_e, cx) => {
      this.newSubId = this.subIdInput.value();
      cx.notify();
    });
    this.subIdInput.on("submit", (_e, cx) => this.submitNewSub(cx));

    this.subNameInput = InputState.new({ placeholder: "Display name" });
    this.subNameInput.on("change", (_e, cx) => {
      this.newSubName = this.subNameInput.value();
      cx.notify();
    });
    this.subNameInput.on("submit", (_e, cx) => this.submitNewSub(cx));

    this.subProviderInput = InputState.new({ placeholder: "Provider (optional)" });
    this.subProviderInput.on("change", (_e, cx) => {
      this.newSubProvider = this.subProviderInput.value();
      cx.notify();
    });
    this.subProviderInput.on("submit", (_e, cx) => this.submitNewSub(cx));

    if (checking()) return;
    if (this.isOverlay()) {
      cx.timer.after(100, () => {
        if (!this.showCreate) this.handle.focus();
      });
    }
    this.refresh(cx, this.targetMachine);
    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "focus") {
          if (this.showCreate) {
            if (this.createMode === "sub") this.subIdInput.focus();
            else this.nameInput.focus();
          } else {
            this.handle.focus();
          }
          cx.notify();
        }
      }
    });
    cx.timer.every(30000, (cx) => {
      if (!this.busy && !this.showCreate && !this.loading) {
        this.refresh(cx, this.targetMachine, true);
      }
    });
  }

  isOverlay() {
    return Boolean(props()?.overlay);
  }

  close() {
    if (this.isOverlay()) {
      closeOverlay(props().overlay);
    } else {
      run("layout.hide", { id: PANEL_NODE_ID });
    }
  }

  async runCli(args, targetOn = this.targetMachine) {
    const on = targetOn ?? null;
    const timerCx = this.cliCx;
    const runExec = (cmd, argv) => {
      const execPromise = on ? exec(cmd, argv, { on }) : exec(cmd, argv);
      if (!timerCx || !timerCx.timer || typeof timerCx.timer.after !== "function") return execPromise;
      let timerTask = null;
      const timeoutPromise = new Promise((_resolve, reject) => {
        timerTask = timerCx.timer.after(CLI_TIMEOUT_MS, () => {
          reject(new Error("Command timed out"));
        });
      });
      return Promise.race([execPromise, timeoutPromise]).finally(() => {
        if (timerTask) {
          try {
            timerTask.cancel();
          } catch {}
        }
      });
    };
    const runOnce = async (cmd, argv) => {
      const r = await runExec(cmd, argv);
      const parsed = parseJsonOutput(r.stdout);
      if (r.code === 0 && parsed) return { ok: parsed.ok !== false, data: parsed, error: parsed.error || null };
      if (parsed && parsed.error) return { ok: false, data: parsed, error: parsed.error };
      const errText = (r.stderr || r.stdout || `exit ${r.code}`).trim();
      return { ok: false, data: null, error: errText };
    };
    try {
      return await runOnce("herdr-accounts", args);
    } catch (err) {
      const msg = String(err?.message ?? err);
      if (/not found|no such file|cannot start/i.test(msg)) {
        try {
          return await runOnce("sh", [
            "-c",
            'if command -v herdr-accounts >/dev/null 2>&1; then exec herdr-accounts "$@"; else exec "$HOME/.local/bin/herdr-accounts" "$@"; fi',
            "herdr-accounts",
            ...args,
          ]);
        } catch (err2) {
          return { ok: false, data: null, error: String(err2?.message ?? err2) };
        }
      }
      return { ok: false, data: null, error: msg };
    }
  }

  refresh(cx, targetOn = this.targetMachine, silent = false, fromRender = false, forceUsage = false) {
    if (checking()) return;
    const on = targetOn ?? null;
    const seq = ++this.reqSeq;
    if (!silent) {
      this.loading = true;
      if (!fromRender && cx.phase?.() !== "render") cx.notify();
    }
    cx.spawn(async (cx) => {
      const args = forceUsage ? ["status", "--refresh-usage", "--json"] : ["status", "--json"];
      this.cliCx = cx;
      const res = await this.runCli(args, on);
      if (seq !== this.reqSeq) return;
      this.loading = false;
      if (res.ok && Array.isArray(res.data?.harnesses)) {
        this.harnesses = res.data.harnesses;
        if (Array.isArray(res.data?.subscriptions)) {
          this.subscriptions = res.data.subscriptions;
        }
        if (this.banner?.kind === "error") this.banner = null;
        const activeMap = {};
        for (const h of this.harnesses) {
          if (h.active_profile) activeMap[h.harness] = h.active_profile;
        }
        setShared("accounts.active", activeMap);
      } else if (!silent) {
        this.banner = { kind: "error", text: res.error || "Could not load account status" };
      }
      cx.notify();
    });
  }

  runMutation(args, busyMsg, fallbackSuccess, onDone, cx) {
    if (this.busy) return;
    const on = this.targetMachine;
    this.busy = true;
    this.banner = { kind: "info", text: busyMsg };
    cx.notify();
    cx.spawn(async (cx) => {
      this.cliCx = cx;
      const res = await this.runCli(args, on);
      this.busy = false;
      if (res.ok) {
        const extraUrl = res.data?.details?.url ? ` (${res.data.details.url})` : "";
        const msg = (res.data?.message || fallbackSuccess) + extraUrl;
        try {
          notify({ title: "Accounts", body: msg, level: "success" });
        } catch {}
        if (onDone) onDone(res.data, cx);
        if (on === this.targetMachine) {
          this.banner = { kind: "info", text: msg };
          this.refresh(cx, on);
        } else {
          cx.notify();
        }
      } else {
        if (on === this.targetMachine) {
          this.banner = { kind: "error", text: res.error || "Operation failed" };
        }
        cx.notify();
      }
    });
  }

  toggleSubHarness(subId, harness, cx) {
    this.runMutation(
      ["sub-toggle", subId, harness, "--json"],
      `Updating ${subId} on ${harness}`,
      `Updated ${subId} on ${harness}`,
      null,
      cx,
    );
  }

  applySubToHarness(subId, harness, cx) {
    this.runMutation(
      ["sub-apply", subId, harness, "--json"],
      `Applying ${subId} on ${harness}`,
      `Applied ${subId} on ${harness}`,
      null,
      cx,
    );
  }

  removeSub(sub, cx) {
    if (!sub?.id) return;
    this.runMutation(
      ["sub-remove", sub.id, "--json"],
      `Removing ${sub.name}`,
      `Removed ${sub.name}`,
      null,
      cx,
    );
  }

  setDefaultModel(harness, modelId, provider, cx) {
    const cleanModel = String(modelId ?? "").trim();
    if (!cleanModel) return;
    const args = ["model", harness, cleanModel];
    if (provider) args.push("--provider", String(provider));
    args.push("--json");
    this.runMutation(
      args,
      `Setting ${harness} default model to ${cleanModel}`,
      `${harness} model -> ${cleanModel}`,
      () => {
        this.modelPickerHarness = null;
        this.modelPickerSubId = null;
        this.customModelText = "";
        try {
          this.modelInput.set_value("");
        } catch {}
      },
      cx,
    );
  }

  submitCustomModel(harness, cx) {
    const raw = this.customModelText.trim();
    if (!raw) return;
    this.setDefaultModel(harness, raw, null, cx);
  }

  toggleCreate(cx) {
    this.showCreate = !this.showCreate;
    if (this.showCreate) {
      this.createMode = "sub";
      cx.timer.after(60, () => this.subIdInput.focus());
    } else {
      cx.timer.after(60, () => this.handle.focus());
    }
    cx.notify();
  }

  submitCreate(cx) {
    const slug = this.createName.trim();
    if (!slug || this.busy) return;
    const harness = this.createHarness;
    const cmd = harness === "agy" ? "add" : this.createMode === "save" ? "save" : "add";
    this.runMutation(
      [cmd, harness, slug, "--json"],
      `${cmd === "save" ? "Saving" : "Creating"} ${harness}:${slug}`,
      `Profile ${harness}:${slug} ready`,
      (_data, cx) => {
        this.showCreate = false;
        this.createName = "";
        try {
          this.nameInput.set_value("");
        } catch {}
        cx.timer.after(60, () => {
          if (!this.showCreate) this.handle.focus();
        });
      },
      cx,
    );
  }

  submitNewSub(cx) {
    const sid = this.newSubId.trim();
    const name = this.newSubName.trim() || sid;
    if (!sid || this.busy) return;
    const harnesses = [...this.newSubHarnesses];
    const args = ["sub-add", sid, "--name", name, "--brand", this.newSubBrand];
    if (harnesses.length > 0) args.push("--harnesses", harnesses.join(","));
    if (this.newSubProvider.trim()) args.push("--provider", this.newSubProvider.trim());
    args.push("--json");
    this.runMutation(
      args,
      `Adding subscription ${name}`,
      `Added subscription ${name}`,
      (_data, cx) => {
        this.showCreate = false;
        this.newSubId = "";
        this.newSubName = "";
        this.newSubProvider = "";
        try {
          this.subIdInput.set_value("");
          this.subNameInput.set_value("");
          this.subProviderInput.set_value("");
        } catch {}
        cx.timer.after(60, () => this.handle.focus());
      },
      cx,
    );
  }

  openModelPickerFor(subId, harness, cx) {
    const alreadyOpen = this.modelPickerSubId === subId && this.modelPickerHarness === harness;
    this.modelPickerSubId = alreadyOpen ? null : subId;
    this.modelPickerHarness = alreadyOpen ? null : harness;
    if (!alreadyOpen) this.expandedSubs.add(subId);
    this.customModelText = "";
    try {
      this.modelInput.set_value("");
    } catch {}
    cx.notify();
  }

  toggleSubExpanded(subId, cx) {
    if (this.expandedSubs.has(subId)) {
      this.expandedSubs.delete(subId);
      if (this.modelPickerSubId === subId) {
        this.modelPickerSubId = null;
        this.modelPickerHarness = null;
      }
    } else {
      this.expandedSubs.add(subId);
    }
    cx.notify();
  }

  renderCreateDrawer(t) {
    const isSub = this.createMode === "sub";
    const isAgy = this.createHarness === "agy";
    const effectiveMode = isSub ? "sub" : isAgy ? "add" : this.createMode;
    const hint = isSub
      ? "Track a subscription and pick which harnesses can use it"
      : isAgy
        ? "Shows the native agy login command for this Google profile"
        : effectiveMode === "save"
          ? "Snapshots the active live login into a named profile"
          : "Creates an isolated profile (open in Tab or Split to sign in)";

    const modeTab = (id, mode, label, onFocus) => {
      const active = effectiveMode === mode;
      return h_flex()
        .id(id)
        .flex_1()
        .h(28)
        .px(8)
        .rounded(4)
        .items_center()
        .justify_center()
        .cursor_pointer()
        .when(active, (el) => el.bg(t.raised).border_1().border_color(t.border))
        .hover((s) => (active ? s : s.bg(t.hover)))
        .on_click((_e, cx) => {
          this.createMode = mode;
          if (mode === "save" && this.createHarness === "agy") this.createHarness = "claude";
          cx.timer.after(40, onFocus);
          cx.notify();
        })
        .child(
          div()
            .truncate()
            .text_size(11)
            .text_color(active ? t.foreground : t.muted)
            .when(active, (el) => el.font_medium())
            .child(label),
        );
    };

    const modeTabs = h_flex()
      .p(4)
      .gap(4)
      .rounded(8)
      .bg(t.background)
      .border_1()
      .border_color(t.border)
      .child(modeTab("acc-mode-save", "save", "Save", () => this.nameInput.focus()))
      .child(modeTab("acc-mode-add", "add", "New isolated", () => this.nameInput.focus()))
      .child(modeTab("acc-mode-sub", "sub", "Subscription", () => this.subIdInput.focus()));

    if (isSub) {
      return v_flex()
        .p(12)
        .gap(8)
        .rounded(12)
        .border_1()
        .border_color(t.border)
        .bg(t.surface)
        .child(modeTabs)
        .child(div().text_size(11).text_color(t.dim).child(hint))
        .child(
          h_flex()
            .flex_wrap()
            .gap(4)
            .children(
              BRAND_OPTIONS.map((b) => {
                const on = this.newSubBrand === b.id;
                const col = b.accent || t.foreground;
                return h_flex()
                  .id(`acc-subbrand-${b.id}`)
                  .h(28)
                  .px(8)
                  .gap(8)
                  .rounded(8)
                  .items_center()
                  .cursor_pointer()
                  .border_1()
                  .border_color(on ? t.muted : t.border)
                  .bg(on ? t.raised : t.background)
                  .hover((s) => (on ? s : s.bg(t.hover)))
                  .on_click((_e, cx) => {
                    this.newSubBrand = b.id;
                    cx.notify();
                  })
                  .child(
                    h_flex()
                      .w(16)
                      .flex_none()
                      .items_center()
                      .justify_center()
                      .child(renderLogo(b.icon, b.tint, 14, on ? col : t.dim, on ? 1 : 0.45)),
                  )
                  .child(
                    div()
                      .text_size(11)
                      .text_color(on ? t.foreground : t.muted)
                      .when(on, (el) => el.font_medium())
                      .child(b.label),
                  );
              }),
            ),
        )
        .child(
          h_flex()
            .flex_wrap()
            .gap(4)
            .children(
              KNOWN_HARNESSES.map((h) => {
                const on = this.newSubHarnesses.has(h);
                const meta = HARNESS_META[h];
                const col = harnessTint(t, h);
                return h_flex()
                  .id(`acc-subh-${h}`)
                  .h(28)
                  .px(8)
                  .gap(8)
                  .rounded(8)
                  .items_center()
                  .cursor_pointer()
                  .border_1()
                  .border_color(on ? t.muted : t.border)
                  .bg(on ? t.raised : t.background)
                  .hover((s) => (on ? s : s.bg(t.hover)))
                  .on_click((_e, cx) => {
                    if (this.newSubHarnesses.has(h)) this.newSubHarnesses.delete(h);
                    else this.newSubHarnesses.add(h);
                    cx.notify();
                  })
                  .child(
                    h_flex()
                      .w(16)
                      .flex_none()
                      .items_center()
                      .justify_center()
                      .child(renderLogo(meta.icon, meta.tint, 14, on ? col : t.dim, on ? 1 : 0.4)),
                  )
                  .child(
                    div()
                      .text_size(11)
                      .text_color(on ? t.foreground : t.dim)
                      .when(on, (el) => el.font_medium())
                      .child(meta.label),
                  );
              }),
            ),
        )
        .child(
          h_flex()
            .gap(8)
            .child(
              h_flex()
                .flex_1()
                .h(32)
                .px(8)
                .items_center()
                .rounded(8)
                .border_1()
                .border_color(t.border)
                .bg(t.background)
                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                .child(Input.new(this.subIdInput).flex_1().h_full().text_size(12).text_color(t.foreground)),
            )
            .child(
              h_flex()
                .flex_1()
                .h(32)
                .px(8)
                .items_center()
                .rounded(8)
                .border_1()
                .border_color(t.border)
                .bg(t.background)
                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                .child(Input.new(this.subNameInput).flex_1().h_full().text_size(12).text_color(t.foreground)),
            ),
        )
        .child(
          h_flex()
            .gap(8)
            .items_center()
            .child(
              h_flex()
                .flex_1()
                .h(32)
                .px(8)
                .items_center()
                .rounded(8)
                .border_1()
                .border_color(t.border)
                .bg(t.background)
                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                .child(Input.new(this.subProviderInput).flex_1().h_full().text_size(12).text_color(t.foreground)),
            )
            .child(
              h_flex()
                .id("acc-sub-create-submit")
                .h(32)
                .px(12)
                .rounded(8)
                .items_center()
                .bg(t.solid)
                .text_color(t.solid_foreground)
                .text_size(12)
                .font_medium()
                .cursor_pointer()
                .on_click((_e, cx) => this.submitNewSub(cx))
                .child("Add"),
            ),
        );
    }

    return v_flex()
      .p(12)
      .gap(8)
      .rounded(12)
      .border_1()
      .border_color(t.border)
      .bg(t.surface)
      .child(modeTabs)
      .child(
        h_flex()
          .flex_wrap()
          .gap(4)
          .items_center()
          .children(
            KNOWN_HARNESSES.map((h) => {
              const on = this.createHarness === h;
              const meta = HARNESS_META[h];
              const col = harnessTint(t, h);
              return h_flex()
                .id(`acc-ch-${h}`)
                .h(28)
                .px(8)
                .gap(8)
                .rounded(8)
                .items_center()
                .cursor_pointer()
                .border_1()
                .border_color(on ? t.muted : t.border)
                .bg(on ? t.raised : t.background)
                .hover((s) => (on ? s : s.bg(t.hover)))
                .on_click((_e, cx) => {
                  this.createHarness = h;
                  if (h === "agy" && this.createMode === "save") this.createMode = "add";
                  cx.notify();
                })
                .child(
                  h_flex()
                    .w(16)
                    .flex_none()
                    .items_center()
                    .justify_center()
                    .child(renderLogo(meta.icon, meta.tint, 14, on ? col : t.dim, on ? 1 : 0.4)),
                )
                .child(
                  div()
                    .text_size(11)
                    .text_color(on ? t.foreground : t.muted)
                    .when(on, (el) => el.font_medium())
                    .child(meta.label),
                );
            }),
          ),
      )
      .child(div().text_size(11).text_color(t.dim).child(hint))
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(
            h_flex()
              .flex_1()
              .h(32)
              .px(8)
              .items_center()
              .rounded(8)
              .border_1()
              .border_color(t.border)
              .bg(t.background)
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .child(Input.new(this.nameInput).flex_1().h_full().text_size(12).text_color(t.foreground)),
          )
          .child(
            h_flex()
              .id("acc-create-submit")
              .h(32)
              .px(12)
              .rounded(8)
              .items_center()
              .bg(t.solid)
              .text_color(t.solid_foreground)
              .text_size(12)
              .font_medium()
              .cursor_pointer()
              .on_click((_e, cx) => this.submitCreate(cx))
              .child(effectiveMode === "save" ? "Save" : "Create"),
          ),
      );
  }

  renderHarnessIconStrip(sub, t, mono) {
    const compat = sub.compatible_harnesses ?? [];
    const enabledSet = new Set(sub.enabled_harnesses ?? []);
    const hMap = sub.harnesses ?? {};
    const expanded = this.expandedSubs.has(sub.id);
    const enabled = compat.filter((hname) => {
      const info = hMap[hname] || {};
      return typeof info.enabled === "boolean" ? info.enabled : enabledSet.has(hname);
    });

    const chips = enabled.map((hname) => {
      const meta = HARNESS_META[hname] || { label: hname, icon: "icons/agent.svg", tint: true };
      const info = hMap[hname] || {};
      const isActive = Boolean(info.active);
      const hCol = harnessTint(t, hname);
      const state = isActive ? "Active" : "Standby";
      const tip = [meta.label, state, info.current_model ? shortModel(info.current_model) : null].filter(Boolean).join(" · ");
      return h_flex()
        .id(`acc-subchip-${sub.id}-${hname}`)
        .h(24)
        .px(6)
        .gap(5)
        .rounded(5)
        .items_center()
        .cursor_pointer()
        .bg(t.raised)
        .hover((s) => s.bg(t.hover))
        .tooltip(tip)
        .on_click((_e, cx) => this.toggleSubExpanded(sub.id, cx))
        .child(renderLogo(meta.icon, meta.tint, 14, hCol))
        .when(
          isActive,
          (el) => el.child(div().size(5).rounded(3).flex_none().bg(t.done)),
        )
        .when(
          !isActive,
          (el) => el.child(div().size(5).rounded(3).flex_none().border_1().border_color(t.muted)),
        );
    });

    const strip = h_flex()
      .items_center()
      .justify_between()
      .gap(8)
      .pt(2)
      .child(
        h_flex()
          .items_center()
          .gap(6)
          .flex_wrap()
          .flex_1()
          .min_w(0)
          .when(enabled.length === 0, (el) =>
            el.child(div().text_size(11).text_color(t.dim).child("No active harnesses")),
          )
          .children(chips),
      )
      .child(
        h_flex()
          .id(`acc-subcfg-${sub.id}`)
          .h(22)
          .px(7)
          .rounded(4)
          .flex_none()
          .items_center()
          .text_size(11)
          .cursor_pointer()
          .tooltip("Configure harnesses and models")
          .when(expanded, (el) => el.bg(t.hover).text_color(t.foreground))
          .when(!expanded, (el) =>
            el.text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)),
          )
          .on_click((_e, cx) => this.toggleSubExpanded(sub.id, cx))
          .child(expanded ? "Done" : "Configure"),
      );

    return v_flex()
      .gap(2)
      .child(strip)
      .when(expanded, (el) => el.child(this.renderHarnessDrawer(sub, t, mono)));
  }

  renderHarnessDrawer(sub, t, mono) {
    const compat = sub.compatible_harnesses ?? [];
    const enabledSet = new Set(sub.enabled_harnesses ?? []);
    const hMap = sub.harnesses ?? {};

    return v_flex()
      .gap(2)
      .pt(4)
      .children(
        compat.map((hname) => {
          const meta = HARNESS_META[hname] || { label: hname, icon: "icons/agent.svg", tint: true };
          const info = hMap[hname] || {};
          const isActive = Boolean(info.active);
          const isEnabled = typeof info.enabled === "boolean" ? info.enabled : enabledSet.has(hname);
          const isDetected = Boolean(info.detected);
          const hCol = harnessTint(t, hname);
          const dotState = isActive ? "active" : isEnabled ? "standby" : "off";
          const toggleTip = isEnabled
            ? `Disable ${sub.name} on ${meta.label}`
            : `Enable ${sub.name} on ${meta.label}`;
          const rowTip = isActive
            ? `Active on ${meta.label}${info.current_model ? ` (${info.current_model})` : ""}`
            : isEnabled && isDetected
              ? `Set ${sub.name} as default on ${meta.label}`
              : isEnabled
                ? info.login_hint || `Sign in on ${meta.label} first`
                : `Enable ${sub.name} on ${meta.label}`;
          const modelText = info.current_model ? shortModel(info.current_model) : "Default";

          let action = null;
          if (isEnabled && isDetected && !isActive) {
            action = h_flex()
              .id(`acc-subuse-${sub.id}-${hname}`)
              .h(24)
              .px(8)
              .rounded(4)
              .flex_none()
              .items_center()
              .bg(t.raised)
              .border_1()
              .border_color(t.border)
              .text_size(11)
              .font_medium()
              .text_color(t.foreground)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.applySubToHarness(sub.id, hname, cx);
              })
              .child("Use");
          } else if (isEnabled && !isDetected) {
            action = h_flex()
              .id(`acc-subhint-${sub.id}-${hname}`)
              .h(24)
              .px(8)
              .rounded(4)
              .flex_none()
              .items_center()
              .text_size(11)
              .text_color(t.dim)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.muted))
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.banner = {
                  kind: "info",
                  text: `${meta.label}: ${info.login_hint || "Authenticate this provider first"}`,
                };
                cx.notify();
              })
              .child("Login");
          }

          const pickerOpen = this.modelPickerSubId === sub.id && this.modelPickerHarness === hname;
          const h = this.harnesses.find((item) => item.harness === hname) ?? {
            harness: hname,
            available_models: [],
          };

          return v_flex()
            .gap(2)
            .child(
              h_flex()
                .id(`acc-subrow-${sub.id}-${hname}`)
                .h(32)
                .px(8)
                .gap(8)
                .rounded(5)
                .items_center()
                .cursor_pointer()
                .when(isActive, (row) => row.bg(t.raised))
                .hover((s) => s.bg(t.hover))
                .tooltip(rowTip)
                .on_click((_e, cx) => {
                  if (isActive) {
                    this.openModelPickerFor(sub.id, hname, cx);
                  } else if (isEnabled && isDetected) {
                    this.applySubToHarness(sub.id, hname, cx);
                  } else if (isEnabled) {
                    this.banner = {
                      kind: "info",
                      text: `${meta.label}: ${info.login_hint || "Authenticate this provider first"}`,
                    };
                    cx.notify();
                  } else {
                    this.toggleSubHarness(sub.id, hname, cx);
                  }
                })
                .child(h_flex().w(8).flex_none().items_center().justify_center().child(renderSignalDot(dotState, t)))
                .child(
                  h_flex()
                    .w(16)
                    .flex_none()
                    .items_center()
                    .justify_center()
                    .child(renderLogo(meta.icon, meta.tint, 14, isEnabled || isActive ? hCol : t.dim, isEnabled || isActive ? 1 : 0.35)),
                )
                .child(
                  div()
                    .flex_none()
                    .text_size(12)
                    .text_color(isActive ? t.foreground : isEnabled ? t.muted : t.dim)
                    .when(isActive, (row) => row.font_medium())
                    .child(meta.label),
                )
                .child(
                  h_flex()
                    .id(`acc-submodel-${sub.id}-${hname}`)
                    .flex_1()
                    .min_w(0)
                    .justify_end()
                    .items_center()
                    .cursor_pointer()
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      this.openModelPickerFor(sub.id, hname, cx);
                    })
                    .child(
                      applyMono(
                        div()
                          .truncate()
                          .text_size(11)
                          .text_color(isActive ? t.muted : t.dim)
                          .hover((s) => s.text_color(t.foreground)),
                        mono,
                      ).child(modelText),
                    ),
                )
                .when(Boolean(action), (el) => el.child(action))
                .child(
                  renderSwitch(
                    `acc-subtog-${sub.id}-${hname}`,
                    isEnabled,
                    toggleTip,
                    (_e, cx) => {
                      cx.stop_propagation();
                      this.toggleSubHarness(sub.id, hname, cx);
                    },
                    t,
                  ),
                ),
            )
            .when(pickerOpen, (el) => el.child(this.renderModelPicker(h, t, mono)));
        }),
      );
  }

  renderSubscriptionSection(sub, t, mono, isLast) {
    const accent = sub.accent || t.foreground;
    const activeCount = (sub.active_harnesses ?? []).length;
    const compat = sub.compatible_harnesses ?? [];
    const isCustom = !DEFAULT_SUB_IDS.has(sub.id);
    const accountLabel = String(sub.account || "").trim();
    const planLabel =
      sub.plan && sub.plan.trim().toLowerCase() !== String(sub.name || "").trim().toLowerCase()
        ? sub.plan.trim()
        : "";
    const subtitle =
      accountLabel && planLabel
        ? `${accountLabel} · ${planLabel}`
        : accountLabel || planLabel || null;
    const usage = renderUsageSection(sub, t, mono);

    return v_flex()
      .id(`acc-subsection-${sub.id}`)
      .py(14)
      .px(16)
      .gap(10)
      .when(!isLast, (el) => el.border_b(1).border_color(t.border))
      .child(
        h_flex()
          .gap(10)
          .items_center()
          .child(renderLogo(sub.icon || "icons/agent.svg", Boolean(sub.icon_tint), 18, accent))
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .child(div().truncate().text_size(13).font_medium().text_color(t.foreground).child(sub.name))
              .when(Boolean(subtitle), (el) =>
                el.child(div().truncate().text_size(11).text_color(t.dim).child(subtitle)),
              ),
          )
          .when(activeCount > 0, (el) =>
            el.child(
              h_flex()
                .gap(4)
                .items_center()
                .flex_none()
                .child(renderSignalDot("active", t))
                .child(applyMono(div().text_size(11).text_color(t.muted), mono).child(`${activeCount} active`)),
            ),
          )
          .when(isCustom, (el) =>
            el.child(
              h_flex()
                .id(`acc-subrm-${sub.id}`)
                .w(20)
                .h(20)
                .flex_none()
                .rounded(4)
                .items_center()
                .justify_center()
                .text_size(12)
                .text_color(t.dim)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover).text_color(t.blocked))
                .tooltip("Remove subscription from catalog")
                .on_click((_e, cx) => this.removeSub(sub, cx))
                .child("×"),
            ),
          ),
      )
      .when(Boolean(usage), (el) => el.child(usage))
      .when(compat.length > 0, (el) => el.child(this.renderHarnessIconStrip(sub, t, mono)));
  }

  renderSubscriptionsView(t, overlay, mono) {
    const list = this.subscriptions ?? [];
    return v_flex()
      .id("acc-subs-scroll")
      .when(!overlay, (el) => el.flex_1().min_h(0))
      .when(overlay, (el) => el.h(460))
      .overflow_y_scrollbar()
      .when(list.length === 0 && this.loading, (el) =>
        el.child(
          div()
            .p(16)
            .text_size(12)
            .text_color(t.dim)
            .child(`Loading subscriptions (${this.targetMachine || "local"})`),
        ),
      )
      .when(list.length === 0 && !this.loading, (el) =>
        el.child(div().p(16).text_size(12).text_color(t.dim).child("No subscriptions configured yet")),
      )
      .children(list.map((sub, idx) => this.renderSubscriptionSection(sub, t, mono, idx === list.length - 1)));
  }

  renderModelPicker(h, t, mono) {
    const models = h.available_models ?? [];
    const shown = models.slice(0, 12);
    const curModel = h.default_model || "";
    const curProv = h.default_provider || "";

    return v_flex()
      .id(`acc-mpbox-${h.harness}`)
      .p(8)
      .gap(8)
      .rounded(8)
      .bg(t.background)
      .border_1()
      .border_color(t.border)
      .child(
        h_flex()
          .px(4)
          .gap(8)
          .items_center()
          .child(div().text_size(11).font_medium().text_color(t.muted).child("Available models"))
          .child(applyMono(div().text_size(11).text_color(t.dim), mono).child(String(models.length)))
          .child(div().flex_1())
          .child(
            h_flex()
              .id(`acc-mpclose-${h.harness}`)
              .h(24)
              .px(8)
              .rounded(4)
              .items_center()
              .text_size(11)
              .text_color(t.muted)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => {
                this.modelPickerHarness = null;
                this.modelPickerSubId = null;
                cx.notify();
              })
              .child("Done"),
          ),
      )
      .when(shown.length > 0, (el) =>
        el.child(
          v_flex()
            .gap(4)
            .children(
              shown.map((m, mi) => {
                const isCur =
                  curModel === m.id && (!m.provider || !curProv || curProv.toLowerCase() === String(m.provider).toLowerCase());
                return h_flex()
                  .id(`acc-mp-${h.harness}-${mi}`)
                  .h(28)
                  .px(8)
                  .gap(8)
                  .rounded(4)
                  .items_center()
                  .cursor_pointer()
                  .when(isCur, (r) => r.bg(t.raised))
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) => this.setDefaultModel(h.harness, m.id, m.provider, cx))
                  .child(h_flex().w(8).flex_none().items_center().justify_center().child(renderSignalDot(isCur ? "active" : "off", t)))
                  .child(
                    applyMono(
                      div()
                        .flex_1()
                        .min_w(0)
                        .truncate()
                        .text_size(11)
                        .text_color(isCur ? t.foreground : t.muted)
                        .when(isCur, (e) => e.font_medium()),
                      mono,
                    ).child(m.label || m.id),
                  )
                  .when(Boolean(m.provider), (e) =>
                    e.child(
                      applyMono(div().flex_none().text_size(11).text_color(t.dim), mono).child(String(m.provider)),
                    ),
                  );
              }),
            ),
        ),
      )
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(
            h_flex()
              .flex_1()
              .h(32)
              .px(8)
              .items_center()
              .rounded(8)
              .border_1()
              .border_color(t.border)
              .bg(t.surface)
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .child(Input.new(this.modelInput).flex_1().h_full().text_size(12).text_color(t.foreground)),
          )
          .child(
            h_flex()
              .id(`acc-mpapply-${h.harness}`)
              .h(32)
              .px(12)
              .rounded(8)
              .items_center()
              .bg(t.solid)
              .text_color(t.solid_foreground)
              .text_size(12)
              .font_medium()
              .cursor_pointer()
              .on_click((_e, cx) => this.submitCustomModel(h.harness, cx))
              .child("Apply"),
          ),
      );
  }

  render(cx) {
    const overlay = this.isOverlay();
    if (!checking()) {
      const loc = activeLocation();
      if (loc.on !== this.targetMachine) {
        this.targetMachine = loc.on;
        this.harnesses = [];
        this.subscriptions = [];
        this.banner = null;
        this.refresh(cx, loc.on, false, true);
      }
    }

    const t = theme();
    const mono = monoFont();

    const warnings = [];
    for (const h of this.harnesses) {
      for (const w of h.warnings ?? []) warnings.push(`${h.display_name}: ${w}`);
    }

    const machineLabel = this.targetMachine || "local";
    const header = overlay
      ? h_flex()
          .pb(12)
          .gap(8)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(div().text_size(14).font_medium().text_color(t.foreground).child("Accounts"))
          .child(applyMono(div().text_size(11).text_color(t.dim), mono).child(machineLabel))
          .child(div().flex_1())
          .child(
            h_flex()
              .id("acc-btn-refresh")
              .h(28)
              .px(8)
              .rounded(4)
              .items_center()
              .text_size(12)
              .text_color(t.muted)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => this.refresh(cx, this.targetMachine, false, false, true))
              .child(this.loading ? "Loading" : "Reload"),
          )
          .child(
            h_flex()
              .id("acc-btn-new")
              .h(28)
              .px(12)
              .rounded(8)
              .items_center()
              .bg(this.showCreate ? t.solid : t.raised)
              .border_1()
              .border_color(this.showCreate ? t.solid : t.border)
              .text_size(12)
              .font_medium()
              .text_color(this.showCreate ? t.solid_foreground : t.foreground)
              .cursor_pointer()
              .hover((s) => (this.showCreate ? s : s.bg(t.hover)))
              .on_click((_e, cx) => this.toggleCreate(cx))
              .child("New"),
          )
          .child(
            h_flex()
              .id("acc-btn-esc")
              .h(28)
              .px(8)
              .rounded(4)
              .items_center()
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click(() => this.close())
              .child(applyMono(div().text_size(11).text_color(t.dim), mono).child("Esc")),
          )
      : h_flex()
          .h(36)
          .flex_none()
          .px(16)
          .gap(8)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(div().text_size(13).font_medium().text_color(t.foreground).child("Accounts"))
          .child(applyMono(div().truncate().text_size(11).text_color(t.dim), mono).child(machineLabel))
          .child(div().flex_1())
          .child(
            h_flex()
              .id("acc-btn-refresh")
              .h(24)
              .px(8)
              .rounded(4)
              .items_center()
              .text_size(11)
              .text_color(t.muted)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .tooltip("Reload accounts, subscriptions, and live usage (Ctrl+R)")
              .on_click((_e, cx) => this.refresh(cx, this.targetMachine, false, false, true))
              .child(this.loading ? "Loading" : "Reload"),
          )
          .child(
            h_flex()
              .id("acc-btn-new")
              .h(24)
              .px(8)
              .rounded(4)
              .items_center()
              .bg(this.showCreate ? t.solid : t.raised)
              .border_1()
              .border_color(this.showCreate ? t.solid : t.border)
              .text_size(11)
              .font_medium()
              .text_color(this.showCreate ? t.solid_foreground : t.foreground)
              .cursor_pointer()
              .hover((s) => (this.showCreate ? s : s.bg(t.hover)))
              .tooltip("Add subscription or profile (Ctrl+N)")
              .on_click((_e, cx) => this.toggleCreate(cx))
              .child("New"),
          )
          .child(
            h_flex()
              .id("acc-btn-esc")
              .w(24)
              .h(24)
              .rounded(4)
              .items_center()
              .justify_center()
              .text_size(12)
              .text_color(t.dim)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .tooltip("Hide panel")
              .on_click(() => this.close())
              .child("×"),
          );

    const body = v_flex()
      .when(!overlay, (el) => el.flex_1().min_h(0).gap(12))
      .when(overlay, (el) => el.gap(12))
      .when(this.showCreate, (el) => el.child(this.renderCreateDrawer(t)))
      .when(Boolean(this.banner), (el) =>
        el.child(
          h_flex()
            .px(12)
            .py(8)
            .gap(8)
            .rounded(8)
            .items_center()
            .bg(t.surface)
            .border_1()
            .border_color(t.border)
            .child(renderSignalDot(this.banner.kind === "error" ? "error" : "active", t))
            .child(
              div()
                .flex_1()
                .min_w(0)
                .text_size(11)
                .text_color(this.banner.kind === "error" ? t.blocked : t.muted)
                .child(this.banner.text),
            )
            .child(
              h_flex()
                .id("acc-banner-close")
                .w(20)
                .h(20)
                .rounded(4)
                .items_center()
                .justify_center()
                .text_size(12)
                .text_color(t.dim)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx) => {
                  this.banner = null;
                  cx.notify();
                })
                .child("×"),
            ),
        ),
      )
      .when(warnings.length > 0, (el) =>
        el.child(
          h_flex()
            .px(12)
            .py(8)
            .gap(8)
            .rounded(8)
            .items_center()
            .bg(t.surface)
            .border_1()
            .border_color(t.border)
            .child(renderSignalDot("warning", t))
            .child(
              div()
                .flex_1()
                .min_w(0)
                .text_size(11)
                .text_color(t.working)
                .child(warnings.join(" · ")),
            ),
        ),
      )
      .child(this.renderSubscriptionsView(t, overlay, mono));

    const root = overlay
      ? v_flex()
          .id("accounts-overlay")
          .track_focus(this.handle)
          .w_full()
          .min_h(0)
          .p(20)
          .gap(12)
          .bg(t.popover)
          .text_color(t.foreground)
          .text_size(12)
      : v_flex()
          .id(PANEL_NODE_ID)
          .track_focus(this.handle)
          .size_full()
          .min_h(0)
          .rounded(12)
          .overflow_hidden()
          .bg(t.background)
          .border_1()
          .border_color(t.border)
          .text_color(t.foreground)
          .text_size(12);

    return root
      .on_key_down((e, cx) => {
        const k = e.key;
        if (k === "escape") {
          if (this.modelPickerHarness) {
            this.modelPickerHarness = null;
            this.modelPickerSubId = null;
            cx.stop_propagation();
            cx.notify();
            return;
          }
          if (this.showCreate) {
            this.toggleCreate(cx);
            cx.stop_propagation();
            return;
          }
          this.close();
          cx.stop_propagation();
          return;
        }
        if (this.showCreate || this.modelPickerHarness) return;
        if (k === "n" && e.modifiers?.control) {
          this.toggleCreate(cx);
        } else if (k === "r" && e.modifiers?.control) {
          this.refresh(cx, this.targetMachine, false, false, true);
        } else {
          return;
        }
        cx.stop_propagation();
        cx.notify();
      })
      .child(header)
      .child(body);
  }
}
