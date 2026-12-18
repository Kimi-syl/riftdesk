using System.Diagnostics;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Text;
using RiftDesk.Core.Input;

namespace RiftDesk.InputProbe;

/// <summary>
/// QA input probe for RiftDesk.
///   --watch --seconds &lt;n&gt; --out &lt;file&gt;   log key/mouse transitions from Windows key state
///   --selftest                              live proof: W+Shift+Space hold/release + relative mouse via the
///                                           production WindowsInputSink / InputArbiter path.
/// </summary>
internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length == 0 || args.Contains("--help") || args.Contains("-h") || args.Contains("/?"))
        {
            PrintHelp();
            return args.Length == 0 ? 2 : 0;
        }

        try
        {
            if (args.Contains("--selftest"))
            {
                return SelfTest.Run();
            }
            if (args.Contains("--watch"))
            {
                return Watch.Run(args);
            }
            PrintHelp();
            return 2;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("InputProbe error: " + ex.Message);
            return 2;
        }
    }

    private static void PrintHelp()
    {
        Console.WriteLine("RiftDesk.InputProbe — live input probe");
        Console.WriteLine("  --watch --seconds <n> --out <file>   log key transitions (DOWN/UP KeyW) and mouse movement (MOUSE_MOVE dx=.. dy=..)");
        Console.WriteLine("  --selftest                           inject W+Shift+Space and a relative mouse move through the production path");
        Console.WriteLine("Watched keys: W A S D Shift Ctrl Space E R F 1-4 Esc Tab LMB RMB MMB");
    }
}

internal static class Watch
{
    private const int PollMs = 10;

    private static readonly (string Name, int[] Vks)[] Watched =
    {
        ("KeyW", new[] { 0x57 }), ("KeyA", new[] { 0x41 }), ("KeyS", new[] { 0x53 }), ("KeyD", new[] { 0x44 }),
        ("Shift", new[] { 0xA0, 0xA1 }), ("Ctrl", new[] { 0xA2, 0xA3 }), ("Space", new[] { 0x20 }),
        ("KeyE", new[] { 0x45 }), ("KeyR", new[] { 0x52 }), ("KeyF", new[] { 0x46 }),
        ("Digit1", new[] { 0x31 }), ("Digit2", new[] { 0x32 }), ("Digit3", new[] { 0x33 }), ("Digit4", new[] { 0x34 }),
        ("Escape", new[] { 0x1B }), ("Tab", new[] { 0x09 }),
        ("LMB", new[] { 0x01 }), ("RMB", new[] { 0x02 }), ("MMB", new[] { 0x04 }),
    };

    public static int Run(string[] args)
    {
        double seconds = 10;
        string? outPath = null;
        for (int i = 0; i < args.Length; i++)
        {
            if (args[i] == "--seconds" && i + 1 < args.Length && double.TryParse(args[i + 1], System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var s)) { seconds = s; i++; }
            else if (args[i] == "--out" && i + 1 < args.Length) { outPath = args[i + 1]; i++; }
        }
        if (seconds <= 0) seconds = 1;

        StreamWriter writer;
        if (outPath != null)
        {
            var full = Path.GetFullPath(outPath);
            var dir = Path.GetDirectoryName(full);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            writer = new StreamWriter(new FileStream(full, FileMode.Create, FileAccess.Write, FileShare.ReadWrite)) { AutoFlush = true };
        }
        else
        {
            writer = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
        }

        using (writer)
        {
            writer.WriteLine($"# RiftDesk InputProbe watch start {DateTime.Now:yyyy-MM-dd HH:mm:ss.fff} seconds={seconds.ToString(System.Globalization.CultureInfo.InvariantCulture)}");
            var prev = new bool[Watched.Length];
            for (int k = 0; k < Watched.Length; k++) prev[k] = IsDown(Watched[k].Vks);

            Native.GetCursorPos(out var lastPos);
            int accDx = 0, accDy = 0;
            var lastMoveFlush = Stopwatch.GetTimestamp();
            var clock = Stopwatch.StartNew();

            while (clock.Elapsed.TotalSeconds < seconds)
            {
                for (int k = 0; k < Watched.Length; k++)
                {
                    bool now = IsDown(Watched[k].Vks);
                    if (now != prev[k])
                    {
                        prev[k] = now;
                        writer.WriteLine($"{DateTime.Now:yyyy-MM-dd HH:mm:ss.fff} {(now ? "DOWN" : "UP")} {Watched[k].Name}");
                    }
                }

                if (Native.GetCursorPos(out var pos))
                {
                    int dx = pos.X - lastPos.X, dy = pos.Y - lastPos.Y;
                    lastPos = pos;
                    if (dx != 0 || dy != 0) { accDx += dx; accDy += dy; }
                    if ((accDx != 0 || accDy != 0) && Stopwatch.GetElapsedTime(lastMoveFlush).TotalMilliseconds >= 50)
                    {
                        writer.WriteLine($"{DateTime.Now:yyyy-MM-dd HH:mm:ss.fff} MOUSE_MOVE dx={accDx} dy={accDy}");
                        accDx = 0; accDy = 0;
                        lastMoveFlush = Stopwatch.GetTimestamp();
                    }
                }

                Thread.Sleep(PollMs);
            }

            if (accDx != 0 || accDy != 0)
            {
                writer.WriteLine($"{DateTime.Now:yyyy-MM-dd HH:mm:ss.fff} MOUSE_MOVE dx={accDx} dy={accDy}");
            }
            writer.WriteLine($"# RiftDesk InputProbe watch end {DateTime.Now:yyyy-MM-dd HH:mm:ss.fff}");
        }

        return 0;
    }

