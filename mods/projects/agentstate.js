export const AGENT_STATES = ["blocked", "done", "working", "idle"];

export const AGENT_LOOKS = {
  blocked: { title: "Agent needs you", detail: "It asked something or hit an error", count: "need you", label: "needs you" },
  done: { title: "Agent finished", detail: "Ready for you to check", count: "finished", label: "finished" },
  working: { title: "Agent working", detail: "Busy right now", count: "working", label: "working" },
  idle: { title: "Agent resting", detail: "Open with nothing to do", count: "resting", label: "resting" },
};

export function agentState(status) {
  if (status === "error") return "blocked";
  return AGENT_LOOKS[status] ? status : "idle";
}

export function mostUrgent(statuses) {
  const present = new Set(statuses.map(agentState));
  return AGENT_STATES.find(state => present.has(state)) ?? null;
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

export function cleanTitle(text) {
  return (text ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();
}

export function agentTitle(agent) {
  if (agent.pane_name) return agent.pane_name;
  const title = cleanTitle(agent.title);
  const dup = title.match(/^([a-z0-9_-]+)\s*[-·]\s*\1$/i);
  if (dup) return agent.program?.name || dup[1];
  if (title && title !== agent.address && title.toLowerCase() !== (agent.program?.key ?? "").toLowerCase()) return title;
  if (agent.tab_name) return cleanTitle(agent.tab_name) || agent.tab_name;
  return agent.program?.name || agent.app || "Agent";
}

export function duration(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

export function agentTooltip(agent, now) {
  const program = agent.program?.name || agent.app || "Agent";
  const title = agentTitle(agent);
  const state = AGENT_LOOKS[agentState(agent.status)].label;
  const time = agent.since ? ` · ${duration(now - agent.since)}` : "";
  return title === program ? `${program} ${state}${time}` : `${title}\n${program} ${state}${time}`;
}
