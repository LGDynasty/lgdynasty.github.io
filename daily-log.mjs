// Daily change log. Aimed at 10:30 PM Pacific, with retries until 4 AM (see .github/workflows/daily-log.yml).
// Reads the data the fetch scripts just wrote, compares it with the last saved snapshot, and records only what
// changed, separately for each league: matchup score changes, and players added / dropped / moved between teams.
import { mkdir, writeFile, readFile } from "node:fs/promises";

const OUT = "data/changelog";
const FORCE = process.env.FORCE === "true";                      // manual test run: skip the time check
const now = process.env.LOG_NOW ? new Date(process.env.LOG_NOW) : new Date();
const pt = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now).map(p => [p.type, p.value]));
const ptDate = `${pt.year}-${pt.month}-${pt.day}`;
const minutes = Number(pt.hour) * 60 + Number(pt.minute);
// GitHub can start scheduled jobs late, so anything from 10 PM to 4 AM Pacific counts as tonight's log.
// A run after midnight is filed under the night it belongs to (the previous date).
const yesterday = new Date(Date.UTC(+pt.year, +pt.month - 1, +pt.day - 1)).toISOString().slice(0, 10);
const inWindow = minutes >= 1320 || minutes < 240;
const today = minutes < 240 ? yesterday : ptDate;
const CHECK = process.argv.includes("--check");                   // the workflow asks "is there anything to do?" before doing the heavy work
if (!FORCE && !inWindow) { console.log(CHECK ? "go=false" : `It is ${pt.hour}:${pt.minute} Pacific, outside the 10 PM to 4 AM window. Nothing to do.`); process.exit(0); }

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
// Football weeks come as a flat list; two entries sharing a matchup id are one game
const sleeperGames = arr => { const byM = {}; for (const x of arr || []) if (x.m != null) (byM[x.m] = byM[x.m] || []).push(x);
  return Object.values(byM).filter(g => g.length === 2).map(([a, b]) => ({ a: String(a.r), h: String(b.r), as: a.p, hs: b.p })); };
async function sleeperState(dir) {
  const teams = await readJSON(`${dir}/teams.json`), mu = await readJSON(`${dir}/matchups.json`);
  if (!teams || !mu) return null;
  const pl = (await readJSON(`${dir}/players.json`)) || {};
  const names = Object.fromEntries(teams.map(t => [String(t.roster_id), (t.name || "").trim()]));
  const wk = mu.currentWeek, games = sleeperGames(mu.weeks && mu.weeks[wk]);
  const owners = {};
  for (const t of teams) { owners[String(t.roster_id)] = {}; for (const id of t.players || []) owners[String(t.roster_id)][id] = { n: (pl[id] && pl[id][0]) || id, pos: pl[id] && pl[id][1] }; }
  return { period: wk, names, games, owners };
}
// ---- final scores of the period that just ended (used only when the period rolls over) --------------------
const HEADERS = { "User-Agent": "DynastyHub/1.0", Accept: "application/json" };
async function fantraxFinals(leagueId, period, cur) {
  try {
    const r = await fetch(`https://www.fantrax.com/fxea/general/getMatchupScores?leagueId=${leagueId}&period=${period}`, { headers: HEADERS });
    if (!r.ok) return null;
    const j = await r.json(), val = t => t.score ?? t.categoryWins ?? null;
    const games = (j.matchups || []).filter(m => cur.names[m.away && m.away.teamId] && cur.names[m.home && m.home.teamId]) // real team-vs-team games only
      .map(m => ({ a: m.away.teamId, h: m.home.teamId, as: val(m.away), hs: val(m.home) }));
    return games.length ? games : null;
  } catch { return null; }
}
async function sleeperFinals(dir, period) {
  const mu = await readJSON(`${dir}/matchups.json`), games = sleeperGames(mu && mu.weeks && mu.weeks[period]);
  return games.length ? games : null;
}
const SPORTS = {
  baseball:   { dir: "data",            build: fantraxState, finals: (p, cur) => fantraxFinals(process.env.FANTRAX_LEAGUE_ID || "j3rxu8e0mhspuuim", p, cur) },
  football:   { dir: "data/football",   build: sleeperState, finals: (p) => sleeperFinals("data/football", p) },
  basketball: { dir: "data/basketball", build: fantraxState, finals: (p, cur) => fantraxFinals(process.env.BASKETBALL_LEAGUE_ID || "c1o9nwzimpddhf9z", p, cur) },
};

