using System.Diagnostics;
using System.Text;
using Microsoft.Win32;

namespace RiftDesk.Core.Tailscale;

public sealed record TailscaleCommandResult(
    int ExitCode,
    string StdOut,
    string StdErr,
    bool TimedOut,
    string? Failure)
{
    public bool Ok => Failure == null && !TimedOut && ExitCode == 0;
}

public interface ITailscaleCli
{
    string? ResolveExecutable();
    Task<TailscaleCommandResult> RunAsync(string executablePath, IReadOnlyList<string> arguments, CancellationToken ct = default);
}

/// <summary>Runs the installed Tailscale for Windows CLI without a shell or console window.</summary>
public sealed class SystemTailscaleCli : ITailscaleCli
{
    private readonly string? _overridePath;

    public SystemTailscaleCli(string? executableOverride = null) => _overridePath = executableOverride;

    public string? ResolveExecutable()
    {
        var candidates = new List<string>();
        if (!string.IsNullOrWhiteSpace(_overridePath))
        {
            candidates.Add(Path.GetFullPath(_overridePath.Trim()));
        }
        else
        {
            string programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string programFilesX86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
            if (!string.IsNullOrWhiteSpace(programFiles))
                candidates.Add(Path.Combine(programFiles, "Tailscale", "tailscale.exe"));
            if (!string.IsNullOrWhiteSpace(programFilesX86))
                candidates.Add(Path.Combine(programFilesX86, "Tailscale", "tailscale.exe"));

            var serviceDir = TailscaleServiceDirectory();
            if (!string.IsNullOrWhiteSpace(serviceDir))
                candidates.Add(Path.Combine(serviceDir, "tailscale.exe"));

            foreach (var dir in (Environment.GetEnvironmentVariable("PATH") ?? string.Empty)
                         .Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
            {
                try { candidates.Add(Path.Combine(dir.Trim().Trim('"'), "tailscale.exe")); } catch { }
            }
        }

        foreach (var candidate in candidates)
        {
            try
            {
                if (File.Exists(candidate)) return Path.GetFullPath(candidate);
            }
            catch { /* ignore malformed PATH entries */ }
        }
        return null;
    }

    public async Task<TailscaleCommandResult> RunAsync(
        string executablePath,
        IReadOnlyList<string> arguments,
        CancellationToken ct = default)
    {
        var psi = new ProcessStartInfo
        {
            FileName = executablePath,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            WorkingDirectory = Path.GetDirectoryName(executablePath) ?? Environment.CurrentDirectory,
        };
        foreach (var argument in arguments) psi.ArgumentList.Add(argument);

        using var process = new Process { StartInfo = psi };
        try
        {
            if (!process.Start())
                return new TailscaleCommandResult(-1, string.Empty, string.Empty, false, "Could not start Tailscale.");
        }
        catch (Exception ex)
        {
            return new TailscaleCommandResult(-1, string.Empty, string.Empty, false, ex.Message);
        }

        var stdoutTask = process.StandardOutput.ReadToEndAsync();
        var stderrTask = process.StandardError.ReadToEndAsync();
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(8));
        try
        {
            await process.WaitForExitAsync(timeout.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            try { if (!process.HasExited) process.Kill(entireProcessTree: true); } catch { }
            var timedOut = !ct.IsCancellationRequested;
            return new TailscaleCommandResult(-1, string.Empty, string.Empty, timedOut,
                timedOut ? "Tailscale command timed out." : "Tailscale command was cancelled.");
        }

        var stdout = await stdoutTask.ConfigureAwait(false);
        var stderr = await stderrTask.ConfigureAwait(false);
        return new TailscaleCommandResult(process.ExitCode, stdout, stderr, false, null);
    }

    private static string? TailscaleServiceDirectory()
    {
        try
        {
            using var key = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Services\Tailscale");
            if (key?.GetValue("ImagePath") is not string imagePath || string.IsNullOrWhiteSpace(imagePath)) return null;
            imagePath = imagePath.Trim();
            string exe;
            if (imagePath.StartsWith('"'))
            {
                int end = imagePath.IndexOf('"', 1);
                if (end <= 1) return null;
                exe = imagePath[1..end];
            }
            else
            {
                int exeEnd = imagePath.IndexOf(".exe", StringComparison.OrdinalIgnoreCase);
                exe = exeEnd > 0 ? imagePath[..(exeEnd + 4)] : imagePath;
            }
            if (!string.Equals(Path.GetFileName(exe), "tailscaled.exe", StringComparison.OrdinalIgnoreCase)) return null;
            return Path.GetDirectoryName(exe);
        }
        catch
        {
            return null;
        }
    }
}
