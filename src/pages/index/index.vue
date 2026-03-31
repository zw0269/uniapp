<template>
  <view class="page">

    <!-- ── 标题栏 ── -->
    <view class="header">
      <view class="header-left">
        <text class="header-title">逆变器数据监控</text>
        <text class="header-sub">AT+INVDATA BLE 透传</text>
      </view>
      <view class="status-badge" :class="bt.connected.value ? 'badge-ok' : 'badge-off'">
        <view class="status-dot"></view>
        <text class="status-label">{{ bt.connected.value ? '已连接' : '未连接' }}</text>
      </view>
    </view>

    <!-- ── 连接区 ── -->
    <view class="card">
      <text class="card-title">蓝牙连接</text>

      <!-- 名称过滤输入 -->
      <view class="filter-row">
        <view class="filter-icon-wrap">
          <text class="filter-icon">🔍</text>
        </view>
        <input
          class="filter-input"
          v-model="nameFilter"
          placeholder="输入设备名称关键字（留空扫描全部）"
          :disabled="bt.connected.value || bt.scanning.value"
          confirm-type="search"
          @confirm="handleScan"
        />
        <view v-if="nameFilter" class="filter-clear" @tap="nameFilter = ''">
          <text class="filter-clear-icon">✕</text>
        </view>
      </view>

      <!-- 自动连接开关 -->
      <view class="option-row">
        <text class="option-label">发现匹配设备后自动连接</text>
        <switch
          :checked="autoConnect"
          :disabled="bt.connected.value"
          @change="autoConnect = $event.detail.value"
          color="#1a6ef5"
        />
      </view>

      <!-- 操作按钮 -->
      <view class="btn-group">
        <button
          class="btn btn-primary"
          :disabled="bt.connected.value || bt.scanning.value || bt.connecting.value"
          @tap="handleScan"
        >
          {{ bt.scanning.value ? '扫描中…' : '开始扫描' }}
        </button>
        <button
          class="btn btn-secondary"
          v-if="bt.scanning.value"
          @tap="bt.stopScan()"
        >
          停止扫描
        </button>
        <button
          class="btn btn-danger"
          :disabled="!bt.connected.value && !bt.connecting.value"
          v-if="!bt.scanning.value"
          @tap="handleDisconnect"
        >
          {{ bt.connecting.value ? '连接中…' : '断开连接' }}
        </button>
      </view>

      <!-- 状态栏 -->
      <view class="status-bar">
        <text class="status-bar-text">{{ bt.statusText.value }}</text>
        <!-- 连接后展示实际使用的 Service UUID 和 Char UUID -->
        <view v-if="bt.connected.value && bt.conn.serviceId" class="conn-uuid-block">
          <text class="conn-uuid-row" selectable>SVC:  {{ bt.conn.serviceId }}</text>
          <text class="conn-uuid-row" selectable>Char: {{ bt.conn.writeCharId }}</text>
        </view>
      </view>

      <!-- 扫描结果列表 -->
      <view v-if="bt.sortedDevices.value.length > 0 && !bt.connected.value">
        <view class="list-header">
          <text class="list-header-text">
            扫描结果 {{ bt.sortedDevices.value.length }} 台
            <text v-if="matchedCount > 0" class="list-matched">（{{ matchedCount }} 台匹配）</text>
          </text>
        </view>

        <view
          v-for="dev in bt.sortedDevices.value"
          :key="dev.deviceId"
          class="device-item"
          :class="dev._matched ? 'device-item-matched' : ''"
          @tap="handleConnect(dev)"
        >
          <view class="device-left">
            <view class="device-name-row">
              <text v-if="dev._matched" class="device-match-tag">匹配</text>
              <text class="device-name">{{ dev.name || dev.localName || '(未知设备)' }}</text>
            </view>
            <text class="device-id" selectable>{{ dev.deviceId }}</text>
            <!-- 广播 Service UUID 列表 -->
            <view v-if="dev.advertisServiceUUIDs?.length" class="device-svcs">
              <text
                v-for="(uuid, i) in dev.advertisServiceUUIDs"
                :key="i"
                class="device-svc-uuid"
                selectable
              >SVC:{{ uuid }}</text>
            </view>
          </view>
          <view class="device-right">
            <text class="device-rssi" :class="rssiClass(dev.RSSI)">{{ dev.RSSI }} dBm</text>
            <text class="device-connect-hint">点击连接</text>
          </view>
        </view>
      </view>

      <!-- 无结果提示 -->
      <view v-if="bt.scanning.value && bt.sortedDevices.value.length === 0" class="empty-tip">
        <text class="empty-text">扫描中，请确保设备已开机并在附近…</text>
      </view>
    </view>

    <!-- ── 指令区（连接后显示）── -->
    <view class="card" v-if="bt.connected.value">
      <text class="card-title">AT+INVDATA 查询</text>

      <!-- 参数行 -->
      <view class="param-grid">
        <view class="param-cell">
          <text class="param-label">从机地址</text>
          <input class="param-input" v-model.number="cmd.slaveAddr" type="number" />
        </view>
        <view class="param-cell">
          <text class="param-label">起始寄存器(HEX)</text>
          <input class="param-input" v-model="cmd.startRegHex" placeholder="0000" maxlength="4" />
        </view>
        <view class="param-cell">
          <text class="param-label">读取数量</text>
          <input class="param-input" v-model.number="cmd.numRegs" type="number" />
        </view>
      </view>

      <!-- 指令预览 -->
      <view class="cmd-preview">
        <text class="cmd-label">生成指令：</text>
        <text class="cmd-val" selectable>{{ cmdPreview }}</text>
      </view>

      <!-- 操作按钮 -->
      <view class="btn-group">
        <button class="btn btn-success" :disabled="querying" @tap="sendQuery">
          {{ querying ? '查询中…' : '发送查询' }}
        </button>
        <button class="btn btn-info" v-if="!polling" @tap="startPolling">轮询(3s)</button>
        <button class="btn btn-warn" v-else @tap="stopPolling">停止轮询 {{ pollCountdown }}s</button>
      </view>

      <!-- 快捷预设 -->
      <view class="preset-wrap">
        <text class="preset-title">快捷预设：</text>
        <scroll-view scroll-x class="preset-scroll">
          <view class="preset-inner">
            <view
              v-for="p in presets"
              :key="p.name"
              class="preset-tag"
              :class="isActivePreset(p) ? 'preset-tag-active' : ''"
              @tap="applyPreset(p)"
            >
              {{ p.name }}
            </view>
          </view>
        </scroll-view>
      </view>
    </view>

    <!-- ── 解析结果 ── -->
    <view class="card" v-if="result">
      <view v-if="result.success">
        <view class="result-header">
          <text class="card-title" style="margin-bottom:0;">解析结果</text>
          <view class="result-badges">
            <text class="badge" :class="result.crcOk ? 'badge-ok' : 'badge-fail'">
              CRC {{ result.crcOk ? '✓' : '✗' }}
            </text>
            <text class="badge badge-info">FC:{{ result.funcCode?.toString(16).toUpperCase() }}</text>
            <text class="badge badge-info">Addr:{{ result.slaveAddr }}</text>
          </view>
        </view>

        <text class="raw-hex" selectable>原始：{{ result.rawHex }}</text>

        <!-- 寄存器表 -->
        <view class="reg-table" v-if="result.registers?.length">
          <view class="reg-head">
            <text class="rc rc-head">地址</text>
            <text class="rc rc-head">HEX</text>
            <text class="rc rc-head">无符号</text>
            <text class="rc rc-head">有符号</text>
          </view>
          <view
            v-for="(val, idx) in result.registers"
            :key="idx"
            class="reg-row"
            :class="idx % 2 ? '' : 'reg-row-alt'"
          >
            <text class="rc rc-mono">{{ (startRegDec + idx).toString(16).toUpperCase().padStart(4,'0') }}</text>
            <text class="rc rc-mono rc-orange">{{ val.toString(16).toUpperCase().padStart(4,'0') }}</text>
            <text class="rc rc-bold rc-blue">{{ val }}</text>
            <text class="rc rc-signed" :class="toSigned(val) < 0 ? 'rc-red' : 'rc-blue'">{{ toSigned(val) }}</text>
          </view>
        </view>

        <text class="update-ts">更新：{{ lastUpdateTime }}</text>
      </view>

      <!-- 错误 -->
      <view v-else class="error-box">
        <text class="error-msg">✗ {{ result.error }}</text>
      </view>
    </view>

    <!-- ── 通信日志（紧凑预览）── -->
    <view class="card">
      <view class="card-title-row">
        <text class="card-title" style="margin-bottom:0;">通信日志</text>
        <button class="btn-mini" @tap="bt.clearLog()">清除</button>
      </view>
      <scroll-view class="log-wrap" scroll-y>
        <view
          v-for="(e, i) in bt.logs.value"
          :key="i"
          class="log-line"
          :class="'log-' + e.type"
        >
          <text class="log-time">{{ e.time }}</text>
          <text class="log-msg" selectable>{{ e.content }}</text>
        </view>
        <view v-if="!bt.logs.value.length" class="log-empty">暂无日志</view>
      </scroll-view>
    </view>

    <!-- ── 全部日志（底部常驻控制台）── -->
    <view class="log-console">
      <!-- 标题栏 -->
      <view class="lc-header">
        <view class="lc-header-left">
          <view class="lc-dot"></view>
          <text class="lc-title">实时日志</text>
          <view class="lc-badge">
            <text class="lc-badge-text">{{ bt.logs.value.length }}</text>
          </view>
        </view>
        <view class="lc-header-right">
          <!-- 类型筛选 -->
          <view
            v-for="f in logFilters"
            :key="f.key"
            class="lc-filter-tab"
            :class="logFilter === f.key ? 'lc-filter-active' : ''"
            @tap="logFilter = f.key"
          >
            <text class="lc-filter-text">{{ f.label }}</text>
          </view>
          <view class="lc-clear-btn" @tap="bt.clearLog()">
            <text class="lc-clear-text">清空</text>
          </view>
        </view>
      </view>

      <!-- 日志内容 -->
      <scroll-view class="lc-body" scroll-y :scroll-top="0">
        <view
          v-for="(e, i) in filteredLogs"
          :key="i"
          class="lc-line"
          :class="'lc-' + e.type"
        >
          <text class="lc-time">{{ e.time }}</text>
          <view class="lc-type-tag" :class="'lctag-' + e.type">
            <text class="lc-type-text">{{ logTypeLabel(e.type) }}</text>
          </view>
          <text class="lc-msg" selectable>{{ e.content }}</text>
        </view>
        <view v-if="!filteredLogs.length" class="lc-empty">
          <text class="lc-empty-text">{{ logFilter === 'all' ? '暂无日志' : '该类型暂无记录' }}</text>
        </view>
      </scroll-view>
    </view>

    <view style="height:60rpx;"></view>
  </view>
