// Live match tracker, fed by Dota's Game State Integration. Dota only tells a player's app about the player's
// own hero (never where enemies are), so everything here is about you:
// - the last seconds before each of your deaths: where, how fast, disables, which items were ready
// - reminders: TP, buyback, wards, stash, neutral slot, unreliable gold
// - urgent prompts: low HP; silence / disarm only when an item you have can remove it right now
// - your buildings under attack and the throne; Roshan and Aegis from Dota's game events
// - a small record of the match for the after-match report (data/live/<match id>.json)
const fs = require("fs");
const path = require("path");
const { DATA } = require("./paths");
const od = require("./od");

const DIR = path.join(DATA, "live");
// items that could have saved you if pressed (checked at the moment you died)
const SAVE_ITEMS = ["black_king_bar", "blink", "overwhelming_blink", "swift_blink", "arcane_blink", "force_staff", "hurricane_pike", "glimmer_cape",
  "ghost", "ethereal_blade", "cyclone", "wind_waker", "satanic", "manta", "lotus_orb", "invis_sword", "silver_edge", "pipe", "crimson_guard",
  "guardian_greaves", "mekansm", "eternal_shroud", "blade_mail", "disperser", "sphere", "aeon_disk", "bloodstone", "harpoon", "sheepstick", "abyssal_blade"];
// items that remove a silence / disarm from yourself (basic dispel or debuff immunity)
const DISPEL = ["manta", "black_king_bar", "lotus_orb", "satanic", "cyclone", "wind_waker", "guardian_greaves", "disperser"];
const WARDS = ["ward_observer", "ward_sentry", "ward_dispenser"];
const ROSH_ITEMS = ["aegis", "cheese", "refresher_shard", "roshans_banner"];   // only Roshan drops these

let NEUTRAL = null;   // item key -> neutral tier (from OpenDota constants)
function loadNeutral() {
  od.get("/constants/items", { ttl: 7 * 864e5 }).then((c) => {
    NEUTRAL = {};
    for (const [k, v] of Object.entries(c || {})) if (v && v.tier) NEUTRAL[k] = v.tier;
  }).catch(() => { setTimeout(loadNeutral, 10 * 60e3); });
}
loadNeutral();

let rec = null;          // the match being played
let buf = [];            // last ~20 s of snapshots (for the death review)
let prev = null;
let act = new Map();     // active alerts: id -> alert
let bld = {};            // building name -> {hp, max, hitAt, startHp}
let seenEv = new Set();
let track = {};          // timers for reminders (since when you have had a ward, stash...)
let onEvent = () => {};

const strip = (n) => (n || "").replace(/^item_/, "");
function snap(data) {
  const m = data.map || {}, p = data.player || {}, h = data.hero || {}, it = data.items || {};
  const inv = [];
  for (let i = 0; i < 9; i++) {
    const x = it["slot" + i];
    if (x && x.name && x.name !== "empty") inv.push({ key: strip(x.name), slot: i, ready: !!x.can_cast && !(x.cooldown > 0), passive: !!x.passive, charges: x.charges });
  }
  const stash = [];
  for (let i = 0; i < 6; i++) { const x = it["stash" + i]; if (x && x.name && x.name !== "empty") stash.push(strip(x.name)); }
  const tpx = it.teleport0 && it.teleport0.name && it.teleport0.name !== "empty" ? it.teleport0 : null;
  const nx = it.neutral0 && it.neutral0.name && it.neutral0.name !== "empty" ? strip(it.neutral0.name) : null;
  return {
    t: m.clock_time, gt: m.game_time, x: h.xpos, y: h.ypos, alive: h.alive !== false, hp: h.health, maxHp: h.max_health, hpPct: h.health_percent,
    stunned: !!h.stunned, silenced: !!h.silenced, hexed: !!h.hexed, disarmed: !!h.disarmed, muted: !!h.muted, smoked: !!h.smoked,
    level: h.level || 0, bbCost: h.buyback_cost || 0, bbCd: h.buyback_cooldown || 0,
    gold: p.gold || 0, unrel: p.gold_unreliable || 0, gpm: p.gpm || 0, xpm: p.xpm || 0, lh: p.last_hits || 0, dn: p.denies || 0,
    k: p.kills || 0, d: p.deaths || 0, a: p.assists || 0,
    earned: (p.gold_from_hero_kills || 0) + (p.gold_from_creep_kills || 0) + (p.gold_from_income || 0) + (p.gold_from_shared || 0) + (p.gold_from_summon_kills || 0),
    src: { creep: (p.gold_from_creep_kills || 0) + (p.gold_from_summon_kills || 0), hero: p.gold_from_hero_kills || 0, income: p.gold_from_income || 0, shared: p.gold_from_shared || 0 },
    inv, stash, tp: tpx ? { ready: !!tpx.can_cast && !(tpx.cooldown > 0) } : null, neutral: nx, hasItems: !!data.items, hasHero: h.xpos != null,
  };
}

