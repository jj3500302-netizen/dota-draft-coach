// Names and costs from OpenDota's constants (cached a week): items, abilities, talents.
const od = require("./od");
const WEEK = 7 * 864e5;

let ITEMS = null;
async function items() {
  if (!ITEMS) {
    const c = await od.get("/constants/items", { ttl: WEEK });
    ITEMS = { byKey: c || {}, byId: {} };
    for (const [key, v] of Object.entries(ITEMS.byKey)) ITEMS.byId[v.id] = key;
  }
  return ITEMS;
}

// the "real" items a player buys (no consumables, components or cheap stuff), first time each, in order
const SKIP_ITEMS = /^(tpscroll|ward_|dust|smoke|clarity|flask|tango|enchanted_mango|faerie_fire|blood_grenade|recipe_|tome|famango|cheese|aegis|refresher_shard|branches|gauntlets|slippers|mantle|circlet|magic_stick|wind_lace|boots|ring_of_protection|quelling_blade|sobi_mask|orb_of_venom|blight_stone|crown|belt_of_strength|band_of_elvenskin|robe|blades_of_attack|chainmail|gloves|cloak|staff_of_wizardry|ogre_axe|blade_of_alacrity|point_booster|broadsword|claymore|javelin|mithril_hammer|platemail|talisman|hyperstone|ultimate_orb|demon_edge|eagle|reaver|mystic_staff|relic|energy_booster|vitality_booster|void_stone|ring_of_regen|ring_of_health|lifesteal|ghost|shadow_amulet|fluffy_hat|cornucopia)/;
function firstBuys(p) {
  const seen = new Set(), out = [];
  for (const b of p.purchase_log || []) {
    const key = b.key;
    if (seen.has(key) || SKIP_ITEMS.test(key) || b.time < 0) continue;
    const c = ITEMS && ITEMS.byKey[key];
    if (ITEMS && (!c || (c.cost || 0) < 1000)) continue;
    seen.add(key); out.push({ key, time: b.time });
  }
  return out;
}
const isMajor = (key) => !SKIP_ITEMS.test(key) && !!(ITEMS && ITEMS.byKey[key] && (ITEMS.byKey[key].cost || 0) >= 1000);

// ability id -> {key, name, talent}
let ABIL = null;
async function abilities() {
  if (!ABIL) {
    const [ids, ab, heroAb] = await Promise.all([od.get("/constants/ability_ids", { ttl: WEEK }), od.get("/constants/abilities", { ttl: WEEK }), od.get("/constants/hero_abilities", { ttl: WEEK })]);
    ABIL = { ids: ids || {}, ab: ab || {}, hero: heroAb || {} };
  }
  return ABIL;
}
function ability(id) {
  if (!ABIL) return null;
  const key = ABIL.ids[id];
  if (!key) return null;
  return { key, name: (ABIL.ab[key] && ABIL.ab[key].dname) || key.replace(/_/g, " "), talent: /^special_bonus/.test(key) };
}
// talents of a hero by tier: [[left, right] at 10, ..., at 25] (ability keys)
function talentsOf(heroKey) {
  const h = ABIL && ABIL.hero["npc_dota_hero_" + heroKey];
  if (!h || !h.talents) return null;
  const tiers = [[], [], [], []];
  for (const t of h.talents) if (t.level >= 1 && t.level <= 4) tiers[t.level - 1].push(t.name);
  return tiers;
}
const abilityName = (key) => (ABIL && ABIL.ab[key] && ABIL.ab[key].dname) || key;

module.exports = { items, firstBuys, isMajor, ITEMS: () => ITEMS, abilities, ability, talentsOf, abilityName };
