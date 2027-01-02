"""Scripted D-Bus peer for the synthetic PipeWire integration test only."""
import asyncio
import os
from pathlib import Path
import socket

from dbus_next import Message, MessageType, Variant
from dbus_next.aio import MessageBus

ROOT = Path(os.environ["XDG_RUNTIME_DIR"])
NODE = int(os.environ["RIFT_TEST_NODE"])
SERIAL = int(os.environ["RIFT_TEST_SERIAL"])
DBUS = "org.freedesktop.portal."
PATH = "/org/freedesktop/portal/desktop"
NAME = "Virtual-virtual-xdp-kde-io.riftdesk.Host"


def log(event):
    with (ROOT / "events").open("a") as out:
        print(event, file=out, flush=True)


async def main():
    bus = await MessageBus(negotiate_unix_fd=True).connect()
    sockets = []
    properties = {
        "version": Variant("u", 6),
        "AvailableSourceTypes": Variant("u", 5),
        "AvailableCursorModes": Variant("u", 3),
        "AvailableDeviceTypes": Variant("u", 3),
    }

    def receive(m):
        if m.message_type != MessageType.METHOD_CALL:
            return False
        method = m.member
        if m.interface == "org.freedesktop.DBus.Properties":
            if method == "GetAll":
                return Message.new_method_return(m, "a{sv}", [properties])
            if method == "Get" and m.body[1] in properties:
                return Message.new_method_return(m, "v", [properties[m.body[1]]])
            return Message.new_error(m, "org.freedesktop.DBus.Error.UnknownProperty", "Unavailable in test")
        if method == "Close":
            log("Close")
            while sockets:
                sockets.pop().close()
            return Message.new_method_return(m)
        if method == "OpenPipeWireRemote":
            stream = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            stream.connect(os.environ["RIFT_SYNTHETIC_SOCKET"])
            sockets.append(stream)
            return Message.new_method_return(m, "h", [0], unix_fds=[stream.fileno()])
        if method.startswith("Notify"):
            log(f"{method} {m.body[2:]}")
            return Message.new_method_return(m)
        if method not in ("CreateSession", "SelectDevices", "SelectSources", "Start"):
            return False

        opts = m.body[-1]
        owner = m.sender[1:].replace(".", "_")
        path = f'{PATH}/request/{owner}/{opts["handle_token"].value}'
        result = {}
        if method == "CreateSession":
            handle = f'{PATH}/session/{owner}/{opts["session_handle_token"].value}'
            result["session_handle"] = Variant("s", handle)
            log(m.interface + ".CreateSession")
        elif method in ("SelectDevices", "SelectSources"):
            log(f'{method} {opts["types"].value}')
            if "restore_token" in opts:
                assert opts["restore_token"].value == "synthetic-grant"
                log("Restored")
        elif method == "Start":
            props = {
                "size": Variant("(ii)", [1920, 1080]),
                "source_type": Variant("u", 1 if (ROOT / "wrong-source").exists() else 4),
                "mapping_id": Variant("s", NAME),
                "pipewire-serial": Variant("t", SERIAL),
            }
            result["streams"] = Variant("a(ua{sv})", [[NODE, props]])
            result["restore_token"] = Variant("s", "synthetic-grant")
            if m.interface == DBUS + "RemoteDesktop":
                result["devices"] = Variant("u", 3)
            (ROOT / "display").write_text("1")
        signal = Message.new_signal(path, DBUS + "Request", "Response", "ua{sv}", [0, result])
        signal.destination = m.sender
        asyncio.get_running_loop().call_later(0.03, bus.send, signal)
        return Message.new_method_return(m, "o", [path])

    bus.add_message_handler(receive)
    await bus.request_name(DBUS + "Desktop")
    (ROOT / "portal-ready").touch()
    await bus.wait_for_disconnect()


asyncio.run(main())
