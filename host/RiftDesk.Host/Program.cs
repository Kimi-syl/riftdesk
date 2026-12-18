using RiftDesk.Core.Input;

namespace RiftDesk.Host;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        var parsed = HostArgs.Parse(args);

        if (parsed.Headless || parsed.ShowHelp || parsed.Error != null)
        {
            return HeadlessRunner.RunAsync(parsed).GetAwaiter().GetResult();
        }

        DpiAwareness.EnablePerMonitorV2();
        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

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
