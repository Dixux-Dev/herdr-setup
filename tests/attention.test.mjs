import test from "node:test";
import assert from "node:assert/strict";
import { CLOSED_GRACE_MS, UNATTENDED_GRACE_MS, hasUnfinishedWork, isInside, normalizePathForMatch, primaryRoot, triageWorktrees } from "../mods/git-graph/attention.js";

const tree = extra => ({ path: "/w/repo/task", branch: "task", statusKnown: true, dirtyCount: 0, ahead: 0, ...extra });
const triage = extra => triageWorktrees({
  worktrees: [tree()], paneCwds: [], liveAgentPaths: new Set(), mainAgents: [], since: new Map(), scope: "|/repo", now: 0, ...extra,
});
const after = (ms, extra) => triage({ ...extra, since: triage(extra).since, now: ms });

test("keeps an empty worktree for thirty minutes", () => {
  assert.equal(after(UNATTENDED_GRACE_MS - 1).removable.length, 0);
  assert.equal(after(UNATTENDED_GRACE_MS).removable.length, 1);
});

test("reports unfinished work soon when no agent is in the main checkout", () => {
  for (const extra of [{ dirtyCount: 1 }, { ahead: 2 }]) {
    const result = after(CLOSED_GRACE_MS, { worktrees: [tree(extra)] });
    assert.equal(result.pending.length, 1);
    assert.equal(result.removable.length, 0);
  }
});

test("waits longer while an idle agent in the main checkout may own the work", () => {
  const extra = { worktrees: [tree({ dirtyCount: 1 })], mainAgents: ["idle"] };
  assert.equal(after(CLOSED_GRACE_MS, extra).pending.length, 0);
  assert.equal(after(UNATTENDED_GRACE_MS, extra).pending.length, 1);
});

test("restarts the wait while an agent in the main checkout works", () => {
  const since = triage().since;
  const working = triage({ since, now: UNATTENDED_GRACE_MS, mainAgents: ["working"] });
  assert.equal(working.removable.length, 0);
  assert.equal(triage({ since: working.since, now: UNATTENDED_GRACE_MS + 1 }).removable.length, 0);
});

test("never touches attended, primary, main or unknown worktrees", () => {
  const cases = [
    { paneCwds: ["/w/repo/task/src"] },
    { liveAgentPaths: new Set(["/w/repo/task"]) },
    { worktrees: [tree({ hasActiveProcess: true })] },
    { worktrees: [tree({ isPrimary: true, dirtyCount: 1 })] },
    { worktrees: [tree({ isMain: true })] },
    { worktrees: [tree({ statusKnown: false })] },
  ];
  for (const extra of cases) {
    const result = after(UNATTENDED_GRACE_MS * 2, extra);
    assert.deepEqual([result.pending.length, result.removable.length], [0, 0]);
  }
});

test("keeps waits of other repositories", () => {
  assert.equal(triage({ since: new Map([["|/other|/w/x", 5]]) }).since.get("|/other|/w/x"), 5);
});

test("matches Windows paths across separators and case", () => {
  assert.equal(normalizePathForMatch("C:\\Users\\Me\\Task\\"), "c:/users/me/task");
  assert.ok(isInside("c:\\users\\me\\task\\src", "C:/Users/Me/Task"));
  assert.ok(!isInside("/w/repo/task-two", "/w/repo/task"));
  assert.notEqual(normalizePathForMatch("/W/Repo"), normalizePathForMatch("/w/repo"));
});

test("uses the primary checkout as root even on a feature branch", () => {
  assert.equal(primaryRoot([{ path: "/repo", isPrimary: true }, { path: "/w/main", isMain: true }], "/x"), "/repo");
});

test("a paused operation or commits on no branch are unfinished work", () => {
  assert.equal(hasUnfinishedWork(tree()), false);
  for (const extra of [{ dirtyCount: 1 }, { ahead: 1 }, { looseCount: 1 }, { operation: "rebase" }]) {
    assert.equal(hasUnfinishedWork(tree(extra)), true);
    const result = after(UNATTENDED_GRACE_MS, { worktrees: [tree(extra)] });
    assert.deepEqual([result.pending.length, result.removable.length], [1, 0]);
  }
});

test("a locked empty worktree is never removed", () => {
  assert.equal(after(UNATTENDED_GRACE_MS, { worktrees: [tree({ locked: true })] }).removable.length, 0);
});
