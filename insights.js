// Everything about *you* and the people you play with, from OpenDota:
// - your hero pool (draft), your own GPM/XPM on a hero (in game)
// - after-match reports, the players you have met, their hero pool and playstyle
const fs = require("fs");
const path = require("path");
const od = require("./od");
const advisor = require("./advisor");
const live = require("./live");
const crowd = require("./crowd");

const { DATA } = require("./paths");
const REPORTS = path.join(DATA, "reports");
const load = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(DATA, f), "utf8")); } catch { return d; } };
const save = (f, v) => { try { fs.mkdirSync(path.dirname(path.join(DATA, f)), { recursive: true }); fs.writeFileSync(path.join(DATA, f), JSON.stringify(v)); } catch {} };
const H = 3600e3, DAY = 24 * H;
const heroOf = (id) => advisor.byId.get(id) || { key: null, name: "?" };
const sideOf = (slot) => (slot < 128 ? "radiant" : "dire");
const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

let me = load("me.json", { accountId: null });
let pool = null;           // heroId -> {games, win}
let onChange = () => {};   // server sets this to re-send data to the page

function setMe(accountId) {
  const id = +accountId || null;
  if (!id || id === me.accountId) return;
  me = { accountId: id };
  save("me.json", me);
  pool = null;
  refreshPool();
  seedPeers();
}

// ---------- 1. your hero pool ----------
async function refreshPool(force = false) {
  if (!me.accountId) return null;
  try {
    const h = await od.get(`/players/${me.accountId}/heroes`, { ttl: force ? 0 : 6 * H });
    pool = {};
    for (const x of h || []) if (x.games) pool[x.hero_id] = { games: x.games, win: x.win };
    onChange("pool");
  } catch (e) { console.error("hero pool:", e.message); }
  return pool;
}

// ---------- 2. your own GPM/XPM on a hero ----------
const baselines = new Map();
const MY_FIELDS = ["gold_per_min", "xp_per_min", "last_hits", "denies", "kills", "deaths", "assists", "hero_damage", "tower_damage", "duration", "version", "start_time"];
const myHeroMatches = (heroId) => od.get(`/players/${me.accountId}/matches?hero_id=${heroId}&limit=20&${MY_FIELDS.map((f) => "project=" + f).join("&")}`, { ttl: 3 * H });
const isParsed = (m) => m && m.version != null;
const getMatch = (id) => od.get(`/matches/${id}`, { ttl: 90e3, keep: isParsed });

async function baseline(heroId) {
  if (!me.accountId || !heroId) return null;
  const k = me.accountId + ":" + heroId;
  if (baselines.has(k)) return baselines.get(k);
  baselines.set(k, null);
  try {
    const ms = (await myHeroMatches(heroId)) || [];
    const per = (f) => avg(ms.map((m) => m[f]).filter((v) => v != null));
    const b = { heroId, n: ms.length, gpm: per("gold_per_min"), xpm: per("xp_per_min"), lh: per("last_hits"), deaths: per("deaths"),
      heroDmgMin: avg(ms.filter((m) => m.duration).map((m) => m.hero_damage / (m.duration / 60))), curve: null, items: null };
    // minute-by-minute numbers need replay-parsed games
    const parsed = ms.filter(isParsed).slice(0, 6);
    if (parsed.length >= 2) {
      const curves = [], firsts = {};
      for (const m of parsed) {
        const full = await getMatch(m.match_id);
        const p = full && full.players.find((x) => x.account_id === me.accountId);
        if (!p || !p.gold_t) continue;
        curves.push(p);
        for (const it of firstBuys(p)) (firsts[it.key] = firsts[it.key] || []).push(it.time);
      }
      if (curves.length >= 2) {
        const len = Math.max(...curves.map((p) => p.gold_t.length));
        const at = (arr, m) => avg(curves.map((p) => p[arr] && p[arr][m]).filter((v) => v != null));
        b.curve = { n: curves.length, gpm: [], xpm: [], lh: [] };
        for (let m = 1; m < len; m++) { b.curve.gpm[m] = at("gold_t", m) / m; b.curve.xpm[m] = at("xp_t", m) / m; b.curve.lh[m] = at("lh_t", m); }
        b.items = Object.fromEntries(Object.entries(firsts).filter(([, t]) => t.length >= 2).map(([k2, t]) => [k2, avg(t)]));
      }
    }
    baselines.set(k, b);
    onChange("baseline");
    return b;
  } catch (e) { console.error("baseline:", e.message); baselines.delete(k); return null; }
}
function baselineAt(heroId, clock) {
  const b = me.accountId && baselines.get(me.accountId + ":" + heroId);
  if (!b || !b.n) return null;
  const m = Math.floor(clock / 60);
  if (b.curve && m >= 1 && b.curve.gpm[m] != null) return { kind: "minute", n: b.curve.n, gpm: Math.round(b.curve.gpm[m]), xpm: Math.round(b.curve.xpm[m]), lh: Math.round(b.curve.lh[m]) };
  return { kind: "game", n: b.n, gpm: Math.round(b.gpm), xpm: Math.round(b.xpm) };
}

