using System.Runtime.InteropServices;

namespace RiftDesk.Core.Input;

/// <summary>
/// Process DPI awareness. Must be called before any window, screen DC or cursor metric is used
/// so that display bounds, GDI capture and absolute mouse coordinates all line up in physical pixels.
/// </summary>
public static class DpiAwareness
{
    private static readonly IntPtr PerMonitorAwareV2 = new(-4);

    /// <summary>Enables per-monitor-v2 DPI awareness (falls back to system DPI aware on old Windows). Idempotent.</summary>
    public static void EnablePerMonitorV2()
    {
        try
        {
            if (SetProcessDpiAwarenessContext(PerMonitorAwareV2)) return;
            // Already set (or unsupported): fall through to the legacy API, which is a harmless no-op
            // when awareness was already configured (e.g. by the application manifest).
            SetProcessDPIAware();
        }
        catch
        {
            // Never fatal: the host still works, only mixed-DPI coordinates would be off.
        }
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();
}
