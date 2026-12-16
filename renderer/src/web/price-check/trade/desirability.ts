import { ItemCategory, ParsedItem } from "@/parser";
import { ItemFilters, StatFilter } from "../filters/interfaces";
import {
  createTradeRequest,
  requestTradeResultList,
} from "./pathofexile-trade";
import { comparableMods } from "./comparables";
import { spareBudget } from "./price-drivers";

const PREMIUM = 3;
const KEY = 2;
const USEFUL = 1;
const FILLER = 0;
const MAX_LEVEL = 3;
const MIN_COMPARABLES = 5;
const ITEM_LEVEL_SPREAD = 3;

type Test = (f: StatFilter) => boolean;
type Rule = [Test, number];

const ref =
  (re: RegExp): Test =>
  (f) =>
    re.test(f.statRef.replace(/^\+/, ""));
const prop =
  (...ids: string[]): Test =>
  (f) =>
    ids.includes(f.tradeId[0]);
const any =
  (...tests: Test[]): Test =>
  (f) =>
    tests.some((t) => t(f));

const LIFE = ref(
  /^(# total maximum Life|# to maximum Life|#% increased maximum Life)$/i,
);
const RES = ref(
  /^(#% total (to all )?Elemental Resistances?|#% to all Elemental Resistances|#% (total )?to (Fire|Cold|Lightning) Resistance)$/i,
);
const CHAOS = ref(/^#% (total )?to Chaos Resistance$/i);
const ATTR = ref(
  /^# (total )?to (Strength|Dexterity|Intelligence|all Attributes|\w+ and \w+)$/i,
);
const STR = ref(/^# (total )?to Strength$/i);
const DEFENCE = any(
  prop("item.armour", "item.evasion_rating", "item.energy_shield"),
  ref(
    /^#% increased (Armour|Evasion Rating|Energy Shield|Armour and Energy Shield|Armour and Evasion|Evasion and Energy Shield|Armour, Evasion and Energy Shield)$/i,
  ),
);
const FLAT_DEFENCE = ref(
  /^# (total )?(to )?(maximum Energy Shield|Armour|Evasion Rating)$/i,
);
const SPIRIT = ref(/^(# to Spirit|#% increased Spirit)$/i);
const RARITY = ref(/^#% increased Rarity of Items found$/i);
const MANA = ref(/^# (total )?(to )?maximum Mana$/i);
const MOVEMENT = ref(/^#% increased Movement Speed$/i);
const ATTACK_SPEED = any(prop("item.aps"), ref(/^#% increased Attack Speed$/i));
const CAST_SPEED = ref(/^#% increased Cast Speed$/i);
const ATTACK_DAMAGE = ref(/^Adds # to # \w+ Damage to Attacks$/i);
const CRIT = any(
  prop("item.crit"),
  ref(
    /^(#% increased Critical (Hit Chance|Damage Bonus)|#% to Critical Hit Chance)$/i,
  ),
);
const LEVELS = ref(
  /^# to Level of all (Melee|Projectile|Attack|Minion) Skills$/i,
);
const SPELL_LEVELS = ref(/^# to Level of all (\w+ )?Spell Skills$/i);
const SPELL_DAMAGE = ref(/^#% increased Spell Damage$/i);
const PROJECTILE = ref(/^#% increased Projectile Damage$/i);
const ARROWS = ref(/additional Arrows?$/i);
const BLOCK = any(prop("item.block"), ref(/^#% increased Block chance$/i));
const CHARMS = ref(/Charm|Flask/i);
const PHYS_DPS = prop("item.physical_dps");
const ELE_DPS = prop("item.elemental_dps");
const TOTAL_DPS = prop("item.total_dps");
const FILL = ref(
  /Thorns|Stun Threshold|Light Radius|per enemy killed|^# to Accuracy Rating$|reduced .* Duration/i,
);

const ARMOUR_BASE: Rule[] = [
  [LIFE, KEY],
  [DEFENCE, KEY],
  [RES, KEY],
];
const SHIELDS = [
  ItemCategory.Shield,
  ItemCategory.Buckler,
  ItemCategory.TowerShield,
  ItemCategory.Targe,
  ItemCategory.CrestShield,
];
const CASTER = [ItemCategory.Wand, ItemCategory.Staff, ItemCategory.Sceptre];
const MARTIAL = [
  ItemCategory.Bow,
  ItemCategory.Crossbow,
  ItemCategory.Warstaff,
  ItemCategory.Spear,
  ItemCategory.Flail,
  ItemCategory.Claw,
  ItemCategory.Dagger,
  ItemCategory.OneHandedAxe,
  ItemCategory.TwoHandedAxe,
  ItemCategory.OneHandedMace,
  ItemCategory.TwoHandedMace,
  ItemCategory.OneHandedSword,
  ItemCategory.TwoHandedSword,
  ItemCategory.Talisman,
];

const TABLE: Array<[ItemCategory[], Rule[]]> = [
  [
    [ItemCategory.Boots],
    [
      [MOVEMENT, KEY],
      ...ARMOUR_BASE,
      [CHAOS, USEFUL],
      [ATTR, USEFUL],
      [RARITY, USEFUL],
      [FLAT_DEFENCE, USEFUL],
      [MANA, USEFUL],
    ],
  ],
  [
    [ItemCategory.Gloves],
    [
      [ATTACK_SPEED, KEY],
      [ATTACK_DAMAGE, KEY],
      [CRIT, KEY],
      ...ARMOUR_BASE,
      [LEVELS, USEFUL],
      [ATTR, USEFUL],
      [RARITY, USEFUL],
      [CHAOS, USEFUL],
      [FLAT_DEFENCE, USEFUL],
    ],
  ],
  [
    [ItemCategory.Helmet],
    [
      ...ARMOUR_BASE,
      [SPIRIT, KEY],
      [RARITY, USEFUL],
      [MANA, USEFUL],
      [ATTR, USEFUL],
      [CHAOS, USEFUL],
      [FLAT_DEFENCE, USEFUL],
    ],
  ],
  [
    [ItemCategory.BodyArmour],
    [
      ...ARMOUR_BASE,
      [SPIRIT, KEY],
      [ATTR, USEFUL],
      [CHAOS, USEFUL],
      [MANA, USEFUL],
      [FLAT_DEFENCE, USEFUL],
    ],
  ],
  [
    [ItemCategory.Ring],
    [
      [LIFE, KEY],
      [RES, KEY],
      [ATTACK_DAMAGE, KEY],
      [ATTACK_SPEED, KEY],
      [ATTR, USEFUL],
      [RARITY, USEFUL],
      [MANA, USEFUL],
      [CHAOS, USEFUL],
      [CAST_SPEED, USEFUL],
      [SPIRIT, USEFUL],
    ],
  ],
  [
    [ItemCategory.Amulet],
    [
      [any(LEVELS, SPELL_LEVELS), PREMIUM],
      [SPIRIT, PREMIUM],
      [LIFE, KEY],
      [RES, KEY],
      [CRIT, KEY],
      [RARITY, USEFUL],
      [ATTR, USEFUL],
      [MANA, USEFUL],
      [CHAOS, USEFUL],
      [FLAT_DEFENCE, USEFUL],
    ],
  ],
  [
    [ItemCategory.Belt],
    [
      [LIFE, KEY],
      [RES, KEY],
      [STR, USEFUL],
      [ATTR, USEFUL],
      [CHAOS, USEFUL],
      [CHARMS, USEFUL],
      [MANA, USEFUL],
    ],
  ],
  [
    [ItemCategory.Quiver],
    [
      [ARROWS, PREMIUM],
      [PROJECTILE, KEY],
      [ATTACK_SPEED, KEY],
      [CRIT, KEY],
      [LIFE, KEY],
      [ATTACK_DAMAGE, KEY],
      [LEVELS, USEFUL],
      [RES, USEFUL],
    ],
  ],
  [
    SHIELDS,
    [
      [DEFENCE, KEY],
      [LIFE, KEY],
      [RES, KEY],
      [BLOCK, KEY],
      [ATTR, USEFUL],
      [CHAOS, USEFUL],
      [SPIRIT, USEFUL],
      [FLAT_DEFENCE, USEFUL],
    ],
  ],
  [
    [ItemCategory.Focus],
    [
      [SPELL_LEVELS, PREMIUM],
      [DEFENCE, KEY],
      [CAST_SPEED, KEY],
      [SPELL_DAMAGE, KEY],
      [LIFE, USEFUL],
      [RES, USEFUL],
      [MANA, USEFUL],
      [CRIT, USEFUL],
      [FLAT_DEFENCE, USEFUL],
    ],
  ],
  [
    CASTER,
    [
      [any(SPELL_LEVELS, LEVELS), PREMIUM],
      [SPELL_DAMAGE, KEY],
      [CAST_SPEED, KEY],
      [CRIT, KEY],
      [SPIRIT, KEY],
      [MANA, USEFUL],
      [LIFE, USEFUL],
    ],
  ],
  [
    MARTIAL,
    [
      [ARROWS, PREMIUM],
      [PHYS_DPS, KEY],
      [ELE_DPS, KEY],
      [ATTACK_SPEED, KEY],
      [CRIT, KEY],
      [LEVELS, KEY],
      [TOTAL_DPS, USEFUL],
    ],
  ],
];

function rank(item: ParsedItem, filter: StatFilter) {
  const rules = TABLE.find(([classes]) =>
    classes.includes(item.category!),
  )?.[1];
  if (!rules || FILL(filter)) return undefined;
  const index = rules.findIndex(([test]) => test(filter));
  return index < 0 ? undefined : { tier: rules[index][1], index };
}

export function desiredMods(item: ParsedItem, stats: StatFilter[]) {
  return comparableMods(stats)
    .map((filter) => ({ filter, rank: rank(item, filter) }))
    .filter((m) => m.rank && m.rank.tier > FILLER)
    .sort(
      (a, b) =>
        b.rank!.tier - a.rank!.tier ||
        a.rank!.index - b.rank!.index ||
        (b.filter.roll?.goodness ?? 0) - (a.filter.roll?.goodness ?? 0),
    )
    .slice(0, MAX_LEVEL)
    .map((m) => m.filter);
}

export function checkLevel(stats: StatFilter[], top: StatFilter[], k: number) {
  for (const s of comparableMods(stats))
    s.disabled = !top.slice(0, k).includes(s);
}

export async function chooseLevel(
  item: ParsedItem,
  filters: ItemFilters,
  stats: StatFilter[],
  top: StatFilter[],
  stale: () => boolean = () => false,
) {
  const totals = new Map<number, number>();
  const count = async (k: number) => {
    const shown = new Set(comparableMods(stats));
    const body = createTradeRequest(
      filters,
      stats.map((s) =>
        shown.has(s) ? { ...s, disabled: !top.slice(0, k).includes(s) } : s,
      ),
      item,
    );
    const total = (await requestTradeResultList(body, filters.trade.league))
      .total;
    totals.set(k, total);
    return total;
  };

  let level = Math.min(2, top.length);
  if (stale() || !spareBudget(1, 0)) return { level, totals };
  const first = await count(level);
  if (stale()) return { level, totals };
  if (first >= MIN_COMPARABLES && top.length > level && spareBudget(1, 0)) {
    if ((await count(level + 1)) >= MIN_COMPARABLES) level += 1;
  } else if (first < MIN_COMPARABLES && level > 1 && spareBudget(1, 0)) {
    await count(level - 1);
    level -= 1;
  }
  return { level, totals };
}

export function nearItemLevel(
  item: ParsedItem,
  filters: ItemFilters,
  stats: StatFilter[],
) {
  const ilvl = filters.itemLevel;
  if (
    !ilvl ||
    !item.itemLevel ||
    !stats.some((s) => s.tradeId[0] === "item.has_empty_modifier")
  )
    return;
  filters.itemLevel = {
    value: Math.max(1, ilvl.value - ITEM_LEVEL_SPREAD),
    max:
      ilvl.value < item.itemLevel
        ? undefined
        : item.itemLevel + ITEM_LEVEL_SPREAD,
    disabled: false,
  };
}
