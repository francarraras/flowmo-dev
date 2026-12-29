// The Flowmo session rules for the browser.
//
// A port of Sources/FlowmoCore/Engine.swift. Both must pass the scenarios in
// contract/session-loop.json, which is also the bar for any later rewrite.
// Pure functions: every time is a number of seconds, and nothing here reads a clock,
// touches storage, or knows about the page.

export const REFLECTION_PROMPT = "Where will you pick up next?";

export function emptyWorld() {
  return {
    schemaVersion: 1,
    live: null,
    profile: { breakRatio: 5, sessionCount: 0, totalFocusSeconds: 0, lastIntention: "" },
    config: { primeSeconds: 120, recallSeconds: 180, cuesEnabled: true },
    history: [],
  };
}

export class EngineError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function earnedBreak(focus, ratio) {
  if (!Number.isFinite(focus) || !Number.isFinite(ratio) || ratio <= 0) return 0;
  return Math.max(0, focus) / ratio;
}

/** Returns the next world. Throws EngineError, leaving `world` untouched. */
export function apply(world, event, now, newID = randomID) {
  const next = structuredClone(world);
  const paused = next.live?.pausedAt != null;

  if (paused && !["pauseForRecovery", "continue", "restart", "setCuesEnabled"].includes(event.type)) {
    throw new EngineError("recoveryPaused");
  }
  if (event.type === "pauseForRecovery") {
    if (!paused) {
      advance(next, now);
      freeze(next, now);
    }
    return next;
  }
  if (event.type === "continue") return continuePaused(next, now);
  if (event.type === "restart") {
    if (!next.live) throw new EngineError("nothingRunning");
    if (!paused) throw new EngineError("notPaused");
    const intention = next.live.intention;
    next.live = null;
    return start(next, intention, now, newID);
  }

  const phaseBefore = next.live?.phase;
  if (!paused) advance(next, now);
  // A skip targets the phase the person saw, never one entered by this catch-up.
  if (event.type === "skip" && phaseBefore !== next.live?.phase) return next;

  const live = next.live;
  switch (event.type) {
    case "start":
      return start(next, event.text, now, newID);
    case "skip":
      return skip(next, now);
    case "stopFocus":
      return stopFocus(next, now);
    case "capture": {
      if (!live) throw new EngineError("nothingRunning");
      if (live.phase !== "focus") throw new EngineError("cannotCapture");
      const text = event.text.trim();
      if (!text) throw new EngineError("emptyCapture");
      live.captures.push({ text, createdAt: now });
      return next;
    }
    case "setRecallText":
      if (!live) throw new EngineError("nothingRunning");
      if (live.phase !== "recall") throw new EngineError("cannotSetRecallText");
      live.recallText = event.text;
      return next;
    case "cancel":
      if (!live) throw new EngineError("nothingRunning");
      next.live = null;
      return next;
    case "setCuesEnabled":
      next.config.cuesEnabled = event.enabled;
      return next;
    default:
      throw new TypeError(`Unknown event: ${event.type}`);
  }
}

/** Moves timed phases whose clock has run out. Focus and Close Beat never move by themselves. */
export function sync(world, now) {
  const next = structuredClone(world);
  advance(next, now);
  return next;
}

/** Everything a surface needs to draw, derived from saved timestamps. */
export function status(world, now) {
  const live = world.live;
  if (!live) {
    return { phase: null, isPaused: false, elapsed: 0, remaining: null, duration: null, focus: 0, earned: 0 };
  }
  const isPaused = live.pausedAt != null;
  const clock = isPaused ? live.pausedAt : now;
  const elapsed = isPaused ? live.frozenElapsed : elapsedIn(live, clock);
  const focus = live.phase === "focus" ? elapsed : completedFocus(live);
  return {
    phase: live.phase,
    isPaused,
    elapsed,
    remaining: isPaused ? live.frozenRemaining : remainingIn(live, clock),
    duration: durationOf(live),
    focus,
    earned: earnedBreak(focus, live.breakRatio),
  };
}

export function newestFirst(history) {
  return [...history].sort((a, b) => b.endedAt - a.endedAt || (a.id < b.id ? -1 : 1));
}

export function todayFocus(world, startOfDay) {
  return world.history.reduce((sum, s) => (s.endedAt >= startOfDay ? sum + s.focusSeconds : sum), 0);
}

// Transitions

function start(world, intention, now, newID) {
  if (world.live) throw new EngineError("alreadyRunning");
  const name = intention.trim() || world.profile.lastIntention;
  world.profile.lastIntention = name;
  world.live = {
    id: newID(),
    intention: name,
    phase: "prime",
    breakRatio: world.profile.breakRatio,
    startedAt: now,
    phaseStartedAt: now,
    focusStartedAt: null,
    focusEndedAt: null,
    breakDuration: null,
    captures: [],
    primeDuration: world.config.primeSeconds,
    recallDuration: world.config.recallSeconds,
    recallText: "",
    pausedAt: null,
    frozenElapsed: null,
    frozenRemaining: null,
  };
  return world;
}

