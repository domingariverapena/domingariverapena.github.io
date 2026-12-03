// Pulls every run from the Garmin Connect Personal API and adds it to the
// run calendar on the site (the run-data block inside index.html).
// Runs inside GitHub Actions. The key comes from the GARMIN_API_KEY repository secret.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { Decoder, Stream } from "@garmin/fitsdk";
import { unzipSync } from "fflate";

// Set to false to keep Garmin from adding a location to calendar days.
const ADD_LOCATION = true;
// The calendar shows runs from this day on. Older runs stay saved in data/workouts.json.
const CALENDAR_START = "2026-09-30";

const MI = 1609.344;

// ---------- Reading activity files: workouts (reps from laps) and long runs (mile splits) ----------
// Garmin sends the .fit inside a zip. Accept either.
function fitBytes(buf) {
  const u8 = new Uint8Array(buf);
  if (u8[0] === 0x50 && u8[1] === 0x4b) {
    const files = unzipSync(u8);
    const name = Object.keys(files).find((n) => n.toLowerCase().endsWith(".fit"));
    if (!name) throw new Error("No .fit file in the download");
    return files[name];
  }
  return u8;
}

function readFit(u8) {
  const decoder = new Decoder(Stream.fromByteArray(u8));
  const { messages, errors } = decoder.read();
  if (errors?.length) throw new Error(`FIT read error: ${errors[0]}`);
  const laps = (messages.lapMesgs || []).map((l) => ({
    m: l.totalDistance || 0,
    s: l.totalTimerTime ?? l.totalElapsedTime ?? 0,
    intensity: l.intensity, // "active", "rest", "warmup", "cooldown", "recovery" on structured workouts
  })).filter((l) => l.m > 0 && l.s > 0);
  // Running time only: a pause (time passes, distance doesn't) is left out of the splits.
  const records = [];
  let moving = 0, prev = null;
  for (const r of messages.recordMesgs || []) {
    if (r.distance == null || !r.timestamp) continue;
    const t = new Date(r.timestamp).getTime() / 1000;
    if (prev) {
      const dt = t - prev.t, dd = r.distance - prev.d;
      if (!(dt > 5 && dd < 5)) moving += dt;
    }
    prev = { t, d: r.distance };
    records.push({ d: r.distance, t: moving });
  }
  return { laps, records };
}

// ---------- formatting ----------
const clock = (sec) => {
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
};
const pacePerMi = (m, s) => `${clock((s / m) * MI)}/mi`;
const median = (xs) => { const a = [...xs].sort((x, y) => x - y); return a[Math.floor(a.length / 2)]; };

// Name a rep distance the way runners say it. GPS wobbles, so allow some slack.
const NAMED = [
  [100, "100m"], [150, "150m"], [200, "200m"], [300, "300m"], [400, "400m"], [500, "500m"], [600, "600m"],
  [800, "800m"], [1000, "1K"], [1200, "1200m"], [MI, "1 mi"], [2000, "2K"], [1.5 * MI, "1.5 mi"],
  [2 * MI, "2 mi"], [5000, "5K"], [3 * MI, "3 mi"], [4 * MI, "4 mi"], [5 * MI, "5 mi"],
];
function nameDistance(m) {
  let best = null;
  for (const [d, label] of NAMED) {
    const off = Math.abs(m - d);
    const ok = d <= 400 ? off <= 40 : off / d <= 0.12;
    if (ok && (!best || off / d < best.off)) best = { off: off / d, label };
  }
  if (best) return best.label;
  const miles = Math.round(m / MI);
  if (miles >= 2 && Math.abs(m / MI - miles) / miles <= 0.04) return `${miles} mi`;
  return m < 1000 ? `${Math.round(m / 50) * 50}m` : `${(m / MI).toFixed(1)} mi`;
}
// Reps ended by time, e.g. 2 min hills or 30 sec pick-ups.
function nameDuration(s) {
  if (s < 75) { const secs = Math.round(s / 5) * 5; return Math.abs(secs - s) <= 3 ? `${secs} sec` : null; }
  const mins = Math.round(s / 30) / 2;
  return Math.abs(mins * 60 - s) <= 6 ? `${mins} min` : null;
}
// "200m, 200m, 200m, 1 mi, 200m" -> "3 x 200m, 1 mi, 200m"; repeating patterns -> "3 x (400m, 200m, 800m)".
function nameSet(labels) {
  for (let k = 2; k <= 4; k++) {
    if (labels.length < k * 2) continue;
    const unit = labels.slice(0, k);
    let n = 0;
    while (labels.slice(n * k, n * k + k).join() === unit.join()) n++;
    if (n >= 2 && new Set(unit).size > 1) {
      const rest = labels.slice(n * k);
      return [`${n} x (${unit.join(", ")})`, ...(rest.length ? [nameSet(rest)] : [])].join(", ");
    }
  }
  const out = [];
  for (const l of labels) {
    const last = out[out.length - 1];
    if (last && last.label === l) last.n++; else out.push({ label: l, n: 1 });
  }
  return out.map((g) => (g.n > 1 ? `${g.n} x ${g.label}` : g.label)).join(", ");
}

