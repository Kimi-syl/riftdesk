namespace RiftDesk.Core.Input;

/// <summary>A physical key as injected through <c>SendInput</c>: a set-1 scan code plus the extended-key flag.</summary>
public readonly record struct ScanKey(ushort ScanCode, bool Extended)
{
    public override string ToString() => Extended ? $"0x{ScanCode:X2} (extended)" : $"0x{ScanCode:X2}";
}

/// <summary>
/// Authoritative mapping from W3C <c>KeyboardEvent.code</c> values to PC set-1 scan codes.
/// Keys are injected as scan codes (never virtual keys) so games that read physical keys,
/// DirectInput or Raw Input see ordinary PC keyboard input.
/// </summary>
public static class KeyMap
{
    private static readonly IReadOnlyDictionary<string, ScanKey> Map = Build();

    /// <summary>All supported W3C key codes.</summary>
    public static IReadOnlyCollection<string> SupportedCodes => (IReadOnlyCollection<string>)Map.Keys;

    /// <summary>Looks up a W3C <c>code</c> (e.g. <c>KeyW</c>). Unknown codes return false.</summary>
    public static bool TryGet(string? code, out ScanKey key)
    {
        if (string.IsNullOrEmpty(code)) { key = default; return false; }
        return Map.TryGetValue(code, out key);
    }

    public static bool IsSupported(string? code) => !string.IsNullOrEmpty(code) && Map.ContainsKey(code);

    /// <summary>Throws <see cref="KeyNotFoundException"/> for an unsupported code.</summary>
    public static ScanKey Get(string code) =>
        TryGet(code, out var key) ? key : throw new KeyNotFoundException($"Unsupported key code '{code}'.");

    private static IReadOnlyDictionary<string, ScanKey> Build()
    {
        var m = new Dictionary<string, ScanKey>(StringComparer.Ordinal);

        void Add(ushort scan, string code) => m.Add(code, new ScanKey(scan, false));
        void AddExt(ushort scan, string code) => m.Add(code, new ScanKey(scan, true));

        // Letters (set 1).
        Add(0x1E, "KeyA"); Add(0x30, "KeyB"); Add(0x2E, "KeyC"); Add(0x20, "KeyD"); Add(0x12, "KeyE");
        Add(0x21, "KeyF"); Add(0x22, "KeyG"); Add(0x23, "KeyH"); Add(0x17, "KeyI"); Add(0x24, "KeyJ");
        Add(0x25, "KeyK"); Add(0x26, "KeyL"); Add(0x32, "KeyM"); Add(0x31, "KeyN"); Add(0x18, "KeyO");
        Add(0x19, "KeyP"); Add(0x10, "KeyQ"); Add(0x13, "KeyR"); Add(0x1F, "KeyS"); Add(0x14, "KeyT");
        Add(0x16, "KeyU"); Add(0x2F, "KeyV"); Add(0x11, "KeyW"); Add(0x2D, "KeyX"); Add(0x15, "KeyY");
        Add(0x2C, "KeyZ");

        // Digit row.
        Add(0x02, "Digit1"); Add(0x03, "Digit2"); Add(0x04, "Digit3"); Add(0x05, "Digit4"); Add(0x06, "Digit5");
        Add(0x07, "Digit6"); Add(0x08, "Digit7"); Add(0x09, "Digit8"); Add(0x0A, "Digit9"); Add(0x0B, "Digit0");

        // Punctuation.
        Add(0x29, "Backquote"); Add(0x0C, "Minus"); Add(0x0D, "Equal");
        Add(0x1A, "BracketLeft"); Add(0x1B, "BracketRight"); Add(0x2B, "Backslash");
        Add(0x27, "Semicolon"); Add(0x28, "Quote"); Add(0x33, "Comma"); Add(0x34, "Period");
        Add(0x35, "Slash"); Add(0x56, "IntlBackslash");

        // Editing / navigation.
        Add(0x01, "Escape"); Add(0x0F, "Tab"); Add(0x3A, "CapsLock"); Add(0x1C, "Enter");
        Add(0x0E, "Backspace"); Add(0x39, "Space");
        AddExt(0x52, "Insert"); AddExt(0x53, "Delete"); AddExt(0x47, "Home"); AddExt(0x4F, "End");
        AddExt(0x49, "PageUp"); AddExt(0x51, "PageDown");
        AddExt(0x48, "ArrowUp"); AddExt(0x50, "ArrowDown"); AddExt(0x4B, "ArrowLeft"); AddExt(0x4D, "ArrowRight");

        // Modifiers.
        Add(0x2A, "ShiftLeft"); Add(0x36, "ShiftRight");
        Add(0x1D, "ControlLeft"); AddExt(0x1D, "ControlRight");
        Add(0x38, "AltLeft"); AddExt(0x38, "AltRight");
        AddExt(0x5B, "MetaLeft"); AddExt(0x5C, "MetaRight"); AddExt(0x5D, "ContextMenu");

        // Function row and lock keys.
        Add(0x3B, "F1"); Add(0x3C, "F2"); Add(0x3D, "F3"); Add(0x3E, "F4"); Add(0x3F, "F5"); Add(0x40, "F6");
        Add(0x41, "F7"); Add(0x42, "F8"); Add(0x43, "F9"); Add(0x44, "F10"); Add(0x57, "F11"); Add(0x58, "F12");
        Add(0x45, "NumLock"); Add(0x46, "ScrollLock");

        // Numpad.
        Add(0x52, "Numpad0"); Add(0x4F, "Numpad1"); Add(0x50, "Numpad2"); Add(0x51, "Numpad3");
        Add(0x4B, "Numpad4"); Add(0x4C, "Numpad5"); Add(0x4D, "Numpad6"); Add(0x47, "Numpad7");
        Add(0x48, "Numpad8"); Add(0x49, "Numpad9");
        Add(0x4E, "NumpadAdd"); Add(0x4A, "NumpadSubtract"); Add(0x37, "NumpadMultiply");
        AddExt(0x35, "NumpadDivide"); Add(0x53, "NumpadDecimal"); AddExt(0x1C, "NumpadEnter");

        return m;
    }
}