    private static bool IsDown(int[] vks)
    {
        foreach (var vk in vks)
        {
            if ((Native.GetAsyncKeyState(vk) & 0x8000) != 0) return true;
        }
        return false;
    }
}

internal static class SelfTest
{
    private static readonly (string Code, string Name, int Vk)[] Keys =
    {
        ("KeyW", "W", 0x57),
        ("ShiftLeft", "Shift", 0xA0),
        ("Space", "Space", 0x20),
    };

    public static int Run()
    {
        var results = new List<string>();
        var gate = new object();
        void Report(string line) { lock (gate) { results.Add(line); Console.WriteLine(line); } }

        DpiAwareness.EnablePerMonitorV2();

        // A non-interactive / locked desktop cannot be tested safely: report SKIP instead of injecting.
        if (!Environment.UserInteractive || !Native.IsWindowStationInteractive())
        {
            Report("SKIP non-interactive desktop (no input desktop); real input was not injected");
            return 0;
        }

        int exit = 0;
        var thread = new Thread(() =>
        {
            using var form = new ProbeForm();
            form.Shown += async (_, _) =>
            {
                try
                {
                    exit = await RunSequenceAsync(form, Report).ConfigureAwait(true);
                }
                catch (Exception ex)
                {
                    Report("FAIL selftest threw: " + ex.GetType().Name + ": " + ex.Message);
                    exit = 1;
                }
                finally
                {
                    form.Close();
                }
            };
            Application.Run(form);
        });
        thread.SetApartmentState(ApartmentState.STA);
        thread.IsBackground = true;
        thread.Start();
        if (!thread.Join(TimeSpan.FromSeconds(25)))
        {
            Console.WriteLine("FAIL selftest timed out");
            return 1;
        }

        bool anySkip = false;
        lock (gate) { anySkip = results.Any(r => r.StartsWith("SKIP", StringComparison.Ordinal)); }
        if (anySkip) return 0;
        return exit;
    }