// ---------- items (names, costs): shared with the crowd/builds code ----------
const K = require("./constants");
const items = K.items, firstBuys = K.firstBuys;

// ---------- 3. after-match report ----------
const requested = new Set(load("parse-requested.json", []));
const reportJobs = new Map();   // matchId -> {status, since}
let latest = load("latest-report.json", null);

function queueReport(matchId) {
  const id = String(matchId);
  if (!/^\d+$/.test(id) || reportJobs.has(id)) return;
  reportJobs.set(id, { status: "waiting", since: Date.now() });
  latest = { matchId: id, at: Date.now() };
  setTimeout(() => bumpProfile(), 5 * 60e3);
  save("latest-report.json", latest);
  onChange("report");
  pollReport(id);
}
async function pollReport(id) {
  const job = reportJobs.get(id);
  // OpenDota gets the match a few minutes after it ends; the replay takes a few more
  while (Date.now() - job.since < 75 * 60e3) {
    try {
      const r = await report(id);
      job.status = r.status;
      onChange("report");
      if (r.status === "full") break;
    } catch (e) { console.error("report:", e.message); }
    await new Promise((res) => setTimeout(res, job.status === "waiting" ? 60e3 : 120e3));
  }
  if (job.status !== "full") { job.status = job.status === "waiting" ? "missing" : "basic-only"; onChange("report"); }
  refreshPool(true);
}

