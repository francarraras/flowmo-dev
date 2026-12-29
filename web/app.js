import {
  REFLECTION_PROMPT, apply, clock, emptyWorld, minutes, newestFirst, remainingClock, status, sync, todayFocus,
} from "./engine.js";

const KEY = "flowmo.world";
const $ = (id) => document.getElementById(id);
const now = () => Date.now() / 1000;

let world = emptyWorld();
let panel = "session"; // session, history or data
let parking = false;
let reviewing = null; // index into parked thoughts, newest first
let confirmingDelete = false;
let owner = false;
let shown = ""; // the screen currently drawn, so typing is never overwritten by a tick
let audio = null;

// Storage

function load() {
  let raw = null;
  try {
    raw = localStorage.getItem(KEY);
    if (!raw) return emptyWorld();
    const saved = JSON.parse(raw);
    if (saved.schemaVersion !== 1 || !Array.isArray(saved.history) || !saved.profile || !saved.config) throw new Error();
    status(saved, now());
    return saved;
  } catch {
    // Never overwrite something unreadable: set it aside first.
    if (raw) {
      try {
        localStorage.setItem(`${KEY}.unreadable.${Date.now()}`, raw);
      } catch {}
      notice("Saved data could not be read. It was set aside and a fresh start was made.");
    }
    return emptyWorld();
  }
}

function save() {
  try {
    localStorage.setItem(KEY, JSON.stringify(world));
    return true;
  } catch {
    notice("This browser is not saving Flowmo’s data. Keep this tab open until you finish.");
    return false;
  }
}

// Actions

function act(type, extra = {}) {
  const before = world.live?.phase;
  notice("");
  try {
    world = apply(world, { type, ...extra }, now());
  } catch (error) {
    if (!error.code) throw error;
    draw();
    return false;
  }
  save();
  cue(before, world.live?.phase);
  draw();
  return true;
}

function tick() {
  if (!owner) return;
  const before = world.live?.phase;
  const next = sync(world, now());
  if (next.live?.phase !== before) {
    world = next;
    save();
    cue(before, next.live?.phase);
  }
  draw();
}

function cue(before, after) {
  if (!before || !after || before === after || !world.config.cuesEnabled || !audio) return;
  const t = audio.currentTime;
  const tone = audio.createOscillator();
  const gain = audio.createGain();
  tone.frequency.value = after === "break" ? 392 : 523;
  gain.gain.setValueAtTime(0, t);
  gain.gain.linearRampToValueAtTime(0.12, t + 0.03);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + 1.4);
  tone.connect(gain).connect(audio.destination);
  tone.start(t);
  tone.stop(t + 1.5);
}

function notice(text) {
  $("notice").textContent = text;
}

const parked = () => [...world.live.captures].reverse();

function primary() {
  const view = status(world, now());
  const text = $("text").value;
  if (view.isPaused) return act("continue");
  if (!view.phase) {
    if (!text.trim()) {
      notice("Write one line about what you want to work on.");
      return $("text").focus();
    }
    return act("start", { text });
  }
  if (view.phase === "focus" && parking) {
    if (!text.trim()) return $("text").focus();
    act("capture", { text });
    parking = false;
    return draw();
  }
  if (view.phase === "focus") return act("stopFocus");
  if (view.phase === "recall" && reviewing != null) {
    act("setRecallText", { text: parked()[reviewing].text });
    reviewing = null;
    shown = "";
    draw();
    return $("text").focus();
  }
  if (view.phase === "closeBeat") {
    const next = world.live.recallText.trim();
    act("skip");
    $("text").value = next; // carried, visible and editable, never started
    return draw();
  }
  return act("skip");
}

function secondary() {
  const view = status(world, now());
  if (view.isPaused) return act("restart");
  if (!view.phase) {
    $("text").value = suggestion().text;
    draw();
    return $("text").focus();
  }
  if (view.phase === "focus") {
    parking = !parking;
    draw();
    return parking && $("text").focus();
  }
  if (view.phase === "recall") {
    reviewing = reviewing == null ? 0 : (reviewing + 1) % world.live.captures.length;
    draw();
  }
}

/** The newest session's own next step, otherwise the last intention. */
function suggestion() {
  const next = newestFirst(world.history)[0]?.recallText;
  if (next) return { label: "Use next", text: next };
  if (world.profile.lastIntention) return { label: "Use last", text: world.profile.lastIntention };
  return null;
}

// Drawing

