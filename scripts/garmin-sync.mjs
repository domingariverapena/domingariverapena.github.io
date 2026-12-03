// Pulls every run from the Garmin Connect Personal API and adds it to the
// run calendar on the site (the run-data block inside index.html).
// Runs inside GitHub Actions. The key comes from the GARMIN_API_KEY repository secret.
import { mkdir, readFile, writeFile } from "node:fs/promises";

// Set to false to keep Garmin from adding a location to calendar days.
const ADD_LOCATION = true;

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

// 2. Page through the whole running history, 100 at a time.
const activities = [];
for (let start = 0; ; start += 100) {
  const params = new URLSearchParams({ activityType: "running", start: String(start), limit: "100", sortOrder: "desc" });
  const res = await fetch(`${BASE}/activitylist-service/activities/search/activities?${params}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  if (!res.ok) throw new Error(`Activity list failed: HTTP ${res.status}`);
  const page = await res.json();
  activities.push(...page);
  if (page.length < 100) break;
}
console.log(`Garmin returned ${activities.length} runs`);

// 3. Helpers.
const MI = 1609.344;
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
    date: day,
    kind,
    title,
    location: ADD_LOCATION ? placeFrom(main.activityName) : "",
    time: clockText(list[0].startTimeLocal),
    miles: Math.round(miles * 100) / 100,
    pace: paceText(secs / miles),
  });
}

// 5. Merge into the calendar data in index.html.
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
  if (!mine) { byDate.set(day, g); added++; continue; }
  const before = JSON.stringify(mine);
  if (mine.kind === "rest") {
    // A logged rest day that has a Garmin run: it was a run after all. Keep any notes.
    Object.assign(mine, { ...g, note: mine.note, reflection: mine.reflection });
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

data.runs = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
const out = html.replace(re, (_, open, _old, close) => `${open}\n${JSON.stringify(data, null, 2)}\n${close}`);
if (out !== html) await writeFile("index.html", out);
console.log(`Calendar: ${added} days added, ${updated} days updated, ${data.runs.length} total`);

// 6. Also keep a plain list of every run for other uses (like the split stickers).
await mkdir("data", { recursive: true });
const runs = [...garminDays.values()].sort((a, b) => b.date.localeCompare(a.date));
await writeFile("data/runs.json", JSON.stringify({ updated: new Date().toISOString(), runs }, null, 2) + "\n");
Ok 
