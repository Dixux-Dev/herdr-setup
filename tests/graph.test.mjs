import test from "node:test";
import assert from "node:assert/strict";
import { layoutGraph, liveNodeMarkup, remoteNodeMarkup } from "../mods/git-graph/graph.js";
import { nodeState } from "../mods/git-graph/state.js";
import { legendItems } from "../mods/git-graph/legend.js";

function hashText(text) {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `${(hash >>> 0).toString(36)}${text.length.toString(36)}`;
}

function baseFixture() {
  const commits = [];
  for (let i = 0; i < 68; i++) {
    commits.push({
      hash: `h${i}`,
      shortHash: `h${i}`,
      parents: i === 0 ? [] : i === 10 ? ["h9", "h3"] : [`h${i - 1}`],
      subject: `commit ${i}`,
      author: "A",
      relDate: "1 day ago",
      relShort: "1d",
      isHead: i === 0,
      headBranch: i === 0 ? "main" : null,
      localBranches: i === 5 ? ["feature", "side"] : [],
      remoteBranches: i === 7 ? ["origin/main"] : [],
      tags: i === 8 ? ["v1"] : [],
    });
  }
  return commits;
}

function liveFixture() {
  const live = [
    { hash: "wt:/a", shortHash: "wt:/a", isLiveWorktree: true, worktree: { path: "/a", branch: "feat-a", head: "h9" }, parents: ["h9"], subject: "feat-a", author: "", relDate: "", relShort: "", headBranch: null, localBranches: [], remoteBranches: [], tags: [] },
    { hash: "wt:/b", shortHash: "wt:/b", isLiveWorktree: true, worktree: { path: "/b", branch: "feat-b", head: "h7" }, parents: ["h7"], subject: "feat-b", author: "", relDate: "", relShort: "", headBranch: null, localBranches: [], remoteBranches: [], tags: [] },
    { hash: "wt:/c", shortHash: "wt:/c", isLiveWorktree: true, worktree: { path: "/c", branch: "feat-c", head: "h3" }, parents: ["h3"], subject: "feat-c", author: "", relDate: "", relShort: "", headBranch: null, localBranches: [], remoteBranches: [], tags: [] },
  ];
  return [...live, ...baseFixture().slice(0, 15)];
}

function liveNode(path, head, relation) {
  const worktree = { path, branch: path.slice(1), head };
  if (relation !== undefined) worktree.relation = relation;
  return {
    hash: `wt:${path}`,
    shortHash: `wt:${path}`,
    isLiveWorktree: true,
    worktree,
    parents: head ? [head] : [],
    subject: path,
    author: "",
    relDate: "",
    relShort: "",
    headBranch: null,
    localBranches: [],
    remoteBranches: [],
    tags: [],
  };
}

function commitNode(hash, parents = []) {
  return {
    hash,
    shortHash: hash,
    parents,
    subject: hash,
    author: "A",
    relDate: "1 day ago",
    relShort: "1d",
    isHead: parents.length === 0,
    headBranch: null,
    localBranches: [],
    remoteBranches: [],
    tags: [],
  };
}

test("layoutGraph matches the original snapshot without live nodes", () => {
  const graph = layoutGraph(baseFixture(), "#111318", new Set(["h4", "h5"]));
  assert.equal(hashText(JSON.stringify(graph)), "2j245m3yxb");
});

test("layoutGraph matches the original snapshot for distinct live nodes without relations", () => {
  const graph = layoutGraph(liveFixture(), "#111318", new Set(["h4", "h5"]));
  assert.equal(hashText(JSON.stringify(graph)), "1de5p2o8xq");
});