function show(id, text) {
  const element = $(id);
  element.hidden = text == null;
  if (text != null && element.textContent !== text) element.textContent = text;
}

function draw() {
  if (!owner) return;
  const view = status(world, now());
  const live = world.live;
  const { phase, isPaused } = view;
  if (phase !== "focus" || isPaused) parking = false;
  if (phase !== "recall" || isPaused) reviewing = null;
  if (phase) panel = "session";

  document.body.dataset.phase = isPaused ? "paused" : (phase ?? "idle");
  $("app").toggleAttribute("data-timed", view.remaining != null);
  for (const id of ["session", "history", "data"]) $(id).hidden = panel !== id;

  // The field belongs to one screen at a time. Fill it on arrival, then leave it to the person.
  const screen = [phase, isPaused, parking, reviewing != null, live?.id].join();
  if (screen !== shown) {
    const moved = shown !== "";
    shown = screen;
    $("text").value = phase === "recall" ? live.recallText : "";
    if (moved && !isPaused && (parking || (phase === "recall" && reviewing == null))) $("text").focus();
  }

  const names = { prime: "Prepare", focus: "Focus", break: "Break", recall: "Reflection", closeBeat: "Session complete" };
  show("phase", (names[phase] ?? "Flowmo") + (isPaused ? ", paused" : ""));
  const cues = world.config.cuesEnabled;
  $("sound").textContent = cues ? "Sound on" : "Sound off";
  $("sound").setAttribute("aria-pressed", cues);

  show("intention", phase ? live.intention : null);
  const writing = !isPaused && (!phase || parking || (phase === "recall" && reviewing == null));
  $("line").hidden = !writing;
  $("line-label").textContent = !phase ? "Intention" : parking ? "Park a thought" : REFLECTION_PROMPT;
  show("prompt", !phase && !world.history.length && !world.profile.lastIntention
    ? "Focus counts up. Stop when you’re ready. Your break grows as you focus."
    : reviewing != null ? parked()[reviewing].text : null);

  const time = !phase || phase === "closeBeat" ? null
    : view.remaining == null ? clock(view.elapsed) : remainingClock(view.remaining);
  show("clock", time);
  $("ring").hidden = view.remaining == null;
  if (view.remaining != null) {
    $("ring").firstElementChild.style.transform = `scaleX(${view.duration ? view.remaining / view.duration : 0})`;
  }
  show("earned", phase === "focus" ? `${minutes(view.earned)} earned`
    : phase === "break" ? `Take what you need. ${minutes(view.earned)} earned from ${minutes(view.focus)} focus.`
    : null);

  const facts = $("facts");
  facts.hidden = phase !== "closeBeat";
  if (phase === "closeBeat" && facts.dataset.id !== live.id) {
    facts.dataset.id = live.id;
    facts.replaceChildren(...factRows(view.focus, live.breakDuration, live.recallText.trim(), live.captures.length));
  }

  const labels = isPaused ? ["Continue", "Restart"] : {
    prime: ["Focus now"],
    focus: parking ? ["Park", "Discard"] : ["End focus", live?.captures.length ? `Park thought (${live.captures.length})` : "Park thought"],
    break: ["Reflect"],
    recall: reviewing != null ? ["Use as next", live.captures.length > 1 ? "Show another" : null]
      : [$("text").value.trim() ? "Done" : "Skip",
        live?.captures.length && !$("text").value.trim() ? `Review ${live.captures.length} parked` : null],
    closeBeat: ["Done"],
  }[phase] ?? ["Start", $("text").value.trim() ? null : suggestion()?.label];
  show("primary", labels[0]);
  show("secondary", labels[1] ?? null);

  const today = todayFocus(world, new Date().setHours(0, 0, 0, 0) / 1000);
  show("today", phase || !today ? "" : `${minutes(today)} focused today`);
  $("open-history").hidden = $("open-data").hidden = Boolean(phase) || panel !== "session";
  $("back").hidden = panel === "session";
  $("delete").textContent = confirmingDelete ? "Confirm delete" : "Delete all";
  document.title = time ? `${time} · Flowmo` : "Flowmo";
}

function row(label, value, className = "") {
  const li = document.createElement("li");
  for (const text of [label, value]) {
    const span = document.createElement("span");
    span.textContent = text;
    li.append(span);
  }
  li.className = className;
  return li;
}

