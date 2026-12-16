import { ParsedItem } from "@/parser";
import { AppConfig } from "@/web/Config";
import { shallowRef, computed, shallowReactive } from "vue";
import { ItemFilters, StatFilter } from "../filters/interfaces";
import {
  SearchResult,
  PricingResult,
  FetchResult,
  createTradeRequest,
  requestTradeResultList,
  requestResults,
} from "@/web/price-check/trade/pathofexile-trade";
import { nearMatch } from "./comparables";
import { classKey, poolListings, spareBudget } from "./price-drivers";

const API_FETCH_LIMIT = 100;
const MIN_NOT_GROUPED = 7;
const MIN_GROUPED = 10;
const NEAR_MIN_EXACT = 3;

export function useTradeApi() {
  let searchId = 0;
  const error = shallowRef<string | null>(null);
  const searchResult = shallowRef<SearchResult | null>(null);
  const fetchResults = shallowRef<PricingResult[]>([]);
  const nearMods = shallowRef<StatFilter[]>([]);
  const nearRequired = shallowRef<StatFilter>();
  const priced = shallowRef(false);
  const thin = shallowRef(false);

  const groupedResults = computed(() => {
    const out: Array<PricingResult & { listedTimes: number }> = [];
    for (const result of fetchResults.value) {
      if (result == null) break;
      if (out.length === 0) {
        out.push({ listedTimes: 1, ...result });
        continue;
      }
      const existingRes = out.find(
        (added, idx) =>
          (added.accountName === result.accountName &&
            added.priceCurrency === result.priceCurrency &&
            added.priceAmount === result.priceAmount) ||
          (added.accountName === result.accountName && out.length - idx <= 2), // last or prev
      );
      if (existingRes) {
        if (existingRes.stackSize) {
          existingRes.stackSize += result.stackSize!;
        } else {
          existingRes.listedTimes += 1;
        }
      } else {
        out.push({ listedTimes: 1, ...result });
      }
    }
    return out;
  });

  async function search(
    filters: ItemFilters,
    stats: StatFilter[],
    item: ParsedItem,
  ) {
    try {
      searchId += 1;
      error.value = null;
      searchResult.value = null;
      const _fetchResults: PricingResult[] = shallowReactive([]);
      fetchResults.value = _fetchResults;

      const _searchId = searchId;
      const wide = nearMatch(item, stats, "all");
      const widen =
        wide && wide.mods.length >= 2 && spareBudget(2, 3) ? wide : undefined;
      const near = widen ?? nearMatch(item, stats, "checked");
      priced.value = Boolean(near);
      thin.value = !widen && Boolean(wide?.thin);
      nearMods.value = widen?.mods ?? [];
      nearRequired.value = widen?.required;
      const request = widen
        ? widen.request(filters)
        : createTradeRequest(filters, stats, item);
      const plainRequest = widen?.exactRequest(filters);
      const pooled: FetchResult[] = [];
      const fetchOpts = {
        accountName: AppConfig().accountName,
        annotate:
          near &&
          ((raw: FetchResult) => {
            pooled.push(raw);
            return near.annotate(raw);
          }),
      };
      const _searchResult = await requestTradeResultList(
        request,
        filters.trade.league,
      );
      if (_searchId !== searchId) {
        return;
      }
      searchResult.value = _searchResult;

      // first two req are parallel, then sequential on demand
      {
        const r1 =
          _searchResult.result.length > 0
            ? requestResults(
                _searchResult.id,
                _searchResult.result.slice(0, 10),
                fetchOpts,
              ).then((results) => {
                _fetchResults.push(...results);
              })
            : Promise.resolve();
        const r2 =
          _searchResult.result.length > 10
            ? requestResults(
                _searchResult.id,
                _searchResult.result.slice(10, 20),
                fetchOpts,
              ).then(async (results) => {
                await r1.then(() => {
                  _fetchResults.push(...results);
                });
              })
            : Promise.resolve();
        await Promise.all([r1, r2]);
      }

      let fetched = 20;
      async function fetchMore(): Promise<void> {
        if (_searchId !== searchId) return;
        const totalGrouped = groupedResults.value.length;
        const totalNotGrouped = groupedResults.value.reduce(
          (len, res) => (res.listedTimes <= 2 ? len + 1 : len),
          0,
        );
        if (
          (totalNotGrouped < MIN_NOT_GROUPED || totalGrouped < MIN_GROUPED) &&
          fetched < _searchResult.result.length &&
          fetched < API_FETCH_LIMIT
        ) {
          await requestResults(
            _searchResult.id,
            _searchResult.result.slice(fetched, fetched + 10),
            fetchOpts,
          ).then((results) => {
            _fetchResults.push(...results);
          });
          fetched += 10;
          await fetchMore();
        }
      }
      await fetchMore();

      if (near && fetched >= _searchResult.result.length) {
        poolListings(classKey(item, filters), _searchResult.id, pooled);
      }

      const usable = _fetchResults.filter(
        (r) => r.nearMatch?.exact || r.nearMatch?.missing?.priceImpact?.strong,
      ).length;
      if (
        plainRequest &&
        _searchId === searchId &&
        usable < NEAR_MIN_EXACT &&
        fetched < _searchResult.result.length
      ) {
        const plain = await requestTradeResultList(
          plainRequest,
          filters.trade.league,
        );
        if (_searchId !== searchId) return;
        const shown = new Set(_fetchResults.map((r) => r.id));
        const ids = plain.result.slice(0, 10).filter((id) => !shown.has(id));
        if (ids.length) {
          pooled.length = 0;
          _fetchResults.push(
            ...(await requestResults(plain.id, ids, fetchOpts)),
          );
          if (plain.result.length <= 10) {
            poolListings(classKey(item, filters), plain.id, pooled);
          }
        }
      }
    } catch (err) {
      error.value = (err as Error).message;
    }
  }

  return {
    error,
    searchResult,
    groupedResults,
    results: fetchResults,
    cancel: () => {
      searchId += 1;
    },
    nearMods,
    nearRequired,
    priced,
    thin,
    search,
  };
}
