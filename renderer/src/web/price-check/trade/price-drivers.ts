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
const OWN_HISTORY_MS = 6 * 60 * 60 * 1000;
const SAMPLE_FRESH_MS = 60 * 60 * 1000;
const SAMPLE_STALE_MS = 6 * 60 * 60 * 1000;
const SEARCH_RESERVE = 1;
const FETCH_RESERVE = 2;
const MIN_SAMPLES = 15;
const MAX_DRIVERS = 4;
const MIN_LOG_EFFECT = Math.log(1.15);
const RIDGE = 0.05;
const TAU = 0.25;
const FLOOR_TAU = 0.5;
const FLOOR_SHARE = 0.2;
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
  enable: boolean;
}

export async function findPriceDrivers(
  item: ParsedItem,
  filters: ItemFilters,
  stats: StatFilter[],
): Promise<PriceDriver[]> {
  const features = stats.map(toFeature).filter((f) => f != null);
  if (!features.length) return [];

  const listings = await classSample(item, filters, stats);

  const X: number[][] = [];
  const y: number[] = [];
  for (const { item: listing, listing: info } of listings) {
    const value =
      info.price && priceInDivines(info.price.currency, info.price.amount);
    if (!value) continue;
    const mods = listingMods(listing);
    X.push(
      features.map((f) =>
        Math.min(3, Math.max(0, f.read(mods, listing) / f.own)),
      ),
    );
    y.push(Math.log(value));
  }
  if (y.length < MIN_SAMPLES) return [];

  const floor = Math.min(...y);
  const onFloor = y.filter((v) => v < floor + Math.log(1.05)).length;
  const fit = quantileRidge(
    X,
    y,
    onFloor > y.length * FLOOR_SHARE ? FLOOR_TAU : TAU,
  );
  const se = standardErrors(X, y, fit);
  const ranked = features
    .map((f, j) => ({
      filter: f.filter,
      effect: Math.exp(fit.beta[j]) - 1,
      strong: fit.beta[j] >= MIN_LOG_EFFECT && fit.beta[j] >= 2 * se[j],
    }))
    .sort((a, b) => b.effect - a.effect);
  const picked = ranked.filter((d) => d.strong).slice(0, MAX_DRIVERS);
  return ranked.map((d) => ({ ...d, enable: picked.includes(d) }));
}

const samples = new Map<
  string,
  { at: number; listings: Promise<FetchResult[]> }
>();

function classSample(
  item: ParsedItem,
  filters: ItemFilters,
  stats: StatFilter[],
): Promise<FetchResult[]> {
  const body = createTradeRequest(
    filters,
    stats.map((s) => ({ ...s, disabled: true })),
    item,
  );
  const { type_filters: typeFilters, trade_filters: tradeFilters } =
    body.query.filters;
  const category = typeFilters?.filters.category?.option;
  if (!category && !body.query.type) return Promise.resolve([]);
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
  if (cached && age < SAMPLE_FRESH_MS) return cached.listings;

  const size = sampleSize();
  if (
    !size ||
    !fits(RATE_LIMIT_RULES.SEARCH, spent.search, 1, SEARCH_RESERVE)
  ) {
    return cached && age < SAMPLE_STALE_MS
      ? cached.listings
      : Promise.resolve([]);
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
  samples.set(key, { at: Date.now(), listings });
  listings.catch(() => {
    if (samples.get(key)?.listings !== listings) return;
    if (cached) samples.set(key, cached);
    else samples.delete(key);
  });
  return listings;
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
  const users = (from: number, to: number) =>
    countIn(all, from, to) - countIn(ours, from, to);
  const coldStart = !all.length || now - all[0] < USER_WATCH_MS;

  return long.every((rl) => {
    const window = rl.window * 1000;
    let need = users(now - window, now);
    if (window <= USER_WATCH_MS) {
      for (const t of all) {
        if (t > now - USER_WATCH_MS)
          need = Math.max(need, users(t - window, t));
      }
    } else {
      const rate = users(now - USER_WATCH_MS, now) / USER_WATCH_MS;
      need = Math.max(need, rate * window);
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

function quantileRidge(X: number[][], y: number[], tau: number) {
  let fit = ridge(
    X,
    y,
    y.map(() => 1),
  );
  for (let it = 0; it < 100; it++) {
    const w = residuals(fit, X, y).map(
      (r) => (r >= 0 ? tau : 1 - tau) / Math.max(Math.abs(r), 0.05),
    );
    fit = ridge(X, y, w);
  }
  return fit;
}

function standardErrors(X: number[][], y: number[], fit: Fit) {
  const { A } = ridge(
    X,
    y,
    y.map(() => 1),
  );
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
  const W = w.reduce((a, b) => a + b);
  const xMean = X[0].map(
    (_, j) => X.reduce((s, row, k) => s + w[k] * row[j], 0) / W,
  );
  const yMean = y.reduce((s, v, k) => s + w[k] * v, 0) / W;
  const A = xMean.map((_, i) =>
    xMean.map((_, j) =>
      X.reduce(
        (s, row, k) => s + w[k] * (row[i] - xMean[i]) * (row[j] - xMean[j]),
        0,
      ),
    ),
  );
  A.forEach((row, i) => (row[i] = row[i] * (1 + RIDGE) + 1e-9));
  const b = xMean.map((_, i) =>
    X.reduce((s, row, k) => s + w[k] * (row[i] - xMean[i]) * (y[k] - yMean), 0),
  );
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
