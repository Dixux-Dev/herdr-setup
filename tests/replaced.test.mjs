import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./helpers/herdr.mjs";
import { layoutGraph } from "../mods/git-graph/graph.js";
import { landingCommit, matchReplaced } from "../mods/git-graph/relations.js";
import { nodeState } from "../mods/git-graph/state.js";

const { default: GitGraph } = await import("../mods/git-graph/main.js");

test("a branch is replaced only when every commit has its own copy", () => {
  const log = (...rows) => rows.map(([hash, title]) => `${hash}\u001f1\u001fa@b\u001f${title}`).join("\n");
  assert.deepEqual(matchReplaced(log(["a2", "two"], ["a1", "one"]), log(["m", "merge"], ["b2", "two"], ["b1", "one"])), { tip: "b2", count: 2 });
  assert.equal(matchReplaced(log(["a3", "three"], ["a1", "one"]), log(["b1", "one"])), null);
  assert.equal(matchReplaced(log(["a2", "wip"], ["a1", "wip"]), log(["b1", "wip"])), null);
  assert.equal(matchReplaced("", log(["b1", "one"])), null);
});

test("the landing is the first commit of main that contains the copy", () => {
  assert.equal(landingCommit("b2", ["later", "merge", "older"], ["later", "merge"]), "merge");
  assert.equal(landingCommit("b2", ["later", "b2"], ["later"]), "b2");
  assert.equal(landingCommit("b2", [], []), null);
});

test("the graph links the replaced branch to the commit where it landed", () => {
  const live = { hash: "wt:/a", isLiveWorktree: true, parents: ["h"], worktree: { path: "/a", head: "h", replacedBy: { landing: "m" } } };
  const row = (hash, parents = []) => ({ hash, parents, localBranches: [], remoteBranches: [], tags: [] });
  const svg = layoutGraph([live, row("m"), row("h")], "#000000").chunks[0].svg;
  assert.equal(svg.split('stroke-dasharray="0.1 5"').length, 2);
  const absent = { ...live, worktree: { ...live.worktree, replacedBy: { landing: "gone" } } };
  assert.ok(!layoutGraph([absent, row("m"), row("h")], "#000000").chunks[0].svg.includes('stroke-dasharray="0.1 5"'));
});

test("a rebased and merged branch is replaced until it gets new work", async () => {
  const root = mkdtempSync(join(tmpdir(), "replaced-"));
  const env = {
    ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
  };
  const git = (cwd, ...args) => execFileSync("git", args, { cwd: join(root, cwd), env, stdio: "pipe" }).toString().trim();
  const write = (cwd, file, text) => {
    writeFileSync(join(root, cwd, file), text);
    git(cwd, "add", file);
  };
  try {
    git("", "init", "-qb", "main", "repo");
    write("repo", "file", "base");
    git("repo", "commit", "-qm", "base");
    git("repo", "worktree", "add", "-q", "-b", "old", "../old");
    write("old", "file", "old");
    git("old", "commit", "-qm", "change");
    write("repo", "file", "main");
    git("repo", "commit", "-qm", "main change");
    git("repo", "switch", "-qc", "new");
    write("repo", "file", "resolved");
    git("repo", "commit", "-qC", "old");
    git("repo", "switch", "-q", "main");
    git("repo", "merge", "-q", "--no-ff", "--no-edit", "new");
    const merge = git("repo", "rev-parse", "HEAD");
    write("repo", "other", "later");
    git("repo", "commit", "-qm", "later");

    const read = async () => {
      const list = [["repo", "main"], ["old", "old"]].map(([folder, branch], index) => ({
        path: join(root, folder), branch, head: git(folder, "rev-parse", "HEAD"), isPrimary: index === 0, detached: false, missing: false, locked: false,
      }));
      const result = await new GitGraph().fetchWorktreesData(list, join(root, "repo"), null, "main");
      return { main: result.find(wt => wt.branch === "main"), old: result.find(wt => wt.branch === "old") };
    };

    const replaced = await read();
    assert.equal(replaced.old.mergeState, "conflict");
    assert.deepEqual([replaced.old.replacedBy.landing, replaced.old.replacedBy.count], [merge, 1]);
    assert.equal(nodeState(replaced.old).kind, "done");
    assert.deepEqual([replaced.old.relation.clashes, replaced.main.relation.clashes], [[], []]);

    writeFileSync(join(root, "old", "loose"), "x");
    const dirty = await read();
    assert.equal(dirty.old.replacedBy, null);
    assert.equal(nodeState(dirty.old).kind, "dirty");

    git("old", "add", "loose");
    git("old", "commit", "-qm", "new work");
    const extended = await read();
    assert.equal(extended.old.replacedBy, null);
    assert.equal(extended.old.relation.clashes[0].conflict, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