// ---------- workouts from laps ----------
// Your laps are the source of truth: each rep is a lap you pressed (or a structured-workout step).
const WALK = 660;          // slower than 11:00/mi is a walk or standing rest, not running
const WORKOUT_PACE = 465;  // reps averaging slower than 7:45/mi aren't a workout (unless it's a structured workout on the watch)

function findReps(laps) {
  if (laps.length < 3) return null;
  const perMi = (l) => (l.s / l.m) * MI;
  const structured = laps.some((l) => l.intensity === "active") && laps.some((l) => l.intensity && l.intensity !== "active");
  const resting = laps.map((l) => l.m < 50 || perMi(l) > WALK);
  let fast, cut = null;
  if (structured) {
    fast = laps.map((l) => l.intensity === "active");
  } else {
    // Split the running laps at the biggest jump in pace. Reps are the group below it,
    // as long as the jump is real (at least 12% faster than the next slowest lap).
    // Very short laps (an accidental press, the last few steps) are left out of the comparison.
    const running = laps.filter((l, i) => !resting[i] && l.m >= 100).map(perMi);
    const sorted = [...running].sort((x, y) => x - y);
    let best = 1.12;
    for (let i = 0; i < sorted.length - 1; i++) {
      const ratio = sorted[i + 1] / sorted[i];
      if (ratio >= best) { best = ratio; cut = sorted[i]; }
    }
    if (cut != null) {
      fast = laps.map((l, i) => !resting[i] && perMi(l) <= cut && l.s >= 20);
    } else {
      // No pace jump, but running laps split up by rests (a track session with standing recoveries).
      fast = laps.map((l, i) => !resting[i] && l.s >= 20 && l.m <= 1.25 * MI);
    }
  }
  const blocks = [];
  laps.forEach((l, i) => {
    if (!fast[i]) return;
    if (blocks.length && fast[i - 1]) { const b = blocks[blocks.length - 1]; b.m += l.m; b.s += l.s; }
    else blocks.push({ m: l.m, s: l.s });
  });
  // A warm-up or cool-down can land in the fast group when recoveries are walks or standing rests.
  // Drop an end block that is much longer than every rep, or clearly slower than the reps.
  const pace = (b) => b.s / b.m;
  const trim = (end) => {
    if (blocks.length < 3) return false;
    const i = end === "first" ? 0 : blocks.length - 1;
    const others = blocks.filter((_, j) => j !== i);
    const longest = Math.max(...others.map((b) => b.m));
    const usual = median(others.map(pace));
    const b = blocks[i];
    if ((b.m > longest * 1.5 && pace(b) > usual * 1.04) || pace(b) > usual * 1.15) { blocks.splice(i, 1); return true; }
    return false;
  };
  while (trim("first")) {}
  while (trim("last")) {}
  // A short pick-up or stride (a quarter of a typical rep or less) isn't one of the reps.
  if (blocks.length >= 3) {
    const typical = median(blocks.map((b) => b.m));
    for (let i = blocks.length - 1; i >= 0; i--) if (blocks[i].m < typical * 0.25) blocks.splice(i, 1);
  }
  if (!blocks.length) return null;
  // Strides at the end of an easy run aren't a workout.
  if (blocks.reduce((t, b) => t + b.m, 0) < 1000) return null;
  // Clearly intervals: three or more similar reps of a mile and a bit or less.
  const ms = blocks.map((b) => b.m);
  const intervals = blocks.length >= 3 && median(ms) <= 1.25 * MI && Math.max(...ms) / Math.min(...ms) <= 1.4;
  if (!structured && cut == null && !intervals) return null;
  // The reps have to be workout pace, so an easy run with stops or walks isn't mistaken for one.
  const total = blocks.reduce((a, b) => ({ m: a.m + b.m, s: a.s + b.s }), { m: 0, s: 0 });
  if (!structured && (total.s / total.m) * MI > WORKOUT_PACE) return null;
  const slow = laps.filter((_, i) => !fast[i] && !resting[i]);
  // A single fast block only counts (as a tempo) if it is real running time with easy running around it.
  if (blocks.length === 1 && (blocks[0].m < 1.5 * MI || slow.length < 2)) return null;
  return blocks;
}

