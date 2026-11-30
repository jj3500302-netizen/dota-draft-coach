// Draft Coach server.
// - Receives Dota 2 GSI on :3007 to know when hero selection is on, which side and which slot we are.
// - During hero selection, grabs the top of the screen, reads picks + role labels, and pushes
//   the draft and pick advice to the page at http://127.0.0.1:3007/ (Server-Sent Events).
// Run: node server.js            (capture only during hero selection)
//      node server.js --always   (capture all the time, for testing)
//      node server.js --file samples/draft2.png   (read one image instead of the screen)
// Or open the desktop app: npm start
const http = require("http");
const fs = require("fs");
const path = require("path");
const { captureTopStrip } = require("./capture");
const { readDraft, loadRefs } = require("./matcher");
const advisor = require("./advisor");
const { counterItems } = require("./items");
const timings = require("./assets/timings.json");
const insights = require("./insights");
const updater = require("./updater");
const live = require("./live");
const crowd = require("./crowd");
const K = require("./constants");
const { DATA } = require("./paths");
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(DATA, f), "utf8")); } catch { return d; } };
const writeJson = (f, v) => { try { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(path.join(DATA, f), JSON.stringify(v)); } catch {} };

const PORT = +process.env.DRAFTCOACH_PORT || 3007;   // Dota's GSI config posts to 3007; another port is only for testing
const TOKEN = "draftcoach-local";
const INTERVAL_MS = 700;
const args = process.argv.slice(1);
const ALWAYS = args.includes("--always");
const FILE = args.includes("--file") ? args[args.indexOf("--file") + 1] : null;

const DRAFT_STATES = new Set(["DOTA_GAMERULES_STATE_HERO_SELECTION", "DOTA_GAMERULES_STATE_STRATEGY_TIME"]);
const noRoles = () => ({ radiant: [null, null, null, null, null], dire: [null, null, null, null, null] });
const GAME_STATES = new Set(["DOTA_GAMERULES_STATE_PRE_GAME", "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS"]);
let gsi = { state: null, team: null, teamSlot: null, matchid: null };
let game = null;         // live numbers during the match (clock, gpm, xpm, items...)
let history = [];        // one sample every 30s of game clock: {t, gpm, xpm, lh}
let bench = null;        // OpenDota end-of-game benchmarks for our hero
let manual = { rosh: null, torm: null, aegisTeam: null };   // Roshan / Tormentor kill times (game clock): marked by the player or from Dota's events
let prefs = readJson("prefs.json", { weights: null });   // draft priorities chosen in the app
let goals = readJson("goals.json", []);                   // up to 3 personal goals for each match
let uiPos = null;        // position chosen in the app or with a hotkey (this match only)
// enemy glyph / buyback: Dota sends nothing about the enemy, so the player starts these with a click or hotkey
const noEnemyCd = () => ({ glyph: null, bb: [null, null, null, null, null] });
let enemyCd = noEnemyCd();   // game clock when used
let adviceCache = null;  // draft advice only changes when the draft or the stats change
let lastGameCast = 0;
let current = null;      // last confirmed draft
let pending = null;      // candidate draft waiting for a second identical read
let roles = noRoles();   // role labels seen under each slot this match (1-5)
const clients = new Set();

const summary = (d) => JSON.stringify([d.radiant, d.dire].map((t) => t.map((s) => (s.state === "picked" ? s.key : "-"))));

