function headOf(wt) {
  return String(wt?.head || "");
}

function touchedOf(wt) {
  return Array.isArray(wt?.touchedFiles) ? wt.touchedFiles.filter(Boolean) : [];
}

function dirtyOf(wt) {
  const files = Array.isArray(wt?.dirtyFiles) ? wt.dirtyFiles : [];
  return files
    .map(file => (typeof file === "string" ? file : file?.path))
    .filter(Boolean);
}

function pairKey(a, b) {
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

function sortedUnique(files) {
  return [...new Set(files.filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

export function overlapPairs(worktrees) {
  const list = (Array.isArray(worktrees) ? worktrees : []).filter(wt => wt && !wt.isMain);
  const pairs = [];
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    const headA = headOf(a);
    if (!headA) continue;
    const touchedA = new Set(touchedOf(a));
    if (!touchedA.size) continue;
    for (let j = i + 1; j < list.length; j++) {
      const b = list[j];
      const headB = headOf(b);
      if (!headB || headB === headA) continue;
      if (!touchedOf(b).some(file => touchedA.has(file))) continue;
      pairs.push({ a: a.path, b: b.path });
      if (pairs.length >= 40) return pairs;
    }
  }
  return pairs;
}

export function relate(worktrees, checks) {
  const list = (Array.isArray(worktrees) ? worktrees : []).filter(wt => wt && wt.path);
  const checkList = Array.isArray(checks) ? checks : [];
  const main = list.find(wt => wt.isMain) ?? null;
  const checkByPair = new Map();
  const insideFromCheck = new Map();
  for (const check of checkList) {
    if (!check || !check.aPath || !check.bPath) continue;
    const key = pairKey(check.aPath, check.bPath);
    if (!checkByPair.has(key)) checkByPair.set(key, check);
    if (check.inside === "a" && check.aPath !== check.bPath) insideFromCheck.set(check.aPath, check.bPath);
    if (check.inside === "b" && check.aPath !== check.bPath) insideFromCheck.set(check.bPath, check.aPath);
  }
  const sameAsByPath = new Map();
  for (const wt of list) {
    const head = headOf(wt);
    const sameAs = head
      ? list
          .filter(other => other.path !== wt.path && headOf(other) === head)
          .map(other => other.path)
          .sort((a, b) => a.localeCompare(b))
      : [];
    sameAsByPath.set(wt.path, sameAs);
  }
  const insideOfByPath = new Map();
  for (const wt of list) {
    const sameAs = sameAsByPath.get(wt.path) ?? [];
    let insideOf = null;
    if (!sameAs.length) {
      if (insideFromCheck.has(wt.path)) {
        insideOf = insideFromCheck.get(wt.path);
      } else if (main && main.path !== wt.path && (wt.ahead ?? 0) === 0 && (wt.behind ?? 0) > 0) {
        insideOf = main.path;
      }
    }
    insideOfByPath.set(wt.path, insideOf);
  }
  const clashesByPath = new Map();
  for (const wt of list) clashesByPath.set(wt.path, []);
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    for (let j = i + 1; j < list.length; j++) {
      const b = list[j];
      if (a.path === b.path) continue;
      const headA = headOf(a);
      const headB = headOf(b);
      const sameHead = Boolean(headA && headB && headA === headB);
      const check = checkByPair.get(pairKey(a.path, b.path));
      const checkInsideA = check?.inside === "a";
      const checkInsideB = check?.inside === "b";
      const aInsideB = checkInsideA || (!checkInsideB && insideOfByPath.get(a.path) === b.path);
      const bInsideA = checkInsideB || (!checkInsideA && insideOfByPath.get(b.path) === a.path);
      let files = [];
      if (sameHead) {
        if (!a.isMain && !b.isMain) {
          const dirtyB = new Set(dirtyOf(b));
          files = sortedUnique(dirtyOf(a).filter(file => dirtyB.has(file)));
        }
      } else if (aInsideB || bInsideA) {
        const inner = aInsideB ? a : b;
        const outer = aInsideB ? b : a;
        const outerTouched = new Set(touchedOf(outer));
        files = sortedUnique(dirtyOf(inner).filter(file => outerTouched.has(file)));
      } else {
        const touchedB = new Set(touchedOf(b));
        files = sortedUnique(touchedOf(a).filter(file => touchedB.has(file)));
      }
      if (!files.length) continue;
      const conflict = Boolean(check?.conflict) && !sameHead && !aInsideB && !bInsideA;
      clashesByPath.get(a.path).push({ path: b.path, files: [...files], conflict });
      clashesByPath.get(b.path).push({ path: a.path, files: [...files], conflict });
    }
  }
  const result = new Map();
  for (const wt of list) {
    const clashes = (clashesByPath.get(wt.path) ?? []).sort((a, b) => a.path.localeCompare(b.path));
    result.set(wt.path, {
      sameAs: sameAsByPath.get(wt.path) ?? [],
      insideOf: insideOfByPath.get(wt.path) ?? null,
      clashes,
    });
  }
  return result;
}

export function groupByHead(nodes) {
  const list = Array.isArray(nodes) ? nodes : [];
  const groups = new Map();
  for (const item of list) {
    const head = String(item?.node?.worktree?.head || "");
    if (!head) continue;
    if (!groups.has(head)) groups.set(head, []);
    groups.get(head).push(item);
  }
  const emitted = new Set();
  const result = [];
  for (const item of list) {
    const head = String(item?.node?.worktree?.head || "");
    if (!head) {
      result.push(item);
      continue;
    }
    if (emitted.has(head)) continue;
    emitted.add(head);
    result.push(...groups.get(head));
  }
  return result;
}