function describeReps(blocks) {
  const total = blocks.reduce((a, b) => ({ m: a.m + b.m, s: a.s + b.s }), { m: 0, s: 0 });
  const avg = pacePerMi(total.m, total.s);
  if (blocks.length === 1) {
    const label = nameDistance(blocks[0].m);
    return { title: `${label} tempo`, dist: label, pace: avg, note: `${label} at ${avg}.` };
  }
  const dists = blocks.map((b) => b.m), durs = blocks.map((b) => b.s);
  const durLabel = nameDuration(median(durs));
  const sameDur = durLabel && Math.max(...durs) - Math.min(...durs) <= 8;
  const labels = blocks.map((b) => nameDistance(b.m));
  let set;
  if (new Set(labels).size === 1) set = `${blocks.length} x ${labels[0]}`;
  else if (sameDur) set = `${blocks.length} x ${durLabel}`;
  else set = nameSet(labels);
  // Each rep's time. For a mile or longer, the per-mile pace reads better, but only when every rep is that long.
  const allLong = blocks.every((b) => b.m >= MI * 0.95);
  const reps = blocks.map((b) => (allLong ? pacePerMi(b.m, b.s).replace("/mi", "") : clock(b.s)));
  return {
    title: set,
    dist: set,
    pace: avg,
    note: `${set} at ${avg} average.\nReps: ${reps.join(", ")}`,
  };
}

// ---------- long runs: mile splits from the GPS/footpod record stream ----------
function mileSplits(records, laps) {
  const splits = [];
  if (records.length > 10) {
    let mark = MI, last = records[0].t, prev = records[0];
    for (const r of records) {
      while (r.d >= mark) {
        const frac = (mark - prev.d) / Math.max(r.d - prev.d, 0.001);
        const at = prev.t + frac * (r.t - prev.t);
        splits.push(at - last); last = at; mark += MI;
      }
      prev = r;
    }
  } else if (laps.every((l) => Math.abs(l.m - MI) / MI < 0.03 || l === laps[laps.length - 1])) {
    for (const l of laps) if (Math.abs(l.m - MI) / MI < 0.03) splits.push(l.s);
  }
  return splits.map(clock);
}

const BASE = "https://personal.connectapi.garmin.com";
const KEY = process.env.GARMIN_API_KEY;
if (!KEY) throw new Error("GARMIN_API_KEY secret is missing");

