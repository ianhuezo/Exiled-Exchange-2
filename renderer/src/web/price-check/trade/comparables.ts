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
import { listingMods, priceInDivines, toFeature } from "./price-drivers";

const ROUND_FETCH = 20;
const MAX_ROUNDS = 3;
const EXACT_FETCH = 10;
const FLOOR_OF = 3;

export interface ComparableGroup {
  dropped?: StatFilter;
  seen: number;
  floor?: number;
  above?: number;
  total?: number;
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

export function nearMatch(item: ParsedItem, stats: StatFilter[]) {
  if (item.rarity !== ItemRarity.Rare && item.rarity !== ItemRarity.Magic) {
    return undefined;
  }
  const readers = statReaders(stats.filter((s) => !s.disabled && !s.option));
  const top = [...readers.keys()]
    .filter((s) => s.priceImpact?.strong)
    .sort((a, b) => b.priceImpact!.effect - a.priceImpact!.effect)[0];
  const mods = [...readers.keys()].filter((s) => readers.size < 3 || s !== top);
  return {
    mods,
    required: mods.includes(top!) ? undefined : top,
    transform: (body: TradeRequest) => allButOne(body, mods),
    annotate: (raw: FetchResult) => {
      const values = listingMods(raw.item);
      const missing = mods.filter(
        (s) => !meets(s, readers.get(s)!(values, raw.item)),
      );
      return {
        nearMatch: { exact: !missing.length, missing: missing[0] },
        priceDivines:
          raw.listing.price &&
          priceInDivines(raw.listing.price.currency, raw.listing.price.amount),
      };
    },
  };
}

function statReaders(mods: StatFilter[]) {
  return new Map(
    mods
      .filter(
        (s) => s.tradeId.length === 1 && !s.tradeId[0].startsWith("item."),
      )
      .map((s) => [s, toFeature(s)?.read] as const)
      .filter(
        (m): m is readonly [StatFilter, NonNullable<(typeof m)[1]>] =>
          m[1] != null,
      ),
  );
}

function allButOne(body: TradeRequest, mods: StatFilter[]) {
  if (mods.length < 2) return;
  const ids = new Set(mods.map((s) => s.tradeId[0]));
  const and = body.query.stats[0];
  const counted = and.filters.filter((f) => !f.disabled && ids.has(f.id));
  and.filters = and.filters.filter((f) => !counted.includes(f));
  body.query.stats.push({
    type: "count",
    value: { min: counted.length - 1 },
    filters: counted,
  });
}

export async function analyzeComparables(
  item: ParsedItem,
  filters: ItemFilters,
  stats: StatFilter[],
  report: Report,
): Promise<ComparableGroup[]> {
  const mods = comparableMods(stats);
  const readers = statReaders(mods);
  const request = (open: StatFilter[]) => {
    const body = createTradeRequest(
      filters,
      stats.map((s) => (readers.has(s) ? { ...s, disabled: false } : s)),
      item,
    );
    allButOne(body, open);
    return body;
  };

  const found = new Map<StatFilter | undefined, Map<string, number>>(
    [undefined, ...readers.keys()].map((s) => [s, new Map()]),
  );
  const above = new Map<StatFilter, number>();
  let open = [...readers.keys()];
  for (let round = 0; round < MAX_ROUNDS && open.length >= 2; round++) {
    if (report.cancelled()) return [];
    const { search, prices } = await cheapest(
      request(open),
      filters,
      report,
      ROUND_FETCH,
    );
    const seen = new Map<StatFilter | undefined, number>();
    for (const { listing, price } of prices) {
      const values = listingMods(listing.item);
      const missing = open.filter(
        (s) => !meets(s, readers.get(s)!(values, listing.item)),
      );
      if (missing.length > 1) continue;
      found.get(missing[0])!.set(listing.id, price);
      seen.set(missing[0], (seen.get(missing[0]) ?? 0) + 1);
    }
    const ceiling = Math.max(0, ...prices.map((p) => p.price));
    const sawAll = prices.length >= search.total;
    const starving = open.filter((s) => !seen.get(s));
    for (const s of starving) {
      if (!sawAll) above.set(s, Math.max(above.get(s) ?? 0, ceiling));
    }
    const crowder = open.reduce((a, b) =>
      (seen.get(b) ?? 0) > (seen.get(a) ?? 0) ? b : a,
    );
    if (
      sawAll ||
      !starving.length ||
      (seen.get(crowder) ?? 0) <= (seen.get(undefined) ?? 0)
    ) {
      break;
    }
    open = open.filter((s) => s !== crowder);
    report.status(`Requiring ${modLabel(crowder)}, searching again…`);
  }

  const groups: ComparableGroup[] = [...found].map(([dropped, byId]) => {
    const prices = [...byId.values()];
    return {
      dropped,
      seen: prices.length,
      floor: floorOf(prices),
      above: prices.length || !dropped ? undefined : above.get(dropped),
    };
  });

  const all = groups[0];
  if (!all.seen && !report.cancelled()) {
    report.status("Searching listings with every mod…");
    const exact = await cheapest(request([]), filters, report, EXACT_FETCH);
    all.total = exact.search.total;
    all.seen = exact.prices.length;
    all.floor = floorOf(exact.prices.map((p) => p.price));
  }
  return groups;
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
    if (!r.priceDivines) continue;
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
  const exact = priced
    .filter((r) => r.nearMatch!.exact)
    .map((r) => r.priceDivines!);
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
    listAt: floorOf(exact),
    exactCount: exact.length,
    lower: bounds.length ? Math.max(...bounds) : undefined,
    groups,
  };
}