</template>

<script setup>
import { ref, computed, onUnmounted } from 'vue'
import { useBluetooth } from '@/utils/useBluetooth.js'
import { buildReadHoldingCmd, parseInvDataResponse } from '@/utils/protocol.js'

const bt = useBluetooth()

// ── 扫描参数 ───────────────────────────────────────────────────────────────
const nameFilter  = ref('')
const autoConnect = ref(true)

const matchedCount = computed(() =>
  bt.sortedDevices.value.filter(d => d._matched).length
)

function rssiClass(rssi) {
  if (rssi >= -60) return 'rssi-strong'
  if (rssi >= -80) return 'rssi-mid'
  return 'rssi-weak'
}

async function handleScan() {
  try {
    await bt.openAdapter()
    await bt.startScan(nameFilter.value.trim(), (dev) => {
      // 发现匹配设备：空过滤时不自动连接，防止误连到其他设备
      if (autoConnect.value && nameFilter.value.trim()) {
        uni.showToast({ title: `自动连接：${dev.name || dev.deviceId}`, icon: 'none' })
        handleConnect(dev)
      }
    })
  } catch (e) {
    uni.showModal({ title: '错误', content: e.message, showCancel: false })
  }
}

async function handleConnect(dev) {
  try {
    await bt.connect(dev.deviceId)
    uni.showToast({ title: '连接成功', icon: 'success' })
  } catch (e) {
    uni.showModal({ title: '连接失败', content: e.message, showCancel: false })
  }
}