// advice for both sides and every position; the page picks the one that applies
function payload() {
  let advice = adviceCache;
  if (current && !advice) {
    const ids = (t) => t.filter((s) => s.state === "picked").map((s) => s.id);
    const R = ids(current.radiant), D = ids(current.dire);
    advice = { radiant: {}, dire: {}, party: { radiant: [], dire: [] } };
    const weights = prefs.weights;
    for (let pos = 0; pos <= 5; pos++) {
      const pool = insights.getPool();
      advice.radiant[pos] = advisor.advise({ allies: R, enemies: D, pos, pool, weights });
      advice.dire[pos] = advisor.advise({ allies: D, enemies: R, pos, pool, weights });
    }
    advice.lineup = { radiant: advisor.lineup(R, D), dire: advisor.lineup(D, R) };
    const picked = (side) => current[side].filter((sl) => sl.state === "picked").map((sl) => ({ key: sl.key, name: sl.hero }));
    advice.items = { radiant: counterItems(picked("dire"), []), dire: counterItems(picked("radiant"), []) };
    for (const [side, al, en] of [["radiant", R, D], ["dire", D, R]]) {
      current[side].forEach((sl, i) => {
        const p = roles[side][i];
        if (sl.state === "picked" || !p) return;
        const a = advisor.advise({ allies: al, enemies: en, pos: p, weights }, 3);
        advice.party[side].push({ slot: i, pos: p, picks: a.recommend.map((h) => ({ key: h.key, name: h.name, main: h.main })) });
      });
    }
    adviceCache = advice;
  }
  let live = null;
  if (game && GAME_STATES.has(gsi.state)) {
    const foe = gsi.team === "radiant" ? "dire" : gsi.team === "dire" ? "radiant" : null;
    const enemies = current && foe ? current[foe].filter((s) => s.state === "picked").map((s) => ({ key: s.key, name: s.hero })) : [];
    live = { ...game, history, bench, mine: insights.baselineAt(game.heroId, game.clock), enemiesKnown: enemies.length, items: counterItems(enemies, game.owned),
      foeSide: foe, foeHeroes: current && foe ? current[foe].map((sl) => (sl.state === "picked" ? { key: sl.key, name: sl.hero } : null)) : null,
      alerts: liveTrack.alerts().map((a) => (a.v && a.v.item ? { ...a, v: { ...a.v, name: itemName(a.v.item) } } : a)), hints: hints(), goals: liveTrack.evalGoals(goals, liveTrack.current(), false), dead: liveTrack.dead(), inBase: liveTrack.inBase() };
  }
  return JSON.stringify({ gsi, draft: current, roles, advice: live ? null : advice, game: live, timings, manual, enemyCd, myPos: myPos(), prefs, goals, me: insights.state(), data: updater.state(), capturing: ALWAYS || !!FILE || DRAFT_STATES.has(gsi.state) });
}

// our position: chosen in the app / by hotkey, else read from the ranked role label under our slot
function myPos() {
  if (uiPos) return uiPos;
  return gsi.team && gsi.teamSlot != null && roles[gsi.team] ? roles[gsi.team][gsi.teamSlot] || null : null;
}

// in-game hints: what players on your hero buy next, and which skills they take
const liveTrack = live;
const planCache = new Map();
function skillPlanFor(heroId, heroKey) {
  const k = heroId + ":" + crowd.size();
  if (!planCache.get(k)) planCache.set(k, crowd.skillPlan(heroId, heroKey));
  return planCache.get(k);
}
const itemName = (k) => { const I = K.ITEMS(); return (I && I.byKey[k] && I.byKey[k].dname) || k; };
function hints() {
  if (!game || !game.heroId) return null;
  const I = K.ITEMS();
  const nameOf = (k) => (I && I.byKey[k] && I.byKey[k].dname) || k;
  const next = crowd.nextItems(game.heroId, live.owned(), insights.rank(), myPos()) || [];
  const plan = skillPlanFor(game.heroId, game.heroKey);
  const lvl = live.level();
  return {
    items: next.map((x) => ({ ...x, name: nameOf(x.key) })),
    skills: plan ? plan.levels.filter((l) => l.lvl > lvl).slice(0, 4) : [],
    talents: plan ? plan.talents : null, n: plan ? plan.n : 0,
  };
}
live.onEvent((e, v) => {
  if (e === "rosh") {
    if (manual.rosh != null && Math.abs(manual.rosh - v.t) < 60) return;   // same kill, already known
    manual.rosh = v.t; manual.auto = true;
    live.addAlert("rosh" + v.t, { k: "roshDown", v: { ally: v.team ? v.team === gsi.team : null }, icon: "roshans_banner", ttl: 8 }, v.t);
    broadcast();
  }
  if (e === "aegis") { manual.aegisTeam = v.team ? (v.team === gsi.team ? "ally" : "enemy") : null; if (manual.rosh == null) manual.rosh = v.t; broadcast(); }
  if (e === "aegisDenied") { manual.aegisTeam = null; broadcast(); }
  if (e === "level" && game) {
    const plan = skillPlanFor(game.heroId, game.heroKey);
    const i = crowd.pointIndex(v.level);
    const l = plan && i >= 0 ? plan.levels[i] : null;
    if (l) live.addAlert("skill" + v.level, { k: "skill", v: { lvl: v.level, name: l.name, pct: l.pct, talent: l.talent }, icon: "skill", ttl: 10 }, v.t);
  }
});

