import assert from "node:assert/strict";
import {
  clickTimings,
  humanDurationMs,
  humanPath,
  scrollNotches,
  typingDelaysMs,
} from "../src/human.js";
import { humanMoveLines, movementLines } from "../src/cursor.js";
import { pressKeySpec } from "../src/tools/input.js";

const short = humanDurationMs(50);
const long = humanDurationMs(50_000);
assert.ok(short >= 150 && short <= 422, `short duration ${short}`);
assert.ok(long >= 1020 && long <= 1380, `long duration ${long}`);

const near = humanPath({ x: 100, y: 100 }, { x: 120, y: 110 }, short);
assert.ok(near.length >= 1);
assert.deepEqual({ x: near.at(-1)!.x, y: near.at(-1)!.y }, { x: 120, y: 110 });
assert.ok(near.every((p, i) => i === 0 || p.dtMs > 0));
assert.ok(near.every((p) => Number.isInteger(p.x) && Number.isInteger(p.y)));

const far = humanPath({ x: 0, y: 0 }, { x: 1000, y: 500 }, long);
assert.ok(far.length > near.length, "long moves need more points");
assert.deepEqual({ x: far.at(-1)!.x, y: far.at(-1)!.y }, { x: 1000, y: 500 });
assert.equal(far.reduce((sum, p) => sum + p.dtMs, 0), long);

const timings = clickTimings();
assert.ok(timings.preMs >= 80 && timings.preMs <= 250);
assert.ok(timings.holdMs >= 50 && timings.holdMs <= 130);
assert.ok(timings.doubleGapMs >= 70 && timings.doubleGapMs <= 140);
assert.ok(timings.postMs >= 100 && timings.postMs <= 300);

const delays = typingDelaysMs("Hi a, ب");
assert.equal(delays.length, 7);
assert.ok(delays.every((d) => d > 0));
assert.ok(delays[4]! >= 175, "punctuation pauses longer");

assert.deepEqual(scrollNotches(1), []);
assert.equal(scrollNotches(5).length, 4);
assert.ok(scrollNotches(5).every((gap) => gap >= 60 && gap <= 140));

const agent = movementLines([0, 0], [10, 10], 3, 30, [1920, 1080]);
assert.equal(agent.length, 5);
const human = humanMoveLines([0, 0], [10, 10], [1920, 1080]);
assert.ok(human.lines.length >= 1);
assert.ok(human.lines.every((line) => /^move -?\d+ -?\d+ 1920 1080$/.test(line) || /^sleep \d+$/.test(line)));
assert.deepEqual(human.lines.at(-1)!, `move 10 10 1920 1080`);

assert.deepEqual(pressKeySpec(["shift"]), { key: "KEY_LEFTSHIFT", mods: "" });
assert.deepEqual(pressKeySpec(["ctrl", "shift", "t"]), { key: "KEY_T", mods: "CTRL SHIFT" });
assert.deepEqual(pressKeySpec(["+"]), { key: "KEY_EQUAL", mods: "SHIFT" });
assert.deepEqual(pressKeySpec(["shift", "!"]), { key: "KEY_1", mods: "SHIFT" });
assert.deepEqual(pressKeySpec(["control", "s"]), { key: "KEY_S", mods: "CTRL" });

console.log("HUMAN TESTS PASSED");
