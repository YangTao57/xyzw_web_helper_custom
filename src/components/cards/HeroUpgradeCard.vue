<template>
  <MyCard class="star-upgrade" :statusClass="{ active: state.isRunning }">
    <template #icon>
      <img src="/icons/legionCup.png" alt="升级图标" />
    </template>
    <template #title>
      <h3>武将升级</h3>
      <p>武将升级,方便卡速</p>
    </template>
    <template #badge>
      <span>{{ state.isRunning ? "运行中" : "已停止" }}</span>
    </template>
    <template #default>
      <div class="settings">
        <span class="label">武将选择</span>
        <n-select
          v-model:value="HeroValue"
          :options="HeroOptions"
          :disabled="state.isRunning || !HeroOptions.length"
        ></n-select>
      </div>
    </template>
    <template #action>
      <div class="action-row" v-if="HeroItem != null">
        <div class="hero-item">
          <img :src="HeroItem.avatar" :alt="HeroItem.name" />
        </div>
        <div class="hero-property">
          <div class="current-property">
            <div>攻击：{{ HeroItem.attack }}</div>
            <div>速度：{{ HeroItem.speed }}</div>
          </div>
        </div>
        <div class="button-area">
          <div class="input-area">
            <span class="label">升级等级</span>
            <n-select
              v-model:value="levelNum"
              :options="levelOptions"
            ></n-select>
          </div>
          <div class="button-group">
            <a-button
              type="primary"
              :disabled="state.isRunning"
              size="small"
              @click="levelHeroUpgrade"
              >升级</a-button
            >
            <a-button
              type="primary"
              :disabled="
                state.isRunning || judgeLevelupgrade(HeroItem.level, 1, HeroItem.order) == false
              "
              size="small"
              @click="orderHeroUpgrade"
              >进阶</a-button
            >
          </div>
        </div>
      </div>
    </template>
  </MyCard>
</template>

<script setup>
import { ref, computed, watch } from "vue";
import { useMessage } from "naive-ui";
import { useTokenStore } from "@/stores/tokenStore";
import MyCard from "../Common/MyCard.vue";
import { HERO_DICT } from "@/utils/HeroList";

const tokenStore = useTokenStore();
const message = useMessage();

const HeroValue = ref(null);
const heroRows = computed(() => {
  const role = tokenStore.gameData?.roleInfo?.role;
  const token = tokenStore.selectedToken;
  if (!role?.heroes || !token || (token.roleId && String(token.roleId) !== String(role.roleId))) return [];
  return Object.values(role.heroes).flatMap(item => {
    const id = Number(item?.heroId);
    if (!Number.isSafeInteger(id) || id <= 0) return [];
    const info = HERO_DICT[id];
    const level = Number(item.level);
    const valid = Number.isInteger(level) && level > 0;
    const order = Number(item.order ?? 0);
    const disabled = !info?.name || !valid || level >= 6000 || !Number.isInteger(order) || order < 0;
    const label = `${info?.name || "未知武将 " + id} (${valid ? level : "?"}/6000)`;
    return [{ label, value: id, disabled, data: { ...item, ...info, heroId: id, level, order } }];
  });
});
const HeroOptions = computed(() => heroRows.value.map(({ label, value, disabled }) => ({ label, value, disabled })));
const HeroItem = computed(() => heroRows.value.find(row => row.value === HeroValue.value && !row.disabled)?.data ?? null);
watch(() => tokenStore.selectedToken?.id, () => { HeroValue.value = null; }, { flush: "sync" });
const levelNum = ref(1);
const state = ref({
  isRunning: false,
  showConfirm: false,
  progressText: "待开始",
  stopRequested: false,
  total: 0,
  done: 0,
});

const levelOptions = [
  {
    label: "1",
    value: 1,
  },
  {
    label: "5",
    value: 5,
  },
  {
    label: "10",
    value: 10,
  },
  {
    label: "50",
    value: 50,
  },
];

const reloadHero = async tokenId => {
  if (tokenId !== tokenStore.selectedToken?.id) return;
  try { await tokenStore.sendGetRoleInfo(tokenId); }
  catch { message.warning("武将资料刷新失败，请重新核对等级"); }
};