async function report(matchId) {
  const id = String(matchId);
  const done = load(`reports/${id}.json`, null);
  if (done && done.status === "full" && done.grades) return done;
  if (!me.accountId) return { matchId: id, status: "noaccount" };
  const m = await getMatch(id);
  if (!m || !m.players) return { matchId: id, status: "waiting" };
  const meP = m.players.find((p) => p.account_id === me.accountId);
  if (!meP) return { matchId: id, status: "notyours" };
  if (!isParsed(m) && !requested.has(id)) {
    requested.add(id); save("parse-requested.json", [...requested].slice(-300));
    await od.post(`/request/${id}`);
  }
  await items();
  const parsed = isParsed(m);
  const side = sideOf(meP.player_slot), won = !!meP.win;
  const hero = heroOf(meP.hero_id);
  const base = await baseline(meP.hero_id);
  const mins = m.duration / 60;
  const bm = meP.benchmarks || {};
  const pct = (k) => (bm[k] && bm[k].pct != null ? Math.round(bm[k].pct * 100) : null);
  const stats = [
    { k: "gpm", v: meP.gold_per_min, mine: base && base.gpm, pct: pct("gold_per_min") },
    { k: "xpm", v: meP.xp_per_min, mine: base && base.xpm, pct: pct("xp_per_min") },
    { k: "lh", v: meP.last_hits, mine: base && base.lh, pct: pct("last_hits_per_min") },
    { k: "heroDmg", v: Math.round(meP.hero_damage / mins), mine: base && base.heroDmgMin, pct: pct("hero_damage_per_min"), perMin: true },
    { k: "towerDmg", v: meP.tower_damage, pct: pct("tower_damage") },
    { k: "deaths", v: meP.deaths, mine: base && base.deaths, lowerBetter: true },
  ].map((s) => ({ ...s, mine: s.mine != null ? Math.round(s.mine) : null }));

  const finalItems = [0, 1, 2, 3, 4, 5].map((i) => K.ITEMS().byId[meP["item_" + i]]).filter(Boolean);
  const notes = [];
  const r = {
    matchId: id, status: parsed ? "full" : "basic", start: m.start_time, duration: m.duration, won, side,
    hero: { id: hero.id, key: hero.key, name: hero.name }, kda: [meP.kills, meP.deaths, meP.assists], netWorth: meP.net_worth,
    lh: meP.last_hits, dn: meP.denies, level: meP.level, stats, finalItems, notes, baseN: base ? base.n : 0,
    score: [m.radiant_score, m.dire_score],
  };

  // notes that only need the basic data
  const gp = pct("gold_per_min");
  if (base && base.n >= 3 && base.gpm) {
    const d = meP.gold_per_min - base.gpm;
    if (Math.abs(d) >= 40) notes.push({ t: d > 0 ? "gpmUp" : "gpmDown", v: Math.round(Math.abs(d)), n: base.n });
  }
  if (gp != null && (gp >= 80 || gp <= 25)) notes.push({ t: gp >= 80 ? "topFarm" : "lowFarm", v: gp });
  if (base && base.deaths != null && meP.deaths - base.deaths >= 3) notes.push({ t: "moreDeaths", v: meP.deaths, mine: Math.round(base.deaths) });

  if (parsed) {
    const at10 = (arr) => (arr && arr.length > 10 ? arr[10] : null);
    r.lane = { lh10: at10(meP.lh_t), dn10: at10(meP.dn_t), gold10: at10(meP.gold_t), eff: meP.lane_efficiency_pct ?? null, role: meP.lane_role ?? null };
    // who you laned against: enemies in the same lane
    const opp = m.players.filter((p) => sideOf(p.player_slot) !== side && p.lane === meP.lane && p.lane != null);
    if (opp.length && r.lane.gold10 != null) {
      r.lane.oppGold10 = Math.round(avg(opp.map((p) => at10(p.gold_t)).filter((v) => v != null)));
      r.lane.opp = opp.map((p) => heroOf(p.hero_id).name);
      const d = r.lane.gold10 - r.lane.oppGold10;
      notes.push({ t: d >= 400 ? "laneWon" : d <= -400 ? "laneLost" : "laneEven", v: Math.abs(d), opp: r.lane.opp.join(", ") });
    }
    if (base && base.curve && base.curve.lh[10] != null && r.lane.lh10 != null) {
      const d = r.lane.lh10 - base.curve.lh[10];
      if (Math.abs(d) >= 8) notes.push({ t: d > 0 ? "lhUp" : "lhDown", v: r.lane.lh10, mine: Math.round(base.curve.lh[10]) });
    }
    // deaths: when, and to whom
    const deaths = [];
    const myKey = "npc_dota_hero_" + hero.key;
    for (const p of m.players) if (sideOf(p.player_slot) !== side) for (const k of p.kills_log || []) if (k.key === myKey) deaths.push({ time: k.time, by: heroOf(p.hero_id).name });
    deaths.sort((a, b) => a.time - b.time);
    r.deaths = deaths;
    const early = deaths.filter((d) => d.time < 600).length;
    if (early >= 3) notes.push({ t: "earlyDeaths", v: early });
    const killers = {};
    for (const d of deaths) killers[d.by] = (killers[d.by] || 0) + 1;
    const top = Object.entries(killers).sort((a, b) => b[1] - a[1])[0];
    if (top && top[1] >= 3) notes.push({ t: "killedBy", hero: top[0], v: top[1] });
    // item timings, against your usual timing on this hero
    r.items = firstBuys(meP).slice(0, 8).map((it) => ({ ...it, name: (K.ITEMS().byKey[it.key] || {}).dname || it.key, usual: base && base.items && base.items[it.key] != null ? Math.round(base.items[it.key]) : null }));
    for (const it of r.items) if (it.usual != null && Math.abs(it.time - it.usual) >= 150) { notes.push({ t: it.time > it.usual ? "itemLate" : "itemEarly", item: it.name, time: it.time, usual: it.usual }); break; }
    // team gold lead over time (from your side)
    if (m.radiant_gold_adv) r.goldAdv = m.radiant_gold_adv.map((v) => (side === "radiant" ? v : -v));
    if (meP.obs_placed != null) r.wards = { obs: meP.obs_placed, sen: meP.sen_placed };
    if (meP.stuns != null) r.stuns = Math.round(meP.stuns);
  }

  // ---- grades A-F against public games on this hero (OpenDota benchmarks) ----
  const grade = (p) => (p == null ? null : p >= 80 ? "A" : p >= 60 ? "B" : p >= 40 ? "C" : p >= 20 ? "D" : "F");
  r.grades = [["gold", pct("gold_per_min")], ["xp", pct("xp_per_min")], ["lh", pct("last_hits_per_min")], ["dmg", pct("hero_damage_per_min")]].map(([k, p]) => ({ k, pct: p, g: grade(p) }));

  // ---- what the app recorded during the game, your rank and position ----
  const lv = live.load(id);
  const rankTier = meP.rank_tier || rank();
  const pos = (lv && lv.pos) || (parsed ? crowd.positionOf(m, meP) : null);
  r.pos = pos; r.rankTier = rankTier; r.recorded = !!lv;
  const perMinute = (samples, f) => { const out = []; for (const x of samples || []) if (x.t % 60 === 0) out[x.t / 60] = x[f]; return out; };
  const lhMine = parsed && meP.lh_t ? meP.lh_t : lv ? perMinute(lv.samples, "lh") : null;
  const goldMine = parsed && meP.gold_t ? meP.gold_t : lv ? perMinute(lv.samples, "earned") : null;

  // economy: gold earned by minute, against your usual and players of your rank and position
  const gCurve = crowd.curve(rankTier, pos, "g");
  if (goldMine && goldMine.filter((v) => v != null).length > 3) {
    r.economy = { you: goldMine.slice(0, 61), usual: base && base.curve ? base.curve.gpm.map((g, mi) => (g != null ? Math.round(g * mi) : null)).slice(0, 61) : null,
      rank: gCurve ? gCurve.med : null, rankN: gCurve ? gCurve.n : 0, src: lv && lv.samples.length ? lv.samples[lv.samples.length - 1].src : null };
  }
  // rank comparison: last hits by minute
  const lCurve = crowd.curve(rankTier, pos, "lh");
  if (lhMine && lCurve) r.rankLh = { you: lhMine.slice(0, 31), med: lCurve.med, top: lCurve.top, n: lCurve.n, medal: lCurve.medal, spread: lCurve.spread, pos };

  // ---- death review: where and why (live record), who killed you and was it a fight (OpenDota) ----
  const odDeaths = r.deaths || [];
  const fights = (m.teamfights || []).map((f) => {
    const sideOfIdx = (i) => sideOf(m.players[i].player_slot);
    const inF = (f.players || []).map((p, i) => ({ i, p })).filter(({ p }) => (p.damage || 0) > 0 || (p.deaths || 0) > 0);
    return { start: f.start, end: f.end, allies: inF.filter(({ i }) => sideOfIdx(i) === side).length, enemies: inF.filter(({ i }) => sideOfIdx(i) !== side).length };
  });
  const SAVE_BUY = pos && pos >= 4 ? ["glimmer_cape", "force_staff"] : ["black_king_bar", "sphere"];
  const fixesFor = (d) => {
    const fx = [];
    if (d.ready && d.ready.length) fx.push({ t: "useItem", item: d.ready.includes("black_king_bar") ? "black_king_bar" : d.ready[0] });
    if ((d.disabled === "stun" || d.disabled === "hex") && !(d.owned || []).some((k) => ["black_king_bar", "sphere", "lotus_orb", "aeon_disk"].includes(k)) && !(d.ready || []).length) fx.push({ t: "buy", item: SAVE_BUY[0], why: d.disabled });
    if (d.fight && d.fight.enemies >= 3 && d.fight.allies <= 1) fx.push({ t: "alone" });
    else if (d.region && d.region.side && d.region.side !== side && (d.region.area === "jungle" || d.region.area === "base") && !d.smoked) fx.push({ t: "deep" });
    if (d.secs != null && d.secs <= 2 && !fx.length) fx.push({ t: "burst" });
    if (d.noTp) fx.push({ t: "tp" });
    if ((d.unrel || 0) >= 400) fx.push({ t: "spend", v: d.unrel });
    return fx.slice(0, 3);
  };
  const deathsOut = (lv && lv.deaths.length ? lv.deaths.map((d) => ({ ...d, time: d.t })) : odDeaths.map((d) => ({ time: d.time }))).map((d) => {
    const near = odDeaths.filter((o) => Math.abs(o.time - d.time) <= 4).map((o) => o.by);
    const f = fights.find((x) => d.time >= x.start - 2 && d.time <= x.end + 2);
    const out = { ...d, by: near.length ? near : d.by ? [d.by] : [], fight: f ? { allies: f.allies, enemies: f.enemies } : null };
    out.fix = fixesFor(out);
    return out;
  });
  deathsOut.sort((a, b) => a.time - b.time);
  if (deathsOut.length) r.deathReview = deathsOut;

  // ---- goals you set before the game ----
  const goalsSet = (lv && lv.goals) || null;
  if (goalsSet) {
    const src = lv || { samples: (lhMine || []).map((v, mi) => ({ t: mi * 60, lh: v, gpm: meP.gold_per_min })), deaths: deathsOut.map((d) => ({ t: d.time })), items: {}, tp: null };
    if (lv && lv.samples.length) lv.samples[lv.samples.length - 1].gpm = meP.gold_per_min;   // the final GPM from Dota
    r.goals = live.evalGoals(goalsSet, src, true);
  }

  // ---- what to work on: the 1-3 biggest things, with a number to aim for ----
  const work = [];
  const lh10 = lhMine && lhMine[10] != null ? lhMine[10] : null;
  if (pos && pos <= 3 && lh10 != null && lCurve && lCurve.med[10] && lh10 < lCurve.med[10] * 0.85) work.push({ t: "lh10", v: lh10, target: lCurve.med[10], top: lCurve.top[10], score: 0.4 + (lCurve.med[10] - lh10) / lCurve.med[10] });
  const early = deathsOut.filter((d) => d.time < 600).length;
  if (early >= 2) work.push({ t: "earlyDeaths", v: early, score: 0.4 + early * 0.1 });
  const unused = deathsOut.filter((d) => d.ready && d.ready.length);
  if (unused.length >= 2) { const c = {}; for (const d of unused) for (const k of d.ready) c[k] = (c[k] || 0) + 1; work.push({ t: "useItems", v: unused.length, item: Object.entries(c).sort((a, b) => b[1] - a[1])[0][0], score: 0.55 }); }
  const deep = deathsOut.filter((d) => d.fix.some((f) => f.t === "deep" || f.t === "alone")).length;
  if (deep >= 3) work.push({ t: "deep", v: deep, of: deathsOut.length, score: 0.5 });
  const noTp = deathsOut.filter((d) => d.noTp).length;
  if (noTp >= 2) work.push({ t: "tp", v: noTp, score: 0.35 });
  const lost = deathsOut.reduce((t, d) => t + (d.unrel || 0), 0);
  if (lost >= 1000) work.push({ t: "spend", v: lost, score: 0.3 });
  const gr = Object.fromEntries(r.grades.map((g) => [g.k, g]));
  if ((!pos || pos <= 3) && gr.gold.g && "DF".includes(gr.gold.g)) work.push({ t: "farm", g: gr.gold.g, pct: gr.gold.pct, score: 0.45 });
  if ((!pos || pos <= 3) && gr.dmg.g && "DF".includes(gr.dmg.g) && gr.gold.g && !"DF".includes(gr.gold.g)) work.push({ t: "fight", g: gr.dmg.g, pct: gr.dmg.pct, score: 0.35 });
  const late = notes.find((n) => n.t === "itemLate");
  if (late) work.push({ t: "item", item: late.item, time: late.time, usual: late.usual, score: 0.3 });
  if (base && base.deaths != null && meP.deaths - base.deaths >= 3 && early < 2) work.push({ t: "deaths", v: meP.deaths, mine: Math.round(base.deaths), score: 0.45 });
  r.workOn = work.sort((a, b) => b.score - a.score).slice(0, 3);
  const itemName = (k) => (K.ITEMS() && K.ITEMS().byKey[k] && K.ITEMS().byKey[k].dname) || k;
  r.itemNames = {};
  for (const d of deathsOut) for (const k of [...(d.ready || []), ...d.fix.map((f) => f.item).filter(Boolean)]) r.itemNames[k] = itemName(k);
  for (const w of r.workOn) if (w.item) r.itemNames[w.item] = itemName(w.item);

  // the other nine
  r.players = m.players.filter((p) => p !== meP).map((p) => ({
    accountId: p.account_id || null, name: p.personaname || null, rank: p.rank_tier || null,
    hero: heroOf(p.hero_id).key, heroName: heroOf(p.hero_id).name, team: sideOf(p.player_slot) === side ? "ally" : "enemy",
    kda: [p.kills, p.deaths, p.assists], gpm: p.gold_per_min, party: p.party_id != null && p.party_id === meP.party_id && meP.party_size > 1,
  }));
  recordMet(r);
  save(`reports/${id}.json`, r);
  return r;
}

