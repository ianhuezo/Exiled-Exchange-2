import { ItemRarity, ParsedItem } from "@/parser";
import { resolveFirstStatRef } from "@/assets/data";
import { usePoeninja } from "@/web/background/Prices";
import { FilterTag, ItemFilters, StatFilter } from "../filters/interfaces";
import { pseudoComponents } from "../filters/pseudo";
import { getCurrencyDetailsId } from "../trends/getDetailsId";
import {
  createTradeRequest,
  FetchResult,
  FetchResultExtended,
  requestFetchResults,
  requestTradeResultList,
} from "./pathofexile-trade";
import { RATE_LIMIT_RULES } from "./common";
import { RateLimiter } from "./RateLimiter";

const SAMPLE_SIZE = { full: 100, reduced: 40 };
const USER_SAFETY = 0.95;
const COLD_START_SHARE = 0.8;
const USER_WATCH_MS = 30 * 60 * 1000;
const IMPORTED_BATCH = 3;
const IMPORT_SPREAD_MS = 50;
const OWN_HISTORY_MS = 6 * 60 * 60 * 1000;
const SAMPLE_FRESH_MS = 60 * 60 * 1000;
const SAMPLE_STALE_MS = 6 * 60 * 60 * 1000;
const SEARCH_RESERVE = 1;
const FETCH_RESERVE = 2;
const MIN_SAMPLES = 15;
const MIN_LOG_EFFECT = Math.log(1.15);
const RIDGE = 0.05;
const YIELD_EVERY = 10;
const TAU = 0.25;
const FLOOR_TAU = 0.5;
const FLOOR_SHARE = 0.2;
const SAMPLE_GROUP = "sample";
const MIN_GROUP = 3;
const MAX_GROUPS = 16;
const POOL_MS = 6 * 60 * 60 * 1000;
const POOL_MAX = 400;
const RECENCY_HALF_LIFE_MS = 1 * 60 * 60 * 1000;
const SUMMED_DOMAINS = /^(explicit|implicit|enchant|rune|mutated)\./;

const PROPERTY_KEYS: Record<string, keyof FetchResultExtended> = {
  "item.armour": "ar",
  "item.evasion_rating": "ev",
  "item.energy_shield": "es",
  "item.total_dps": "dps",
  "item.physical_dps": "pdps",
  "item.elemental_dps": "edps",
};

type Listing = FetchResult["item"];

interface Feature {
  filter: StatFilter;
  own: number;
  read: (mods: Map<string, number>, listing: Listing) => number;
}

export interface PriceDriver {
  filter: StatFilter;
  effect: number;
  strong: boolean;
}

export async function findPriceDrivers(
  item: ParsedItem,
  filters: ItemFilters,
  stats: StatFilter[],
  stale: () => boolean = () => false,
): Promise<PriceDriver[]> {
  const features = stats
    .filter((s) => s.tag !== FilterTag.Implicit)
    .map(toFeature)
    .filter((f) => f != null);
  if (!features.length) return [];

  const key = classKey(item, filters);
  const sample = await classSample(item, filters, stats);
  poolListings(key, SAMPLE_GROUP, sample.listings, sample.at);
  if (stale()) return [];

  const now = Date.now();
  const rows = [...(pools.get(key)?.values() ?? [])]
    .map((entry) => {
      const { item: listing, listing: info } = entry.listing;
      const value =
        info.price && priceInDivines(info.price.currency, info.price.amount);
      return value ? { entry, listing, value } : undefined;
    })
    .filter((r) => r != null);
  const sizes = new Map<string, number>();
  for (const { entry } of rows) {
    sizes.set(entry.group, (sizes.get(entry.group) ?? 0) + 1);
  }
  const groups = [...sizes]
    .filter(([group, n]) => group === SAMPLE_GROUP || n >= MIN_GROUP)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_GROUPS)
    .map(([group]) => group);
  const baseline = groups.includes(SAMPLE_GROUP) ? SAMPLE_GROUP : groups[0];
  const dummies = groups.filter((g) => g !== baseline);

  const X: number[][] = [];
  const y: number[] = [];
  const recency: number[] = [];
  for (const { entry, listing, value } of rows) {
    if (!groups.includes(entry.group)) continue;
    const mods = listingMods(listing);
    X.push([
      ...features.map((f) =>
        Math.min(3, Math.max(0, f.read(mods, listing) / f.own)),
      ),
      ...dummies.map((g) => (g === entry.group ? 1 : 0)),
    ]);
    y.push(Math.log(value));
    recency.push(0.5 ** ((now - entry.at) / RECENCY_HALF_LIFE_MS));
  }
  if (y.length < MIN_SAMPLES) return [];

  const floor = Math.min(...y);
  const onFloor = y.filter((v) => v < floor + Math.log(1.05)).length;
  const fit = await quantileRidge(
    X,
    y,
    onFloor > y.length * FLOOR_SHARE ? FLOOR_TAU : TAU,
    recency,
  );
  const se = standardErrors(X, y, fit, recency);
  return features
    .map((f, j) => ({
      filter: f.filter,
      effect: Math.exp(fit.beta[j]) - 1,
      strong: fit.beta[j] >= MIN_LOG_EFFECT && fit.beta[j] >= 2 * se[j],
    }))
    .sort((a, b) => b.effect - a.effect);
}

