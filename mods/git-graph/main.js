import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import {
  spaces,
  panes,
  agents,
  exec,
  run,
  appHome,
  checking,
  theme,
  readTextFile,
  writeTextFile,
  openOverlay,
  notify,
} from "herdr";
import { hasUnfinishedWork, isInside, normalizePathForMatch, primaryRoot, triageWorktrees } from "./attention.js";
import { unsavedIgnored } from "./ignored.js";
import { grewWhileLoading } from "./history.js";
import { layoutGraph, ROW_HEIGHT } from "./graph.js";
import { legendItems } from "./legend.js";
import { AGENT_LOOKS, AGENT_STATES, agentState, agentTitle, agentTooltip, duration, groupAgents, mostUrgent } from "./agentstate.js";
import { agentAvatar, agentMark, hoverAgent, hoveredAgent, stateColor } from "./agentview.js";
import { SYNC_H, SYNC_W, parseHashes, syncLabel, syncShort, syncSvg } from "./sync.js";
import { countUnmerged, groupByHead, landingCommit, matchReplaced, overlapPairs, parseTracking, relate } from "./relations.js";
import { OPERATION_FILES, detectBaseBranch, parseRemoteRefs, readOperation, sameNameRemote } from "./gitstate.js";

const TICK_MS = 2000;
const ACTIVE_POLL_MS = 8000;
const IDLE_POLL_MS = 25000;
const PR_TTL_MS = 60000;
const PAGE_SIZE = 60;
const LOAD_MORE_THRESHOLD_PX = 900;
const AGENT_STATUS_ORDER = { blocked: 0, done: 1, working: 2, idle: 3 };
const writtenSvgFiles = new Set();

function isWindowsHost() {
  const home = String(appHome() || "");
  return /^[a-zA-Z]:[\\/]/.test(home) || home.includes("\\");
}

function joinHostPath(...parts) {
  const sep = isWindowsHost() ? "\\" : "/";
  return parts
    .filter(part => part !== null && part !== undefined && String(part) !== "")
    .map((part, idx) => {
      const str = String(part);
      return idx === 0 ? str.replace(/[\\/]+$/, "") : str.replace(/^[\\/]+|[\\/]+$/g, "");
    })
    .filter(Boolean)
    .join(sep);
}

function execOpts(cwd, machine, timeout) {
  return {
    timeout,
    ...(cwd ? { cwd } : {}),
    ...(machine ? { on: machine } : {}),
  };
}

function execTool(tool, args, opts) {
  if (!opts?.on && isWindowsHost()) {
    return exec(tool === "wt" ? "git-wt" : tool, args, opts);
  }
  return exec("sh", ["-c", 'PATH="$HOME/.local/bin:$PATH" exec "$@"', "sh", tool, ...args], opts);
}

function openExternalUrl(url) {
  const home = String(appHome() || "");
  if (isWindowsHost()) return exec("cmd", ["/c", "start", "", url]).catch(() => {});
  if (home.startsWith("/Users/")) return exec("open", [url]).catch(() => {});
  return exec("xdg-open", [url]).catch(() => {});
}

function normalizeNewlines(text) {
  return String(text || "").replace(/\r\n/g, "\n");
}

function activeTarget() {
  const list = spaces();
  if (!list.length) return { cwd: null, machine: null };
  const space = list.find(item => item.active) || list[0];
  const tabIds = new Set((space.tabs ?? []).map(tab => tab.id));
  const spacePanes = panes().filter(pane => pane.cwd && tabIds.has(pane.tab));
  const focused = spacePanes.find(pane => pane.focused);
  return {
    cwd: focused?.cwd || spacePanes[0]?.cwd || space.folder || null,
    machine: space.machine ?? null,
  };
}

function baseName(path) {
  const parts = String(path || "").replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.length ? parts[parts.length - 1] : "";
}

function solidColor(value) {
  const text = String(value || "#000000");
  return /^#[0-9a-fA-F]{8}$/.test(text) ? text.slice(0, 7) : text;
}

function hashText(text) {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `${(hash >>> 0).toString(36)}${text.length.toString(36)}`;
}

function shortRelative(text) {
  const value = String(text || "").trim();
  if (!value) return "";
  if (value === "now") return "now";
  const match = /^(\d+)\s+([a-zA-Z]+)s?\s+ago$/.exec(value);
  if (!match) return value;
  const amount = match[1];
  const unit = match[2].toLowerCase().replace(/s$/, "");
  const suffix = unit === "second" ? "s"
    : unit === "minute" ? "m"
    : unit === "hour" ? "h"
    : unit === "day" ? "d"
    : unit === "week" ? "w"
    : unit === "month" ? "mo"
    : unit === "year" ? "y"
    : "";
  return suffix ? `${amount}${suffix}` : value;
}

function parseDecorations(text, remotes) {
  const names = remotes.length ? remotes : ["origin"];
  let isHead = false;
  let headBranch = null;
  const localBranches = [];
  const remoteBranches = [];
  const tags = [];
  for (const raw of String(text || "").split(",")) {
    const token = raw.trim();
    if (!token) continue;
    if (token === "HEAD") {
      isHead = true;
      continue;
    }
    if (token.startsWith("HEAD -> ")) {
      isHead = true;
      headBranch = token.slice(8).trim();
      continue;
    }
    if (token.startsWith("tag: ")) {
      const tag = token.slice(5).trim();
      if (tag) tags.push(tag);
      continue;
    }
    const remote = names.find(name => token.startsWith(`${name}/`));
    if (remote) {
      const branch = token.slice(remote.length + 1);
      if (branch && branch !== "HEAD") remoteBranches.push(token);
      continue;
    }
    localBranches.push(token);
  }
  const uniqueLocals = [...new Set(localBranches)].filter(name => name !== headBranch);
  const uniqueRemotes = [...new Set(remoteBranches)].filter(token => {
    const remote = names.find(name => token.startsWith(`${name}/`));
    const branch = remote ? token.slice(remote.length + 1) : token;
    return branch !== headBranch && !uniqueLocals.includes(branch);
  });
  return {
    isHead,
    headBranch,
    localBranches: uniqueLocals,
    remoteBranches: uniqueRemotes,
    remoteTips: remoteBranches,
    tags: [...new Set(tags)],
  };
}

function parseCommitLog(stdout, remotes) {
  const commits = [];
  for (const raw of normalizeNewlines(stdout).split("\x1e")) {
    const record = raw.replace(/^\n+|\n+$/g, "");
    if (!record) continue;
    const parts = record.split("\x1f");
    if (parts.length < 6) continue;
    const hash = (parts[0] || "").trim();
    if (!hash) continue;
    const parentText = (parts[1] || "").trim();
    const parents = parentText ? parentText.split(/\s+/).filter(Boolean) : [];
    const parsed = parseDecorations(parts[2] || "", remotes);
    commits.push({
      hash,
      shortHash: hash.slice(0, 7),
      parents,
      subject: parts[3] || "",
      author: parts[4] || "",
      relDate: parts[5] || "",
      relShort: shortRelative(parts[5] || ""),
      ...parsed,
    });
  }
  return commits;
}

function parseNumstat(stdout) {
  const files = [];
  for (const line of normalizeNewlines(stdout).split("\n")) {
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const added = parts[0].trim();
    const deleted = parts[1].trim();
    const path = parts.slice(2).join("\t").trim();
    if (!path) continue;
    files.push({
      path,
      added,
      deleted,
      binary: added === "-" || deleted === "-",
    });
  }
  return files;
}

async function findReplacement(ref, baseBranch, repoRoot, machine) {
  try {
    const lines = async (...args) => {
      const result = await exec("git", args, execOpts(repoRoot, machine, 8000));
      if (!result || result.code !== 0) throw new Error("git failed");
      return normalizeNewlines(result.stdout).split("\n").filter(Boolean);
    };
    const format = "--format=%H%x1f%at%x1f%ae%x1f%s";
    const [mine, base] = await Promise.all([
      lines("log", format, `${baseBranch}..${ref}`),
      lines("log", format, `${ref}..${baseBranch}`),
    ]);
    const match = matchReplaced(mine.join("\n"), base.join("\n"));
    if (!match) return null;
    const [firstParents, descendants] = await Promise.all([
      lines("rev-list", "--first-parent", `${ref}..${baseBranch}`),
      lines("rev-list", "--ancestry-path", `${match.tip}..${baseBranch}`),
    ]);
    return { ...match, landing: landingCommit(match.tip, firstParents, descendants) };
  } catch {
    return null;
  }
}

async function readPausedOperation(path, machine) {
  try {
    const located = await exec("git", ["rev-parse", ...OPERATION_FILES.flatMap(name => ["--git-path", name])], execOpts(path, machine, 5000));
    if (!located || located.code !== 0) return { operation: null, branch: null, known: false };
    const files = normalizeNewlines(located.stdout).trim().split("\n");
    const contents = await Promise.all(files.map(file => {
      const absolute = /^([a-zA-Z]:)?[\\/]/.test(file) ? file : `${path}/${file}`;
      return readTextFile(absolute, machine ? { on: machine } : undefined);
    }));
    return { ...readOperation(Object.fromEntries(OPERATION_FILES.map((name, index) => [name, contents[index] ?? null]))), known: true };
  } catch {
    return { operation: null, branch: null, known: false };
  }
}

function parseWorktrees(stdout) {
  const worktrees = [];
  let first = true;
  for (const block of normalizeNewlines(stdout).split(/\n\s*\n/)) {
    const lines = block.split("\n").map(line => line.trim()).filter(Boolean);
    let path = "";
    let head = "";
    let branch = null;
    let detached = false;
    let bare = false;
    let locked = false;
    let missing = false;
    for (const line of lines) {
      if (line.startsWith("worktree ")) {
        path = line.slice(9).trim();
      } else if (line.startsWith("HEAD ")) {
        head = line.slice(5).trim();
      } else if (line.startsWith("branch ")) {
        const ref = line.slice(7).trim();
        branch = ref.startsWith("refs/heads/") ? ref.slice(11) : ref;
      } else if (line === "detached") {
        detached = true;
      } else if (line === "bare") {
        bare = true;
      } else if (line === "locked" || line.startsWith("locked ")) {
        locked = true;
      } else if (line === "prunable" || line.startsWith("prunable ")) {
        missing = true;
      }
    }
    const isPrimary = first;
    first = false;
    if (!path || bare) continue;
    worktrees.push({ path, head, branch, detached, bare, isPrimary, locked, missing });
  }
  return worktrees;
}

function parsePorcelainStatus(stdout) {
  const files = [];
  for (const line of normalizeNewlines(stdout).split("\n")) {
    if (!line.trim()) continue;
    const code = line.slice(0, 2).trim();
    const path = line.slice(3).trim();
    if (!path) continue;
    files.push({ code, path });
  }
  return files;
}

function parseAheadBehind(stdout) {
  const parts = normalizeNewlines(stdout).trim().split(/\s+/);
  const behind = Number(parts[0]);
  const ahead = Number(parts[1]);
  return {
    behind: Number.isFinite(behind) ? behind : 0,
    ahead: Number.isFinite(ahead) ? ahead : 0,
  };
}

function conciseError(error, fallback) {
  const raw = error && typeof error === "object" ? (error.message || error.stderr || error.stdout) : error;
  const text = String(raw || "")
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(Boolean);
  return (text || fallback || "Action failed").slice(0, 180);
}

function commandFailure(result, fallback) {
  const detail = String(result?.stderr || result?.stdout || "")
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(Boolean);
  if (detail) return `${fallback}: ${detail}`;
  if (result && typeof result.code === "number") return `${fallback} (${result.code})`;
  return fallback;
}

function matchAgentsToWorktrees(worktrees, repoMachine, inferredMap = null) {
  const result = new Map();
  const targetMachine = repoMachine ?? null;
  const tabMachine = new Map();
  for (const space of spaces()) {
    const machine = space.machine ?? null;
    for (const tab of space.tabs ?? []) tabMachine.set(tab.id, machine);
  }
  const paneInfo = new Map();
  for (const pane of panes()) {
    paneInfo.set(pane.pane, {
      cwd: pane.cwd ?? null,
      branch: pane.branch ?? null,
      machine: tabMachine.has(pane.tab) ? tabMachine.get(pane.tab) : null,
    });
  }
  const prepared = worktrees.map(wt => ({
    path: wt.path,
    match: normalizePathForMatch(wt.path),
  }));
  const findCwdMatch = cwd => {
    if (!cwd) return null;
    const normalized = normalizePathForMatch(cwd);
    let bestPath = null;
    let bestLength = -1;
    for (const wt of prepared) {
      if (!wt.match) continue;
      const exact = normalized === wt.match;
      const inside = normalized.startsWith(wt.match.endsWith("/") ? wt.match : `${wt.match}/`);
      if ((exact || inside) && wt.match.length > bestLength) {
        bestPath = wt.path;
        bestLength = wt.match.length;
      }
    }
    return bestPath;
  };
  const agentList = agents();
  const directMatches = new Map();
  const directMatchedPaths = new Set();
  for (const agent of agentList) {
    const pane = paneInfo.get(agent.pane);
    if (!pane || pane.machine !== targetMachine) continue;
    const cwdPath = findCwdMatch(pane.cwd);
    if (cwdPath) {
      directMatches.set(agent, cwdPath);
      directMatchedPaths.add(cwdPath);
    }
  }
  const nonMainByBranch = new Map();
  let mainPath = null;
  for (const wt of worktrees) {
    if (wt.isMain) {
      if (!mainPath) mainPath = wt.path;
      continue;
    }
    if (wt.branch && !nonMainByBranch.has(wt.branch)) nonMainByBranch.set(wt.branch, wt.path);
  }
  const nonMainActive = worktrees.filter(wt => !wt.isMain && wt.hasActiveProcess === true);
  for (const agent of agentList) {
    const pane = paneInfo.get(agent.pane);
    if (!pane || pane.machine !== targetMachine) continue;
    const status = agent.status === "error" ? "blocked" : agent.status;
    if (status !== "working" && inferredMap?.has(agent.address)) inferredMap.delete(agent.address);
    let path = directMatches.get(agent) ?? null;
    if (pane.branch && (!path || path === mainPath)) {
      const branchPath = nonMainByBranch.get(pane.branch);
      if (branchPath) path = branchPath;
    }
    if (path && path === mainPath && status === "working") {
      const activeCandidate = nonMainActive.find(wt => !directMatchedPaths.has(wt.path)) ?? nonMainActive[0];
      if (activeCandidate) {
        path = activeCandidate.path;
        if (inferredMap) inferredMap.set(agent.address, path);
      } else if (inferredMap?.has(agent.address)) {
        const previous = inferredMap.get(agent.address);
        if (worktrees.some(wt => wt.path === previous)) path = previous;
      }
    }
    if (!path) continue;
    if (!result.has(path)) result.set(path, []);
    result.get(path).push({
      status,
      app: agent.app,
      title: agent.title,
      pane_name: agent.pane_name,
      tab_name: agent.tab_name || "",
      branch: pane.branch || null,
      program: agent.program || null,
      address: agent.address || "",
      since: agent.since ?? null,
      focused: Boolean(agent.focused),
    });
  }
  for (const list of result.values()) {
    list.sort((a, b) => {
      const rank = (AGENT_STATUS_ORDER[a.status] ?? 4) - (AGENT_STATUS_ORDER[b.status] ?? 4);
      if (rank !== 0) return rank;
      return String(a.program?.key || a.app || "").localeCompare(String(b.program?.key || b.app || ""));
    });
  }
  return result;
}

function worktreePriority(wt, liveAgents) {
  const list = Array.isArray(liveAgents) ? liveAgents : [];
  if (wt.isMain || wt.branch === "main" || wt.branch === "master") return 0;
  if (list.some(agent => agent.status === "blocked")) return 1;
  if (list.some(agent => agent.status === "working")) return 2;
  if (wt.dirtyCount > 0 || wt.ahead > 0) return 3;
  if (wt.isCurrent || wt.isMain || wt.current) return 4;
  return 5;
}

function liveWorktreeStatus(liveAgents) {
  return mostUrgent(liveAgents.map(agent => agent.status));
}

function liveWorktreeLabel(liveAgents) {
  if (!liveAgents.length) return "";
  const first = liveAgents[0];
  const base = first.app || first.pane_name || first.title || "agent";
  return `${base}${liveAgents.length > 1 ? ` +${liveAgents.length - 1}` : ""}`;
}

function buildLiveWorktreeNode(wt, liveAgents) {
  return {
    hash: "wt:" + wt.path,
    shortHash: "wt:" + wt.path,
    isLiveWorktree: true,
    worktree: wt,
    parents: wt.head ? [wt.head] : [],
    subject: wt.branch || wt.pausedBranch || "no branch",
    author: "",
    relDate: "",
    relShort: "",
    headBranch: null,
    localBranches: [],
    remoteBranches: [],
    tags: [],
    refs: [{ type: "worktree", label: wt.branch || wt.pausedBranch || "no branch" }],
  };
}

