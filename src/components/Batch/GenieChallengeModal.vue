<template>
  <n-modal :show="show" preset="card" title="普通灯神挑战" style="width: min(1100px, 95vw)" :mask-closable="!running" :closable="!running" @update:show="$emit('update:show', $event)">
    <n-alert type="warning" :bordered="false">
      仅调整本次挑战站位，不转移养成、装备或鱼灵。宠物按服务器生命属性hp比较；无法确定额外生命加成的宠物仍会停止。
    </n-alert>
    <n-space style="margin: 16px 0" align="center">
      <span>阵营</span><n-select :value="config.genieId" :options="nations" :disabled="running" style="width: 120px" @update:value="change('genieId', $event)" />
      <span>最多尝试</span><n-input-number :value="config.attempts" :min="1" :max="10" :precision="0" :disabled="running" style="width: 110px" @update:value="change('attempts', $event)" />
      <n-checkbox :checked="config.stopOnLoss" :disabled="running" @update:checked="change('stopOnLoss', $event)">失败即停止（默认关闭）</n-checkbox>
    </n-space>
    <n-checkbox :checked="config.allowInitialProbe" :disabled="running" @update:checked="change('allowInitialProbe', $event)">计数缺失或统计日期早于今天时，允许受限首战（默认关闭）</n-checkbox>
    <p v-if="config.allowInitialProbe">旧日期只表示历史记录，不代表今日已用次数。先尝试1次，仅当回读确认今日已用1次且战报核对通过后才继续；否则停止。未来时间、字段异常和当日未决请求仍不会放行。</p>
    <p>四国共用每日10次；胜负均消耗次数。主线战力并列时选索引最小的位置。预览只读取状态。</p>
    <div style="overflow-x:auto">
      <n-table :single-line="false" size="small">
        <thead><tr><th>账号</th><th>主线最强 / 主C位置</th><th>实际挑战阵容（索引0–4）</th><th>宠物 / 血量依据</th><th>当日剩余</th><th>结果</th></tr></thead>
        <tbody><tr v-for="row in rows" :key="row.id">
          <td>{{ row.name }}</td>
          <td>{{ row.preview?.strongest ? `${heroName(row.preview.strongest.heroId)} / 索引${row.preview.strongest.position}` : '待核验' }}</td>
          <td>{{ row.preview?.battleTeam ? Object.values(row.preview.battleTeam).map(heroName).join('、') : '待核验' }}</td>
          <td>{{ row.preview?.pet ? `${PET_DICT[row.preview.pet.petId]?.name || row.preview.pet.petId} ${row.preview.pet.maskedUid}；${row.preview.pet.maxHp}；${row.preview.pet.source}（比较${row.preview.pet.compared}只）` : '未确认最高血量宠物' }}</td>
          <td>{{ row.used != null ? Math.max(0, 10 - row.used) : row.preview?.probe ? '未知（受限首战）' : row.preview?.remaining ?? '待核验' }}</td>
          <td><div v-for="note in (row.preview?.notes || [])" :key="note">{{ note }}</div>{{ labels[row.status] || row.status }}：{{ row.message || '读取完成' }}</td>
        </tr></tbody>
      </n-table>
    </div>
    <n-space justify="end" style="margin-top:16px">
      <n-button :disabled="running || !selectedCount" @click="$emit('preview')">读取并预览</n-button>
      <n-button type="primary" :disabled="running || !canStart" @click="$emit('start')">开始挑战</n-button>
      <n-button type="error" :disabled="!running" @click="$emit('stop')">停止</n-button>
    </n-space>
  </n-modal>
</template>
<script setup>
import { NModal, NAlert, NSpace, NSelect, NInputNumber, NCheckbox, NTable, NButton } from 'naive-ui';
import { GENIE_TEAMS, heroName } from '@/utils/batch/genieChallengePolicy.js';
import { PET_DICT } from '@/utils/PetList.js';
const props = defineProps({ show: Boolean, running: Boolean, canStart: Boolean, selectedCount: Number, config: Object, rows: Array });
const emit = defineEmits(['update:show', 'update:config', 'preview', 'start', 'stop']);
const nations = Object.entries(GENIE_TEAMS).map(([id, v]) => ({ label: v.name, value: Number(id) }));
const labels = { ready: '预览通过', reconciled: '上次已核验', completed: '正常完成', quota: '次数用完，正常跳过', conditions: '条件不足', protocol: '协议失败', unverified: '状态待核验', stopped: '主动停止' };
const change = (key, value) => emit('update:config', { ...props.config, [key]: value });
</script>
