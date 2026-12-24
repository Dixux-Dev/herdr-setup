import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import "./helpers/herdr.mjs";

const { default: GitGraph } = await import("../mods/git-graph/main.js");

function sample() {
  const root = mkdtempSync(join(tmpdir(), "closed-worktree-"));
  const env = {
    ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_SEQUENCE_EDITOR: "sed -i '1i break'",
  };
  const git = (cwd, ...args) => execFileSync("git", args, { cwd: join(root, cwd), env, stdio: "pipe" });
  const commit = (cwd, file) => {
    writeFileSync(join(root, cwd, file), file);
    git(cwd, "add", file);
    git(cwd, "commit", "-qm", file);
  };
  git("", "init", "-qb", "main", "repo");
  commit("repo", "one");
  return { root, git, commit };
}

async function close(root, folder, branch) {
  globalThis.herdrStub.dialogs = [];
  const view = new GitGraph();
  view.repoRoot = join(root, "repo");
  view.worktrees = [{ path: join(root, "repo"), isPrimary: true, branch: "main" }];
  view.handlingClosedWorktrees = new Set();
  view.announcedWorktrees = new Set();
  view.loadWorktrees = async () => {};
  let job = null;
  const cx = { notify() {}, spawn: run => { job = run(cx); } };
  view.handleClosedWorktree({ path: join(root, folder), branch, repoRoot: view.repoRoot, baseBranch: "main", machine: null }, cx);
  await job;
  return { kept: existsSync(join(root, folder)), dialog: globalThis.herdrStub.dialogs[0] ?? null };
}

test("closing a tab only removes worktrees with nothing to lose", async () => {
  const { root, git, commit } = sample();
  try {
    git("repo", "worktree", "add", "-q", "--detach", "../loose");
    commit("loose", "two");
    git("repo", "worktree", "add", "-q", "-b", "task", "../paused");
    commit("paused", "three");
    git("paused", "rebase", "-i", "HEAD~1");
    git("repo", "worktree", "add", "-q", "--detach", "../empty");

    const loose = await close(root, "loose", null);
    assert.equal(loose.kept, true);
    assert.deepEqual([loose.dialog.detached, loose.dialog.ahead], [true, 1]);

    const paused = await close(root, "paused", null);
    assert.equal(paused.kept, true);
    assert.deepEqual([paused.dialog.operation, paused.dialog.branch, paused.dialog.detached], ["rebase", "task", true]);

    assert.deepEqual(await close(root, "empty", null), { kept: false, dialog: null });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("closing a tab keeps ignored files that exist nowhere else", async () => {
  const { root, git } = sample();
  const put = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const add = name => git("repo", "worktree", "add", "-q", "-b", name, `../${name}`);
  try {
    put("repo/.gitignore", ".env\nnode_modules/\ndata/\n");
    git("repo", "add", ".gitignore");
    git("repo", "commit", "-qm", "ignore");
    put("repo/.env", "A=1");

    add("changed");
    put("changed/.env", "A=2");
    add("folder");
    put("folder/data/local.db", "rows");
    add("copied");
    put("copied/.env", "A=1");
    put("copied/packages/app/node_modules/x/index.js", "x");
    add("unique");
    put("unique/packages/app/.env", "B=1");

    for (const name of ["changed", "folder", "unique"]) {
      globalThis.herdrStub.notices = [];
      assert.equal((await close(root, name, name)).kept, true, name);
      assert.equal(globalThis.herdrStub.notices.length, 1, name);
      assert.match(git("repo", "branch", "--list", name).toString(), new RegExp(name));
    }
    assert.match(globalThis.herdrStub.notices[0].body, /packages\/app\/\.env/);

    globalThis.herdrStub.notices = [];
    assert.equal((await close(root, "copied", "copied")).kept, false);
    assert.equal(globalThis.herdrStub.notices.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
