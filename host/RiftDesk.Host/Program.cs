using RiftDesk.Core.Input;

namespace RiftDesk.Host;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        // Before any screen DC / display enumeration: both UI and headless capture must use physical pixels.
        DpiAwareness.EnablePerMonitorV2();

        var parsed = HostArgs.Parse(args);

        if (parsed.Headless || parsed.ShowHelp || parsed.Error != null)
        {
            return HeadlessRunner.RunAsync(parsed).GetAwaiter().GetResult();
        }

        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

        // UI mode is single-instance (the host lives in the tray). Headless instances stay independent.
        using var mutex = new Mutex(initiallyOwned: true, @"Local\RiftDesk.Host.UI", out bool createdNew);
        if (!createdNew)
        {
            MessageBox.Show(
                "RiftDesk is already running.\n\nLook for the RiftDesk icon in the system tray (click the ^ arrow near the clock).",
                "RiftDesk",
                MessageBoxButtons.OK,
                MessageBoxIcon.Information);
            return 0;
        }

        try
        {
            using var form = new MainForm(parsed);
            Application.Run(form);
            return 0;
        }
        catch (Exception ex)
        {
            MessageBox.Show("RiftDesk could not start:\n\n" + ex.Message, "RiftDesk", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }
}