function injectLiveWorktreeNodes(historyCommits, worktrees, repoMachine, inferredMap = null) {
  const liveAgentsMap = matchAgentsToWorktrees(worktrees, repoMachine, inferredMap);
  const liveNodes = [];
  for (const wt of worktrees) {
    const liveAgents = liveAgentsMap.get(wt.path) ?? [];
    if ((wt.dirtyCount ?? 0) > 0 || liveAgents.length > 0 || (wt.ahead ?? 0) > 0 || wt.missing || wt.unreadable || wt.operation || (wt.unmergedCount ?? 0) > 0) {
      liveNodes.push({ node: buildLiveWorktreeNode(wt, liveAgents), liveAgents });
    }
  }
  liveNodes.sort((a, b) => {
    const diff = worktreePriority(a.node.worktree, a.liveAgents) - worktreePriority(b.node.worktree, b.liveAgents);
    return diff !== 0 ? diff : String(a.node.worktree.path).localeCompare(String(b.node.worktree.path));
  });
  return [...groupByHead(liveNodes).map(item => item.node), ...historyCommits];
}

function normalizeGithub(raw) {
  let value = String(raw || "").trim();
  if (!value) return null;
  let match = /^git@github\.com:(.+)$/i.exec(value);
  if (match) {
    value = `https://github.com/${match[1]}`;
  } else {
    match = /^(?:https?|git|ssh):\/\/(?:git@)?github\.com\/(.+)$/i.exec(value);
    if (match) value = `https://github.com/${match[1]}`;
  }
  value = value.replace(/\.git$/i, "").replace(/\/+$/, "");
  return /^https:\/\/github\.com\/[^/]+\/[^/]+$/i.test(value) ? value : null;
}

function stripRemote(token, remotes) {
  const names = remotes.length ? remotes : ["origin"];
  for (const name of names) {
    if (token.startsWith(`${name}/`)) return token.slice(name.length + 1);
  }
  return token;
}

let cacheDirReady = null;

async function ensureCacheDir(dir) {
  if (!cacheDirReady) {
    cacheDirReady = (async () => {
      if (isWindowsHost()) {
        await exec("cmd", ["/c", "if", "not", "exist", dir, "mkdir", dir], { timeout: 10000 });
      } else {
        await exec("mkdir", ["-p", dir], { timeout: 10000 });
      }
    })().catch(err => {
      cacheDirReady = null;
      throw err;
    });
  }
  await cacheDirReady;
}

async function cacheSvgFiles(entries) {
  const dir = joinHostPath(appHome(), "data", "git-graph-cache");
  const files = [];
  let dirReady = false;
  for (const entry of entries) {
    const fileName = "v9-" + hashText(entry.svg) + ".svg";
    const relPath = "data/git-graph-cache/" + fileName;
    if (!writtenSvgFiles.has(fileName)) {
      if (!dirReady) {
        await ensureCacheDir(dir);
        dirReady = true;
      }
      const absPath = joinHostPath(appHome(), "data", "git-graph-cache", fileName);
      let existing = null;
      try {
        existing = await readTextFile(absPath);
      } catch {}
      if (!existing) {
        await writeTextFile(absPath, entry.svg);
      }
      writtenSvgFiles.add(fileName);
    }
    files.push({ path: relPath, w: entry.w, h: entry.h });
  }
  return files;
}

async function rasterizeGraph(chunks, graphW) {
  return cacheSvgFiles(chunks.map(chunk => ({ svg: chunk.svg, w: graphW, h: chunk.h })));
}

export default class GitGraph extends View {
  init(_props, cx) {
    this.mode = "all";
    this.activeCwd = null;
    this.activeMachine = null;
    this.targetKey = null;
    this.repoRoot = null;
    this.repoMachine = null;
    this.branch = null;
    this.head = null;
    this.upstream = null;
    this.fingerprint = null;
    this.remotes = [];
    this.historyCommits = [];
    this.commits = [];
    this.graphKey = null;
    this.graphW = 0;
    this.graphH = 0;
    this.graphSeq = 0;
    this.liveSignature = null;
    this.loading = true;
    this.fetching = false;
    this.refreshing = false;
    this.prefetching = false;
    this.pendingPrefetch = false;
    this.lastPollAt = 0;
    this.nonGitKeys = new Set();
    this.notGitRepo = false;
    this.selectedHash = null;
    this.details = null;
    this.detailSeq = 0;
    this.baseBranch = null;
    this.worktrees = [];
    this.selectedWorktree = null;
    this.worktreeDetails = null;
    this.openWorktreePanes = new Map();
    this.worktreeTrackingReady = false;
    this.unattendedSince = new Map();
    this.pendingWorktrees = [];
    this.announcedWorktrees = new Set();
    this.handlingClosedWorktrees = new Set();
    this.actionBusy = false;
    this.actionMessage = null;
    this.actionError = null;
    this.confirmAction = null;
    this.worktreeDetailSeq = 0;
    this.worktreeSeq = 0;
    this.inferredAgentWorktree = new Map();
    this.checkSeq = 0;
    this.checkingRepo = false;
    this.pendingCheck = false;
    this.pendingCwd = null;
    this.pendingMachine = null;
    this.pendingForce = false;
    this.timer = null;
    this.prByBranch = new Map();
    this.prCache = Object.create(null);
    this.remoteCache = Object.create(null);
    this.repoCache = new Map();
    this.prLoading = null;
    this.githubUrl = null;
    this.loadedMode = null;
    this.limit = PAGE_SIZE;
    this.hasMore = false;
    this.loadingMore = false;
    this.graphChunks = [];
    this.syncStrip = null;
    this.legendOpen = false;
    this.legendRows = [];
    this.legendKey = null;
    this.legendLoading = false;
    this.scroll = checking() ? null : ScrollHandle.new();
    if (checking()) return;
    const target = activeTarget();
    this.activeCwd = target.cwd;
    this.activeMachine = target.machine;
    this.targetKey = target.cwd ? `${target.machine ?? ""}|${target.cwd}` : null;
    if (target.cwd) this.scheduleCheck(target.cwd, target.machine, false, cx);
    this.timer = cx.timer.every(TICK_MS, timerCx => {
      if (checking()) return;
      const current = activeTarget();
      if (!current.cwd) return;
      const currentKey = `${current.machine ?? ""}|${current.cwd}`;
      if (!this.nonGitKeys.has(this.targetKey) && !this.checkingRepo) {
        this.checkClosedWorktrees(timerCx);
      }
      if (currentKey !== this.targetKey) {
        timerCx.notify();
        return;
      }
      this.checkScrollEnd(timerCx);
      if (this.nonGitKeys.has(currentKey) || this.loadingMore || this.checkingRepo) return;
      const liveAgentsMap = matchAgentsToWorktrees(this.worktrees, this.repoMachine, this.inferredAgentWorktree);
      let hasActiveAgent = false;
      for (const list of liveAgentsMap.values()) {
        if (list.some(agent => agent.status === "working" || agent.status === "blocked")) {
          hasActiveAgent = true;
          break;
        }
      }
      const interval = hasActiveAgent ? ACTIVE_POLL_MS : IDLE_POLL_MS;
      if (Date.now() - this.lastPollAt >= interval) {
        this.activeCwd = current.cwd;
        this.activeMachine = current.machine;
        this.scheduleCheck(current.cwd, current.machine, false, timerCx);
      }
    });
  }

  close() {
    if (this.timer) {
      this.timer.cancel();
      this.timer = null;
    }
    if (this.scroll) {
      this.scroll.release();
      this.scroll = null;
    }
  }

  clearRepo() {
    this.repoRoot = null;
    this.repoMachine = null;
    this.branch = null;
    this.head = null;
    this.upstream = null;
    this.fingerprint = null;
    this.remotes = [];
    this.historyCommits = [];
    this.commits = [];
    this.graphKey = null;
    this.graphW = 0;
    this.graphH = 0;
    this.syncStrip = null;
    this.graphSeq++;
    this.liveSignature = null;
    this.graphChunks = [];
    this.limit = PAGE_SIZE;
    this.hasMore = false;
    this.loadingMore = false;
    this.prefetching = false;
    this.pendingPrefetch = false;
    this.selectedHash = null;
    this.details = null;
    this.baseBranch = null;
    this.worktrees = [];
    this.selectedWorktree = null;
    this.worktreeDetails = null;
    this.openWorktreePanes.clear();
    this.worktreeTrackingReady = false;
    this.pendingWorktrees = [];
    this.actionBusy = false;
    this.actionMessage = null;
    this.actionError = null;
    this.confirmAction = null;
    this.worktreeSeq++;
    this.worktreeDetailSeq++;
    this.inferredAgentWorktree = new Map();
    this.loading = false;
    this.prByBranch = new Map();
    this.githubUrl = null;
  }

  checkClosedWorktrees(cx) {
    if (!this.repoRoot || !this.worktrees.length) return;
    this.checkOrphanWorktrees(cx);
    const nonMain = this.worktrees.filter(wt => !wt.isMain && !wt.isPrimary);
    const mainRoot = primaryRoot(this.worktrees, this.repoRoot);
    const currentOpen = new Map();
    if (nonMain.length) {
      const tabMachine = new Map();
      for (const space of spaces()) {
        const machine = space.machine ?? null;
        for (const tab of space.tabs ?? []) tabMachine.set(tab.id, machine);
      }
      const prepared = nonMain
        .map(wt => ({ wt, match: normalizePathForMatch(wt.path) }))
        .filter(item => item.match);
      for (const pane of panes()) {
        if (!pane.cwd) continue;
        const paneMachine = tabMachine.has(pane.tab) ? tabMachine.get(pane.tab) : null;
        if ((paneMachine ?? null) !== (this.repoMachine ?? null)) continue;
        const normalized = normalizePathForMatch(pane.cwd);
        let best = null;
        let bestLength = -1;
        for (const item of prepared) {
          const exact = normalized === item.match;
          const inside = normalized.startsWith(item.match.endsWith("/") ? item.match : `${item.match}/`);
          if ((exact || inside) && item.match.length > bestLength) {
            best = item.wt;
            bestLength = item.match.length;
          }
        }
        if (!best) continue;
        const normPath = normalizePathForMatch(best.path);
        if (!currentOpen.has(normPath)) {
          currentOpen.set(normPath, {
            path: best.path,
            branch: best.branch || null,
            repoRoot: mainRoot,
            machine: this.repoMachine ?? null,
            baseBranch: this.baseBranch || null,
          });
        }
      }
    }
    if (!this.worktreeTrackingReady) {
      this.openWorktreePanes = currentOpen;
      this.worktreeTrackingReady = true;
      return;
    }
    const repoNorm = normalizePathForMatch(mainRoot);
    const repoMachine = this.repoMachine ?? null;
    for (const [normPath, entry] of this.openWorktreePanes) {
      if (currentOpen.has(normPath)) continue;
      if (entry?.repoRoot && normalizePathForMatch(entry.repoRoot) !== repoNorm) continue;
      if ((entry?.machine ?? null) !== repoMachine) continue;
      if (this.handlingClosedWorktrees.has(normPath) || this.actionBusy) continue;
      if (!this.worktrees.some(wt => !wt.isMain && !wt.isPrimary && normalizePathForMatch(wt.path) === normPath)) continue;
      this.handlingClosedWorktrees.add(normPath);
      this.handleClosedWorktree(entry, cx);
    }
    const nextOpen = new Map();
    for (const [normPath, entry] of this.openWorktreePanes) {
      if (entry?.repoRoot && normalizePathForMatch(entry.repoRoot) !== repoNorm) {
        nextOpen.set(normPath, entry);
      }
    }
    for (const [normPath, entry] of currentOpen) nextOpen.set(normPath, entry);
    this.openWorktreePanes = nextOpen;
  }

  checkOrphanWorktrees(cx) {
    if (!this.repoRoot || !this.worktrees.length) return;
    const root = primaryRoot(this.worktrees, this.repoRoot);
    const machine = this.repoMachine ?? null;
    const scope = `${machine ?? ""}|${normalizePathForMatch(root)}`;
    const liveAgentsMap = matchAgentsToWorktrees(this.worktrees, machine, this.inferredAgentWorktree);
    const tabMachine = new Map();
    for (const space of spaces()) {
      for (const tab of space.tabs ?? []) tabMachine.set(tab.id, space.machine ?? null);
    }
    const localPanes = panes().filter(pane => pane.cwd && (tabMachine.get(pane.tab) ?? null) === machine);
    const mainPanes = new Set(localPanes.filter(pane => isInside(pane.cwd, root)).map(pane => pane.pane));
    const linked = this.worktrees.filter(wt => !wt.isPrimary);
    const triage = triageWorktrees({
      worktrees: linked.filter(wt => !this.handlingClosedWorktrees.has(normalizePathForMatch(wt.path))),
      paneCwds: localPanes.map(pane => pane.cwd),
      liveAgentPaths: new Set(linked.filter(wt => liveAgentsMap.get(wt.path)?.length).map(wt => wt.path)),
      mainAgents: agents().filter(agent => mainPanes.has(agent.pane)).map(agent => agent.status === "error" ? "idle" : agent.status),
      since: this.unattendedSince,
      scope,
      now: Date.now(),
    });
    this.unattendedSince = triage.since;
    const signature = list => list.map(wt => `${wt.path}:${wt.dirtyCount}:${wt.ahead}`).join("|");
    const changed = signature(triage.pending) !== signature(this.pendingWorktrees);
    this.pendingWorktrees = triage.pending;
    for (const wt of triage.pending) {
      const key = `${scope}|${normalizePathForMatch(wt.path)}`;
      if (this.announcedWorktrees.has(key)) continue;
      this.announcedWorktrees.add(key);
      notify({ title: `${this.worktreeLabel(wt)} has unfinished work`, body: "Review it in Git graph", level: "warning" });
    }
    if (triage.removable.length && !this.actionBusy) {
      const wt = triage.removable[0];
      this.unattendedSince.delete(`${scope}|${normalizePathForMatch(wt.path)}`);
      this.removeOrphanWorktree(wt, root, cx);
    }
    if (changed) cx.notify();
  }

  openWorktreeReview(wt) {
    openOverlay({
      mod: "worktree-close",
      kind: "dialog",
      width: 390,
      height: 320,
      props: {
        repoRoot: primaryRoot(this.worktrees, this.repoRoot),
        machine: this.repoMachine ?? null,
        path: wt.path,
        branch: wt.branch || wt.pausedBranch || "",
        detached: !wt.branch,
        operation: wt.operation ?? null,
        dirtyCount: wt.dirtyCount,
        ahead: wt.ahead,
        space: spaces().find(space => space.active)?.id ?? null,
      },
    });
  }

  renderPendingWorktrees(t) {
    if (!this.pendingWorktrees.length) return div();
    return v_flex()
      .id("gg-pending-worktrees")
      .flex_none()
      .w_full()
      .border_b_1()
      .border_color(t.border)
      .children(this.pendingWorktrees.map(wt =>
        h_flex()
          .id(`gg-pending-${hashText(wt.path)}`)
          .h(28)
          .px(10)
          .gap(8)
          .items_center()
          .cursor_pointer()
          .hover(element => element.bg(t.hover))
          .tooltip("Resume, merge, keep or discard")
          .on_click(() => this.openWorktreeReview(wt))
          .child(div().flex_1().min_w_0().truncate().text_xs().text_color(t.foreground).child(`${this.worktreeLabel(wt)} has unfinished work`))
          .child(div().flex_shrink_0().text_xs().text_color("#f59e0b").child("Review")),
      ));
  }

  removeOrphanWorktree(wt, mainRoot, cx) {
    const normPath = normalizePathForMatch(wt.path);
    const machine = this.repoMachine ?? null;
    const baseBranch = this.baseBranch || null;
    this.handlingClosedWorktrees.add(normPath);
    cx.spawn(async asyncCx => {
      try {
        const { ok } = await this.removeWorktreeAndBranch(wt, mainRoot, machine, false);
        if (!ok || !this.repoRoot) return;
        const currentMainRoot = primaryRoot(this.worktrees, this.repoRoot);
        if (!currentMainRoot || normalizePathForMatch(currentMainRoot) !== normalizePathForMatch(mainRoot)) return;
        await this.loadWorktrees(mainRoot, machine, baseBranch, asyncCx);
      } finally {
        this.handlingClosedWorktrees.delete(normPath);
        asyncCx.notify();
      }
    });
  }

  async resolveMainRoot(repoRoot, machine) {
    const known = primaryRoot(this.worktrees, null);
    if (known) return known;
    if (!repoRoot) return repoRoot;
    try {
      const result = await exec("git", ["worktree", "list", "--porcelain"], execOpts(repoRoot, machine, 10000));
      if (result && result.code === 0) {
        const block = normalizeNewlines(result.stdout).split(/\n\s*\n/)[0] || "";
        const line = block.split("\n").map(item => item.trim()).find(item => item.startsWith("worktree "));
        if (line) return line.slice(9).trim();
      }
    } catch {}
    return repoRoot;
  }

  async findUnsavedIgnored(path, mainRoot, machine) {
    const git = async (cwd, args) => {
      try {
        const result = await exec("git", args, execOpts(cwd, machine, 10000));
        return result && result.code === 0 ? String(result.stdout || "") : null;
      } catch {
        return null;
      }
    };
    return unsavedIgnored(git, path, mainRoot);
  }

  announceKeptWorktree(wt, kept, machine) {
    const key = `ignored|${machine ?? ""}|${normalizePathForMatch(wt.path)}`;
    if (this.announcedWorktrees.has(key)) return;
    this.announcedWorktrees.add(key);
    const more = kept.length > 3 ? ` and ${kept.length - 3} more` : "";
    notify({
      title: `${this.worktreeLabel(wt)} was kept`,
      body: `Not saved anywhere else: ${kept.slice(0, 3).join(", ")}${more}`,
      level: "warning",
    });
  }

