import { ParsedItem } from "@/parser";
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
const CLUSTER_SPREAD = 1.35;
const BETTER_BY = 1.5;
const STALE_MS = 24 * 3600_000;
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

export function listingAnnotator(item: ParsedItem, stats: StatFilter[]) {
  const readers = statReaders(comparableMods(stats));
  const searched = [...readers].filter(([s, f]) => !s.disabled && f.own > 0);
  return (raw: FetchResult) => {
    const values = listingMods(raw.item);
    return {
      self: isSelf(item, readers, values, raw.item),
      better: searched.some(
        ([, f]) => f.read(values, raw.item) > f.own * BETTER_BY,
      ),
      listedAt: Date.parse(raw.listing.indexed),
      priceDivines:
        raw.listing.price &&
        priceInDivines(raw.listing.price.currency, raw.listing.price.amount),
    };
  };
}

function perSeller(results: PricingResult[]) {
  const best = new Map<string, PricingResult>();
  for (const r of results) {
    if (!r.priceDivines || r.self) continue;
    const seen = best.get(r.accountName);
    if (!seen || r.priceDivines < seen.priceDivines!)
      best.set(r.accountName, r);
  }
  return [...best.values()].sort((a, b) => a.priceDivines! - b.priceDivines!);
}

export function clusterPrice(results: PricingResult[], now = Date.now()) {
  const close = perSeller(results.filter((r) => !r.better));
  const better = perSeller(results.filter((r) => r.better));
  let pick: PricingResult | undefined = close[Math.min(1, close.length - 1)];
  let skipped = 0;
  for (let i = 0; i + 2 < close.length; i++) {
    if (close[i + 2].priceDivines! <= close[i].priceDivines! * CLUSTER_SPREAD) {
      pick = close[i + 1];
      skipped = i;
      break;
    }
  }
  let cap: "stale" | "better" | undefined;
  for (const [kind, r] of [
    ["stale", close.find((r) => now - r.listedAt! >= STALE_MS)],
    ["better", better[0]],
  ] as const) {
    if (r && (!pick || r.priceDivines! < pick.priceDivines!)) {
      pick = r;
      cap = kind;
    }
  }
  if (!pick) return undefined;
  return {
    price: pick.priceDivines!,
    id: pick.id,
    listedAt: pick.listedAt,
    sellers: close.length,
    better: better.length,
    skipped,
    cap,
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
