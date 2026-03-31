#!/usr/bin/env python3
"""
Windows BLE GATT 外设模拟器（兼容 Windows 10/11）
原 test_ble.py 使用 BlueZ/dbus，仅能运行在 Linux，本文件是其 Windows 替代版。

依赖安装（在管理员 CMD 或 PowerShell 中运行）：
    pip install bless

运行方式：
    python test_ble_windows.py

注意：
  - 需要 Windows 10 1703+ 或 Windows 11（WinRT BLE Peripheral API）
  - 首次运行建议以管理员身份执行，避免 BLE 权限问题
  - 电脑蓝牙适配器必须支持 Peripheral/Advertiser 角色
    （部分廉价网卡只支持 Central 角色，无法作为外设广播）
  - 若提示 "Device does not support this function"，
    说明网卡不支持 Peripheral 角色，需换用支持 BLE 广播的适配器
"""

import asyncio
import random
import re
import sys

from bless import (
    BlessServer,
    BlessGATTCharacteristic,
    GATTCharacteristicProperties,
    GATTAttributePermissions,
)

# ── UUID（与 app 及原 test_ble.py 保持一致）──────────────────────────────────
SERVICE_UUID = "12345678-1234-5678-1234-56789abcdef0"
CHAR_UUID    = "12345678-1234-5678-1234-56789abcdef1"
DEVICE_NAME  = "ModbusAT"

# ── 全局状态 ──────────────────────────────────────────────────────────────────
rx_buffer: bytearray = bytearray()
_loop: asyncio.AbstractEventLoop = None
_response_queue: asyncio.Queue   = None


# ════════════════════════════════════════════════════════════════════════════
# Modbus RTU / AT+INVDATA 协议处理（与原 test_ble.py 逻辑相同）
# ════════════════════════════════════════════════════════════════════════════

def modbus_crc16(payload: bytes) -> int:
    crc = 0xFFFF
    for byte in payload:
        crc ^= byte
        for _ in range(8):
            if crc & 0x0001:
                crc = (crc >> 1) ^ 0xA001
            else:
                crc >>= 1
    return crc


def append_modbus_crc(payload: bytes) -> bytes:
    crc = modbus_crc16(payload)
    return payload + bytes((crc & 0xFF, (crc >> 8) & 0xFF))


def build_modbus_response(frame: bytes) -> bytes:
    if len(frame) < 4:
        raise ValueError("Modbus RTU frame too short")

    body = frame[:-2]
    received_crc  = frame[-2] | (frame[-1] << 8)
    expected_crc  = modbus_crc16(body)
    if received_crc != expected_crc:
        raise ValueError(f"CRC mismatch (recv=0x{received_crc:04X} calc=0x{expected_crc:04X})")

    slave_id      = body[0]
    function_code = body[1]

    if function_code in (0x03, 0x04):
        if len(body) != 6:
            raise ValueError("Invalid read request length")
        quantity = (body[4] << 8) | body[5]
        if quantity <= 0 or quantity > 0x7D:
            raise ValueError("Invalid register quantity")
        byte_count  = quantity * 2
        random_data = bytes(random.getrandbits(8) for _ in range(byte_count))
        return append_modbus_crc(bytes((slave_id, function_code, byte_count)) + random_data)

    if function_code == 0x06:
        return append_modbus_crc(body)

    if function_code == 0x10:
        if len(body) < 7:
            raise ValueError("Invalid write multiple registers request length")
        quantity     = (body[4] << 8) | body[5]
        byte_count   = body[6]
        expected_len = 7 + byte_count
        if quantity <= 0 or quantity > 0x7B:
            raise ValueError("Invalid register quantity")
        if byte_count != quantity * 2:
            raise ValueError("Byte count does not match register quantity")
        if len(body) != expected_len:
            raise ValueError("Invalid write multiple registers request length")
        return append_modbus_crc(body[:6])

    # 不支持的功能码：返回 Modbus 异常响应
    return append_modbus_crc(bytes((slave_id, function_code | 0x80, 0x01)))


AT_INVDATA_PATTERN = re.compile(r"AT\+INVDATA=(\d+),([0-9A-Fa-f]+)")
AT_HEADER_PATTERN  = re.compile(r"AT\+INVDATA=(\d+),")


