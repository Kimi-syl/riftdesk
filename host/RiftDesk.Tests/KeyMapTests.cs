using RiftDesk.Core.Input;
using Xunit;

namespace RiftDesk.Tests;

public class KeyMapTests
{
    [Theory]
    [InlineData("KeyW", 0x11, false)]
    [InlineData("KeyA", 0x1E, false)]
    [InlineData("Digit0", 0x0B, false)]
    [InlineData("Digit1", 0x02, false)]
    [InlineData("ShiftLeft", 0x2A, false)]
    [InlineData("ShiftRight", 0x36, false)]
    [InlineData("Space", 0x39, false)]
    [InlineData("Enter", 0x1C, false)]
    [InlineData("Escape", 0x01, false)]
    [InlineData("Tab", 0x0F, false)]
    [InlineData("Backspace", 0x0E, false)]
    [InlineData("ArrowUp", 0x48, true)]
    [InlineData("ArrowDown", 0x50, true)]
    [InlineData("ArrowLeft", 0x4B, true)]
    [InlineData("ArrowRight", 0x4D, true)]
    [InlineData("ControlLeft", 0x1D, false)]
    [InlineData("ControlRight", 0x1D, true)]
    [InlineData("AltLeft", 0x38, false)]
    [InlineData("AltRight", 0x38, true)]
    [InlineData("MetaLeft", 0x5B, true)]
    [InlineData("MetaRight", 0x5C, true)]
    [InlineData("ContextMenu", 0x5D, true)]
    [InlineData("Insert", 0x52, true)]
    [InlineData("Delete", 0x53, true)]
    [InlineData("Home", 0x47, true)]
    [InlineData("End", 0x4F, true)]
    [InlineData("PageUp", 0x49, true)]
    [InlineData("PageDown", 0x51, true)]
    [InlineData("NumpadEnter", 0x1C, true)]
    [InlineData("Numpad0", 0x52, false)]
    [InlineData("Numpad1", 0x4F, false)]
    [InlineData("NumpadAdd", 0x4E, false)]
    [InlineData("NumpadSubtract", 0x4A, false)]
    [InlineData("NumpadMultiply", 0x37, false)]
    [InlineData("NumpadDivide", 0x35, true)]
    [InlineData("NumpadDecimal", 0x53, false)]
    [InlineData("F1", 0x3B, false)]
    [InlineData("F10", 0x44, false)]
    [InlineData("F11", 0x57, false)]
    [InlineData("F12", 0x58, false)]
    [InlineData("CapsLock", 0x3A, false)]
    [InlineData("NumLock", 0x45, false)]
    [InlineData("ScrollLock", 0x46, false)]
    [InlineData("Backquote", 0x29, false)]
    [InlineData("Minus", 0x0C, false)]
    [InlineData("Equal", 0x0D, false)]
    [InlineData("BracketLeft", 0x1A, false)]
    [InlineData("BracketRight", 0x1B, false)]
    [InlineData("Backslash", 0x2B, false)]
    [InlineData("Semicolon", 0x27, false)]
    [InlineData("Quote", 0x28, false)]
    [InlineData("Comma", 0x33, false)]
    [InlineData("Period", 0x34, false)]
    [InlineData("Slash", 0x35, false)]
    [InlineData("IntlBackslash", 0x56, false)]
    public void Maps_representative_codes_to_set1_scan_codes(string code, int scanCode, bool extended)
    {
        Assert.True(KeyMap.TryGet(code, out var key), $"{code} should be mapped");
        Assert.Equal((ushort)scanCode, key.ScanCode);
        Assert.Equal(extended, key.Extended);
    }

    [Theory]
    [InlineData("")]
    [InlineData("Key")]
    [InlineData("keyw")]
    [InlineData("KeyWW")]
    [InlineData("KeyF13")]
    [InlineData("NumpadComma")]
    [InlineData("PrintScreen")]
    [InlineData("Pause")]
    [InlineData("Unknown")]
    [InlineData("0x11")]
    public void Unknown_or_unsupported_codes_are_rejected(string code)
    {
        Assert.False(KeyMap.TryGet(code, out _));
        Assert.False(KeyMap.IsSupported(code));
        Assert.Throws<KeyNotFoundException>(() => KeyMap.Get(code));
    }

    [Fact]
    public void Null_code_is_rejected()
    {
        Assert.False(KeyMap.TryGet(null, out _));
        Assert.False(KeyMap.IsSupported(null));
    }

    [Fact]
    public void Covers_every_required_protocol_key()
    {
        var required = new List<string>();
        foreach (char c in "ABCDEFGHIJKLMNOPQRSTUVWXYZ") required.Add("Key" + c);
        for (int d = 0; d <= 9; d++) required.Add("Digit" + d);
        required.AddRange(new[]
        {
            "Backquote", "Minus", "Equal", "BracketLeft", "BracketRight", "Backslash", "Semicolon", "Quote",
            "Comma", "Period", "Slash", "IntlBackslash",
            "Escape", "Tab", "CapsLock", "Enter", "Backspace", "Space", "Insert", "Delete", "Home", "End",
            "PageUp", "PageDown", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
            "ShiftLeft", "ShiftRight", "ControlLeft", "ControlRight", "AltLeft", "AltRight",
            "MetaLeft", "MetaRight", "ContextMenu",
            "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12",
            "NumLock", "ScrollLock",
            "Numpad0", "Numpad1", "Numpad2", "Numpad3", "Numpad4", "Numpad5", "Numpad6", "Numpad7", "Numpad8", "Numpad9",
            "NumpadAdd", "NumpadSubtract", "NumpadMultiply", "NumpadDivide", "NumpadDecimal", "NumpadEnter",
        });

        foreach (var code in required)
        {
            Assert.True(KeyMap.IsSupported(code), $"Required protocol code missing from KeyMap: {code}");
            Assert.True(KeyMap.TryGet(code, out var key));
            Assert.True(key.ScanCode > 0);
        }

        // No extras beyond the required table.
        Assert.Equal(required.OrderBy(x => x, StringComparer.Ordinal), KeyMap.SupportedCodes.OrderBy(x => x, StringComparer.Ordinal));
    }

    [Fact]
    public void Scan_codes_are_unique_per_extended_flag()
    {
        var seen = new HashSet<(ushort, bool)>();
        foreach (var code in KeyMap.SupportedCodes)
        {
            var key = KeyMap.Get(code);
            Assert.True(seen.Add((key.ScanCode, key.Extended)), $"Duplicate scan code mapping for {code}");
        }
    }
}
