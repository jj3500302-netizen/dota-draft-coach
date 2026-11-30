// Test mode: a pretend draft and match. The server feeds them through the same code as Dota's own updates,
// so every feature (suggestions, HUD pop-ups, reminders, Roshan, towers, enemy timers) can be checked without
// playing. Nothing from a test is saved: no match record, no report, no top-bar pictures, no MMR change.
const advisor = require("./advisor");

const MATCH = "test";
const ME = 2;            // our slot in the top bar (the middle one)
const AUTO_PICK = 25;    // seconds the draft waits for the player's own pick before taking the top suggestion
const END = 2100;        // the test match is won at 35:00
// heroes for every position (our own slot is picked during the test)
const LINEUP = {
  ally: { 1: "juggernaut", 2: "lina", 3: "mars", 4: "earth_spirit", 5: "crystal_maiden" },
  foe: { 1: "phantom_assassin", 2: "storm_spirit", 3: "axe", 4: "bounty_hunter", 5: "witch_doctor" },
};
const SPARE = ["tidehunter", "lion", "sniper", "shadow_shaman", "ogre_magi", "dawnbreaker", "zuus", "tusk"];
// pick order: [our team or theirs, slot]; our own pick is the 8th
const ORDER = [["us", 0], ["them", 0], ["them", 1], ["us", 1], ["us", 3], ["them", 2], ["them", 3], ["us", ME], ["us", 4], ["them", 4]];
const MY_TURN = ORDER.findIndex(([w, i]) => w === "us" && i === ME);
// places to jump to (clock seconds): each one starts a little before something happens
const CHAPTERS = [
  { id: "start", t: -30 },    // horn, bounty runes, stacking (supports)
  { id: "death", t: 395 },    // Shrine of Wisdom, then you die at 7:00 (stunned, dispel item ready)
  { id: "rosh", t: 690 },     // the enemy kills Roshan at 11:40 and takes the Aegis
  { id: "tower", t: 785 },    // your mid tower is hit from 13:10
  { id: "lowhp", t: 835 },    // low HP at 14:00, silenced at 14:06 with a dispel item ready
  { id: "late", t: 1790 },    // no buyback gold; an enemy dies and buys back at 30:22
  { id: "end", t: 2060 },     // your Ancient is hit, then you win at 35:00
];
const BB_AT = 1822;          // the enemy in slot 1 buys back

const hero = (k) => advisor.byKey.get(k);

// side "radiant" | "dire", pos 1-5; mine = our hero key if already chosen
function setup(pos, side, mine = null) {
  const foe = side === "radiant" ? "dire" : "radiant";
  const rest = [1, 2, 3, 4, 5].filter((p) => p !== pos);
  const ours = [0, 1, 2, 3, 4].map((i) => (i === ME ? pos : rest.shift()));
  const plan = {
    side, foe, pos, mine: null,
    roles: { [side]: ours, [foe]: [1, 2, 3, 4, 5] },
    keys: { [side]: ours.map((p, i) => (i === ME ? null : LINEUP.ally[p])), [foe]: [1, 2, 3, 4, 5].map((p) => LINEUP.foe[p]) },
  };
  if (mine) choose(plan, mine);
  return plan;
}
// our pick: if a scripted hero is the same, that player takes a spare hero instead
function choose(plan, key) {
  plan.mine = key;
  const used = new Set([key]);
  for (const side of [plan.side, plan.foe]) plan.keys[side] = plan.keys[side].map((k) => {
    if (k == null) return k;
    if (used.has(k)) k = SPARE.find((x) => !used.has(x) && !Object.values(plan.keys).flat().includes(x));
    used.add(k);
    return k;
  });
}
// heroes already shown in the top bar after `step` picks
function taken(plan, step) {
  const s = new Set();
  ORDER.slice(0, step).forEach(([w, i]) => { const side = w === "us" ? plan.side : plan.foe; const k = side === plan.side && i === ME ? plan.mine : plan.keys[side][i]; if (k) s.add(k); });
  return s;
}
// the draft after `step` picks, in the same shape the screen reader returns
function draft(plan, step) {
  const out = { radiant: [], dire: [] };
  for (const side of ["radiant", "dire"]) out[side] = [0, 1, 2, 3, 4].map(() => ({ state: "empty", hero: null }));
  ORDER.slice(0, step).forEach(([w, i]) => {
    const side = w === "us" ? plan.side : plan.foe;
    const h = hero(side === plan.side && i === ME ? plan.mine : plan.keys[side][i]);
    if (h) out[side][i] = { state: "picked", hero: h.name, key: h.key, id: h.id };
  });
  return out;
}