test("same-head consecutive live nodes share a lane with a solid connector and capsule behind", () => {
  const commits = [
    liveNode("/a", "h2", { sameAs: ["/b"], insideOf: null, clashes: [] }),
    liveNode("/b", "h2", { sameAs: ["/a"], insideOf: null, clashes: [] }),
    commitNode("h2", ["h1"]),
    commitNode("h1", []),
  ];
  const graph = layoutGraph(commits, "#111318");
  const svg = graph.chunks[0].svg;
  assert.equal(commits[0].col, commits[1].col);
  assert.equal(commits[0].color, commits[1].color);
  assert.ok(svg.includes('<rect x="12" y="4" width="18" height="48" rx="9" fill="#38bdf8" fill-opacity="0.16" stroke="#38bdf8" stroke-opacity="0.7" stroke-width="1.4"/>'));
  assert.ok(svg.includes('<path d="M 21 14 L 21 42" stroke="#38bdf8" stroke-opacity="1"/>'));
  assert.equal((svg.match(/M 21 14 L 21 42/g) ?? []).length, 1);
  assert.equal(svg.includes(" C "), false);
  assert.ok(svg.indexOf("<rect") < svg.indexOf("<path"));
  assert.ok(svg.indexOf("<rect") < svg.indexOf("<circle"));
  assert.equal(graph.graphW, 40);
});

test("live node inside another branch is faded", () => {
  const commits = [
    liveNode("/a", "h2", { sameAs: [], insideOf: "/main", clashes: [] }),
    commitNode("h2", []),
  ];
  const svg = layoutGraph(commits, "#111318").chunks[0].svg;
  assert.ok(svg.includes('r="5.5" fill="#111318" stroke="#38bdf8" stroke-width="2.4" stroke-opacity="0.4"/>'));
});

test("non-conflict clash draws a dashed amber bracket in the right gutter", () => {
  const commits = [
    liveNode("/a", "h1", { sameAs: [], insideOf: null, clashes: [{ path: "/b", files: ["x"], conflict: false }] }),
    liveNode("/b", "h2", { sameAs: [], insideOf: null, clashes: [{ path: "/a", files: ["x"], conflict: false }] }),
    commitNode("h1", []),
    commitNode("h2", []),
  ];
  const graph = layoutGraph(commits, "#111318");
  const svg = graph.chunks[0].svg;
  assert.ok(svg.includes('M 51 14 L 52 14 A 4 4 0 0 1 56 18 L 56 38 A 4 4 0 0 1 52 42 L 51 42'));
  assert.ok(svg.includes('stroke="#f59e0b" stroke-width="1.8" stroke-dasharray="2 3"'));
  assert.ok(svg.includes('width="68"'));
  assert.ok(svg.indexOf("A 4 4 0 0 1 56") < svg.indexOf("<circle cx=\"21\" cy=\"14\""));
});

test("conflict clash draws a solid red bracket with a clear circle and cross", () => {
  const commits = [
    liveNode("/a", "h1", { sameAs: [], insideOf: null, clashes: [{ path: "/b", files: ["x"], conflict: true }] }),
    liveNode("/b", "h2", { sameAs: [], insideOf: null, clashes: [{ path: "/a", files: ["x"], conflict: true }] }),
    commitNode("h1", []),
    commitNode("h2", []),
  ];
  const svg = layoutGraph(commits, "#111318").chunks[0].svg;
  assert.ok(svg.includes('M 51 14 L 52 14 A 4 4 0 0 1 56 18 L 56 38 A 4 4 0 0 1 52 42 L 51 42'));
  assert.ok(svg.includes('stroke="#ef4444" stroke-width="2"/>'));
  assert.ok(svg.includes('<circle cx="56" cy="28" r="5" fill="#111318"/>'));
  assert.ok(svg.includes('<path d="M 53.5 25.5 L 58.5 30.5" stroke="#ef4444" stroke-width="2"/>'));
  assert.ok(svg.includes('<path d="M 58.5 25.5 L 53.5 30.5" stroke="#ef4444" stroke-width="2"/>'));
  assert.equal(svg.includes('stroke="#ef4444" stroke-width="2" stroke-dasharray'), false);
});

