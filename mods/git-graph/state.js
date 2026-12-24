export function nodeState(wt) {
  const worktree = wt ?? {};
  const relation = worktree.relation ?? {};
  const sameAs = Array.isArray(relation.sameAs) ? relation.sameAs : [];
  const shape = worktree.detached && !worktree.operation ? "diamond" : "circle";
  const stopped = Boolean(worktree.operation) || Number(worktree.unmergedCount ?? 0) > 0;
  const dirty = Number(worktree.dirtyCount ?? 0) > 0;
  const done = Boolean(
    !worktree.isMain &&
      (worktree.replacedBy || ((relation.insideOf || worktree.contentInMain) && sameAs.length === 0)),
  );
  let kind = "ready";
  if (worktree.missing) kind = "missing";
  else if (worktree.unreadable) kind = "unreadable";
  else if (stopped) kind = "stopped";
  else if (dirty) kind = "dirty";
  else if (Number(worktree.looseCount ?? 0) > 0) kind = "loose";
  else if (done) kind = "done";
  const mark = kind === "stopped" ? "bang" : kind === "dirty" ? "dot" : kind === "done" ? "check" : null;
  return { kind, shape, mark, faded: kind === "done" };
}