// ---------- 4. players you have met ----------
let met = load("players.json", {});   // accountId -> {name, last, games: {matchId: {with, won, hero, t}}}
function recordMet(r) {
  for (const p of r.players) {
    if (!p.accountId) continue;
    const e = (met[p.accountId] = met[p.accountId] || { name: p.name, last: 0, games: {} });
    if (p.name) e.name = p.name;
    e.last = Math.max(e.last, r.start);
    e.games[r.matchId] = { with: p.team === "ally", won: r.won, hero: p.hero, t: r.start };
  }
  save("players.json", met);
}
async function seedPeers() {
  if (!me.accountId) return;
  try {
    const peers = (await od.get(`/players/${me.accountId}/peers`, { ttl: 12 * H })) || [];
    for (const p of peers) {
      const e = (met[p.account_id] = met[p.account_id] || { name: p.personaname, last: 0, games: {} });
      e.name = e.name || p.personaname;
      e.last = Math.max(e.last, p.last_played || 0);
      e.peer = { with: p.with_games, withWin: p.with_win, against: p.against_games, againstWin: p.against_win };
    }
    save("players.json", met);
  } catch (e) { console.error("peers:", e.message); }
}
function metList() {
  return Object.entries(met).map(([id, e]) => {
    const g = Object.values(e.games);
    const w = e.peer ? e.peer.with : g.filter((x) => x.with).length;
    const a = Math.max(e.peer ? e.peer.against : 0, g.filter((x) => !x.with).length);
    return { accountId: +id, name: e.name, last: e.last, with: w, against: a };
  }).sort((x, y) => y.last - x.last);
}

