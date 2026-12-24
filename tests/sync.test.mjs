import test from "node:test";
import assert from "node:assert/strict";
import { parseHashes, syncLabel, syncShort, syncState, syncSvg } from "../mods/git-graph/sync.js";

const dots = svg => (svg.match(/<circle/g) ?? []).length;

test("names every sync state", () => {
  assert.equal(syncState(null), "local");
  assert.equal(syncState({ gone: true }), "gone");
  assert.equal(syncState({ ahead: 0, behind: 0 }), "synced");
  assert.equal(syncState({ ahead: 2, behind: 0 }), "ahead");
  assert.equal(syncState({ ahead: 0, behind: 2 }), "behind");
  assert.equal(syncState({ ahead: 1, behind: 2 }), "diverged");
});

test("draws one dot per commit and a bar when there are many", () => {
  assert.equal(dots(syncSvg({ ahead: 7, behind: 0 })), 7);
  assert.equal(dots(syncSvg({ ahead: 3, behind: 2 })), 5);
  assert.equal(dots(syncSvg({ ahead: 40, behind: 0 })), 0);
  assert.match(syncSvg({ ahead: 40, behind: 0 }), /rx="5"/);
});

test("the bar grows with the number of commits", () => {
  const width = count => Number(/width="([\d.]+)" height="10" rx="5"/.exec(syncSvg({ ahead: count, behind: 0 }))[1]);
  assert.ok(width(50) > width(15));
  assert.equal(width(60), width(500));
});

test("labels say what is left to do", () => {
  assert.equal(syncLabel({ ahead: 5, behind: 0 }), "5 to push");
  assert.equal(syncLabel({ ahead: 5, behind: 1 }), "5 to push · 1 to pull");
  assert.equal(syncLabel({ ahead: 0, behind: 0 }), "Up to date");
  assert.equal(syncLabel(null), "Not on remote");
  assert.equal(syncShort({ ahead: 5, behind: 1 }), "↑5 ↓1");
  assert.equal(syncShort({ ahead: 0, behind: 0 }), "");
});

test("reads the list of commits that are only local", () => {
  assert.deepEqual([...parseHashes("aa\nbb\n")], ["aa", "bb"]);
  assert.equal(parseHashes("").size, 0);
});