async function handleDisconnect() {
  stopPolling()
  await bt.disconnect()
  uni.showToast({ title: '已断开', icon: 'none' })
}

// ── 查询参数 ───────────────────────────────────────────────────────────────
const cmd = ref({ slaveAddr: 1, startRegHex: '0000', numRegs: 2 })

const startRegDec = computed(() => {
  const n = parseInt(cmd.value.startRegHex, 16)
  return isNaN(n) ? 0 : n
})

// 16 位无符号 → 有符号（Modbus 部分寄存器为有符号值，如温度、电流方向）
function toSigned(u16) {
  return u16 > 0x7FFF ? u16 - 0x10000 : u16
}

const cmdPreview = computed(() => {
  try {
    const startReg = parseInt(cmd.value.startRegHex, 16)
    if (isNaN(startReg)) return '起始寄存器地址无效'
    return buildReadHoldingCmd(cmd.value.slaveAddr, startReg, cmd.value.numRegs)
      .replace('\r', '\\r')
  } catch {
    return '参数错误'
  }
})

// ── 快捷预设 ───────────────────────────────────────────────────────────────
const presets = [
  { name: '运行状态', slaveAddr: 1, startRegHex: '0000', numRegs: 2 },
  { name: '输出电压', slaveAddr: 1, startRegHex: '0004', numRegs: 1 },
  { name: '输出电流', slaveAddr: 1, startRegHex: '0005', numRegs: 1 },
  { name: '输出功率', slaveAddr: 1, startRegHex: '0006', numRegs: 2 },
  { name: 'PV电压',   slaveAddr: 1, startRegHex: '000E', numRegs: 1 },
  { name: 'PV电流',   slaveAddr: 1, startRegHex: '000F', numRegs: 1 },
  { name: '电网频率', slaveAddr: 1, startRegHex: '0014', numRegs: 1 },
  { name: '温度',     slaveAddr: 1, startRegHex: '001A', numRegs: 1 },
]

