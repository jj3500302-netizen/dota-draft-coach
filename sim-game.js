// Test helper: pretends to be Dota and posts a fake match to the server.
// Run: node sim-game.js [port=3017] [clock=845] [team=radiant] [matchid=sim-1] [end]
// It fast-forwards from the horn to `clock` (with one death at 7:00, Roshan at 11:40, a tower being hit),
// then ticks once a second. With "end" it plays to 20:00, finishes the match and exits.
const port = +process.argv[2] || 3017, target = +process.argv[3] || 845, team = process.argv[4] || "radiant";
const matchid = process.argv[5] || "sim-1", finish = process.argv[6] === "end";
const post = (body) => fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: JSON.stringify({ auth: { token: "draftcoach-local" }, ...body }) }).catch(() => {});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fountain = team === "radiant" ? [-7000, -6500] : [7000, 6500];
const enemyJungle = team === "radiant" ? [2600, 1800] : [-2600, -1800];
const it = (name, extra = {}) => ({ name: "item_" + name, can_cast: true, cooldown: 0, passive: false, ...extra });
const empty = { name: "empty" };

function state(c, gs = "DOTA_GAMERULES_STATE_GAME_IN_PROGRESS") {
  const dead = c >= 420 && c < 452;
  const dying = c >= 417 && c < 420;              // 3 s of focus fire, stunned for the last 2
  const lowHp = c >= 840 && c < 852;
  const silenced = c >= 846 && c < 850;
  const t = Math.max(0, c);
  // walk out to the lane, later into the enemy jungle
  const pos = c < 0 || dead || (c >= 452 && c < 470) ? fountain : c < 400 ? [-3000, -6200] : c < 420 ? enemyJungle : [-1200, -1500];
  const hp = dead ? 0 : dying ? Math.round(1200 * (420 - c) / 3 * 0.33) : lowHp ? 260 : 1200;
  const slot = [it("power_treads", { passive: false }), it("manta"), c >= 500 ? it("ward_observer") : empty, it("magic_wand"), empty, empty];
  const items = {};
  slot.forEach((x, i) => (items["slot" + i] = x));
  for (let i = 6; i < 9; i++) items["slot" + i] = i === 6 && c >= 480 ? it("mysterious_hat") : empty;
  for (let i = 0; i < 6; i++) items["stash" + i] = i === 0 && c >= 820 ? it("blink") : empty;
  items.teleport0 = c < 420 ? it("tpscroll") : empty;          // lost the TP when dying, never bought another
  items.neutral0 = empty;
  const towerHp = c < 790 ? 1800 : Math.max(200, 1800 - (c - 790) * 40);
  const ev = [];
  if (c >= 700) ev.push({ game_time: 700 + 90, event_type: "roshan_killed", killed_by_team: team === "radiant" ? "dire" : "radiant", killer_player_id: 7 });
  if (c >= 702) ev.push({ game_time: 702 + 90, event_type: "aegis_picked_up", player_id: 7, snatched: false });
  return {
    map: { matchid, game_state: gs, clock_time: c, game_time: c + 90, daytime: Math.floor(t / 300) % 2 === 0, paused: false, win_team: gs === "DOTA_GAMERULES_STATE_POST_GAME" ? team : "none" },
    player: { accountid: undefined, team_name: team, team_slot: 0, gpm: 380 + Math.round(t / 6), xpm: 420 + Math.round(t / 5), gold: c > 700 ? 2400 : 600 + Math.round(t / 2),
      gold_reliable: 300, gold_unreliable: c > 700 ? 820 : 200, gold_from_creep_kills: Math.round(t * 4.2), gold_from_hero_kills: c > 600 ? 900 : 300, gold_from_income: Math.round(t * 1.5), gold_from_shared: 120,
      kills: 2, deaths: c >= 420 ? 1 : 0, assists: 4, last_hits: Math.round(t / 9), denies: 6 },
    hero: { id: 6, level: Math.min(25, 1 + Math.floor(t / 70)), xpos: pos[0], ypos: pos[1], alive: !dead, respawn_seconds: dead ? 452 - c : 0, buyback_cost: 900, buyback_cooldown: 0,
      health: hp, max_health: 1200, health_percent: Math.round(hp / 12), mana: 400, max_mana: 500, mana_percent: 80,
      stunned: c >= 418 && c < 420, silenced, hexed: false, disarmed: false, muted: false, magicimmune: false, smoked: false },
    items, events: ev,
    buildings: { [team]: { [`dota_${team === "radiant" ? "good" : "bad"}guys_tower1_mid`]: { health: towerHp, max_health: 1800 }, [`dota_${team === "radiant" ? "good" : "bad"}guys_fort`]: { health: 4500, max_health: 4500 } } },
  };
}
(async () => {
  await post({ map: { matchid, game_state: "DOTA_GAMERULES_STATE_HERO_SELECTION", clock_time: -60 }, player: { team_name: team, team_slot: 0 }, hero: { id: 0 } });
  await sleep(4000);   // let the server read the draft
  for (let c = -60; c < 0; c += 5) { await post(state(c, "DOTA_GAMERULES_STATE_PRE_GAME")); await sleep(20); }
  // fast-forward; one update per game second around the death so it is caught like the real thing
  for (let c = 0; c < target; c += c >= 410 && c <= 460 ? 1 : 5) { await post(state(c)); await sleep(c >= 410 && c <= 460 ? 25 : 10); }
  if (finish) {
    for (let c = target; c < 1200; c += 10) { await post(state(c)); await sleep(10); }
    await post(state(1200, "DOTA_GAMERULES_STATE_POST_GAME"));
    console.log("match finished");
    return;
  }
  for (let c = target; ; c++) { await post(state(c)); await sleep(1000); }
})();