test("brackets use separate 9px gutter columns, conflicts first, capped at four", () => {
  const pairs = [
    ["/a", "/b", false],
    ["/a", "/c", true],
    ["/a", "/d", false],
    ["/b", "/c", true],
    ["/b", "/d", false],
    ["/c", "/d", false],
  ];
  const paths = ["/a", "/b", "/c", "/d"];
  const commits = [
    ...paths.map((path, index) => liveNode(path, `h${index + 1}`, {
      sameAs: [],
      insideOf: null,
      clashes: pairs
        .filter(pair => pair[0] === path || pair[1] === path)
        .map(pair => ({
          path: pair[0] === path ? pair[1] : pair[0],
          files: ["x"],
          conflict: pair[2],
        }))
        .sort((a, b) => a.path.localeCompare(b.path)),
    })),
    ...paths.map((_, index) => commitNode(`h${index + 1}`, [])),
  ];
  const graph = layoutGraph(commits, "#111318");
  const svg = graph.chunks[0].svg;
  assert.equal(graph.graphW, 128);
  assert.ok(svg.includes('stroke="#ef4444"'));
  assert.ok(svg.includes('stroke="#f59e0b"'));
  assert.ok(svg.includes("A 4 4 0 0 1 92"));
  assert.ok(svg.includes("A 4 4 0 0 1 101"));
  assert.ok(svg.includes("A 4 4 0 0 1 110"));
  assert.ok(svg.includes("A 4 4 0 0 1 119"));
  assert.equal((svg.match(/stroke-dasharray="2 3"/g) ?? []).length, 2);
  assert.ok(svg.includes('M 87 14 L 88 14 A 4 4 0 0 1 92 18'));
  assert.ok(svg.includes('M 105 14 L 106 14 A 4 4 0 0 1 110 18'));
  assert.equal(svg.includes("A 4 4 0 0 1 128"), false);
});

test("clash between same-capsule members still draws the bracket", () => {
  const commits = [
    liveNode("/a", "h2", { sameAs: ["/b"], insideOf: null, clashes: [{ path: "/b", files: ["x"], conflict: false }] }),
    liveNode("/b", "h2", { sameAs: ["/a"], insideOf: null, clashes: [{ path: "/a", files: ["x"], conflict: false }] }),
    commitNode("h2", ["h1"]),
    commitNode("h1", []),
  ];
  const graph = layoutGraph(commits, "#111318");
  const svg = graph.chunks[0].svg;
  assert.ok(svg.includes('rx="9"'));
  assert.ok(svg.includes("M 33 14 L 34 14 A 4 4 0 0 1 38 18 L 38 38 A 4 4 0 0 1 34 42 L 33 42"));
  assert.ok(svg.includes('stroke="#f59e0b" stroke-width="1.8" stroke-dasharray="2 3"'));
  assert.equal(graph.graphW, 48);
});

test("relations without clashes do not widen the graph", () => {
  const commits = [
    liveNode("/a", "h1", { sameAs: [], insideOf: null, clashes: [] }),
    liveNode("/b", "h2", { sameAs: ["/a"], insideOf: null, clashes: [] }),
    commitNode("h1", []),
    commitNode("h2", []),
  ];
  const graph = layoutGraph(commits, "#111318");
  assert.equal(graph.graphW, 56);
});

test("ready live node markup is byte identical to the legacy circle", () => {
  const markup = liveNodeMarkup(14, 14, "#38bdf8", "#111318", nodeState({}));
  assert.equal(markup, '<circle cx="14" cy="14" r="5.5" fill="#111318" stroke="#38bdf8" stroke-width="2.4"/>');
  const commits = [
    liveNode("/a", "h1", { sameAs: [], insideOf: null, clashes: [] }),
    commitNode("h1", []),
  ];
  const svg = layoutGraph(commits, "#111318").chunks[0].svg;
  assert.ok(svg.includes('<circle cx="21" cy="14" r="5.5" fill="#111318" stroke="#38bdf8" stroke-width="2.4"/>'));
});