function applyPreset(p) {
  cmd.value = { slaveAddr: p.slaveAddr, startRegHex: p.startRegHex, numRegs: p.numRegs }
}

function isActivePreset(p) {
  return p.slaveAddr === cmd.value.slaveAddr &&
    p.startRegHex === cmd.value.startRegHex &&
    p.numRegs === cmd.value.numRegs
}

// ── 发送查询 ───────────────────────────────────────────────────────────────
const querying       = ref(false)
const result         = ref(null)
const lastUpdateTime = ref('')

async function sendQuery() {
  if (querying.value) return
  querying.value = true
  try {
    const startReg = parseInt(cmd.value.startRegHex, 16)
    if (isNaN(startReg)) throw new Error('起始寄存器格式错误（需填 HEX，如 0004）')
    const atCmd    = buildReadHoldingCmd(cmd.value.slaveAddr, startReg, cmd.value.numRegs)
    const response = await bt.sendCommand(atCmd, 5000)
    result.value         = parseInvDataResponse(response)
    lastUpdateTime.value = new Date().toLocaleTimeString()
  } catch (e) {
    result.value = { success: false, error: e.message }
  } finally {
    querying.value = false
  }
}

// ── 定时轮询 ───────────────────────────────────────────────────────────────
const polling       = ref(false)
const pollCountdown = ref(3)
let pollTimer = null
let countTimer = null

function startPolling() {
  if (polling.value) return
  polling.value = true
  pollCountdown.value = 3
  sendQuery()
  pollTimer  = setInterval(() => { if (bt.connected.value) sendQuery(); else stopPolling() }, 3000)
  countTimer = setInterval(() => {
    pollCountdown.value = pollCountdown.value <= 1 ? 3 : pollCountdown.value - 1
  }, 1000)
}

