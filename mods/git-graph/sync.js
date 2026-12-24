export const SYNC_W = 144;
export const SYNC_H = 28;

const UP = "#38bdf8";
const DOWN = "#fbbf24";
const OK = "#34d399";
const OFF = "#6b7280";
const START = 36;
const END = 108;
const MID = SYNC_H / 2;
const MAX_DOTS = 10;
const FULL_AT = 60;

export function syncState(remote) {
  if (!remote) return "local";
  if (remote.gone) return "gone";
  const ahead = remote.ahead ?? 0;
  const behind = remote.behind ?? 0;
  if (ahead > 0 && behind > 0) return "diverged";
  if (ahead > 0) return "ahead";
  if (behind > 0) return "behind";
  return "synced";
}

export function parseHashes(stdout) {
  return new Set(String(stdout ?? "").split(/\s+/).filter(Boolean));
}

function laptop(color) {
  return `<rect x="9" y="${MID - 7}" width="14" height="10" rx="1.5" fill="none" stroke="${color}" stroke-width="1.6"/>` +
    `<path d="M 6 ${MID + 6} L 26 ${MID + 6}" stroke="${color}" stroke-width="1.8" stroke-linecap="round"/>`;
}

function cloud(color, crossed) {
  const shape = `<path d="M 120 ${MID + 6} A 4.5 4.5 0 0 1 120 ${MID - 3} A 6 6 0 0 1 131.5 ${MID - 4} A 5 5 0 0 1 132 ${MID + 6} Z" fill="${color}" fill-opacity="0.18" stroke="${color}" stroke-width="1.6" stroke-linejoin="round"/>`;
  return crossed ? `${shape}<path d="M 118 ${MID + 9} L 134 ${MID - 9}" stroke="${color}" stroke-width="1.6" stroke-linecap="round"/>` : shape;
}

function rail(from, to, color, dashed) {
  return `<path d="M ${from} ${MID} L ${to} ${MID}" stroke="${color}" stroke-width="2" stroke-linecap="round"${dashed ? ' stroke-dasharray="1 5"' : ' stroke-opacity="0.35"'}/>`;
}

function load(count, from, to, color, reverse) {
  if (count <= MAX_DOTS) {
    const step = Math.min(8, (to - from - 8) / Math.max(1, MAX_DOTS - 1));
    return Array.from({ length: count }, (_, index) => {
      const offset = 4 + index * step;
      const x = reverse ? to - offset : from + offset;
      return `<circle cx="${x.toFixed(1)}" cy="${MID}" r="${Math.min(3.6, step / 2 - 0.6).toFixed(1)}" fill="${color}"/>`;
    }).join("");
  }
  const share = 0.6 + 0.4 * Math.min(1, (count - MAX_DOTS) / (FULL_AT - MAX_DOTS));
  const width = (to - from) * share;
  const x = reverse ? to - width : from;
  return `<rect x="${x.toFixed(1)}" y="${MID - 5}" width="${width.toFixed(1)}" height="10" rx="5" fill="${color}"/>`;
}

export function syncSvg(remote) {
  const state = syncState(remote);
  const ahead = remote?.ahead ?? 0;
  const behind = remote?.behind ?? 0;
  const parts = [laptop("#d1d5db")];
  if (state === "local" || state === "gone") {
    parts.push(rail(START, END, OFF, true), cloud(OFF, true));
  } else if (state === "synced") {
    const c = (START + END) / 2;
    parts.push(
      `<path d="M ${START} ${MID} L ${END} ${MID}" stroke="${OK}" stroke-width="2.4" stroke-linecap="round"/>`,
      `<circle cx="${c}" cy="${MID}" r="8" fill="${OK}"/>`,
      `<path d="M ${c - 3.5} ${MID} L ${c - 1} ${MID + 2.8} L ${c + 3.8} ${MID - 2.8}" fill="none" stroke="#111318" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`,
      cloud(OK, false),
    );
  } else if (state === "diverged") {
    const c = (START + END) / 2;
    parts.push(
      rail(START, c - 6, UP, false),
      rail(c + 6, END, DOWN, false),
      load(ahead, START, c - 6, UP, false),
      load(behind, c + 6, END, DOWN, true),
      `<path d="M ${c + 2} ${MID - 8} L ${c - 2} ${MID + 8}" stroke="#ef4444" stroke-width="2" stroke-linecap="round"/>`,
      cloud(DOWN, false),
    );
  } else {
    const up = state === "ahead";
    const color = up ? UP : DOWN;
    parts.push(rail(START, END, color, false), load(up ? ahead : behind, START, END, color, !up), cloud(color, false));
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${SYNC_W} ${SYNC_H}" width="${SYNC_W}" height="${SYNC_H}">${parts.join("")}</svg>`;
}

export function syncLabel(remote) {
  const state = syncState(remote);
  if (state === "local") return "Not on remote";
  if (state === "gone") return "Remote branch deleted";
  if (state === "synced") return "Up to date";
  const parts = [];
  if (remote.ahead > 0) parts.push(`${remote.ahead} to push`);
  if (remote.behind > 0) parts.push(`${remote.behind} to pull`);
  return parts.join(" · ");
}

export function syncShort(remote) {
  const state = syncState(remote);
  if (state === "local" || state === "gone" || state === "synced") return "";
  const parts = [];
  if (remote.ahead > 0) parts.push(`↑${remote.ahead}`);
  if (remote.behind > 0) parts.push(`↓${remote.behind}`);
  return parts.join(" ");
}
