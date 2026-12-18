namespace RiftDesk.Core.Input;

public enum MouseButton
{
    Left = 0,
    Right = 1,
    Middle = 2,
}

/// <summary>
/// The injection boundary. <see cref="WindowsInputSink"/> is the production implementation
/// (Win32 <c>SendInput</c>); tests substitute a recording fake so they never touch the desktop.
/// </summary>
public interface IInputSink
{
    void KeyDown(ScanKey key);
    void KeyUp(ScanKey key);
    void MouseButtonDown(MouseButton button);
    void MouseButtonUp(MouseButton button);

    /// <summary>Absolute move, normalized 0..1 on the captured display (origin top-left).</summary>
    void MouseMoveAbsolute(double x, double y);

    /// <summary>Relative move in mouse units (already clamped by the arbiter).</summary>
    void MouseMoveRelative(int dx, int dy);

    /// <summary>Wheel delta in Windows wheel units (120 per notch, already clamped).</summary>
    void MouseWheel(int deltaY);
}