test("live node markup draws every kind and shape", () => {
  const color = "#38bdf8";
  const bg = "#111318";
  const dirty = liveNodeMarkup(14, 14, color, bg, nodeState({ dirtyCount: 1 }));
  assert.ok(dirty.includes('<circle cx="14" cy="14" r="5.5" fill="#111318" stroke="#38bdf8" stroke-width="2.4"/>'));
  assert.ok(dirty.includes('<circle cx="14" cy="14" r="2.2" fill="#f59e0b"/>'));

  const stopped = liveNodeMarkup(14, 14, color, bg, nodeState({ operation: "merge" }));
  assert.ok(stopped.includes('<circle cx="14" cy="14" r="6.5" fill="#ef4444"/>'));
  assert.ok(stopped.includes('stroke="#ffffff" stroke-width="1.8" stroke-linecap="round"'));
  assert.ok(stopped.includes('<circle cx="14" cy="16.7" r="0.95" fill="#ffffff"/>'));

  const done = liveNodeMarkup(14, 14, color, bg, nodeState({ contentInMain: true }));
  assert.ok(done.includes('<circle cx="14" cy="14" r="5.5" fill="#111318" stroke="#38bdf8" stroke-width="2.4" stroke-opacity="0.4"/>'));
  assert.ok(done.includes('fill="none" stroke="#34d399" stroke-width="1.6" stroke-linecap="round"'));

  const missing = liveNodeMarkup(14, 14, color, bg, nodeState({ missing: true }));
  assert.ok(missing.includes('<circle cx="14" cy="14" r="5.5" fill="#111318" stroke="#6b7280" stroke-width="1.8" stroke-dasharray="1.5 2.6"/>'));
  assert.equal(missing.includes("<path"), false);
  assert.equal(missing.includes("fill=\"#f59e0b\""), false);

  const diamond = liveNodeMarkup(14, 14, color, bg, nodeState({ detached: true }));
  assert.ok(diamond.includes('<rect x="10.11" y="10.11" width="7.78" height="7.78" rx="1.4" fill="#111318" stroke="#38bdf8" stroke-width="2.4" transform="rotate(45 14 14)"/>'));
  assert.equal(diamond.includes("<circle"), false);

  const doneDiamond = liveNodeMarkup(14, 14, color, bg, nodeState({ detached: true, contentInMain: true }));
  assert.ok(doneDiamond.includes('rx="1.4" fill="#111318" stroke="#38bdf8" stroke-width="2.4" stroke-opacity="0.4" transform="rotate(45 14 14)"'));
  assert.ok(doneDiamond.includes('stroke="#34d399"'));
});

test("layoutGraph renders live worktree states with their marks", () => {
  const dirty = liveNode("/a", "h1", { sameAs: [], insideOf: null, clashes: [] });
  dirty.worktree.dirtyCount = 2;
  const missing = liveNode("/b", "h2", { sameAs: [], insideOf: null, clashes: [] });
  missing.worktree.missing = true;
  const done = liveNode("/c", "h3", { sameAs: [], insideOf: "/main", clashes: [] });
  const stopped = liveNode("/d", "h4", { sameAs: [], insideOf: null, clashes: [] });
  stopped.worktree.operation = "rebase";
  const commits = [
    dirty,
    missing,
    done,
    stopped,
    commitNode("h1", []),
    commitNode("h2", []),
    commitNode("h3", []),
    commitNode("h4", []),
  ];
  const svg = layoutGraph(commits, "#111318").chunks[0].svg;
  assert.ok(svg.includes('r="2.2" fill="#f59e0b"'));
  assert.ok(svg.includes('stroke="#6b7280" stroke-width="1.8" stroke-dasharray="1.5 2.6"'));
  assert.ok(svg.includes('stroke="#34d399" stroke-width="1.6"'));
  assert.ok(svg.includes('r="6.5" fill="#ef4444"'));
});

test("conflict clash with empty files draws a conflict bracket", () => {
  const commits = [
    liveNode("/main", "h1", { sameAs: [], insideOf: null, clashes: [{ path: "/feat", files: [], conflict: true }] }),
    liveNode("/feat", "h2", { sameAs: [], insideOf: null, clashes: [{ path: "/main", files: [], conflict: true }] }),
    commitNode("h1", []),
    commitNode("h2", []),
  ];
  const graph = layoutGraph(commits, "#111318");
  const svg = graph.chunks[0].svg;
  assert.ok(svg.includes('M 51 14 L 52 14 A 4 4 0 0 1 56 18 L 56 38 A 4 4 0 0 1 52 42 L 51 42'));
  assert.ok(svg.includes('stroke="#ef4444" stroke-width="2"/>'));
  assert.ok(svg.includes('<circle cx="56" cy="28" r="5" fill="#111318"/>'));
  assert.ok(svg.includes('<path d="M 53.5 25.5 L 58.5 30.5" stroke="#ef4444" stroke-width="2"/>'));
  assert.ok(svg.includes('<path d="M 58.5 25.5 L 53.5 30.5" stroke="#ef4444" stroke-width="2"/>'));
});