// rough area of the map from world coordinates (Radiant bottom-left, Dire top-right)
const E = 8200;
function region(x, y) {
  if (x == null || y == null) return null;
  const u = Math.max(-1, Math.min(1, x / E)), v = Math.max(-1, Math.min(1, y / E));
  const side = u + v < 0 ? "radiant" : "dire", half = v - u > 0 ? "top" : "bot";
  if (u < -0.6 && v < -0.6) return { area: "base", side: "radiant", u, v };
  if (u > 0.6 && v > 0.6) return { area: "base", side: "dire", u, v };
  if (Math.abs(u + v) < 0.12) return { area: "river", side, half, u, v };
  if (Math.abs(u - v) < 0.14) return { area: "mid", side, u, v };
  if (u < -0.68 || v > 0.68) return { area: "top", side, u, v };
  if (v < -0.68 || u > 0.68) return { area: "bot", side, u, v };
  return { area: "jungle", side, half, u, v };
}

// test = a pretend match from test mode: tracked the same way, never read from or written to disk
function start(id, team, test) {
  const file = path.join(DIR, id + ".json");
  let old = null;
  if (!test) try { old = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
  rec = old || { matchId: id, team, heroId: null, pos: null, fountain: null, samples: [], deaths: [], items: {}, attacks: [], events: [], tp: { with: 0, without: 0 }, goals: null };
  if (test) rec.test = true;
  buf = []; prev = null; act = new Map(); bld = {}; seenEv = new Set(); track = {};
}
function reset() { rec = null; buf = []; prev = null; act = new Map(); bld = {}; seenEv = new Set(); track = {}; }
function save() {
  if (!rec || rec.test) return;
  try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(path.join(DIR, rec.matchId + ".json"), JSON.stringify(rec)); } catch {}
}

function deathReview(dead) {
  const alive = buf.filter((b) => b.alive && b.gt != null && b.gt >= dead.gt - 10);
  const last = alive[alive.length - 1] || prev;
  if (!last) return null;
  // how fast did HP go from healthy to zero
  let from = last, secs = 0;
  for (let i = alive.length - 1; i >= 0; i--) { if (alive[i].hpPct >= 60) { from = alive[i]; break; } }
  secs = from ? Math.max(0, +(dead.gt - from.gt).toFixed(1)) : null;
  const tail = alive.filter((b) => b.gt >= dead.gt - 3);
  const share = (f) => (tail.length ? tail.filter(f).length / tail.length : 0);
  const disabled = share((b) => b.stunned) >= 0.5 ? "stun" : share((b) => b.hexed) >= 0.5 ? "hex" : share((b) => b.silenced) >= 0.5 ? "silence" : null;
  const ready = last.inv.filter((i) => SAVE_ITEMS.includes(i.key) && i.ready && !i.passive).map((i) => i.key);
  const owned = last.inv.map((i) => i.key);
  const r = region(last.x, last.y);
  return {
    t: Math.round(last.t), x: last.x, y: last.y, region: r ? { area: r.area, side: r.side, half: r.half || null } : null,
    secs, fromPct: from ? from.hpPct : null, disabled, ready, owned: owned.filter((k) => SAVE_ITEMS.includes(k) || DISPEL.includes(k)),
    tpReady: !!(last.tp && last.tp.ready), noTp: last.hasItems && !last.tp, unrel: last.unrel, gold: last.gold, smoked: last.smoked, level: last.level,
  };
}

