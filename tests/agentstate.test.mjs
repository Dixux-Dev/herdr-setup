import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { agentState, agentTitle, agentTooltip, duration, groupAgents, mostUrgent } from "../mods/git-graph/agentstate.js";

test("maps errors to needs you and unknown statuses to resting", () => {
  assert.equal(agentState("error"), "blocked");
  assert.equal(agentState("working"), "working");
  assert.equal(agentState(null), "idle");
});

test("urgency follows the same order as Herdr", () => {
  assert.equal(mostUrgent(["idle", "working", "done", "blocked"]), "blocked");
  assert.equal(mostUrgent(["idle", "working", "done"]), "done");
  assert.equal(mostUrgent(["idle", "working"]), "working");
  assert.equal(mostUrgent([]), null);
});

test("groups agents by urgency and counts each one once", () => {
  const working = { status: "working", address: "1" };
  const blocked = { status: "blocked", address: "2" };
  const groups = groupAgents(new Map([["/a", [working]], ["/b", [blocked, working]]]));
  assert.deepEqual(groups.map(group => [group.state, group.agents.length]), [["blocked", 1], ["working", 1]]);
  assert.deepEqual(groupAgents(new Map()), []);
});

test("names a session by its own title before the program", () => {
  const program = { name: "Claude Code", key: "claude" };
  assert.equal(agentTitle({ pane_name: "Mine", title: "x", program }), "Mine");
  assert.equal(agentTitle({ title: "✳ Fix login", program }), "Fix login");
  assert.equal(agentTitle({ title: "claude", program }), "Claude Code");
  assert.equal(agentTitle({ title: "codex - codex", program: null }), "codex");
});

test("the tooltip says who, what and for how long", () => {
  const agent = { title: "Fix login", program: { name: "Claude Code" }, status: "blocked", since: 1000 };
  assert.equal(agentTooltip(agent, 121000), "Fix login\nClaude Code needs you · 2m");
  assert.equal(duration(30000), "<1m");
  assert.equal(duration(3 * 3600000), "3h");
});

test("both mods carry the same agent look", () => {
  for (const file of ["agentstate.js", "agentview.js"]) {
    const read = mod => readFileSync(new URL(`../mods/${mod}/${file}`, import.meta.url), "utf8");
    assert.equal(read("projects"), read("git-graph"), file);
  }
});
