import { div, image, svg } from "gpui-kit";
import { setShared, shared } from "herdr";
import { agentState } from "./agentstate.js";

const HOVER_KEY = "agents.hover";
const FOLDER = "mods/git-graph";

export function stateColor(status, t) {
  const state = agentState(status);
  if (state === "idle") return t.idle ?? t.dim;
  if (state === "done") return t.done ?? t.accent;
  return t[state];
}

export function agentMark(status, size, t) {
  const state = agentState(status);
  if (state === "working") return svg(`${FOLDER}/ring.svg`).size(size).flex_none().text_color(stateColor(state, t)).spin(1100);
  const mark = svg(`${FOLDER}/mark-${state}.svg`).size(size).flex_none().text_color(stateColor(state, t));
  return state === "blocked" ? mark.loop("opacity", { from: 0.6, to: 1, period: 1000 }) : mark;
}

export function programIcon(program, size, color) {
  if (!program?.icon) return null;
  return program.tint
    ? svg(program.icon).size(size).flex_none().text_color(color)
    : image(program.icon).w(size).h(size).flex_none();
}

export function hoveredAgent() {
  return shared(HOVER_KEY) || null;
}

export function hoverAgent(address, on) {
  const current = hoveredAgent();
  if (on && address && current !== address) setShared(HOVER_KEY, address);
  if (!on && current === address) setShared(HOVER_KEY, null);
}

export function agentAvatar(agent, size, t) {
  const state = agentState(agent.status);
  const icon = programIcon(agent.program, Math.round(size * 0.55), t.foreground) ??
    div().text_size(Math.round(size * 0.48)).font_medium().text_color(t.foreground)
      .child(String(agent.program?.name || agent.app || "A").slice(0, 1).toUpperCase());
  const mark = Math.round(size * 0.5);
  return div()
    .relative()
    .size(size)
    .flex_none()
    .rounded(size / 2)
    .flex()
    .items_center()
    .justify_center()
    .bg(state === "idle" ? t.hover : `${stateColor(state, t)}24`)
    .child(div().when(state === "idle", element => element.opacity(0.6)).child(icon))
    .when(state === "working", element => element.child(div().absolute().left(0).top(0).child(agentMark(state, size, t))))
    .when(state !== "working", element =>
      element.child(
        div().absolute().right(-3).bottom(-2).size(mark + 2).rounded(mark).bg(t.background)
          .flex().items_center().justify_center().child(agentMark(state, mark, t)),
      ),
    );
}