function factRows(focus, rest, next, count) {
  return [
    row("Focused", clock(focus)),
    row("Break earned", clock(rest), "rest"),
    ...(next ? [row("Next step", next)] : []),
    ...(count ? [row("Parked thoughts", String(count))] : []),
  ];
}

function drawHistory() {
  const sessions = newestFirst(world.history);
  document.querySelector("#history .empty").hidden = sessions.length > 0;
  document.querySelector("#history ol").replaceChildren(...sessions.map((session) => {
    const li = document.createElement("li");
    const add = (tag, text, className = "") => {
      const element = document.createElement(tag);
      element.textContent = text;
      element.className = className;
      li.append(element);
      return element;
    };
    add("span", session.intention);
    const date = new Date(session.endedAt * 1000).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
    add("small", `${date}. ${clock(session.focusSeconds)} focused, ${clock(session.breakSeconds)} break earned.`);
    for (const item of session.captures) add("small", `Parked: ${item.text}`);
    if (session.recallText) add("span", `Next: ${session.recallText}`);
    const use = add("button", session.recallText ? "Use next step" : "Use intention", "quiet");
    use.type = "button";
    use.addEventListener("click", () => {
      open("session");
      $("text").value = session.recallText || session.intention;
      draw();
      $("text").focus();
    });
    return li;
  }));
}

function open(name) {
  panel = name;
  confirmingDelete = false;
  notice("");
  if (name === "history") drawHistory();
  draw();
  (name === "session" ? $("text") : document.querySelector(`#${name} h1`)).focus();
}

// Wiring

$("primary").addEventListener("click", primary);
$("secondary").addEventListener("click", secondary);
$("line").addEventListener("submit", (event) => {
  event.preventDefault();
  primary();
});
$("text").addEventListener("input", (event) => {
  if (world.live?.phase === "recall") act("setRecallText", { text: event.target.value });
  else draw();
});
$("text").addEventListener("keydown", (event) => {
  if (event.key === "Escape" && parking) secondary();
});
$("sound").addEventListener("click", () => act("setCuesEnabled", { enabled: !world.config.cuesEnabled }));
$("open-history").addEventListener("click", () => open("history"));
$("open-data").addEventListener("click", () => open("data"));
$("back").addEventListener("click", () => open("session"));

const exported = () => JSON.stringify(world, null, 2);
$("download").addEventListener("click", () => {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([exported()], { type: "application/json" }));
  link.download = "flowmo-export.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
});
$("copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(exported());
    notice("Copied.");
  } catch {
    notice("This browser did not allow copying. Use Download instead.");
  }
});
$("delete").addEventListener("click", () => {
  if (!confirmingDelete) {
    confirmingDelete = true;
    notice("This removes your history and settings from this browser. Press again to confirm.");
    return draw();
  }
  world = emptyWorld();
  open("session");
  if (save()) notice("Deleted.");
});

// Browsers only allow sound after the person has touched the page.
document.addEventListener("pointerdown", startAudio);
document.addEventListener("keydown", startAudio);
function startAudio() {
  try {
    audio ??= new AudioContext();
    if (audio.state === "suspended") audio.resume();
  } catch {}
}

// Leaving the page freezes the session at that moment. Coming back waits for Continue or Restart.
function freeze() {
  if (!owner || !world.live) return;
  world = apply(world, { type: "pauseForRecovery" }, now());
  save();
}
addEventListener("pagehide", freeze);
addEventListener("pageshow", (event) => event.persisted && draw());
document.addEventListener("visibilitychange", tick);

function begin() {
  owner = true;
  world = load();
  notice($("notice").dataset.waiting ? "" : $("notice").textContent);
  delete $("notice").dataset.waiting;
  freeze(); // covers a crash, where the page never got to say goodbye
  draw();
  if (!world.live) $("text").focus();
  setInterval(tick, 250);
}

// One live session per browser: a second tab waits until the first one closes.
if (navigator.locks) {
  const waiting = setTimeout(() => {
    $("session").hidden = true;
    document.querySelector("footer").hidden = $("sound").hidden = true;
    $("notice").dataset.waiting = "true";
    notice("Flowmo is open in another tab. Close that tab to use it here.");
  }, 300);
  navigator.locks.request("flowmo.owner", () => {
    clearTimeout(waiting);
    document.querySelector("footer").hidden = $("sound").hidden = false;
    begin();
    return new Promise(() => {});
  }).catch(() => {
    clearTimeout(waiting);
    begin();
  });
} else {
  begin();
}
