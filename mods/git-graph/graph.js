import { nodeState } from "./state.js";

export const ROW_HEIGHT = 28;
export const LANE_WIDTH = 18;
export const PAD_L = 12;
export const PAD_R = 8;
export const CHUNK_ROWS = 60;
export const PALETTE = ["#38bdf8", "#c084fc", "#34d399", "#fbbf24", "#f87171", "#2dd4bf", "#f472b6", "#60a5fa"];

function pairKey(a, b) {
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

export function liveNodeMarkup(cx, cy, color, bgHex, state) {
  const kind = state?.kind ?? "ready";
  const shape = state?.shape ?? "circle";
  const base = (fill, stroke, width, extra = "") => {
    if (shape === "diamond") {
      const x = cx - 3.89;
      const y = cy - 3.89;
      return `<rect x="${x}" y="${y}" width="7.78" height="7.78" rx="1.4" fill="${fill}" stroke="${stroke}" stroke-width="${width}"${extra} transform="rotate(45 ${cx} ${cy})"/>`;
    }
    return `<circle cx="${cx}" cy="${cy}" r="5.5" fill="${fill}" stroke="${stroke}" stroke-width="${width}"${extra}/>`;
  };
  if (kind === "missing") {
    return base(bgHex, "#6b7280", 1.8, ' stroke-dasharray="1.5 2.6"');
  }
  if (kind === "unreadable") {
    return `<circle cx="${cx}" cy="${cy}" r="6.5" fill="${bgHex}" stroke="#9ca3af" stroke-width="1.6"/>` +
      `<path d="M ${cx - 1.9} ${cy - 1.5} A 1.9 1.9 0 1 1 ${cx} ${cy + 0.5} L ${cx} ${cy + 0.9}" fill="none" stroke="#9ca3af" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>` +
      `<circle cx="${cx}" cy="${cy + 3.4}" r="0.85" fill="#9ca3af"/>`;
  }
  if (kind === "loose") {
    return base("#f59e0b", "#f59e0b", 2.4);
  }
  if (kind === "stopped") {
    return `<circle cx="${cx}" cy="${cy}" r="6.5" fill="#ef4444"/>` +
      `<path d="M ${cx} ${cy - 3} L ${cx} ${cy + 0.4}" stroke="#ffffff" stroke-width="1.8" stroke-linecap="round"/>` +
      `<circle cx="${cx}" cy="${cy + 2.7}" r="0.95" fill="#ffffff"/>`;
  }
  if (kind === "dirty") {
    return base(bgHex, color, 2.4) + `<circle cx="${cx}" cy="${cy}" r="2.2" fill="#f59e0b"/>`;
  }
  if (kind === "done") {
    return base(bgHex, color, 2.4, ' stroke-opacity="0.4"') +
      `<path d="M ${cx - 2.4} ${cy + 0.1} L ${cx - 0.7} ${cy + 1.8} L ${cx + 2.3} ${cy - 1.8}" fill="none" stroke="#34d399" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`;
  }
  return base(bgHex, color, 2.4);
}

export function remoteNodeMarkup(cx, cy, bgHex) {
  return `<path d="M ${cx - 5} ${cy + 5} A 3.6 3.6 0 0 1 ${cx - 5} ${cy - 2} A 4.8 4.8 0 0 1 ${cx + 4} ${cy - 3} A 4 4 0 0 1 ${cx + 4.5} ${cy + 5} Z" fill="#38bdf8" stroke="${bgHex}" stroke-width="1.5" stroke-linejoin="round"/>`;
}

export function layoutGraph(commits, bgHex, unpushedHashes = new Set(), remoteTip = null) {
  const lanes = [];
  let nextColorIdx = 0;
  let maxLanes = 0;
  let lastLive = null;
  const segments = [];
  const nodes = [];
  const totalH = commits.length * ROW_HEIGHT;
  const xFor = lane => PAD_L + lane * LANE_WIDTH + LANE_WIDTH / 2;
  const colorFor = index => PALETTE[index % PALETTE.length];
  const dashAttr = dashed => (dashed ? ' stroke-dasharray="3.5 2.5" stroke-opacity="0.48"' : ' stroke-opacity="1"');
  const line = (x1, y1, x2, y2, color, dashed) => ({
    markup: `<path d="M ${x1} ${y1} L ${x2} ${y2}" stroke="${color}"${dashAttr(dashed)}/>`,
    y1,
    y2,
  });
  const curve = (x1, y1, x2, y2, color, dashed) => {
    const midY = (y1 + y2) / 2;
    return {
      markup: `<path d="M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}" stroke="${color}"${dashAttr(dashed)}/>`,
      y1,
      y2,
    };
  };
  for (let index = 0; index < commits.length; index++) {
    const commit = commits[index];
    const y = index * ROW_HEIGHT + ROW_HEIGHT / 2;
    const drawOut = index < commits.length - 1;
    const liveHead = commit.isLiveWorktree ? String(commit.worktree?.head ?? "") : "";
    const nextCommit = commits[index + 1] ?? null;
    const nextHead = nextCommit?.isLiveWorktree ? String(nextCommit.worktree?.head ?? "") : "";
    const nextSamePlace = Boolean(commit.isLiveWorktree && liveHead && nextCommit?.isLiveWorktree && liveHead === nextHead);
    const samePlace = Boolean(commit.isLiveWorktree && liveHead && lastLive && lastLive.head === liveHead);
    let col;
    let lane;
    if (samePlace) {
      col = lastLive.col;
      lane = { hash: commit.hash, colorIdx: lastLive.colorIdx, dashed: true };
      lanes[col] = lane;
    } else {
      col = lanes.findIndex(lane => lane && lane.hash === commit.hash);
      if (col === -1) {
        col = lanes.findIndex(item => item === null);
        if (col === -1) {
          col = lanes.length;
          lanes.push(null);
        }
        lane = { hash: commit.hash, colorIdx: nextColorIdx++ % PALETTE.length, dashed: Boolean(commit.isLiveWorktree) };
        lanes[col] = lane;
      } else {
        lane = lanes[col];
      }
    }
    const laneColorIdx = lane.colorIdx;
    commit.col = col;
    commit.color = colorFor(lane.colorIdx);
    commit.graphX = xFor(col);
    commit.graphY = y;
    for (let laneIndex = 0; laneIndex < lanes.length; laneIndex++) {
      if (laneIndex === col || !lanes[laneIndex] || lanes[laneIndex].hash !== commit.hash) continue;
      const duplicateLane = lanes[laneIndex];
      segments.push(curve(xFor(laneIndex), y - ROW_HEIGHT, xFor(col), y, colorFor(duplicateLane.colorIdx), duplicateLane.dashed));
      lanes[laneIndex] = null;
    }
    const primary = commit.parents[0] ?? null;
    const outgoingDashed = Boolean(commit.isLiveWorktree);
    const parentLanes = [];
    if (primary) {
      for (let laneIndex = 0; laneIndex < lanes.length; laneIndex++) {
        if (laneIndex !== col && lanes[laneIndex] && lanes[laneIndex].hash === primary) {
          parentLanes.push(laneIndex);
        }
      }
    }
    const leftmostMatch = parentLanes.length ? parentLanes[0] : -1;
    const colWins = !primary || leftmostMatch === -1 || col < leftmostMatch || (lanes[leftmostMatch].dashed && !outgoingDashed);
    if (primary && colWins) {
      const replaced = parentLanes.map(laneIndex => ({ laneIndex, lane: lanes[laneIndex] }));
      lanes[col] = { hash: primary, colorIdx: lane.colorIdx, dashed: outgoingDashed };
      if (drawOut) segments.push(line(xFor(col), y, xFor(col), y + ROW_HEIGHT, colorFor(lane.colorIdx), nextSamePlace ? false : outgoingDashed));
      for (const item of replaced) {
        if (drawOut) segments.push(curve(xFor(item.laneIndex), y, xFor(col), y + ROW_HEIGHT, colorFor(item.lane.colorIdx), item.lane.dashed));
        lanes[item.laneIndex] = null;
      }
    } else if (nextSamePlace && drawOut) {
      segments.push(line(xFor(col), y, xFor(col), y + ROW_HEIGHT, colorFor(laneColorIdx), false));
    }
    if (drawOut) {
      for (let laneIndex = 0; laneIndex < lanes.length; laneIndex++) {
        if (laneIndex === col || !lanes[laneIndex]) continue;
        const otherLane = lanes[laneIndex];
        segments.push(line(xFor(laneIndex), y, xFor(laneIndex), y + ROW_HEIGHT, colorFor(otherLane.colorIdx), otherLane.dashed));
      }
    }
    if (!primary) {
      lanes[col] = null;
    } else {
      if (!colWins) {
        if (drawOut) segments.push(curve(xFor(col), y, xFor(leftmostMatch), y + ROW_HEIGHT, colorFor(lane.colorIdx), outgoingDashed));
        lanes[col] = null;
      }
      const handled = new Set([primary]);
      for (let parentIndex = 1; parentIndex < commit.parents.length; parentIndex++) {
        const parent = commit.parents[parentIndex];
        if (handled.has(parent)) continue;
        handled.add(parent);
        let target = lanes.findIndex(item => item && item.hash === parent);
        if (target === col) continue;
        const parentDashed = Boolean(commit.isLiveWorktree);
        if (target !== -1) {
          if (drawOut) segments.push(curve(xFor(col), y, xFor(target), y + ROW_HEIGHT, colorFor(lanes[target].colorIdx), parentDashed || lanes[target].dashed));
        } else {
          target = lanes.findIndex(item => item === null);
          if (target === -1) {
            target = lanes.length;
            lanes.push(null);
          }
          const colorIdx = nextColorIdx++ % PALETTE.length;
          lanes[target] = { hash: parent, colorIdx, dashed: parentDashed };
          if (drawOut) segments.push(curve(xFor(col), y, xFor(target), y + ROW_HEIGHT, colorFor(colorIdx), parentDashed));
        }
      }
    }
    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
    maxLanes = Math.max(maxLanes, lanes.length, col + 1);
    const cx = xFor(commit.col);
    const cy = y;
    let nodeMarkup;
    if (commit.isLiveWorktree) {
      nodeMarkup = liveNodeMarkup(cx, cy, commit.color, bgHex, nodeState(commit.worktree));
    } else if (remoteTip && commit.hash === remoteTip) {
      nodeMarkup = (commit.isHead ? `<circle cx="${cx}" cy="${cy}" r="9.5" fill="none" stroke="${commit.color}" stroke-opacity="0.55" stroke-width="1.5"/>` : "") + remoteNodeMarkup(cx, cy, bgHex);
    } else if (commit.isHead && unpushedHashes.has(commit.hash)) {
      nodeMarkup = `<circle cx="${cx}" cy="${cy}" r="8.2" fill="none" stroke="${commit.color}" stroke-opacity="0.55" stroke-width="1.5"/>` +
        `<circle cx="${cx}" cy="${cy}" r="4.6" fill="${bgHex}" stroke="${commit.color}" stroke-width="2"/>`;
    } else if (commit.isHead) {
      nodeMarkup = `<circle cx="${cx}" cy="${cy}" r="8.2" fill="none" stroke="${commit.color}" stroke-opacity="0.55" stroke-width="1.5"/>` +
        `<circle cx="${cx}" cy="${cy}" r="5.5" fill="${commit.color}" stroke="#111318" stroke-width="1.5"/>`;
    } else if (unpushedHashes.has(commit.hash)) {
      nodeMarkup = `<circle cx="${cx}" cy="${cy}" r="4.2" fill="${bgHex}" stroke="${commit.color}" stroke-width="2"/>` +
        `<circle cx="${cx}" cy="${cy}" r="1.6" fill="${commit.color}"/>`;
    } else {
      const isTip = Boolean(
        commit.headBranch ||
        (commit.localBranches && commit.localBranches.length) ||
        (commit.remoteBranches && commit.remoteBranches.length) ||
        (commit.tags && commit.tags.length),
      );
      const radius = isTip ? 5.5 : 4.8;
      nodeMarkup = `<circle cx="${cx}" cy="${cy}" r="${radius}" fill="${commit.color}" stroke="#111318" stroke-width="1.5"/>`;
    }
    if (!commit.isLiveWorktree && commit.parents.length >= 2) {
      nodeMarkup = `<circle cx="${cx}" cy="${cy}" r="7" fill="none" stroke="${commit.color}" stroke-width="1.4" stroke-opacity="0.55"/>` + nodeMarkup;
    }
    nodes.push({ markup: nodeMarkup, cy });
    lastLive = commit.isLiveWorktree ? { head: liveHead, col, colorIdx: laneColorIdx } : null;
  }
  const capsules = [];
  for (let index = 0; index < commits.length; index++) {
    const first = commits[index];
    if (!first.isLiveWorktree) continue;
    const head = String(first.worktree?.head ?? "");
    if (!head) continue;
    let lastIndex = index;
    while (lastIndex + 1 < commits.length) {
      const next = commits[lastIndex + 1];
      if (!next.isLiveWorktree || String(next.worktree?.head ?? "") !== head) break;
      lastIndex++;
    }
    if (lastIndex > index) {
      const last = commits[lastIndex];
      const top = first.graphY - 10;
      const bottom = last.graphY + 10;
      capsules.push({
        markup: `<rect x="${first.graphX - 9}" y="${top}" width="18" height="${bottom - top}" rx="9" fill="${first.color}" fill-opacity="0.16" stroke="${first.color}" stroke-opacity="0.7" stroke-width="1.4"/>`,
        y1: top,
        y2: bottom,
      });
    }
    index = lastIndex;
  }
  const liveByPath = new Map();
  for (const commit of commits) {
    if (commit.isLiveWorktree && commit.worktree?.path) liveByPath.set(commit.worktree.path, commit);
  }
  const pairMap = new Map();
  for (const commit of commits) {
    if (!commit.isLiveWorktree) continue;
    const clashes = commit.worktree?.relation?.clashes;
    if (!Array.isArray(clashes)) continue;
    for (const clash of clashes) {
      if (!clash?.path) continue;
      const other = liveByPath.get(clash.path);
      if (!other || other === commit) continue;
      const key = pairKey(commit.worktree.path, clash.path);
      const conflict = Boolean(clash.conflict);
      const existing = pairMap.get(key);
      if (existing) {
        existing.conflict = existing.conflict || conflict;
      } else {
        pairMap.set(key, { pathA: commit.worktree.path, pathB: clash.path, yA: commit.graphY, yB: other.graphY, conflict });
      }
    }
  }
  const allBrackets = [...pairMap.values()].sort((a, b) => {
    if (a.conflict !== b.conflict) return a.conflict ? -1 : 1;
    return pairKey(a.pathA, a.pathB).localeCompare(pairKey(b.pathA, b.pathB));
  });
  const selectedBrackets = allBrackets.slice(0, 4);
  const rawGraphW = Math.max(24, PAD_L + maxLanes * LANE_WIDTH + PAD_R + selectedBrackets.length * 9);
  const graphW = Math.ceil(rawGraphW / 4) * 4;
  const laneRight = PAD_L + maxLanes * LANE_WIDTH;
  const brackets = selectedBrackets.map((item, bracketIndex) => {
    const top = Math.min(item.yA, item.yB);
    const bottom = Math.max(item.yA, item.yB);
    const gx = laneRight + PAD_R + bracketIndex * 9;
    const stroke = item.conflict ? "#ef4444" : "#f59e0b";
    const style = item.conflict ? ' stroke-width="2"' : ' stroke-width="1.8" stroke-dasharray="2 3"';
    const d = `M ${gx - 5} ${top} L ${gx - 4} ${top} A 4 4 0 0 1 ${gx} ${top + 4} L ${gx} ${bottom - 4} A 4 4 0 0 1 ${gx - 4} ${bottom} L ${gx - 5} ${bottom}`;
    let markup = `<path d="${d}" stroke="${stroke}"${style}/>`;
    if (item.conflict) {
      const midY = (top + bottom) / 2;
      markup += `<circle cx="${gx}" cy="${midY}" r="5" fill="${bgHex}"/>`;
      markup += `<path d="M ${gx - 2.5} ${midY - 2.5} L ${gx + 2.5} ${midY + 2.5}" stroke="${stroke}" stroke-width="2"/>`;
      markup += `<path d="M ${gx + 2.5} ${midY - 2.5} L ${gx - 2.5} ${midY + 2.5}" stroke="${stroke}" stroke-width="2"/>`;
    }
    return { markup, y1: top, y2: bottom };
  });
  const rowByHash = new Map(commits.filter(commit => !commit.isLiveWorktree).map(commit => [commit.hash, commit]));
  const landings = [];
  for (const commit of commits) {
    const target = commit.isLiveWorktree ? rowByHash.get(commit.worktree?.replacedBy?.landing) : null;
    if (!target) continue;
    const x1 = commit.graphX;
    const x2 = target.graphX;
    const y1 = commit.graphY + 8;
    const y2 = target.graphY - 9;
    const bend = Math.min(ROW_HEIGHT, Math.max(8, (y2 - y1) / 2));
    const side = x1 === x2 ? LANE_WIDTH / 2 : 0;
    landings.push({
      markup: `<path d="M ${x1} ${y1} C ${x1 + side} ${y1 + bend}, ${x2 + side} ${y2 - bend}, ${x2} ${y2}" stroke="#34d399" stroke-width="2.4" stroke-dasharray="0.1 5"/>` +
        `<path d="M ${x2 - 3} ${y2 - 3.5} L ${x2} ${y2} L ${x2 + 3} ${y2 - 3.5}" stroke="#34d399" stroke-width="1.8"/>`,
      y1,
      y2,
    });
  }
  const chunks = [];
  for (let c = 0; c * CHUNK_ROWS < commits.length; c++) {
    const startRow = c * CHUNK_ROWS;
    const rowCount = Math.min(CHUNK_ROWS, commits.length - startRow);
    const startY = startRow * ROW_HEIGHT;
    const chunkH = rowCount * ROW_HEIGHT;
    const low = startY - ROW_HEIGHT;
    const high = startY + chunkH + ROW_HEIGHT;
    const chunkSegments = segments.filter(segment =>
      Math.max(segment.y1, segment.y2) >= low && Math.min(segment.y1, segment.y2) <= high,
    );
    const chunkNodes = nodes.filter(node => node.cy >= low && node.cy <= high);
    const chunkCapsules = capsules.filter(capsule =>
      Math.max(capsule.y1, capsule.y2) >= low && Math.min(capsule.y1, capsule.y2) <= high,
    );
    const chunkBrackets = brackets.filter(bracket =>
      Math.max(bracket.y1, bracket.y2) >= low && Math.min(bracket.y1, bracket.y2) <= high,
    );
    const chunkLandings = landings.filter(landing => landing.y2 >= low && landing.y1 <= high);
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 ${startY} ${graphW} ${chunkH}" width="${graphW}" height="${chunkH}" preserveAspectRatio="none">`,
      ...(chunkCapsules.length ? [`<g>`, ...chunkCapsules.map(capsule => capsule.markup), `</g>`] : []),
      `<g fill="none" stroke-linecap="round" stroke-linejoin="round" stroke-width="2.2">`,
      ...chunkSegments.map(segment => segment.markup),
      `</g>`,
      ...(chunkBrackets.length ? [`<g fill="none" stroke-linecap="round" stroke-linejoin="round">`, ...chunkBrackets.map(bracket => bracket.markup), `</g>`] : []),
      ...(chunkLandings.length ? [`<g fill="none" stroke-linecap="round" stroke-linejoin="round">`, ...chunkLandings.map(landing => landing.markup), `</g>`] : []),
      `<g>`,
      ...chunkNodes.map(node => node.markup),
      `</g>`,
      `</svg>`,
    ].join("");
    chunks.push({ svg, h: chunkH });
  }
  return { chunks, graphW, totalH };
}