    private static async Task<int> RunSequenceAsync(Form form, Action<string> report)
    {
        // Make sure our window really is the foreground target before injecting anything.
        bool foreground = false;
        for (int i = 0; i < 25 && !foreground; i++)
        {
            form.Activate();
            Native.SetForegroundWindow(form.Handle);
            await Task.Delay(40);
            foreground = Native.GetForegroundWindow() == form.Handle;
        }
        if (!foreground)
        {
            bool noForeground = Native.GetForegroundWindow() == IntPtr.Zero;
            report(noForeground
                ? "SKIP no foreground window (desktop is locked or the session is disconnected); real input was not injected"
                : "SKIP could not bring the test window to the foreground (desktop in use); real input was not injected");
            return 0;
        }

        // Baseline: the three keys must be up before we start.
        if (Keys.Any(k => (Native.GetAsyncKeyState(k.Vk) & 0x8000) != 0))
        {
            report("SKIP a target key is already held down on this desktop");
            return 0;
        }

        var sink = new WindowsInputSink();
        var arbiter = new InputArbiter(sink, enabled: true);
        int failures = 0;

        void Check(bool ok, string pass, string fail)
        {
            if (ok) report("PASS " + pass);
            else { failures++; report("FAIL " + fail); }
        }

        // 1) Simultaneous W + Shift + Space down through the production arbiter/sink.
        foreach (var k in Keys) arbiter.KeyDown("probe", "kbd", k.Code);
        await Task.Delay(120);

        foreach (var k in Keys)
        {
            bool down = (Native.GetAsyncKeyState(k.Vk) & 0x8000) != 0;
            Check(down, $"key down {k.Name} (scan 0x{KeyMap.Get(k.Code).ScanCode:X2}) observed by Windows", $"key down {k.Name} NOT observed (GetAsyncKeyState)");
        }
        Check(arbiter.HeldKeyCount == 3, "arbiter holds 3 keys simultaneously (W+Shift+Space)", $"arbiter held {arbiter.HeldKeyCount} keys, expected 3");

        // 2) Still held (no premature key-up), then release all.
        await Task.Delay(150);
        Check(Keys.All(k => (Native.GetAsyncKeyState(k.Vk) & 0x8000) != 0), "W+Shift+Space still held after 270 ms (no premature key-up)", "a held key was released prematurely");

        arbiter.ReleaseAll();
        await Task.Delay(120);
        foreach (var k in Keys)
        {
            bool up = (Native.GetAsyncKeyState(k.Vk) & 0x8000) == 0;
            Check(up, $"key up {k.Name} observed by Windows", $"key up {k.Name} NOT observed (stuck key)");
        }
        Check(arbiter.HeldKeyCount == 0, "arbiter released all keys", $"arbiter still holds {arbiter.HeldKeyCount} keys");

        // 3) Relative mouse move: inject (dx,dy) and observe the cursor actually move.
        Native.GetCursorPos(out var before);
        const int dx = 40, dy = 25;
        arbiter.MouseMoveRelative(dx, dy);
        await Task.Delay(150);
        Native.GetCursorPos(out var after);
        Native.SetCursorPos(before.X, before.Y);   // put the cursor back where it was

        int actualDx = after.X - before.X, actualDy = after.Y - before.Y;
        bool moved = actualDx != 0 || actualDy != 0;
        bool sameDirection = (actualDx == 0 || Math.Sign(actualDx) == Math.Sign(dx)) && (actualDy == 0 || Math.Sign(actualDy) == Math.Sign(dy));
        Check(moved && sameDirection,
            $"relative mouse move injected dx={dx} dy={dy}, cursor moved dx={actualDx} dy={actualDy} (from {before.X},{before.Y} to {after.X},{after.Y})",
            $"relative mouse move dx={dx} dy={dy} produced cursor delta dx={actualDx} dy={actualDy} (expected same sign, non-zero)");

        Check(sink.FailedSendCount == 0, "SendInput reported no failures", $"SendInput failed {sink.FailedSendCount} time(s), last error {sink.LastError}");

        report(failures == 0 ? "RESULT PASS all live input checks passed" : $"RESULT FAIL {failures} check(s) failed");
        return failures == 0 ? 0 : 1;
    }

    private sealed class ProbeForm : Form
    {
        public ProbeForm()
        {
            Text = "RiftDesk input self-test";
            FormBorderStyle = FormBorderStyle.FixedToolWindow;
            StartPosition = FormStartPosition.CenterScreen;
            ShowInTaskbar = false;
            TopMost = true;
            ClientSize = new Size(360, 96);
            BackColor = Color.FromArgb(12, 19, 32);
            ForeColor = Color.FromArgb(242, 246, 251);
            Font = new Font("Segoe UI", 11f);
            Controls.Add(new Label
            {
                Dock = DockStyle.Fill,
                TextAlign = ContentAlignment.MiddleCenter,
                Text = "RiftDesk is testing real keyboard + mouse injection.\r\nThis window closes automatically.",
                ForeColor = Color.FromArgb(242, 246, 251),
                BackColor = Color.Transparent,
            });
        }
    }
}

internal static class Native
{
    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X; public int Y; }

    [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT point);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern IntPtr GetProcessWindowStation();
    [DllImport("user32.dll")] private static extern IntPtr GetThreadDesktop(uint threadId);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern bool GetUserObjectInformation(IntPtr hObj, int nIndex, StringBuilder pvInfo, int nLength, out int lpnLengthNeeded);

    /// <summary>True when the current window station is interactive (WinSta0) and not on a non-input desktop.</summary>
    public static bool IsWindowStationInteractive()
    {
        try
        {
            var sb = new StringBuilder(256);
            if (GetUserObjectInformation(GetProcessWindowStation(), 2 /* UOI_NAME */, sb, sb.Capacity * 2, out _))
            {
                var name = sb.ToString();
                if (!string.Equals(name, "WinSta0", StringComparison.OrdinalIgnoreCase)) return false;
            }
            return true;
        }
        catch
        {
            return false;
        }
    }
}