const it = (name, extra = {}) => (name ? { name: "item_" + name, can_cast: true, cooldown: 0, passive: false, ...extra } : { name: "empty" });

// what Dota would send about our hero at clock c (seconds; negative before the horn)
function state(c, plan, opts = {}) {
  const team = plan.side, sg = team === "radiant" ? 1 : -1, P = (x, y) => [x * sg, y * sg];
  const core = plan.pos <= 3, t = Math.max(0, c), late = c >= 1700;
  const dead = c >= 420 && c < 452, dying = c >= 417 && c < 420;
  const lowHp = c >= 840 && c < 852, silenced = c >= 846 && c < 850;
  // fountain before the horn and after dying, lane, then the enemy jungle where you die, then mid
  const xy = c < 0 || dead || (c >= 452 && c < 470) ? P(-7000, -6500) : c < 400 ? P(-3000, -6200) : c < 420 ? P(2600, 1800) : P(-1200, -1500);
  const maxHp = 1200, hp = dead ? 0 : dying ? Math.round(maxHp * (420 - c) / 3 * 0.33) : lowHp ? Math.round(maxHp * 0.2) : maxHp;
  const dispel = core ? "manta" : "lotus_orb";
  const inv = core
    ? ["power_treads", dispel, c >= 500 ? "ward_observer" : null, "magic_wand", late ? "black_king_bar" : null, c >= 1000 ? "blink" : null]
    : ["arcane_boots", dispel, c >= 500 ? "ward_observer" : null, "magic_wand", "glimmer_cape", c >= 1000 ? "blink" : null];
  const items = {};
  inv.forEach((k, i) => (items["slot" + i] = it(k)));
  for (let i = 6; i < 9; i++) items["slot" + i] = it(null);
  for (let i = 0; i < 6; i++) items["stash" + i] = it(i === 0 && c >= 820 && c < 1000 ? "blink" : null);   // bought, still in the stash
  items.teleport0 = it(c < 420 || c >= 1000 ? "tpscroll" : null);                                           // TP lost at the death
  items.neutral0 = it(null);
  const pre = team === "radiant" ? "good" : "bad";
  const towerHp = c < 790 ? 1800 : Math.max(200, 1800 - (c - 790) * 40);
  const fortHp = c < 2070 ? 4500 : Math.max(900, 4500 - (c - 2070) * 120);
  const foeId = plan.foe === "dire" ? 7 : 2, ev = [];
  if (c >= 700) ev.push({ game_time: 790, event_type: "roshan_killed", killed_by_team: plan.foe, killer_player_id: foeId });
  if (c >= 702) ev.push({ game_time: 792, event_type: "aegis_picked_up", player_id: foeId, snatched: false });
  const h = hero(plan.mine);
  const gs = opts.end ? "DOTA_GAMERULES_STATE_POST_GAME" : c < 0 ? "DOTA_GAMERULES_STATE_PRE_GAME" : "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS";
  return {
    auth: { token: "draftcoach-local" },
    map: { matchid: plan.match || MATCH, game_state: gs, clock_time: c, game_time: c + 90, daytime: Math.floor(t / 300) % 2 === 0, paused: !!opts.paused, win_team: opts.end ? team : "none" },
    player: { team_name: team, team_slot: ME,
      gpm: core ? 430 + Math.round(t / 6) : 270 + Math.round(t / 12), xpm: core ? 480 + Math.round(t / 5) : 380 + Math.round(t / 7),
      gold: late ? 1500 : c > 700 ? 2400 : 600 + Math.round(t / 2), gold_reliable: 300, gold_unreliable: c > 700 && !late ? 820 : 200,
      gold_from_creep_kills: Math.round(t * (core ? 4.2 : 1.2)), gold_from_hero_kills: c > 600 ? 900 : 300, gold_from_income: Math.round(t * 1.5), gold_from_shared: 120,
      kills: (core ? 2 : 0) + Math.floor(t / (core ? 400 : 900)), deaths: (c >= 420 ? 1 : 0) + (c >= 1500 ? 1 : 0), assists: 3 + Math.floor(t / 150),
      last_hits: Math.round(t / (core ? 7 : 40)), denies: core ? 8 : 3 },
    hero: { id: h ? h.id : 0, level: Math.min(25, 1 + Math.floor(t / 70)), xpos: xy[0], ypos: xy[1], alive: !dead, respawn_seconds: dead ? 452 - c : 0,
      buyback_cost: late ? 2100 : 300 + Math.round(t * 0.8), buyback_cooldown: 0,
      health: hp, max_health: maxHp, health_percent: Math.round(hp / maxHp * 100), mana: 400, max_mana: 500, mana_percent: 80,
      stunned: c >= 418 && c < 420, silenced, hexed: false, disarmed: false, muted: false, magicimmune: false, smoked: false },
    items, events: ev,
    buildings: { [team]: { [`dota_${pre}guys_tower1_mid`]: { health: towerHp, max_health: 1800 }, [`dota_${pre}guys_fort`]: { health: fortHp, max_health: 4500 } } },
  };
}

