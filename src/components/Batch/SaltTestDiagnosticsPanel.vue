<template>
  <n-card size="small" style="margin-bottom: 12px">
    <div class="salt-test-diagnostics-toolbar">
      <strong>盐场测试诊断</strong>
      <n-select
        v-model:value="selected"
        :options="options"
        placeholder="运行盐场测试后可导出"
        class="salt-test-diagnostics-select"
      />
      <n-button size="small" :disabled="!selected || exporting" :loading="exporting" @click="download">
        导出测试诊断 JSON
      </n-button>
      <n-button size="small" :disabled="loading" @click="refresh">
        刷新记录列表
      </n-button>
    </div>
    <p class="salt-test-diagnostics-note">
      每批持续记录至结束，本机保留最近 5 批。活动结束后可直接导出 JSON，V8 P3 分别记录排队和进场耗时、首次命中让位、本人命中据点、纯观察据点、本人未决与队友冻结。
    </p>
    <p v-if="selectedStatus" class="salt-test-diagnostics-note">
      所选批次：{{ selectedStatus.accountCount }} 个账号，已记录 {{ selectedStatus.eventCount }} 条（事件数据约 {{ ((selectedStatus.bytes || 0) / 1048576).toFixed(1) }} MiB），{{ selectedStatus.finishedAt ? '已结束' : '未结束/运行中' }}。
    </p>
    <n-alert v-if="warning" type="warning" :show-icon="true">{{ warning }}</n-alert>
    <n-alert v-if="error" type="warning" :show-icon="true">{{ error }}</n-alert>
  </n-card>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NAlert, NButton, NCard, NSelect, useMessage } from 'naive-ui';
import {
  getSaltTestDiagnosticStatus,
  listSaltTestDiagnostics,
  exportSaltTestDiagnostic,
  subscribeSaltTestDiagnostics,
} from '@/utils/saltTest/diagnostics.js';

const message = useMessage();
const status = ref(getSaltTestDiagnosticStatus());
const rows = ref([]);
const selected = ref(status.value?.runId || null);
const loading = ref(false);
const exporting = ref(false);
const error = ref('');

const options = computed(() => {
  const all = rows.value.filter(row => row.runId !== status.value?.runId);
  if (status.value) all.unshift(status.value);
  return all.map(row => ({
    value: row.runId,
    label: `${new Date(row.startedAt).toLocaleString()} · ${row.accountCount ?? row.accounts?.length ?? '?'}个账号 · ${row.finishedAt ? '已结束' : '未结束/运行中'}`,
  }));
});

const selectedStatus = computed(() =>
  status.value?.runId === selected.value
    ? status.value
    : rows.value.find(row => row.runId === selected.value),
);

const warning = computed(() => [
  selectedStatus.value?.storageWarning,
  selectedStatus.value?.droppedEvents
    ? `本批有 ${selectedStatus.value.droppedEvents} 条事件未收录，导出包含实际留存部分。`
    : '',
].filter(Boolean).join('；'));

async function refresh() {
  if (loading.value) return;
  loading.value = true;
  error.value = '';
  try {
    rows.value = await listSaltTestDiagnostics();
    if (!selected.value || !options.value.some(row => row.value === selected.value)) {
      selected.value = options.value[0]?.value || null;
    }
  } catch {
    error.value = '无法读取盐场测试历史。请保留当前页面，稍后重试读取或导出。';
  } finally {
    loading.value = false;
  }
}

const unsubscribe = subscribeSaltTestDiagnostics(next => {
  const changed = status.value?.runId !== next.runId;
  status.value = next;
  if (changed) {
    selected.value = next.runId;
    void refresh();
  }
});

onMounted(refresh);
onBeforeUnmount(unsubscribe);

async function download() {
  exporting.value = true;
  let url;
  try {
    const runId = selected.value;
    url = URL.createObjectURL(await exportSaltTestDiagnostic(runId));
    const link = document.createElement('a');
    link.href = url;
    link.download = `${runId}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    message.success('盐场测试诊断 JSON 已导出');
  } catch (err) {
    if (url) URL.revokeObjectURL(url);
    message.error(`导出失败：${err?.message || '请重试'}`);
  } finally {
    exporting.value = false;
  }
}
</script>

<style scoped>
.salt-test-diagnostics-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.salt-test-diagnostics-select { flex: 1 1 300px; min-width: 0; }
.salt-test-diagnostics-note { margin: 8px 0 0; color: var(--text-secondary); font-size: 12px; overflow-wrap: anywhere; }
</style>