const pools = new Map<
  string,
  Map<string, { at: number; group: string; listing: FetchResult }>
>();

export function classKey(item: ParsedItem, filters: ItemFilters) {
  return `${filters.trade.league}|${item.category ?? item.info.refName}|${item.rarity}`;
}

export function poolListings(
  key: string,
  group: string,
  listings: FetchResult[],
  at = Date.now(),
) {
  const now = Date.now();
  const pool = pools.get(key) ?? new Map();
  for (const [id, entry] of pool) {
    if (now - entry.at > POOL_MS) pool.delete(id);
  }
  for (const listing of listings) {
    const seen = pool.get(listing.id);
    if (seen && seen.at >= at) continue;
    pool.delete(listing.id);
    pool.set(listing.id, { at, group, listing });
  }
  while (pool.size > POOL_MAX) pool.delete(pool.keys().next().value!);
  pools.set(key, pool);
}

const samples = new Map<
  string,
  { at: number; listings: Promise<FetchResult[]> }
>();

async function classSample(
  item: ParsedItem,
  filters: ItemFilters,
  stats: StatFilter[],
): Promise<{ at: number; listings: FetchResult[] }> {
  const entry = sampleEntry(item, filters, stats);
  return entry
    ? { at: entry.at, listings: await entry.listings }
    : { at: 0, listings: [] };
}

function sampleEntry(
  item: ParsedItem,
  filters: ItemFilters,
  stats: StatFilter[],
) {
  const body = createTradeRequest(
    filters,
    stats.map((s) => ({ ...s, disabled: true })),
    item,
  );
  const { type_filters: typeFilters, trade_filters: tradeFilters } =
    body.query.filters;
  const category = typeFilters?.filters.category?.option;
  if (!category && !body.query.type) return undefined;
  delete body.query.name;
  if (category) delete body.query.type;
  body.query.stats = [];
  body.query.filters = {
    type_filters: {
      filters: {
        ...typeFilters?.filters,
        rarity: { option: item.rarity === ItemRarity.Magic ? "magic" : "rare" },
      },
    },
    misc_filters: body.query.filters.misc_filters,
    trade_filters: tradeFilters && {
      filters: { collapse: tradeFilters.filters.collapse },
    },
  };
  body.sort = { indexed: "desc" };

  const key = JSON.stringify([filters.trade.league, body]);
  const cached = samples.get(key);
  const age = cached ? Date.now() - cached.at : Infinity;
  if (cached && age < SAMPLE_FRESH_MS) return cached;

  const size = sampleSize();
  if (
    !size ||
    !fits(RATE_LIMIT_RULES.SEARCH, spent.search, 1, SEARCH_RESERVE)
  ) {
    return cached && age < SAMPLE_STALE_MS ? cached : undefined;
  }

  const listings = (async () => {
    const search = await requestTradeResultList(body, filters.trade.league);
    recordSpend(1, 0);
    const ids = search.result.slice(0, size);
    const fetched: FetchResult[] = [];
    for (let i = 0; i < ids.length; i += 10) {
      while (
        RateLimiter.estimateTime(1 + 2 * FETCH_RESERVE, RATE_LIMIT_RULES.FETCH)
      ) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      fetched.push(
        ...(await requestFetchResults(search.id, ids.slice(i, i + 10))),
      );
      recordSpend(0, 1);
    }
    return fetched;
  })();
  for (const [k, v] of samples) {
    if (Date.now() - v.at > SAMPLE_STALE_MS) samples.delete(k);
  }
  const entry = { at: Date.now(), listings };
  samples.set(key, entry);
  listings.catch(() => {
    if (samples.get(key) !== entry) return;
    if (cached) samples.set(key, cached);
    else samples.delete(key);
  });
  return entry;
}

const spent = { search: [] as number[], fetch: [] as number[] };

