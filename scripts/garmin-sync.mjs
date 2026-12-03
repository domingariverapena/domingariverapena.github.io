// Pulls every run from the Garmin Connect Personal API and adds it to the
// run calendar on the site (the run-data block inside index.html).
// Runs inside GitHub Actions. The key comes from the GARMIN_API_KEY repository secret.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { Decoder, Stream } from "@garmin/fitsdk";
import { unzipSync } from "fflate";

// Set to false to keep Garmin from adding a location to calendar days.
const ADD_LOCATION = true;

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

// Name a rep distance the way runners say it.
const NAMED = [
  [200, "200m"], [300, "300m"], [400, "400m"], [500, "500m"], [600, "600m"], [800, "800m"],
  [1000, "1K"], [1200, "1200m"], [MI, "1 mi"], [2000, "2K"], [1.5 * MI, "1.5 mi"],
  [2 * MI, "2 mi"], [5000, "5K"], [3 * MI, "3 mi"], [4 * MI, "4 mi"], [5 * MI, "5 mi"],
];
function nameDistance(m) {
  let best = null;
  for (const [d, label] of NAMED) {
    const off = Math.abs(m - d) / d;
    if (off <= 0.06 && (!best || off < best.off)) best = { off, label };
  }
  if (best) return best.label;
  return m < 1000 ? `${Math.round(m / 10) * 10}m` : `${(m / MI).toFixed(1)} mi`;
}
// Reps ended by time, e.g. 2 min hills.
function nameDuration(s) {
  const mins = Math.round(s / 30) / 2;
  return Math.abs(mins * 60 - s) <= 6 ? `${mins} min` : null;
}

// ---------- workouts from laps ----------
// Fast laps (reps) sit well under the run's typical lap pace. Neighbouring fast laps join into one block.
function findReps(laps) {
  if (laps.length < 3) return null;
  const structured = laps.some((l) => l.intensity === "active") && laps.some((l) => l.intensity && l.intensity !== "active");
  let fast;
  if (structured) {
    fast = laps.map((l) => l.intensity === "active");
  } else {
    const paces = laps.map((l) => l.s / l.m);
    // Split the laps at the biggest jump in pace. Reps are the group below it,
    // as long as the jump is real (at least 12% faster than the next slowest lap).
    const sorted = [...paces].sort((x, y) => x - y);
    let cut = null, best = 1.12;
    for (let i = 0; i < sorted.length - 1; i++) {
      const ratio = sorted[i + 1] / sorted[i];
      if (ratio >= best) { best = ratio; cut = sorted[i]; }
    }
    if (cut == null) return null;
    fast = paces.map((p, i) => p <= cut && laps[i].s >= 20);
  }
  const blocks = [];
  laps.forEach((l, i) => {
    if (!fast[i]) return;
    if (blocks.length && fast[i - 1]) { const b = blocks[blocks.length - 1]; b.m += l.m; b.s += l.s; }
    else blocks.push({ m: l.m, s: l.s });
  });
  if (!blocks.length) return null;
  // Strides at the end of an easy run aren't a workout.
  if (blocks.reduce((t, b) => t + b.m, 0) < 1000) return null;
  const slow = laps.filter((_, i) => !fast[i]);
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
  const sameDist = Math.max(...dists) / Math.min(...dists) <= 1.08;
  const durLabel = nameDuration(median(durs));
  const sameDur = durLabel && Math.max(...durs) - Math.min(...durs) <= 8;
  let set;
  if (sameDist) set = `${blocks.length} x ${nameDistance(median(dists))}`;
  else if (sameDur) set = `${blocks.length} x ${durLabel}`;
  else set = blocks.map((b) => nameDistance(b.m)).join(", ");
  // Mile-or-longer reps read best as pace; shorter reps as their time.
  const reps = blocks.map((b) => (b.m >= MI * 0.95 ? pacePerMi(b.m, b.s).replace("/mi", "") : clock(b.s)));
  return {
    title: set,
    dist: set,
    pace: avg,
    note: `${set} at ${avg} average. Reps: ${reps.join(", ")}.`,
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
let cache = {};
try { cache = JSON.parse(await readFile("data/workouts.json", "utf8")); } catch {}
const PER_SYNC = 200; // new files read per sync; older history fills in over a few syncs
const todo = [...garminDays.values()].sort((a, b) => b.date.localeCompare(a.date))
  .flatMap((g) => g.ids).filter((id) => !(id in cache));
let read = 0, failed = 0;
for (const id of todo.slice(0, PER_SYNC)) {
  const res = await fetch(`${BASE}/download-service/files/activity/${id}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status === 429) { console.log("Garmin asked to slow down; the rest will be read next sync"); break; }
  if (!res.ok) { cache[id] = { error: res.status }; failed++; continue; }
  try {
    const { laps, records } = readFit(fitBytes(await res.arrayBuffer()));
    const blocks = findReps(laps);
    cache[id] = { reps: blocks ? describeReps(blocks) : null, splits: mileSplits(records, laps) };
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
  const found = g.ids.map((id) => cache[id]).filter((c) => c && !c.error);
  if (!found.length) continue;
  const withReps = found.find((c) => c.reps);
  const longest = found.reduce((a, b) => ((b.splits?.length || 0) > (a.splits?.length || 0) ? b : a));
  if (g.miles >= LONG) {
    const parts = [];
    if (withReps) parts.push(`Included ${withReps.reps.title} at ${withReps.reps.pace}.`);
    if (longest.splits?.length) parts.push(`Mile splits: ${longest.splits.join(", ")}.`);
    if (parts.length) details.set(g.date, { long: true, note: parts.join(" ") });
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

// 7. Add workout and long run details after your own words.
// Your original note is kept in "myNote" so the details are rebuilt cleanly each sync, never doubled.
for (const [day, d] of details) {
  const e = byDate.get(day);
  if (!e || ["rest", "lift", "pt"].includes(e.kind)) continue;
  if (!("myNote" in e)) e.myNote = e.note || "";
  if (!d.long && e.kind === "easy") {
    // A run Garmin filed as easy turned out to be a workout.
    Object.assign(e, { kind: "workout", title: d.title, dist: d.dist });
  }
  if (!d.long && (!e.pace || e.kind === "workout")) e.pace = d.pace;
  e.note = [e.myNote, d.note].filter(Boolean).join(" ");
}

// Your corrections in data/edits.json always win, e.g. { "2026-12-02": { "kind": "workout" } }.
let edits = {};
try { edits = JSON.parse(await readFile("data/edits.json", "utf8")); } catch {}
for (const [day, change] of Object.entries(edits)) {
  if (day.startsWith("_")) continue;
  byDate.set(day, Object.assign(byDate.get(day) || { date: day }, change));
}

data.runs = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
const out = html.replace(re, (_, open, _old, close) => `${open}\n${JSON.stringify(data, null, 2)}\n${close}`);
if (out !== html) await writeFile("index.html", out);
console.log(`Calendar: ${added} days added, ${updated} days updated, ${data.runs.length} total`);

// 8. Also keep a plain list of every run for other uses (like the split stickers).
await mkdir("data", { recursive: true });
const runs = [...garminDays.values()].map(({ ids, ...r }) => ({ ...r, ...(details.get(r.date) || {}) }))
  .sort((a, b) => b.date.localeCompare(a.date));
await writeFile("data/workouts.json", JSON.stringify(cache) + "\n");
await writeFile("data/runs.json", JSON.stringify({ updated: new Date().toISOString(), runs }, null, 2) + "\n");
