import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

globalThis.herdrStub = {
  exec: (command, args, options = {}) => new Promise(resolve => {
    execFile(command, args, { cwd: options.cwd, timeout: options.timeout }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === "number" ? error.code : -1) : 0, stdout, stderr });
    });
  }),
  readTextFile: async path => existsSync(path) ? readFileSync(path, "utf8") : null,
  openOverlay: options => globalThis.herdrStub.dialogs.push(options.props),
  dialogs: [],
};

const names = {
  "gpui-kit": ["div", "svg", "image", "h_flex", "v_flex"],
  "gpui-base": ["ScrollHandle", "div", "svg", "image", "h_flex", "v_flex"],
  herdr: ["theme", "run", "notify", "appHome", "shared", "setShared", "writeTextFile", "window"],
};
const stub = name => [
  "const none = () => undefined;",
  "export class View {}",
  ...names[name].map(item => `export const ${item} = none;`),
  ...(name === "herdr" ? [
    "export const { exec, readTextFile, openOverlay } = globalThis.herdrStub;",
    "export const spaces = () => [], panes = () => [], agents = () => [], checking = () => false;",
  ] : []),
].join("\n");
registerHooks({
  resolve: (specifier, context, next) => names[specifier]
    ? { url: `data:text/javascript,${encodeURIComponent(stub(specifier))}`, shortCircuit: true }
    : next(specifier, context),
});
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
