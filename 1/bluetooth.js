// stores/bluetooth.js (Pinia)
import { defineStore } from 'pinia'
export const useBluetoothStore = defineStore('bluetooth', {
  state: () => ({ device: null, connected: false, dataList: [] }),
  actions: {
    setDevice(d)    { this.device = d },
    setConnected(i) { this.connected = true },
    pushData(d)     { this.dataList.push(d); if(this.dataList.length > 200) this.dataList.shift() }
  }
})