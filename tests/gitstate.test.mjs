import test from "node:test";
import assert from "node:assert/strict";
import { detectBaseBranch, parseRemoteRefs, readOperation, sameNameRemote } from "../mods/git-graph/gitstate.js";
import { nodeState } from "../mods/git-graph/state.js";

test("recognizes every unfinished operation and the branch it belongs to", () => {
  assert.deepEqual(readOperation({ "rebase-merge/head-name": "refs/heads/feat/x\n" }), { operation: "rebase", branch: "feat/x" });
  assert.deepEqual(readOperation({ "rebase-apply/head-name": "detached HEAD\n" }), { operation: "rebase", branch: null });
  assert.equal(readOperation({ "rebase-apply/applying": "" }).operation, "patch");
  assert.equal(readOperation({ MERGE_HEAD: "a" }).operation, "merge");
  assert.equal(readOperation({ CHERRY_PICK_HEAD: "a" }).operation, "cherry-pick");
  assert.equal(readOperation({ REVERT_HEAD: "a" }).operation, "revert");
  assert.deepEqual(readOperation({ BISECT_LOG: "x", BISECT_START: "main\n" }), { operation: "bisect", branch: "main" });
  assert.equal(readOperation({ MERGE_HEAD: null }).operation, null);
});

test("a rebase that stopped on a cherry-pick is still a rebase", () => {
  assert.equal(readOperation({ "rebase-merge/head-name": "refs/heads/x", CHERRY_PICK_HEAD: "a" }).operation, "rebase");
});

test("the base branch follows the remote default, then common names, then the main folder", () => {
  const refs = (...names) => names.map(name => `abc ${name}`).join("\n");
  assert.equal(detectBaseBranch({ refs: refs("refs/heads/main", "refs/heads/x"), currentBranch: "x" }), "main");
  assert.equal(detectBaseBranch({ refs: refs("refs/heads/main", "refs/heads/develop"), remoteDefault: "origin/develop" }), "develop");
  assert.equal(detectBaseBranch({ refs: refs("refs/heads/trunk", "refs/heads/x"), remoteDefault: "origin/trunk", currentBranch: "x" }), "trunk");
  assert.equal(detectBaseBranch({ refs: refs("refs/heads/x", "refs/remotes/origin/main"), currentBranch: "x" }), "origin/main");
  assert.equal(detectBaseBranch({ refs: refs("refs/heads/raro", "refs/heads/x"), primaryBranch: "raro", currentBranch: "x" }), "raro");
  assert.equal(detectBaseBranch({ refs: refs("refs/heads/main", "refs/heads/release"), configured: "release", remoteDefault: "origin/main" }), "release");
  assert.equal(detectBaseBranch({ refs: refs("refs/heads/main"), configured: "gone" }), "main");
  assert.equal(detectBaseBranch({ refs: "", currentBranch: "HEAD" }), null);
});

test("finds the pushed copy of a branch that has no upstream", () => {
  const refs = parseRemoteRefs("fork/main\taaa\norigin/HEAD\tbbb\norigin/main\tbbb\norigin/feat/x\tccc\n");
  assert.equal(sameNameRemote("main", refs), "origin/main");
  assert.equal(sameNameRemote("feat/x", refs), "origin/feat/x");
  assert.equal(sameNameRemote("nope", refs), null);
  assert.equal(refs.has("origin/HEAD"), false);
});

test("commits at risk and unreadable folders are never shown as ready", () => {
  assert.deepEqual(nodeState({ detached: true, looseCount: 2 }), { kind: "loose", shape: "diamond", mark: null, faded: false });
  assert.equal(nodeState({ detached: true }).kind, "ready");
  assert.equal(nodeState({ unreadable: true }).kind, "unreadable");
  assert.equal(nodeState({ detached: true, looseCount: 1, operation: "rebase" }).kind, "stopped");
});
