/**
 * useBluetooth — Vue 3 Composable（原生 App 版）
 *
 * 新增功能：
 *  - Android 运行时蓝牙/位置权限申请
 *  - 按设备名称关键字过滤扫描结果
 *  - 发现名称匹配设备后自动连接
 */

import { ref, reactive, computed } from 'vue'
import { bufferToHex, bufferToString, stringToBuffer, extractResponse } from './protocol.js'

export function useBluetooth() {

  // ── 状态 ──────────────────────────────────────────────────────────────────
  const scanning = ref(false)
  const connected = ref(false)
  const connecting = ref(false)
  const statusText = ref('未连接')
  const allDevices = ref([])   // 全部扫描到的设备
  const logs = ref([])

  // 内部连接信息
  const conn = reactive({
    deviceId: '',
    serviceId: '',
    writeCharId: '',
    notifyCharId: '',
    writeType: '',       // 'write' | 'writeNoResponse' | '' (空=不传该字段)
    writeTypeVerified: false, // 是否已通过实际写入验证过 writeType
  })

  // 接收缓冲 & 等待队列
  let recvBuffer = ''
  const pendingResolvers = []

  // 设备就绪握手：等待 Python 发出 +ok=READY（证明 BlueZ StartNotify 已生效）
  let _deviceReadyResolve = null

  // ── 工具：延迟 ────────────────────────────────────────────────────────────
  const _delay = (ms) => new Promise(r => setTimeout(r, ms))

  // ── 工具：UUID 标准化（去掉连字符、转大写）──────────────────────────────────
  // Android 部分机型回调 UUID 不含连字符，必须统一格式再比较
  const _normUuid = (uuid) => (uuid || '').replace(/-/g, '').toUpperCase()

  // ── 日志 ──────────────────────────────────────────────────────────────────
  function addLog(type, content) {
    const time = new Date().toLocaleTimeString()
    logs.value.unshift({ type, time, content })
    if (logs.value.length > 300) logs.value.length = 300
  }

  function clearLog() { logs.value = [] }

  // ── 权限申请（Android 运行时） ─────────────────────────────────────────────
  /**
   * Android 6-11 扫描 BLE 需要位置权限；Android 12+ 需要 BLUETOOTH_SCAN/CONNECT。
   * 在 plus 环境（打包 App）下动态申请，避免因权限缺失导致扫描失败。
   * @returns {Promise<boolean>} 是否获得了所需权限
   */
  function requestBluetoothPermissions() {
    return new Promise((resolve) => {
      // H5 / 小程序环境：跳过
      if (typeof plus === 'undefined') {
        resolve(true)
        return
      }

      const android = plus.android
      if (!android) { resolve(true); return }

      // 根据系统版本选择权限列表
      // ✅ 正确方式：importClass 获取静态字段 SDK_INT
      let sdkInt = 0
      try {
        const VersionClass = plus.android.importClass('android.os.Build$VERSION')
        sdkInt = VersionClass ? VersionClass.SDK_INT : 0
      } catch (e) {
        // 兜底：通过系统版本字符串粗略判断
        const osVer = (plus.os.version || '').split('.')
        const major = parseInt(osVer[0]) || 0
        // Android 12 对应版本号 12，SDK_INT 31
        sdkInt = major >= 12 ? 31 : (major >= 6 ? 23 : 0)
        addLog('warn', `SDK_INT 获取失败，使用估算值：${sdkInt}`)
      }

      let perms = []

      if (sdkInt >= 31) {
        // Android 12+
        perms = [
          'android.permission.BLUETOOTH_SCAN',
          'android.permission.BLUETOOTH_CONNECT',
        ]
      } else {
        // Android 6~11：BLE 扫描强依赖位置权限
        perms = [
          'android.permission.ACCESS_FINE_LOCATION',
          'android.permission.ACCESS_COARSE_LOCATION',
        ]
      }

      // 过滤已有权限
      const needed = perms.filter(p => !android.checkPermission(p))
      if (needed.length === 0) {
        addLog('info', '蓝牙/位置权限已具备')
        resolve(true)
        return
      }

      addLog('info', `申请权限：${needed.join(', ')}`)
      android.requestPermissions(
        needed,
        (result) => {
          const denied = result.deniedAlways?.length || result.denied?.length
          if (denied) {
            addLog('warn', `部分权限被拒绝，扫描可能受限`)
            resolve(false)
          } else {
            addLog('info', '权限申请成功')
            resolve(true)
          }
        },
        (err) => {
          addLog('error', `权限申请失败：${err.message}`)
          resolve(false)
        }
      )
    })
  }

  // ── 打开蓝牙适配器 ────────────────────────────────────────────────────────
  async function openAdapter() {
    await requestBluetoothPermissions()

    return new Promise((resolve, reject) => {
      uni.openBluetoothAdapter({
        success: () => {
          addLog('info', '蓝牙适配器已打开')
          resolve()
        },
        fail: (err) => {
          // 常见错误码说明
          const codeMap = {
            10000: '未初始化蓝牙适配器',
            10001: '请先开启手机蓝牙',
            10002: '未找到蓝牙设备',
            10003: '连接失败',
            10012: '连接超时',
          }
          const code = err?.code || err?.errCode
          const hint = codeMap[code] || err?.errMsg || '打开蓝牙失败'
          addLog('error', `[${code}] ${hint}`)
          reject(new Error(hint))
        }
      })
    })
  }

  // ── 扫描 ──────────────────────────────────────────────────────────────────
  /**
   * 启动扫描
   * @param {string}   nameFilter   设备名称关键字（'' 则扫描全部）
   * @param {Function} onMatch      回调：发现名称匹配的设备时触发
   */
  function startScan(nameFilter, onMatch) {
    allDevices.value = []
    scanning.value = true
    statusText.value = nameFilter ? `扫描中（名称含"${nameFilter}"）…` : '扫描全部设备…'

    return new Promise((resolve, reject) => {
      uni.startBluetoothDevicesDiscovery({
        allowDuplicatesKey: false,
        success: () => {
          addLog('info', nameFilter ? `扫描启动，名称过滤：${nameFilter}` : '扫描启动（全部设备）')

          uni.onBluetoothDeviceFound(({ devices }) => {
            for (const dev of devices) {
              // 跳过已存在
              const exists = allDevices.value.some(d => d.deviceId === dev.deviceId)
              if (!exists) {
                // 标记是否命中名称过滤（同时检查 name 和 localName，bless/部分设备只填 localName）
                const devName = dev.name || dev.localName || ''
                dev._matched = !nameFilter ||
                  !!(dev.name?.includes(nameFilter)) ||
                  !!(dev.localName?.includes(nameFilter))
                allDevices.value.push(dev)
                const svcUuids = dev.advertisServiceUUIDs || []
                const svcStr = svcUuids.length
                  ? ` | SVC:[${svcUuids.map(u => u.substring(0, 8) + '…').join(', ')}]`
                  : ''
                addLog(
                  dev._matched ? 'success' : 'info',
                  `${dev._matched ? '★ 匹配 ' : ''}发现：${devName || '(无名)'} [${dev.deviceId}] RSSI:${dev.RSSI}dBm${svcStr}`
                )
                if (dev._matched) {
                  onMatch && onMatch(dev)
                }
              } else {
                // 更新 RSSI
                const idx = allDevices.value.findIndex(d => d.deviceId === dev.deviceId)
                if (idx >= 0) allDevices.value[idx].RSSI = dev.RSSI
              }
            }
          })
          resolve()
        },
        fail: (err) => {
          scanning.value = false
          const msg = err?.errMsg || '扫描启动失败'
          addLog('error', msg)
          reject(new Error(msg))
        }
      })
    })
  }

  function stopScan() {
    if (!scanning.value) return
    uni.stopBluetoothDevicesDiscovery({})
    scanning.value = false
    addLog('info', `扫描停止，共发现 ${allDevices.value.length} 台设备`)
  }

  // ── 过滤后的设备列表（供 UI 使用） ────────────────────────────────────────
  /** 匹配名称的设备排在最前面 */
  const sortedDevices = computed(() => {
    return [...allDevices.value].sort((a, b) => {
      if (a._matched && !b._matched) return -1
      if (!a._matched && b._matched) return 1
      return (b.RSSI || -100) - (a.RSSI || -100)  // RSSI 降序（信号强的靠前）
    })
  })

  // ── 连接 ──────────────────────────────────────────────────────────────────
  async function connect(deviceId) {
    if (connecting.value || connected.value) return
    connecting.value = true
    statusText.value = '连接中…'
    addLog('info', `正在连接：${deviceId}`)
    stopScan()

    try {
      await _bleConnect(deviceId)
      conn.deviceId = deviceId

      // ① 断开监听提前注册（防止在初始化期间断开丢失事件）
      uni.onBLEConnectionStateChange(({ deviceId: id, connected: c }) => {
        if (id !== conn.deviceId) return
        if (!c) _handleDisconnect()
      })

      // ② Android BLE：连接成功后等待底层 GATT 协议栈稳定
      addLog('info', '[CONN] 等待 GATT 稳定（300ms）…')
      await _delay(300)

      // ③ 协商 MTU（Android 默认 MTU=23，有效载荷仅 20B；协商后最高 512B）
      await _requestMtu()

      // ④ 发现服务与特征
      await _discoverChars()

      // ⑤ 关键：先挂载接收回调，再开启通知
      //    顺序颠倒会导致：CCCD 写入成功后设备立刻推送首帧，
      //    而此时 onBLECharacteristicValueChange 尚未注册，首帧永久丢失
      _startReceiving()
      addLog('info', '[CONN] 接收回调已挂载，开始订阅通知…')

      await _enableNotifyWithRetry()

      // ⑥ 等待设备就绪握手（+ok=READY），以确认 BlueZ StartNotify 已生效
      //
      // 背景：BlueZ GATT Server（test_ble.py）在 StartNotify 回调中主动发送
      //      "+ok=READY\r\n\r\n"。若 App 收到该帧，说明：
      //        a) Android CCCD 写入已被 BlueZ 处理
      //        b) Python self.notifying = True（后续 notify 正常）
      //        c) 通知信道端到端已打通
      //
      // 若 2s 内未收到（如普通商用设备不发送此帧），则尝试重新订阅一次
      // （修复 BlueZ Issue #757：CCCD 偶发未被处理的时序 Bug）
      addLog('info', '[CONN] 等待设备就绪信号（+ok=READY，最多 2s）…')
      const ready1 = await _waitForDeviceReady(2000)
      if (!ready1) {
        addLog('warn', '[CONN] 未收到 +ok=READY，尝试重新订阅通知（BlueZ CCCD 时序修复）…')
        await _disableNotify()
        await _delay(500)
        await _enableNotifyWithRetry()
        addLog('info', '[CONN] 重新订阅后再等 1.5s…')
        const ready2 = await _waitForDeviceReady(1500)
        if (ready2) {
          addLog('success', '[CONN] 重新订阅成功，设备已就绪（+ok=READY）')
        } else {
          addLog('warn', '[CONN] 仍未收到就绪信号（普通商用设备无此信号属正常），继续连接')
          addLog('warn', '[CONN] 若使用 test_ble.py 测试，请确认：① Python 脚本已运行 ② bluetoothctl 已广播 ③ 无防火墙阻断 dbus')
        }
      }

      connected.value = true
      connecting.value = false
      const name = allDevices.value.find(d => d.deviceId === deviceId)?.name || deviceId
      statusText.value = `已连接：${name}`
      addLog('success', `[CONN] 连接就绪 → ${name}`)
    } catch (err) {
      connecting.value = false
      statusText.value = `连接失败：${err.message}`
      addLog('error', err.message)
      throw err
    }
  }

  // ── MTU 协商（Android 专用，iOS 自动协商无需手动调用）────────────────────
  function _requestMtu() {
    return new Promise(resolve => {
      if (typeof uni.setBLEMTU !== 'function') {
        addLog('info', '[MTU] API 不存在，跳过协商（默认 20B/包）')
        resolve(20)
        return
      }
      uni.setBLEMTU({
        deviceId: conn.deviceId,
        mtu: 512,
        success: (res) => {
          const mtu = res?.mtu ?? 512
          addLog('info', `[MTU] 协商成功：${mtu} bytes/包`)
          resolve(mtu)
        },
        fail: (err) => {
          addLog('warn', `[MTU] 协商失败（${err?.errMsg || '未知'}），使用默认 20B/包`)
          resolve(20)
        }
      })
    })
  }

  function _bleConnect(deviceId) {
    return new Promise((resolve, reject) => {
      uni.createBLEConnection({
        deviceId,
        success: resolve,
        fail: (err) => reject(new Error(err?.errMsg || '连接失败'))
      })
    })
  }

  async function _discoverChars() {
    const { services } = await new Promise((resolve, reject) => {
      uni.getBLEDeviceServices({
        deviceId: conn.deviceId,
        success: resolve,
        fail: (err) => reject(new Error(err?.errMsg || '获取服务失败'))
      })
    })

    addLog('info', `发现 ${services.length} 个 GATT 服务`)

    // 优先检查自定义（非标准 Bluetooth SIG）服务
    // 标准服务 UUID 形如 0000XXXX-0000-1000-8000-00805F9B34FB
    // 自定义服务（如 bless 创建的 12345678-...）应排在前面，
    // 避免设备上其他标准服务（如 0000184C-...）被提前选中
    const _isStdUuid = (uuid) =>
      (uuid || '').toUpperCase().endsWith('-0000-1000-8000-00805F9B34FB')
    const sortedServices = [...services].sort((a, b) => {
      const aStd = _isStdUuid(a.uuid), bStd = _isStdUuid(b.uuid)
      if (!aStd && bStd) return -1   // 自定义在前
      if (aStd && !bStd) return 1
      return 0
    })

    const candidates = []   // 收集所有具备 write+notify 特征的候选服务

    for (const svc of sortedServices) {
      // 跳过标准 GAP / GATT 系统服务，只扫描应用层服务
      const uuidUpper = svc.uuid.toUpperCase()
      if (uuidUpper.startsWith('00001800') || uuidUpper.startsWith('00001801')) {
        addLog('info', `[DISC] 跳过系统服务：${svc.uuid.substring(0, 8)}…`)
        continue
      }

      const { characteristics } = await new Promise((resolve, reject) => {
        uni.getBLEDeviceCharacteristics({
          deviceId: conn.deviceId,
          serviceId: svc.uuid,
          success: resolve,
          fail: (err) => reject(new Error(err?.errMsg || '获取特征失败'))
        })
      })

      addLog('info', `[DISC] 服务 ${svc.uuid.substring(0, 8)}… 含 ${characteristics.length} 个特征`)

      for (const c of characteristics) {
        const p = c.properties
        const flags = [
          p.read            && 'READ',
          p.write           && 'WRITE',
          p.writeNoResponse && 'WRITE_NR',
          p.notify          && 'NOTIFY',
          p.indicate        && 'INDICATE',
        ].filter(Boolean).join('|')
        addLog('info', `[DISC]   ${c.uuid.substring(0, 8)}… [${flags}]`)
      }

      // ── 同一服务内匹配 write + notify 特征 ──────────────────────────────
      // 优先选同时具备 writeNoResponse + notify 的"双用特征"（透传模块常见模式）
      let writeChar  = null
      let notifyChar = null

      // 第一优先：找同时支持 writeNoResponse 和 notify 的特征（单特征双向）
      for (const c of characteristics) {
        if (c.properties.writeNoResponse && (c.properties.notify || c.properties.indicate)) {
          writeChar  = c
          notifyChar = c
          break
        }
      }

      // 第二优先：找同时支持 write 和 notify 的特征
      if (!writeChar) {
        for (const c of characteristics) {
          if (c.properties.write && (c.properties.notify || c.properties.indicate)) {
            writeChar  = c
            notifyChar = c
            break
          }
        }
      }

      // 第三优先：write / notify 分属不同特征
      if (!writeChar) {
        for (const c of characteristics) {
          if ((c.properties.notify || c.properties.indicate) && !notifyChar) notifyChar = c
          // 优先 writeNoResponse（无响应延迟低，透传模块推荐）
          if (!writeChar) {
            if (c.properties.writeNoResponse) writeChar = c
            else if (c.properties.write)      writeChar = c
          }
        }
      }

      if (notifyChar && writeChar) {
        candidates.push({ svc, writeChar, notifyChar })
        addLog('info', `[DISC] 候选服务: ${svc.uuid} | WriteChar: ${writeChar.uuid}`)
      }
    }

    if (candidates.length === 0) {
      throw new Error('未找到 UART 透传特征（需同时具备 write + notify 特征）')
    }

    // ── 多个候选服务时让用户选择 ──────────────────────────────────────────────
    let chosen = candidates[0]
    if (candidates.length > 1) {
      addLog('info', `[DISC] 发现 ${candidates.length} 个可用服务，等待用户选择…`)
      const idx = await new Promise(resolve => {
        uni.showActionSheet({
          title: '发现多个可用 BLE 服务，请选择',
          itemList: candidates.map(c =>
            (_isStdUuid(c.svc.uuid)
              ? c.svc.uuid.substring(4, 8).toUpperCase()   // 标准服务显示4位代码
              : c.svc.uuid.substring(0, 8).toUpperCase()   // 自定义服务显示前8位
            ) + '… | Char:' + c.writeChar.uuid.substring(0, 8) + '…'
          ),
          success: res => resolve(res.tapIndex),
          fail:    ()  => resolve(0),   // 取消则默认选第一个
        })
      })
      chosen = candidates[idx]
      addLog('info', `[DISC] 用户选择了第 ${idx + 1} 个服务`)
    }

    // ── 应用选中结果 ───────────────────────────────────────────────────────────
    conn.serviceId    = chosen.svc.uuid
    conn.notifyCharId = chosen.notifyChar.uuid
    conn.writeCharId  = chosen.writeChar.uuid
    conn.writeType         = 'writeNoResponse'
    conn.writeTypeVerified = false

    const propStr = chosen.writeChar.properties.writeNoResponse ? 'writeNoResponse' :
                    chosen.writeChar.properties.write            ? 'write(属性)→强制用writeNoResponse' : '?'
    const shared  = chosen.writeChar.uuid === chosen.notifyChar.uuid ? ' [TX/RX同一特征]' : ''
    addLog('info', `[DISC] ✓ 选定服务: ${chosen.svc.uuid}`)
    addLog('info', `[DISC] ✓ WriteChar: ${chosen.writeChar.uuid} | 上报属性:${propStr} | 实际发送:writeNoResponse${shared}`)
    addLog('info', `[DISC] ✓ NotifyChar: ${chosen.notifyChar.uuid}${shared}`)
  }

  function _enableNotify() {
    // 打印完整 UUID，用于与设备 GATT 表对比
    addLog('info', `[NOTIFY] 订阅通知 | serviceId: ${conn.serviceId} | charId: ${conn.notifyCharId}`)
    return new Promise((resolve, reject) => {
      uni.notifyBLECharacteristicValueChange({
        deviceId:         conn.deviceId,
        serviceId:        conn.serviceId,
        characteristicId: conn.notifyCharId,
        state: true,
        success: () => {
          addLog('success', `[NOTIFY] CCCD 写入成功（API层），硬件层稍后生效`)
          resolve()
        },
        fail: (err) => {
          const msg  = err?.errMsg || '未知错误'
          const code = String(err?.errCode || err?.code || '')
          let hint = ''
          if (code === '10006' || msg.includes('10006')) hint = '（该特征不支持 NOTIFY/INDICATE，请检查 UUID）'
          else if (code === '10003' || msg.includes('10003')) hint = '（连接已断开）'
          else if (msg.toLowerCase().includes('permission'))  hint = '（权限不足）'
          addLog('error', `[NOTIFY] 订阅失败 [${code}]: ${msg}${hint}`)
          reject(new Error(`${msg}${hint}`))
        }
      })
    })
  }

  // _enableNotify 重试包装：Android CCCD 写入偶发失败，最多重试 3 次
  async function _enableNotifyWithRetry() {
    const MAX = 3
    for (let i = 1; i <= MAX; i++) {
      try {
        await _enableNotify()
        return
      } catch (err) {
        addLog('warn', `[NOTIFY] 第 ${i}/${MAX} 次失败：${err.message}`)
        if (i < MAX) {
          addLog('info', `[NOTIFY] 等待 400ms 后重试…`)
          await _delay(400)
        } else {
          throw new Error(`开启通知失败（已重试 ${MAX} 次）：${err.message}`)
        }
      }
    }
  }

  // ── 等待设备就绪握手（+ok=READY）─────────────────────────────────────────
  /**
   * 挂起等待，直到 _dispatchResponse 通知收到了 +ok=READY，或超时返回 false。
   * @param {number} timeout ms
   * @returns {Promise<boolean>}
   */
  function _waitForDeviceReady(timeout = 2000) {
    return new Promise(resolve => {
      // 如果上一次等待还未清除，先 reject 掉（正常不应发生）
      if (_deviceReadyResolve) _deviceReadyResolve = null

      const timer = setTimeout(() => {
        _deviceReadyResolve = null
        resolve(false)
      }, timeout)

      _deviceReadyResolve = () => {
        clearTimeout(timer)
        _deviceReadyResolve = null
        resolve(true)
      }
    })
  }

  // ── 取消通知订阅（用于重订阅流程）────────────────────────────────────────
  function _disableNotify() {
    return new Promise(resolve => {
      uni.notifyBLECharacteristicValueChange({
        deviceId:         conn.deviceId,
        serviceId:        conn.serviceId,
        characteristicId: conn.notifyCharId,
        state: false,
        success: () => {
          addLog('info', '[NOTIFY] 已取消订阅（为重订阅做准备）')
          resolve()
        },
        fail: () => resolve()   // 取消失败不阻断流程
      })
    })
  }

  function _startReceiving() {
    const expectedUuid = _normUuid(conn.notifyCharId)
    // 打印完整 UUID，方便与设备回调的 characteristicId 对比
    addLog('info', `[RECV] 注册通知监听 | 期望特征完整UUID: ${conn.notifyCharId}`)

    uni.onBLECharacteristicValueChange((res) => {
      const characteristicId = res.characteristicId || ''
      const value            = res.value
      const receivedUuid     = _normUuid(characteristicId)

      // ── 诊断：始终打印收到的 characteristicId ─────────────────────────────
      // 关键日志：若看到此行说明回调已触发，可对比 UUID 是否一致
      addLog('recv', `← 通知触发 | char: ${characteristicId} | ${value.byteLength}B`)

      // ── UUID 差异：只记录不拦截 ────────────────────────────────────────────
      // 根本原因：Android 不同机型/SDK版本回调 UUID 格式不统一（大小写/连字符），
      // 强过滤会造成所有通知被丢弃（缓冲区永远为0）。
      // 修复策略：接受所有来自已连接设备的通知，由协议层（extractResponse）验证内容合法性。
      if (receivedUuid !== expectedUuid) {
        addLog('warn', `[RECV] UUID格式差异(不阻断) | 收到:${characteristicId} | 期望:${conn.notifyCharId}`)
        // !! 不 return，继续处理数据 !!
      }

      const hexChunk = bufferToHex(value)
      const chunk    = bufferToString(value)
      recvBuffer    += chunk

      addLog('recv', `← [${value.byteLength}B] HEX: ${hexChunk}  TXT: ${chunk.replace(/[\r\n]/g, '↵')}`)

      // 缓冲区溢出保护
      if (recvBuffer.length > 2048) {
        addLog('warn', `[BUF] 缓冲区超限(${recvBuffer.length}B)，已清空`)
        recvBuffer = ''
        return
      }

      addLog('info', `[BUF] 当前缓冲(${recvBuffer.length}B)：${recvBuffer.replace(/\r/g, '\\r').replace(/\n/g, '\\n')}`)

      const { response, remaining } = extractResponse(recvBuffer)
      if (response !== null) {
        recvBuffer = remaining
        addLog('info', `[BUF] 帧提取成功，剩余缓冲：${remaining.length}B`)
        _dispatchResponse(response)
      } else {
        addLog('info', `[BUF] 帧不完整，继续等待…`)
      }
    })
  }

  function _dispatchResponse(response) {
    addLog('recv-ok', `[FRAME] 完整帧：${response}`)
    const trimmed = response.trim()

    // ── +ok=READY：设备就绪握手帧 ────────────────────────────────────────────
    // Python test_ble.py 在 StartNotify 回调中发送此帧，
    // 证明 BlueZ 已处理 CCCD 写入，通知信道端到端已打通。
    // 不投入 pendingResolvers 队列，而是唤醒 _waitForDeviceReady。
    if (trimmed === '+ok=READY' || trimmed.startsWith('+ok=READY')) {
      addLog('success', '[DEVICE] 设备已就绪（+ok=READY 握手成功，通知信道确认可用）')
      if (_deviceReadyResolve) {
        _deviceReadyResolve()   // 解除 _waitForDeviceReady 阻塞
      }
      return  // 不进入普通命令队列
    }

    // ── 普通响应帧 ─────────────────────────────────────────────────────────
    if (pendingResolvers.length > 0) {
      const { resolve, timer } = pendingResolvers.shift()
      clearTimeout(timer)
      addLog('success', `[DISPATCH] 已分发响应（剩余等待：${pendingResolvers.length}）`)
      resolve(response)
    } else {
      addLog('warn', `[DISPATCH] 收到帧但无等待者（已超时或未发指令），帧已丢弃：${trimmed}`)
    }
  }

  function _handleDisconnect() {
    connected.value = false
    connecting.value = false
    statusText.value = '连接已断开'
    addLog('warn', '蓝牙连接已断开')
    while (pendingResolvers.length > 0) {
      const { reject, timer } = pendingResolvers.shift()
      clearTimeout(timer)
      reject(new Error('连接已断开'))
    }
    recvBuffer = ''
    // 重置 writeType 探测状态，下次连接重新探测
    conn.writeType = ''
    conn.writeTypeVerified = false
    // 清理握手等待（断开时如果还在等待 +ok=READY，立即 resolve(false)）
    if (_deviceReadyResolve) {
      _deviceReadyResolve = null
    }
  }

  // ── 发送 AT 指令 ──────────────────────────────────────────────────────────
  /**
   * @param {string} cmd       完整 AT 指令（含末尾 \r）
   * @param {number} timeoutMs 超时毫秒
   * @returns {Promise<string>}
   */
  function sendCommand(cmd, timeoutMs = 5000) {
    addLog('info', `[CMD] 提交指令，队列深度：${pendingResolvers.length + 1}，超时：${timeoutMs}ms`)
    return new Promise((resolve, reject) => {
      let readFallbackTimer = null

      const timer = setTimeout(() => {
        if (readFallbackTimer) clearTimeout(readFallbackTimer)
        const idx = pendingResolvers.findIndex(r => r.resolve === resolve)
        if (idx >= 0) pendingResolvers.splice(idx, 1)
        const bufSnap = recvBuffer.replace(/\r/g, '\\r').replace(/\n/g, '\\n')
        addLog('error', `[TIMEOUT] ${timeoutMs}ms 超时！缓冲区(${recvBuffer.length}B)：${bufSnap || '(空)'}`)
        reject(new Error(`指令超时 (${timeoutMs}ms)`))
      }, timeoutMs)

      pendingResolvers.push({ resolve, reject, timer })
      _writeChunked(cmd).then(() => {
        // ── READ 兜底：写入成功 1500ms 后若仍未收到通知，主动发起 BLE READ ──
        // 背景：Windows bless 外设侧 update_value 的 Notify 在部分适配器上
        //       无法可靠推送到 Android 客户端（MTU 超限或订阅追踪问题）。
        // 原理：readBLECharacteristicValue 会触发 onBLECharacteristicValueChange，
        //       Python read_request_func 返回 char.value（已被 _notify_sender 更新），
        //       走已有的 recvBuffer → extractResponse → _dispatchResponse 管道。
        readFallbackTimer = setTimeout(() => {
          if (!pendingResolvers.some(r => r.resolve === resolve)) return  // 已由通知解决
          addLog('info', '[FALLBACK] 未收到通知，主动 READ 读取特征值…')
          uni.readBLECharacteristicValue({
            deviceId:         conn.deviceId,
            serviceId:        conn.serviceId,
            characteristicId: conn.writeCharId,
            success: () => addLog('info', '[FALLBACK] READ 请求已发送，等待 onBLECharacteristicValueChange'),
            fail: (err) => addLog('warn', `[FALLBACK] READ 失败：${err?.errMsg}`)
          })
        }, 1500)
      }).catch(err => {
        clearTimeout(timer)
        if (readFallbackTimer) clearTimeout(readFallbackTimer)
        const idx = pendingResolvers.findIndex(r => r.resolve === resolve)
        if (idx >= 0) pendingResolvers.splice(idx, 1)
        addLog('error', `[CMD] 写入失败：${err.message}`)
        reject(err)
      })
    })
  }

  /**
   * 将一次 uni.writeBLECharacteristicValue 封装为 Promise。
   * @param {object} params  完整参数对象（含或不含 writeType）
   */
  function _bleWrite(params) {
    return new Promise((resolve, reject) => {
      uni.writeBLECharacteristicValue({
        ...params,
        success: () => resolve(),
        fail: (err) => reject(err),
      })
    })
  }

  /**
   * 单块写入，自动探测并缓存有效的 writeType，失败时顺序 fallback：
   *   1. writeNoResponse（首选，BLE MIDI/UART 透传设备均使用此模式）
   *   2. 不传 writeType（交由底层 SDK 默认行为决定）
   *   3. write（带 ATT 响应，保底）
   *
   * conn.writeType 初始值固定为 'writeNoResponse'（由 _discoverChars 设置），
   * 首次成功后缓存结果，后续写入直接跳过探测。
   */
  async function _writeOneChunk(chunk) {
    const base = {
      deviceId: conn.deviceId,
      serviceId: conn.serviceId,
      characteristicId: conn.writeCharId,
      value: chunk,
    }

    const isNotSupport = (err) => {
      const msg = (err?.errMsg || err?.message || '').toLowerCase()
      return msg.includes('not support') || msg.includes('notsupported')
    }

    // 已验证过，直接用缓存方式
    if (conn.writeTypeVerified) {
      const params = conn.writeType ? { ...base, writeType: conn.writeType } : base
      await _bleWrite(params)
      return
    }

    // 探测阶段：顺序尝试三种方式
    const altType = conn.writeType === 'write' ? 'writeNoResponse' : 'write'
    const candidates = [
      { params: { ...base, writeType: conn.writeType }, label: `writeType="${conn.writeType}"` },
      { params: base,                                    label: '不传 writeType'              },
      { params: { ...base, writeType: altType },         label: `writeType="${altType}"`      },
    ]

    for (const { params, label } of candidates) {
      try {
        await _bleWrite(params)
        // 成功 → 缓存
        conn.writeType = params.writeType || ''
        conn.writeTypeVerified = true
        if (label !== `writeType="${candidates[0].params.writeType}"`) {
          addLog('info', `写入方式已切换并缓存：${label}`)
        }
        return
      } catch (err) {
        if (isNotSupport(err)) {
          addLog('warn', `${label} 不支持，尝试下一种…`)
          continue
        }
        // 非 "not support" 错误，直接抛出
        throw new Error(err?.errMsg || '写入失败')
      }
    }

    throw new Error('writeBLECharacteristicValue 失败：所有写入方式均不被支持')
  }

  async function _writeChunked(str) {
    const buffer      = stringToBuffer(str)
    const CHUNK       = 20
    const totalChunks = Math.ceil(buffer.byteLength / CHUNK)
    addLog('send', `→ ${str.replace('\r', '\\r').trim()}  [${buffer.byteLength}B / ${totalChunks}包]`)
    for (let offset = 0, idx = 1; offset < buffer.byteLength; offset += CHUNK, idx++) {
      const chunk = buffer.slice(offset, offset + CHUNK)
      await _writeOneChunk(chunk)
      addLog('send', `[WRITE] 包 ${idx}/${totalChunks} 写入成功（${chunk.byteLength}B）`)
      // 多包时包间加 20ms 间隔，防止 Android BLE 写队列丢包
      if (idx < totalChunks) await _delay(20)
    }
    addLog('send', `[WRITE] 全部 ${totalChunks} 包发送完成，等待响应…`)
  }

  // ── 断开 ──────────────────────────────────────────────────────────────────
  function disconnect() {
    if (!conn.deviceId) return Promise.resolve()
    return new Promise(resolve => {
      uni.closeBLEConnection({
        deviceId: conn.deviceId,
        complete: () => { _handleDisconnect(); resolve() }
      })
    })
  }

  // ── 导出 ──────────────────────────────────────────────────────────────────
  return {
    scanning,
    connected,
    connecting,
    statusText,
    sortedDevices,   // 排序后的设备列表（matched 优先）
    allDevices,
    logs,
    conn,            // 当前连接的 serviceId / writeCharId / notifyCharId
    openAdapter,
    requestBluetoothPermissions,
    startScan,
    stopScan,
    connect,
    disconnect,
    sendCommand,
    clearLog,
  }
}