function recordSpend(searches: number, fetches: number) {
  const now = Date.now();
  const recent = (times: number[]) =>
    times.filter((t) => t > now - OWN_HISTORY_MS);
  spent.search = [
    ...recent(spent.search),
    ...Array<number>(searches).fill(now),
  ];
  spent.fetch = [...recent(spent.fetch), ...Array<number>(fetches).fill(now)];
}

export function spareBudget(searches: number, fetches: number) {
  return (
    fits(RATE_LIMIT_RULES.SEARCH, spent.search, searches, SEARCH_RESERVE) &&
    fits(RATE_LIMIT_RULES.FETCH, spent.fetch, fetches, FETCH_RESERVE)
  );
}

function sampleSize() {
  for (const size of [SAMPLE_SIZE.full, SAMPLE_SIZE.reduced]) {
    if (fits(RATE_LIMIT_RULES.FETCH, spent.fetch, size / 10, FETCH_RESERVE)) {
      return size;
    }
  }
  return 0;
}

function fits(
  limiters: Set<RateLimiter>,
  ours: number[],
  cost: number,
  reserve: number,
) {
  const long = [...limiters].filter((rl) => rl.window >= 60);
  if (!long.length) return false;
  if (RateLimiter.estimateTime(cost + reserve, limiters) > 0) return false;

  const now = Date.now();
  const longest = long.reduce((a, b) => (a.window > b.window ? a : b));
  const all = longest.stack.map((h) => h.borrowedAt).sort((a, b) => a - b);
  const batch = all.filter((t) => t - all[0] <= IMPORT_SPREAD_MS).length;
  const live =
    batch >= IMPORTED_BATCH
      ? all.filter((t) => t - all[0] > IMPORT_SPREAD_MS)
      : all;
  const users = (times: number[], from: number, to: number) =>
    countIn(times, from, to) - countIn(ours, from, to);
  const coldStart = !all.length || now - all[0] < USER_WATCH_MS;

  return long.every((rl) => {
    const window = rl.window * 1000;
    let need: number;
    if (window <= USER_WATCH_MS) {
      need = users(live, now - window, now);
      for (const t of live) {
        if (t > now - USER_WATCH_MS) {
          need = Math.max(need, users(live, t - window, t));
        }
      }
    } else {
      const rate = users(live, now - USER_WATCH_MS, now) / USER_WATCH_MS;
      need = Math.max(users(all, now - window, now), rate * window);
    }
    if (coldStart) need = Math.max(need, rl.max * COLD_START_SHARE);
    return (
      need + countIn(ours, now - window, now) + cost <= rl.max * USER_SAFETY
    );
  });
}

function countIn(sorted: number[], from: number, to: number) {
  return lowerBound(sorted, to + 1) - lowerBound(sorted, from + 1);
}

function lowerBound(sorted: number[], value: number) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function toFeature(filter: StatFilter): Feature | undefined {
  const own = filter.roll?.value ?? 1;
  if (filter.hidden || filter.option || !own) return;

  const prop = PROPERTY_KEYS[filter.tradeId[0]];
  if (prop) {
    return {
      filter,
      own,
      read: (_, listing) => Number(listing.extended?.[prop] ?? 0),
    };
  }

  if (filter.tag === FilterTag.Pseudo) {
    const parts = pseudoComponents(filter.statRef)?.map((part) => ({
      ids: Object.values(resolveFirstStatRef(part.ref)?.trade.ids ?? {})
        .flat()
        .filter((id) => SUMMED_DOMAINS.test(id)),
      multiplier: part.multiplier ?? 1,
      required: part.required,
    }));
    if (!parts) return;
    return {
      filter,
      own,
      read: (mods) => {
        let sum = 0;
        for (const { ids, multiplier, required } of parts) {
          const value = ids.reduce((v, id) => v + (mods.get(id) ?? 0), 0);
          if (required && !value) return 0;
          sum += multiplier * value;
        }
        return sum;
      },
    };
  }

  if (!filter.tradeId[0]?.includes(".stat_")) return;
  return { filter, own, read: (mods) => firstValue(mods, filter.tradeId) };
}

function firstValue(mods: Map<string, number>, ids: string[]) {
  for (const id of ids) {
    const value = mods.get(id);
    if (value != null) return value;
  }
  return 0;
}