test("legendItems returns ordered standalone svg items with unique ids", () => {
  const items = legendItems("#111318");
  assert.deepEqual(items.map(item => item.id), [
    "ready",
    "dirty",
    "stopped",
    "done",
    "detached",
    "loose",
    "missing",
    "unreadable",
    "replaced",
    "same",
    "overlap",
    "conflict",
    "unpushed",
    "fused",
  ]);
  assert.equal(new Set(items.map(item => item.id)).size, items.length);
  for (const item of items) {
    assert.equal(typeof item.title, "string");
    assert.ok(item.title.length > 0);
    assert.equal(typeof item.detail, "string");
    assert.ok(item.detail.length > 0);
    assert.ok(item.w > 0 && item.h > 0);
    assert.ok(item.svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
    assert.ok(item.svg.endsWith("</svg>"));
  }
  const byId = Object.fromEntries(items.map(item => [item.id, item]));
  assert.deepEqual(
    ["ready", "dirty", "stopped", "done", "detached", "loose", "missing", "unreadable", "replaced", "same", "overlap", "conflict", "unpushed", "fused"].map(id => [byId[id].title, byId[id].detail]),
    [
      ["Ready", "No loose changes"],
      ["Unsaved changes", "Files not committed yet"],
      ["Stopped halfway", "A merge, rebase or bisect is still open"],
      ["Already included", "Nothing left to merge"],
      ["No branch", "Just looking at an old commit"],
      ["Commits at risk", "On no branch: create one to keep them"],
      ["Folder missing", "Only the record remains"],
      ["Cannot read", "Git fails in that folder"],
      ["Replaced", "A newer copy is already merged"],
      ["Same commit", "Identical branches"],
      ["Same files", "Git can join them"],
      ["Conflict", "You will have to choose"],
      ["Not pushed yet", "Everything above the cloud"],
      ["Merge", "Two lines joined in one commit"],
    ],
  );
  for (const id of ["ready", "dirty", "stopped", "done", "detached", "missing"]) {
    assert.equal(byId[id].w, 28);
    assert.equal(byId[id].h, 28);
    assert.ok(byId[id].svg.includes('width="28" height="28" viewBox="0 0 28 28"'));
  }
  assert.ok(byId.ready.svg.includes('<circle cx="14" cy="14" r="5.5" fill="#111318" stroke="#38bdf8" stroke-width="2.4"/>'));
  assert.ok(byId.dirty.svg.includes('r="2.2" fill="#f59e0b"'));
  assert.ok(byId.stopped.svg.includes('r="6.5" fill="#ef4444"'));
  assert.ok(byId.done.svg.includes('stroke="#34d399"'));
  assert.ok(byId.detached.svg.includes("rotate(45 14 14)"));
  assert.ok(byId.missing.svg.includes('stroke-dasharray="1.5 2.6"'));
  assert.ok(byId.same.svg.includes('rx="9"'));
  assert.ok(byId.overlap.svg.includes('stroke="#f59e0b" stroke-width="1.8" stroke-dasharray="2 3"'));
  assert.ok(byId.conflict.svg.includes('stroke="#ef4444" stroke-width="2"/>'));
  assert.ok(byId.fused.svg.includes('r="7"'));
});

test("commits that are only local are hollow and the remote tip is a cloud", () => {
  const plain = hash => ({ hash, parents: [], localBranches: [], remoteBranches: [], tags: [] });
  const list = [{ ...plain("u"), parents: ["r"], isHead: true }, plain("r")];
  const svg = layoutGraph(list, "#000000", new Set(["u"]), "r").chunks[0].svg;
  assert.match(svg, /r="4.6" fill="#000000"/);
  assert.ok(svg.includes(remoteNodeMarkup(21, 42, "#000000")));
  assert.ok(!layoutGraph(list, "#000000").chunks[0].svg.includes(remoteNodeMarkup(21, 42, "#000000")));
});