function broadcast() {
  const msg = `data: ${payload()}\n\n`;
  for (const res of clients) res.write(msg);
}

// new hero pool / baseline / report from OpenDota: re-send to the page
insights.onChange((what) => { if (what === "pool") adviceCache = null; broadcast(); });

function logDraft(d) {
  const fmt = (t) => t.map((s) => (s.state === "picked" ? s.hero : "·")).join(", ");
  console.log(`[${new Date().toLocaleTimeString()}] Radiant: ${fmt(d.radiant)}`);
  console.log(`${" ".repeat(13)}Dire:    ${fmt(d.dire)}${gsi.team ? `   (we are ${gsi.team})` : ""}`);
}

// percentile tables for our hero (end-of-game numbers from OpenDota), cached on disk
async function loadBench(heroId) {
  const file = path.join(DATA, `bench-${heroId}.json`);
  try {
    const st = fs.statSync(file);
    if (Date.now() - st.mtimeMs < 7 * 864e5) return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {}
  const r = await fetch(`https://api.opendota.com/api/benchmarks?hero_id=${heroId}`);
  if (!r.ok) throw new Error("benchmarks " + r.status);
  const j = (await r.json()).result;
  const out = { heroId, gpm: j.gold_per_min, xpm: j.xp_per_min, lhm: j.last_hits_per_min };
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(out)); } catch {}
  return out;
}

