import test from "node:test";
import assert from "node:assert/strict";
import { AGENT_STATES, agentBadgeSvg, agentState, groupAgents } from "../mods/git-graph/agentstate.js";

test("maps errors to needs you and unknown statuses to resting", () => {
  assert.equal(agentState("error"), "blocked");
  assert.equal(agentState("working"), "working");
  assert.equal(agentState(null), "idle");
});

test("every state has its own drawing", () => {
  assert.equal(new Set(AGENT_STATES.map(state => agentBadgeSvg(state, "#000000"))).size, 4);
});

test("groups agents by urgency and counts each one once", () => {
  const working = { status: "working", address: "1" };
  const blocked = { status: "blocked", address: "2" };
  const groups = groupAgents(new Map([["/a", [working]], ["/b", [blocked, working]]]));
  assert.deepEqual(groups.map(group => [group.state, group.agents.length]), [["blocked", 1], ["working", 1]]);
  assert.deepEqual(groupAgents(new Map()), []);
});
