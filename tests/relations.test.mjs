import test from "node:test";
import assert from "node:assert/strict";
import { chooseOperation, countUnmerged, groupByHead, overlapPairs, parseTracking, relate } from "../mods/git-graph/relations.js";

test("overlapPairs finds intersecting non-main worktrees with different non-empty heads", () => {
  const worktrees = [
    { path: "/main", head: "h0", isMain: true, touchedFiles: ["a", "b"], dirtyFiles: [] },
    { path: "/a", head: "h1", isMain: false, touchedFiles: ["a", "b"], dirtyFiles: [] },
    { path: "/b", head: "h2", isMain: false, touchedFiles: ["a"], dirtyFiles: [] },
    { path: "/c", head: "h1", isMain: false, touchedFiles: ["b"], dirtyFiles: [] },
    { path: "/d", head: "h3", isMain: false, touchedFiles: ["z"], dirtyFiles: [] },
    { path: "/e", head: "", isMain: false, touchedFiles: ["a"], dirtyFiles: [] },
  ];
  assert.deepEqual(overlapPairs(worktrees), [{ a: "/a", b: "/b" }]);
});

test("overlapPairs caps the result at forty pairs", () => {
  const worktrees = Array.from({ length: 10 }, (_, index) => ({
    path: `/w${index}`,
    head: `h${index}`,
    isMain: false,
    touchedFiles: ["shared"],
    dirtyFiles: [],
  }));
  const pairs = overlapPairs(worktrees);
  assert.equal(pairs.length, 40);
  assert.ok(pairs.every(pair => pair.a !== pair.b));
});

test("relate computes sameAs including main and insideOf from checks or main", () => {
  const worktrees = [
    { path: "/main", head: "h0", isMain: true, ahead: 0, behind: 0, touchedFiles: [], dirtyFiles: [] },
    { path: "/a", head: "h1", isMain: false, ahead: 1, behind: 5, touchedFiles: ["a"], dirtyFiles: [] },
    { path: "/b", head: "h1", isMain: false, ahead: 0, behind: 3, touchedFiles: ["b"], dirtyFiles: [] },
    { path: "/c", head: "h2", isMain: false, ahead: 0, behind: 2, touchedFiles: ["c"], dirtyFiles: [{ path: "c" }] },
    { path: "/d", head: "h3", isMain: false, ahead: 0, behind: 0, touchedFiles: ["d"], dirtyFiles: [] },
    { path: "/e", head: "h4", isMain: false, ahead: 0, behind: 0, touchedFiles: ["e"], dirtyFiles: [] },
    { path: "/f", head: "h5", isMain: false, ahead: 1, behind: 4, touchedFiles: ["f"], dirtyFiles: [] },
  ];
  const checks = [{ aPath: "/e", bPath: "/d", inside: "b", conflict: false }];
  const result = relate(worktrees, checks);
  assert.deepEqual(result.get("/a").sameAs, ["/b"]);
  assert.deepEqual(result.get("/b").sameAs, ["/a"]);
  assert.deepEqual(result.get("/main").sameAs, []);
  assert.equal(result.get("/a").insideOf, null);
  assert.equal(result.get("/b").insideOf, null);
  assert.equal(result.get("/c").insideOf, "/main");
  assert.equal(result.get("/d").insideOf, "/e");
  assert.equal(result.get("/f").insideOf, null);
  assert.deepEqual(result.get("/main"), { sameAs: [], insideOf: null, clashes: [] });
});

test("relate clashes use dirty files in both for same-head non-main pairs", () => {
  const worktrees = [
    { path: "/main", head: "h1", isMain: true, ahead: 0, behind: 0, touchedFiles: ["f1"], dirtyFiles: [{ path: "f1" }] },
    { path: "/a", head: "h1", isMain: false, ahead: 0, behind: 0, touchedFiles: ["f1", "f2"], dirtyFiles: [{ path: "f1" }] },
    { path: "/b", head: "h1", isMain: false, ahead: 0, behind: 0, touchedFiles: ["f1", "f3"], dirtyFiles: [{ path: "f1" }, { path: "f4" }] },
  ];
  const checks = [{ aPath: "/a", bPath: "/b", inside: null, conflict: true }];
  const result = relate(worktrees, checks);
  assert.deepEqual(result.get("/a").clashes, [{ path: "/b", files: ["f1"], conflict: false }]);
  assert.deepEqual(result.get("/b").clashes, [{ path: "/a", files: ["f1"], conflict: false }]);
  assert.deepEqual(result.get("/main").clashes, []);
  assert.equal(result.get("/a").insideOf, null);
});

test("relate clashes use inner dirty files against outer touched files for inside pairs", () => {
  const worktrees = [
    { path: "/a", head: "h1", isMain: false, ahead: 0, behind: 0, touchedFiles: ["d1", "d2"], dirtyFiles: [{ path: "d1" }, { path: "d2" }] },
    { path: "/b", head: "h2", isMain: false, ahead: 0, behind: 0, touchedFiles: ["d1", "z"], dirtyFiles: [{ path: "d2" }] },
    { path: "/c", head: "h3", isMain: false, ahead: 0, behind: 0, touchedFiles: ["o1"], dirtyFiles: [] },
    { path: "/d", head: "h4", isMain: false, ahead: 0, behind: 0, touchedFiles: ["o1", "x"], dirtyFiles: [{ path: "o1" }, { path: "x" }] },
  ];
  const checks = [
    { aPath: "/a", bPath: "/b", inside: "a", conflict: true },
    { aPath: "/c", bPath: "/d", inside: "b", conflict: false },
  ];
  const result = relate(worktrees, checks);
  assert.deepEqual(result.get("/a").clashes, [{ path: "/b", files: ["d1"], conflict: false }]);
  assert.deepEqual(result.get("/b").clashes, [{ path: "/a", files: ["d1"], conflict: false }]);
  assert.deepEqual(result.get("/c").clashes, [{ path: "/d", files: ["o1"], conflict: false }]);
  assert.deepEqual(result.get("/d").clashes, [{ path: "/c", files: ["o1"], conflict: false }]);
});

