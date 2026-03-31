/**
 * AT+INVDATA 协议处理工具
 *
 * 协议格式：
 *   发送：AT+INVDATA=CMD_LEN,CMD<CR>
 *   响应：+ok=<ACK><CR><LF><CR><LF>
 *
 * 示例：
 *   发送：AT+INVDATA=8,010300000002C40B\r
 *   响应：+ok=01030400010203EA92\r\n\r\n
 */

// ─── CRC16 Modbus ────────────────────────────────────────────────────────────

/**
 * 计算 CRC16-Modbus 校验码
 * @param {number[]} bytes
 * @returns {number}
 */
export function crc16Modbus(bytes) {
  let crc = 0xFFFF
  for (const byte of bytes) {
    crc ^= byte & 0xFF
    for (let i = 0; i < 8; i++) {
      if (crc & 0x0001) {
        crc = (crc >>> 1) ^ 0xA001
      } else {
        crc >>>= 1
      }
    }
  }
  return crc & 0xFFFF
}

/**
 * 验证 CRC16-Modbus
 * @param {number[]} frame  完整帧（含末尾 2 字节 CRC，低字节在前）
 * @returns {boolean}
 */
export function verifyCrc(frame) {
  if (frame.length < 3) return false
  const data = frame.slice(0, -2)
  const recv = frame[frame.length - 2] | (frame[frame.length - 1] << 8)
  return crc16Modbus(data) === recv
}

// ─── 编码 / 解码工具 ──────────────────────────────────────────────────────────

/**
 * Hex 字符串 → byte 数组
 * @param {string} hex
 * @returns {number[]}
 */
export function hexToBytes(hex) {
  const bytes = []
  const h = hex.replace(/\s/g, '')
  for (let i = 0; i < h.length; i += 2) {
    bytes.push(parseInt(h.substring(i, 2 + i), 16))
  }
  return bytes
}

/**
 * byte 数组 → 大写 Hex 字符串
 * @param {number[]|Uint8Array} bytes
 * @returns {string}
 */
export function bytesToHex(bytes) {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0').toUpperCase()).join('')
}

/**
 * ArrayBuffer → 大写 Hex 字符串
 * @param {ArrayBuffer} buffer
 * @returns {string}
 */
export function bufferToHex(buffer) {
  return bytesToHex(new Uint8Array(buffer))
}

/**
 * ArrayBuffer → UTF-8 字符串（兼容 UniApp 所有平台）
 * @param {ArrayBuffer} buffer
 * @returns {string}
 */
export function bufferToString(buffer) {
  const arr = new Uint8Array(buffer)
  let str = ''
  for (let i = 0; i < arr.length; i++) {
    str += String.fromCharCode(arr[i])
  }
  return str
}

/**
 * 字符串 → ArrayBuffer（ASCII/Latin1，适用于 AT 指令）
 * @param {string} str
 * @returns {ArrayBuffer}
 */
export function stringToBuffer(str) {
  const buf = new ArrayBuffer(str.length)
  const arr = new Uint8Array(buf)
  for (let i = 0; i < str.length; i++) {
    arr[i] = str.charCodeAt(i) & 0xFF
  }
  return buf
}

// ─── AT+INVDATA 指令构建 ────────────────────────────────────────────────────

/**
 * 构建 AT+INVDATA 查询指令（Modbus FC03 读保持寄存器）
 *
 * @param {number} slaveAddr   从机地址  (1~247)
 * @param {number} startReg    起始寄存器地址 (0~65535)
 * @param {number} numRegs     读取寄存器数量 (1~125)
 * @returns {string}  完整 AT 指令字符串，含末尾 \r
 */
export function buildReadHoldingCmd(slaveAddr, startReg, numRegs) {
  const frame = [
    slaveAddr & 0xFF,
    0x03,                          // FC03 Read Holding Registers
    (startReg >> 8) & 0xFF,
    startReg & 0xFF,
    (numRegs >> 8) & 0xFF,
    numRegs & 0xFF
  ]
  const crc = crc16Modbus(frame)
  frame.push(crc & 0xFF, (crc >> 8) & 0xFF)  // CRC 低字节在前
  const hexStr = bytesToHex(frame)
  return `AT+INVDATA=${frame.length},${hexStr}\r`
}

/**
 * 构建 AT+INVDATA 指令（直接传入 Modbus 帧字节，自动追加 CRC）
 *
 * @param {number[]} modbusFrame  不含 CRC 的 Modbus 帧
 * @returns {string}
 */
export function buildInvDataFromFrame(modbusFrame) {
  const frame = [...modbusFrame]
  const crc = crc16Modbus(frame)
  frame.push(crc & 0xFF, (crc >> 8) & 0xFF)
  const hexStr = bytesToHex(frame)
  return `AT+INVDATA=${frame.length},${hexStr}\r`
}

// ─── AT+INVDATA 响应解析 ────────────────────────────────────────────────────

/**
 * 从接收缓冲区中提取完整的 AT 响应
 * 完整响应以 \r\n\r\n 或 \r\n 结尾
 *
 * @param {string} buffer  接收缓冲字符串
 * @returns {{ response: string|null, remaining: string }}
 */
