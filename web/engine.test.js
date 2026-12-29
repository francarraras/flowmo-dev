import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { apply, clock, emptyWorld, minutes, remainingClock, status, sync } from "./engine.js";

const contract = JSON.parse(readFileSync(new URL("./contract/session-loop.json", import.meta.url)));
const base = 1_700_000_000;

for (const scenario of contract.scenarios) {
  test(scenario.name, () => {
    let world = emptyWorld();
    for (const [index, step] of scenario.steps.entries()) {
      const now = base + step.at;
      const label = `step ${index + 1} (${step.event})`;
      let error = null;
      try {
        world = step.event === "sync" ? sync(world, now) : apply(world, { type: step.event, text: step.text }, now);
      } catch (caught) {
        if (!caught.code) throw caught;
        error = caught.code;
      }
      assert.equal(error, step.error ?? null, label);

      const view = status(world, now);
      const last = world.history.at(-1);
      const actual = {
        phase: view.phase,
        paused: view.isPaused,
        elapsed: view.elapsed,
        remaining: view.remaining,
        focus: view.focus,
        earned: view.earned,
        intention: world.live?.intention,
        captures: world.live?.captures.length,
        completed: world.history.length,
        lastFocus: last?.focusSeconds,
        lastBreak: last?.breakSeconds,
        lastNextStep: last?.recallText,
      };
      for (const [fact, value] of Object.entries(actual)) {
        if (!(fact in step)) continue;
        if (typeof step[fact] === "number") {
          assert.ok(Math.abs(value - step[fact]) < 0.001, `${label} ${fact}: ${value}, expected ${step[fact]}`);
        } else {
          assert.equal(value, step[fact], `${label} ${fact}`);
        }
      }
    }
  });
}

test("a refused action leaves the world unchanged", () => {
  const world = apply(emptyWorld(), { type: "start", text: "draft" }, base);
  const before = structuredClone(world);
  assert.throws(() => apply(world, { type: "stopFocus" }, base + 1));
  assert.deepEqual(world, before);
});

test("clock text matches the native apps", () => {
  assert.equal(clock(0), "00:00");
  assert.equal(clock(3661), "1:01:01");
  assert.equal(remainingClock(0.2), "00:01");
  assert.equal(remainingClock(0), "00:00");
  assert.equal(minutes(45), "45s");
  assert.equal(minutes(90), "1.5m");
  assert.equal(minutes(600), "10m");
});
