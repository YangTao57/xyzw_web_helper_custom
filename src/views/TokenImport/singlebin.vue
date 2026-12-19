<template>
  <n-form :model="importForm" label-placement="top" size="large">
    <n-form-item label="单角色 BIN 文件">
      <a-upload
        multiple accept=".bin,.dmp" draggable :disabled="isImporting"
        :show-file-list="false" @before-upload="uploadBin"
      >
        <template #upload-button>
          <div class="dropzone-content">点击或拖入 .bin、.dmp 文件，可多选</div>
        </template>
      </a-upload>
    </n-form-item>
    <p class="hint">选择文件仅在本地预览。确认后逐个认证并保存，重复文件只处理一次。</p>
    <n-collapse>
      <n-collapse-item title="自定义本批次资料（留空保留已有设置）" name="optional">
        <n-form-item label="游戏角色名称">
          <n-input v-model:value="importForm.name" :disabled="isImporting" placeholder="默认使用原名称或文件名" clearable />
        </n-form-item>
        <div class="optional-fields">
          <n-form-item label="服务器">
            <n-input v-model:value="importForm.server" :disabled="isImporting" placeholder="默认从文件名识别" />
          </n-form-item>
          <n-form-item label="自定义连接地址">
            <n-input v-model:value="importForm.wsUrl" :disabled="isImporting" placeholder="新账号默认使用系统地址" />
          </n-form-item>
        </div>
      </n-collapse-item>
    </n-collapse>

    <p role="status">
      <template v-if="pendingReads">正在读取，剩余 {{ pendingReads }} 个文件</template>
      <template v-else-if="isImporting">{{ stopping ? "当前文件完成后停止" : "正在认证并保存" }} · {{ processed }}/{{ total }}</template>
      <template v-else>待确认 {{ roleList.length }} 个文件</template>
    </p>
    <a-list v-if="roleList.length" class="preview-list">
      <a-list-item v-for="row in roleList" :key="row.id">
        <div class="preview">
          <div>
            <strong>{{ profile(row).name }}</strong> · {{ profile(row).server || "未指定服务器" }}
            · {{ existing(row) ? "更新原账号" : "新增账号" }}
            <div class="hint">{{ row.fileName }}</div>
            <div v-if="row.error" class="error">{{ row.error }}</div>
          </div>
          <n-button size="small" :disabled="isImporting" @click="remove(row)">移除</n-button>
        </div>
      </a-list-item>
    </a-list>

    <div class="form-actions">
      <n-button
        type="primary" size="large" block :loading="isImporting"
        :disabled="!roleList.length || pendingReads > 0 || isImporting" @click="handleImport"
      >
        确认导入 {{ roleList.length }} 个文件
      </n-button>
      <n-button v-if="isImporting" :disabled="stopping" block @click="stopping = true">停止后续导入</n-button>
      <n-button v-else block @click="cancel">取消</n-button>
    </div>
  </n-form>
</template>

<script lang="ts" setup>
import { onBeforeUnmount, reactive, ref } from "vue";
import { NForm, NFormItem, NInput, NButton, NCollapse, NCollapseItem, useMessage } from "naive-ui";
import { useTokenStore } from "@/stores/tokenStore";
import useIndexedDB from "@/hooks/useIndexedDB";
import { getTokenId, transformToken } from "@/utils/token";
import { binProfile, readBinPreview, saveConfirmedBin } from "@/utils/binTokenImport.js";

const emit = defineEmits(["cancel", "ok"]);
const tokenStore = useTokenStore();
const { storeArrayBuffer } = useIndexedDB();
const message = useMessage();
const importForm = reactive({ name: "", server: "", wsUrl: "" });
type Preview = Awaited<ReturnType<typeof readBinPreview>>;
const roleList = ref<Preview[]>([]);
const pendingReads = ref(0);
const isImporting = ref(false);
const stopping = ref(false);
const processed = ref(0);
const total = ref(0);
let disposed = false;
let queue = Promise.resolve();
const existing = (row: Preview) => tokenStore.gameTokens.find(t => t.id === row.id);
const profile = (row: Preview) => binProfile(row, importForm, existing(row));
const remove = (row: Preview) => {
  roleList.value = roleList.value.filter(item => item.id !== row.id);
};
const dispose = () => {
  disposed = true;
  roleList.value = [];
};
onBeforeUnmount(dispose);
const cancel = () => {
  if (isImporting.value) return;
  dispose();
  emit("cancel");
};

const uploadBin = (file: File) => {
  if (disposed || isImporting.value) return false;
  pendingReads.value++;
  queue = queue.then(async () => {
    try {
      if (disposed) return;
      const row = await readBinPreview(file, getTokenId);
      if (disposed) return;
      if (roleList.value.some(item => item.id === row.id)) {
        message.warning(`${file.name} 与待导入文件重复，已跳过`);
        return;
      }
      roleList.value.push(row);
    } catch {
      if (!disposed) message.error(`${file.name} 读取失败，请选择有效的 .bin 或 .dmp 文件`);
    } finally {
      pendingReads.value--;
    }
  });
  return false;
};

const handleImport = async () => {
  if (disposed || isImporting.value || pendingReads.value || !roleList.value.length) return;
  isImporting.value = true;
  stopping.value = false;
  processed.value = 0;
  total.value = roleList.value.length;
  const form = { ...importForm };
  let added = 0, updated = 0, failed = 0;
  try {
    for (const row of [...roleList.value]) {
      if (disposed || stopping.value) break;
      row.error = "";
      try {
        const result = await saveConfirmedBin(row, form, {
          tokenStore, transformToken, storeArrayBuffer, active: () => !disposed,
        });
        if (disposed || result === "cancelled") return;
        if (result === "added") added++;
        else updated++;
        remove(row);
      } catch {
        if (disposed) return;
        row.error = "认证或保存失败，请检查文件、网络和存储空间后重试";
        failed++;
      }
      processed.value++;
    }
    if (disposed) return;
    const summary = `新增 ${added}，更新 ${updated}，失败 ${failed}，未处理 ${total.value - processed.value}`;
    if (roleList.value.length) message.warning(summary);
    else {
      message.success(summary);
      emit("ok");
    }
  } finally {
    isImporting.value = false;
  }
};
</script>

<style scoped lang="scss">
.optional-fields, .preview {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.optional-fields :deep(.n-form-item) { flex: 1; min-width: 180px; }
.form-actions { margin-top: 16px; display: grid; gap: 10px; }
.preview-list { max-height: 260px; overflow-y: auto; }
.preview { width: 100%; overflow-wrap: anywhere; }
.hint { font-size: 13px; opacity: .8; }
.error { color: rgb(var(--danger-6, 192, 57, 43)); }
.dropzone-content { border: 1px dashed currentColor; border-radius: 8px; text-align: center; padding: 26px 16px; }
</style>