// 1. Trade the personal API key for a short-lived access token.
const tokenRes = await fetch(
  `${BASE}/personalapitoken-service/personal-api/personal-api-key/token`,
  { method: "POST", headers: { Authorization: `ApiKey ${KEY}` } }
);
if (!tokenRes.ok) throw new Error(`Token request failed: HTTP ${tokenRes.status}`);
// The reply may be JSON or the bare token as plain text, so handle both.
const tokenText = (await tokenRes.text()).trim();
let token;
try {
  const parsed = JSON.parse(tokenText);
  token = typeof parsed === "string" ? parsed
    : parsed.access_token ?? parsed.accessToken ?? parsed.token ?? parsed.jwt;
} catch {
  token = tokenText.replace(/^Bearer\s+/i, "");
}
if (!token) throw new Error("Could not find the access token in Garmin's reply");

// 2. Page through the whole history, 100 at a time. Everything is fetched,
// then anything that is a run (road, treadmill, trail, track, indoor, virtual) is kept.
const all = [];
for (let start = 0; ; start += 100) {
  const params = new URLSearchParams({ start: String(start), limit: "100", sortOrder: "desc", excludeChildren: "false" });
  const res = await fetch(`${BASE}/activitylist-service/activities/search/activities?${params}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  if (!res.ok) throw new Error(`Activity list failed: HTTP ${res.status}`);
  const page = await res.json();
  all.push(...page);
  if (page.length < 100) break;
}
const typeCounts = {};
for (const a of all) { const k = a.activityType?.typeKey || "unknown"; typeCounts[k] = (typeCounts[k] || 0) + 1; }
console.log(`Garmin has ${all.length} activities. By type: ${JSON.stringify(typeCounts)}`);
const isRun = (a) => /run/i.test(a.activityType?.typeKey || "") && !/multi_sport/i.test(a.activityType?.typeKey || "");
const activities = all.filter(isRun);
const yearCounts = {};
for (const a of activities) { const y = (a.startTimeLocal || "").slice(0, 4); yearCounts[y] = (yearCounts[y] || 0) + 1; }
console.log(`Runs kept: ${activities.length}. By year: ${JSON.stringify(yearCounts)}`);

// 3. Helpers.
const paceText = (secPerMi) => {
  if (!secPerMi || !isFinite(secPerMi)) return "";
  let m = Math.floor(secPerMi / 60), s = Math.round(secPerMi % 60);
  if (s === 60) { m += 1; s = 0; }
  return `${m}:${String(s).padStart(2, "0")}/mi`;
};
const clockText = (local) => {
  const [h, m] = local.slice(11, 16).split(":").map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
};
// Garmin names runs after the place, e.g. "New York Running".
const placeFrom = (name = "") => {
  const m = name.match(/^(.*\S)\s+(Running|Run|Trail Running|Treadmill Running|Track Running)$/i);
  return m ? m[1] : "";
};

// 4. Group runs by day (two runs on one day become one calendar entry).
const byDay = new Map();
for (const a of activities) {
  if (!a.startTimeLocal || !a.distance) continue;
  const day = a.startTimeLocal.slice(0, 10);
  if (!byDay.has(day)) byDay.set(day, []);
  byDay.get(day).push(a);
}

const garminDays = new Map();
for (const [day, list] of byDay) {
  list.sort((x, y) => x.startTimeLocal.localeCompare(y.startTimeLocal));
  const meters = list.reduce((s, a) => s + a.distance, 0);
  const secs = list.reduce((s, a) => s + (a.duration || 0), 0);
  const main = list.reduce((x, y) => (y.distance > x.distance ? y : x));
  const miles = meters / MI;
  const isRace = list.some((a) => a.eventType?.typeKey === "race");
  const isTrack = list.some((a) => /track/.test(a.activityType?.typeKey || ""));
  const kind = isRace ? "race" : isTrack ? "track" : miles >= 10 ? "long" : "easy";
  const title = isRace ? (main.activityName || "Race")
    : { track: "Track", long: "Long run", easy: "Easy run" }[kind];
  garminDays.set(day, {
    ids: list.map((a) => a.activityId),
    date: day,
    kind,
    title,
    location: ADD_LOCATION ? placeFrom(main.activityName) : "",
    time: clockText(list[0].startTimeLocal),
    miles: Math.round(miles * 100) / 100,
    pace: paceText(secs / miles),
  });
}

// 5. Read the activity file for each run once, and remember the result in data/workouts.json.
for (const day of [...garminDays.keys()]) if (day < CALENDAR_START) garminDays.delete(day);
let cache = {};
try { cache = JSON.parse(await readFile("data/workouts.json", "utf8")); } catch {}
const PER_SYNC = 200; // new files read per sync; older history fills in over a few syncs
const todo = [...garminDays.values()].sort((a, b) => b.date.localeCompare(a.date))
  .flatMap((g) => g.ids).filter((id) => !cache[id] || !(cache[id].laps || cache[id].error));
let read = 0, failed = 0;
for (const id of todo.slice(0, PER_SYNC)) {
  const res = await fetch(`${BASE}/download-service/files/activity/${id}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status === 429) { console.log("Garmin asked to slow down; the rest will be read next sync"); break; }
  if (!res.ok) { cache[id] = { error: res.status }; failed++; continue; }
  try {
    const { laps, records } = readFit(fitBytes(await res.arrayBuffer()));
    // Keep the laps themselves, so how workouts are read can improve without downloading again.
    cache[id] = {
      laps: laps.map((l) => (l.intensity ? [Math.round(l.m), Math.round(l.s * 10) / 10, l.intensity] : [Math.round(l.m), Math.round(l.s * 10) / 10])),
      splits: mileSplits(records, laps),
    };
    read++;
  } catch (e) {
    cache[id] = { error: String(e.message).slice(0, 80) }; failed++;
  }
  await new Promise((r) => setTimeout(r, 200));
}
console.log(`Activity files: ${read} read, ${failed} skipped, ${Math.max(todo.length - PER_SYNC, 0)} left for later syncs`);

