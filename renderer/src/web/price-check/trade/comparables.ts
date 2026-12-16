import { ItemRarity, ParsedItem } from "@/parser";
import { ItemFilters, StatFilter } from "../filters/interfaces";
import {
  createTradeRequest,
  FetchResult,
  PricingResult,
  requestFetchResults,
  requestTradeResultList,
} from "./pathofexile-trade";
import { RATE_LIMIT_RULES } from "./common";
import { RateLimiter } from "./RateLimiter";
import {
  classKey,
  listingMods,
  poolListings,
  priceInDivines,
  toFeature,
} from "./price-drivers";

const ROUND_FETCH = 20;
const MAX_ROUNDS = 3;
const PRIOR = 2;
const LIST_QUANTILE_FROM = 8;
const EXACT_FETCH = 10;
const FLOOR_OF = 3;
const MAX_SLACK = 3;

export interface ComparableResult {
  groups: ComparableGroup[];
  closest?: { have: number; of: number; floor: number; seen: number };
}

export interface ComparableGroup {
  dropped?: StatFilter;
  seen: number;
  floor?: number;
  above?: number;
  total?: number;
  estimated?: boolean;
}

interface Report {
  status: (text: string) => void;
  cancelled: () => boolean;
}

export function modLabel(s: StatFilter) {
  if (!s.roll) return s.text;
  return s.text.split("#").length > 2
    ? `${s.text} (${s.roll.value})`
    : s.text.replace("#", String(s.roll.value));
}

export function comparableMods(stats: StatFilter[]) {
  return stats
    .filter(
      (s) =>
        !s.hidden && !s.option && s.tradeId[0] !== "item.has_empty_modifier",
    )
    .map((s, i) => ({ s, i }))
    .sort(
      (a, b) =>
        (b.s.priceImpact?.effect ?? -Infinity) -
          (a.s.priceImpact?.effect ?? -Infinity) || a.i - b.i,
    )
    .map(({ s }) => s);
}

export function nearMatch(
  item: ParsedItem,
  stats: StatFilter[],
  scope: "all" | "checked",
) {
  if (item.rarity !== ItemRarity.Rare && item.rarity !== ItemRarity.Magic) {
    return undefined;
  }
  const everything = statReaders(comparableMods(stats));
  const checked = [...everything.keys()].filter((s) => !s.disabled);
  const readers =
    scope === "all"
      ? everything
      : new Map([...everything].filter(([s]) => !s.disabled));
  const top = strongest(readers);
  const mods = [...readers.keys()].filter((s) => readers.size < 3 || s !== top);
  const build = (filters: ItemFilters, counted: StatFilter[]) => {
    const body = createTradeRequest(
      filters,
      stats.map((s) =>
        scope === "all" && readers.has(s) ? { ...s, disabled: false } : s,
      ),
      item,
    );
    allButOne(body, counted);
    return body;
  };
  return {
    mods,
    required: mods.includes(top!) ? undefined : top,
    thin: checked.length < Math.max(2, Math.ceil(everything.size / 2)),
    request: (filters: ItemFilters) => build(filters, mods),
    exactRequest: (filters: ItemFilters) => build(filters, []),
    annotate: (raw: FetchResult) => {
      const values = listingMods(raw.item);
      const missing = mods.filter(
        (s) => !meets(s, readers.get(s)!.read(values, raw.item)),
      );
      const short = missing[0] && readers.get(missing[0])!;
      return {
        nearMatch: {
          self: isSelf(item, everything, values, raw.item),
          exact: !missing.length,
          missing: missing[0],
          shortfall:
            short &&
            1 -
              Math.min(
                1,
                Math.max(0, short.read(values, raw.item) / short.own),
              ),
        },
        priceDivines:
          raw.listing.price &&
          priceInDivines(raw.listing.price.currency, raw.listing.price.amount),
      };
    },
  };
}

function isSelf(
  item: ParsedItem,
  readers: Map<StatFilter, { own: number; read: FeatureRead }>,
  values: Map<string, number>,
  listing: FetchResult["item"],
) {
  return (
    listing.baseType === item.info.refName &&
    listing.ilvl === item.itemLevel &&
    [...readers].every(
      ([, f]) =>
        Math.abs(f.read(values, listing) - f.own) <=
        Math.max(0.5, Math.abs(f.own) * 0.01),
    )
  );
}

type FeatureRead = NonNullable<ReturnType<typeof toFeature>>["read"];

function statReaders(mods: StatFilter[]) {
  return new Map(
    mods
      .filter(
        (s) => s.tradeId.length === 1 && !s.tradeId[0].startsWith("item."),
      )
      .map((s) => [s, toFeature(s)] as const)
      .filter(
        (m): m is readonly [StatFilter, NonNullable<(typeof m)[1]>] =>
          m[1] != null,
      ),
  );
}

function allButOne(body: TradeRequest, mods: StatFilter[]) {
  allBut(body, mods, 1);
}

