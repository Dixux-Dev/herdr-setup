const UNMERGED_CODES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

export function countUnmerged(files) {
  const list = Array.isArray(files) ? files : [];
  let count = 0;
  for (const entry of list) {
    const code = String(typeof entry === "string" ? entry : entry?.code ?? "").trim();
    if (UNMERGED_CODES.has(code)) count++;
  }
  return count;
}

export function parseTracking(stdout) {
  const result = new Map();
  for (const raw of String(stdout ?? "").replace(/\r\n/g, "\n").split("\n")) {
    if (!raw.trim()) continue;
    const parts = raw.split("\t");
    const branch = (parts[0] || "").trim();
    const upstream = (parts[1] || "").trim();
    const track = (parts[2] || "").trim();
    if (!branch || !upstream) continue;
    const aheadMatch = /ahead (\d+)/.exec(track);
    const behindMatch = /behind (\d+)/.exec(track);
    result.set(branch, {
      name: upstream,
      ahead: aheadMatch ? Number(aheadMatch[1]) : 0,
      behind: behindMatch ? Number(behindMatch[1]) : 0,
      gone: track.includes("gone"),
    });
  }
  return result;
}

function parseSignatures(stdout) {
  return String(stdout ?? "").split(/\r?\n/).filter(Boolean).map(line => {
    const split = line.indexOf("\u001f");
    return { hash: line.slice(0, split), signature: line.slice(split + 1) };
  });
}

export function matchReplaced(branchLog, baseLog) {
  const mine = parseSignatures(branchLog);
  if (!mine.length) return null;
  const available = new Map();
  for (const { hash, signature } of parseSignatures(baseLog)) {
    if (!available.has(signature)) available.set(signature, []);
    available.get(signature).push(hash);
  }
  let tip = null;
  for (const { signature } of mine) {
    const copy = available.get(signature)?.shift();
    if (!copy) return null;
    tip ??= copy;
  }
  return { tip, count: mine.length };
}

export function landingCommit(tip, firstParents, descendants) {
  if (firstParents.includes(tip)) return tip;
  const after = new Set(descendants);
  return firstParents.filter(hash => after.has(hash)).pop() ?? null;
}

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
      if (a.path === b.path || a.replacedBy || b.replacedBy) continue;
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
  if (main) {
    for (const wt of list) {
      if (wt.isMain || wt.replacedBy || wt.mergeState !== "conflict" || wt.path === main.path) continue;
      const addOrReplace = (ownerPath, otherPath) => {
        const clashes = clashesByPath.get(ownerPath);
        if (!clashes) return;
        const entry = { path: otherPath, files: [], conflict: true };
        const index = clashes.findIndex(clash => clash.path === otherPath);
        if (index >= 0) clashes[index] = entry;
        else clashes.push(entry);
      };
      addOrReplace(wt.path, main.path);
      addOrReplace(main.path, wt.path);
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
