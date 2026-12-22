// User-owned Garmin Personal API sync. Only derived calendar fields are written.
import { readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, resolve, relative } from 'node:path';
import { Decoder, Stream } from '@garmin/fitsdk';
import { unzipSync } from 'fflate';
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
    trigger: l.lapTrigger,
    step: l.wktStepIndex,
    intensity: l.intensity, // "active", "rest", "warmup", "cooldown", "recovery" on structured workouts
  })).filter((l) => l.m > 0 && l.s > 0);
  return laps;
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

function findReps(laps, { markedOnly = false } = {}) {
  if (!laps.length) return null;
  const perMi = (l) => (l.s / l.m) * MI;
  const structured = laps.some((l) => l.intensity === "active") && laps.some((l) => l.intensity && l.intensity !== "active");
  if (structured) {
    const reps=[];
    laps.forEach((l,i)=>{
      if (l.intensity!=='active') return;
      const last=laps[i-1];
      if (reps.length && last?.intensity==='active' && last.step===l.step) {
        reps.at(-1).m+=l.m; reps.at(-1).s+=l.s;
      } else reps.push({m:l.m,s:l.s});
    });
    return reps.length ? reps : null;
  }
  if (markedOnly || laps.length<3) return null;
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


const RUN_BLOCK = /(^[\t ]*<script id="run-data"[^>]*>)([\s\S]*?)(<\/script>)/m;
const BASE = 'https://personal.connectapi.garmin.com';
const FIRST_MARKED_DAY = '2026-12-22';
const MAX_DOWNLOADS = 130;
const MAX_DOWNLOAD_WINDOW = 8 * 60 * 1000;
const editFields = ['kind','title','note','reflection','miles','pace','dist','splits'];
const LONG = 8; // strictly above eight miles
const outputFields = new Set(['date','kind','title','miles','pace','dist','splits']);

function untrustedDate(a) {
  const d = typeof a.startTimeLocal === 'string' ? a.startTimeLocal.slice(0,10) : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return '';
  const utc = new Date(`${d}T00:00:00Z`);
  return Number.isFinite(+utc) && utc.toISOString().slice(0,10) === d ? d : '';
}
function sanitizeExisting(row) {
  delete row.location;
  delete row.time;
  if (row.kind === 'easy') {
    delete row.pace;
    delete row.dist;
    delete row.splits;
  }
}
function makeEntry(date, day) {
  if (!day.length || day.some(x => !Array.isArray(x.laps))) return null;
  const meters = day.reduce((n,x)=>n+x.meters,0), duration = day.reduce((n,x)=>n+x.duration,0);
  if (!(meters>0 && duration>0)) return null;
  const miles = Math.round((meters/MI)*100)/100;
  const isLong = meters > LONG * MI + 0.01;
  const allLaps = day.flatMap(x=>x.laps);
  const blocks = day.flatMap(x=>findReps(x.laps,{markedOnly:true}) ?? []);
  const rep = blocks.length ? describeReps(blocks) : null;
  const isTrack = day.some(x=>x.track);
  const kind = isLong ? 'long' : rep && isTrack ? 'track' : rep ? 'workout' : 'easy';
  const title = {long:'Long run',track:'Track',workout:'Workout',easy:'Easy run'}[kind];
  const entry = {date,kind,title,miles};
  if (isLong) {
    const laps = allLaps.map(l => Math.abs(l.m-MI)/MI<.03 ? clock(l.s) : `${(l.m/MI).toFixed(2)} mi at ${pacePerMi(l.m,l.s)}`);
    entry.pace = pacePerMi(meters,duration);
    if (laps.length) entry.splits = `${miles.toFixed(2)} miles total\nLaps: ${laps.join(', ')}`;
  } else if (rep) {
    entry.dist = rep.dist;
    entry.pace = rep.pace;
    entry.splits = `${miles.toFixed(2)} miles total\n${rep.note}`;
  }
  if (Object.keys(entry).some(k=>!outputFields.has(k))) throw Error('Unexpected calendar field');
  return entry;
}
function patchCalendar(html, add, edits = {}) {
  const found = html.match(RUN_BLOCK);
  if (!found) throw Error('Calendar JSON not found');
  const data = JSON.parse(found[2]);
  if (!Array.isArray(data.runs)) throw Error('Calendar entries not found');
  const known = new Map(data.runs.map(r=>[r.date,r]));
  for (const row of data.runs) sanitizeExisting(row);
  for (const row of add) {
    const existing=known.get(row.date);
    if (existing) {
      // Update only an existing easy run newly qualified as long; keep authored text.
      if (row.kind !== 'long' || existing.kind !== 'easy' || !(Number(existing.miles)>LONG)) continue;
      existing.kind='long';
      if (/^easy( run)?$/i.test(existing.title??'')) existing.title='Long run';
      if (row.splits) existing.splits=row.splits;
      if (row.pace) existing.pace=row.pace;
      continue;
    }
    known.set(row.date,row);
    data.runs.push(row);
  }
  // Preserve explicit owner edits, but never allow location or start-time fields.
  const rows = new Map(data.runs.map(row => [row.date, row]));
  for (const [date, change] of Object.entries(edits)) {
    if (untrustedDate({startTimeLocal:date}) !== date || !change || typeof change !== 'object') continue;
    const relevant = editFields.filter(k => Object.hasOwn(change, k));
    if (!relevant.length) continue;
    const row = rows.get(date) ?? {date};
    for (const key of relevant) {
      if (change[key] === '') delete row[key];
      else if (typeof change[key] === 'string' || (key === 'miles' && Number.isFinite(change[key]))) row[key] = change[key];
    }
    sanitizeExisting(row);
    rows.set(date,row);
  }
  data.runs = [...rows.values()].sort((a,b)=>a.date.localeCompare(b.date));
  const encoded = JSON.stringify(data,null,2).replaceAll('<','\\u003c');
  return html.replace(RUN_BLOCK,(_,open,_old,close)=>`${open}\n${encoded}\n${close}`);
}
async function fetchGarmin() {
  const key = process.env.GARMIN_API_KEY;
  if (!key) throw Error('Garmin secret is missing or expired');
  const request = (path, args) => fetch(`${BASE}${path}`,{...args,redirect:'error',signal:AbortSignal.timeout(30000)});
  const auth = await request('/personalapitoken-service/personal-api/personal-api-key/token',{method:'POST',headers:{Authorization:`ApiKey ${key}`}});
  if (!auth.ok) throw Error(`Garmin token request: HTTP ${auth.status}`);
  const text = (await auth.text()).trim();
  let token;
  try { const a=JSON.parse(text); token=typeof a==='string' ? a : a.access_token ?? a.accessToken ?? a.token ?? a.jwt; }
  catch { token=text.replace(/^Bearer\s+/i,''); }
  if (!token) throw Error('Garmin token response was missing a token');
  const headers = {Authorization:`Bearer ${token}`};
  const days = new Map();
  const seen = new Set();
  const listDeadline=Date.now()+90_000;
  for (let start=0;;start+=100) {
    if (Date.now()>listDeadline || start>=25_000) throw Error('Activity history listing exceeded this run’s safety bound');
    const params = new URLSearchParams({start:String(start),limit:'100',sortOrder:'desc',excludeChildren:'false'});
    const r = await request(`/activitylist-service/activities/search/activities?${params}`,{headers:{...headers,Accept:'application/json'}});
    if (!r.ok) throw Error(`Garmin activity list: HTTP ${r.status}`);
    const result=await r.json();
    if (!Array.isArray(result)) throw Error('Garmin activity list had unexpected format');
    for (const a of result) {
      const type=a.activityType?.typeKey||'';
      if (!/run/i.test(type)||/multi_sport/i.test(type)) continue;
      const day=untrustedDate(a), id=a.activityId;
      if (!day || !Number.isSafeInteger(id)||id<=0||seen.has(id)) continue;
      if (!Number.isFinite(a.distance)||a.distance<=0||!Number.isFinite(a.duration)||a.duration<=0) continue;
      seen.add(id);
      if (!days.has(day)) days.set(day,[]);
      days.get(day).push({id,meters:a.distance,duration:a.duration,track:/track/i.test(type)});
    }
    if (result.length<100) break;
  }
  return {days,async fill(activity) {
    const r=await request(`/download-service/files/activity/${activity.id}`,{headers});
    if (r.status===429) return 'rate-limit';
    if (r.status===404 || r.status===410) return 'absent';
    if (!r.ok) throw Error(`Garmin activity file: HTTP ${r.status}`);
    try { activity.laps=readFit(fitBytes(await r.arrayBuffer())); }
    catch { return 'unreadable'; } // do not print Garmin data from FIT errors
    return activity.laps.length ? 'ok' : 'absent';
  }};
}
async function main() {
  const args=process.argv.slice(2);
  if (args[0]==='--fixture') {
    if (args.length!==4) throw Error('Expected --fixture JSON HTML OUTPUT');
    const fixture=JSON.parse(await readFile(args[1],'utf8'));
    const html=await readFile(args[2],'utf8');
    const days=Array.isArray(fixture)?fixture:fixture.days;
    const entries=days.map(({date,activities})=>makeEntry(date,activities)).filter(Boolean);
    await writeFile(args[3],patchCalendar(html,entries,fixture.edits));
    return;
  }
  const reviewFile = args[0]==='--review-history' && args.length===2 ? args[1] : '';
  if (args.length && !reviewFile) throw Error('Unsupported arguments');
  if (reviewFile && (process.env.GITHUB_ACTIONS || process.env.CI)) throw Error('The candidate review is local only; never run it in CI');
  if (reviewFile && (!isAbsolute(reviewFile) || !relative(resolve('.'),resolve(reviewFile)).startsWith('../'))) {
    throw Error('Choose an absolute review output path outside this repository');
  }
  const html=await readFile('index.html','utf8');
  const match=html.match(RUN_BLOCK);
  if (!match) throw Error('Calendar JSON not found');
  const known=new Map(JSON.parse(match[2]).runs.map(x=>[x.date,x]));
  let edits;
  try { edits=JSON.parse(await readFile('data/edits.json','utf8')); }
  catch (e) { if(e.code!=='ENOENT') throw Error('Calendar edits could not be read'); }
  if (edits != null && (typeof edits !== 'object' || Array.isArray(edits))) throw Error('Calendar edits must be an object');
  const {days,fill}=await fetchGarmin();
  const added=[], candidates=[];
  let awaiting=0, downloads=0, incomplete=0, rateLimited=false;
  const toCheck=[...days.entries()].sort(([a],[b])=>b.localeCompare(a)).filter(([date,activities])=>{
    const meters=activities.reduce((n,a)=>n+a.meters,0), row=known.get(date);
    if (reviewFile) return date<FIRST_MARKED_DAY && meters <= LONG*MI+0.01 && !['track','workout','lift','pt','rest'].includes(row?.kind);
    return !row || (row.kind==='easy' && Number(row.miles)>LONG && meters>LONG*MI+0.01 && !edits?.[date]?.kind);
  });
  const end=Date.now()+MAX_DOWNLOAD_WINDOW;
  const lastFullDay=new Date(Date.now()-36*3600*1000).toISOString().slice(0,10);
  for (const [i,[date,activities]] of toCheck.entries()) {
    if (!reviewFile && (downloads+activities.length>MAX_DOWNLOADS || Date.now()>end)) { awaiting+=toCheck.length-i; break; }
    let pending=false;
    for (const activity of activities) {
      downloads++;
      const outcome=await fill(activity);
      if (outcome==='rate-limit') { rateLimited=true; break; }
      if (outcome!=='ok') {
        if (date>=lastFullDay && !reviewFile) { pending=true; break; } // retry fresh files tomorrow
        activity.laps=[];
        incomplete++;
      }
    }
    if (rateLimited) { awaiting+=toCheck.length-i; break; }
    if (pending) { awaiting++; continue; }
    if (reviewFile) {
      const marked=activities.some(a=>findReps(a.laps,{markedOnly:true}));
      const possible=activities.flatMap(a=>findReps(a.laps)??[]);
      if (!marked && possible.length>=3 && Math.max(...possible.map(b=>b.m))/Math.min(...possible.map(b=>b.m))<=1.5) {
        candidates.push({date,proposedDescription:describeReps(possible).note});
      }
      continue;
    }
    const entry=makeEntry(date,activities);
    if (entry) added.push(entry);
  }
  if (reviewFile) {
    await writeFile(reviewFile,JSON.stringify({candidates,complete:!rateLimited,filesWithoutLaps:incomplete},null,2)+'\n',{flag:'wx',mode:0o600});
    console.log(`Local review complete: ${candidates.length} candidate days${rateLimited?' (partial: Garmin rate limited)':''}`);
    return;
  }
  const next=patchCalendar(html,added,edits);
  if (next!==html) await writeFile('index.html',next);
  console.log(`Calendar: ${added.length} days added or upgraded; ${awaiting} still to check; ${incomplete} activity files lacked usable laps${rateLimited?' (Garmin rate limited this run)':''}`);
}
await main();
