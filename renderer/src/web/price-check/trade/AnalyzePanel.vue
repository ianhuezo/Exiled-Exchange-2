<template>
  <div class="mb-4">
    <table class="w-full">
      <tbody>
        <tr v-for="(row, idx) in rows" :key="idx">
          <td class="truncate pr-2" style="max-width: 0; width: 100%">
            {{ row.label }}
          </td>
          <td class="whitespace-nowrap pr-2 text-right text-gray-500">
            {{ row.listed }}
          </td>
          <td class="whitespace-nowrap text-right">{{ row.floor }}</td>
          <td
            class="whitespace-nowrap pl-2 text-right"
            :class="row.valuable ? 'text-green-400' : 'text-gray-500'"
            style="min-width: 3.5rem"
          >
            {{ row.delta }}
          </td>
        </tr>
      </tbody>
    </table>
    <div v-if="status" class="text-gray-500">{{ status }}</div>
    <div v-if="fair" class="mt-2">
      Fair: {{ fair.price }}
      <span class="text-gray-500">{{ fair.basis }}</span>
    </div>
    <div v-if="closest" class="text-gray-500">
      Closest listed: {{ closest.have }} of your {{ closest.of }} mods, from
      {{ price(closest.floor) }} ({{ closest.seen }} seen)
    </div>
    <div v-if="open" class="text-gray-500">Open: {{ open }}</div>
    <div v-if="error" class="text-red-400">{{ error }}</div>
  </div>
</template>

<script lang="ts">
import { computed, defineComponent, onUnmounted, PropType, ref } from "vue";
import { ParsedItem } from "@/parser";
import { displayRounding, usePoeninja } from "@/web/background/Prices";
import {
  ItemFilters,
  ItemHasEmptyModifier,
  StatFilter,
} from "../filters/interfaces";
import {
  analyzeComparables,
  ComparableGroup,
  ComparableResult,
  modLabel,
} from "./comparables";

const MIN_FOR_BOUND = 2;

export default defineComponent({
  props: {
    item: { type: Object as PropType<ParsedItem>, required: true },
    filters: { type: Object as PropType<ItemFilters>, required: true },
    stats: { type: Array as PropType<StatFilter[]>, required: true },
  },
  setup(props) {
    const { autoCurrency } = usePoeninja();
    const groups = ref<ComparableGroup[]>([]);
    const closest = ref<ComparableResult["closest"]>();
    const status = ref("Searching…");
    const error = ref("");
    let cancelled = false;
    onUnmounted(() => (cancelled = true));

    analyzeComparables(props.item, props.filters, props.stats, {
      status: (text) => (status.value = text),
      cancelled: () => cancelled,
    })
      .then((result) => {
        groups.value = result.groups;
        closest.value = result.closest;
      })
      .catch((e) => (error.value = (e as Error).message))
      .finally(() => (status.value = ""));

    const price = (div?: number) => {
      if (div == null) return "—";
      const v = autoCurrency(div);
      return `${displayRounding(v.min)} ${v.currency === "exalted" ? "ex" : v.currency}`;
    };
    const shown = (g: ComparableGroup) =>
      g.floor != null
        ? `${g.estimated ? "≈ " : ""}${price(g.floor)}`
        : g.above != null
          ? `> ${price(g.above)}`
          : "—";
    const all = computed(() => groups.value[0]);

    return {
      status,
      error,
      closest,
      price,
      rows: computed(() => {
        if (!all.value) return [];
        const base = all.value.floor;
        const drops = groups.value
          .slice(1)
          .sort(
            (a, b) =>
              (a.floor ?? a.above ?? Infinity) -
              (b.floor ?? b.above ?? Infinity),
          );
        return [all.value, ...drops].map((g) => {
          const value = g.floor ?? g.above;
          const change =
            g.dropped && value != null && base ? value / base - 1 : undefined;
          return {
            label: g.dropped ? `without ${modLabel(g.dropped)}` : "Every mod",
            listed:
              g.total != null
                ? `${g.total} listed`
                : g.estimated
                  ? "session model"
                  : `${g.seen} in cheapest`,
            floor: shown(g),
            delta:
              change == null
                ? ""
                : `${g.floor == null ? "≥ " : ""}${change >= 0 ? "+" : "−"}${Math.abs(Math.round(change * 100))}%`,
            valuable: g.floor != null && change != null && change <= -0.2,
          };
        });
      }),
      fair: computed(() => {
        if (status.value || !all.value) return undefined;
        const lows = groups.value
          .slice(1)
          .filter((g) => (g.floor != null ? g.seen >= MIN_FOR_BOUND : true))
          .map((g) => ({ value: g.floor ?? g.above, strict: g.floor == null }))
          .filter(
            (l): l is { value: number; strict: boolean } => l.value != null,
          )
          .sort((a, b) => b.value - a.value);
        const low = lows[0];
        const high = all.value.floor;
        const from = low && `${low.strict ? "> " : ""}${price(low.value)}`;
        if (low && high != null && low.value <= high) {
          return {
            price: `${from} – ${price(high)}`,
            basis: "best item missing one mod – cheapest with every mod",
          };
        }
        if (high != null) {
          return {
            price: price(high),
            basis: low
              ? "cheapest with every mod; near-matches list higher, check manually"
              : "cheapest with every mod",
          };
        }
        if (low) {
          return {
            price: `at least ${from}`,
            basis: "nothing listed with every mod",
          };
        }
        return closest.value
          ? {
              price: `at least ${price(closest.value.floor)}`,
              basis: `no near matches; closest listed has ${closest.value.have} of your ${closest.value.of} mods`,
            }
          : undefined;
      }),
      open: computed(() => {
        const info = props.stats.find(
          (s) => s.tradeId[0] === "item.has_empty_modifier",
        )?.additionalInfo?.emptyModifierInfo;
        if (!info) return "";
        return [
          info[ItemHasEmptyModifier.Prefix] &&
            `${info[ItemHasEmptyModifier.Prefix]} prefix`,
          info[ItemHasEmptyModifier.Suffix] &&
            `${info[ItemHasEmptyModifier.Suffix]} suffix`,
        ]
          .filter(Boolean)
          .join(", ");
      }),
    };
  },
});
</script>
