<template>
  <n-modal :show="show" preset="card" title="开启背包物品" class="backpack-modal"
    :style="{ width: 'min(94vw, 780px)' }" @update:show="emit('update:show', $event)">
    <n-space vertical :size="14">
      <n-text depth="2">
        每项按各账号开始时的库存计算，每批最多 999 个，两次开包至少间隔 2 秒。自定义 ID 适用于直接开启的礼包，需要选择奖励的物品请在游戏内使用。
      </n-text>
      <n-space>
        <n-button size="small" @click="addCustom">新增条目</n-button>
        <n-button size="small" @click="fillCommon">填入常用清单</n-button>
      </n-space>
      <div v-if="draft.length" class="pack-list">
        <div v-for="row in draft" :key="row.key" class="pack-row" :data-pack-item="row.itemId">
          <label class="pack-field"><span>物品</span>
            <n-select size="small" :value="row.custom ? 0 : Number(row.itemId)" :options="optionsFor(row)"
              @update:value="choose(row, $event)" />
          </label>
          <label class="pack-field"><span>物品 ID</span>
            <n-input v-model:value="row.itemId" size="small" :disabled="!row.custom" placeholder="输入 ID"
              :input-props="{ inputmode: 'numeric', 'aria-label': row.name + '物品 ID' }" />
          </label>
          <div class="pack-switch">
            <span>全部开启</span><n-switch v-model:value="row.all" size="small" :aria-label="row.name + '全部开启'" />
          </div>
          <label class="pack-field"><span>每号数量</span>
            <n-input :value="row.all ? '' : row.quantity" @update:value="row.quantity = $event"
              size="small" :disabled="row.all" :placeholder="row.all ? '全部库存' : '输入数量'"
              :input-props="{ inputmode: 'numeric', 'aria-label': row.name + '每号数量' }" />
          </label>
          <n-button size="small" type="error" secondary @click="draft = draft.filter(item => item.key !== row.key)">删除</n-button>
        </div>
      </div>
      <n-empty v-else description="清单为空" />
      <n-alert v-if="error" type="error" :show-icon="false">{{ error }}</n-alert>
    </n-space>
    <template #footer>
      <n-space align="center" justify="end">
        <n-text depth="3">已选 {{ selectedCount }} 个账号</n-text>
        <n-button size="small" @click="emit('update:show', false)">取消</n-button>
        <n-button size="small" @click="submit(false)">保存配置</n-button>
        <n-button type="primary" size="small" :disabled="busy || !selectedCount || !draft.length"
          @click="submit(true)">对所选账号开启</n-button>
      </n-space>
    </template>
  </n-modal>
</template>

<script setup>
import { ref, watch } from "vue";
import { NAlert, NButton, NEmpty, NInput, NModal, NSelect, NSpace, NSwitch, NText, useMessage } from "naive-ui";
import { BACKPACK_CONFIG_KEY, BACKPACK_ITEMS, commonBackpackRows, normalizeBackpackRows } from "@/utils/batch/backpackOpen.js";

const props = defineProps({ show: Boolean, selectedCount: Number, busy: Boolean });
const emit = defineEmits(["update:show", "start"]);
const draft = ref([]);
const error = ref("");
const message = useMessage();
const options = BACKPACK_ITEMS.map(item => ({ label: item.name, value: item.itemId }));
let key = 0, nextCustom = 1;

function editable(row) {
  const preset = BACKPACK_ITEMS.find(item => item.itemId === row.itemId && item.name === row.name);
  return { ...row, key: ++key, custom: !preset, itemId: String(row.itemId ?? ""), quantity: String(row.quantity ?? 1) };
}
watch(() => props.show, visible => {
  if (!visible) return;
  error.value = "";
  try {
    const raw = localStorage.getItem(BACKPACK_CONFIG_KEY);
    const rows = raw === null ? commonBackpackRows() : normalizeBackpackRows(JSON.parse(raw));
    draft.value = rows.map(editable);
    nextCustom = rows.reduce((max, row) => Math.max(max, Number(/^新增条目(\d+)$/.exec(row.name)?.[1] || 0) + 1), 1);
  } catch {
    draft.value = [];
    nextCustom = 1;
    error.value = "无法读取已保存的清单。可重新填入常用清单或新增条目后保存。";
  }
});
const newName = () => "新增条目" + nextCustom++;
function addCustom() { draft.value.push(editable({ name: newName(), itemId: null, all: true, quantity: 1 })); }
function fillCommon() {
  const ids = new Set(draft.value.map(row => Number(row.itemId)));
  draft.value.push(...commonBackpackRows().filter(item => !ids.has(item.itemId)).map(editable));
}
function optionsFor(row) {
  return [...options, { value: 0, label: row.custom ? row.name : "自定义物品" }];
}
function choose(row, value) {
  const preset = BACKPACK_ITEMS.find(item => item.itemId === value);
  if (!preset && row.custom) return;
  row.itemId = preset ? String(preset.itemId) : "";
  row.name = preset ? preset.name : newName();
  row.custom = !preset;
}
function submit(start) {
  error.value = "";
  try {
    const rows = normalizeBackpackRows(draft.value);
    localStorage.setItem(BACKPACK_CONFIG_KEY, JSON.stringify(rows));
    emit("update:show", false);
    if (start) emit("start", rows);
    else message.success("已保存背包清单");
  } catch (e) { error.value = e?.message || "背包清单保存失败"; }
}
</script>

<style scoped>
.pack-list { max-height: 54vh; overflow: auto; padding: 2px 5px 2px 0; }
.pack-row { display: grid; grid-template-columns: minmax(140px, 1.6fr) minmax(85px, 1fr) 78px minmax(88px, 1fr) auto; align-items: end; gap: 10px; padding: 5px 0; }
.pack-field, .pack-switch { display: grid; gap: 3px; min-width: 0; }
.pack-field > span, .pack-switch > span { font-size: 12px; color: var(--n-text-color); }
.pack-switch { align-self: stretch; align-items: center; }
@media (max-width: 640px) {
  .pack-row { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto; grid-template-areas: "name name remove" "id quantity all"; gap: 6px; padding: 9px 0; border-bottom: 1px solid #8884; }
  .pack-field:first-child { grid-area: name; }
  .pack-field:nth-child(2) { grid-area: id; }
  .pack-switch { grid-area: all; }
  .pack-field:nth-child(4) { grid-area: quantity; }
  .pack-row > button { grid-area: remove; }
}
</style>