def build_at_ok_response(command_text: str) -> str:
    normalized = command_text.replace("\r", "").replace("\n", "").strip()
    match = AT_INVDATA_PATTERN.fullmatch(normalized)
    if not match:
        raise ValueError("Unsupported AT command")

    declared_len = int(match.group(1))
    payload_hex  = match.group(2).upper()
    if len(payload_hex) % 2 != 0:
        raise ValueError("CMD hex length must be even")

    payload = bytes.fromhex(payload_hex)
    if declared_len != len(payload):
        raise ValueError("CMD_LEN does not match CMD byte length")

    ack = build_modbus_response(payload).hex().upper()
    return f"+ok={ack}\r\n\r\n"


# ── 接收缓冲区处理 ────────────────────────────────────────────────────────────

def _extract_command() -> str | None:
    """从 rx_buffer 提取一条完整的 AT+INVDATA 指令（不含末尾 \\r\\n）。"""
    global rx_buffer

    # 丢弃前导换行
    while rx_buffer[:1] in (b"\r", b"\n"):
        del rx_buffer[:1]
    if not rx_buffer:
        return None

    try:
        buf_str = rx_buffer.decode("ascii", errors="strict")
    except UnicodeDecodeError:
        rx_buffer.clear()
        raise ValueError("Unsupported AT command (non-ASCII data)")

    match = AT_HEADER_PATTERN.search(buf_str)
    if not match:
        if len(rx_buffer) > 512:
            rx_buffer.clear()
            raise ValueError("Unsupported AT command (buffer overflow)")
        return None

    if match.start() > 0:
        del rx_buffer[:match.start()]
        buf_str = buf_str[match.start():]
        match   = AT_HEADER_PATTERN.search(buf_str)

    declared_len = int(match.group(1))
    if declared_len <= 0 or declared_len > 252:
        rx_buffer.clear()
        raise ValueError("Invalid CMD_LEN")

    payload_start      = match.end()
    required_hex_len   = declared_len * 2
    required_total_len = payload_start + required_hex_len

    if len(buf_str) < required_total_len:
        return None  # 帧未完整到达，等待更多数据

    payload = buf_str[payload_start:required_total_len]
    if any(ch not in "0123456789abcdefABCDEF" for ch in payload):
        rx_buffer.clear()
        raise ValueError("Unsupported AT command (non-hex payload)")

    command_end = required_total_len
    remainder   = buf_str[command_end:]
    if remainder.startswith("\r\n"):
        command_end += 2
    elif remainder.startswith("\r") or remainder.startswith("\n"):
        command_end += 1

    command_text = rx_buffer[:command_end].decode("ascii")
    del rx_buffer[:command_end]
    return command_text


def _process_rx_buffer() -> None:
    """处理接收缓冲区中所有可用的完整指令。"""
    global rx_buffer
    while True:
        try:
            command_text = _extract_command()
        except ValueError as error:
            err_resp = f"+err={error}\r\n\r\n"
            print(f"[ERR] Command error: {error}")
            _enqueue_response(err_resp.encode())
            return

        if command_text is None:
            return  # 等待更多数据

        try:
            response_text = build_at_ok_response(command_text)
            print(f"[RX]  {command_text.strip()}")
            print(f"[TX]  {response_text.strip()}")
            _enqueue_response(response_text.encode())
        except Exception as error:
            err_resp = f"+err={error}\r\n\r\n"
            print(f"[ERR] Protocol error: {error}")
            rx_buffer.clear()
            _enqueue_response(err_resp.encode())
            return


# ════════════════════════════════════════════════════════════════════════════
# bless 回调（由 WinRT 线程调用）
# ════════════════════════════════════════════════════════════════════════════

def read_request(characteristic: BlessGATTCharacteristic, **kwargs) -> bytearray:
    print(f"[READ] value={bytes(characteristic.value)!r}")
    return characteristic.value


def write_request(characteristic: BlessGATTCharacteristic, value: any, **kwargs) -> None:
    chunk = bytes(value)
    rx_buffer.extend(chunk)
    print(f"[WRITE] chunk({len(chunk)}B): {chunk!r}")
    _process_rx_buffer()


# ── 线程安全地将响应入队 ──────────────────────────────────────────────────────

def _enqueue_response(data: bytes) -> None:
    """从任意线程安全地将响应数据投递到 asyncio 队列。"""
    if _loop is not None and _response_queue is not None:
        _loop.call_soon_threadsafe(_response_queue.put_nowait, data)


# ── asyncio 任务：持续发送通知 ────────────────────────────────────────────────

