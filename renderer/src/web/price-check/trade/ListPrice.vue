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
      middle of the first cluster of similar asks,
      {{ cluster.sellers }} sellers{{
        cluster.skipped ? `, ${cluster.skipped} lower outliers skipped` : ""
      }}; click the highlighted row to view it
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
import { defineComponent, PropType } from "vue";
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
  setup() {
    const { autoCurrency } = usePoeninja();
    return { autoCurrency };
  },
});
</script>