  async removeWorktreeAndBranch(wt, mainRoot, machine, force) {
    const branch = wt?.branch || null;
    const path = wt?.path;
    const cwd = mainRoot || this.repoRoot;
    let failure = null;
    if (!force) {
      const kept = await this.findUnsavedIgnored(path, cwd, machine);
      if (kept.length) {
        this.announceKeptWorktree(wt, kept, machine);
        return { ok: false, failure: null };
      }
    }
    if (branch) {
      try {
        const wtArgs = force ? ["remove", "--force", "-D", branch] : ["remove", branch];
        const wtResult = await execTool("wt", wtArgs, execOpts(cwd, machine, 30000));
        if (wtResult && wtResult.code === 0) return { ok: true, failure: null };
        failure = wtResult;
      } catch (error) {
        failure = error;
      }
    }
    const gitArgs = force ? ["worktree", "remove", "--force", path] : ["worktree", "remove", path];
    let removeResult = null;
    try {
      removeResult = await exec("git", gitArgs, execOpts(cwd, machine, 30000));
    } catch (error) {
      failure = failure || error;
    }
    if (branch) {
      const branchArgs = force ? ["branch", "-D", branch] : ["branch", "-d", branch];
      try {
        await exec("git", branchArgs, execOpts(cwd, machine, 30000));
      } catch {}
    }
    if (removeResult && removeResult.code === 0) return { ok: true, failure: null };
    return { ok: false, failure: removeResult || failure };
  }

