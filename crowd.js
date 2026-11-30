// "Players like you", from replay-parsed games on OpenDota:
// - a daily sample of parsed RANKED games (data/crowd.jsonl, small rows, last 30 days): last hits and gold by
//   minute for a rank + position, item timings and item/skill order per hero, and rank of each player
// - for the hero you are playing, a few recent pro games (data/herobuild-<id>.json, refreshed every 3 days)
const fs = require("fs");
const path = require("path");
const { DATA } = require("./paths");
const od = require("./od");
const K = require("./constants");

const FILE = path.join(DATA, "crowd.jsonl");
const STATE = path.join(DATA, "crowd-state.json");
const DAY = 864e5;
const medal = (r) => (r ? Math.floor(r / 10) : null);
const median = (xs) => { if (!xs.length) return null; const v = [...xs].sort((a, b) => a - b); return v[Math.floor((v.length - 1) / 2)]; };
const quant = (v, q) => v[Math.min(v.length - 1, Math.floor(q * (v.length - 1)))];

let rows = null;
let state = { lastRun: 0, seen: [] };
try { state = { ...state, ...JSON.parse(fs.readFileSync(STATE, "utf8")) }; } catch {}
let running = false;
const saveState = () => { try { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(state)); } catch {} };

function loadRows() {
  if (rows) return rows;
  rows = [];
  try { for (const l of fs.readFileSync(FILE, "utf8").split("\n")) if (l) try { rows.push(JSON.parse(l)); } catch {} } catch {}
  return rows;
}

// position 1-5 for each player: the 3 richest at 20:00 are cores (lane says which), the other 2 are supports
function positions(m) {
  const pos = {};
  for (const radiant of [true, false]) {
    const team = m.players.filter((p) => (p.player_slot < 128) === radiant);
    const farm = (p) => (p.gold_t && p.gold_t.length ? p.gold_t[Math.min(p.gold_t.length - 1, 20)] : p.net_worth || 0);
    const cores = new Set([...team].sort((a, b) => farm(b) - farm(a)).slice(0, 3));
    for (const p of team) {
      const lr = p.lane_role;
      pos[p.player_slot] = cores.has(p) ? ({ 1: 1, 2: 2, 3: 3 }[lr] || null) : (lr === 1 ? 5 : lr === 3 || lr === 2 || p.is_roaming ? 4 : null);
    }
  }
  return pos;
}
function toRows(m) {
  const pos = positions(m);
  const known = m.players.map((p) => p.rank_tier).filter(Boolean);
  const avgRank = known.length ? Math.round(known.reduce((a, b) => a + b, 0) / known.length) : null;
  return m.players.filter((p) => p.hero_id && p.lh_t && p.lh_t.length > 5).map((p) => ({
    m: m.match_id, t: m.start_time, h: p.hero_id, p: pos[p.player_slot] || null, r: p.rank_tier || avgRank, w: (p.player_slot < 128) === m.radiant_win ? 1 : 0,
    lh: p.lh_t.slice(0, 31), g: p.gold_t ? p.gold_t.slice(0, 31) : null,
    it: K.firstBuys(p).slice(0, 10).map((x) => [x.key, x.time]),
    sk: (p.ability_upgrades_arr || []).slice(0, 25),
  }));
}