# BLE 默认 MTU 有效载荷为 20 字节（MTU=23 - 3B ATT头）
# 即使 App 协商了更大的 MTU，Windows bless 外设侧可能仍使用默认值
# 保守地按 20 字节分块，避免超长通知被静默丢弃
_BLE_CHUNK = 20


async def _notify_sender(server: BlessServer) -> None:
    """从队列中取出响应数据，按 MTU 分块通过 BLE Notify 发送给客户端。"""
    while True:
        data = await _response_queue.get()
        try:
            char = server.get_characteristic(CHAR_UUID)
            if char is None:
                print("[ERR] Characteristic not found, cannot notify")
                continue

            chunks = [data[i:i + _BLE_CHUNK] for i in range(0, len(data), _BLE_CHUNK)]
            print(f"[NOTIFY] {len(data)}B → {len(chunks)} 块 → {data!r}")
            for idx, chunk in enumerate(chunks, 1):
                char.value = bytearray(chunk)
                server.update_value(SERVICE_UUID, CHAR_UUID)
                print(f"[NOTIFY_CHUNK {idx}/{len(chunks)}] {len(chunk)}B → {chunk!r}")
                if len(chunks) > 1:
                    # 多块之间留 50ms，防止 Android BLE 栈来不及处理
                    await asyncio.sleep(0.05)
        except Exception as e:
            print(f"[ERR] Notify failed: {e}")


async def _ready_beacon(server: BlessServer) -> None:
    """每 3 秒发送一次 +ok=READY 心跳。

    App 连接后需要收到 +ok=READY 才能完成握手。
    由于 bless 没有"客户端已订阅"回调，用心跳代替：
    App 端将 +ok=READY 识别为握手帧（不进入指令队列），随时收到均安全。
    """
    while True:
        await asyncio.sleep(3)
        _enqueue_response(b"+ok=READY\r\n\r\n")
        print("[BEACON] 发送 +ok=READY 心跳")


# ════════════════════════════════════════════════════════════════════════════
# 主函数
# ════════════════════════════════════════════════════════════════════════════

async def main() -> None:
    global _loop, _response_queue

    _loop           = asyncio.get_running_loop()
    _response_queue = asyncio.Queue()

    # ── 创建 BlessServer ──────────────────────────────────────────────────────
    server = BlessServer(name=DEVICE_NAME, loop=_loop)
    server.read_request_func  = read_request
    server.write_request_func = write_request

    # ── 添加服务 ───────────────────────────────────────────────────────────────
    await server.add_new_service(SERVICE_UUID)

    # ── 添加特征：read | write | write-without-response | notify ─────────────
    char_flags = (
        GATTCharacteristicProperties.read
        | GATTCharacteristicProperties.write
        | GATTCharacteristicProperties.write_without_response
        | GATTCharacteristicProperties.notify
    )
    permissions = (
        GATTAttributePermissions.readable
        | GATTAttributePermissions.writeable
    )
    await server.add_new_characteristic(
        SERVICE_UUID,
        CHAR_UUID,
        char_flags,
        bytearray(b"+ok=READY\r\n\r\n"),  # 初始值 / ReadValue 返回值
        permissions,
    )

    # ── 启动广播 ───────────────────────────────────────────────────────────────
    await server.start()

    print("=" * 60)
    print(f"  BLE 外设运行中：{DEVICE_NAME}")
    print(f"  Service UUID : {SERVICE_UUID}")
    print(f"  Char UUID    : {CHAR_UUID}")
    print("  手机 App 搜索设备名 'ModbusAT' 即可连接")
    print("  按 Ctrl+C 停止")
    print("=" * 60)

    # ── 启动通知发送任务 ───────────────────────────────────────────────────────
    notify_task = asyncio.ensure_future(_notify_sender(server))
    beacon_task = asyncio.ensure_future(_ready_beacon(server))

    # ── 保持运行（直到 Ctrl+C）────────────────────────────────────────────────
    try:
        while True:
            await asyncio.sleep(1)
    except (asyncio.CancelledError, KeyboardInterrupt):
        pass
    finally:
        notify_task.cancel()
        beacon_task.cancel()
        await server.stop()
        print("\n[INFO] 服务已停止")


if __name__ == "__main__":
    if sys.platform != "win32":
        print("[WARN] 此脚本专为 Windows 设计，Linux 请使用 test_ble.py（BlueZ 版本）")

    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