function bName(key) {
  let m = key.match(/(goodguys|badguys)_tower(\d)_(top|mid|bot)/);
  if (m) return { kind: "tower", tier: +m[2], lane: m[3] };
  if (/tower4/.test(key)) return { kind: "tower", tier: 4, lane: "base" };
  m = key.match(/rax_(melee|range)_(top|mid|bot)/);
  if (m) return { kind: m[1], lane: m[2] };
  if (/fort/.test(key)) return { kind: "fort", lane: "base" };
  return null;
}

// alert helpers: ttl = seconds it shows as a pop-up (null = as long as it lasts); every = pop again after this long
function want(A, id, a) { A[id] = a; }
function settle(A, t) {
  // one-off pop-ups added from outside ("x:" ids) stay until their time is up
  for (const [id, a] of [...act.entries()]) if (!A[id] && !(id.startsWith("x:") && t - a.since <= (a.ttl || 0))) act.delete(id);
  for (const [id, a] of Object.entries(A)) {
    const old = act.get(id);
    let since = old ? old.since : t;
    if (old && a.every && t - old.since >= a.every) since = t;
    act.set(id, { id, ...a, since });
  }
}

let cfg = { unrel: 600, bbFrom: 1800 };
function feed(data, ctx = {}) {
  const m = data.map || {};
  const id = m.matchid ? String(m.matchid) : null;
  if (!id || id === "0") return;
  if (!rec || rec.matchId !== id) start(id, ctx.team || null, !!ctx.test);
  if (ctx.team) rec.team = ctx.team;
  if (ctx.pos && !rec.pos) rec.pos = ctx.pos;
  if (ctx.goals && !rec.goals) rec.goals = ctx.goals;
  if (data.hero && data.hero.id) rec.heroId = data.hero.id;
  const s = snap(data);
  if (s.t == null || !s.hasHero) return;
  buf.push(s);
  while (buf.length && buf[0].gt < s.gt - 20) buf.shift();

  // where your fountain is: where you stand before the horn, or where you respawn
  if (!rec.fountain && s.t < 0) rec.fountain = { x: s.x, y: s.y };
  if (prev && !prev.alive && s.alive) rec.fountain = { x: s.x, y: s.y };
  const inBase = rec.fountain && Math.hypot(s.x - rec.fountain.x, s.y - rec.fountain.y) < 2200;

  // a sample every 10 s for the charts
  if (s.t >= 0) {
    const t10 = Math.floor(s.t / 10) * 10, lastS = rec.samples[rec.samples.length - 1];
    if (!lastS || lastS.t < t10) rec.samples.push({ t: t10, earned: s.earned, src: s.src, gold: s.gold, lh: s.lh, dn: s.dn, gpm: s.gpm, xpm: s.xpm, lvl: s.level, k: s.k, d: s.d, a: s.a });
  }
  // first time you own each item
  for (const k of [...s.inv.map((i) => i.key), ...s.stash, ...(s.neutral ? [s.neutral] : [])]) if (rec.items[k] == null && s.t >= -90) rec.items[k] = Math.max(0, Math.round(s.t));
  // TP carried while alive after 3:00 (for the "always carry a TP" goal)
  if (prev && s.alive && s.t > 180 && s.hasItems) { const dt = Math.max(0, Math.min(2, s.gt - prev.gt)); rec.tp[s.tp ? "with" : "without"] += dt; }

  // you died
  if (prev && prev.alive && !s.alive) {
    const d = deathReview(s);
    if (d && !rec.deaths.some((x) => Math.abs(x.t - d.t) < 5)) { rec.deaths.push(d); save(); }
  }

  const A = {};
  const t = s.t;
  // ---- reminders ----
  if (s.hasItems && s.alive && t > 60 && !s.tp && s.gold >= 100) want(A, "tp", { k: "tp", icon: "tpscroll", ttl: 8, every: 90 });
  if (s.alive && t >= cfg.bbFrom && s.bbCost > 0 && !(s.bbCd > 0) && s.gold < s.bbCost) want(A, "bb", { k: "bb", v: { need: s.bbCost - s.gold }, icon: "buyback", ttl: 8, status: true });
  const ward = s.inv.find((i) => WARDS.includes(i.key) && i.slot < 6);
  track.ward = ward ? (track.ward ?? t) : null;
  if (ward && s.alive && t - track.ward >= 45) want(A, "ward", { k: "ward", icon: ward.key === "ward_sentry" ? "ward_sentry" : "ward_observer", ttl: 8, every: 90 });
  const stashSig = s.stash.join(",");
  if (stashSig !== track.stashSig) { track.stashSig = stashSig; track.stash = stashSig ? t : null; }
  if (track.stash != null && s.alive && !inBase && t - track.stash >= 15) want(A, "stash", { k: "stash", v: { n: s.stash.length }, icon: s.stash[0], ttl: 8, every: 60 });
  if (NEUTRAL && t > 420 && !s.neutral) {
    const n = [...s.inv.map((i) => i.key), ...s.stash].find((k) => NEUTRAL[k]);
    if (n) want(A, "neutral", { k: "neutral", v: { item: n }, icon: n, ttl: 8, every: 120 });
  }
  if (s.alive && t > 300 && s.unrel >= cfg.unrel) want(A, "unrel", { k: "unrel", v: { gold: s.unrel }, icon: "unrel", ttl: 6, every: 75 });
  // ---- urgent ----
  const low = act.has("lowhp") ? s.hpPct <= 35 : s.hpPct <= 25;
  if (s.alive && s.hpPct > 0 && low) want(A, "lowhp", { k: "lowhp", v: { pct: s.hpPct }, icon: "lowhp", urgent: true });
  const canAct = !(s.stunned || s.hexed || s.muted);
  const dispel = s.inv.find((i) => DISPEL.includes(i.key) && i.ready && i.slot < 6);
  if (s.alive && canAct && dispel && s.silenced) want(A, "silence", { k: "silence", v: { item: dispel.key }, icon: dispel.key, urgent: true });
  if (s.alive && canAct && dispel && s.disarmed) want(A, "disarm", { k: "disarm", v: { item: dispel.key }, icon: dispel.key, urgent: true });

  // ---- your buildings ----
  const mine = data.buildings && rec.team && data.buildings[rec.team];
  if (mine) {
    rec.hasBuildings = true;
    for (const [key, v] of Object.entries(mine)) {
      const nm = bName(key);
      if (!nm || v.health == null) continue;
      const o = bld[key] || (bld[key] = { hp: v.health, max: v.max_health, hitAt: -1e9, startHp: v.health });
      if (v.health < o.hp - 1) {
        if (t - o.hitAt > 20) { o.startHp = o.hp; o.logged = false; }
        o.hitAt = t;
      }
      o.hp = v.health; o.max = v.max_health || o.max;
      const fort = nm.kind === "fort";
      if (t - o.hitAt <= (fort ? 8 : 5) && (fort || o.startHp - o.hp >= o.max * 0.02)) {
        want(A, fort ? "throne" : "bld:" + key, { k: fort ? "throne" : "building", v: { ...nm, pct: Math.round(o.hp / Math.max(1, o.max) * 100) }, icon: fort ? "throne" : "tower", urgent: fort, ttl: null });
        if (!o.logged) { o.logged = true; rec.attacks.push({ t: Math.round(t), ...nm }); }
      }
    }
  }

  // ---- game events: Roshan, Aegis ----
  const offset = (m.game_time ?? 0) - (m.clock_time ?? 0);
  for (const ev of data.events || []) {
    const key = [ev.event_type, ev.game_time, ev.player_id, ev.killer_player_id].join(":");
    if (seenEv.has(key)) continue;
    seenEv.add(key);
    const clock = Math.round((ev.game_time ?? m.game_time) - offset);
    if (ev.event_type === "roshan_killed") { rec.events.push({ t: clock, e: "rosh", team: ev.killed_by_team || null }); onEvent("rosh", { t: clock, team: ev.killed_by_team }); }
    if (ev.event_type === "aegis_picked_up") {
      const team = ev.player_id != null ? (ev.player_id < 5 ? "radiant" : "dire") : null;
      rec.events.push({ t: clock, e: "aegis", team, snatched: !!ev.snatched });
      onEvent("aegis", { t: clock, team });
    }
    if (ev.event_type === "aegis_denied") { rec.events.push({ t: clock, e: "aegisDenied" }); onEvent("aegisDenied", { t: clock }); }
  }

  // backup for Roshan: items that only Roshan drops just appeared on you (works even if Dota sends no events)
  if (prev) {
    const had = new Set([...prev.inv.map((i) => i.key), ...prev.stash]);
    const got = [...s.inv.map((i) => i.key), ...s.stash].filter((k) => ROSH_ITEMS.includes(k) && !had.has(k));
    const recent = rec.events.some((e) => e.e === "rosh" && t - e.t < 470);
    if (got.length && !recent) { rec.events.push({ t: Math.round(t), e: "rosh", team: rec.team, from: got[0] }); onEvent("rosh", { t: Math.round(t), team: rec.team, from: got[0] }); }
    if (got.includes("aegis")) onEvent("aegis", { t: Math.round(t), team: rec.team });
  }

  // level up: the server adds the skill to take (it knows the builds)
  if (prev && s.level > prev.level && s.level > 1) onEvent("level", { level: s.level, t });

  settle(A, t);
  if (!prev || Math.floor(prev.t / 30) !== Math.floor(t / 30)) save();
  prev = s;
}