const posName = { 1: "safe", 2: "mid", 3: "off", 4: "jungle" };
async function player(accountId) {
  const id = +accountId;
  if (!id) return null;
  const [profile, heroes30, recent] = await Promise.all([
    od.get(`/players/${id}`, { ttl: 6 * H }),
    od.get(`/players/${id}/heroes?date=30`, { ttl: 6 * H }),
    od.get(`/players/${id}/recentMatches`, { ttl: 2 * H }),
  ]);
  const out = { accountId: id, name: profile && profile.profile ? profile.profile.personaname : (met[id] && met[id].name) || null,
    avatar: profile && profile.profile ? profile.profile.avatarmedium : null, rank: profile ? profile.rank_tier : null,
    private: !recent || !recent.length };
  out.pool30 = (heroes30 || []).filter((h) => h.games).sort((a, b) => b.games - a.games).slice(0, 8)
    .map((h) => ({ key: heroOf(h.hero_id).key, name: heroOf(h.hero_id).name, games: h.games, win: h.win }));
  out.games30 = (heroes30 || []).reduce((t, h) => t + h.games, 0);
  if (recent && recent.length) out.style = playstyle(recent);

  // you and this player
  if (me.accountId && id !== me.accountId) {
    const together = (await od.get(`/players/${me.accountId}/matches?included_account_id=${id}&project=start_time&project=hero_id`, { ttl: 2 * H })) || [];
    const myWins = together.filter((m) => (m.player_slot < 128) === m.radiant_win).length;
    const e = met[id] || {};
    const local = Object.values(e.games || {});
    let w = e.peer ? e.peer.with : local.filter((g) => g.with).length;
    let ww = e.peer ? e.peer.withWin : local.filter((g) => g.with && g.won).length;
    w = Math.min(w, together.length); ww = Math.min(ww, myWins);
    out.you = { total: together.length, with: w, withWin: ww, against: together.length - w, againstWin: myWins - ww,
      last: together[0] ? together[0].start_time : null };
  }
  return out;
}
function playstyle(ms) {
  const n = ms.length, mean = (f) => avg(ms.map(f));
  const k = mean((m) => m.kills), d = mean((m) => m.deaths), a = mean((m) => m.assists), gpm = mean((m) => m.gold_per_min);
  const wins = ms.filter((m) => (m.player_slot < 128) === m.radiant_win).length;
  const lanes = {};
  for (const m of ms) if (m.lane_role) lanes[m.lane_role] = (lanes[m.lane_role] || 0) + 1;
  const lane = Object.entries(lanes).sort((x, y) => y[1] - x[1])[0];
  const roam = ms.filter((m) => m.is_roaming).length;
  const support = gpm < 400;
  let role = support ? (roam / n >= 0.3 ? "roamer" : "support") : lane ? { 1: "carry", 2: "mid", 3: "offlane", 4: "jungle" }[lane[0]] : "core";
  const tags = [];
  if (k >= 9 || (k + a) / Math.max(1, d) >= 4.5) tags.push("aggressive");
  if (d >= 8) tags.push("diesALot");
  else if (d <= 4 && n >= 5) tags.push("careful");
  if (a >= 16) tags.push("teamfighter");
  if (!support && gpm >= 620) tags.push("farmer");
  const heroCount = {};
  for (const m of ms) heroCount[m.hero_id] = (heroCount[m.hero_id] || 0) + 1;
  const topHero = Object.entries(heroCount).sort((x, y) => y[1] - x[1])[0];
  if (topHero && topHero[1] / n >= 0.4) tags.push("oneTrick");
  if (Object.keys(heroCount).length >= 14) tags.push("widePool");
  const party = ms.filter((m) => m.party_size > 1).length;
  if (party / n >= 0.6) tags.push("party");
  const streak = ms.slice(0, 5).map((m) => ((m.player_slot < 128) === m.radiant_win ? "W" : "L")).join("");
  return { n, wins, k: +k.toFixed(1), d: +d.toFixed(1), a: +a.toFixed(1), gpm: Math.round(gpm), role, tags, streak,
    topHero: topHero ? { key: heroOf(+topHero[0]).key, name: heroOf(+topHero[0]).name, n: topHero[1] } : null };
}

