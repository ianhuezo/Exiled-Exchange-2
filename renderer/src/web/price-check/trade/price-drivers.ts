import { ParsedItem } from "@/parser";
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

const SAMPLE_SIZE = 40;
const MIN_SAMPLES = 15;
const MAX_DRIVERS = 4;
const MIN_LOG_EFFECT = Math.log(1.15);
const RIDGE = 1;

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
  enable: boolean;
}

export async function findPriceDrivers(
  item: ParsedItem,
  filters: ItemFilters,
  stats: StatFilter[],
): Promise<PriceDriver[]> {
  const features = stats.map(toFeature).filter((f) => f != null);
  if (!features.length) return [];

  const ids = [
    ...new Set(
      features
        .map((f) => f.filter.tradeId[0])
        .filter((id) => !(id in PROPERTY_KEYS)),
    ),
  ];
  const body = createTradeRequest(
    filters,
    stats.map((s) => ({ ...s, disabled: true })),
    item,
  );
  body.query.stats = ids.length
    ? [
        {
          type: "count",
          value: { min: Math.min(2, ids.length) },
          filters: ids.map((id) => ({ id })),
        },
      ]
    : [];
  body.sort = { indexed: "desc" };

  const search = await requestTradeResultList(body, filters.trade.league);
  const sampleIds = search.result.slice(0, SAMPLE_SIZE);
  const listings: FetchResult[] = [];
  for (let i = 0; i < sampleIds.length; i += 10) {
    listings.push(
      ...(await requestFetchResults(search.id, sampleIds.slice(i, i + 10))),
    );
  }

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

  const beta = robustRidge(X, y);
  return features
    .map((f, j) => ({ filter: f.filter, beta: beta[j] }))
    .sort((a, b) => b.beta - a.beta)
    .map(({ filter, beta }, rank) => ({
      filter,
      effect: Math.exp(beta) - 1,
      enable: rank < MAX_DRIVERS && beta >= MIN_LOG_EFFECT,
    }));
}

function toFeature(filter: StatFilter): Feature | undefined {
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
      ids: Object.values(resolveFirstStatRef(part.ref)?.trade.ids ?? {}).flat(),
      multiplier: part.multiplier ?? 1,
    }));
    if (!parts) return;
    return {
      filter,
      own,
      read: (mods) =>
        parts.reduce(
          (sum, { ids, multiplier }) =>
            sum + multiplier * firstValue(mods, ids),
          0,
        ),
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

function listingMods(listing: Listing) {
  const mods = new Map<string, number>();
  const groups = [
    listing.implicitMods,
    listing.explicitMods,
    listing.fracturedMods,
    listing.desecratedMods,
    listing.craftedMods,
    listing.mutatedMods,
    listing.enchantMods,
    listing.runeMods,
  ];
  for (const mod of groups.flat()) {
    if (mod == null || typeof mod === "string") continue;
    const nums = mod.description
      .replace(/\[(?:[^|\]]*\|)?([^\]]*)\]/g, "$1")
      .match(/-?\d+(?:\.\d+)?/g)
      ?.map(Number) ?? [1];
    const value = nums.reduce((a, b) => a + b) / nums.length;
    const id = mod.hash.replace(/^stat\./, "");
    for (const key of new Set([
      id,
      id.replace(/^(fractured|desecrated|crafted)\./, "explicit."),
    ])) {
      mods.set(key, (mods.get(key) ?? 0) + value);
    }
  }
  return mods;
}

function priceInDivines(currency: string, amount: number) {
  const rate =
    usePoeninja().findPriceByQuery(getCurrencyDetailsId(currency))
      ?.primaryValue ?? (currency === "divine" ? 1 : undefined);
  return rate ? amount * rate : undefined;
}

function robustRidge(X: number[][], y: number[]) {
  const first = ridge(X, y);
  const resid = X.map((row, k) =>
    Math.abs(
      y[k] -
        first.intercept -
        row.reduce((s, v, j) => s + v * first.beta[j], 0),
    ),
  );
  const cutoff = 2.5 * 1.4826 * median(resid);
  const keep = resid.map((r) => r <= cutoff);
  const kept = keep.filter(Boolean).length;
  if (kept < MIN_SAMPLES) return first.beta;
  return ridge(
    X.filter((_, k) => keep[k]),
    y.filter((_, k) => keep[k]),
  ).beta;
}

function ridge(X: number[][], y: number[]) {
  const n = y.length;
  const xMean = X[0].map((_, j) => X.reduce((s, row) => s + row[j], 0) / n);
  const yMean = y.reduce((a, b) => a + b) / n;
  const A = xMean.map((_, i) =>
    xMean.map((_, j) =>
      X.reduce(
        (s, row) => s + (row[i] - xMean[i]) * (row[j] - xMean[j]),
        i === j ? RIDGE : 0,
      ),
    ),
  );
  const b = xMean.map((_, i) =>
    X.reduce((s, row, k) => s + (row[i] - xMean[i]) * (y[k] - yMean), 0),
  );
  const beta = solve(A, b);
  const intercept = yMean - beta.reduce((s, bj, j) => s + bj * xMean[j], 0);
  return { beta, intercept };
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
