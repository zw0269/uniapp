#!/usr/bin/env python3
import random
import re

import dbus
import dbus.exceptions
import dbus.mainloop.glib
import dbus.service
from gi.repository import GLib

BLUEZ_SERVICE_NAME = "org.bluez"
GATT_MANAGER_IFACE = "org.bluez.GattManager1"
LE_ADVERTISING_MANAGER_IFACE = "org.bluez.LEAdvertisingManager1"
DBUS_OM_IFACE = "org.freedesktop.DBus.ObjectManager"
DBUS_PROP_IFACE = "org.freedesktop.DBus.Properties"

GATT_SERVICE_IFACE = "org.bluez.GattService1"
GATT_CHRC_IFACE = "org.bluez.GattCharacteristic1"
LE_ADVERTISEMENT_IFACE = "org.bluez.LEAdvertisement1"


class InvalidArgsException(dbus.exceptions.DBusException):
    _dbus_error_name = "org.freedesktop.DBus.Error.InvalidArgs"


class NotSupportedException(dbus.exceptions.DBusException):
    _dbus_error_name = "org.bluez.Error.NotSupported"


class FailedException(dbus.exceptions.DBusException):
    _dbus_error_name = "org.bluez.Error.Failed"


def modbus_crc16(payload):
    crc = 0xFFFF
    for byte in payload:
        crc ^= byte
        for _ in range(8):
            if crc & 0x0001:
                crc = (crc >> 1) ^ 0xA001
            else:
                crc >>= 1
    return crc


def append_modbus_crc(payload):
    crc = modbus_crc16(payload)
    return payload + bytes((crc & 0xFF, (crc >> 8) & 0xFF))


def build_modbus_response(frame):
    if len(frame) < 4:
        raise ValueError("Modbus RTU frame too short")

    body = frame[:-2]
    received_crc = frame[-2] | (frame[-1] << 8)
    expected_crc = modbus_crc16(body)
    if received_crc != expected_crc:
        raise ValueError("CRC mismatch")

    slave_id = body[0]
    function_code = body[1]

    if function_code in (0x03, 0x04):
        if len(body) != 6:
            raise ValueError("Invalid read request length")
        quantity = (body[4] << 8) | body[5]
        if quantity <= 0 or quantity > 0x7D:
            raise ValueError("Invalid register quantity")
        byte_count = quantity * 2
        random_data = bytes(random.getrandbits(8) for _ in range(byte_count))
        return append_modbus_crc(
            bytes((slave_id, function_code, byte_count)) + random_data
        )

    if function_code == 0x06:
        return append_modbus_crc(body)

    if function_code == 0x10:
        if len(body) < 7:
            raise ValueError("Invalid write multiple registers request length")
        quantity = (body[4] << 8) | body[5]
        byte_count = body[6]
        expected_length = 7 + byte_count
        if quantity <= 0 or quantity > 0x7B:
            raise ValueError("Invalid register quantity")
        if byte_count != quantity * 2:
            raise ValueError("Byte count does not match register quantity")
        if len(body) != expected_length:
            raise ValueError("Invalid write multiple registers request length")
        return append_modbus_crc(body[:6])

    return append_modbus_crc(bytes((slave_id, function_code | 0x80, 0x01)))


AT_INVDATA_PATTERN = re.compile(r"AT\+INVDATA=(\d+),([0-9A-Fa-f]+)")


def build_at_ok_response(command_text):
    normalized = command_text.replace("\r", "").replace("\n", "").strip()
    match = AT_INVDATA_PATTERN.fullmatch(normalized)
    if not match:
        raise ValueError("Unsupported AT command")

    declared_len = int(match.group(1))
    payload_hex = match.group(2).upper()

    if len(payload_hex) % 2 != 0:
        raise ValueError("CMD hex length must be even")

    payload = bytes.fromhex(payload_hex)
    if declared_len != len(payload):
        raise ValueError("CMD_LEN does not match CMD byte length")

    ack = build_modbus_response(payload).hex().upper()
    return f"+ok={ack}\r\n\r\n"


class Application(dbus.service.Object):
    def __init__(self, bus):
        self.path = "/"
        self.services = []
        super().__init__(bus, self.path)

    def get_path(self):
        return dbus.ObjectPath(self.path)

    def add_service(self, service):
        self.services.append(service)

    @dbus.service.method(DBUS_OM_IFACE, out_signature="a{oa{sa{sv}}}")
    def GetManagedObjects(self):
        response = {}
        for service in self.services:
            response[service.get_path()] = service.get_properties()
            for chrc in service.characteristics:
                response[chrc.get_path()] = chrc.get_properties()
        return response


class Service(dbus.service.Object):
    def __init__(self, bus, index, uuid, primary):
        self.path = f"/org/bluez/example/service{index}"
        self.bus = bus
        self.uuid = uuid
        self.primary = primary
        self.characteristics = []
        super().__init__(bus, self.path)

    def get_properties(self):
        return {
            GATT_SERVICE_IFACE: {
                "UUID": self.uuid,
                "Primary": self.primary,
                "Characteristics": dbus.Array(
                    [ch.get_path() for ch in self.characteristics], signature="o"
                ),
            }
        }

    def get_path(self):
        return dbus.ObjectPath(self.path)

    def add_characteristic(self, characteristic):
        self.characteristics.append(characteristic)