export function listingMods(listing: Listing) {
  const mods = new Map<string, number>();
  const add = (id: string, text: string) => {
    const nums = text
      .replace(/\[(?:[^|\]]*\|)?([^\]]*)\]/g, "$1")
      .match(/-?\d+(?:\.\d+)?/g)
      ?.map(Number) ?? [1];
    const value = nums.reduce((a, b) => a + b) / nums.length;
    for (const key of new Set([
      id,
      id.replace(/^(fractured|desecrated|crafted)\./, "explicit."),
    ])) {
      mods.set(key, (mods.get(key) ?? 0) + value);
    }
  };
  const groups = {
    implicit: listing.implicitMods,
    explicit: listing.explicitMods,
    fractured: listing.fracturedMods,
    desecrated: listing.desecratedMods,
    crafted: listing.craftedMods,
    mutated: listing.mutatedMods,
    enchant: listing.enchantMods,
    rune: listing.runeMods,
  };
  for (const [domain, group] of Object.entries(groups)) {
    const hashes = listing.extended?.hashes?.[domain] ?? [];
    (group ?? []).forEach((mod, index) => {
      if (typeof mod !== "string") {
        add(mod.hash.replace(/^stat\./, ""), mod.description);
        return;
      }
      hashes.forEach(([id, lines], position) => {
        if (lines ? lines.includes(index) : position === index) add(id, mod);
      });
    });
  }
  return mods;
}

export function priceInDivines(currency: string, amount: number) {
  const rate =
    usePoeninja().findPriceByQuery(getCurrencyDetailsId(currency))
      ?.primaryValue ?? (currency === "divine" ? 1 : undefined);
  return rate ? amount * rate : undefined;
}

interface Fit {
  beta: number[];
  intercept: number;
  A: number[][];
}

async function quantileRidge(
  X: number[][],
  y: number[],
  tau: number,
  recency: number[],
) {
  let fit = ridge(X, y, recency);
  for (let it = 0; it < 100; it++) {
    if (it % YIELD_EVERY === 0)
      await new Promise((resolve) => setTimeout(resolve, 0));
    const w = residuals(fit, X, y).map(
      (r, k) =>
        (recency[k] * (r >= 0 ? tau : 1 - tau)) / Math.max(Math.abs(r), 0.05),
    );
    fit = ridge(X, y, w);
  }
  return fit;
}

function standardErrors(
  X: number[][],
  y: number[],
  fit: Fit,
  weights: number[],
) {
  const { A } = ridge(X, y, weights);
  const sd = 1.4826 * median(residuals(fit, X, y).map(Math.abs));
  return A.map(
    (_, j) =>
      sd *
      Math.sqrt(
        Math.max(
          solve(
            A,
            A.map((_, i) => (i === j ? 1 : 0)),
          )[j],
          0,
        ),
      ),
  );
}

function residuals(fit: Fit, X: number[][], y: number[]) {
  return X.map(
    (row, k) =>
      y[k] - row.reduce((s, v, j) => s + v * fit.beta[j], fit.intercept),
  );
}

function ridge(X: number[][], y: number[], w: number[]): Fit {
  const p = X[0].length;
  let W = 0;
  let yMean = 0;
  const xMean = new Float64Array(p);
  for (let k = 0; k < X.length; k++) {
    W += w[k];
    yMean += w[k] * y[k];
    for (let j = 0; j < p; j++) xMean[j] += w[k] * X[k][j];
  }
  yMean /= W;
  for (let j = 0; j < p; j++) xMean[j] /= W;
  const A = Array.from({ length: p }, () => new Array<number>(p).fill(0));
  const b = new Array<number>(p).fill(0);
  const d = new Float64Array(p);
  for (let k = 0; k < X.length; k++) {
    for (let j = 0; j < p; j++) d[j] = X[k][j] - xMean[j];
    const dy = y[k] - yMean;
    for (let i = 0; i < p; i++) {
      const wd = w[k] * d[i];
      b[i] += wd * dy;
      const Ai = A[i];
      for (let j = i; j < p; j++) Ai[j] += wd * d[j];
    }
  }
  for (let i = 0; i < p; i++) {
    for (let j = 0; j < i; j++) A[i][j] = A[j][i];
    A[i][i] = A[i][i] * (1 + RIDGE) + 1e-9;
  }
  const beta = solve(A, b);
  const intercept = yMean - beta.reduce((s, bj, j) => s + bj * xMean[j], 0);
  return { beta, intercept, A };
}

function solve(A: number[][], b: number[]) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    for (let row = col + 1; row < n; row++) {
      const f = M[row][col] / M[col][col];
      for (let k = col; k <= n; k++) M[row][k] -= f * M[col][k];
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let s = M[i][n];
    for (let k = i + 1; k < n; k++) s -= M[i][k] * x[k];
    x[i] = s / M[i][i];
  }
  return x;
}

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
