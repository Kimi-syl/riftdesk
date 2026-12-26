using System.ComponentModel;
using System.Drawing;
using System.Runtime.InteropServices;

namespace RiftDesk.Core.Input;

/// <summary>
/// Production input injection through Win32 <c>SendInput</c>.
/// <list type="bullet">
/// <item>Keys are injected as set-1 scan codes (<c>KEYEVENTF_SCANCODE</c> + <c>KEYEVENTF_EXTENDEDKEY</c> when required).</item>
/// <item>Relative mouse: <c>MOUSEEVENTF_MOVE | MOUSEEVENTF_MOVE_NOCOALESCE</c>.</item>
/// <item>Absolute mouse: <c>MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK</c>, mapped from the captured display.</item>
/// <item>Buttons and wheel use ordinary mouse flags.</item>
/// </list>
/// No gamepad API, no ViGEm, no driver is involved. Injection failures are recorded
/// (<see cref="FailedSendCount"/>, <see cref="LastError"/>) instead of throwing, so a blocked
/// desktop can never crash a streaming connection.
/// </summary>
public sealed class WindowsInputSink : IInputSink
{
    private Rectangle _displayBounds;
    private readonly int _displayIndex = -1;

    /// <summary>Uses the primary display for absolute coordinate mapping.</summary>
    public WindowsInputSink() : this(DisplayInfo.GetPrimary()) { }

    /// <summary>Uses display <paramref name="displayIndex"/> (same indexing as <c>--display</c>).</summary>
    public WindowsInputSink(int displayIndex)
    {
        _displayIndex = displayIndex;
        _displayBounds = DisplayInfo.GetByIndex(displayIndex).Bounds;
    }

    /// <summary>Uses an explicit display rectangle (physical pixels) for absolute coordinate mapping.</summary>
    public WindowsInputSink(DisplayInfo display)
    {
        ArgumentNullException.ThrowIfNull(display);
        _displayBounds = display.Bounds;
    }

    /// <summary>Current display rectangle; follows resolution/rotation changes when constructed by display index.</summary>
    private Rectangle CurrentDisplayBounds()
    {
        if (_displayIndex >= 0)
        {
            try
            {
                var bounds = DisplayInfo.GetByIndex(_displayIndex).Bounds;
                if (bounds.Width > 0 && bounds.Height > 0)
                {
                    _displayBounds = bounds;
                    return bounds;
                }
            }
            catch
            {
                // Keep the last known bounds during a transient display mode switch.
            }
        }
        return _displayBounds;
    }

    /// <summary>Number of <c>SendInput</c> calls that did not inject all events.</summary>
    public int FailedSendCount { get; private set; }

    /// <summary>Win32 error code of the most recent failed <c>SendInput</c> call (0 when the last call succeeded).</summary>
    public int LastError { get; private set; }

    public Rectangle DisplayBounds => CurrentDisplayBounds();

    // ------------------------------------------------------------------ keys

    public void KeyDown(ScanKey key) => SendKey(key, up: false);

    public void KeyUp(ScanKey key) => SendKey(key, up: true);

    private void SendKey(ScanKey key, bool up)
    {
        uint flags = KEYEVENTF_SCANCODE;
        if (key.Extended) flags |= KEYEVENTF_EXTENDEDKEY;
        if (up) flags |= KEYEVENTF_KEYUP;

        var input = new INPUT
        {
            type = INPUT_KEYBOARD,
            U = new InputUnion
            {
                ki = new KEYBDINPUT
                {
                    wVk = 0,
                    wScan = key.ScanCode,
                    dwFlags = flags,
                    time = 0,
                    dwExtraInfo = IntPtr.Zero,
                },
            },
        };
        Send(ref input);
    }

    // ------------------------------------------------------------------ mouse

    public void MouseButtonDown(MouseButton button) => SendMouse(ButtonFlags(button, down: true), 0, 0, 0);

    public void MouseButtonUp(MouseButton button) => SendMouse(ButtonFlags(button, down: false), 0, 0, 0);

    public void MouseMoveAbsolute(double x, double y)
    {
        GetVirtualScreen(out int vx, out int vy, out int vw, out int vh);
        var virtualScreen = new Rectangle(vx, vy, vw, vh);
        var (ax, ay) = InputCoordinates.MapToAbsolute(x, y, CurrentDisplayBounds(), virtualScreen);
        SendMouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, ax, ay, 0);
    }

    public void MouseMoveRelative(int dx, int dy) =>
        SendMouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_MOVE_NOCOALESCE, dx, dy, 0);

    public void MouseWheel(int deltaY) =>
        SendMouse(MOUSEEVENTF_WHEEL, 0, 0, unchecked((uint)deltaY));

    private static uint ButtonFlags(MouseButton button, bool down) => button switch
    {
        MouseButton.Left => down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP,
        MouseButton.Right => down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP,
        MouseButton.Middle => down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP,
        _ => throw new ArgumentOutOfRangeException(nameof(button), button, "Unsupported mouse button."),
    };

    private void SendMouse(uint flags, int dx, int dy, uint mouseData)
    {
        var input = new INPUT
        {
            type = INPUT_MOUSE,
            U = new InputUnion
            {
                mi = new MOUSEINPUT
                {
                    dx = dx,
                    dy = dy,
                    mouseData = mouseData,
                    dwFlags = flags,
                    time = 0,
                    dwExtraInfo = IntPtr.Zero,
                },
            },
        };
        Send(ref input);
    }

    private void Send(ref INPUT input)
    {
        var inputs = new[] { input };
        uint sent = SendInput(1, inputs, Marshal.SizeOf<INPUT>());
        if (sent != 1)
        {
            FailedSendCount++;
            LastError = Marshal.GetLastWin32Error();
            if (LastError == 0) LastError = -1;
        }
        else
        {
            LastError = 0;
        }
    }

    // ------------------------------------------------------------------ native

    private const uint INPUT_MOUSE = 0;
    private const uint INPUT_KEYBOARD = 1;

    private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    private const uint KEYEVENTF_KEYUP = 0x0002;
    private const uint KEYEVENTF_SCANCODE = 0x0008;

    private const uint MOUSEEVENTF_MOVE = 0x0001;
    private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    private const uint MOUSEEVENTF_LEFTUP = 0x0004;
    private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    private const uint MOUSEEVENTF_WHEEL = 0x0800;
    private const uint MOUSEEVENTF_MOVE_NOCOALESCE = 0x2000;
    private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
    private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;

    private const int SM_XVIRTUALSCREEN = 76;
    private const int SM_YVIRTUALSCREEN = 77;
    private const int SM_CXVIRTUALSCREEN = 78;
    private const int SM_CYVIRTUALSCREEN = 79;

    private static void GetVirtualScreen(out int x, out int y, out int width, out int height)
    {
        x = GetSystemMetrics(SM_XVIRTUALSCREEN);
        y = GetSystemMetrics(SM_YVIRTUALSCREEN);
        width = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        if (width <= 0 || height <= 0)
        {
            // Should not happen on an interactive desktop; fall back to a harmless 1x1 area.
            x = 0; y = 0; width = Math.Max(1, width); height = Math.Max(1, height);
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT
    {
        public uint type;
        public InputUnion U;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct InputUnion
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT
    {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT
    {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int nIndex);
}