class Characteristic(dbus.service.Object):
    def __init__(self, bus, index, uuid, flags, service):
        self.path = service.path + f"/char{index}"
        self.bus = bus
        self.uuid = uuid
        self.flags = flags
        self.service = service
        super().__init__(bus, self.path)

    def get_properties(self):
        return {
            GATT_CHRC_IFACE: {
                "Service": self.service.get_path(),
                "UUID": self.uuid,
                "Flags": dbus.Array(self.flags, signature="s"),
            }
        }

    def get_path(self):
        return dbus.ObjectPath(self.path)

    @dbus.service.method(DBUS_PROP_IFACE, in_signature="s", out_signature="a{sv}")
    def GetAll(self, interface):
        if interface != GATT_CHRC_IFACE:
            raise InvalidArgsException()
        return self.get_properties()[GATT_CHRC_IFACE]

    @dbus.service.signal(DBUS_PROP_IFACE, signature="sa{sv}as")
    def PropertiesChanged(self, interface, changed, invalidated):
        pass

    @dbus.service.method(GATT_CHRC_IFACE, in_signature="a{sv}", out_signature="ay")
    def ReadValue(self, options):
        raise NotSupportedException()

    @dbus.service.method(GATT_CHRC_IFACE, in_signature="aya{sv}", out_signature="")
    def WriteValue(self, value, options):
        raise NotSupportedException()

    @dbus.service.method(GATT_CHRC_IFACE, in_signature="", out_signature="")
    def StartNotify(self):
        raise NotSupportedException()

    @dbus.service.method(GATT_CHRC_IFACE, in_signature="", out_signature="")
    def StopNotify(self):
        raise NotSupportedException()


class InverterDataCharacteristic(Characteristic):
    def __init__(self, bus, index, service):
        super().__init__(
            bus,
            index,
            "12345678-1234-5678-1234-56789abcdef1",
            ["read", "write", "write-without-response", "notify"],
            service,
        )
        self.value = b"+ok=READY\r\n\r\n"
        self.notifying = False
        self.rx_buffer = bytearray()

    @dbus.service.method(GATT_CHRC_IFACE, in_signature="a{sv}", out_signature="ay")
    def ReadValue(self, options):
        return [dbus.Byte(b) for b in self.value]

    @dbus.service.method(GATT_CHRC_IFACE, in_signature="aya{sv}", out_signature="")
    def WriteValue(self, value, options):
        try:
            chunk = bytes(value)
            self.rx_buffer.extend(chunk)
            print(f"RX chunk: {chunk!r}")
            self._process_rx_buffer()
        except Exception as error:
            self.value = f"+err={error}\r\n\r\n".encode("utf-8")
            print(f"Command error: {error}")
            self._reset_buffer()
            self._emit_value_changed()

    @dbus.service.method(GATT_CHRC_IFACE, in_signature="", out_signature="")
    def StartNotify(self):
        if self.notifying:
            return
        self.notifying = True
        self._emit_value_changed()

    @dbus.service.method(GATT_CHRC_IFACE, in_signature="", out_signature="")
    def StopNotify(self):
        self.notifying = False

    def _emit_value_changed(self):
        if not self.notifying:
            return
        self.PropertiesChanged(
            GATT_CHRC_IFACE,
            {"Value": dbus.Array([dbus.Byte(b) for b in self.value], signature="y")},
            [],
        )

    def _process_rx_buffer(self):
        while True:
            command_text = self._extract_command()
            if command_text is None:
                return
            try:
                self.value = build_at_ok_response(command_text).encode("utf-8")
                print(f"RX: {command_text}")
                print(f"TX: {self.value.decode('utf-8').strip()}")
            except Exception as error:
                self.value = f"+err={error}\r\n\r\n".encode("utf-8")
                print(f"Command error: {error}")
                self._reset_buffer()
            self._emit_value_changed()

    def _extract_command(self):
        self._discard_leading_line_breaks()
        if not self.rx_buffer:
            return None

        try:
            buffer_text = self.rx_buffer.decode("ascii", errors="strict")
        except UnicodeDecodeError as error:
            self._reset_buffer()
            raise ValueError("Unsupported AT command") from error
        match = re.search(r"AT\+INVDATA=(\d+),", buffer_text)
        if not match:
            if len(self.rx_buffer) > self._max_buffer_size():
                self._reset_buffer()
                raise ValueError("Unsupported AT command")
            return None

        if match.start() > 0:
            del self.rx_buffer[:match.start()]
            try:
                buffer_text = self.rx_buffer.decode("ascii", errors="strict")
            except UnicodeDecodeError as error:
                self._reset_buffer()
                raise ValueError("Unsupported AT command") from error
            match = re.search(r"AT\+INVDATA=(\d+),", buffer_text)

        declared_len = int(match.group(1))
        payload_start = match.end()
        required_hex_len = declared_len * 2
        if declared_len <= 0 or declared_len > 252:
            self._reset_buffer()
            raise ValueError("Invalid CMD_LEN")

        required_total_len = payload_start + required_hex_len
        if len(buffer_text) < required_total_len:
            if len(self.rx_buffer) > self._max_buffer_size(declared_len):
                self._reset_buffer()
                raise ValueError("CMD length exceeds buffer limit")
            return None

        payload = buffer_text[payload_start:required_total_len]
        if len(payload) < required_hex_len:
            return None

        if any(ch not in "0123456789abcdefABCDEF" for ch in payload):
            self._reset_buffer()
            raise ValueError("Unsupported AT command")

        command_end = required_total_len
        remainder = buffer_text[command_end:]
        if remainder.startswith("\r\n"):
            command_end += 2
        elif remainder.startswith("\r") or remainder.startswith("\n"):
            command_end += 1

        try:
            command_text = self.rx_buffer[:command_end].decode("ascii", errors="strict")
        except UnicodeDecodeError as error:
            self._reset_buffer()
            raise ValueError("Unsupported AT command") from error
        del self.rx_buffer[:command_end]
        return command_text

    def _discard_leading_line_breaks(self):
        while self.rx_buffer[:1] in (b"\r", b"\n"):
            del self.rx_buffer[:1]

    def _max_buffer_size(self, declared_len=252):
        header_len = len(f"AT+INVDATA={declared_len},")
        return header_len + declared_len * 2 + 2

    def _reset_buffer(self):
        self.rx_buffer.clear()


