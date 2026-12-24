import test from "node:test";
import assert from "node:assert/strict";
import { grewWhileLoading } from "../mods/git-graph/history.js";

const base = { sameView: true, sameHead: true, shownCount: 300, requestedCount: 300, freshCount: 298 };

test("drops commits that disappeared with a deleted branch", () => {
  assert.equal(grewWhileLoading(base), false);
});

test("keeps commits loaded by scrolling during the refresh", () => {
  assert.equal(grewWhileLoading({ ...base, shownCount: 120, requestedCount: 60, freshCount: 60 }), true);
});

test("replaces the list when the view or HEAD changed", () => {
  const grown = { ...base, shownCount: 120, requestedCount: 60, freshCount: 60 };
  assert.equal(grewWhileLoading({ ...grown, sameView: false }), false);
  assert.equal(grewWhileLoading({ ...grown, sameHead: false }), false);
});