export function extractResponse(buffer) {
  // ① 优先匹配双 CRLF 终结符（标准 AT 格式：+ok=...\r\n\r\n）
  const doubleIdx = buffer.indexOf('\r\n\r\n')
  if (doubleIdx >= 0) {
    return {
      response: buffer.substring(0, doubleIdx + 4).trim(),
      remaining: buffer.substring(doubleIdx + 4)
    }
  }

  // ② 兼容单 CRLF 终结符（+ok=...\r\n 或 +err=...\r\n）
  //    必须先找到 +ok= / +err= 的起始位置，防止把还未到达的后半段误判为完整帧
  for (const prefix of ['+ok=', '+err=']) {
    const pIdx = buffer.indexOf(prefix)
    if (pIdx < 0) continue
    const end = buffer.indexOf('\r\n', pIdx)
    if (end >= 0) {
      return {
        response: buffer.substring(0, end).trim(),
        remaining: buffer.substring(end + 2)
      }
    }
  }

  return { response: null, remaining: buffer }
}

/**
 * 解析 AT+INVDATA 响应报文
 *
 * @param {string} response  如 "+ok=01030400010203EA92"
 * @returns {ParseResult}
 *
 * @typedef {Object} ParseResult
 * @property {boolean}   success
 * @property {string}    [error]
 * @property {string}    [rawHex]       原始 ACK Hex 字符串
 * @property {number[]}  [bytes]        ACK 字节数组
 * @property {number}    [slaveAddr]    从机地址
 * @property {number}    [funcCode]     功能码
 * @property {number[]}  [registers]    解析出的寄存器值数组
 * @property {boolean}   [crcOk]        CRC 校验结果
 */
export function parseInvDataResponse(response) {
  const trimmed = response.trim()

  // ── 错误响应 ─────────────────────────────────────────────────────────────
  if (trimmed.startsWith('+err')) {
    const errMap = {
      '+err=01': '不支持该指令',
      '+err=02': '指令格式错误',
      '+err=03': '从机无响应',
      '+err=04': 'CRC 校验失败',
    }
    const detail = Object.entries(errMap).find(([k]) => trimmed.startsWith(k))
    return { success: false, error: `设备返回错误：${detail ? detail[1] : trimmed}（原始：${trimmed}）` }
  }

  // ── 提取 +ok= 后的 HEX 数据 ───────────────────────────────────────────────
  // 兼容 "+ok=010304BCF1B52D38DD" 格式（recevie.jpg 实测确认）
  const m = trimmed.match(/\+ok=([0-9A-Fa-f]+)/)
  if (!m) {
    return { success: false, error: `响应格式错误，期望 "+ok=<HEX>"，实际：${trimmed}` }
  }

  const rawHex = m[1].toUpperCase()

  // HEX 字符串必须是偶数长度（完整字节）
  if (rawHex.length % 2 !== 0) {
    return { success: false, error: `HEX 数据长度奇数（${rawHex.length} 字符），帧可能被截断` }
  }

  const bytes = hexToBytes(rawHex)

  // Modbus 最小帧：从机地址(1) + 功能码(1) + 数据(至少1) + CRC(2) = 5 字节
  if (bytes.length < 5) {
    return { success: false, error: `响应帧过短（${bytes.length} 字节，最小 5 字节）` }
  }

  const slaveAddr = bytes[0]
  const funcCode  = bytes[1]

  // ── Modbus 异常响应（功能码 bit7 置 1）────────────────────────────────────
  if (funcCode & 0x80) {
    const exCode = bytes[2]
    const exMap  = { 1: '非法功能码', 2: '非法数据地址', 3: '非法数据值', 4: '从机设备故障', 5: '确认', 6: '从机设备忙' }
    return {
      success: false,
      error: `Modbus 异常响应：从机 ${slaveAddr}，功能码 0x${funcCode.toString(16).toUpperCase()}，异常码 ${exCode}（${exMap[exCode] || '未知'}）`,
      slaveAddr, funcCode, bytes, rawHex
    }
  }

  // ── CRC 校验 ──────────────────────────────────────────────────────────────
  const crcOk = verifyCrc(bytes)

  // ── FC03 / FC04 读保持/输入寄存器响应 ──────────────────────────────────────
  // 实测响应示例：+ok=010304BCF1B52D38DD
  //   01       = 从机地址
  //   03       = 功能码 FC03
  //   04       = 数据字节数（2 个寄存器 × 2 字节 = 4）
  //   BCF1     = 寄存器 0 高字节在前
  //   B52D     = 寄存器 1 高字节在前
  //   38DD     = CRC16-Modbus（低字节在前：0xDD38）
  if (funcCode === 0x03 || funcCode === 0x04) {
    const byteCount = bytes[2]
    const expectedLen = 3 + byteCount + 2  // 地址+功能码+字节数 + 数据 + CRC
    if (bytes.length < expectedLen) {
      return { success: false, error: `FC0${funcCode} 数据不完整，期望 ${expectedLen} 字节，实际 ${bytes.length} 字节` }
    }
    const dataBytes = bytes.slice(3, 3 + byteCount)
    const registers = []
    for (let i = 0; i + 1 < dataBytes.length; i += 2) {
      registers.push(((dataBytes[i] << 8) | dataBytes[i + 1]) & 0xFFFF)
    }
    return { success: true, rawHex, bytes, slaveAddr, funcCode, byteCount, registers, crcOk }
  }

  // ── FC01 / FC02 读线圈 / 离散输入响应 ────────────────────────────────────
  if (funcCode === 0x01 || funcCode === 0x02) {
    const byteCount = bytes[2]
    const dataBytes = bytes.slice(3, 3 + byteCount)
    return { success: true, rawHex, bytes, slaveAddr, funcCode, byteCount, coils: dataBytes, crcOk }
  }

  // 其他功能码，返回原始字节
  return { success: true, rawHex, bytes, slaveAddr, funcCode, crcOk }
}