//英雄进阶
const orderHeroUpgrade = async () => {
  if (!tokenStore.selectedToken) {
    message.warning("请先选择游戏角色");
    return;
  }

  if (state.value.isRunning || !HeroItem.value) {
    message.warning("武将资料不足或当前无法操作");
    return;
  }
  const tokenId = tokenStore.selectedToken.id;

  // 检查WebSocket连接
  const wsStatus = tokenStore.getWebSocketStatus(tokenId);
  if (wsStatus !== "connected") {
    message.error("WebSocket未连接，无法执行命令");
    return;
  }
  state.value.isRunning = true;

  try {
    let judgement = judgeLevelupgrade(
      HeroItem.value.level,
      levelNum.value,
      HeroItem.value.order,
    );
    if (judgement == HeroItem.value.level) {
      const result = await tokenStore.sendMessageWithPromise(
        tokenId,
        "hero_heroupgradeorder",
        {
          heroId: HeroValue.value,
        },
        5000,
      );
      if (result?.role?.heroes && tokenStore.selectedToken?.id === tokenId) {
        message.success("进阶成功");
        await reloadHero(tokenId);
      }
    } else {
      message.warning("进阶失败");
    }
  } catch (error) {
    message.error(`进阶失败: ${error.message}`);
    await reloadHero(tokenId);
  } finally {
    state.value.isRunning = false;
  }
};

//英雄升级
const levelHeroUpgrade = async () => {
  if (!tokenStore.selectedToken) {
    message.warning("请先选择游戏角色");
    return;
  }

  if (state.value.isRunning || !HeroItem.value) {
    message.warning("武将资料不足或当前无法操作");
    return;
  }
  const tokenId = tokenStore.selectedToken.id;

  // 检查WebSocket连接
  const wsStatus = tokenStore.getWebSocketStatus(tokenId);
  if (wsStatus !== "connected") {
    message.error("WebSocket未连接，无法执行命令");
    return;
  }
  state.value.isRunning = true;

  try {
    let judgement = judgeLevelupgrade(
      HeroItem.value.level,
      levelNum.value,
      HeroItem.value.order,
    );
    if (judgement == false) {
      const result = await tokenStore.sendMessageWithPromise(
        tokenId,
        "hero_heroupgradelevel",
        {
          heroId: HeroValue.value,
          upgradeNum: levelNum.value,
        },
        5000,
      );
      if (result?.role?.heroes && tokenStore.selectedToken?.id === tokenId) {
        await reloadHero(tokenId);
      }
    } else {
      message.warning("请手动升级到" + judgement + "级,然后进行进阶");
    }
  } catch (error) {
    message.error(`升级失败: ${error.message}`);
    await reloadHero(tokenId);
  } finally {
    state.value.isRunning = false;
  }
};

/**
 * 判断是否需要进阶
 * @param {*} level
 */
const levelArr = [
  { level: 100, order: 1 },
  { level: 200, order: 2 },
  { level: 300, order: 3 },
  { level: 500, order: 4 },
  { level: 700, order: 5 },
  { level: 900, order: 6 },
  { level: 1100, order: 7 },
  { level: 1300, order: 8 },
  { level: 1500, order: 9 },
  { level: 1800, order: 10 },
  { level: 2100, order: 11 },
  { level: 2400, order: 12 },
  { level: 2800, order: 13 },
  { level: 3200, order: 14 },
  { level: 3600, order: 15 },
  { level: 4000, order: 16 },
  { level: 4500, order: 17 },
  { level: 5000, order: 18 },
  { level: 5500, order: 19 },
]; //需要进阶的等级
const judgeLevelupgrade = (level, levelNum, order) => {
  for (const item of levelArr) {
    console.log(
      level,
      levelNum,
      order,
      order != item.order,
      level <= item.level,
      item.level < level + levelNum,
    );
    if (
      order != item.order &&
      level <= item.level &&
      item.level < level + levelNum
    ) {
      return item.level;
    } else {
      continue;
    }
  }
  return false;
};

const formatTime = (ts) => new Date(ts).toLocaleTimeString("zh-CN");
</script>

<style scoped lang="scss">
.settings {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: var(--spacing-sm);
  margin-bottom: var(--spacing-md);

  .label {
    flex-shrink: 0;
  }
}

.action-row {
  margin: auto;
  width: 100%;
}
.hero-item {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--spacing-md);
}
.hero-property {
  display: flex;
  gap: var(--spacing-md);
  align-items: center;
  justify-content: center;

  .current-property {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-md);
  }
}
.button-area {
  .input-area {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: var(--spacing-md);
    margin: var(--spacing-sm);
    .label {
      flex-shrink: 0;
    }
  }
  .button-group {
    button {
      width: 100%;
      margin-top: var(--spacing-sm);
    }
  }
}
</style>