class InverterDataService(Service):
    def __init__(self, bus, index):
        super().__init__(
            bus,
            index,
            "12345678-1234-5678-1234-56789abcdef0",
            True,
        )
        self.add_characteristic(InverterDataCharacteristic(bus, 0, self))


class Advertisement(dbus.service.Object):
    PATH_BASE = "/org/bluez/example/advertisement"

    def __init__(self, bus, index, advertising_type):
        self.path = self.PATH_BASE + str(index)
        self.bus = bus
        self.ad_type = advertising_type
        self.service_uuids = []
        self.local_name = None
        self.include_tx_power = True
        super().__init__(bus, self.path)

    def get_path(self):
        return dbus.ObjectPath(self.path)

    def add_service_uuid(self, uuid):
        self.service_uuids.append(uuid)

    def get_properties(self):
        props = {
            "Type": self.ad_type,
            "ServiceUUIDs": dbus.Array(self.service_uuids, signature="s"),
            "LocalName": dbus.String(self.local_name),
            "Includes": dbus.Array(["tx-power"], signature="s"),
        }
        return {LE_ADVERTISEMENT_IFACE: props}

    @dbus.service.method(DBUS_PROP_IFACE, in_signature="s", out_signature="a{sv}")
    def GetAll(self, interface):
        if interface != LE_ADVERTISEMENT_IFACE:
            raise InvalidArgsException()
        return self.get_properties()[LE_ADVERTISEMENT_IFACE]

    @dbus.service.method(LE_ADVERTISEMENT_IFACE, in_signature="", out_signature="")
    def Release(self):
        print("Advertisement released")


def find_adapter(bus):
    remote_om = dbus.Interface(
        bus.get_object(BLUEZ_SERVICE_NAME, "/"),
        DBUS_OM_IFACE,
    )
    objects = remote_om.GetManagedObjects()

    for path, ifaces in objects.items():
        if GATT_MANAGER_IFACE in ifaces and LE_ADVERTISING_MANAGER_IFACE in ifaces:
            return path

    raise Exception("No BLE adapter with GATT/Advertising manager found")


def register_app_cb():
    print("GATT application registered")


def register_app_error_cb(error):
    print("Failed to register application:", str(error))
    mainloop.quit()


def register_ad_cb():
    print("Advertisement registered")


def register_ad_error_cb(error):
    print("Failed to register advertisement:", str(error))
    mainloop.quit()


def main():
    global mainloop

    dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
    bus = dbus.SystemBus()
    mainloop = GLib.MainLoop()

    adapter = find_adapter(bus)
    service_manager = dbus.Interface(
        bus.get_object(BLUEZ_SERVICE_NAME, adapter),
        GATT_MANAGER_IFACE,
    )
    ad_manager = dbus.Interface(
        bus.get_object(BLUEZ_SERVICE_NAME, adapter),
        LE_ADVERTISING_MANAGER_IFACE,
    )

    app = Application(bus)
    inv_service = InverterDataService(bus, 0)
    app.add_service(inv_service)

    adv = Advertisement(bus, 0, "peripheral")
    adv.add_service_uuid("12345678-1234-5678-1234-56789abcdef0")
    adv.local_name = "ModbusAT"

    service_manager.RegisterApplication(
        app.get_path(),
        {},
        reply_handler=register_app_cb,
        error_handler=register_app_error_cb,
    )

    ad_manager.RegisterAdvertisement(
        adv.get_path(),
        {},
        reply_handler=register_ad_cb,
        error_handler=register_ad_error_cb,
    )

    print("BLE peripheral running...")
    mainloop.run()


if __name__ == "__main__":
    main()
