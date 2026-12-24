import test from "node:test";
import assert from "node:assert/strict";
import { nodeState } from "../mods/git-graph/state.js";

test("default worktree is ready", () => {
  assert.deepEqual(nodeState({}), { kind: "ready", shape: "circle", mark: null, faded: false });
  assert.deepEqual(nodeState(undefined), { kind: "ready", shape: "circle", mark: null, faded: false });
});

test("dirty worktree has dot mark and is not faded", () => {
  assert.deepEqual(nodeState({ dirtyCount: 2 }), { kind: "dirty", shape: "circle", mark: "dot", faded: false });
  assert.equal(nodeState({ dirtyCount: 0 }).kind, "ready");
});

test("stopped via operation or unmerged commits has bang mark", () => {
  assert.deepEqual(nodeState({ operation: "merge" }), { kind: "stopped", shape: "circle", mark: "bang", faded: false });
  assert.deepEqual(nodeState({ unmergedCount: 1 }), { kind: "stopped", shape: "circle", mark: "bang", faded: false });
  assert.equal(nodeState({ unmergedCount: 0 }).kind, "ready");
  assert.equal(nodeState({ operation: null }).kind, "ready");
});

test("missing worktree has missing kind", () => {
  assert.deepEqual(nodeState({ missing: true }), { kind: "missing", shape: "circle", mark: null, faded: false });
});

test("done via insideOf or contentInMain when not main and no sameAs", () => {
  assert.deepEqual(nodeState({ relation: { sameAs: [], insideOf: "/main" } }), { kind: "done", shape: "circle", mark: "check", faded: true });
  assert.deepEqual(nodeState({ contentInMain: true }), { kind: "done", shape: "circle", mark: "check", faded: true });
  assert.equal(nodeState({ contentInMain: true, isMain: true }).kind, "ready");
  assert.equal(nodeState({ contentInMain: true, relation: { sameAs: ["/b"] } }).kind, "ready");
  assert.equal(nodeState({ relation: { insideOf: "/main", sameAs: ["/b"] } }).kind, "ready");
  assert.equal(nodeState({ relation: { insideOf: "/main" } }).kind, "done");
});

test("shape is diamond only for detached without operation", () => {
  assert.equal(nodeState({ detached: true }).shape, "diamond");
  assert.equal(nodeState({ detached: true, operation: "merge" }).shape, "circle");
  assert.equal(nodeState({ detached: false }).shape, "circle");
});

test("priority is missing > stopped > dirty > done > ready", () => {
  const base = { dirtyCount: 1, contentInMain: true, relation: { sameAs: [] } };
  assert.equal(nodeState({ ...base, operation: "rebase", unmergedCount: 2, missing: true }).kind, "missing");
  assert.equal(nodeState({ ...base, operation: "rebase" }).kind, "stopped");
  assert.equal(nodeState({ ...base, unmergedCount: 2 }).kind, "stopped");
  assert.equal(nodeState({ ...base }).kind, "dirty");
  assert.equal(nodeState({ contentInMain: true, relation: { sameAs: [] } }).kind, "done");
  assert.equal(nodeState({}).kind, "ready");
});