function allBut(body: TradeRequest, mods: StatFilter[], slack: number) {
  if (mods.length < 2) return;
  const ids = new Set(mods.map((s) => s.tradeId[0]));
  const and = body.query.stats[0];
  const counted = and.filters.filter((f) => !f.disabled && ids.has(f.id));
  and.filters = and.filters.filter((f) => !counted.includes(f));
  body.query.stats.push({
    type: "count",
    value: { min: Math.max(1, counted.length - slack) },
    filters: counted,
  });
}

export async function analyzeComparables(
  item: ParsedItem,
  filters: ItemFilters,
  stats: StatFilter[],
  report: Report,
): Promise<ComparableResult> {
  const readers = statReaders(comparableMods(stats));
  const top = strongest(readers);
  let open = [...readers.keys()].filter((s) => readers.size < 3 || s !== top);
  const request = (counted: StatFilter[], slack = 1) => {
    const body = createTradeRequest(
      filters,
      stats.map((s) => (readers.has(s) ? { ...s, disabled: false } : s)),
      item,
    );
    allBut(body, counted, slack);
    return body;
  };
  const fewer = new Map<number, Map<string, number>>();
  let slack = 1;
  const key = classKey(item, filters);

  const found = new Map<StatFilter | undefined, Map<string, number>>(
    [undefined, ...readers.keys()].map((s) => [s, new Map()]),
  );
  const above = new Map<StatFilter, number>();
  let total: number | undefined;
  for (let round = 0; round < MAX_ROUNDS && open.length >= 2; round++) {
    const { search, prices } = await cheapest(
      request(open, slack),
      filters,
      report,
      ROUND_FETCH,
    );
    const seen = new Map<StatFilter | undefined, number>();
    let others = 0;
    for (const { listing, price } of prices) {
      const values = listingMods(listing.item);
      if (isSelf(item, readers, values, listing.item)) continue;
      others++;
      const missing = open.filter(
        (s) => !meets(s, readers.get(s)!.read(values, listing.item)),
      );
      if (missing.length > 1) {
        const group = fewer.get(missing.length) ?? new Map<string, number>();
        fewer.set(missing.length, group.set(listing.id, price));
        continue;
      }
      found.get(missing[0])!.set(listing.id, price);
      seen.set(missing[0], (seen.get(missing[0]) ?? 0) + 1);
    }
    if (!others && slack < MAX_SLACK && open.length - slack > 1) {
      slack++;
      report.status(`No near matches, trying all but ${slack} of your mods…`);
      continue;
    }
    const sawAll = prices.length >= search.total;
    if (sawAll) {
      poolListings(
        key,
        search.id,
        prices.map((p) => p.listing),
      );
    }
    const ceiling = Math.max(0, ...prices.map((p) => p.price));
    const unresolved = open.filter((s) => !seen.get(s));
    for (const s of unresolved) {
      if (!sawAll && prices.length) above.set(s, ceiling);
    }
    const crowder = open.reduce((a, b) =>
      (seen.get(b) ?? 0) > (seen.get(a) ?? 0) ? b : a,
    );
    if (
      sawAll ||
      !unresolved.some((s) => modelBeta(s) == null) ||
      (seen.get(crowder) ?? 0) <= (seen.get(undefined) ?? 0)
    ) {
      break;
    }
    open = open.filter((s) => s !== crowder);
    report.status(`Requiring ${modLabel(crowder)}, searching again…`);
  }
  if (!found.get(undefined)!.size && !report.cancelled()) {
    report.status("Searching listings with every mod…");
    const exact = await cheapest(request([]), filters, report, EXACT_FETCH);
    total = exact.search.total;
    for (const { listing, price } of exact.prices) {
      if (isSelf(item, readers, listingMods(listing.item), listing.item)) {
        continue;
      }
      found.get(undefined)!.set(listing.id, price);
    }
    if (exact.prices.length >= exact.search.total) {
      poolListings(
        key,
        exact.search.id,
        exact.prices.map((p) => p.listing),
      );
    }
  }

  const base = floorOf([...found.get(undefined)!.values()]);
  const nearest = Math.min(...fewer.keys());
  const closest =
    [...found.values()].every((g) => !g.size) && fewer.size
      ? {
          have: readers.size - nearest,
          of: readers.size,
          floor: floorOf([...fewer.get(nearest)!.values()])!,
          seen: fewer.get(nearest)!.size,
        }
      : undefined;
  const groups = [...found].map(([dropped, byId]) => {
    const prices = [...byId.values()];
    const observed = floorOf(prices);
    const beta = dropped && modelBeta(dropped);
    const model = base && beta != null ? base * Math.exp(-beta) : undefined;
    const floor =
      model == null || observed == null
        ? (observed ?? model)
        : Math.exp(
            (prices.length * Math.log(observed) + PRIOR * Math.log(model)) /
              (prices.length + PRIOR),
          );
    return {
      dropped,
      seen: prices.length,
      floor,
      estimated: observed == null && model != null,
      above: floor == null && dropped ? above.get(dropped) : undefined,
      total: dropped ? undefined : total,
    };
  });
  return { groups, closest };
}

function strongest(readers: Map<StatFilter, unknown>) {
  return [...readers.keys()]
    .filter((s) => s.priceImpact?.strong)
    .sort((a, b) => b.priceImpact!.effect - a.priceImpact!.effect)[0];
}