async function myMatches() {
  if (!me.accountId) return [];
  const ms = (await od.get(`/players/${me.accountId}/matches?limit=15&project=hero_id&project=start_time&project=duration&project=kills&project=deaths&project=assists`, { ttl: 5 * 60e3 })) || [];
  return ms.map((m) => ({ matchId: String(m.match_id), hero: heroOf(m.hero_id).key, heroName: heroOf(m.hero_id).name, start: m.start_time, duration: m.duration,
    won: (m.player_slot < 128) === m.radiant_win, kda: [m.kills, m.deaths, m.assists] }));
}

// ---------- your rank, cached ----------
let rankCache = { at: 0, v: null };
function rank() {
  if (!me.accountId) return null;
  if (Date.now() - rankCache.at > 6 * H) {
    rankCache.at = Date.now();
    od.get(`/players/${me.accountId}`, { ttl: 6 * H }).then((p) => { rankCache.v = p ? p.rank_tier : null; }).catch(() => {});
  }
  return rankCache.v;
}

// ---------- 6. history and trends: habits that repeat across your matches ----------
function savedReports() {
  try { return fs.readdirSync(REPORTS).filter((f) => f.endsWith(".json")).map((f) => load("reports/" + f, null)).filter((x) => x && x.start).sort((a, b) => b.start - a.start); } catch { return []; }
}
async function trends() {
  if (!me.accountId) return null;
  const F = ["hero_id", "kills", "deaths", "assists", "gold_per_min", "last_hits", "duration", "start_time", "radiant_win", "player_slot", "lobby_type"];
  const ms = (await od.get(`/players/${me.accountId}/matches?limit=40&${F.map((f) => "project=" + f).join("&")}`, { ttl: 10 * 60e3 })) || [];
  const won = (m) => (m.player_slot < 128) === m.radiant_win;
  const mean = (xs, f) => (xs.length ? xs.reduce((t, m) => t + f(m), 0) / xs.length : null);
  const a = ms.slice(0, 10), b = ms.slice(10, 20);
  const cards = [];
  if (a.length >= 5) {
    cards.push({ id: "form", w: a.filter(won).length, n: a.length, prevW: b.filter(won).length, prevN: b.length });
    if (b.length >= 5) {
      cards.push({ id: "deaths", now: +mean(a, (m) => m.deaths).toFixed(1), before: +mean(b, (m) => m.deaths).toFixed(1) });
      cards.push({ id: "gpm", now: Math.round(mean(a, (m) => m.gold_per_min)), before: Math.round(mean(b, (m) => m.gold_per_min)) });
    }
  }
  const long = ms.filter((m) => m.duration >= 45 * 60), short = ms.filter((m) => m.duration < 30 * 60);
  if (long.length >= 4) cards.push({ id: "long", w: long.filter(won).length, n: long.length, sw: short.filter(won).length, sn: short.length });
  const byHero = {};
  for (const m of ms) { const h = (byHero[m.hero_id] = byHero[m.hero_id] || { n: 0, w: 0 }); h.n++; if (won(m)) h.w++; }
  const hs = Object.entries(byHero).filter(([, h]) => h.n >= 3).map(([hid, h]) => ({ ...h, key: heroOf(+hid).key, name: heroOf(+hid).name })).sort((x, y) => y.w / y.n - x.w / x.n);
  if (hs.length >= 2) cards.push({ id: "heroes", best: hs[0], worst: hs[hs.length - 1] });

  // from the games the app watched live: where and how you die
  const lives = live.all().filter((r) => r.deaths && r.samples && r.samples.length > 30);
  const deaths = lives.flatMap((r) => r.deaths.map((d) => ({ ...d, team: r.team })));
  if (deaths.length >= 5) {
    const where = {};
    for (const d of deaths) if (d.region) { const k = d.region.area === "base" ? "base" : (d.region.side === d.team ? "own" : "enemy") + ":" + d.region.area; where[k] = (where[k] || 0) + 1; }
    const top = Object.entries(where).sort((x, y) => y[1] - x[1])[0];
    if (top) cards.push({ id: "where", k: top[0], v: top[1], n: deaths.length });
    const ready = deaths.filter((d) => d.ready && d.ready.length).length;
    if (ready >= 2) cards.push({ id: "unused", v: ready, n: deaths.length });
    const noTp = deaths.filter((d) => d.noTp).length;
    if (noTp >= 2) cards.push({ id: "noTp", v: noTp, n: deaths.length });
    const early = deaths.filter((d) => d.t < 600).length;
    cards.push({ id: "early", v: +(early / lives.length).toFixed(1), games: lives.length });
  }
  // from the after-match reports: lanes, last hits at 10, late items
  const reps = savedReports().slice(0, 20);
  const lanes = reps.map((r) => (r.notes || []).find((n) => /^lane(Won|Lost|Even)$/.test(n.t))).filter(Boolean);
  if (lanes.length >= 4) cards.push({ id: "lanes", won: lanes.filter((n) => n.t === "laneWon").length, lost: lanes.filter((n) => n.t === "laneLost").length, n: lanes.length });
  const lh = reps.map((r) => (r.lane && r.lane.lh10 != null ? r.lane.lh10 : r.rankLh && r.rankLh.you[10] != null ? r.rankLh.you[10] : null)).filter((v) => v != null);
  if (lh.length >= 4) { const h = Math.ceil(lh.length / 2); cards.push({ id: "lh10", now: Math.round(mean(lh.slice(0, h), (v) => v)), before: Math.round(mean(lh.slice(h), (v) => v)), n: lh.length }); }
  const late = reps.filter((r) => (r.notes || []).some((n) => n.t === "itemLate")).length;
  if (reps.length >= 4 && late >= 2) cards.push({ id: "itemsLate", v: late, n: reps.length });
  const work = {};
  for (const r of reps) for (const w of r.workOn || []) work[w.t] = (work[w.t] || 0) + 1;
  const topWork = Object.entries(work).sort((x, y) => y[1] - x[1])[0];
  if (topWork && topWork[1] >= 2) cards.push({ id: "repeat", t: topWork[0], v: topWork[1], n: reps.length });
  return { n: ms.length, liveGames: lives.length, reports: reps.length, cards };
}
function goalHistory() {
  return savedReports().filter((r) => r.goals && r.goals.length).slice(0, 10).map((r) => ({ matchId: r.matchId, start: r.start, hero: r.hero, won: r.won, goals: r.goals.map((g) => ({ type: g.type, value: g.value, item: g.item, now: g.now, ok: g.ok })) }));
}