// Turn what was read into calendar details: workouts get each rep, long runs get mile splits.
const LONG = 10;
const details = new Map();
for (const g of garminDays.values()) {
  const found = g.ids.map((id) => cache[id]).filter((c) => c && c.laps).map((c) => {
    const blocks = findReps(c.laps.map(([m, s, intensity]) => ({ m, s, intensity })));
    return { ...c, reps: blocks ? describeReps(blocks) : null };
  });
  if (!found.length) continue;
  const withReps = found.find((c) => c.reps);
  const longest = found.reduce((a, b) => ((b.splits?.length || 0) > (a.splits?.length || 0) ? b : a));
  if (g.miles >= LONG) {
    const parts = [];
    if (withReps) parts.push(`Included ${withReps.reps.title} at ${withReps.reps.pace}.`);
    // Use your watch's laps, so the splits match what Garmin shows. Without laps, fall back to mile-by-mile.
    const laps = (longest.laps || []).filter(([m]) => m >= 160);
    if (laps.length >= 3) parts.push(`Splits: ${laps.map(([m, s]) => (Math.abs(m - MI) / MI < 0.03 ? clock(s) : `${(m / MI).toFixed(2)} mi at ${pacePerMi(m, s)}`)).join(", ")}`);
    else if (longest.splits?.length) parts.push(`Mile splits: ${longest.splits.join(", ")}`);
    if (parts.length) details.set(g.date, { long: true, note: parts.join("\n") });
  } else if (withReps) {
    details.set(g.date, { ...withReps.reps });
  }
}

// 6. Merge into the calendar data in index.html.
const html = await readFile("index.html", "utf8");
const re = /(<script id="run-data"[^>]*>)([\s\S]*?)(<\/script>)/;
const found = html.match(re);
if (!found) throw new Error("Could not find the run-data block in index.html");
const data = JSON.parse(found[2]);

