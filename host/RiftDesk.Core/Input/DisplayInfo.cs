using System.Drawing;
using System.Runtime.InteropServices;

namespace RiftDesk.Core.Input;

/// <summary>A physical display as reported by <c>EnumDisplayMonitors</c> (physical pixels when DPI aware).</summary>
public sealed record DisplayInfo(int Index, string DeviceName, Rectangle Bounds, bool IsPrimary)
{
    /// <summary>Enumerates displays in the order used by <c>--display &lt;index&gt;</c>.</summary>
    public static IReadOnlyList<DisplayInfo> GetAll()
    {
        var list = new List<DisplayInfo>();
        MonitorEnumProc callback = (IntPtr hMonitor, IntPtr hdc, ref RECT rect, IntPtr data) =>
        {
            var info = new MONITORINFOEX { cbSize = Marshal.SizeOf<MONITORINFOEX>() };
            if (GetMonitorInfo(hMonitor, ref info))
            {
                var b = info.rcMonitor;
                var bounds = Rectangle.FromLTRB(b.Left, b.Top, b.Right, b.Bottom);
                list.Add(new DisplayInfo(list.Count, info.szDevice ?? string.Empty, bounds,
                    (info.dwFlags & MONITORINFOF_PRIMARY) != 0));
            }
            return true;
        };
        try
        {
            EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, callback, IntPtr.Zero);
        }
        finally
        {
            GC.KeepAlive(callback);
        }
        return list;
    }

    /// <summary>The primary display, or the first display when none is flagged primary.</summary>
    public static DisplayInfo GetPrimary()
    {
        var all = GetAll();
        if (all.Count == 0) throw new InvalidOperationException("No display monitors were found.");
        return all.FirstOrDefault(d => d.IsPrimary) ?? all[0];
    }

    /// <summary>Display at <paramref name="index"/>; throws with a helpful message when out of range.</summary>
    public static DisplayInfo GetByIndex(int index)
    {
        var all = GetAll();
        if (all.Count == 0) throw new InvalidOperationException("No display monitors were found.");
        if (index < 0 || index >= all.Count)
            throw new ArgumentOutOfRangeException(nameof(index), $"Display index {index} is out of range (found {all.Count} display(s)).");
        return all[index];
    }

    private const int MONITORINFOF_PRIMARY = 0x00000001;

    private delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdc, ref RECT lprcMonitor, IntPtr dwData);

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct MONITORINFOEX
    {
        public int cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public int dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string szDevice;
    }

    [DllImport("user32.dll")]
    private static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr lprcClip, MonitorEnumProc lpfnEnum, IntPtr dwData);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFOEX lpmi);
}
