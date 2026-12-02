// Daily change log. Runs at 10:30 PM Pacific (see .github/workflows/daily-log.yml).
// Reads the data the fetch scripts just wrote, compares it with the last saved snapshot, and records only what
// changed, separately for each league: matchup score changes, and players added / dropped / moved between teams.
import { mkdir, writeFile, readFile } from "node:fs/promises";

const OUT = "data/changelog";
const FORCE = process.env.FORCE === "true";                      // manual test run: skip the time check
const now = process.env.LOG_NOW ? new Date(process.env.LOG_NOW) : new Date();
const pt = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now).map(p => [p.type, p.value]));
const today = `${pt.year}-${pt.month}-${pt.day}`;
const minutes = Number(pt.hour) * 60 + Number(pt.minute);
// Two cron times cover daylight and standard time, so only the one that lands at 10:00-11:45 PM Pacific does the work
if (!FORCE && (minutes < 1320 || minutes > 1425)) { console.log(`It is ${pt.hour}:${pt.minute} Pacific, not the 10:30 PM window. Nothing to do.`); process.exit(0); }

const readJSON = async f => { try { return JSON.parse(await readFile(f, "utf8")); } catch { return null; } };
const round2 = n => Math.round(n * 100) / 100;
await mkdir(OUT, { recursive: true });

// ---- build a comparable state for each kind of league ------------------------------------------------
async function fantraxState(dir) {
  const st = await readJSON(`${dir}/standings.json`), mu = await readJSON(`${dir}/matchups.json`), ro = await readJSON(`${dir}/rosters.json`);
  if (!st || !mu || !ro) return null;
  const pi = (await readJSON(`${dir}/playerIds.json`)) || {};
  const stand = Array.isArray(st) ? st : st.standings || [];
  const names = Object.fromEntries(stand.map(t => [t.teamId, t.teamName]));
  const nm = id => { const n = (pi[id] && pi[id].name) || id, i = n.indexOf(", "); return i > 0 ? n.slice(i + 2) + " " + n.slice(0, i) : n; };
  const val = t => t.score ?? t.categoryWins ?? null;
  const games = (mu.matchups || []).filter(m => names[m.away && m.away.teamId] && names[m.home && m.home.teamId]) // drops the "vs league average" game
    .map(m => ({ a: m.away.teamId, h: m.home.teamId, as: val(m.away), hs: val(m.home) }));
  const owners = {};
  for (const [tid, r] of Object.entries(ro.rosters || {})) if (names[tid]) {
    owners[tid] = {}; for (const p of r.rosterItems || []) owners[tid][p.id] = { n: nm(p.id), pos: p.position };
  }
  return { period: mu.period, names, games, owners };
}
async function sleeperState(dir) {
  const teams = await readJSON(`${dir}/teams.json`), mu = await readJSON(`${dir}/matchups.json`);
  if (!teams || !mu) return null;
  const pl = (await readJSON(`${dir}/players.json`)) || {};
  const names = Object.fromEntries(teams.map(t => [String(t.roster_id), (t.name || "").trim()]));
  const wk = mu.currentWeek, byM = {};
  for (const x of (mu.weeks && mu.weeks[wk]) || []) if (x.m != null) (byM[x.m] = byM[x.m] || []).push(x);
  const games = Object.values(byM).filter(g => g.length === 2).map(([a, b]) => ({ a: String(a.r), h: String(b.r), as: a.p, hs: b.p }));
  const owners = {};
  for (const t of teams) { owners[String(t.roster_id)] = {}; for (const id of t.players || []) owners[String(t.roster_id)][id] = { n: (pl[id] && pl[id][0]) || id, pos: pl[id] && pl[id][1] }; }
  return { period: wk, names, games, owners };
}
const SPORTS = { baseball: ["data", fantraxState], football: ["data/football", sleeperState], basketball: ["data/basketball", fantraxState] };

// ---- compare with the last snapshot --------------------------------------------------------------------
function diff(prev, cur) {
  let matchups;
  if (prev.period !== cur.period) {
    matchups = { kind: "new-period", period: cur.period, previousPeriod: prev.period, games: cur.games.map(g => ({ away: cur.names[g.a], home: cur.names[g.h] })) };
  } else {
    const before = new Map(prev.games.map(g => [g.a + "|" + g.h, g])), changes = [];
    for (const g of cur.games) {
      const o = before.get(g.a + "|" + g.h); if (!o) continue;
      const da = round2((g.as ?? 0) - (o.as ?? 0)), dh = round2((g.hs ?? 0) - (o.hs ?? 0));
      if (da || dh) changes.push({ away: cur.names[g.a], home: cur.names[g.h], awayScore: g.as, homeScore: g.hs, awayDelta: da, homeDelta: dh });
    }
    matchups = { kind: changes.length ? "changes" : "none", period: cur.period, changes };
  }
  const where = (owners) => { const m = {}; for (const [tid, ps] of Object.entries(owners)) for (const [pid, p] of Object.entries(ps)) m[pid] = { tid, ...p }; return m; };
  const pw = where(prev.owners), cw = where(cur.owners), added = [], dropped = [], moved = [];
  for (const [pid, c] of Object.entries(cw)) {
    if (!pw[pid]) added.push({ player: c.n, pos: c.pos, team: cur.names[c.tid] });
    else if (pw[pid].tid !== c.tid) moved.push({ player: c.n, pos: c.pos, from: prev.names[pw[pid].tid] || pw[pid].tid, to: cur.names[c.tid] });
  }
  for (const [pid, p] of Object.entries(pw)) if (!cw[pid]) dropped.push({ player: p.n, pos: p.pos, team: prev.names[p.tid] || p.tid });
  return { matchups, transactions: { added, dropped, moved } };
}

for (const [sport, [dir, build]] of Object.entries(SPORTS)) {
  try {
    const cur = await build(dir);
    if (!cur) { console.log(`${sport}: no data files yet, skipped`); continue; }
    const logPath = `${OUT}/${sport}-log.json`, snapPath = `${OUT}/${sport}-snapshot.json`;
    const log = (await readJSON(logPath)) || { sport, entries: [] };
    if (!FORCE && log.entries[0] && log.entries[0].date === today) { console.log(`${sport}: already logged today`); continue; }
    const prev = await readJSON(snapPath);
    log.entries.unshift({ date: today, takenAt: now.toISOString(), previousAt: prev ? prev.takenAt : null, baseline: !prev, ...(prev ? diff(prev, cur) : {}) });
    // no cap: every day stays in the log permanently
    await writeFile(logPath, JSON.stringify(log, null, 1));
    await writeFile(snapPath, JSON.stringify({ takenAt: now.toISOString(), ...cur }));
    console.log(`${sport}: ${prev ? "logged changes" : "saved the starting snapshot"}`);
  } catch (e) { console.error(`${sport}: FAILED - ${e.message || e}`); }
}