const RUN_KINDS = new Set(["easy", "track", "road", "threshold", "long", "race", "workout"]);
const byDate = new Map(data.runs.map((r) => [r.date, r]));
let added = 0, updated = 0;

for (const [day, g] of garminDays) {
  const mine = byDate.get(day);
  const { ids, ...entry } = g;
  if (!mine) { byDate.set(day, entry); added++; continue; }
  const before = JSON.stringify(mine);
  if (mine.kind === "rest") {
    // A logged rest day that has a Garmin run: it was a run after all. Keep any notes.
    Object.assign(mine, { ...entry, note: mine.note, reflection: mine.reflection });
    for (const k of ["note", "reflection"]) if (mine[k] === undefined) delete mine[k];
  } else if (RUN_KINDS.has(mine.kind)) {
    // Your entry wins for words; Garmin wins for miles; blanks get filled.
    mine.miles = g.miles;
    if (!mine.pace) mine.pace = g.pace;
    if (!mine.time) mine.time = g.time;
    if (!mine.location && ADD_LOCATION) mine.location = g.location;
  } else {
    // Lift or PT day with a run on it too: keep the entry, add the miles.
    mine.miles = g.miles;
    if (!mine.pace) mine.pace = g.pace;
  }
  if (JSON.stringify(mine) !== before) updated++;
}

// 7. Paces for workouts and long runs go in "splits", shown on the back of the tile when you click it.
// Your own note and check-in are never changed.
for (const e of byDate.values()) {
  // Undo the earlier layout, where details were added to the note.
  if ("myNote" in e) { if (e.myNote) e.note = e.myNote; else delete e.note; delete e.myNote; }
}
for (const [day, g] of garminDays) {
  const e = byDate.get(day), d = details.get(day);
  if (!e || ["rest", "lift", "pt"].includes(e.kind)) continue;
  // Workouts this sync named itself are marked "auto", so they can be renamed as the reading improves.
  const auto = e.auto || (e.kind === "workout" && e.title && e.title === e.dist);
  if (!d) {
    delete e.splits;
    if (auto) { Object.assign(e, { kind: g.kind, title: g.title, pace: g.pace }); delete e.dist; delete e.auto; }
    continue;
  }
  if (!d.long && (e.kind === "easy" || auto)) {
    // A run Garmin filed as easy turned out to be a workout.
    Object.assign(e, { kind: "workout", title: d.title, dist: d.dist, auto: true });
  }
  if (!d.long && (!e.pace || e.kind === "workout")) e.pace = d.pace;
  e.splits = `${g.miles.toFixed(2)} miles total\n${d.note}`;
}

// Your corrections in data/edits.json always win, e.g. { "2026-12-02": { "kind": "workout" } }.
let edits = {};
try { edits = JSON.parse(await readFile("data/edits.json", "utf8")); } catch {}
for (const [day, change] of Object.entries(edits)) {
  if (day.startsWith("_")) continue;
  const e = Object.assign(byDate.get(day) || { date: day }, change);
  for (const [k, v] of Object.entries(change)) if (v === "") delete e[k]; // "" clears a field
  byDate.set(day, e);
}

data.runs = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
data.runs = data.runs.filter((r) => r.date >= CALENDAR_START);

