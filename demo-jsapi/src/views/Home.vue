<script setup lang="ts">
import { ref, computed } from 'vue'
import { getCurrentContainer, CONTAINER_LABELS } from '@/utils/env'
import { web2GetUserInfo } from '@/utils/web2'
import { web1GetUserInfo } from '@/utils/web1'

// ─── 环境检测 ──────────────────────────

const container = getCurrentContainer()

const envLabel = computed(() => CONTAINER_LABELS[container])

// ─── 统一调用入口 ────────────────────

const result = ref('')
const isCalling = ref(false)

async function handleGetUserInfo() {
  if (isCalling.value) return
  isCalling.value = true
  result.value = ''

  try {
    let data: UserInfo

    if (container === 'web2') {
      data = web2GetUserInfo()
    } else if (container === 'web1') {
      data = await web1GetUserInfo()
    } else {
      const tip = '⚠️ 当前环境不是 WPS 客户端，无法调用 JSAPI。'
        + '\n请在 WPS 客户端的 webview 中运行本项目。'
      result.value = tip
      return
    }

    result.value = JSON.stringify(data, null, 2)
  } catch (err) {
    result.value = `❌ 错误: ${err instanceof Error ? err.message : String(err)}`
  } finally {
    isCalling.value = false
  }
}
</script>

<template>
  <div class="demo-container">
    <h1>WPS JSAPI Demo</h1>
    <p class="env-info">当前环境：<strong>{{ envLabel }}</strong></p>

    <button :disabled="isCalling || container === 'browser'" @click="handleGetUserInfo">
      {{ isCalling ? '调用中...' : '获取用户信息（getUserInfo）' }}
    </button>

    <pre v-if="result" class="result-box">{{ result }}</pre>
  </div>
</template>

<style scoped>
.demo-container {
  max-width: 600px;
  margin: 40px auto;
  padding: 24px;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
}

h1 {
  font-size: 24px;
  margin-bottom: 12px;
}

.env-info {
  color: #666;
  margin-bottom: 20px;
}

button {
  padding: 10px 24px;
  font-size: 14px;
  cursor: pointer;
  background: #1677ff;
  color: #fff;
  border: none;
  border-radius: 6px;
  transition: background 0.2s;
}

button:hover:not(:disabled) {
  background: #4096ff;
}

button:disabled {
  background: #ccc;
  cursor: not-allowed;
}

.result-box {
  margin-top: 20px;
  padding: 16px;
  background: #f5f5f5;
  border-radius: 8px;
  font-size: 13px;
  line-height: 1.6;
  overflow-x: auto;
  white-space: pre-wrap;
  word-break: break-all;
}
</style>