// ---- compare with the last snapshot --------------------------------------------------------------------
function diff(prev, cur, finals, late) {
  let matchups;
  if (prev.period !== cur.period) {
    // Final scores of the period that ended, with how much each side scored since yesterday's log
    const before = new Map(prev.games.map(g => [g.a + "|" + g.h, g]));
    const finalRows = finals ? finals.map(g => { const o = before.get(g.a + "|" + g.h);
      return { away: cur.names[g.a] || prev.names[g.a], home: cur.names[g.h] || prev.names[g.h], awayScore: g.as, homeScore: g.hs,
               awayDelta: o ? round2((g.as ?? 0) - (o.as ?? 0)) : null, homeDelta: o ? round2((g.hs ?? 0) - (o.hs ?? 0)) : null }; }) : null;
    matchups = { kind: "new-period", period: cur.period, previousPeriod: prev.period, finals: finalRows, games: cur.games.map(g => ({ away: cur.names[g.a], home: cur.names[g.h] })) };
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
  // Late games can still add points after the rollover night's log: compare a fresh read of that period with what was recorded then
  const corrections = [];
  if (late && prev.lastFinals) {
    const rec = new Map(prev.lastFinals.games.map(g => [g.a + "|" + g.h, g]));
    for (const g of late) {
      const o = rec.get(g.a + "|" + g.h); if (!o) continue;
      const da = round2((g.as ?? 0) - (o.as ?? 0)), dh = round2((g.hs ?? 0) - (o.hs ?? 0));
      if (da || dh) corrections.push({ period: prev.lastFinals.period, away: cur.names[g.a], home: cur.names[g.h], awayScore: g.as, homeScore: g.hs, awayDelta: da, homeDelta: dh });
    }
  }
  return { matchups, transactions: { added, dropped, moved }, ...(corrections.length ? { corrections } : {}) };
}

if (CHECK) {
  if (FORCE) { console.log("go=true"); process.exit(0); }
  let pending = 0;
  for (const [sport, { dir, build }] of Object.entries(SPORTS)) {
    if (!(await readJSON(`${dir}/${build === sleeperState ? "teams" : "standings"}.json`))) continue; // that league has no data yet
    const log = await readJSON(`${OUT}/${sport}-log.json`);
    if (!(log && log.entries.some(e => !e.manual && e.date === today))) pending++;   // a manual test run does not count as tonight's log
  }
  console.log(`go=${pending ? "true" : "false"}`); process.exit(0);
}
for (const [sport, { dir, build, finals: getFinals }] of Object.entries(SPORTS)) {
  try {
    const cur = await build(dir);
    if (!cur) { console.log(`${sport}: no data files yet, skipped`); continue; }
    const logPath = `${OUT}/${sport}-log.json`, snapPath = `${OUT}/${sport}-snapshot.json`;
    const log = (await readJSON(logPath)) || { sport, entries: [] };
    if (!FORCE && log.entries.some(e => !e.manual && e.date === today)) { console.log(`${sport}: already logged today`); continue; }
    const prev = await readJSON(snapPath);
    const finals = prev && prev.period !== cur.period ? await getFinals(prev.period, cur) : null; // only needed when the period rolled over
    // the night after a rollover, re-read the period that just ended: its last games may have finished after the log ran
    const lateP = prev && prev.lastFinals && prev.period === cur.period ? prev.lastFinals.period : null;
    const late = lateP != null ? await getFinals(lateP, cur) : null;
    log.entries.unshift({ date: today, takenAt: now.toISOString(), previousAt: prev ? prev.takenAt : null, baseline: !prev, ...(FORCE ? { manual: true } : {}), ...(prev ? diff(prev, cur, finals, late) : {}) });
    // no cap: every day stays in the log permanently
    await writeFile(logPath, JSON.stringify(log, null, 1));
    const snap = { takenAt: now.toISOString(), ...cur };
    if (finals) snap.lastFinals = { period: prev.period, games: finals };                        // check these again tomorrow night
    else if (prev && prev.lastFinals && prev.period === cur.period && !late) snap.lastFinals = prev.lastFinals; // the re-read failed: try again tomorrow
    await writeFile(snapPath, JSON.stringify(snap));
    console.log(`${sport}: ${prev ? "logged changes" : "saved the starting snapshot"}`);
  } catch (e) { console.error(`${sport}: FAILED - ${e.message || e}`); }
}