// One-time changes to the page so tiles with splits get the folded corner and flip over to show them.
// Each is skipped once it has been applied.
const SPLITS_CSS = '  .tf-back .splits { margin: 0; font-size: clamp(1.2rem, 3.4vw, 1.45rem); line-height: 1.5; font-style: italic; font-variant-numeric: tabular-nums; white-space: pre-line; text-align: center; }\n  .tf-back .felt + .splits { margin-top: 1.4rem; }\n  .tf-back { overflow-y: auto; justify-content: safe center; }\n';
const PATCHES = [
  ['${r.reflection ? ", has a check-in" : ""}', '${r.reflection || r.splits ? ", has a check-in" : ""}'],
  ['${r && r.reflection ? `<span class="ref-mark"', '${r && (r.reflection || r.splits) ? `<span class="ref-mark"'],
  ['(!editing && r && r.reflection) ? flipOpen', '(!editing && r && (r.reflection || r.splits)) ? flipOpen'],
  ['<p class="felt">${esc(r.reflection)}</p></div>`;', '${r.reflection ? `<p class="felt">${esc(r.reflection)}</p>` : ""}${r.splits ? `<p class="splits">${esc(r.splits)}</p>` : ""}</div>`;'],
  // Earlier splits styles, swapped for the current one.
  ['  .tf-back .splits { margin: 1rem 0 0; font-size: clamp(.95rem, 2.6vw, 1.05rem); line-height: 1.55; font-variant-numeric: tabular-nums; white-space: pre-line; }\n  .tf-back .felt + .splits { padding-top: .9rem; border-top: 1px solid rgba(58,31,38,.18); }\n  .tf-back .splits:first-child { margin-top: 0; }\n  .tf-back { overflow-y: auto; }\n', SPLITS_CSS],
  ['  .tf-back .splits { margin: 0; font-size: clamp(1.2rem, 3.4vw, 1.45rem); line-height: 1.5; font-style: italic; font-variant-numeric: tabular-nums; white-space: pre-line; }\n  .tf-back .felt + .splits { margin-top: 1.1rem; padding-top: 1.1rem; border-top: 1px solid rgba(58,31,38,.18); }\n  .tf-back { overflow-y: auto; justify-content: safe center; }\n', SPLITS_CSS],
  ['  .tf-back .felt { margin: 0;', SPLITS_CSS + '  .tf-back .felt { margin: 0;'],
  // The flipped card grows to fit what is on it, so the margin is even on every side.
  ['const W = Math.min(440, innerWidth * .84), H = Math.min(Math.max(W * .7, 260), innerHeight * .7);', 'const W = Math.min(440, innerWidth * .84); let H = Math.min(Math.max(W * .7, 260), innerHeight * .7);'],
  ['const x = (innerWidth - W) / 2, y = (innerHeight - H) / 2;', 'const x = (innerWidth - W) / 2; let y = (innerHeight - H) / 2;'],
  ['const from = `translate(${rect.left', 'let from = `translate(${rect.left'],
  ['document.body.append(scrim, card); tile.classList.add("flipping");', 'document.body.append(scrim, card); tile.classList.add("flipping");\n    { const fit = Math.min(card.querySelector(".tf-back").scrollHeight, innerHeight * .88); if (fit > H) { H = fit; y = (innerHeight - H) / 2; card.style.top = y + "px"; card.style.height = H + "px"; from = `translate(${rect.left + rect.width / 2 - (x + W / 2)}px, ${rect.top + rect.height / 2 - (y + H / 2)}px) scale(${rect.width / W}, ${rect.height / H}) rotate(${rot})`; card.style.transform = from; } }'],
];
let page = html;
for (const [from, to] of PATCHES) if (!page.includes(to) && page.includes(from)) page = page.replace(from, to);
const out = page.replace(re, (_, open, _old, close) => `${open}\n${JSON.stringify(data, null, 2)}\n${close}`);
if (out !== html) await writeFile("index.html", out);
console.log(`Calendar: ${added} days added, ${updated} days updated, ${data.runs.length} total`);

// 8. Also keep a plain list of every run for other uses (like the split stickers).
await mkdir("data", { recursive: true });
const runs = [...garminDays.values()].map(({ ids, ...r }) => ({ ...r, ...(details.get(r.date) || {}) }))
  .sort((a, b) => b.date.localeCompare(a.date));
await writeFile("data/workouts.json", JSON.stringify(cache) + "\n");
await writeFile("data/runs.json", JSON.stringify({ updated: new Date().toISOString(), runs }, null, 2) + "\n");
