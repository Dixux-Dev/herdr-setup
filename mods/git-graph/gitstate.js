export const OPERATION_FILES = [
  "rebase-merge/head-name",
  "rebase-apply/head-name",
  "rebase-apply/applying",
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_LOG",
  "BISECT_START",
];

function branchName(text) {
  const value = String(text ?? "").trim().replace(/^refs\/heads\//, "");
  return !value || value === "detached HEAD" || /^[0-9a-f]{40,64}$/.test(value) ? null : value;
}

export function readOperation(files) {
  const has = name => files[name] !== null && files[name] !== undefined;
  if (has("rebase-merge/head-name")) return { operation: "rebase", branch: branchName(files["rebase-merge/head-name"]) };
  if (has("rebase-apply/applying")) return { operation: "patch", branch: null };
  if (has("rebase-apply/head-name")) return { operation: "rebase", branch: branchName(files["rebase-apply/head-name"]) };
  if (has("MERGE_HEAD")) return { operation: "merge", branch: null };
  if (has("CHERRY_PICK_HEAD")) return { operation: "cherry-pick", branch: null };
  if (has("REVERT_HEAD")) return { operation: "revert", branch: null };
  if (has("BISECT_LOG")) return { operation: "bisect", branch: branchName(files.BISECT_START) };
  return { operation: null, branch: null };
}

export function detectBaseBranch({ refs, configured, remoteDefault, primaryBranch, currentBranch }) {
  const names = new Set(String(refs ?? "").split(/\r?\n/).map(line => line.trim().split(/\s+/).pop()).filter(Boolean));
  const local = name => names.has(`refs/heads/${name}`);
  const remote = String(remoteDefault ?? "").trim();
  const remoteName = remote.slice(remote.indexOf("/") + 1);
  if (configured && local(configured)) return configured;
  if (remote && local(remoteName)) return remoteName;
  for (const name of ["main", "master"]) if (local(name)) return name;
  if (remote && names.has(`refs/remotes/${remote}`)) return remote;
  for (const name of ["main", "master"]) if (names.has(`refs/remotes/origin/${name}`)) return `origin/${name}`;
  for (const name of ["trunk", "develop"]) if (local(name)) return name;
  if (primaryBranch) return primaryBranch;
  return currentBranch && currentBranch !== "HEAD" ? currentBranch : null;
}

export function parseRemoteRefs(stdout) {
  const refs = new Map();
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    const [name, hash] = line.trim().split("\t");
    if (name && hash && name.includes("/") && !name.endsWith("/HEAD")) refs.set(name, hash);
  }
  return refs;
}

export function sameNameRemote(branch, remoteRefs) {
  const matches = [...remoteRefs.keys()].filter(name => name.slice(name.indexOf("/") + 1) === branch);
  return matches.find(name => name.startsWith("origin/")) ?? matches[0] ?? null;
}
