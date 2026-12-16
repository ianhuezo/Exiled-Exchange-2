import { ItemRarity, ParsedItem } from "@/parser";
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
import { listingAnnotator } from "./comparables";
import { classKey, poolListings } from "./price-drivers";

const API_FETCH_LIMIT = 100;
const MIN_NOT_GROUPED = 7;
const MIN_GROUPED = 10;

export function useTradeApi() {
  let searchId = 0;
  const error = shallowRef<string | null>(null);
  const searchResult = shallowRef<SearchResult | null>(null);
  const fetchResults = shallowRef<PricingResult[]>([]);
  const priced = shallowRef(false);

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
      const annotate =
        item.rarity === ItemRarity.Rare || item.rarity === ItemRarity.Magic
          ? listingAnnotator(item, stats)
          : undefined;
      priced.value = Boolean(annotate);
      const request = createTradeRequest(filters, stats, item);
      const pooled: FetchResult[] = [];
      const fetchOpts = {
        accountName: AppConfig().accountName,
        annotate:
          annotate &&
          ((raw: FetchResult) => {
            pooled.push(raw);
            return annotate(raw);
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

      if (annotate && fetched >= _searchResult.result.length) {
        poolListings(classKey(item, filters), _searchResult.id, pooled);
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
    priced,
    search,
  };
}