  handleClosedWorktree(entry, cx) {
    const normPath = normalizePathForMatch(entry.path);
    cx.spawn(async asyncCx => {
      try {
        let dirtyCount = 0;
        try {
          const statusResult = await exec("git", ["status", "--porcelain=v1"], execOpts(entry.path, entry.machine, 8000));
          if (!statusResult || statusResult.code !== 0) return;
          dirtyCount = parsePorcelainStatus(statusResult.stdout).length;
        } catch {
          return;
        }
        const base = entry.baseBranch || this.baseBranch || "main";
        const paused = await readPausedOperation(entry.path, entry.machine);
        if (!paused.known) return;
        let ahead = 0;
        try {
          const branchResult = await exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], execOpts(entry.path, entry.machine, 8000));
          if (!branchResult || branchResult.code !== 0) return;
          const currentBranch = normalizeNewlines(branchResult.stdout).trim();
          if (currentBranch !== (entry.branch || "HEAD")) return;
          const countResult = await exec("git", ["rev-list", "--count", `${base}..HEAD`], execOpts(entry.path, entry.machine, 8000));
          if (!countResult || countResult.code !== 0) return;
          ahead = Number(normalizeNewlines(countResult.stdout).trim()) || 0;
        } catch {
          return;
        }
        const stillOpen = panes().some(pane => {
          if (!pane.cwd) return false;
          const cwdNorm = normalizePathForMatch(pane.cwd);
          return cwdNorm === normPath || cwdNorm.startsWith(`${normPath}/`);
        });
        if (stillOpen) return;
        if (!hasUnfinishedWork({ dirtyCount, ahead, operation: paused.operation })) {
          const mainRoot = primaryRoot(this.worktrees, entry.repoRoot);
          const { ok } = await this.removeWorktreeAndBranch({ path: entry.path, branch: entry.branch || null }, mainRoot, entry.machine, false);
          const currentMainRoot = primaryRoot(this.worktrees, this.repoRoot);
          if (ok && this.repoRoot && currentMainRoot && normalizePathForMatch(currentMainRoot) === normalizePathForMatch(entry.repoRoot) && (this.repoMachine ?? null) === (entry.machine ?? null)) {
            await this.loadWorktrees(entry.repoRoot, entry.machine, this.baseBranch || base, asyncCx);
          }
        } else {
          const activeSpaceId = spaces().find(space => space.active)?.id;
          openOverlay({
            mod: "worktree-close",
            kind: "dialog",
            width: 390,
            height: 320,
            props: {
              repoRoot: entry.repoRoot,
              machine: entry.machine ?? null,
              path: entry.path,
              branch: entry.branch || paused.branch || "",
              detached: !entry.branch,
              operation: paused.operation,
              dirtyCount,
              ahead,
              space: activeSpaceId ?? null,
            },
          });
        }
      } finally {
        this.handlingClosedWorktrees.delete(normPath);
        asyncCx.notify();
      }
    });
  }

  resumeWorktree(wt) {
    const activeSpaceId = spaces().find(space => space.active)?.id;
    run("tab.new", {
      name: wt.branch || "worktree",
      ...(activeSpaceId ? { space: activeSpaceId } : {}),
      folder: wt.path,
      focus: true,
    });
  }

  scheduleCheck(cwd, machine, force, cx) {
    if (checking() || !cwd) return;
    this.pendingCwd = cwd;
    this.pendingMachine = machine ?? null;
    this.pendingForce = this.pendingForce || Boolean(force);
    this.pendingCheck = true;
    if (this.checkingRepo) return;
    this.drainCheck(cx);
  }

  drainCheck(cx) {
    if (checking() || this.checkingRepo) return;
    const cwd = this.pendingCwd;
    const machine = this.pendingMachine ?? null;
    if (!cwd) {
      this.pendingCheck = false;
      return;
    }
    const force = this.pendingForce;
    this.pendingForce = false;
    this.pendingCheck = false;
    this.checkingRepo = true;
    cx.spawn(async asyncCx => {
      try {
        await this.runCheck(cwd, machine, force, asyncCx);
      } catch {
        if (this.pendingCwd === cwd) {
          this.loading = false;
        }
        this.loadingMore = false;
        this.refreshing = false;
        this.pendingPrefetch = false;
      } finally {
        this.checkingRepo = false;
        if (this.pendingCheck) {
          this.drainCheck(asyncCx);
        } else if (this.pendingPrefetch) {
          this.pendingPrefetch = false;
          this.loadMore(asyncCx, true);
        }
        asyncCx.notify();
      }
    });
  }

  refreshSelectedWorktree(worktrees, cx) {
    if (!this.selectedWorktree) return;
    const selected = worktrees.find(wt => wt.path === this.selectedWorktree);
    if (!selected) {
      this.selectedWorktree = null;
      this.worktreeDetails = null;
      this.confirmAction = null;
      this.worktreeDetailSeq++;
      return;
    }
    this.loadWorktreeDetails(selected, cx);
  }

  async fetchWorktreesData(parsedWorktrees, repoRoot, targetMachine, baseBranch) {
    const rootMatch = normalizePathForMatch(repoRoot);
    const sliced = parsedWorktrees.slice(0, 20);
    const mainOf = wt => Boolean(
      wt.branch && (
        wt.branch === "main" ||
        wt.branch === "master" ||
        (baseBranch && (wt.branch === baseBranch || wt.branch === baseBranch.replace(/^origin\//, "")))
      ),
    );
    let psLines = [];
    if (sliced.some(wt => !mainOf(wt)) && (targetMachine || !isWindowsHost())) {
      try {
        const psResult = await exec("ps", ["-eo", "args"], execOpts(repoRoot, targetMachine, 3000));
        if (psResult && psResult.code === 0) {
          psLines = normalizeNewlines(psResult.stdout).split("\n").filter(Boolean);
        }
      } catch {}
    }
    const trackingPromise = (async () => {
      try {
        const result = await exec("git", ["for-each-ref", "--format=%(refname:short)%09%(upstream:short)%09%(upstream:track)", "refs/heads"], execOpts(repoRoot, targetMachine, 10000));
        if (result && result.code === 0) return parseTracking(result.stdout);
      } catch {}
      return new Map();
    })();
    const remoteRefsPromise = (async () => {
      try {
        const result = await exec("git", ["for-each-ref", "--format=%(refname:short)%09%(objectname)", "refs/remotes"], execOpts(repoRoot, targetMachine, 8000));
        if (result && result.code === 0) return parseRemoteRefs(result.stdout);
      } catch {}
      return new Map();
    })();
    const stashPromise = (async () => {
      try {
        const result = await exec("git", ["stash", "list", "--format=%gs"], execOpts(repoRoot, targetMachine, 8000));
        if (result && result.code === 0) return normalizeNewlines(result.stdout).split("\n").map(line => line.trim()).filter(Boolean);
      } catch {}
      return [];
    })();
    const localOnlyPromise = (async () => {
      try {
        if (!(await remoteRefsPromise).size) return new Set();
        const result = await exec("git", ["rev-list", "--branches", "--not", "--remotes"], execOpts(repoRoot, targetMachine, 10000));
        if (result && result.code === 0) return parseHashes(result.stdout);
      } catch {}
      return new Set();
    })();
    const baseTreePromise = baseBranch
      ? (async () => {
          try {
            const result = await exec("git", ["rev-parse", `${baseBranch}^{tree}`], execOpts(repoRoot, targetMachine, 8000));
            if (result && result.code === 0) {
              return normalizeNewlines(result.stdout).trim().split("\n")[0] || null;
            }
          } catch {}
          return null;
        })()
      : Promise.resolve(null);
    const enriched = await Promise.all(sliced.map(async wt => {
      const isMain = mainOf(wt);
      const ref = wt.branch || wt.head;
      const statusPromise = wt.missing
        ? Promise.resolve({ dirtyFiles: [], dirtyCount: 0, statusOk: false })
        : (async () => {
            try {
              const statusResult = await exec("git", ["status", "--porcelain=v1"], execOpts(wt.path, targetMachine, 10000));
              if (statusResult && statusResult.code === 0) {
                const dirtyFiles = parsePorcelainStatus(statusResult.stdout);
                return { dirtyFiles, dirtyCount: dirtyFiles.length, statusOk: true };
              }
            } catch {}
            return { dirtyFiles: [], dirtyCount: 0, statusOk: false };
          })();
      const countsPromise = baseBranch && (wt.branch ? wt.branch !== baseBranch : Boolean(wt.head))
        ? (async () => {
            try {
              const countResult = await exec("git", ["rev-list", "--left-right", "--count", `${baseBranch}...${ref}`], execOpts(repoRoot, targetMachine, 10000));
              if (countResult && countResult.code === 0) return { ...parseAheadBehind(countResult.stdout), countOk: true };
            } catch {}
            return { behind: 0, ahead: 0, countOk: false };
          })()
        : Promise.resolve({ behind: 0, ahead: 0, countOk: false });
      const mergePromise = !isMain && baseBranch && ref
        ? (async () => {
            const counts = await countsPromise;
            if (counts.ahead === 0) {
              const status = await statusPromise;
              return { mergeState: (status?.dirtyCount ?? 0) > 0 ? "clean" : null, contentInMain: false };
            }
            try {
              const result = await exec("git", ["merge-tree", "--write-tree", baseBranch, ref], execOpts(repoRoot, targetMachine, 8000));
              const unrelated = Boolean(result && result.code !== 0 && /unrelated histories/i.test(result.stderr || ""));
              const mergeState = result?.code === 0 ? "clean" : result?.code === 1 || unrelated ? "conflict" : null;
              let contentInMain = false;
              if (result && result.code === 0) {
                const tree = normalizeNewlines(result.stdout).split("\n")[0]?.trim() || "";
                const baseTree = await baseTreePromise;
                if (tree && baseTree && tree === baseTree) contentInMain = true;
              }
              return { mergeState, contentInMain, unrelated };
            } catch {
              return { mergeState: null, contentInMain: false };
            }
          })()
        : Promise.resolve({ mergeState: null, contentInMain: false });
      const operationPromise = wt.missing
        ? Promise.resolve({ operation: null, branch: null, known: false })
        : readPausedOperation(wt.path, targetMachine);
      const loosePromise = wt.detached && !wt.missing
        ? (async () => {
            try {
              const result = await exec("git", ["rev-list", "--count", wt.head, "--not", "--branches", "--tags", "--remotes"], execOpts(repoRoot, targetMachine, 8000));
              return result && result.code === 0 ? Number(result.stdout.trim()) || 0 : 0;
            } catch {
              return 0;
            }
          })()
        : Promise.resolve(0);
      const diffPromise = !isMain && baseBranch && ref
        ? (async () => {
            try {
              const result = await exec("git", ["diff", "--name-only", `${baseBranch}...${ref}`], execOpts(repoRoot, targetMachine, 8000));
              if (!result || result.code !== 0) return [];
              return normalizeNewlines(result.stdout).split("\n").map(line => line.trim()).filter(Boolean);
            } catch {
              return [];
            }
          })()
        : Promise.resolve([]);
      const [status, counts, { mergeState, contentInMain, unrelated }, paused, looseCount, diffFiles] = await Promise.all([
        statusPromise,
        countsPromise,
        mergePromise,
        operationPromise,
        loosePromise,
        diffPromise,
      ]);
      const { dirtyFiles, dirtyCount, statusOk } = status;
      const untouched = statusOk && dirtyCount === 0 && paused.known && !paused.operation;
      const replacedBy = !isMain && wt.branch && untouched && !contentInMain && counts.ahead > 0 && counts.behind > 0
        ? await findReplacement(ref, baseBranch, repoRoot, targetMachine)
        : null;
      const unmergedCount = countUnmerged(dirtyFiles);
      const touchedFiles = [...new Set([...diffFiles, ...dirtyFiles.map(file => file.path).filter(Boolean)])];
      const isCurrent = normalizePathForMatch(wt.path) === rootMatch;
      let hasActiveProcess = false;
      if (!isMain && psLines.length) {
        const normalized = normalizePathForMatch(wt.path);
        const parts = normalized.split("/").filter(Boolean);
        const basenameMarker = parts.length >= 2 ? `/${parts[parts.length - 2]}/${parts[parts.length - 1]}` : parts.length ? `/${parts[0]}` : "";
        const markers = [normalized, basenameMarker].filter(Boolean);
        hasActiveProcess = psLines.some(line => markers.some(marker => line.includes(marker)));
      }
      return {
        ...wt,
        dirtyFiles,
        dirtyCount,
        behind: counts.behind,
        ahead: counts.ahead,
        mergeState,
        contentInMain,
        replacedBy,
        unrelated: Boolean(unrelated),
        operation: paused.operation,
        pausedBranch: paused.branch,
        looseCount: paused.operation ? 0 : looseCount,
        unreadable: !wt.missing && !statusOk,
        unmergedCount,
        touchedFiles,
        hasActiveProcess,
        statusKnown: statusOk && counts.countOk === true && paused.known,
        current: isCurrent,
        isCurrent,
        isMain,
      };
    }));
    const tracking = await trackingPromise;
    const remoteRefs = await remoteRefsPromise;
    const baseName = remoteRefs.has(baseBranch) ? baseBranch.slice(baseBranch.indexOf("/") + 1) : baseBranch || "";
    const untracked = [...new Set([baseName, ...enriched.map(wt => wt.branch)])].filter(branch => branch && !tracking.has(branch));
    await Promise.all(untracked.map(async branch => {
      const name = sameNameRemote(branch, remoteRefs);
      if (!name) return;
      try {
        const result = await exec("git", ["rev-list", "--left-right", "--count", `${name}...refs/heads/${branch}`], execOpts(repoRoot, targetMachine, 8000));
        if (result && result.code === 0) tracking.set(branch, { name, ...parseAheadBehind(result.stdout), gone: false });
      } catch {}
    }));
    for (const wt of enriched) {
      const track = wt.branch ? tracking.get(wt.branch) : null;
      wt.remote = track ? { ...track, tip: remoteRefs.get(track.name) ?? null } : null;
    }
    if (enriched.length) {
      const track = tracking.get(baseName);
      enriched[0].repoSync = {
        localOnly: await localOnlyPromise,
        stashes: await stashPromise,
        branch: baseName,
        remote: track ? { ...track, tip: remoteRefs.get(track.name) ?? null } : null,
      };
    }
    const pairs = overlapPairs(enriched);
    const treeCache = new Map();
    const runGit = async args => {
      try {
        return await exec("git", args, execOpts(repoRoot, targetMachine, 8000));
      } catch {
        return null;
      }
    };
    const treeOf = async ref => {
      if (!treeCache.has(ref)) {
        const result = await runGit(["rev-parse", `${ref}^{tree}`]);
        let tree = null;
        if (result && result.code === 0) {
          tree = normalizeNewlines(result.stdout).trim().split("\n")[0] || null;
        }
        treeCache.set(ref, tree);
      }
      return treeCache.get(ref);
    };
    const checks = await Promise.all(pairs.map(async pair => {
      const wtA = enriched.find(wt => wt.path === pair.a);
      const wtB = enriched.find(wt => wt.path === pair.b);
      if (!wtA || !wtB) return { aPath: pair.a, bPath: pair.b, inside: null, conflict: false };
      const refA = wtA.branch || wtA.head;
      const refB = wtB.branch || wtB.head;
      const [aInB, bInA] = await Promise.all([
        runGit(["merge-base", "--is-ancestor", refA, refB]),
        runGit(["merge-base", "--is-ancestor", refB, refA]),
      ]);
      let inside = null;
      if (aInB && aInB.code === 0) inside = "a";
      else if (bInA && bInA.code === 0) inside = "b";
      let conflict = false;
      if (!inside) {
        const result = await runGit(["merge-tree", "--write-tree", refA, refB]);
        if (result && result.code === 0) {
          const tree = normalizeNewlines(result.stdout).split("\n")[0]?.trim() || "";
          if (tree) {
            const [treeA, treeB] = await Promise.all([treeOf(refA), treeOf(refB)]);
            if (treeB && tree === treeB) inside = "a";
            else if (treeA && tree === treeA) inside = "b";
          }
        }
        conflict = Boolean(result && result.code === 1);
      }
      return { aPath: pair.a, bPath: pair.b, inside, conflict };
    }));
    const relations = relate(enriched, checks);
    const mainPath = enriched.find(wt => wt.isMain)?.path ?? null;
    for (const wt of enriched) {
      const relation = relations.get(wt.path) ?? { sameAs: [], insideOf: null, clashes: [] };
      wt.relation = relation;
      const clashes = relation.clashes.filter(clash => clash.path !== mainPath);
      wt.overlapFiles = [...new Set(clashes.flatMap(clash => clash.files))].sort((a, b) => a.localeCompare(b));
    }
    for (const wt of enriched) delete wt.touchedFiles;
    return enriched;
  }

  async runCheck(cwd, machine, force, cx) {
    const seq = ++this.checkSeq;
    const targetMachine = machine ?? null;
    const targetKey = this.targetKey || `${targetMachine}|${cwd}`;
    this.activeCwd = cwd;
    this.activeMachine = targetMachine;
    this.pendingPrefetch = false;
    const currentRepoLoaded = () => {
      if (!this.repoRoot || !this.historyCommits.length || this.repoMachine !== targetMachine) return false;
      const cwdNorm = normalizePathForMatch(cwd);
      const rootNorm = normalizePathForMatch(this.repoRoot);
      return cwdNorm === rootNorm || cwdNorm.startsWith(rootNorm.endsWith("/") ? rootNorm : `${rootNorm}/`);
    };
    const preserveOnError = () => {
      this.refreshing = false;
      this.loading = false;
      this.lastPollAt = Date.now();
      cx.notify();
    };
    const markNonGit = () => {
      this.nonGitKeys.add(targetKey);
      this.clearRepo();
      this.notGitRepo = true;
      this.loading = false;
      this.refreshing = false;
      this.prefetching = false;
      cx.notify();
    };
    if (!this.historyCommits.length && !this.refreshing && !this.notGitRepo) {
      this.loading = true;
      cx.notify();
    }
    let parsed = null;
    let parsedWorktrees = [];
    try {
      const results = await Promise.all([
        exec("git", ["rev-parse", "--show-toplevel"], execOpts(cwd, targetMachine, 15000)),
        exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], execOpts(cwd, targetMachine, 15000)),
        exec("git", ["rev-parse", "HEAD"], execOpts(cwd, targetMachine, 15000)),
        exec("git", ["show-ref"], execOpts(cwd, targetMachine, 15000)),
        exec("git", ["remote"], execOpts(cwd, targetMachine, 15000)),
        exec("git", ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"], execOpts(cwd, targetMachine, 15000)).catch(() => null),
        exec("git", ["config", "--get", "worktrunk.default-branch"], execOpts(cwd, targetMachine, 15000)).catch(() => null),
        exec("git", ["worktree", "list", "--porcelain"], execOpts(cwd, targetMachine, 15000)),
        exec("git", ["rev-parse", "--abbrev-ref", "@{upstream}"], execOpts(cwd, targetMachine, 15000)).catch(() => null),
        exec("git", ["rev-parse", "@{upstream}"], execOpts(cwd, targetMachine, 15000)).catch(() => null),
        exec("git", ["rev-list", "--left-right", "--count", "@{upstream}...HEAD"], execOpts(cwd, targetMachine, 15000)).catch(() => null),
      ]);
      if (seq !== this.checkSeq) return;
      const [rootResult, branchResult, headResult, refsResult, remotesResult, defaultResult, configuredResult, worktreeResult, upstreamNameResult, upstreamHashResult, upstreamCountResult] = results;
      if (rootResult == null) {
        if (currentRepoLoaded()) {
          preserveOnError();
          return;
        }
        markNonGit();
        return;
      }
      const read = result => result && result.code === 0 ? normalizeNewlines(result.stdout) : "";
      const root = read(rootResult).trim();
      if (!root) {
        if (rootResult.code !== 0 || !currentRepoLoaded()) {
          markNonGit();
        } else {
          preserveOnError();
        }
        return;
      }
      const upstreamName = read(upstreamNameResult).trim();
      const upstreamHash = read(upstreamHashResult).trim();
      let upstream = null;
      if (upstreamName && upstreamHash) {
        const counts = upstreamCountResult && upstreamCountResult.code === 0
          ? parseAheadBehind(upstreamCountResult.stdout)
          : { ahead: 0, behind: 0 };
        upstream = { name: upstreamName, hash: upstreamHash, ahead: counts.ahead, behind: counts.behind };
      }
      parsed = {
        root,
        branch: read(branchResult).trim(),
        head: read(headResult).trim(),
        refs: read(refsResult),
        remoteDefault: read(defaultResult).trim(),
        configured: read(configuredResult).trim(),
        remotes: read(remotesResult).split(/\s+/).filter(Boolean),
        upstream,
      };
      parsedWorktrees = parseWorktrees(read(worktreeResult));
      this.nonGitKeys.delete(targetKey);
      this.notGitRepo = false;
    } catch {
      if (seq !== this.checkSeq) return;
      if (currentRepoLoaded()) {
        preserveOnError();
        return;
      }
      markNonGit();
      return;
    }
    if (seq !== this.checkSeq) return;
    const baseBranch = detectBaseBranch({ refs: parsed.refs, configured: parsed.configured, remoteDefault: parsed.remoteDefault, primaryBranch: parsedWorktrees.find(wt => wt.isPrimary)?.branch, currentBranch: parsed.branch });
    const rootChanged = this.repoRoot !== parsed.root || this.repoMachine !== targetMachine;
    const modeChanged = this.loadedMode !== this.mode;
    const limit = rootChanged || modeChanged ? PAGE_SIZE : Math.max(this.limit, this.historyCommits.length, PAGE_SIZE);
    const upstreamKey = parsed.upstream
      ? `${parsed.upstream.name}:${parsed.upstream.hash}:${parsed.upstream.ahead}:${parsed.upstream.behind}`
      : "";
    const fingerprint = `${targetMachine ?? ""}|${parsed.branch}|${parsed.head}|${parsed.refs}|${parsed.remotes.join(",")}|${upstreamKey}|${limit}`;
    const same = !rootChanged && !modeChanged && this.fingerprint === fingerprint;
    if (!force && same) {
      const updatedWorktrees = await this.fetchWorktreesData(parsedWorktrees, parsed.root, targetMachine, baseBranch);
      if (seq !== this.checkSeq) return;
      const previousSignature = this.liveSignature;
      this.branch = parsed.branch;
      this.head = parsed.head;
      this.baseBranch = baseBranch;
      this.remotes = parsed.remotes;
      this.upstream = parsed.upstream;
      this.worktrees = updatedWorktrees;
      const liveAgentsMap = matchAgentsToWorktrees(updatedWorktrees, targetMachine, this.inferredAgentWorktree);
      const nextSignature = this.liveSignatureFor(liveAgentsMap);
      if (nextSignature !== previousSignature) {
        this.liveSignature = nextSignature;
        await this.rebuildLayout("", cx);
        if (seq !== this.checkSeq) return;
      }
      this.refreshSelectedWorktree(updatedWorktrees, cx);
      this.refreshing = false;
      this.lastPollAt = Date.now();
      this.saveRepoCache(cwd, targetMachine);
      cx.notify();
      return;
    }
    const args = this.mode === "all"
      ? ["log", "--branches", "--tags", "--remotes", "--date-order", "-n", String(limit + 1), "--pretty=format:%H%x1f%P%x1f%D%x1f%s%x1f%an%x1f%cr%x1e"]
      : ["log", "--topo-order", "-n", String(limit + 1), "--pretty=format:%H%x1f%P%x1f%D%x1f%s%x1f%an%x1f%cr%x1e"];
    const logPromise = exec("git", args, execOpts(parsed.root, targetMachine, 30000)).catch(() => null);
    const worktreesPromise = this.fetchWorktreesData(parsedWorktrees, parsed.root, targetMachine, baseBranch);
    const [log, updatedWorktrees] = await Promise.all([logPromise, worktreesPromise]);
    if (seq !== this.checkSeq) return;
    const logFailed = !log || log.code !== 0;
    if (logFailed && !rootChanged && !modeChanged && this.historyCommits.length > 0) {
      const previousSignature = this.liveSignature;
      this.worktrees = updatedWorktrees;
      this.baseBranch = baseBranch;
      this.branch = parsed.branch;
      this.head = parsed.head;
      this.remotes = parsed.remotes;
      this.upstream = parsed.upstream;
      const liveAgentsMap = matchAgentsToWorktrees(updatedWorktrees, targetMachine, this.inferredAgentWorktree);
      const nextSignature = this.liveSignatureFor(liveAgentsMap);
      if (nextSignature !== previousSignature) {
        this.liveSignature = nextSignature;
        await this.rebuildLayout("", cx);
        if (seq !== this.checkSeq) return;
      }
      this.refreshSelectedWorktree(updatedWorktrees, cx);
      this.refreshing = false;
      this.loading = false;
      this.lastPollAt = Date.now();
      this.saveRepoCache(cwd, targetMachine);
      cx.notify();
      return;
    }
    const parsedCommits = log && log.code === 0 ? parseCommitLog(log.stdout, parsed.remotes) : [];
    const hasMore = parsedCommits.length > limit;
    const freshCommits = hasMore ? parsedCommits.slice(0, limit) : parsedCommits;
    const keepLonger = grewWhileLoading({
      sameView: !rootChanged && !modeChanged,
      sameHead: this.head === parsed.head,
      shownCount: this.historyCommits.length,
      requestedCount: limit,
      freshCount: freshCommits.length,
    });
    const commits = keepLonger ? this.historyCommits : freshCommits;
    const nextHasMore = keepLonger ? this.hasMore : hasMore;
    const coldInitial = rootChanged || this.loadedMode === null;
    if (rootChanged) {
      this.selectedHash = null;
      this.details = null;
      this.selectedWorktree = null;
      this.worktreeDetails = null;
      this.actionBusy = false;
      this.actionMessage = null;
      this.actionError = null;
      this.confirmAction = null;
      const nextMainRoot = primaryRoot(updatedWorktrees, parsed.root);
      const nextMainNorm = normalizePathForMatch(nextMainRoot);
      for (const [normPath, entry] of this.openWorktreePanes) {
        if (!entry?.repoRoot || normalizePathForMatch(entry.repoRoot) !== nextMainNorm) {
          this.openWorktreePanes.delete(normPath);
        }
      }
      this.inferredAgentWorktree = new Map();
      this.prByBranch = new Map();
      this.githubUrl = null;
      this.detailSeq++;
      this.worktreeDetailSeq++;
      this.worktreeSeq++;
    }
    this.repoRoot = parsed.root;
    this.repoMachine = targetMachine;
    this.branch = parsed.branch;
    this.head = parsed.head;
    this.baseBranch = baseBranch;
    this.remotes = parsed.remotes;
    this.upstream = parsed.upstream;
    this.fingerprint = keepLonger ? null : fingerprint;
    this.historyCommits = commits;
    this.worktrees = updatedWorktrees;
    this.hasMore = nextHasMore;
    this.limit = limit;
    this.loadedMode = this.mode;
    this.loading = false;
    this.loadingMore = false;
    this.refreshing = false;
    this.notGitRepo = false;
    this.pendingPrefetch = Boolean(coldInitial && nextHasMore && commits.length === PAGE_SIZE);
    if (this.selectedHash && !commits.some(commit => commit.hash === this.selectedHash)) {
      this.selectedHash = null;
      this.details = null;
    }
    await this.rebuildLayout(force ? String(Date.now()) : "", cx);
    if (seq !== this.checkSeq) return;
    if (!rootChanged) this.refreshSelectedWorktree(updatedWorktrees, cx);
    this.lastPollAt = Date.now();
    this.saveRepoCache(cwd, targetMachine);
    this.loadGithub(parsed.root, targetMachine, cx);
    cx.notify();
  }

  liveSignatureFor(liveAgentsMap) {
    return this.worktrees.map(wt => {
      const liveAgents = liveAgentsMap.get(wt.path) ?? [];
      return [
        wt.path,
        wt.head || "",
        wt.branch || "",
        wt.dirtyCount || 0,
        wt.ahead || 0,
        wt.behind || 0,
        wt.hasActiveProcess ? 1 : 0,
        wt.isCurrent ? 1 : 0,
        wt.isMain ? 1 : 0,
        wt.repoSync ? `${wt.repoSync.localOnly.size}:${[...wt.repoSync.localOnly][0] ?? ""}:${syncLabel(wt.repoSync.remote)}:${wt.repoSync.remote?.tip ?? ""}:${wt.repoSync.stashes.length}` : "",
        wt.missing ? 1 : 0,
        wt.detached ? 1 : 0,
        wt.operation || "",
        wt.pausedBranch || "",
        wt.looseCount || 0,
        wt.unreadable ? 1 : 0,
        wt.unmergedCount || 0,
        (wt.dirtyCount ?? 0) > 0 ? 1 : 0,
        wt.contentInMain ? 1 : 0,
        wt.replacedBy?.landing || wt.replacedBy?.tip || "",
        wt.remote ? `${wt.remote.name || ""}:${wt.remote.ahead ?? 0}:${wt.remote.behind ?? 0}:${wt.remote.gone ? 1 : 0}` : "",
        (wt.relation?.sameAs ?? []).join(","),
        wt.relation?.insideOf || "",
        (wt.relation?.clashes ?? []).map(clash => `${clash.path}:${clash.conflict ? 1 : 0}`).join(","),
        liveAgents.map(agent => `${agent.status || ""}:${agent.app || ""}:${agent.pane_name || ""}:${agent.title || ""}`).join(","),
      ].join("|");
    }).join("~");
  }

  async rebuildLayout(forceNonce, cx) {
    const seq = ++this.graphSeq;
    const liveAgentsMap = matchAgentsToWorktrees(this.worktrees, this.repoMachine, this.inferredAgentWorktree);
    this.liveSignature = this.liveSignatureFor(liveAgentsMap);
    const graphCommits = injectLiveWorktreeNodes(this.historyCommits, this.worktrees, this.repoMachine, this.inferredAgentWorktree);
    const sync = this.syncTarget();
    const unpushedHashes = new Set(sync?.localOnly ?? []);
    const remoteTip = sync?.remote?.tip ?? null;
    if (!sync && this.upstream && this.upstream.ahead > 0) {
      const byHash = new Map();
      for (const commit of graphCommits) {
        if (!commit.isLiveWorktree) byHash.set(commit.hash, commit);
      }
      const headCommit = graphCommits.find(commit => !commit.isLiveWorktree && commit.isHead);
      let nextHash = headCommit?.parents?.[0] ?? null;
      while (nextHash && nextHash !== this.upstream.hash) {
        const commit = byHash.get(nextHash);
        if (!commit) break;
        unpushedHashes.add(commit.hash);
        nextHash = commit.parents?.[0] ?? null;
      }
    }
    let graphKey = null;
    let graphW = 0;
    let graphH = 0;
    let graphChunks = [];
    if (graphCommits.length) {
      const graph = layoutGraph(graphCommits, solidColor(theme().background), unpushedHashes, remoteTip);
      try {
        const files = await rasterizeGraph(graph.chunks, graph.graphW);
        const [strip] = sync ? await cacheSvgFiles([{ svg: syncSvg(sync.remote), w: SYNC_W, h: SYNC_H }]) : [null];
        if (seq !== this.graphSeq) return;
        this.syncStrip = strip ? { ...strip, branch: sync.branch, label: syncLabel(sync.remote), short: syncShort(sync.remote), others: sync.others, stashes: sync.stashes } : null;
        graphKey = "v9-" + hashText(files.map(file => file.path).join("|"));
        graphW = graph.graphW;
        graphH = graph.totalH;
        graphChunks = files;
      } catch {
        if (seq !== this.graphSeq) return;
      }
    }
    if (seq !== this.graphSeq) return;
    this.commits = graphCommits;
    this.graphKey = graphKey;
    this.graphW = graphW;
    this.graphH = graphH;
    this.graphChunks = graphChunks;
    cx.notify();
  }

  syncTarget() {
    const repoSync = this.worktrees.find(wt => wt.repoSync)?.repoSync;
    if (!repoSync || !repoSync.branch) return null;
    const current = this.worktrees.find(wt => wt.isCurrent && wt.branch && wt.remote);
    const remote = current?.remote ?? repoSync.remote;
    const others = remote && !remote.gone ? Math.max(0, repoSync.localOnly.size - (remote.ahead ?? 0)) : 0;
    return { remote, others, branch: current?.branch ?? repoSync.branch, localOnly: repoSync.localOnly, stashes: repoSync.stashes ?? [] };
  }

  renderStatusStrip(groups, t) {
    return h_flex()
      .id("gg-status-strip")
      .flex_none()
      .items_center()
      .justify_between()
      .gap(8)
      .px(8)
      .py(4)
      .border_b_1()
      .border_color(t.border)
      .child(this.syncStrip ? this.renderSyncStrip(t) : div().flex_1())
      .when((this.syncStrip?.stashes?.length ?? 0) > 0, element =>
        element.child(
          h_flex()
            .id("gg-stashes")
            .h(22)
            .px(5)
            .gap(4)
            .rounded(11)
            .flex_none()
            .items_center()
            .bg(t.hover)
            .tooltip(`Stashed changes, waiting to be used again\n${this.syncStrip.stashes.slice(0, 6).join("\n")}`)
            .child(svg("mods/git-graph/stash.svg").size(13).flex_none().text_color(t.muted))
            .child(div().text_xs().font_medium().text_color(t.foreground).child(String(this.syncStrip.stashes.length))),
        ),
      )
      .when(groups.length > 0, element => element.child(this.renderAgentSummary(groups, t)));
  }

  renderSyncStrip(t) {
    const strip = this.syncStrip;
    return h_flex()
      .id("gg-sync-strip")
      .flex_1()
      .min_w_0()
      .items_center()
      .gap(8)
      .tooltip(`${strip.branch}: ${strip.label}${strip.others > 0 ? `\n${strip.others} more only on this computer, in other branches` : ""}`)
      .child(image(strip.path).w(strip.w).h(strip.h).flex_none())
      .child(
        v_flex()
          .flex_1()
          .min_w_0()
          .child(div().truncate().text_size(13).font_medium().text_color(t.foreground).child(strip.short)),
      );
  }

  async loadWorktrees(repoRoot, machine, baseBranch, cx) {
    const seq = ++this.worktreeSeq;
    const targetMachine = machine ?? null;
    let parsedWorktrees = [];
    try {
      const result = await exec("git", ["worktree", "list", "--porcelain"], execOpts(repoRoot, targetMachine, 15000));
      if (seq !== this.worktreeSeq) return;
      if (result && result.code === 0) parsedWorktrees = parseWorktrees(result.stdout);
    } catch {
      if (seq !== this.worktreeSeq) return;
      parsedWorktrees = [];
    }
    const updated = await this.fetchWorktreesData(parsedWorktrees, repoRoot, targetMachine, baseBranch);
    if (seq !== this.worktreeSeq) return;
    const previousSignature = this.liveSignature;
    this.worktrees = updated;
    const liveAgentsMap = matchAgentsToWorktrees(updated, this.repoMachine, this.inferredAgentWorktree);
    const nextSignature = this.liveSignatureFor(liveAgentsMap);
    if (nextSignature !== previousSignature) {
      this.liveSignature = nextSignature;
      await this.rebuildLayout("", cx);
      if (seq !== this.worktreeSeq) return;
    }
    this.refreshSelectedWorktree(updated, cx);
    this.saveRepoCache(this.activeCwd, this.activeMachine);
    this.checkOrphanWorktrees(cx);
    cx.notify();
  }

  loadGithub(repoRoot, machine, cx) {
    const targetMachine = machine ?? null;
    const cacheKey = `${targetMachine ?? ""}|${repoRoot}`;
    const now = Date.now();
    const cached = this.prCache[cacheKey];
    if (cached && now - cached.at < PR_TTL_MS) {
      if (this.repoRoot === repoRoot && this.repoMachine === targetMachine) {
        this.prByBranch = cached.map;
        this.githubUrl = cached.url;
      }
      return;
    }
    if (this.prLoading === cacheKey) return;
    this.prLoading = cacheKey;
    cx.spawn(async asyncCx => {
      try {
        let url;
        if (Object.prototype.hasOwnProperty.call(this.remoteCache, cacheKey)) {
          url = this.remoteCache[cacheKey];
        } else {
          url = null;
          try {
            const result = await exec("git", ["remote", "get-url", "origin"], execOpts(repoRoot, targetMachine, 15000));
            if (result.code === 0) url = normalizeGithub(result.stdout);
          } catch {}
          this.remoteCache[cacheKey] = url;
        }
        const map = new Map();
        try {
          const result = await exec("gh", [
            "pr",
            "list",
            "--state",
            "all",
            "--limit",
            "25",
            "--json",
            "number,headRefName,state,url,isDraft",
          ], execOpts(repoRoot, targetMachine, 20000));
          if (result.code === 0) {
            const list = JSON.parse(result.stdout);
            if (Array.isArray(list)) {
              for (const pr of list) {
                if (!pr || !pr.headRefName) continue;
                map.set(pr.headRefName, {
                  number: pr.number,
                  state: pr.state,
                  url: pr.url,
                  isDraft: Boolean(pr.isDraft),
                });
              }
            }
          }
        } catch {}
        this.prCache[cacheKey] = { at: Date.now(), map, url };
        if (this.repoRoot === repoRoot && this.repoMachine === targetMachine) {
          this.prByBranch = map;
          this.githubUrl = url;
          asyncCx.notify();
        }
      } finally {
        if (this.prLoading === cacheKey) this.prLoading = null;
      }
    });
  }

  putRepoCache(key, snapshot) {
    if (this.repoCache.has(key)) this.repoCache.delete(key);
    this.repoCache.set(key, snapshot);
    while (this.repoCache.size > 20) {
      const oldest = this.repoCache.keys().next().value;
      this.repoCache.delete(oldest);
    }
  }

  saveRepoCache(cwd, machine) {
    if (!this.repoRoot || !this.historyCommits.length) return;
    const snapshot = {
      repoRoot: this.repoRoot,
      repoMachine: this.repoMachine,
      branch: this.branch,
      head: this.head,
      upstream: this.upstream,
      baseBranch: this.baseBranch,
      fingerprint: this.fingerprint,
      remotes: this.remotes,
      historyCommits: this.historyCommits,
      commits: this.commits,
      graphKey: this.graphKey,
      graphW: this.graphW,
      graphH: this.graphH,
      graphChunks: this.graphChunks,
      worktrees: this.worktrees,
      syncStrip: this.syncStrip,
      liveSignature: this.liveSignature,
      hasMore: this.hasMore,
      limit: this.limit,
      loadedMode: this.loadedMode,
      prByBranch: this.prByBranch,
      githubUrl: this.githubUrl,
    };
    const machineKey = machine ?? "";
    this.putRepoCache(`${machineKey}|${this.repoRoot}`, snapshot);
    if (cwd) this.putRepoCache(`${machineKey}|${cwd}`, snapshot);
  }

  restoreRepoCache(targetKey) {
    if (!this.repoCache.has(targetKey)) return false;
    const cached = this.repoCache.get(targetKey);
    if (!cached || cached.loadedMode !== this.mode) return false;
    this.repoRoot = cached.repoRoot;
    this.repoMachine = cached.repoMachine;
    this.branch = cached.branch;
    this.head = cached.head;
    this.upstream = cached.upstream ?? null;
    this.baseBranch = cached.baseBranch;
    this.fingerprint = cached.fingerprint;
    this.remotes = cached.remotes ?? [];
    this.historyCommits = cached.historyCommits ?? [];
    this.commits = cached.commits ?? [];
    this.graphKey = cached.graphKey;
    this.graphW = cached.graphW;
    this.graphH = cached.graphH;
    this.graphChunks = cached.graphChunks ?? [];
    this.worktrees = cached.worktrees ?? [];
    this.syncStrip = cached.syncStrip ?? null;
    this.liveSignature = cached.liveSignature;
    this.hasMore = cached.hasMore;
    this.limit = cached.limit;
    this.loadedMode = cached.loadedMode;
    this.prByBranch = cached.prByBranch instanceof Map ? cached.prByBranch : new Map();
    this.githubUrl = cached.githubUrl;
    this.selectedHash = null;
    this.details = null;
    this.selectedWorktree = null;
    this.worktreeDetails = null;
    this.actionBusy = false;
    this.actionMessage = null;
    this.actionError = null;
    this.confirmAction = null;
    this.loading = false;
    this.loadingMore = false;
    this.prefetching = false;
    this.pendingPrefetch = false;
    this.graphSeq++;
    this.detailSeq++;
    this.worktreeDetailSeq++;
    return true;
  }

  setMode(mode, cx) {
    if (this.mode === mode) return;
    this.mode = mode;
    this.selectedHash = null;
    this.details = null;
    this.scheduleCheck(this.repoRoot || this.activeCwd, this.repoRoot ? this.repoMachine : this.activeMachine, true, cx);
    cx.notify();
  }

  checkScrollEnd(cx) {
    if (checking() || !this.scroll || !this.hasMore || this.loading || this.loadingMore || this.checkingRepo || !this.repoRoot) return;
    const offset = this.scroll.offset();
    const vp = this.scroll.viewport_size();
    const content = this.scroll.content_size();
    if (content.height > 0 && vp.height > 0 && offset.y + vp.height >= content.height - LOAD_MORE_THRESHOLD_PX) {
      this.loadMore(cx);
    }
  }

  loadMore(cx, silent = false) {
    if (checking() || !this.repoRoot || !this.hasMore || this.loading || this.loadingMore || this.checkingRepo) return;
    const repoRoot = this.repoRoot;
    const machine = this.repoMachine;
    const mode = this.mode;
    const expectedHead = this.head;
    const skip = this.historyCommits.length;
    this.prefetching = Boolean(silent);
    this.loadingMore = true;
    cx.notify();
    cx.spawn(async asyncCx => {
      try {
        const args = mode === "all"
          ? ["log", "--branches", "--tags", "--remotes", "--date-order", "--skip", String(skip), "-n", String(PAGE_SIZE + 1), "--pretty=format:%H%x1f%P%x1f%D%x1f%s%x1f%an%x1f%cr%x1e"]
          : ["log", "--topo-order", "--skip", String(skip), "-n", String(PAGE_SIZE + 1), "--pretty=format:%H%x1f%P%x1f%D%x1f%s%x1f%an%x1f%cr%x1e"];
        let log = null;
        try {
          log = await exec("git", args, execOpts(repoRoot, machine, 30000));
        } catch {
          log = null;
        }
        if (this.repoRoot !== repoRoot || this.repoMachine !== machine || this.mode !== mode || this.head !== expectedHead) return;
        const parsedCommits = log && log.code === 0 ? parseCommitLog(log.stdout, this.remotes) : [];
        const hasMore = parsedCommits.length > PAGE_SIZE;
        const next = hasMore ? parsedCommits.slice(0, PAGE_SIZE) : parsedCommits;
        const seen = new Set(this.historyCommits.map(commit => commit.hash));
        const appended = [];
        for (const commit of next) {
          if (seen.has(commit.hash)) continue;
          seen.add(commit.hash);
          appended.push(commit);
        }
        this.historyCommits = [...this.historyCommits, ...appended];
        this.limit = this.historyCommits.length;
        this.hasMore = hasMore;
        if (this.fingerprint) this.fingerprint = this.fingerprint.replace(/\|\d+$/, `|${this.limit}`);
        await this.rebuildLayout("", asyncCx);
        this.saveRepoCache(this.activeCwd, this.activeMachine);
      } finally {
        this.loadingMore = false;
        this.prefetching = false;
        asyncCx.notify();
      }
    });
  }

  fetchRepo(cx) {
    if (checking() || !this.repoRoot || this.fetching) return;
    const repoRoot = this.repoRoot;
    const machine = this.repoMachine;
    this.fetching = true;
    cx.notify();
    cx.spawn(async asyncCx => {
      try {
        await exec("git", ["fetch", "--all", "--prune"], execOpts(repoRoot, machine, 120000));
      } catch {}
      this.fetching = false;
      this.scheduleCheck(repoRoot, machine, true, asyncCx);
      asyncCx.notify();
    });
  }

  selectWorktree(wt, cx) {
    if (this.selectedWorktree === wt.path) {
      this.selectedWorktree = null;
      this.worktreeDetails = null;
      this.confirmAction = null;
      this.worktreeDetailSeq++;
      cx.notify();
      return;
    }
    this.selectedWorktree = wt.path;
    this.selectedHash = null;
    this.details = null;
    this.detailSeq++;
    this.worktreeDetails = null;
    this.confirmAction = null;
    this.loadWorktreeDetails(wt, cx);
    cx.notify();
  }

  loadWorktreeDetails(wt, cx) {
    const seq = ++this.worktreeDetailSeq;
    const baseBranch = this.baseBranch;
    const repoRoot = this.repoRoot;
    const machine = this.repoMachine;
    const loadedAhead = (wt.ahead ?? 0) > 0 && Boolean(baseBranch);
    this.worktreeDetails = { path: wt.path, pendingCommits: [], jjOps: [] };
    cx.notify();
    cx.spawn(async asyncCx => {
      const pendingPromise = loadedAhead
        ? (async () => {
            try {
              const result = await exec("git", ["log", "--oneline", "-n", "20", `${baseBranch}..${wt.branch || wt.head}`], execOpts(repoRoot, machine, 15000));
              if (result && result.code === 0) {
                return normalizeNewlines(result.stdout)
                  .split("\n")
                  .map(line => line.trim())
                  .filter(Boolean)
                  .map(line => {
                    const spaceIndex = line.indexOf(" ");
                    return {
                      hash: spaceIndex === -1 ? line : line.slice(0, spaceIndex),
                      subject: spaceIndex === -1 ? "" : line.slice(spaceIndex + 1).trim(),
                    };
                  });
              }
            } catch {}
            return [];
          })()
        : Promise.resolve([]);
      const jjPromise = (async () => {
        try {
          const result = await execTool(
            "jj",
            ["-R", wt.path, "op", "log", "--no-graph", "-n", "3", "-T", 'id.short(8) ++ " " ++ description.first_line() ++ "\\n"'],
            execOpts(wt.path, machine, 5000),
          );
          if (!result || result.code !== 0) return [];
          return normalizeNewlines(result.stdout)
            .split("\n")
            .map(line => line.trim())
            .filter(Boolean)
            .map(line => {
              const spaceIndex = line.indexOf(" ");
              return {
                id: spaceIndex === -1 ? line : line.slice(0, spaceIndex),
                desc: spaceIndex === -1 ? "" : line.slice(spaceIndex + 1).trim(),
              };
            })
            .slice(0, 3);
        } catch {
          return [];
        }
      })();
      const [pendingCommits, jjOps] = await Promise.all([pendingPromise, jjPromise]);
      if (seq !== this.worktreeDetailSeq || this.selectedWorktree !== wt.path) return;
      this.worktreeDetails = { path: wt.path, pendingCommits, jjOps };
      asyncCx.notify();
    });
  }

  renderWorktreeActionStatus(t, cx) {
    if (this.actionError) {
      return h_flex()
        .id("gg-action-error")
        .flex_none()
        .items_center()
        .gap(6)
        .px(12)
        .py(4)
        .bg("#ef44441f")
        .border_b_1()
        .border_color("#ef444452")
        .child(div().flex_1().min_w_0().truncate().text_xs().text_color(t.blocked).child(this.actionError))
        .child(
          h_flex()
            .id("gg-action-error-dismiss")
            .w(18)
            .h(18)
            .rounded(4)
            .items_center()
            .justify_center()
            .cursor_pointer()
            .hover(element => element.bg(t.hover))
            .tooltip("Dismiss")
            .on_click((_event, clickCx) => {
              this.actionError = null;
              clickCx.notify();
            })
            .child(div().text_size(11).text_color(t.dim).child("×")),
        );
    }
    if (this.actionMessage) {
      return h_flex()
        .id("gg-action-message")
        .flex_none()
        .items_center()
        .gap(6)
        .px(12)
        .py(4)
        .bg(t.hover)
        .border_b_1()
        .border_color(t.border)
        .child(div().size(6).rounded_full().bg(t.accent))
        .child(div().flex_1().min_w_0().truncate().text_xs().text_color(t.muted).child(this.actionMessage));
    }
    return null;
  }

  runWorktreeAction(message, cx, action, fallback) {
    if (this.actionBusy) return;
    this.actionBusy = true;
    this.actionMessage = message;
    this.actionError = null;
    this.confirmAction = null;
    cx.notify();
    cx.spawn(async asyncCx => {
      try {
        await action(asyncCx);
      } catch (error) {
        this.actionError = conciseError(error, fallback);
      } finally {
        this.actionBusy = false;
        this.actionMessage = null;
        asyncCx.notify();
      }
    });
  }

  mergeWorktree(wt, cx) {
    const repoRoot = this.repoRoot;
    const machine = this.repoMachine;
    const baseBranch = this.baseBranch;
    this.runWorktreeAction(`Merging ${this.worktreeLabel(wt)}...`, cx, async asyncCx => {
      const result = await execTool("wt", ["merge", "--yes", "--no-ff", "--no-squash"], execOpts(wt.path, machine, 300000));
      if (!result || result.code !== 0) throw new Error(commandFailure(result, "wt merge failed"));
      this.selectedWorktree = null;
      this.worktreeDetails = null;
      this.confirmAction = null;
      this.worktreeDetailSeq++;
      if (repoRoot) {
        await this.loadWorktrees(repoRoot, machine, baseBranch, asyncCx);
        this.scheduleCheck(repoRoot, machine, true, asyncCx);
      }
    }, "Merge failed");
  }

  dropWorktree(wt, cx) {
    if (this.actionBusy) return;
    if (!(this.confirmAction?.type === "drop" && this.confirmAction?.path === wt.path)) {
      this.confirmAction = { type: "drop", path: wt.path };
      this.actionError = null;
      cx.notify();
      return;
    }
    const repoRoot = this.repoRoot;
    const machine = this.repoMachine;
    const baseBranch = this.baseBranch;
    const branch = wt.branch;
    const detached = Boolean(wt.detached || !branch);
    this.runWorktreeAction(`Dropping ${this.worktreeLabel(wt)}...`, cx, async asyncCx => {
      const mainRoot = await this.resolveMainRoot(repoRoot, machine);
      const { ok, failure } = await this.removeWorktreeAndBranch({ path: wt.path, branch: detached ? null : branch }, mainRoot, machine, true);
      if (!ok) throw new Error(commandFailure(failure, "Remove worktree failed"));
      this.selectedWorktree = null;
      this.worktreeDetails = null;
      this.confirmAction = null;
      this.worktreeDetailSeq++;
      if (repoRoot) {
        await this.loadWorktrees(repoRoot, machine, baseBranch, asyncCx);
        this.scheduleCheck(repoRoot, machine, true, asyncCx);
      }
    }, "Drop failed");
  }

  undoJjOperation(wt, cx) {
    if (this.actionBusy) return;
    if (!(this.confirmAction?.type === "jj-undo" && this.confirmAction?.path === wt.path)) {
      this.confirmAction = { type: "jj-undo", path: wt.path };
      this.actionError = null;
      cx.notify();
      return;
    }
    const repoRoot = this.repoRoot;
    const machine = this.repoMachine;
    const baseBranch = this.baseBranch;
    this.runWorktreeAction("Undoing jj operation...", cx, async asyncCx => {
      const result = await execTool("jj", ["-R", wt.path, "undo"], execOpts(wt.path, machine, 10000));
      if (!result || result.code !== 0) throw new Error(commandFailure(result, "jj undo failed"));
      this.confirmAction = null;
      if (repoRoot && this.selectedWorktree === wt.path) {
        await this.loadWorktrees(repoRoot, machine, baseBranch, asyncCx);
      }
    }, "jj undo failed");
  }

  worktreeHealthBadges(wt, t, options = {}) {
    if (wt.missing) {
      return [this.healthBadge("MISSING", t.dim, t.hover, t.border)];
    }
    const badges = [];
    if (wt.unreadable) return [this.healthBadge("UNREADABLE", t.dim, t.hover, t.border)];
    const unmerged = (wt.unmergedCount ?? 0) > 0;
    const operationLabel = wt.operation ? String(wt.operation).toUpperCase() : unmerged ? "CONFLICT" : null;
    if (operationLabel) {
      badges.push(this.healthBadge(operationLabel, t.blocked, "#ef44441f", "#ef444452"));
    } else if (wt.replacedBy) {
      badges.push(this.healthBadge("REPLACED", t.muted, t.hover, t.border));
    } else if (!wt.isMain && wt.mergeState === "conflict") {
      badges.push(this.healthBadge("CONFLICT", t.blocked, "#ef44441f", "#ef444452"));
    } else if (!wt.isMain && options.inspector && wt.mergeState === "clean" && ((wt.ahead ?? 0) > 0 || (wt.dirtyCount ?? 0) > 0)) {
      badges.push(this.healthBadge("CLEAN", t.done, "#22c55e1f", "#22c55e52"));
    }
    if (!wt.isMain && options.inspector && wt.overlapFiles && wt.overlapFiles.length > 0) {
      const mainPath = this.worktrees.find(item => item.isMain)?.path ?? null;
      const clashes = (wt.relation?.clashes ?? []).filter(clash => clash.path !== mainPath);
      const hasConflict = clashes.some(clash => clash.conflict);
      if (hasConflict) {
        badges.push(this.healthBadge(`CLASH ${wt.overlapFiles.length}`, "#ef4444", "#ef44441f", "#ef444452"));
      } else {
        badges.push(this.healthBadge(`OVERLAP ${wt.overlapFiles.length}`, "#f59e0b", "#f59e0b1f", "#f59e0b52"));
      }
    }
    return badges;
  }

  healthBadge(label, color, background, border) {
    return h_flex()
      .flex_shrink_0()
      .px(4)
      .py(1)
      .rounded(4)
      .bg(background)
      .border_1()
      .border_color(border)
      .child(div().text_size(10).font_medium().text_color(color).child(label));
  }

  inspectorActionButton(id, label, iconNode, t, confirm, cx, onClick) {
    const disabled = Boolean(this.actionBusy);
    return h_flex()
      .id(id)
      .flex_shrink_0()
      .h(20)
      .px(6)
      .gap(4)
      .rounded(4)
      .items_center()
      .justify_center()
      .border_1()
      .border_color(confirm ? "#ef444466" : t.border)
      .bg(confirm ? "#ef44441f" : t.raised)
      .when(!disabled, element => element.cursor_pointer())
      .when(!disabled && !confirm, element => element.hover(hovered => hovered.bg(t.hover)))
      .when(!disabled && confirm, element => element.hover(hovered => hovered.bg("#ef444430")))
      .when(disabled, element => element.opacity(0.45))
      .disabled(disabled)
      .when(!disabled, element => element.on_click((_event, clickCx) => onClick(clickCx)))
      .when(Boolean(iconNode), element => element.child(iconNode))
      .child(div().text_xs().text_color(confirm ? t.blocked : t.foreground).child(label));
  }

  selectCommit(commit, cx) {
    this.selectedWorktree = null;
    this.worktreeDetails = null;
    this.confirmAction = null;
    this.worktreeDetailSeq++;
    if (this.selectedHash === commit.hash) {
      this.selectedHash = null;
      this.details = null;
      this.detailSeq++;
      cx.notify();
      return;
    }
    this.selectedHash = commit.hash;
    this.details = { loading: true, message: "", files: [] };
    cx.notify();
    this.loadDetails(commit, cx);
  }

  loadDetails(commit, cx) {
    const seq = ++this.detailSeq;
    const repoRoot = this.repoRoot;
    const machine = this.repoMachine;
    cx.spawn(async asyncCx => {
      let message = "";
      let files = [];
      try {
        const result = await exec("git", ["show", "-s", "--format=%B", commit.hash], execOpts(repoRoot, machine, 20000));
        if (result.code === 0) message = result.stdout.trim();
      } catch {}
      try {
        const result = await exec("git", ["show", "--numstat", "--format=", commit.hash], execOpts(repoRoot, machine, 20000));
        if (result.code === 0) files = parseNumstat(result.stdout);
      } catch {}
      if (seq !== this.detailSeq || this.selectedHash !== commit.hash) return;
      this.details = { loading: false, message, files };
      asyncCx.notify();
    });
  }

  prForCommit(commit) {
    const names = [];
    if (commit.headBranch) names.push(commit.headBranch);
    names.push(...commit.localBranches);
    for (const remote of commit.remoteBranches) {
      const stripped = stripRemote(remote, this.remotes);
      if (stripped) names.push(stripped);
    }
    for (const name of names) {
      const pr = this.prByBranch.get(name);
      if (pr) return pr;
    }
    return null;
  }

  primaryRef(commit) {
    if (commit.headBranch) return { label: commit.headBranch, tag: false, head: true, local: true };
    if (commit.localBranches.length) return { label: commit.localBranches[0], tag: false, head: false, local: true };
    if (commit.remoteBranches.length) return { label: commit.remoteBranches[0], tag: false, head: false, remote: true, type: "remote" };
    if (commit.tags.length) return { label: commit.tags[0], tag: true, head: false };
    return null;
  }

  refCount(commit) {
    const labels = new Set();
    if (commit.headBranch) labels.add(commit.headBranch);
    for (const branch of commit.localBranches) labels.add(branch);
    for (const branch of commit.remoteBranches) labels.add(branch);
    for (const tag of commit.tags) labels.add(`tag:${tag}`);
    return labels.size;
  }

  refPill(ref, t, laneColor) {
    const hasLaneColor = /^#[0-9a-fA-F]{6}$/.test(String(laneColor || ""));
    const remote = ref.type === "remote" || ref.remote;
    if (remote) {
      return h_flex()
        .max_w(104)
        .px(5)
        .py(1)
        .rounded(4)
        .flex_shrink_0()
        .bg("#00000000")
        .border_1()
        .border_color(t.border)
        .child(
          div()
            .truncate()
            .text_xs()
            .text_color(t.muted)
            .child(ref.label),
        );
    }
    const local = ref.local || (!ref.tag && !ref.remote);
    if (local) {
      const text = hasLaneColor ? laneColor : ref.head ? t.foreground : t.muted;
      const background = hasLaneColor ? `${laneColor}24` : ref.head ? t.raised : t.hover;
      const border = hasLaneColor ? `${laneColor}52` : t.border;
      return h_flex()
        .max_w(104)
        .px(5)
        .py(1)
        .rounded(4)
        .flex_shrink_0()
        .bg(background)
        .border_1()
        .border_color(border)
        .child(
          div()
            .truncate()
            .text_xs()
            .text_color(text)
            .when(ref.head, element => element.font_medium())
            .child(ref.label),
        );
    }
    return h_flex()
      .max_w(104)
      .px(5)
      .py(1)
      .rounded(4)
      .flex_shrink_0()
      .bg(t.hover)
      .border_1()
      .border_color(t.border)
      .child(
        div()
          .truncate()
          .text_xs()
          .text_color(ref.tag ? t.dim : t.muted)
          .child(ref.label),
      );
  }

  prPill(pr, t) {
    const muted = pr.state === "CLOSED" || pr.isDraft;
    const merged = pr.state === "MERGED" && !pr.isDraft;
    const color = muted ? t.muted : merged ? "#c084fc" : t.done;
    const background = muted ? t.hover : merged ? "#c084fc1f" : "#34d3991f";
    return h_flex()
      .px(5)
      .py(1)
      .rounded(4)
      .flex_shrink_0()
      .bg(background)
      .tooltip(`${pr.isDraft ? "Draft " : ""}${pr.state} pull request #${pr.number}`)
      .child(div().text_xs().text_color(color).child(`#${pr.number}`));
  }

  modeButton(label, value, t, cx) {
    const active = this.mode === value;
    return h_flex()
      .id(`gg-mode-${value}`)
      .h(20)
      .px(6)
      .rounded(4)
      .items_center()
      .justify_center()
      .cursor_pointer()
      .when(active, element => element.bg(t.raised))
      .hover(element => (active ? element : element.bg(t.hover)))
      .on_click((_event, clickCx) => this.setMode(value, clickCx))
      .child(div().text_xs().text_color(active ? t.foreground : t.muted).when(active, element => element.font_medium()).child(label));
  }

  header(t, cx) {
    const branchLabel = this.branch && this.branch !== "HEAD" ? this.branch : this.head ? this.head.slice(0, 7) : null;
    const title = this.repoRoot ? baseName(this.repoRoot) : "Git Graph";
    return h_flex()
      .flex_none()
      .items_center()
      .justify_between()
      .gap(6)
      .px(12)
      .py(8)
      .border_b_1()
      .border_color(t.border)
      .child(
        h_flex()
          .flex_1()
          .min_w_0()
          .gap(6)
          .items_center()
          .child(div().min_w_0().truncate().text_sm().font_bold().text_color(t.foreground).child(title))
          .when(Boolean(branchLabel), element =>
            element.child(div().min_w_0().truncate().text_xs().text_color(t.muted).child(branchLabel)),
          )
      )
      .child(
        h_flex()
          .flex_shrink_0()
          .items_center()
          .gap(2)
          .child(
            h_flex()
              .items_center()
              .gap(1)
              .p(1)
              .rounded(5)
              .bg(t.background)
              .child(this.modeButton("All", "all", t, cx))
              .child(this.modeButton("Branch", "branch", t, cx)),
          )
          .when(this.refreshing || this.fetching, element =>
            element.child(
              h_flex()
                .id("gg-syncing")
                .flex_shrink_0()
                .h(22)
                .px(6)
                .rounded(4)
                .bg(t.raised)
                .items_center()
                .gap(4)
                .child(div().size(6).rounded_full().bg(t.accent))
                .child(div().text_xs().text_color(t.foreground).child("Syncing")),
            ),
          )
          .child(
            h_flex()
              .id("gg-fetch")
              .h(22)
              .px(6)
              .rounded(4)
              .items_center()
              .cursor_pointer()
              .hover(element => element.bg(t.hover))
              .tooltip("Fetch all remotes and prune")
              .on_click((_event, clickCx) => this.fetchRepo(clickCx))
              .child(div().text_xs().text_color(t.muted).child(this.fetching ? "..." : "Fetch")),
          )
          .child(
            h_flex()
              .id("gg-refresh")
              .w(22)
              .h(22)
              .rounded(4)
              .items_center()
              .justify_center()
              .cursor_pointer()
              .hover(element => element.bg(t.hover))
              .tooltip("Refresh history")
              .on_click((_event, clickCx) => {
                this.nonGitKeys.delete(this.targetKey);
                this.notGitRepo = false;
                this.refreshing = true;
                this.scheduleCheck(this.repoRoot || this.activeCwd, this.repoRoot ? this.repoMachine : this.activeMachine, true, clickCx);
                clickCx.notify();
              })
              .child(div().text_size(13).text_color(t.muted).child("↻")),
          )
          .child(
            h_flex()
              .id("gg-legend")
              .w(22)
              .h(22)
              .rounded(4)
              .items_center()
              .justify_center()
              .cursor_pointer()
              .hover(element => element.bg(t.hover))
              .tooltip("Legend")
              .on_click((_event, clickCx) => {
                this.legendOpen = !this.legendOpen;
                if (this.legendOpen) this.loadLegend(clickCx);
                clickCx.notify();
              })
              .child(div().text_xs().text_color(t.muted).child("?")),
          ),
      );
  }

  messageState(title, detail, t) {
    return v_flex()
      .flex_1()
      .min_h_0()
      .items_center()
      .justify_center()
      .gap(6)
      .px(20)
      .child(div().text_sm().text_color(t.muted).child(title))
      .when(Boolean(detail), element =>
        element.child(div().max_w(280).truncate().text_xs().text_color(t.dim).child(detail)),
      );
  }

  commitTooltip(commit, attachedWorktrees = [], pr = null) {
    const lines = [commit.subject || "(no subject)"];
    const meta = [commit.shortHash || commit.short, commit.author, commit.relDate || commit.relShort]
      .filter(Boolean)
      .join(" · ");
    if (meta) lines.push(meta);
    const refs = [
      ...(commit.headBranch ? [`HEAD -> ${commit.headBranch}`] : []),
      ...(commit.localBranches ?? []).filter(name => name !== commit.headBranch),
      ...(commit.remoteBranches ?? []),
      ...(commit.tags ?? []).map(tag => `tag:${tag}`),
    ];
    if (refs.length) lines.push(`Refs: ${refs.slice(0, 6).join(", ")}`);
    if (pr) lines.push(`PR #${pr.number}${pr.state ? ` · ${pr.state}` : ""}`);
    for (const item of attachedWorktrees) {
      const wt = item.wt;
      const liveAgents = item.liveAgents ?? [];
      lines.push(`Worktree: ${this.worktreeLabel(wt)} · ${wt.path}`);
      if (liveAgents.length) {
        const summary = liveAgents
          .map(agent => `${agent.app || agent.pane_name || agent.title || "agent"} (${agent.status || "active"})`)
          .join(", ");
        lines.push(`  Agents: ${summary}`);
      }
      if (wt.dirtyCount > 0) {
        lines.push(`  Uncommitted: ${wt.dirtyCount} ${wt.dirtyCount === 1 ? "file" : "files"}`);
      }
      lines.push(`  Ahead: +${wt.ahead ?? 0} vs ${this.baseBranch || "main"}`);
    }
    if (commit.parents.length >= 2) {
      const parentLine = parent => {
        const key = String(parent || "");
        const found = this.commits.find(item => {
          if (item.isLiveWorktree) return false;
          const hash = String(item.hash || "");
          return Boolean(hash) && Boolean(key) && (hash === key || hash.startsWith(key) || key.startsWith(hash));
        });
        if (!found) return key || "(unknown)";
        const label = [
          found.headBranch,
          ...(found.localBranches ?? []),
          ...(found.remoteBranches ?? []),
          ...(found.tags ?? []).map(tag => `tag:${tag}`),
        ].filter(Boolean)[0];
        const short = found.shortHash || String(found.hash || key).slice(0, 7);
        return [label ? `[${label}]` : null, short, found.subject || "(no subject)"].filter(Boolean).join(" ");
      };
      lines.push(`Merge: ${parentLine(commit.parents[0])}`);
      const joined = commit.parents.slice(1).map(parentLine).filter(Boolean);
      if (joined.length) lines.push(`Joined: ${joined.join(", ")}`);
    }
    return lines.join("\n");
  }

  worktreeTooltip(wt, liveAgents) {
    const base = this.baseBranch || "main";
    const branch = this.worktreeLabel(wt);
    const lines = [`${branch} · ${wt.path}`];
    if (wt.missing) lines.push("Folder is missing");
    if (wt.unreadable) lines.push("Git cannot read this folder");
    if ((wt.looseCount ?? 0) > 0) lines.push(`${wt.looseCount} commits on no branch: create one or they can be lost`);
    if (wt.locked) lines.push("Locked");
    if (wt.operation) {
      const op = String(wt.operation);
      lines.push(`${op.charAt(0).toUpperCase()}${op.slice(1)} in progress`);
    }
    if ((wt.unmergedCount ?? 0) > 0) lines.push(`${wt.unmergedCount} files with conflicts`);
    if (wt.unrelated) lines.push(`Shares no history with ${base}`);
    if (wt.contentInMain) lines.push(`Its content is already in ${base}`);
    if (wt.replacedBy) {
      lines.push(`A newer copy of its ${wt.replacedBy.count} commits is already in ${base}`);
      const landing = this.commits.find(item => !item.isLiveWorktree && item.hash === wt.replacedBy.landing);
      if (landing) lines.push(`Merged in: ${landing.subject || landing.shortHash}`);
      lines.push("Nothing left to merge: you can discard it");
    }
    if (wt.remote) {
      if ((wt.remote.ahead ?? 0) > 0) lines.push(`${wt.remote.ahead} commits not pushed`);
      if ((wt.remote.behind ?? 0) > 0) lines.push(`${wt.remote.behind} commits to pull`);
      if (wt.remote.gone) lines.push("Remote branch was deleted");
    }
    const head = String(wt.head || "");
    if (head) {
      const basedOn = this.commits.find(item => {
        if (item.isLiveWorktree) return false;
        const hash = String(item.hash || "");
        return Boolean(hash) && (hash === head || hash.startsWith(head) || head.startsWith(hash));
      });
      if (basedOn) {
        lines.push(`Based on: ${basedOn.shortHash || String(basedOn.hash || head).slice(0, 7)} ${basedOn.subject || "(no subject)"}`);
      }
    }
    const relation = wt.relation;
    if (relation) {
      const relationLabel = path => {
        const other = this.worktrees.find(item => item.path === path);
        return other ? this.worktreeLabel(other) : baseName(path);
      };
      for (const path of relation.sameAs ?? []) {
        lines.push(`Same commit as ${relationLabel(path)}`);
      }
      if (relation.insideOf) {
        lines.push(`Already inside ${relationLabel(relation.insideOf)}`);
      }
      for (const clash of relation.clashes ?? []) {
        lines.push(`${clash.conflict ? "Conflicts with" : "Edits the same files as"} ${relationLabel(clash.path)}`);
      }
    }
    if (liveAgents.length) {
      const now = Date.now();
      for (const agent of liveAgents) lines.push(agentTooltip(agent, now).replace("\n", " · "));
    }
    const statusParts = [];
    if (wt.dirtyCount > 0) statusParts.push(`~${wt.dirtyCount} dirty`);
    if (wt.ahead > 0) statusParts.push(`+${wt.ahead} ahead of ${base}`);
    if (wt.behind > 0) statusParts.push(`-${wt.behind} behind ${base}`);
    if (!statusParts.length) statusParts.push(`clean · synced with ${base}`);
    lines.push(statusParts.join(" · "));
    const dirtyFiles = wt.dirtyFiles ?? [];
    if (dirtyFiles.length) {
      for (const file of dirtyFiles.slice(0, 5)) {
        lines.push(`  ${file.code || "M"} ${file.path}`);
      }
      if (dirtyFiles.length > 5) {
        lines.push(`  +${dirtyFiles.length - 5} more files`);
      }
    }
    return lines.join("\n");
  }

  worktreesByCommit(liveAgentsMap) {
    const byCommit = new Map();
    for (const wt of this.worktrees) {
      const liveAgents = liveAgentsMap?.get(wt.path) ?? [];
      let commit = null;
      const head = String(wt.head || "");
      if (head) {
        commit = this.commits.find(item => {
          const hash = String(item.hash || "");
          return Boolean(hash) && (hash === head || hash.startsWith(head) || head.startsWith(hash));
        });
      }
      if (!commit && wt.branch) {
        commit = this.commits.find(item =>
          item.headBranch === wt.branch ||
          (item.localBranches ?? []).includes(wt.branch),
        );
      }
      if (!commit) continue;
      if (!byCommit.has(commit.hash)) byCommit.set(commit.hash, []);
      byCommit.get(commit.hash).push({
        wt,
        liveAgents,
        status: liveWorktreeStatus(liveAgents),
      });
    }
    return byCommit;
  }

  liveStateForWorktrees(attachedWorktrees, t) {
    const list = Array.isArray(attachedWorktrees) ? attachedWorktrees : [];
    if (!list.some(item => item.status === "blocked")) return null;
    return { color: stateColor("blocked", t), period: 1000, from: 0.2, to: 1 };
  }

  renderAgentAvatars(liveAgents, t) {
    const list = Array.isArray(liveAgents) ? liveAgents : [];
    const shown = list.slice(0, 4);
    const now = Date.now();
    const children = shown.map((agent, index) =>
      div()
        .id(`gg-agent-avatar-${agent.address || index}`)
        .flex_none()
        .rounded(13)
        .p(1)
        .border_1()
        .border_color(agent.focused ? t.foreground : `${t.foreground}00`)
        .cursor_pointer()
        .tooltip(agentTooltip(agent, now))
        .on_click((_event, clickCx) => {
          clickCx.stop_propagation();
          if (agent.address) run("agent.focus", { terminal: agent.address });
        })
        .child(agentAvatar(agent, 20, t)),
    );
    if (list.length > shown.length) {
      children.push(div().text_xs().text_color(t.muted).child(`+${list.length - shown.length}`));
    }
    return h_flex().flex_none().items_center().gap(4).children(children);
  }

  renderAgentSummary(groups, t) {
    return h_flex()
      .id("gg-agent-summary")
      .flex_shrink_0()
      .items_center()
      .gap(4)
      .children(groups.map(({ state, agents: members }) => {
        const look = AGENT_LOOKS[state];
        const color = stateColor(state, t);
        return h_flex()
          .id(`gg-agent-group-${state}`)
          .h(22)
          .px(5)
          .gap(4)
          .rounded(11)
          .items_center()
          .cursor_pointer()
          .bg(`${color}1f`)
          .hover(element => element.bg(`${color}38`))
          .tooltip(`${members.length} ${look.count}\n${members.map(agentTitle).join("\n")}`)
          .on_click(() => {
            const target = members.find(agent => agent.address);
            if (target) run("agent.focus", { terminal: target.address });
          })
          .child(agentMark(state, 12, t))
          .child(div().text_xs().font_medium().text_color(t.foreground).child(String(members.length)));
      }));
  }

  rowRoom() {
    return (this.panelW ?? 0) - (this.graphW ?? 0);
  }

  liveWorktreeRow(commit, t, cx, liveAgentsMap, isLastLive = false) {
    const wt = commit.worktree;
    const liveAgents = liveAgentsMap?.get(wt.path) ?? [];
    const status = liveWorktreeStatus(liveAgents);
    const lead = liveAgents[0] ?? null;
    const hovered = hoveredAgent();
    const lit = Boolean(hovered && liveAgents.some(agent => agent.address === hovered));
    const color = this.worktreeColor(wt);
    const selected = this.selectedWorktree === wt.path;
    const rowBg = selected ? t.selection : lit ? t.hover : status === "blocked" ? `${stateColor(status, t)}14` : null;
    const children = [];
    const badgeLabel = wt.branch || wt.pausedBranch || "no branch";
    children.push(
      h_flex()
        .flex_shrink_0()
        .max_w(140)
        .px(5)
        .py(1)
        .rounded(4)
        .bg(`${color}24`)
        .border_1()
        .border_color(`${color}52`)
        .child(div().truncate().text_xs().text_color(color).font_medium().child(badgeLabel)),
    );
    if (liveAgents.length > 0) {
      children.push(this.renderAgentAvatars(liveAgents, t));
    }
    children.push(...this.worktreeHealthBadges(wt, t));
    children.push(
      div().flex_1().min_w_0().truncate().text_size(12)
        .text_color(lead?.focused || lit ? t.foreground : t.muted)
        .child(lead && this.rowRoom() >= 300 ? agentTitle(lead) : ""),
    );
    if (wt.ahead > 0) {
      children.push(div().flex_shrink_0().text_xs().text_color(color).child(`+${wt.ahead}`));
    }
    return h_flex()
      .id(`gg-row-${commit.hash}`)
      .h(ROW_HEIGHT)
      .flex_none()
      .items_center()
      .gap(6)
      .pr(10)
      .pl(2)
      .cursor_pointer()
      .tooltip(this.worktreeTooltip(wt, liveAgents))
      .when(Boolean(rowBg), element => element.bg(rowBg))
      .when(isLastLive, element => element.border_b_1().border_color(t.border))
      .hover(element => element.bg(selected ? t.selection : t.hover))
      .on_hover(on => { if (lead) hoverAgent(lead.address, on); })
      .on_click((_event, clickCx) => this.selectWorktree(wt, clickCx))
      .children(children);
  }

  commitRow(commit, t, cx, attachedWorktrees, liveAgentsMap = null, isLastLive = false) {
    if (commit.isLiveWorktree) {
      const map = liveAgentsMap ?? matchAgentsToWorktrees(this.worktrees, this.repoMachine, this.inferredAgentWorktree);
      return this.liveWorktreeRow(commit, t, cx, map, isLastLive);
    }
    const attached = Array.isArray(attachedWorktrees) ? attachedWorktrees : [];
    const selected = this.selectedHash === commit.hash;
    const matchesSelectedWorktree = attached.some(item => item.wt?.path === this.selectedWorktree);
    const ref = this.primaryRef(commit);
    const covered = ref && this.commits.some(item => item.isLiveWorktree && item.worktree?.branch && item.worktree.branch === ref.label);
    const primary = covered ? null : ref;
    const count = this.refCount(commit);
    const pr = this.prForCommit(commit);
    const highlights = selected || commit.isHead;
    const rowBg = selected || matchesSelectedWorktree ? t.selection : null;
    const children = [];
    if (primary) children.push(this.refPill(primary, t, commit.color));
    if (commit.parents.length >= 2) {
      children.push(
        div()
          .flex_shrink_0()
          .px(4)
          .py(1)
          .rounded(4)
          .bg("#c084fc1a")
          .border_1()
          .border_color("#c084fc44")
          .text_xs()
          .text_color("#c084fc")
          .child("merge"),
      );
    }
    if (count > 1 && !covered) children.push(div().text_xs().text_color(t.dim).child(`+${count - 1}`));
    if (pr) children.push(this.prPill(pr, t));
    const subject = commit.subject || "(no subject)";
    const subjectMatch = /^([a-zA-Z]+(?:\([^)]+\))?!?:\s*)(.+)$/.exec(subject);
    if (subjectMatch) {
      children.push(
        h_flex()
          .flex_1()
          .min_w_0()
          .items_center()
          .text_size(12)
          .child(div().flex_shrink_0().text_size(12).text_color(t.dim).child(subjectMatch[1]))
          .child(
            div()
              .flex_1()
              .min_w_0()
              .truncate()
              .text_size(12)
              .text_color(t.foreground)
              .when(highlights, element => element.font_medium())
              .child(subjectMatch[2]),
          ),
      );
    } else {
      children.push(
        div()
          .flex_1()
          .min_w_0()
          .truncate()
          .text_size(12)
          .text_color(t.foreground)
          .when(highlights, element => element.font_medium())
          .child(subject),
      );
    }
    children.push(div().flex_shrink_0().text_xs().text_color(t.dim).child(commit.relShort));
    return h_flex()
      .id(`gg-row-${commit.hash}`)
      .h(ROW_HEIGHT)
      .flex_none()
      .items_center()
      .gap(6)
      .pr(10)
      .pl(2)
      .cursor_pointer()
      .tooltip(this.commitTooltip(commit, attached, pr))
      .when(Boolean(rowBg), element => element.bg(rowBg))
      .hover(element => element.bg(selected || matchesSelectedWorktree ? t.selection : t.hover))
      .on_click((_event, clickCx) => this.selectCommit(commit, clickCx))
      .children(children);
  }

  history(t, cx) {
    const liveAgentsMap = matchAgentsToWorktrees(this.worktrees, this.repoMachine, this.inferredAgentWorktree);
    const attachedByCommit = this.worktreesByCommit(liveAgentsMap);
    const liveStates = new Map();
    for (const [hash, attached] of attachedByCommit) {
      const visible = attached.filter(item => !((item.wt?.dirtyCount ?? 0) > 0 || (item.liveAgents?.length ?? 0) > 0));
      const state = this.liveStateForWorktrees(visible, t);
      if (state) liveStates.set(hash, state);
    }
    const nodeOverlays = [];
    for (const commit of this.commits) {
      let state = null;
      if (commit.isLiveWorktree) {
        const liveAgents = liveAgentsMap.get(commit.worktree?.path) ?? [];
        const status = liveWorktreeStatus(liveAgents);
        state = this.liveStateForWorktrees([{ wt: commit.worktree, liveAgents, status }], t);
      } else {
        state = liveStates.get(commit.hash) ?? null;
      }
      if (!state || typeof commit.graphX !== "number" || typeof commit.graphY !== "number") continue;
      nodeOverlays.push(
        div()
          .absolute()
          .left(Math.round(commit.graphX - 9))
          .top(Math.round(commit.graphY - 9))
          .w(18)
          .h(18)
          .rounded_full()
          .border_1()
          .border_color(state.color)
          .loop("opacity", { from: state.from, to: state.to, period: state.period }),
      );
    }
    const lastLiveIndex = this.commits.reduce((last, commit, index) => (commit.isLiveWorktree ? index : last), -1);
    const rows = this.commits.map((commit, index) => {
      const attached = attachedByCommit.get(commit.hash) ?? [];
      return this.commitRow(commit, t, cx, attached, liveAgentsMap, index === lastLiveIndex);
    });
    const showCornerBadge = this.loadingMore || this.refreshing || this.fetching;
    const cornerLabel = this.fetching ? "Fetching..." : this.loadingMore ? "Loading more..." : "Syncing...";
    const graphColumn = v_flex()
      .relative()
      .w(this.graphW)
      .flex_shrink_0()
      .gap(0)
      .children(this.graphChunks.map(chunk => image(chunk.path).w(chunk.w).h(chunk.h)))
      .children(nodeOverlays);
    const scrollArea = v_flex()
      .id("gg-history-scroll")
      .size_full()
      .min_h_0()
      .overflow_y_scrollbar()
      .when(Boolean(this.scroll), element => element.track_scroll(this.scroll))
      .on_scroll_wheel((_event, scrollCx) => this.checkScrollEnd(scrollCx))
      .child(
        h_flex()
          .items_start()
          .w_full()
          .child(graphColumn)
          .child(v_flex().flex_1().min_w_0().children(rows)),
      )
      .when(this.hasMore, element =>
        element.child(
          h_flex()
            .id("gg-load-more")
            .w_full()
            .justify_center()
            .py(8)
            .cursor_pointer()
            .hover(hovered => hovered.bg(t.hover))
            .on_click((_event, clickCx) => this.loadMore(clickCx))
            .child(div().text_xs().text_color(t.dim).child("Load more")),
        ),
      )
      .when(!this.hasMore && this.historyCommits.length > 0, element =>
        element.child(
          h_flex()
            .w_full()
            .justify_center()
            .py(8)
            .child(div().text_xs().text_color(t.dim).child(`End of history (${this.historyCommits.length})`)),
        ),
      );
    return div()
      .relative()
      .flex_1()
      .min_h_0()
      .w_full()
      .child(scrollArea)
      .when(showCornerBadge, element =>
        element.child(
          h_flex()
            .absolute()
            .bottom(10)
            .right(14)
            .items_center()
            .gap(6)
            .px(10)
            .py(5)
            .rounded(6)
            .bg(t.surface)
            .border_1()
            .border_color(t.border)
            .child(div().size(7).rounded_full().bg(t.accent))
            .child(div().text_xs().text_color(t.foreground).child(cornerLabel)),
        ),
      );
  }

  inspector(commit, t) {
    const details = this.details;
    const message = details?.message || commit.subject;
    const lines = String(message).split("\n");
    const subject = lines.length ? lines[0] : commit.subject;
    const body = lines.slice(1).join("\n").trim();
    const files = details?.files ?? [];
    const openUrl = this.githubUrl ? `${this.githubUrl}/commit/${commit.hash}` : null;
    return v_flex()
      .flex_none()
      .max_h(180)
      .border_t_1()
      .border_color(t.border)
      .bg(t.surface)
      .child(
        h_flex()
          .flex_none()
          .items_center()
          .justify_between()
          .px(12)
          .py(6)
          .child(
            h_flex()
              .flex_1()
              .min_w_0()
              .items_center()
              .gap(6)
              .child(div().flex_shrink_0().text_xs().text_color(t.accent).child(commit.shortHash))
              .child(div().min_w_0().truncate().text_xs().text_color(t.muted).child(commit.author))
              .child(div().flex_shrink_0().text_xs().text_color(t.dim).child(commit.relShort)),
          )
          .child(
            h_flex()
              .flex_shrink_0()
              .items_center()
              .gap(4)
              .when(Boolean(openUrl), element =>
                element.child(
                  h_flex()
                    .id("gg-open-commit")
                    .h(20)
                    .px(6)
                    .rounded(4)
                    .items_center()
                    .cursor_pointer()
                    .bg(t.raised)
                    .hover(state => state.bg(t.hover))
                    .tooltip("Open commit on GitHub")
                    .on_click(() => {
                      openExternalUrl(openUrl);
                    })
                    .child(div().text_xs().text_color(t.foreground).child("Open")),
                ),
              )
              .child(
                h_flex()
                  .id("gg-close-inspector")
                  .w(20)
                  .h(20)
                  .rounded(4)
                  .items_center()
                  .justify_center()
                  .cursor_pointer()
                  .hover(element => element.bg(t.hover))
                  .tooltip("Close commit details")
                  .on_click((_event, clickCx) => {
                    this.selectedHash = null;
                    this.details = null;
                    this.detailSeq++;
                    clickCx.notify();
                  })
                  .child(div().text_size(12).text_color(t.dim).child("×")),
              ),
          ),
      )
      .child(
        v_flex()
          .flex_shrink(1)
          .min_h_0()
          .overflow_y_scrollbar()
          .gap(3)
          .px(12)
          .pb(8)
          .child(div().text_xs().text_color(t.foreground).child(subject))
          .when(Boolean(body), element =>
            element.child(div().text_xs().text_color(t.muted).child(body)),
          )
          .when(details?.loading === true, element =>
            element.child(div().pt(2).text_xs().text_color(t.dim).child("Loading commit...")),
          )
          .children(
            files.map(file =>
              h_flex()
                .items_center()
                .gap(6)
                .child(div().flex_1().min_w_0().truncate().text_xs().text_color(t.muted).child(file.path))
                .when(file.binary, element =>
                  element.child(div().flex_shrink_0().text_xs().text_color(t.dim).child("binary")),
                )
                .when(!file.binary, element =>
                  element
                    .child(div().flex_shrink_0().text_xs().text_color(t.done).child(`+${file.added}`))
                    .child(div().flex_shrink_0().text_xs().text_color(t.blocked).child(`-${file.deleted}`)),
                ),
            ),
          ),
      );
  }

  worktreeLabel(wt) {
    if (wt.detached) return `${baseName(wt.path)} (detached)`;
    return wt.branch || baseName(wt.path);
  }

  agentStatusColor(status, t) {
    if (status === "blocked") return t.blocked;
    if (status === "working") return t.working;
    if (status === "done") return t.done;
    return t.dim;
  }

  worktreeColor(wt) {
    const liveNode = this.commits.find(commit => commit.isLiveWorktree && commit.worktree?.path === wt.path);
    if (liveNode?.color) return liveNode.color;
    const head = String(wt.head || "");
    if (head) {
      const headCommit = this.commits.find(commit => {
        const hash = String(commit.hash || "");
        return Boolean(hash) && (hash === head || hash.startsWith(head) || head.startsWith(hash));
      });
      if (headCommit?.color) return headCommit.color;
    }
    if (wt.branch) {
      const branchCommit = this.commits.find(commit =>
        commit.headBranch === wt.branch ||
        (commit.localBranches ?? []).includes(wt.branch) ||
        (commit.remoteBranches ?? []).some(token => stripRemote(token, this.remotes) === wt.branch),
      );
      if (branchCommit?.color) return branchCommit.color;
    }
    return wt.dirtyCount > 0 ? "#f59e0b" : "#38bdf8";
  }

  renderWorktreeInspector(t, cx) {
    const wt = this.worktrees.find(item => item.path === this.selectedWorktree);
    if (!wt) return div();
    const liveAgentsMap = matchAgentsToWorktrees(this.worktrees, this.repoMachine, this.inferredAgentWorktree);
    const liveAgents = liveAgentsMap.get(wt.path) ?? [];
    const label = this.worktreeLabel(wt);
    const base = this.baseBranch || "main";
    const details = this.worktreeDetails && this.worktreeDetails.path === wt.path ? this.worktreeDetails : null;
    const pendingCommits = details?.pendingCommits ?? [];
    const jjOps = details?.jjOps ?? [];
    const confirmingDrop = this.confirmAction?.type === "drop" && this.confirmAction?.path === wt.path;
    const confirmingUndo = this.confirmAction?.type === "jj-undo" && this.confirmAction?.path === wt.path;
    const dirtyFiles = wt.dirtyFiles ?? [];
    const visibleFiles = dirtyFiles.slice(0, 30);
    const extraFiles = dirtyFiles.length - visibleFiles.length;
    const overlapFiles = wt.overlapFiles ?? [];
    const actionButtons = [];
    if (!wt.isMain) {
      if (liveAgents.length === 0) {
        actionButtons.push(
          this.inspectorActionButton(
            "gg-wt-resume",
            "Resume",
            svg("icons/shell.svg").size(11).text_color(t.foreground),
            t,
            false,
            cx,
            () => this.resumeWorktree(wt),
          ),
        );
      }
      actionButtons.push(
        this.inspectorActionButton(
          "gg-wt-merge",
          "Merge",
          svg("mods/workspace-chrome/branch.svg").size(11).text_color(t.foreground),
          t,
          false,
          cx,
          () => this.mergeWorktree(wt, cx),
        ),
        this.inspectorActionButton(
          "gg-wt-drop",
          confirmingDrop ? "Confirm Drop" : "Drop",
          div().text_xs().text_color(confirmingDrop ? t.blocked : t.muted).child("×"),
          t,
          confirmingDrop,
          cx,
          () => this.dropWorktree(wt, cx),
        ),
      );
      if (jjOps.length > 0) {
        actionButtons.push(
          this.inspectorActionButton(
            "gg-wt-jj-undo",
            confirmingUndo ? "Confirm Undo" : "jj Undo",
            div().text_xs().text_color(confirmingUndo ? t.blocked : t.muted).child("↺"),
            t,
            confirmingUndo,
            cx,
            () => this.undoJjOperation(wt, cx),
          ),
        );
      }
    }
    const bodyChildren = [];
    if (liveAgents.length) {
      bodyChildren.push(div().text_xs().text_color(t.dim).child(`Active agents (${liveAgents.length})`));
      for (const agent of liveAgents) {
        const statusColor = this.agentStatusColor(agent.status, t);
        bodyChildren.push(
          h_flex()
            .items_center()
            .gap(6)
            .child(div().flex_1().min_w_0().truncate().text_xs().text_color(t.muted).child(agent.pane_name || agent.app || agent.title || "agent"))
            .child(div().flex_shrink_0().px(4).py(1).rounded(4).bg(t.hover).text_xs().text_color(statusColor).child(agent.status || "idle")),
        );
      }
    }
    if (overlapFiles.length > 0) {
      bodyChildren.push(div().text_xs().text_color(t.dim).child(`Overlapping files (${overlapFiles.length})`));
      for (const file of overlapFiles.slice(0, 5)) {
        bodyChildren.push(div().min_w_0().truncate().text_xs().text_color("#f59e0b").child(file));
      }
      if (overlapFiles.length > 5) {
        bodyChildren.push(div().text_xs().text_color(t.dim).child(`+${overlapFiles.length - 5} more`));
      }
    }
    if (dirtyFiles.length > 0) {
      bodyChildren.push(div().text_xs().text_color(t.dim).child(`Uncommitted changes (${dirtyFiles.length})`));
      for (const file of visibleFiles) {
        bodyChildren.push(
          h_flex()
            .items_center()
            .gap(6)
            .child(div().flex_shrink_0().w(24).text_xs().text_color(t.accent).child(file.code))
            .child(div().flex_1().min_w_0().truncate().text_xs().text_color(t.muted).child(file.path)),
        );
      }
      if (extraFiles > 0) {
        bodyChildren.push(div().text_xs().text_color(t.dim).child(`+${extraFiles} more`));
      }
    }
    if (wt.ahead > 0) {
      bodyChildren.push(div().text_xs().text_color(t.dim).child(`Pending for ${base}`));
      if (!details) {
        bodyChildren.push(div().text_xs().text_color(t.muted).child("Loading..."));
      } else if (pendingCommits.length === 0) {
        bodyChildren.push(div().text_xs().text_color(t.muted).child("No pending commits"));
      } else {
        for (const commit of pendingCommits) {
          bodyChildren.push(
            h_flex()
              .items_center()
              .gap(6)
              .child(div().flex_shrink_0().text_xs().text_color(t.accent).child(String(commit.hash).slice(0, 7)))
              .child(div().flex_1().min_w_0().truncate().text_xs().text_color(t.muted).child(commit.subject || "(no subject)")),
          );
        }
      }
    }
    if (jjOps.length > 0) {
      bodyChildren.push(div().text_xs().text_color(t.dim).child("Jujutsu operations"));
      for (const op of jjOps.slice(-3)) {
        bodyChildren.push(
          h_flex()
            .items_center()
            .gap(6)
            .child(div().flex_shrink_0().text_xs().text_color(t.accent).child(op.id))
            .child(div().flex_1().min_w_0().truncate().text_xs().text_color(t.muted).child(op.desc || "(no description)")),
        );
      }
    }
    if (wt.dirtyCount === 0 && wt.ahead === 0) {
      bodyChildren.push(div().text_xs().text_color(t.muted).child(`Clean and synced with ${base}`));
    }
    return v_flex()
      .flex_none()
      .max_h(200)
      .border_t_1()
      .border_color(t.border)
      .bg(t.surface)
      .child(
        h_flex()
          .flex_none()
          .items_center()
          .justify_between()
          .px(12)
          .py(6)
          .child(
            h_flex()
              .flex_1()
              .min_w_0()
              .items_center()
              .gap(6)
              .child(div().min_w_0().truncate().text_xs().text_color(t.accent).child(label))
              .children(this.worktreeHealthBadges(wt, t, { inspector: true }))
              .child(div().flex_shrink_0().text_xs().text_color(t.dim).child(`+${wt.ahead} / -${wt.behind} vs ${base}`)),
          )
          .child(
            h_flex()
              .flex_shrink_0()
              .items_center()
              .gap(4)
              .child(
                h_flex()
                  .id("gg-close-worktree-inspector")
                  .w(20)
                  .h(20)
                  .rounded(4)
                  .items_center()
                  .justify_center()
                  .cursor_pointer()
                  .hover(element => element.bg(t.hover))
                  .tooltip("Close worktree details")
                  .on_click((_event, clickCx) => {
                    this.selectedWorktree = null;
                    this.worktreeDetails = null;
                    this.confirmAction = null;
                    this.worktreeDetailSeq++;
                    clickCx.notify();
                  })
                  .child(div().text_size(12).text_color(t.dim).child("×")),
              ),
          ),
      )
      .when(actionButtons.length > 0, element =>
        element.child(
          h_flex()
            .id("gg-wt-actions")
            .flex_none()
            .items_center()
            .gap(4)
            .px(12)
            .pb(4)
            .children(actionButtons),
        ),
      )
      .child(
        v_flex()
          .flex_shrink(1)
          .min_h_0()
          .overflow_y_scrollbar()
          .gap(3)
          .px(12)
          .pb(8)
          .children(bodyChildren),
      );
  }

  renderEmptyNonGit(t, cx) {
    const path = this.activeCwd || "";
    return v_flex()
      .flex_1()
      .min_h_0()
      .items_center()
      .justify_center()
      .px(24)
      .gap(6)
      .child(
        v_flex()
          .items_center()
          .gap(2)
          .mb(4)
          .child(div().size(6).rounded_full().border_1().border_color(t.dim))
          .child(div().w(1).h(10).bg(t.border))
          .child(div().size(6).rounded_full().border_1().border_color(t.dim)),
      )
      .child(div().text_sm().font_medium().text_color(t.muted).child("Not a Git repository"))
      .when(Boolean(path), element =>
        element.child(
          div()
            .max_w(260)
            .truncate()
            .text_xs()
            .text_color(t.dim)
            .child(path),
        ),
      )
      .child(
        h_flex()
          .id("gg-check-again")
          .mt(6)
          .px(10)
          .py(4)
          .rounded(5)
          .border_1()
          .border_color(t.border)
          .cursor_pointer()
          .hover(element => element.bg(t.hover))
          .on_click((_event, clickCx) => {
            this.nonGitKeys.delete(this.targetKey);
            this.notGitRepo = false;
            this.refreshing = true;
            this.scheduleCheck(this.activeCwd, this.activeMachine, true, clickCx);
            clickCx.notify();
          })
          .child(div().text_xs().text_color(t.muted).child("Retry")),
      );
  }

  loadLegend(cx) {
    const bg = solidColor(theme().background);
    if (this.legendLoading || this.legendKey === bg) return;
    this.legendLoading = true;
    cx.spawn(async asyncCx => {
      try {
        const items = legendItems(bg);
        const files = await cacheSvgFiles(items.map(item => ({ svg: item.svg, w: item.w, h: item.h })));
        this.legendRows = items.map((item, index) => ({
          id: item.id,
          title: item.title,
          detail: item.detail,
          path: files[index].path,
          w: files[index].w,
          h: files[index].h,
        }));
        this.legendKey = bg;
      } catch {
        this.legendRows = [];
        this.legendKey = bg;
      } finally {
        this.legendLoading = false;
        asyncCx.notify();
      }
    });
  }

  renderLegend(t) {
    const rows = this.legendRows ?? [];
    const children = rows.length
      ? rows.map(row =>
          h_flex()
            .id(`gg-legend-row-${row.id}`)
            .flex_none()
            .items_center()
            .gap(8)
            .px(12)
            .py(4)
            .child(h_flex().w(64).justify_center().flex_none().child(image(row.path).w(row.w).h(row.h).flex_none()))
            .child(
              v_flex()
                .flex_1()
                .min_w_0()
                .gap(1)
                .child(div().text_xs().font_medium().text_color(t.foreground).child(row.title))
                .child(div().text_xs().text_color(t.dim).child(row.detail)),
            ),
        )
      : [div().px(12).py(6).text_xs().text_color(t.dim).child("Loading...")];
    const agentRows = [];
    for (const state of AGENT_STATES) {
      const look = AGENT_LOOKS[state];
      agentRows.push(
        h_flex()
          .id(`gg-legend-agent-${state}`)
          .flex_none()
          .items_center()
          .gap(8)
          .px(12)
          .py(4)
          .child(h_flex().w(64).justify_center().flex_none().child(agentMark(state, 14, t)))
          .child(
            v_flex()
              .flex_1()
              .min_w_0()
              .gap(1)
              .child(div().text_xs().font_medium().text_color(t.foreground).child(look.title))
              .child(div().text_xs().text_color(t.dim).child(look.detail)),
          ),
      );
    }
    return v_flex()
      .id("gg-legend-panel")
      .flex_none()
      .w_full()
      .max_h(320)
      .overflow_y_scrollbar()
      .border_b_1()
      .border_color(t.border)
      .bg(t.surface)
      .children([...agentRows, ...children]);
  }

  render(cx) {
    const t = theme();
    if (!checking()) {
      const target = activeTarget();
      const targetKey = target.cwd ? `${target.machine ?? ""}|${target.cwd}` : null;
      const targetChanged = targetKey !== this.targetKey;
      if (target.cwd && targetChanged) {
        this.saveRepoCache(this.activeCwd, this.activeMachine);
        this.targetKey = targetKey;
        this.activeCwd = target.cwd;
        this.activeMachine = target.machine;
        this.checkSeq++;
        this.worktreeSeq++;
        this.graphSeq++;
        this.pendingPrefetch = false;
        if (this.nonGitKeys.has(targetKey)) {
          this.notGitRepo = true;
          this.loading = false;
          this.refreshing = false;
          this.clearRepo();
        } else if (this.restoreRepoCache(targetKey)) {
          this.notGitRepo = false;
          this.loading = false;
          this.refreshing = false;
          this.scheduleCheck(target.cwd, target.machine, false, cx);
        } else {
          this.notGitRepo = false;
          this.refreshing = true;
          this.loading = this.commits.length === 0;
          this.scheduleCheck(target.cwd, target.machine, false, cx);
        }
      } else if (!target.cwd && this.activeCwd) {
        this.saveRepoCache(this.activeCwd, this.activeMachine);
        this.targetKey = null;
        this.activeCwd = null;
        this.activeMachine = null;
        this.checkSeq++;
        this.worktreeSeq++;
        this.graphSeq++;
        this.pendingPrefetch = false;
        this.refreshing = false;
        this.notGitRepo = false;
        this.clearRepo();
      }
    }
    const selected = this.selectedHash
      ? this.commits.find(commit => commit.hash === this.selectedHash)
      : null;
    const selectedWorktree = this.selectedWorktree
      ? this.worktrees.find(wt => wt.path === this.selectedWorktree)
      : null;
    const liveAgentsMap = matchAgentsToWorktrees(this.worktrees, this.repoMachine, this.inferredAgentWorktree);
    const agentGroups = groupAgents(liveAgentsMap).filter(group => group.state !== "idle");
    let body;
    if (this.loading) {
      body = this.messageState("Loading history...", null, t);
    } else if (!this.repoRoot || this.notGitRepo) {
      body = this.renderEmptyNonGit(t, cx);
    } else if (!this.commits.length) {
      body = this.messageState("No commits found", this.repoRoot, t);
    } else {
      body = this.history(t, cx);
    }
    return v_flex()
      .id("git-graph-body")
      .on_size_change((size, sizeCx) => {
        const width = Math.round(size.width ?? 0);
        if (width === this.panelW) return;
        this.panelW = width;
        sizeCx.notify();
      })
      .size_full()
      .min_h_0()
      .bg(t.background)
      .text_color(t.foreground)
      .text_size(12)
      .child(this.header(t, cx))
      .when(Boolean(this.repoRoot && !this.notGitRepo && (this.syncStrip || agentGroups.length)), element => element.child(this.renderStatusStrip(agentGroups, t)))
      .when(this.legendOpen, element => element.child(this.renderLegend(t)))
      .when(Boolean(this.actionMessage || this.actionError), element =>
        element.child(this.renderWorktreeActionStatus(t, cx)),
      )
      .when(this.pendingWorktrees.length > 0, element => element.child(this.renderPendingWorktrees(t)))
      .child(body)
      .when(Boolean(selectedWorktree), element => element.child(this.renderWorktreeInspector(t, cx)))
      .when(!selectedWorktree && Boolean(selected), element => element.child(this.inspector(selected, t)));
  }
}