function advance(world, now) {
  const live = world.live;
  if (!live || live.pausedAt != null) return;
  for (;;) {
    const duration = durationOf(live);
    if (duration == null) return;
    // The next phase begins when this one ended, not when somebody looked.
    const deadline = live.phaseStartedAt + duration;
    if (now < deadline) return;
    enter(live, { prime: "focus", break: "recall", recall: "closeBeat" }[live.phase], deadline);
  }
}

function enter(live, phase, now) {
  live.phase = phase;
  live.phaseStartedAt = now;
  if (phase === "focus") live.focusStartedAt = now;
}

function skip(world, now) {
  const live = world.live;
  if (!live) throw new EngineError("nothingRunning");
  switch (live.phase) {
    case "prime":
      enter(live, "focus", now);
      break;
    case "focus":
      return stopFocus(world, now);
    case "break":
      enter(live, "recall", now);
      break;
    case "recall":
      enter(live, "closeBeat", now);
      break;
    case "closeBeat":
      record(world, now);
  }
  return world;
}

function stopFocus(world, now) {
  const live = world.live;
  if (!live) throw new EngineError("nothingRunning");
  if (live.phase !== "focus") throw new EngineError("notFocus");
  live.focusEndedAt = now;
  live.breakDuration = earnedBreak(completedFocus(live), live.breakRatio);
  enter(live, "break", now);
  return world;
}

function record(world, now) {
  const live = world.live;
  const focusSeconds = completedFocus(live);
  world.history.push({
    id: live.id,
    intention: live.intention,
    focusSeconds,
    breakSeconds: live.breakDuration ?? 0,
    captures: live.captures,
    recallText: live.recallText.trim() || null,
    endedAt: live.focusEndedAt ?? now,
  });
  world.profile.sessionCount += 1;
  world.profile.totalFocusSeconds += focusSeconds;
  world.live = null;
}

function freeze(world, now) {
  const live = world.live;
  if (!live) return;
  const frozenElapsed = elapsedIn(live, now);
  const frozenRemaining = remainingIn(live, now);
  Object.assign(live, { pausedAt: now, frozenElapsed, frozenRemaining });
}

function continuePaused(world, now) {
  const live = world.live;
  if (!live) throw new EngineError("nothingRunning");
  if (live.pausedAt == null) throw new EngineError("notPaused");
  live.phaseStartedAt = live.phase === "closeBeat" ? now : now - live.frozenElapsed;
  if (live.phase === "focus") live.focusStartedAt = live.phaseStartedAt;
  Object.assign(live, { pausedAt: null, frozenElapsed: null, frozenRemaining: null });
  return world;
}

// Clocks

function durationOf(live) {
  return { prime: live.primeDuration, break: live.breakDuration ?? 0, recall: live.recallDuration }[live.phase] ?? null;
}

function elapsedIn(live, now) {
  if (live.phase === "closeBeat") return completedFocus(live);
  const elapsed = Math.max(0, now - live.phaseStartedAt);
  return live.phase === "break" ? Math.min(elapsed, live.breakDuration ?? 0) : elapsed;
}

function remainingIn(live, now) {
  const duration = durationOf(live);
  return duration == null ? null : Math.max(0, duration - (now - live.phaseStartedAt));
}

function completedFocus(live) {
  if (live.focusStartedAt == null || live.focusEndedAt == null) return 0;
  return Math.max(0, live.focusEndedAt - live.focusStartedAt);
}

function randomID() {
  // randomUUID exists only on https and localhost.
  if (globalThis.crypto.randomUUID) return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}

// Text, matching Sources/FlowmoCore/Format.swift

export function clock(seconds) {
  const total = Math.round(Math.max(0, seconds));
  const pad = (n) => String(n).padStart(2, "0");
  const h = Math.floor(total / 3600);
  const rest = `${pad(Math.floor((total % 3600) / 60))}:${pad(total % 60)}`;
  return h > 0 ? `${h}:${rest}` : rest;
}

/** Countdowns stay on 00:01 until the phase is actually over. */
export function remainingClock(seconds) {
  return clock(Math.ceil(Math.max(0, seconds) - 1e-9));
}

export function minutes(seconds) {
  const s = Math.max(0, seconds);
  if (s >= 600) return `${Math.round(s / 60)}m`;
  if (s >= 60) return `${(s / 60).toFixed(1)}m`;
  return `${Math.round(s)}s`;
}
