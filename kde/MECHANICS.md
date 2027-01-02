The RPM launcher enters at 0x403be0. Export table of librustdesk.so (ELF addresses): wire_session_toggle_virtual_display 0xbd6430, wire_session_change_resolution 0xbc7470, wire_main_current_is_wayland 0xbdca60. Disassembly at 0xbd6473 compares a length with 16, not a screen size. Ghidra timed out and no native display constants were recovered. This is an independent KDE control panel.

Estimated presets in pixels: 2048x1536 default, 2388x1668, 2752x2064, 2560x1440. Estimated editable range 640–4096 each, portrait swaps axes. Estimated scales 100,125,150,175,200 percent (default 200). Estimated logical dimension = round(pixels * 100 / percent).
KRDP server/main.cpp parses WIDTHxHEIGHT@factor. PlasmaScreencastV1Session.cpp passes the size and factor to KWin. Factor = percent / 100. KDE krdpserversettings.kcfg specifies port 3389. src/RdpConnection.cpp disables AVC444.

The panel passes logical dimensions to KRDP. KWin's virtual backend multiplies
these by the scale before creating the output mode. See
[VirtualBackend](https://invent.kde.org/plasma/kwin/-/blob/master/src/backends/virtual/virtual_backend.cpp).
