export const CLOSED_GRACE_MS = 15 * 1000;
export const UNATTENDED_GRACE_MS = 30 * 60 * 1000;

export function normalizePathForMatch(value) {
  const text = String(value || "").replace(/\\/g, "/");
  if (text === "/") return text;
  const trimmed = text.replace(/\/+$/, "");
  return /^[a-zA-Z]:/.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

export function isInside(cwd, root) {
  const child = normalizePathForMatch(cwd);
  const parent = normalizePathForMatch(root);
  if (!child || !parent) return false;
  return child === parent || child.startsWith(parent.endsWith("/") ? parent : `${parent}/`);
}

export function primaryRoot(worktrees, fallback) {
  return worktrees.find(wt => wt.isPrimary)?.path || worktrees.find(wt => wt.isMain)?.path || fallback;
}

export function hasUnfinishedWork(wt) {
  return Number(wt.dirtyCount ?? 0) > 0 || Number(wt.ahead ?? 0) > 0 || Number(wt.looseCount ?? 0) > 0 || Boolean(wt.operation);
}

export function triageWorktrees({ worktrees, paneCwds, liveAgentPaths, mainAgents, since, scope, now }) {
  const nextSince = new Map();
  for (const [key, value] of since) {
    if (!key.startsWith(`${scope}|`)) nextSince.set(key, value);
  }
  const removable = [];
  const pending = [];
  const mainWorking = mainAgents.some(status => status === "working" || status === "blocked");
  for (const wt of worktrees) {
    if (wt.isPrimary || wt.isMain || !wt.statusKnown) continue;
    if (wt.hasActiveProcess || liveAgentPaths.has(wt.path) || mainWorking) continue;
    if (paneCwds.some(cwd => isInside(cwd, wt.path))) continue;
    const key = `${scope}|${normalizePathForMatch(wt.path)}`;
    const started = since.get(key) ?? now;
    nextSince.set(key, started);
    const unfinished = hasUnfinishedWork(wt);
    if (wt.locked && !unfinished) continue;
    const grace = unfinished && mainAgents.length === 0 ? CLOSED_GRACE_MS : UNATTENDED_GRACE_MS;
    if (now - started < grace) continue;
    (unfinished ? pending : removable).push(wt);
  }
  return { since: nextSince, removable, pending };
}