test("relate clashes intersect touched files, drop empty pairs and sort by path", () => {
  const worktrees = [
    { path: "/a", head: "h1", isMain: false, ahead: 0, behind: 0, touchedFiles: ["f1", "f2"], dirtyFiles: [] },
    { path: "/b", head: "h2", isMain: false, ahead: 0, behind: 0, touchedFiles: ["f2", "f3"], dirtyFiles: [] },
    { path: "/c", head: "h3", isMain: false, ahead: 0, behind: 0, touchedFiles: ["f1"], dirtyFiles: [] },
    { path: "/d", head: "h4", isMain: false, ahead: 0, behind: 0, touchedFiles: ["zz"], dirtyFiles: [] },
  ];
  const checks = [
    { aPath: "/a", bPath: "/b", inside: null, conflict: true },
    { aPath: "/a", bPath: "/d", inside: null, conflict: true },
  ];
  const result = relate(worktrees, checks);
  assert.deepEqual(result.get("/a").clashes, [
    { path: "/b", files: ["f2"], conflict: true },
    { path: "/c", files: ["f1"], conflict: false },
  ]);
  assert.deepEqual(result.get("/b").clashes, [{ path: "/a", files: ["f2"], conflict: true }]);
  assert.deepEqual(result.get("/c").clashes, [{ path: "/a", files: ["f1"], conflict: false }]);
  assert.deepEqual(result.get("/d").clashes, []);
});

test("groupByHead groups equal non-empty heads at the first position and stays stable", () => {
  const nodes = [
    { node: { worktree: { head: "x", id: "1" } } },
    { node: { worktree: { head: "y", id: "2" } } },
    { node: { worktree: { head: "", id: "3" } } },
    { node: { worktree: { head: "x", id: "4" } } },
    { node: { worktree: { head: "", id: "5" } } },
    { node: { worktree: { head: "y", id: "6" } } },
    { node: { worktree: { head: "z", id: "7" } } },
  ];
  const grouped = groupByHead(nodes);
  assert.deepEqual(grouped.map(item => item.node.worktree.id), ["1", "4", "2", "6", "3", "5", "7"]);
  assert.equal(nodes[0].node.worktree.id, "1");
});

test("countUnmerged counts only porcelain unmerged codes", () => {
  const files = [
    { code: "DD", path: "a" },
    { code: "AU", path: "b" },
    { code: "UD", path: "c" },
    { code: "UA", path: "d" },
    { code: "DU", path: "e" },
    { code: "AA", path: "f" },
    { code: "UU", path: "g" },
    { code: "M", path: "h" },
    { code: "??", path: "i" },
    { code: "R", path: "j" },
  ];
  assert.equal(countUnmerged(files), 7);
  assert.equal(countUnmerged([]), 0);
  assert.equal(countUnmerged(null), 0);
});

test("chooseOperation prefers rebase over other in-progress operations", () => {
  assert.equal(chooseOperation({ rebase: true, merge: true, cherryPick: true, revert: true }), "rebase");
  assert.equal(chooseOperation({ merge: true }), "merge");
  assert.equal(chooseOperation({ cherryPick: true }), "cherry-pick");
  assert.equal(chooseOperation({ revert: true }), "revert");
  assert.equal(chooseOperation({}), null);
  assert.equal(chooseOperation(null), null);
});

test("parseTracking maps branches with upstreams and parses ahead, behind and gone", () => {
  const stdout = [
    "main\torigin/main\t",
    "feat\torigin/feat\t[ahead 2]",
    "fix\torigin/fix\t[behind 3]",
    "both\torigin/both\t[ahead 4, behind 5]",
    "old\torigin/old\t[gone]",
    "local\t\t",
    "",
  ].join("\n");
  const result = parseTracking(stdout);
  assert.equal(result.size, 5);
  assert.equal(result.has("local"), false);
  assert.deepEqual(result.get("main"), { name: "origin/main", ahead: 0, behind: 0, gone: false });
  assert.deepEqual(result.get("feat"), { name: "origin/feat", ahead: 2, behind: 0, gone: false });
  assert.deepEqual(result.get("fix"), { name: "origin/fix", ahead: 0, behind: 3, gone: false });
  assert.deepEqual(result.get("both"), { name: "origin/both", ahead: 4, behind: 5, gone: false });
  assert.deepEqual(result.get("old"), { name: "origin/old", ahead: 0, behind: 0, gone: true });
  assert.equal(parseTracking("").size, 0);
});

test("relate adds conflict clashes with main on both sides for conflict mergeState", () => {
  const worktrees = [
    { path: "/main", head: "h0", isMain: true, ahead: 0, behind: 0, touchedFiles: [], dirtyFiles: [] },
    { path: "/a", head: "h1", isMain: false, ahead: 1, behind: 2, mergeState: "conflict", touchedFiles: ["a"], dirtyFiles: [] },
    { path: "/b", head: "h2", isMain: false, ahead: 1, behind: 0, mergeState: "clean", touchedFiles: ["b"], dirtyFiles: [] },
  ];
  const result = relate(worktrees, []);
  assert.deepEqual(result.get("/a").clashes, [{ path: "/main", files: [], conflict: true }]);
  assert.deepEqual(result.get("/main").clashes, [{ path: "/a", files: [], conflict: true }]);
  assert.deepEqual(result.get("/b").clashes, []);
});