// a run fetches up to `budget` parsed games; only ranked All Pick games over 15 minutes are kept
async function collect(budget = 60) {
  if (running) return null;
  running = true;
  let fetched = 0, kept = 0, added = 0;
  try {
    await K.items();
    loadRows();
    const seen = new Set(state.seen);
    let below = null, pages = 0;
    while (fetched < budget && pages < 12) {
      const list = await od.get(`/parsedMatches${below ? `?less_than_match_id=${below}` : ""}`, { ttl: 0, store: false });
      pages++;
      if (!list || !list.length) break;
      below = Math.min(...list.map((x) => x.match_id));
      for (const { match_id } of list) {
        if (fetched >= budget) break;
        if (seen.has(match_id)) continue;
        seen.add(match_id);
        fetched++;
        const m = await od.get(`/matches/${match_id}`, { ttl: 0, store: false }).catch(() => null);
        if (!m || m.lobby_type !== 7 || ![1, 2, 3, 22].includes(m.game_mode) || (m.duration || 0) < 900 || !m.players) continue;
        const rr = toRows(m);
        if (!rr.length) continue;
        kept++;
        fs.mkdirSync(DATA, { recursive: true });
        fs.appendFileSync(FILE, rr.map((r) => JSON.stringify(r)).join("\n") + "\n");
        rows.push(...rr);
        added += rr.length;
      }
    }
    state.seen = [...seen].slice(-4000);
    state.lastRun = Date.now();
    state.last = { fetched, kept, added };
    // keep 30 days, at most 40k rows
    const cutoff = Date.now() / 1000 - 30 * 86400;
    if (rows.length > 40000 || rows.some((r) => r.t < cutoff)) {
      rows = rows.filter((r) => r.t >= cutoff).slice(-40000);
      fs.writeFileSync(FILE, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    }
    saveState();
    return state.last;
  } catch (e) {
    console.error("crowd:", e.message);
    return null;
  } finally { running = false; }
}
const due = () => Date.now() - (state.lastRun || 0) > 20 * 3600e3;
const size = () => loadRows().length;

// last hits (or gold) by minute: median and top 25% for your medal and position (wider if there are few games)
function curve(rankTier, pos, field = "lh") {
  loadRows();
  const want = medal(rankTier);
  for (const spread of [0, 1, 2, 9]) {
    const sel = rows.filter((r) => r[field] && (!pos || r.p === pos) && (want == null || spread === 9 || (r.r && Math.abs(medal(r.r) - want) <= spread)));
    if (sel.length < 12 && spread < 9) continue;
    const med = [], top = [];
    for (let mi = 0; mi <= 30; mi++) {
      const v = sel.map((r) => r[field][mi]).filter((x) => x != null).sort((a, b) => a - b);
      if (v.length < 6) break;
      med[mi] = quant(v, 0.5); top[mi] = quant(v, 0.75);
    }
    return med.length > 5 ? { n: sel.length, medal: want, spread: spread === 9 ? null : spread, pos, med, top } : null;
  }
  return null;
}

// ---- hero builds: recent pro games on the hero + the ranked games collected above ----
const builds = new Map();
async function heroBuild(heroId) {
  if (!heroId) return null;
  K.abilities().catch(() => {});
  if (builds.has(heroId)) return builds.get(heroId);
  const file = path.join(DATA, `herobuild-${heroId}.json`);
  try {
    if (Date.now() - fs.statSync(file).mtimeMs < 3 * DAY) { const d = JSON.parse(fs.readFileSync(file, "utf8")); builds.set(heroId, d); return d; }
  } catch {}
  builds.set(heroId, null);
  try {
    await Promise.all([K.items(), K.abilities()]);
    const list = (await od.get(`/heroes/${heroId}/matches`, { ttl: 12 * 3600e3 })) || [];
    const pro = [];
    for (const x of list.slice(0, 15)) {
      const m = await od.get(`/matches/${x.match_id}`, { ttl: 0, store: false }).catch(() => null);
      const p = m && m.players && m.players.find((pp) => pp.hero_id === heroId);
      if (!p || !p.purchase_log) continue;
      pro.push({ it: K.firstBuys(p).slice(0, 10).map((y) => [y.key, y.time]), sk: (p.ability_upgrades_arr || []).slice(0, 25), w: (p.player_slot < 128) === m.radiant_win ? 1 : 0 });
    }
    const d = { heroId, at: Date.now(), pro };
    try { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(file, JSON.stringify(d)); } catch {}
    builds.set(heroId, d);
    return d;
  } catch (e) { builds.delete(heroId); console.error("hero build:", e.message); return null; }
}
function samples(heroId, pos) {
  const d = builds.get(heroId);
  let pub = loadRows().filter((r) => r.h === heroId);
  if (pos && pub.filter((r) => r.p === pos).length >= 10) pub = pub.filter((r) => r.p === pos);
  return [...pub.map((r) => ({ it: r.it, sk: r.sk, r: r.r, src: "pub" })), ...((d && d.pro) || []).map((r) => ({ it: r.it, sk: r.sk, src: "pro" }))];
}

// what players on this hero buy next after a build like yours: [{key, pct, n, rankTime, proTime}]
function nextItems(heroId, owned, rankTier, pos, n = 3) {
  const all = samples(heroId, pos);
  if (all.length < 5) return null;
  const major = new Set(all.flatMap((s) => s.it.map((x) => x[0])));
  const mine = owned.filter((k) => major.has(k));
  const mineSet = new Set(mine);
  const tally = (strict) => {
    const w = {}, cnt = {}; let total = 0;
    for (const s of all) {
      const seq = s.it.map((x) => x[0]);
      const head = seq.slice(0, Math.max(1, mine.length));
      const sim = mine.length ? head.filter((k) => mineSet.has(k)).length / mine.length : 1;
      if (strict && mine.length && sim < 0.5) continue;
      const next = seq.find((k) => !mineSet.has(k));
      if (!next) continue;
      const wt = strict ? sim : 1;
      w[next] = (w[next] || 0) + wt; cnt[next] = (cnt[next] || 0) + 1; total += wt;
    }
    return { w, cnt, total };
  };
  let r = tally(true);
  if (r.total < 3) r = tally(false);
  if (!r.total) return null;
  const want = medal(rankTier);
  const timeOf = (s, key) => { const x = s.it.find((y) => y[0] === key); return x ? x[1] : null; };
  return Object.entries(r.w).sort((a, b) => b[1] - a[1]).slice(0, n).map(([key, v]) => {
    const near = all.filter((s) => s.src === "pub" && s.r && want != null && Math.abs(medal(s.r) - want) <= 1).map((s) => timeOf(s, key)).filter((x) => x != null);
    const pros = all.filter((s) => s.src === "pro").map((s) => timeOf(s, key)).filter((x) => x != null);
    return { key, pct: Math.round(v / r.total * 100), n: r.cnt[key], of: all.length, rankTime: near.length >= 4 ? median(near) : null, rankN: near.length, proTime: pros.length >= 3 ? median(pros) : null };
  });
}

// skill points: levels 1-16, 18, 20 and 25 (Dota gives no point at 17, 19, 21-24)
const POINT_LEVELS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 18, 20, 25];
function skillPlan(heroId, heroKey) {
  const all = samples(heroId).map((s) => s.sk).filter((sk) => sk && sk.length >= 6);
  if (all.length < 5 || !K.ability(all[0][0])) return null;
  const levels = [];
  for (let i = 0; i < POINT_LEVELS.length; i++) {
    const c = {}; let n = 0;
    for (const sk of all) if (sk[i] != null) { c[sk[i]] = (c[sk[i]] || 0) + 1; n++; }
    if (n < 4) break;
    const [id, k] = Object.entries(c).sort((a, b) => b[1] - a[1])[0];
    const a = K.ability(+id) || { key: id, name: id, talent: false };
    levels.push({ lvl: POINT_LEVELS[i], key: a.key, name: a.name, talent: a.talent, pct: Math.round(k / n * 100), n });
  }
  // talents: how often each side of each tier was taken
  const picks = {};
  for (const sk of all) for (const id of sk) { const a = K.ability(id); if (a && a.talent) picks[a.key] = (picks[a.key] || 0) + 1; }
  const tiers = K.talentsOf(heroKey);
  const talents = tiers ? tiers.map((pair, i) => {
    const tot = pair.reduce((t, k) => t + (picks[k] || 0), 0);
    return { lvl: [10, 15, 20, 25][i], options: pair.map((k) => ({ key: k, name: K.abilityName(k), pct: tot ? Math.round((picks[k] || 0) / tot * 100) : null })) };
  }) : null;
  return { n: all.length, levels, talents };
}
const pointIndex = (lvl) => POINT_LEVELS.indexOf(lvl);

const positionOf = (m, p) => positions(m)[p.player_slot] || null;

module.exports = { positionOf, collect, due, size, curve, heroBuild, nextItems, skillPlan, pointIndex, state: () => ({ ...state, seen: undefined, rows: rows ? rows.length : null, running }) };