// what Dota's top bar shows at clock c (for the test screen): respawn time under dead heroes, and the coin
// icon Dota puts under a hero whose buyback is on cooldown
function topbar(c, plan) {
  const none = () => ({ dead: null, bb: false });
  const ours = [0, 1, 2, 3, 4].map((i) => (i === ME && c >= 420 && c < 452 ? { dead: 452 - c, bb: false } : none()));
  const foe = [0, 1, 2, 3, 4].map((i) => {
    if (i === 0 && c >= 1812 && c < BB_AT) return { dead: 1882 - c, bb: false };
    if (i === 0 && c >= BB_AT && c < BB_AT + 480) return { dead: null, bb: true };
    if (i === 3 && c >= 1813 && c < 1865) return { dead: 1865 - c, bb: false };
    if (i === 1 && c >= 2052 && c < 2100) return { dead: 2100 - c + 12, bb: false };
    return none();
  });
  return { [plan.side]: ours, [plan.foe]: foe };
}
function score(c, plan) {
  const t = Math.max(0, c);
  const ours = Math.floor(t / 70) + (c >= 1813 ? 2 : 0), theirs = Math.floor(t / 95) + (c >= 420 ? 1 : 0);
  return { [plan.side]: ours, [plan.foe]: theirs };
}
// one-off prompts during the test (shown in the in-game window)
function cues(plan) {
  const h = hero(plan.keys[plan.foe][0]);
  return [{ t: BB_AT, id: "testbb", alert: { k: "testBb", v: { who: h ? h.name : "?", n: 1 }, icon: "buyback", ttl: 15 } }];
}
const chapterAt = (c) => { let id = CHAPTERS[0].id; for (const x of CHAPTERS) if (c >= x.t) id = x.id; return id; };

module.exports = { MATCH, ME, MY_TURN, AUTO_PICK, END, ORDER, CHAPTERS, LINEUP, setup, choose, taken, draft, state, topbar, score, cues, chapterAt };
