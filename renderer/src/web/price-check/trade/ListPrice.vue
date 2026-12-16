<template>
  <div v-if="cluster" class="mb-2 px-2">
    <div class="flex items-center gap-x-2">
      <span class="text-gray-400">List at</span>
      <item-quick-price
        class="text-base"
        :price="autoCurrency(cluster.price)"
        :item-img="item.info.icon"
        :item-base="item.info"
        approx
      />
    </div>
    <div class="text-xs text-gray-500">
      {{ reason }}; highlighted row, listed {{ age }}
    </div>
    <div v-if="cluster.better" class="text-xs text-gray-500">
      {{ cluster.better }} clearly better listings left out (dimmed)
    </div>
    <div v-if="checked.length" class="text-xs text-gray-500">
      Compared on what buyers search: {{ checked.join(", ") }}
    </div>
  </div>
  <div v-else class="mb-2 px-2 text-gray-400">
    No priced comparable listings. Use Analyze.
  </div>
</template>

<script lang="ts">
import { computed, defineComponent, PropType } from "vue";
import { DateTime } from "luxon";
import { ParsedItem } from "@/parser";
import { usePoeninja } from "@/web/background/Prices";
import ItemQuickPrice from "@/web/ui/ItemQuickPrice.vue";
import { clusterPrice } from "./comparables";

export default defineComponent({
  components: { ItemQuickPrice },
  props: {
    item: { type: Object as PropType<ParsedItem>, required: true },
    cluster: {
      type: Object as PropType<ReturnType<typeof clusterPrice>>,
      default: undefined,
    },
    checked: { type: Array as PropType<string[]>, required: true },
  },
  setup(props) {
    const { autoCurrency } = usePoeninja();
    const age = computed(() =>
      props.cluster?.listedAt
        ? DateTime.fromMillis(props.cluster.listedAt).toRelative({
            style: "short",
          })
        : "",
    );
    const reason = computed(() => {
      const c = props.cluster!;
      if (c.cap === "better")
        return `${c.sellers ? "" : "no close matches; "}a better listing asks this, go under it`;
      if (c.cap === "stale")
        return "a similar listing has sat unsold at this price for over a day, go under it";
      return `middle of the first cluster of similar asks, ${c.sellers} sellers${
        c.skipped ? `, ${c.skipped} lower outliers skipped` : ""
      }`;
    });
    return { autoCurrency, age, reason };
  },
});
</script>
