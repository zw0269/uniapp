// bluetooth/agents/BluetoothAgent.js
import mitt from 'mitt'
import { useBluetoothStore } from '@/stores/bluetooth'

const emitter = mitt()

// ── ScanAgent ──────────────────────────────────────
export const ScanAgent = {
  async start(targetName) {
    await uni.openBluetoothAdapter()
    uni.startBluetoothDevicesDiscovery({ allowDuplicatesKey: false })
    uni.onBluetoothDeviceFound(({ devices }) => {
      const target = devices.find(d => d.name?.includes(targetName))
      if (target) emitter.emit('device:found', target)
    })
  },
  stop: () => uni.stopBluetoothDevicesDiscovery()
}

// ── ConnectAgent ───────────────────────────────────
export const ConnectAgent = {
  async connect(deviceId) {
    await uni.createBLEConnection({ deviceId })
    ScanAgent.stop()

    const { services } = await uni.getBLEDeviceServices({ deviceId })

    for (const svc of services) {
      const { characteristics } = await uni.getBLEDeviceCharacteristics({
        deviceId,
        serviceId: svc.uuid
      })

      const notifyChar = characteristics.find(
        c => c.properties.notify || c.properties.indicate
      )
      // ✅ 同时找 writeChar，保持和 _discoverChars 一致
      const writeChar = characteristics.find(
        c => c.properties.write || c.properties.writeNoResponse
      )

      if (notifyChar && writeChar) {
        await uni.notifyBLECharacteristicValueChange({
          deviceId,
          serviceId: svc.uuid,
          characteristicId: notifyChar.uuid,
          state: true
        })

        emitter.emit('connect:ready', {
          deviceId,
          serviceId: svc.uuid,
          charId: notifyChar.uuid,
          writeCharId: writeChar.uuid,                                           // ✅ 新增
          writeType: writeChar.properties.write ? 'write' : 'writeNoResponse' // ✅ 新增
        })
        return
      }
    }

    throw new Error('未找到同时具备 write + notify 的服务')
  },

  disconnect: (deviceId) => uni.closeBLEConnection({ deviceId })
}

// ── DataAgent ──────────────────────────────────────
export const DataAgent = {
  init() {
    uni.onBLECharacteristicValueChange(({ value }) => {
      const parsed = this.parse(value)   // ArrayBuffer → 业务数据
      emitter.emit('data:received', parsed)
    })
  },
  parse(buffer) {
    const arr = new Uint8Array(buffer)
    // 根据协议解析，示例：小端序读取数值
    const view = new DataView(buffer)
    return { raw: arr, value: view.getFloat32(0, true), ts: Date.now() }
  }
}

// ── StateAgent ─────────────────────────────────────
export const StateAgent = {
  init() {
    const store = useBluetoothStore()
    emitter.on('device:found', device => store.setDevice(device))
    emitter.on('data:received', data => store.pushData(data))
    emitter.on('connect:ready', info => store.setConnected(info))
  }
}

// ── Swarm 启动入口 ──────────────────────────────────
export async function startSwarm(targetDeviceName) {
  StateAgent.init()
  DataAgent.init()
  emitter.on('device:found', async (device) => {
    await ConnectAgent.connect(device.deviceId)
  })
  await ScanAgent.start(targetDeviceName)
}