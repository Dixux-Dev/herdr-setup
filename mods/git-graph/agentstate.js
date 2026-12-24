export const AGENT_STATES = ["blocked", "working", "done", "idle"];
export const BADGE_SIZE = 12;

export const AGENT_LOOKS = {
  blocked: { color: "#ef4444", title: "Agent needs you", detail: "It asked something or hit an error", count: "need you" },
  working: { color: "#22c55e", title: "Agent working", detail: "Busy right now", count: "working" },
  done: { color: "#38bdf8", title: "Agent finished", detail: "Ready for you to check", count: "finished" },
  idle: { color: "#9ca3af", title: "Agent resting", detail: "Open with nothing to do", count: "resting" },
};

const GLYPHS = {
  blocked: '<path d="M 6 2.8 L 6 6.4" stroke="#ffffff" stroke-width="1.8" stroke-linecap="round"/><circle cx="6" cy="8.9" r="1" fill="#ffffff"/>',
  done: '<path d="M 3.6 6.2 L 5.3 7.9 L 8.5 4.4" fill="none" stroke="#08202e" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>',
  idle: '<path d="M 4.7 3.9 L 4.7 8.1 M 7.3 3.9 L 7.3 8.1" stroke="#111318" stroke-width="1.6" stroke-linecap="round"/>',
};

export function agentState(status) {
  if (status === "error") return "blocked";
  return AGENT_LOOKS[status] ? status : "idle";
}

export function agentBadgeSvg(status, bgHex) {
  const state = agentState(status);
  if (state === "working") {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 12 12" width="${BADGE_SIZE}" height="${BADGE_SIZE}">` +
      `<path d="M 6 1.4 A 4.6 4.6 0 1 1 1.4 6" fill="none" stroke="${AGENT_LOOKS.working.color}" stroke-width="1.9" stroke-linecap="round"/></svg>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 12 12" width="${BADGE_SIZE}" height="${BADGE_SIZE}">` +
    `<circle cx="6" cy="6" r="5.4" fill="${AGENT_LOOKS[state].color}" stroke="${bgHex}" stroke-width="1.2"/>${GLYPHS[state]}</svg>`;
}

export function groupAgents(agentsByWorktree) {
  const groups = new Map(AGENT_STATES.map(state => [state, []]));
  const seen = new Set();
  for (const list of agentsByWorktree.values()) {
    for (const agent of list) {
      if (agent.address && seen.has(agent.address)) continue;
      if (agent.address) seen.add(agent.address);
      groups.get(agentState(agent.status)).push(agent);
    }
  }
  return AGENT_STATES.map(state => ({ state, agents: groups.get(state) })).filter(group => group.agents.length > 0);
}
