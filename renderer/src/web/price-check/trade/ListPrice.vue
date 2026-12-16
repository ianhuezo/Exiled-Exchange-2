<template>
  <div v-if="thin" class="mb-2 px-2 text-gray-400">
    Too few of this item's mods are checked to price it. Use Analyze, or check
    more mods.
  </div>
  <div v-else-if="!view" class="mb-2 px-2 text-gray-400">
    No comparable listings with a usable price in view. Use Analyze.
  </div>
  <div v-else class="mb-2 px-2">
    <div class="flex items-center gap-x-2">
      <span class="text-gray-400">{{ view.headline }}</span>
      <item-quick-price
        class="text-base"
        :price="view.price"
        :item-img="item.info.icon"
        :item-base="item.info"
        approx
      />
    </div>
    <div class="text-xs text-gray-500">{{ view.basis }}</div>
    <div v-if="required" class="text-xs text-gray-500">
      Kept required as the top price driver: {{ required }}
    </div>
    <table class="mt-1 w-full text-xs">
      <tbody>
        <tr v-for="row in view.rows" :key="row.label">
          <td class="truncate pr-2" style="max-width: 0; width: 100%">
            {{ row.label }}
          </td>
          <td class="whitespace-nowrap text-right">{{ row.floor }}</td>
          <td
            class="whitespace-nowrap pl-2 text-right"
            :class="row.valuable ? 'text-green-400' : 'text-gray-500'"
            style="min-width: 3rem"
          >
            {{ row.delta }}
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<script lang="ts">
import { computed, defineComponent, PropType } from "vue";
import { ParsedItem } from "@/parser";
import { displayRounding, usePoeninja } from "@/web/background/Prices";
import ItemQuickPrice from "@/web/ui/ItemQuickPrice.vue";
import { StatFilter } from "../filters/interfaces";
import { PricingResult } from "./pathofexile-trade";
import { modLabel, summarizeListing } from "./comparables";

export default defineComponent({
  components: { ItemQuickPrice },
  props: {
    item: { type: Object as PropType<ParsedItem>, required: true },
    results: { type: Array as PropType<PricingResult[]>, required: true },
    mods: { type: Array as PropType<StatFilter[]>, required: true },
    top: { type: Object as PropType<StatFilter>, default: undefined },
    thin: { type: Boolean, default: false },
  },
  setup(props) {
    const { autoCurrency } = usePoeninja();
    const text = (div: number) => {
      const v = autoCurrency(div);
      return `${displayRounding(v.min)} ${v.currency === "exalted" ? "ex" : v.currency}`;
    };

    return {
      required: computed(() => (props.top ? modLabel(props.top) : "")),
      view: computed(() => {
        const s = summarizeListing(props.results, props.mods);
        if (!s) return undefined;
        const rows = s.groups.map((g) => {
          const change =
            g.floor != null && s.listAt ? g.floor / s.listAt - 1 : undefined;
          return {
            label: `without ${modLabel(g.mod)}`,
            floor: g.floor != null ? `from ${text(g.floor)}` : "none in view",
            delta:
              change == null
                ? ""
                : `${change >= 0 ? "+" : "−"}${Math.abs(Math.round(change * 100))}%`,
            valuable: change != null && change <= -0.2,
          };
        });
        if (s.listAt != null) {
          return {
            headline: "List at",
            price: autoCurrency(s.listAt),
            basis:
              `${s.adjustedCount + s.exactCount >= 8 ? "cheapest quarter" : s.adjustedCount + s.exactCount >= 2 ? "2nd cheapest" : "cheapest"} of ${s.exactCount} exact` +
              (s.adjustedCount
                ? ` and ${s.adjustedCount} near-matches adjusted by the session model`
                : "") +
              (s.lower != null && s.lower > s.listAt
                ? "; items missing a mod list higher, check before undercutting"
                : ""),
            rows,
          };
        }
        if (s.lower != null) {
          return {
            headline: "List above",
            price: autoCurrency(s.lower),
            basis:
              "no exact matches in view; this is the best item missing one mod",
            rows,
          };
        }
        return undefined;
      }),
    };
  },
});
</script>