function stopPolling() {
  if (!polling.value) return
  polling.value = false
  clearInterval(pollTimer)
  clearInterval(countTimer)
}

onUnmounted(() => {
  stopPolling()
  bt.disconnect()
})

// ── 日志控制台筛选 ──────────────────────────────────────────────────────────
const logFilter = ref('all')
const logFilters = [
  { key: 'all',     label: '全部' },
  { key: 'send',    label: '发送' },
  { key: 'recv',    label: '接收' },
  { key: 'error',   label: '错误' },
]

const filteredLogs = computed(() => {
  if (logFilter.value === 'all') return bt.logs.value
  if (logFilter.value === 'send') return bt.logs.value.filter(e => e.type === 'send')
  if (logFilter.value === 'recv') return bt.logs.value.filter(e => e.type === 'recv' || e.type === 'recv-ok')
  if (logFilter.value === 'error') return bt.logs.value.filter(e => e.type === 'error' || e.type === 'warn')
  return bt.logs.value
})

function logTypeLabel(type) {
  const map = {
    info: 'INFO', send: 'SEND', recv: 'RECV', 'recv-ok': 'FRAME',
    success: ' OK ', warn: 'WARN', error: 'ERR',
  }
  return map[type] || type.toUpperCase()
}
</script>

<style scoped>
/* ── 全局 ── */
.page { background: #F0F2F5; min-height: 100vh; }

/* ── 标题栏 ── */
.header {
  background: linear-gradient(135deg, #1a6ef5 0%, #0d3fa6 100%);
  padding: 56rpx 32rpx 28rpx;
  display: flex; flex-direction: row;
  align-items: center; justify-content: space-between;
}
.header-title { font-size: 38rpx; font-weight: 700; color: #fff; display: block; }
.header-sub   { font-size: 22rpx; color: rgba(255,255,255,.65); display: block; margin-top: 4rpx; }
.status-badge {
  display: flex; flex-direction: row; align-items: center;
  padding: 10rpx 22rpx; border-radius: 40rpx;
  background: rgba(255,255,255,.18);
}
.status-dot   { width: 16rpx; height: 16rpx; border-radius: 50%; margin-right: 10rpx; }
.badge-ok  .status-dot { background: #4cff7a; box-shadow: 0 0 8rpx #4cff7a; }
.badge-off .status-dot { background: #aaa; }
.status-label { font-size: 24rpx; color: #fff; }

/* ── 卡片 ── */
.card {
  background: #fff; margin: 20rpx 24rpx 0;
  border-radius: 20rpx; padding: 28rpx;
  box-shadow: 0 2rpx 16rpx rgba(0,0,0,.06);
}
.card-title { font-size: 30rpx; font-weight: 600; color: #1a1a2e; margin-bottom: 20rpx; display: block; }
.card-title-row {
  display: flex; flex-direction: row;
  align-items: center; justify-content: space-between; margin-bottom: 16rpx;
}

/* ── 名称过滤 ── */
.filter-row {
  display: flex; flex-direction: row; align-items: center;
  background: #f4f6fb; border-radius: 14rpx;
  padding: 0 16rpx; margin-bottom: 16rpx;
  border: 2rpx solid #e8eaf6;
}
.filter-icon-wrap { padding: 14rpx 8rpx 14rpx 0; }
.filter-icon  { font-size: 30rpx; }
.filter-input {
  flex: 1; font-size: 28rpx; color: #333;
  height: 80rpx; line-height: 80rpx; background: transparent;
}
.filter-clear {
  padding: 14rpx 0 14rpx 14rpx;
}
.filter-clear-icon { font-size: 26rpx; color: #aaa; }

/* ── 自动连接开关 ── */
.option-row {
  display: flex; flex-direction: row;
  align-items: center; justify-content: space-between;
  padding: 0 4rpx; margin-bottom: 18rpx;
}
.option-label { font-size: 26rpx; color: #555; }

/* ── 按钮 ── */
.btn-group {
  display: flex; flex-direction: row; gap: 14rpx;
  margin-bottom: 16rpx; flex-wrap: wrap;
}
.btn {
  flex: 1; min-width: 150rpx; height: 80rpx;
  line-height: 80rpx; font-size: 28rpx;
  border-radius: 14rpx; border: none; font-weight: 600;
  padding: 0;
}
.btn[disabled] { opacity: .4; }
.btn-primary   { background: #1a6ef5; color: #fff; }
.btn-secondary { background: #e8eaf6; color: #1a6ef5; }
.btn-danger    { background: #f44336; color: #fff; }
.btn-success   { background: #2e7d32; color: #fff; }
.btn-info      { background: #0288d1; color: #fff; }
.btn-warn      { background: #e65100; color: #fff; }
.btn-mini {
  font-size: 24rpx; color: #1a6ef5;
  border: 2rpx solid #1a6ef5; border-radius: 10rpx;
  background: none; padding: 0 20rpx; height: 56rpx; line-height: 56rpx;
}

/* ── 状态栏 ── */
.status-bar { background: #f0f4ff; border-radius: 10rpx; padding: 14rpx 18rpx; margin-bottom: 16rpx; }
.status-bar-text { font-size: 24rpx; color: #1a6ef5; }
.conn-uuid-block { margin-top: 10rpx; border-top: 1rpx solid #d0daf5; padding-top: 8rpx; }
.conn-uuid-row { font-size: 18rpx; color: #555; display: block; font-family: monospace; word-break: break-all; line-height: 1.6; }

/* ── 设备列表 ── */
.list-header { margin-bottom: 10rpx; }
.list-header-text { font-size: 24rpx; color: #888; }
.list-matched { color: #2e7d32; font-weight: 600; }

.device-item {
  display: flex; flex-direction: row; align-items: center; justify-content: space-between;
  padding: 20rpx 18rpx; border: 2rpx solid #e8eaf6;
  border-radius: 14rpx; margin-bottom: 12rpx;
  background: #f9faff;
}
.device-item-matched {
  border-color: #1a6ef5; background: #f0f4ff;
}
.device-left { flex: 1; }
.device-name-row { display: flex; flex-direction: row; align-items: center; gap: 10rpx; margin-bottom: 4rpx; }
.device-match-tag {
  font-size: 18rpx; color: #fff; background: #1a6ef5;
  border-radius: 6rpx; padding: 2rpx 10rpx; font-weight: 600;
}
.device-name { font-size: 28rpx; font-weight: 600; color: #1a1a2e; }
.device-id   { font-size: 20rpx; color: #999; }
.device-svcs { display: flex; flex-direction: column; gap: 4rpx; margin-top: 6rpx; }
.device-svc-uuid {
  font-size: 18rpx; color: #0277bd; background: #e3f2fd;
  border-radius: 4rpx; padding: 2rpx 8rpx;
  font-family: monospace; word-break: break-all;
}
.device-right { align-items: flex-end; }
.device-rssi { font-size: 24rpx; font-weight: 700; display: block; text-align: right; }
.rssi-strong { color: #2e7d32; }
.rssi-mid    { color: #f57f17; }
.rssi-weak   { color: #c62828; }
.device-connect-hint { font-size: 20rpx; color: #bbb; display: block; text-align: right; margin-top: 4rpx; }

.empty-tip { padding: 30rpx; text-align: center; }
.empty-text { font-size: 26rpx; color: #bbb; }

/* ── 查询参数 ── */
.param-grid {
  display: flex; flex-direction: row; gap: 12rpx; margin-bottom: 16rpx; flex-wrap: wrap;
}
.param-cell { flex: 1; min-width: 160rpx; }
.param-label { font-size: 22rpx; color: #888; display: block; margin-bottom: 6rpx; }
.param-input {
  width: 100%; border: 2rpx solid #e0e0e0; border-radius: 10rpx;
  padding: 10rpx 14rpx; font-size: 26rpx; background: #f9f9f9;
  text-align: center; box-sizing: border-box;
}

/* ── 指令预览 ── */
.cmd-preview {
  background: #1e1e2e; border-radius: 12rpx;
  padding: 16rpx 20rpx; margin-bottom: 18rpx;
  display: flex; flex-direction: row; flex-wrap: wrap; align-items: center; gap: 8rpx;
}
.cmd-label { font-size: 22rpx; color: #666; }
.cmd-val   { font-size: 22rpx; color: #4fc3f7; font-family: monospace; word-break: break-all; flex: 1; }

/* ── 预设 ── */
.preset-wrap { display: flex; flex-direction: row; align-items: center; gap: 10rpx; }
.preset-title { font-size: 24rpx; color: #888; white-space: nowrap; }
.preset-scroll { flex: 1; }
.preset-inner  { display: flex; flex-direction: row; gap: 12rpx; padding: 6rpx 2rpx; }
.preset-tag {
  padding: 10rpx 22rpx; background: #f0f4ff;
  border-radius: 30rpx; font-size: 24rpx; color: #1a6ef5;
  white-space: nowrap; border: 2rpx solid transparent;
}
.preset-tag-active { border-color: #1a6ef5; background: #1a6ef5; color: #fff; }

/* ── 解析结果 ── */
.result-header {
  display: flex; flex-direction: row; align-items: center;
  justify-content: space-between; margin-bottom: 14rpx;
}
.result-badges { display: flex; flex-direction: row; gap: 8rpx; }
.badge { font-size: 20rpx; padding: 4rpx 14rpx; border-radius: 20rpx; font-weight: 700; }
.badge-ok   { background: #e8f5e9; color: #2e7d32; }
.badge-fail { background: #ffebee; color: #c62828; }
.badge-info { background: #e3f2fd; color: #0277bd; }

.raw-hex { font-size: 20rpx; color: #aaa; display: block; margin-bottom: 14rpx; font-family: monospace; }

.reg-table { border: 2rpx solid #e8eaf6; border-radius: 14rpx; overflow: hidden; margin-bottom: 10rpx; }
.reg-head  { display: flex; flex-direction: row; background: #e8eaf6; padding: 12rpx 0; }
.reg-row   { display: flex; flex-direction: row; padding: 14rpx 0; border-top: 1rpx solid #f0f0f0; }
.reg-row-alt { background: #fafafa; }
.rc        { flex: 1; font-size: 22rpx; color: #333; text-align: center; }
.rc-head   { font-size: 20rpx; font-weight: 700; color: #555; }
.rc-mono   { font-family: monospace; }
.rc-bold   { font-weight: 700; }
.rc-blue   { color: #1a6ef5; }
.rc-orange { color: #e65100; }
.rc-red    { color: #c62828; font-weight: 700; }
.rc-signed { font-family: monospace; }

.update-ts { font-size: 20rpx; color: #ccc; display: block; text-align: right; }

.error-box { background: #fff3f3; border: 2rpx solid #ffcdd2; border-radius: 14rpx; padding: 24rpx; }
.error-msg { font-size: 26rpx; color: #c62828; }

/* ── 日志 ── */
.log-wrap {
  height: 400rpx; background: #161625; border-radius: 14rpx; padding: 14rpx;
}
.log-line  { display: flex; flex-direction: row; align-items: flex-start; margin-bottom: 8rpx; gap: 10rpx; }
.log-time  { font-size: 18rpx; color: #444; white-space: nowrap; flex-shrink: 0; padding-top: 2rpx; }
.log-msg   { font-size: 20rpx; font-family: monospace; word-break: break-all; flex: 1; }
.log-info     .log-msg { color: #90caf9; }
.log-send     .log-msg { color: #a5d6a7; }
.log-recv     .log-msg { color: #fff9c4; }
.log-recv-ok  .log-msg { color: #80cbc4; }
.log-success  .log-msg { color: #69f0ae; }
.log-warn     .log-msg { color: #ffcc02; }
.log-error    .log-msg { color: #ef9a9a; }
.log-empty { text-align: center; padding: 40rpx; color: #444; font-size: 24rpx; }

/* ── 底部常驻日志控制台 ── */
.log-console {
  margin-top: 24rpx;
  background: #0b0b18;
  border-top: 2rpx solid #1e2a4a;
}

/* 控制台标题栏 */
.lc-header {
  display: flex; flex-direction: row; align-items: center;
  justify-content: space-between;
  padding: 18rpx 24rpx;
  background: #111128;
  border-bottom: 1rpx solid #1e2a4a;
}
.lc-header-left  { display: flex; flex-direction: row; align-items: center; gap: 12rpx; }
.lc-header-right { display: flex; flex-direction: row; align-items: center; gap: 10rpx; flex-wrap: wrap; }

.lc-dot {
  width: 14rpx; height: 14rpx; border-radius: 50%;
  background: #4cff7a; box-shadow: 0 0 10rpx #4cff7a;
}
.lc-title { font-size: 26rpx; font-weight: 700; color: #7c9eff; }
.lc-badge {
  background: #1e2a4a; border-radius: 20rpx; padding: 2rpx 14rpx;
}
.lc-badge-text { font-size: 20rpx; color: #7c9eff; }

/* 筛选标签 */
.lc-filter-tab {
  padding: 6rpx 18rpx;
  border-radius: 20rpx;
  border: 1rpx solid #2a2a4a;
}
.lc-filter-active { background: #1a6ef5; border-color: #1a6ef5; }
.lc-filter-text { font-size: 22rpx; color: #888; }
.lc-filter-active .lc-filter-text { color: #fff; }

.lc-clear-btn {
  padding: 6rpx 18rpx;
  border-radius: 20rpx;
  border: 1rpx solid #3a1a1a;
}
.lc-clear-text { font-size: 22rpx; color: #c62828; }

/* 日志内容区 */
.lc-body {
  height: 700rpx;
  padding: 10rpx 0;
}

/* 单行日志 */
.lc-line {
  display: flex; flex-direction: row; align-items: flex-start;
  padding: 7rpx 20rpx; gap: 10rpx;
  border-bottom: 1rpx solid #0f0f20;
}
.lc-time {
  font-size: 18rpx; color: #333; white-space: nowrap;
  flex-shrink: 0; padding-top: 3rpx; font-family: monospace;
}

/* 类型标签 */
.lc-type-tag {
  flex-shrink: 0; width: 90rpx; text-align: center;
  border-radius: 6rpx; padding: 1rpx 0;
}
.lc-type-text { font-size: 18rpx; font-weight: 700; font-family: monospace; }

.lctag-info     { background: #0d1a2e; } .lc-info     .lc-type-text { color: #5c9eff; }
.lctag-send     { background: #0a1e0f; } .lc-send     .lc-type-text { color: #69f0ae; }
.lctag-recv     { background: #1a1a0a; } .lc-recv     .lc-type-text { color: #fff176; }
.lctag-recv-ok  { background: #0a1a18; } .lc-recv-ok  .lc-type-text { color: #4db6ac; }
.lctag-success  { background: #081a0f; } .lc-success  .lc-type-text { color: #00e676; }
.lctag-warn     { background: #1a1400; } .lc-warn     .lc-type-text { color: #ffcc02; }
.lctag-error    { background: #1a0808; } .lc-error    .lc-type-text { color: #ff5252; }

/* 日志内容文字 */
.lc-msg { font-size: 22rpx; font-family: monospace; word-break: break-all; flex: 1; line-height: 1.5; }
.lc-info    .lc-msg { color: #5c7a9e; }
.lc-send    .lc-msg { color: #a5d6a7; }
.lc-recv    .lc-msg { color: #fff59d; }
.lc-recv-ok .lc-msg { color: #80cbc4; }
.lc-success .lc-msg { color: #69f0ae; }
.lc-warn    .lc-msg { color: #ffe082; }
.lc-error   .lc-msg { color: #ef9a9a; }

.lc-empty { text-align: center; padding: 60rpx; }
.lc-empty-text { font-size: 26rpx; color: #2a2a4a; }
</style>
