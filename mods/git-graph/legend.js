import { layoutGraph, liveNodeMarkup, PALETTE } from "./graph.js";
import { nodeState } from "./state.js";

const ICON_COLOR = PALETTE[0];

function live(path, head, relation) {
  const worktree = { path, branch: path.slice(1), head };
  if (relation) worktree.relation = relation;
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

function commit(hash, parents = [], extra = {}) {
  return {
    hash,
    shortHash: hash,
    parents,
    subject: hash,
    author: "A",
    relDate: "1 day ago",
    relShort: "1d",
    isHead: false,
    headBranch: null,
    localBranches: [],
    remoteBranches: [],
    tags: [],
    ...extra,
  };
}

function singleSvg(bgHex, worktree) {
  const markup = liveNodeMarkup(14, 14, ICON_COLOR, bgHex, nodeState(worktree));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 28 28">${markup}</svg>`;
}

function layoutSvg(commits, bgHex, unpushed, remoteTip) {
  const graph = layoutGraph(commits, bgHex, unpushed, remoteTip);
  return { svg: graph.chunks[0].svg, w: graph.graphW, h: graph.totalH };
}

function clashPair(pathA, headA, pathB, headB, conflict) {
  return [
    live(pathA, headA, {
      sameAs: [],
      insideOf: null,
      clashes: [{ path: pathB, files: ["x"], conflict }],
    }),
    live(pathB, headB, {
      sameAs: [],
      insideOf: null,
      clashes: [{ path: pathA, files: ["x"], conflict }],
    }),
    commit(headA),
    commit(headB),
  ];
}

export function legendItems(bgHex) {
  const items = [];
  const single = (id, title, detail, worktree) => {
    items.push({ id, title, detail, svg: singleSvg(bgHex, worktree), w: 28, h: 28 });
  };
  const multi = (id, title, detail, commits, unpushed, remoteTip) => {
    items.push({ id, title, detail, ...layoutSvg(commits, bgHex, unpushed, remoteTip) });
  };
  single("ready", "Ready", "No loose changes", {});
  single("dirty", "Unsaved changes", "Files not committed yet", { dirtyCount: 1 });
  single("stopped", "Stopped halfway", "A merge, rebase or bisect is still open", { operation: "merge" });
  single("done", "Already included", "Nothing left to merge", { contentInMain: true });
  single("detached", "No branch", "Just looking at an old commit", { detached: true });
  single("loose", "Commits at risk", "On no branch: create one to keep them", { detached: true, looseCount: 1 });
  single("missing", "Folder missing", "Only the record remains", { missing: true });
  single("unreadable", "Cannot read", "Git fails in that folder", { unreadable: true });
  multi("replaced", "Replaced", "A newer copy is already merged", [
    { ...live("/a", "h1"), worktree: { path: "/a", branch: "a", head: "h1", replacedBy: { landing: "m" } } },
    commit("m", ["b"], { isHead: true, headBranch: "main" }),
    commit("h1"),
  ]);
  multi("same", "Same commit", "Identical branches", [
    live("/a", "h1", { sameAs: ["/b"], insideOf: null, clashes: [] }),
    live("/b", "h1", { sameAs: ["/a"], insideOf: null, clashes: [] }),
    commit("h1"),
  ]);
  multi("overlap", "Same files", "Git can join them", clashPair("/a", "h1", "/b", "h2", false));
  multi("conflict", "Conflict", "You will have to choose", clashPair("/a", "h1", "/b", "h2", true));
  multi("unpushed", "Not pushed yet", "Everything above the cloud", [
    commit("u2", ["u1"]),
    commit("u1", ["r"]),
    commit("r", []),
  ], new Set(["u1", "u2"]), "r");
  multi("fused", "Merge", "Two lines joined in one commit", [
    commit("m", ["a", "b"], { isHead: true, headBranch: "main" }),
    commit("a"),
    commit("b"),
  ]);
  return items;
}
