namespace RiftDesk.Core.Clipboard;

/// <summary>
/// Text clipboard boundary. <see cref="WindowsClipboard"/> is production (Win32 CF_UNICODETEXT);
/// tests inject a fake so they never touch the real clipboard.
/// </summary>
public interface IClipboard
{
    /// <summary>Returns the current clipboard text, or null when the clipboard is empty or unavailable.</summary>
    string? GetText();

    /// <summary>Replaces the clipboard with plain text. Returns false when the clipboard cannot be opened.</summary>
    bool SetText(string text);
}