function finish(winTeam) {
  if (!rec) return null;
  if (winTeam && rec.team) rec.won = winTeam === rec.team;
  rec.ended = true;
  save();
  return rec;
}

function sampleAt(r, sec) {
  let best = null;
  for (const s of r.samples || []) if (s.t <= sec) best = s;
  return best;
}
// goals: [{type, value, item}] -> progress (live) or result (final)
function evalGoals(goals, r, final) {
  if (!goals || !r) return [];
  const lastS = (r.samples || [])[r.samples.length - 1] || {};
  const lastT = lastS.t || 0;
  return goals.map((g) => {
    let now = null, ok = false, done = false;
    if (g.type === "lh10") { const s = sampleAt(r, 600); now = s ? s.lh : 0; ok = now >= g.value; done = lastT >= 600 || final; }
    else if (g.type === "deaths") { now = (r.deaths || []).length; ok = now <= g.value; done = final || now > g.value; }
    else if (g.type === "early") { now = (r.deaths || []).filter((d) => d.t < 600).length; ok = now <= g.value; done = lastT >= 600 || final || now > g.value; }
    else if (g.type === "gpm") { now = lastS.gpm || 0; ok = now >= g.value; done = final; }
    else if (g.type === "item") { const t = r.items ? r.items[g.item] : null; now = t ?? null; ok = t != null && t <= g.value; done = t != null || lastT > g.value || final; }
    else if (g.type === "tp") { const tot = r.tp ? r.tp.with + r.tp.without : 0; now = tot > 30 ? Math.round(r.tp.with / tot * 100) : null; ok = now == null || now >= g.value; done = final; }
    return { ...g, now, ok, done };
  });
}

function load(id) { try { return JSON.parse(fs.readFileSync(path.join(DIR, String(id) + ".json"), "utf8")); } catch { return null; } }
function all() {
  try { return fs.readdirSync(DIR).filter((f) => f.endsWith(".json")).map((f) => load(f.replace(".json", ""))).filter(Boolean); } catch { return []; }
}

module.exports = {
  feed, finish, load, all, region, evalGoals, reset,
  alerts: () => [...act.values()],
  current: () => rec,
  inBase: () => { const s = prev; return !!(s && rec && rec.fountain && Math.hypot(s.x - rec.fountain.x, s.y - rec.fountain.y) < 2200); },
  dead: () => !!(prev && !prev.alive),
  owned: () => (prev ? [...prev.inv.map((i) => i.key), ...prev.stash] : []),
  level: () => (prev ? prev.level : 0),
  setConfig: (c) => { cfg = { ...cfg, ...c }; },
  onEvent: (f) => (onEvent = f),
  addAlert: (id, a, t) => { act.set("x:" + id, { id: "x:" + id, ...a, since: t }); },
};
