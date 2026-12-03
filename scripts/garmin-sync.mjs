// Pulls recent runs from the Garmin Connect Personal API and saves them to data/runs.json.
// Runs inside GitHub Actions. The key comes from the GARMIN_API_KEY repository secret.
import { mkdir, writeFile } from "node:fs/promises";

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
  if (!token) console.log(`Token reply fields: ${Object.keys(parsed).join(", ")}`);
} catch {
  token = tokenText.replace(/^Bearer\s+/i, "");
}
if (!token) {
  console.log(`Content-Type: ${tokenRes.headers.get("content-type")}, length: ${tokenText.length}`);
  throw new Error("Could not find the access token in Garmin's reply");
}

// 2. Get the most recent runs.
const params = new URLSearchParams({ activityType: "running", limit: "30", sortOrder: "desc" });
const listRes = await fetch(`${BASE}/activitylist-service/activities/search/activities?${params}`, {
  headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
});
if (!listRes.ok) throw new Error(`Activity list failed: HTTP ${listRes.status}`);
const activities = await listRes.json();

// 3. Keep only what the site needs.
const paceFrom = (secondsPerKm) => {
  if (!secondsPerKm || !isFinite(secondsPerKm)) return null;
  const m = Math.floor(secondsPerKm / 60);
  const s = Math.round(secondsPerKm % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
};

const runs = activities.map((a) => {
  const km = (a.distance ?? 0) / 1000;
  const mi = km / 1.609344;
  return {
    id: a.activityId,
    name: a.activityName,
    date: a.startTimeLocal,
    type: a.activityType?.typeKey,
    race: a.eventType?.typeKey === "race",
    distanceKm: +km.toFixed(2),
    distanceMi: +mi.toFixed(2),
    durationSec: Math.round(a.duration ?? 0),
    pacePerKm: km ? paceFrom(a.duration / km) : null,
    pacePerMi: mi ? paceFrom(a.duration / mi) : null,
    avgHR: a.averageHR ?? null,
    elevationGainM: a.elevationGain ?? null,
  };
});

await mkdir("data", { recursive: true });
await writeFile("data/runs.json", JSON.stringify({ updated: new Date().toISOString(), runs }, null, 2) + "\n");
console.log(`Saved ${runs.length} runs to data/runs.json`);