function modelBeta(s: StatFilter) {
  return s.priceImpact?.strong && s.priceImpact.effect > 0
    ? Math.log1p(s.priceImpact.effect)
    : undefined;
}

type TradeRequest = ReturnType<typeof createTradeRequest>;

async function cheapest(
  body: TradeRequest,
  filters: ItemFilters,
  report: Report,
  count: number,
) {
  await waitForRoom(report);
  if (report.cancelled()) throw new Error("Analysis cancelled");
  const search = await requestTradeResultList(body, filters.trade.league);
  const ids = search.result.slice(0, count);
  const listings: FetchResult[] = [];
  for (let i = 0; i < ids.length; i += 10) {
    if (report.cancelled()) break;
    report.status(`Fetching cheapest ${i + 10}…`);
    await waitForRoom(report);
    if (report.cancelled()) break;
    listings.push(
      ...(await requestFetchResults(search.id, ids.slice(i, i + 10))),
    );
  }
  const prices = listings
    .map((listing) => ({
      listing,
      price:
        listing.listing.price &&
        priceInDivines(
          listing.listing.price.currency,
          listing.listing.price.amount,
        ),
    }))
    .filter((p): p is { listing: FetchResult; price: number } => !!p.price);
  return { search, prices };
}

export function floorOf(prices: number[]) {
  const sorted = [...prices].sort((a, b) => a - b).slice(0, FLOOR_OF);
  return sorted.length ? sorted[(sorted.length - 1) >> 1] : undefined;
}

function meets(s: StatFilter, value: number) {
  if (!value) return false;
  const min = s.roll?.min;
  const max = s.roll?.max;
  return (
    (typeof min !== "number" || value >= min) &&
    (typeof max !== "number" || value <= max)
  );
}

async function waitForRoom(report: Report) {
  for (;;) {
    const ms = Math.max(
      RateLimiter.estimateTime(
        1 + reserve(RATE_LIMIT_RULES.SEARCH, 1),
        RATE_LIMIT_RULES.SEARCH,
      ),
      RateLimiter.estimateTime(
        1 + reserve(RATE_LIMIT_RULES.FETCH, 2),
        RATE_LIMIT_RULES.FETCH,
      ),
    );
    if (!ms || report.cancelled()) return;
    report.status(`Waiting for rate limit, ~${Math.ceil(ms / 1000)} s`);
    await new Promise((resolve) => setTimeout(resolve, ms + 50));
  }
}

function reserve(limiters: Set<RateLimiter>, count: number) {
  return [...limiters].some((rl) => rl.window >= 60) ? count : 0;
}

const MIN_FOR_BOUND = 2;

export function summarizeListing(results: PricingResult[], mods: StatFilter[]) {
  const annotated = results.filter((r) => r.nearMatch);
  const cheapest = new Map<string, PricingResult>();
  for (const r of annotated) {
    if (!r.priceDivines || r.nearMatch!.self) continue;
    const key = `${r.accountName}|${r.nearMatch!.exact ? "" : r.nearMatch!.missing?.statRef}`;
    const seen = cheapest.get(key);
    if (!seen || r.priceDivines < seen.priceDivines!) cheapest.set(key, r);
  }
  const priced = [...cheapest.values()];
  if (
    !priced.length ||
    priced.length * 2 < new Set(annotated.map((r) => r.accountName)).size
  ) {
    return undefined;
  }
  const candidates = new Map<string, { value: number; exact: boolean }>();
  for (const r of priced) {
    const beta = r.nearMatch!.missing && modelBeta(r.nearMatch!.missing);
    const value = r.nearMatch!.exact
      ? r.priceDivines!
      : beta != null && r.nearMatch!.shortfall != null
        ? r.priceDivines! * Math.exp(beta * r.nearMatch!.shortfall)
        : undefined;
    const seen = candidates.get(r.accountName);
    if (value != null && (!seen || value < seen.value)) {
      candidates.set(r.accountName, { value, exact: r.nearMatch!.exact });
    }
  }
  const ranked = [...candidates.values()].sort((a, b) => a.value - b.value);
  const listAt = ranked.length
    ? ranked[
        ranked.length >= LIST_QUANTILE_FROM
          ? Math.floor(ranked.length * 0.25)
          : Math.min(1, ranked.length - 1)
      ].value
    : undefined;
  const groups = mods
    .map((mod) => {
      const prices = priced
        .filter((r) => r.nearMatch!.missing === mod)
        .map((r) => r.priceDivines!);
      return { mod, count: prices.length, floor: floorOf(prices) };
    })
    .sort((a, b) => (a.floor ?? Infinity) - (b.floor ?? Infinity));
  const bounds = groups
    .filter((g) => g.count >= MIN_FOR_BOUND)
    .map((g) => g.floor!);
  return {
    listAt,
    exactCount: ranked.filter((c) => c.exact).length,
    adjustedCount: ranked.filter((c) => !c.exact).length,
    lower: bounds.length ? Math.max(...bounds) : undefined,
    groups,
  };
}