// ---------- 5. profile + MMR tracker ----------
// Valve does not publish MMR. You type your real MMR once (from your Dota profile); after that every ranked
// game adds or removes perGame. Without it we start from OpenDota's own estimate (computed_mmr).
let profileRev = 0;
const bumpProfile = () => { profileRev++; onChange("profile"); };
let mmrCfg = load("mmr.json", { anchor: null, at: null, perGame: 25 });
function setMmr({ mmr, perGame }) {
  if (mmr != null && +mmr >= 0 && +mmr < 20000) mmrCfg.anchor = Math.round(+mmr), mmrCfg.at = Date.now();
  if (mmr === null) mmrCfg.anchor = null, mmrCfg.at = null;
  if (perGame != null && +perGame >= 1 && +perGame <= 60) mmrCfg.perGame = Math.round(+perGame);
  save("mmr.json", mmrCfg);
  bumpProfile();
}
async function profile() {
  if (!me.accountId) return null;
  const id = me.accountId;
  const [p, ranked, wl30, wlAll30] = await Promise.all([
    od.get(`/players/${id}`, { ttl: 30 * 60e3 }),
    od.get(`/players/${id}/matches?lobby_type=7&limit=100&project=start_time&project=duration&project=radiant_win&project=player_slot&project=hero_id`, { ttl: 3 * 60e3 }),
    od.get(`/players/${id}/wl?lobby_type=7&date=30`, { ttl: 3 * 60e3 }),
    od.get(`/players/${id}/wl?date=30`, { ttl: 3 * 60e3 }),
  ]);
  const games = (ranked || []).filter((m) => m.radiant_win != null)
    .map((m) => ({ t: m.start_time + (m.duration || 0), won: (m.player_slot < 128) === m.radiant_win, hero: heroOf(m.hero_id).key }))
    .sort((a, b) => a.t - b.t);
  const step = mmrCfg.perGame;
  // the anchor is your MMR at the moment you typed it: games that ended after that add/remove from it
  let anchor, anchorT, source;
  if (mmrCfg.anchor != null) { anchor = mmrCfg.anchor; anchorT = mmrCfg.at / 1000; source = "you"; }
  else if (p && p.computed_mmr) { anchor = Math.round(p.computed_mmr); anchorT = Date.now() / 1000; source = "opendota"; }
  const series = [];
  if (anchor != null) {
    const after = games.filter((g) => g.t > anchorT), before = games.filter((g) => g.t <= anchorT);
    let v = anchor;
    for (const g of after) { v += g.won ? step : -step; series.push({ t: g.t, won: g.won, hero: g.hero, mmr: v }); }
    let b = anchor;
    for (const g of before.slice().reverse()) { series.unshift({ t: g.t, won: g.won, hero: g.hero, mmr: b }); b -= g.won ? step : -step; }
    series.startMmr = b;
  }
  const midnight = new Date().setHours(0, 0, 0, 0) / 1000;
  const today = games.filter((g) => g.t >= midnight);
  let streak = 0;
  for (let i = games.length - 1; i >= 0; i--) { const w = games[i].won; if (streak === 0) streak = w ? 1 : -1; else if ((streak > 0) === w) streak += w ? 1 : -1; else break; }
  return {
    accountId: id, name: p && p.profile ? p.profile.personaname : null, avatar: p && p.profile ? p.profile.avatarmedium : null,
    rankTier: p ? p.rank_tier : null, leaderboard: p ? p.leaderboard_rank : null,
    mmr: anchor == null ? null : (series.length ? series[series.length - 1].mmr : anchor), source, perGame: step,
    odMmr: p && p.computed_mmr ? Math.round(p.computed_mmr) : null,
    today: { w: today.filter((g) => g.won).length, l: today.filter((g) => !g.won).length, delta: today.reduce((s, g) => s + (g.won ? step : -step), 0) },
    wr30: wl30 ? { w: wl30.win, l: wl30.lose } : null, wrAll30: wlAll30 ? { w: wlAll30.win, l: wlAll30.lose } : null,
    streak, series: series.slice(-40), start: series.startMmr,
  };
}

function state() {
  const jobs = {};
  for (const [id, j] of reportJobs) jobs[id] = j.status;
  return { accountId: me.accountId, poolLoaded: !!pool, latest, jobs, profileRev };
}

if (me.accountId) { refreshPool(); seedPeers(); }
module.exports = { setMe, getPool: () => pool, baseline, baselineAt, queueReport, report, player, metList, myMatches, state, profile, setMmr, rank, trends, goalHistory, onChange: (f) => (onChange = f) };