// A few pictures of Dota's top bar during a match (all heroes alive at 1:00, and just after you get a kill),
// kept on this PC only (data/topbar, newest 30). They are for building automatic enemy-buyback detection.
let snaps = { match: null, n: 0, kills: 0, alive: false };
function topbarSnap(reason) {
  if (FILE || ALWAYS || snaps.n >= 5 || !game) return;
  snaps.n++;
  const id = gsi.matchid, clock = Math.round(game.clock);
  setTimeout(async () => {
    try {
      const img = await captureTopStrip();
      const dir = path.join(DATA, "topbar");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${id}-${clock}-${reason}.png`), img);
      const old = fs.readdirSync(dir).filter((f) => f.endsWith(".png")).map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t).slice(30);
      for (const o of old) fs.unlinkSync(path.join(dir, o.f));
    } catch {}
  }, reason === "kill" ? 2000 : 0);
}

function readGame(data) {
  const p = data.player || {}, h = data.hero || {}, m = data.map || {};
  const owned = Object.entries(data.items || {}).filter(([slot, it]) => !slot.startsWith("neutral") && it && it.name && it.name !== "empty").map(([, it]) => it.name);
  const hero = h.id ? advisor.byId.get(h.id) : null;
  game = {
    clock: m.clock_time ?? 0, paused: !!m.paused, daytime: m.daytime !== false,
    heroId: h.id || 0, heroKey: hero ? hero.key : null, heroName: hero ? hero.name : null, level: h.level || 0,
    gpm: p.gpm || 0, xpm: p.xpm || 0, gold: p.gold || 0, netWorth: p.net_worth ?? null,
    lh: p.last_hits || 0, dn: p.denies || 0, k: p.kills || 0, d: p.deaths || 0, a: p.assists || 0,
    owned, hasItems: !!data.items,
  };
  if (snaps.match !== gsi.matchid) snaps = { match: gsi.matchid, n: 0, kills: game.k, alive: false };
  if (!snaps.alive && game.clock >= 60 && game.clock < 120) { snaps.alive = true; topbarSnap("alive"); }
  if (game.k > snaps.kills) topbarSnap("kill");
  snaps.kills = game.k;
  const t = Math.floor(game.clock / 30) * 30;
  if (game.clock > 0 && (!history.length || history[history.length - 1].t < t)) history.push({ t, gpm: game.gpm, xpm: game.xpm, lh: game.lh });
  if (game.heroId) { insights.baseline(game.heroId); crowd.heroBuild(game.heroId).then((b) => { if (b) broadcast(); }); }
  if (game.heroId && (!bench || bench.heroId !== game.heroId)) {
    bench = { heroId: game.heroId };   // placeholder so we only ask once
    loadBench(game.heroId).then((b) => { bench = b; broadcast(); }).catch((e) => console.error("benchmarks:", e.message));
  }
}

let busy = false;
async function tick() {
  const active = ALWAYS || FILE || DRAFT_STATES.has(gsi.state);
  if (!active || busy) return;
  busy = true;
  try {
    const img = FILE ? fs.readFileSync(FILE) : await captureTopStrip();
    const d = await readDraft(img);
    let changed = false;
    for (const side of ["radiant", "dire"]) {
      d.roles[side].forEach((p, i) => { if (p && roles[side][i] !== p) { roles[side][i] = p; changed = true; } });
    }
    const sig = summary(d);
    // only accept a pick change after two identical reads (pick animations cause flicker)
    if (current && sig === summary(current)) pending = null;
    else if (pending && sig === pending.sig) { current = d; adviceCache = null; pending = null; logDraft(d); changed = true; }
    else pending = { sig };
    if (changed) broadcast();
  } catch (e) {
    console.error("capture error:", e.message);
  } finally {
    busy = false;
  }
}

const server = http.createServer((req, res) => {
  if (req.method === "POST" && req.url === "/api/update") return api(req, res);
  if (req.method === "POST") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.end("ok");
      try {
        const data = JSON.parse(body);
        if (req.url === "/mmr") { insights.setMmr(data); return; }
        if (req.url === "/prefs") {
          if (data.weights !== undefined) { prefs.weights = data.weights; writeJson("prefs.json", prefs); adviceCache = null; }
          if (data.pos !== undefined) { const p = +data.pos; uiPos = p >= 1 && p <= 5 ? p : null; }
          return broadcast();
        }
        if (req.url === "/enemycd") {
          if (!game) return;
          const now = Math.round(game.clock), slot = +data.slot;
          // a second press while the timer runs clears it (pressed by mistake)
          const toggle = (v, cd) => (v != null && now - v < cd ? null : now);
          if (data.kind === "glyph") enemyCd.glyph = toggle(enemyCd.glyph, timings.glyphCooldown || 300);
          if (data.kind === "bb" && slot >= 0 && slot <= 4) enemyCd.bb[slot] = toggle(enemyCd.bb[slot], timings.buybackCooldown || 480);
          return broadcast();
        }
        if (req.url === "/goals") {
          goals = (Array.isArray(data.goals) ? data.goals : []).slice(0, 3).filter((g) => g && g.type && Number.isFinite(+g.value)).map((g) => ({ type: String(g.type), value: +g.value, item: g.item ? String(g.item) : undefined }));
          writeJson("goals.json", goals);
          return broadcast();
        }
        if (req.url === "/manual") {   // from the app's own page
          for (const k of ["rosh", "torm"]) if (k in data) manual[k] = typeof data[k] === "number" ? data[k] : null;
          return broadcast();
        }
        if (data?.auth?.token !== TOKEN) return;
        const state = data.map?.game_state ?? null;
        const team = data.player?.team_name ?? gsi.team;
        const teamSlot = data.player?.team_slot ?? gsi.teamSlot;
        const matchid = data.map?.matchid ?? null;
        if (matchid && matchid !== gsi.matchid) { current = null; adviceCache = null; pending = null; roles = noRoles(); game = null; history = []; bench = null; manual = { rosh: null, torm: null, aegisTeam: null }; uiPos = null; enemyCd = noEnemyCd(); } // new game
        if (state !== gsi.state) console.log(`GSI: ${state ?? "menu"}`);
        const changed = state !== gsi.state || team !== gsi.team || teamSlot !== gsi.teamSlot || matchid !== gsi.matchid;
        gsi = { state, team, teamSlot, matchid };
        if (data.player && data.player.accountid) insights.setMe(data.player.accountid);
        // match over: build the report once OpenDota has it
        const ended = state === "DOTA_GAMERULES_STATE_POST_GAME" || (!state && GAME_STATES.has(gsi.state));
        if (ended && (matchid || gsi.matchid)) { liveTrack.finish(data.map && data.map.win_team); insights.queueReport(matchid || gsi.matchid); }
        const live = GAME_STATES.has(state);
        if (live) { readGame(data); liveTrack.feed(data, { team: gsi.team, pos: myPos(), goals: goals.length ? goals : null }); }
        else if (!state) game = null;
        // in a match, push the live numbers at most once a second
        if (changed || (live && Date.now() - lastGameCast > 950)) { lastGameCast = Date.now(); broadcast(); }
      } catch {}
    });
    return;
  }
  if (req.url.startsWith("/api/")) return api(req, res);
  if (req.url === "/events") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    clients.add(res);
    res.write(`data: ${payload()}\n\n`);
    req.on("close", () => clients.delete(res));
    return;
  }
  if (req.url.startsWith("/heroes/") || req.url.startsWith("/items/") || req.url.startsWith("/ranks/")) {
    const f = path.join(__dirname, "assets", req.url.split("/")[1], path.basename(req.url));
    if (fs.existsSync(f)) {
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "max-age=86400" });
      fs.createReadStream(f).pipe(res);
      return;
    }
  }
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  fs.createReadStream(path.join(__dirname, "public", req.url === "/hud" ? "hud.html" : req.url === "/timers" ? "timers.html" : "index.html")).pipe(res);
});

// data for the report and players pages
async function api(req, res) {
  const send = (code, v) => { res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify(v)); };
  const u = new URL(req.url, "http://x"), parts = u.pathname.split("/").filter(Boolean);
  try {
    if (parts[1] === "matches") return send(200, await insights.myMatches());
    if (parts[1] === "report" && /^\d+$/.test(parts[2] || "")) return send(200, await insights.report(parts[2]));
    if (parts[1] === "update" && req.method === "POST") { updater.run("manual"); return send(200, { ok: true }); }
    if (parts[1] === "profile") return send(200, await insights.profile());
    if (parts[1] === "trends") return send(200, await insights.trends());
    if (parts[1] === "goals") return send(200, { goals, history: insights.goalHistory() });
    if (parts[1] === "itemlist") {
      const I = await K.items();
      return send(200, Object.entries(I.byKey).filter(([k, v]) => K.isMajor(k) && v.cost >= 1500 && v.dname && !/recipe/.test(k)).map(([k, v]) => ({ key: k, name: v.dname, cost: v.cost })).sort((a, b) => a.name.localeCompare(b.name)));
    }
    if (parts[1] === "players") return send(200, insights.metList());
    if (parts[1] === "player" && /^\d+$/.test(parts[2] || "")) return send(200, await insights.player(parts[2]));
    send(404, { error: "not found" });
  } catch (e) { send(500, { error: e.message }); }
}

const ready = new Promise((resolve) => {
  server.on("error", (e) => {
    // another copy is already running: the app window can just use that one
    if (e.code === "EADDRINUSE") { console.log(`Port ${PORT} already in use - using the running server`); resolve(false); }
    else throw e;
  });
  server.listen(PORT, "127.0.0.1", async () => {
    console.log(`Hero stats: ${advisor.build().total} matches`);
    // reload the stats when matches.jsonl changes (daily update, or collect.js run by hand),
    // but not mid-draft or mid-game, where a 1-2 s rebuild would stall the screen reading
    let statsMtime = 0;
    try { statsMtime = fs.statSync(path.join(DATA, "matches.jsonl")).mtimeMs; } catch {}
    const busy = () => DRAFT_STATES.has(gsi.state) || GAME_STATES.has(gsi.state);
    const reload = () => {
      let m = 0; try { m = fs.statSync(path.join(DATA, "matches.jsonl")).mtimeMs; } catch {}
      if (m === statsMtime || busy()) return;
      statsMtime = m;
      const n = advisor.build().total;
      adviceCache = null;
      broadcast();
      console.log(`Hero stats reloaded: ${n} matches`);
    };
    setInterval(reload, 60000);
    updater.onChange(() => { if (!updater.state().running) reload(); broadcast(); });
    updater.schedule(busy);
    K.items().catch(() => {}); K.abilities().catch(() => {});
    const crowdCheck = () => { if (!busy() && !updater.state().running && crowd.due()) crowd.collect(crowd.size() < 300 ? 120 : 80).then((r) => r && console.log("Players like you: +" + r.added + " rows")); };
    setTimeout(crowdCheck, 3 * 60e3);
    setInterval(crowdCheck, 30 * 60e3);
    console.log("Loading hero images...");
    await loadRefs().then((r) => readDraft(Buffer.alloc(0), { refs: r }).catch(() => {}));
    console.log(`Draft Coach ready: http://127.0.0.1:${PORT}/`);
    console.log(ALWAYS || FILE ? "Mode: always capturing" : "Mode: waiting for hero selection (via GSI)");
    setInterval(tick, INTERVAL_MS);
    resolve(true);
  });
});

module.exports = { ready, PORT };
