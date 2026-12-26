using System.Globalization;
using System.Runtime.InteropServices;
using System.Text.Json;
using RiftDesk.Core.Server;

namespace RiftDesk.Host;

/// <summary>Minimal console + optional log-file sink. Never receives PINs or tokens.</summary>
internal sealed class LogSink : IDisposable
{
    private readonly object _gate = new();
    private readonly StreamWriter? _file;
    private readonly TextWriter? _console;

    public LogSink(string? logFile, bool console = true)
    {
        _console = console ? Console.Out : null;
        if (!string.IsNullOrWhiteSpace(logFile))
        {
            try
            {
                var full = Path.GetFullPath(logFile);
                var dir = Path.GetDirectoryName(full);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                _file = new StreamWriter(new FileStream(full, FileMode.Append, FileAccess.Write, FileShare.ReadWrite)) { AutoFlush = true };
            }
            catch (Exception ex)
            {
                _console?.WriteLine("WARN could not open log file: " + ex.Message);
            }
        }
    }

    public void Line(string message)
    {
        var line = $"[{DateTime.Now:HH:mm:ss}] {message}";
        lock (_gate)
        {
            try { _console?.WriteLine(line); } catch { /* console gone */ }
            try { _file?.WriteLine($"{DateTime.Now:yyyy-MM-dd} {line}"); } catch { /* ignore */ }
        }
    }

    public void Error(string message) => Line("ERROR " + message);

    /// <summary>Writes only to the console (used for the operator-visible PIN when there is no ready file).</summary>
    public void ConsoleOnly(string message)
    {
        lock (_gate)
        {
            try { _console?.WriteLine(message); } catch { /* ignore */ }
        }
    }

    public void Dispose()
    {
        lock (_gate)
        {
            try { _file?.Dispose(); } catch { /* ignore */ }
        }
    }
}

/// <summary>Headless host: Kestrel + ready file + stdin control commands. No WinForms.</summary>
internal static class HeadlessRunner
{
    [DllImport("kernel32.dll")] private static extern bool AttachConsole(int processId);
    [DllImport("kernel32.dll")] private static extern bool FreeConsole();

    public static async Task<int> RunAsync(HostArgs args)
    {
        if (args.Headless)
        {
            // A WinExe started without an inherited console (e.g. from Explorer or a service) gets the parent's console if any.
            try
            {
                if (!ConsoleIsAttached()) AttachConsole(-1);
            }
            catch { /* best effort */ }
        }

        using var log = new LogSink(args.LogFile);
        if (args.ShowHelp)
        {
            log.Line(args.HelpText);
            return 0;
        }
        if (args.Error != null)
        {
            log.Error(args.Error);
            log.Line("Run with --help for usage.");
            return 2;
        }

        RiftDeskOptions options;
        try
        {
            options = args.ToOptions();
        }
        catch (Exception ex)
        {
            log.Error("Invalid configuration: " + ex.Message);
            return 2;
        }

        var quit = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);

        RiftDeskServer server;
        try
        {
            server = await RiftDeskServer.StartAsync(options).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            log.Error("Failed to start: " + ex.Message);
            return 1;
        }

        var readyPath = string.IsNullOrWhiteSpace(args.ReadyFile) ? null : Path.GetFullPath(args.ReadyFile.Trim());

        void WriteReadyFile()
        {
            if (readyPath == null) return;
            try
            {
                WriteReadyJson(readyPath, server, options);
            }
            catch (Exception ex)
            {
                log.Error("Could not write ready file: " + ex.Message);
            }
        }

        void LogConsolePinIfNeeded()
        {
            if (readyPath != null) return;
            log.ConsoleOnly("Pairing PIN: " + server.Pairing.CurrentPin + (server.Pairing.IsFixedPin ? " (fixed)" : ""));
        }

        void LogTailscale()
        {
            var ts = server.Tailscale.Status;
            if (ts.State == RiftDesk.Core.Tailscale.TailscaleState.Disabled) return;
            if (ts.IsRunning && !string.IsNullOrWhiteSpace(ts.Url))
            {
                log.Line($"tailscale: {ts.DnsName} · {ts.Url}" +
                         (!string.IsNullOrWhiteSpace(ts.DirectUrl) ? $" (direct {ts.DirectUrl})" : string.Empty));
            }
            else
            {
                log.Line($"tailscale: {ts.State}" + (string.IsNullOrWhiteSpace(ts.Error) ? string.Empty : " · " + ts.Error));
            }
        }

        WriteReadyFile();

        var extraLanUrls = server.LanUrls.Where(u => !string.Equals(u, server.LocalUrl, StringComparison.Ordinal)).ToList();
        log.Line($"RiftDesk host {RiftDeskOptions.ProductVersion} listening on {server.LocalUrl}" +
                 (extraLanUrls.Count > 0 ? " (LAN: " + string.Join(", ", extraLanUrls) + ")" :
                  server.LanUrls.Count > 0 ? " (bound interface only)" : " (loopback only)"));
        log.Line($"web root: {server.WebRootPath} ({(server.WebRootAvailable ? "index.html found" : "MISSING - serving a setup page instead of the web client")})");
        log.Line($"data dir: {options.DataDirectory}");
        log.Line($"stream: {options.Fps} fps, JPEG quality {options.JpegQuality}, capture {server.CaptureBackendName}, H.264 {(server.H264Available ? "available" : "unavailable (JPEG fallback)")}, display {options.DisplayIndex} ({server.Screen.DisplaySize.Width}x{server.Screen.DisplaySize.Height})");
        log.Line($"remote input: {(options.InputEnabled ? "enabled" : "disabled at start")}");
        log.Line($"system audio: {(options.AudioEnabled ? "enabled (WASAPI loopback, starts when a client listens)" : "disabled")}");
        log.Line($"clipboard exchange: {(options.ClipboardEnabled ? "enabled (on-demand text only)" : "disabled")}");
        LogTailscale();
        log.Line($"ready file: {readyPath ?? "(none)"}");
        if (readyPath != null)
        {
            log.Line("pairing PIN is in the ready file (not written to logs)");
        }
        else
        {
            LogConsolePinIfNeeded();
            log.Line("pairing PIN shown on console only (use --ready-file for automation)");
        }
        log.Line("stdin commands: pause | resume | release | disconnect-all | newpin | status | quit");

        // Keep the ready file in sync with the PIN (rotations on expiry / success / newpin).
        // Without a ready file, the rotating PIN must still be visible to the operator on the console.
        var pairingLogGate = new object();
        void OnPairingChanged()
        {
            lock (pairingLogGate)
            {
                WriteReadyFile();
                if (server.Pairing.IsFixedPin) return;
                LogConsolePinIfNeeded();
                log.Line($"pairing state changed: {server.Pairing.DeviceCount} paired device(s), PIN rotated (expires in {Math.Max(0, (int)server.Pairing.PinRemaining.TotalSeconds)} s)");
            }
        }
        server.PairingChanged += OnPairingChanged;
        void OnTailscaleChanged()
        {
            lock (pairingLogGate)
            {
                WriteReadyFile();
                LogTailscale();
            }
        }
        var audioLogGate = new object();
        void LogAudio()
        {
            if (!server.AudioEnabled) { log.Line("audio: disabled"); return; }
            var err = server.LastAudioError;
            log.Line(server.AudioCapturing
                ? $"audio: capturing {server.AudioSampleRate} Hz stereo -> {server.AudioListenerCount} listener(s)"
                : err != null ? "audio: unavailable · " + err : "audio: enabled, no listeners");
        }
        void OnAudioChanged()
        {
            lock (audioLogGate)
            {
                WriteReadyFile();
                LogAudio();
            }
        }
        server.AudioChanged += OnAudioChanged;
        server.Tailscale.Changed += OnTailscaleChanged;
        server.ClientsChanged += () => log.Line($"clients: {server.Clients.Count} connected");
        server.InputEnabledChanged += enabled => log.Line(enabled ? "remote input enabled" : "remote input disabled (all held keys/buttons released)");

        Console.CancelKeyPress += (_, e) =>
        {
            e.Cancel = true;
            quit.TrySetResult(0);
        };
        try
        {
            using var sigterm = PosixSignalRegistration.Create(PosixSignal.SIGTERM, ctx =>
            {
                ctx.Cancel = true;
                quit.TrySetResult(0);
            });
            using var sigint = PosixSignalRegistration.Create(PosixSignal.SIGINT, ctx =>
            {
                ctx.Cancel = true;
                quit.TrySetResult(0);
            });

            AppDomain.CurrentDomain.ProcessExit += (_, _) =>
            {
                // Best effort: the OS also releases keys when the process exits.
                try { server.StopAsync().Wait(TimeSpan.FromSeconds(3)); } catch { /* ignore */ }
            };

            _ = Task.Run(async () =>
            {
                try
                {
                    while (true)
                    {
                        var line = await Console.In.ReadLineAsync().ConfigureAwait(false);
                        if (line == null) return; // stdin closed: keep running until Ctrl+C / terminate
                        if (await HandleCommandAsync(line, server, log, quit).ConfigureAwait(false)) return;
                    }
                }
                catch
                {
                    // stdin unavailable: keep serving
                }
            });

            var exitCode = await quit.Task.ConfigureAwait(false);
            log.Line("stopping (releasing all held input, closing clients with 1012)...");
            try { await server.StopAsync().ConfigureAwait(false); } catch (Exception ex) { log.Error("stop: " + ex.Message); }
            log.Line("stopped");
            return exitCode;
        }
        finally
        {
            server.PairingChanged -= OnPairingChanged;
            server.AudioChanged -= OnAudioChanged;
            server.Tailscale.Changed -= OnTailscaleChanged;
            if (readyPath != null)
            {
                try { File.Delete(readyPath); } catch { /* ignore */ }
            }
            await server.DisposeAsync().ConfigureAwait(false);
        }
    }

    private static async Task<bool> HandleCommandAsync(string rawLine, RiftDeskServer server, LogSink log, TaskCompletionSource<int> quit)
    {
        var line = rawLine.Trim();
        if (line.Length == 0) return false;
        var command = line.Split(new[] { ' ', '\t' }, 2, StringSplitOptions.RemoveEmptyEntries)[0].ToLowerInvariant();
        switch (command)
        {
            case "pause":
            case "disable-input":
                server.SetInputEnabled(false);
                return false;
            case "resume":
            case "enable-input":
                server.SetInputEnabled(true);
                return false;
            case "release":
            case "release-all":
                server.Input.ReleaseAll();
                log.Line("releaseAll: every held key/button released");
                return false;
            case "disconnect-all":
            case "disconnectall":
                await server.DisconnectAllAsync().ConfigureAwait(false);
                log.Line("disconnect-all: released input and closed " + "all client connections");
                return false;
            case "newpin":
                {
                    var pin = server.Pairing.RotatePin();
                    log.Line(server.Pairing.IsFixedPin ? "newpin: fixed PIN (--pin) does not rotate" : "newpin: PIN rotated");
                    _ = pin;
                    return false;
                }
            case "status":
                log.Line($"status: clients={server.Clients.Count} input={(server.InputEnabled ? "enabled" : "paused")} " +
                         $"pin={(server.Pairing.IsFixedPin ? "fixed" : "rotating, expires in " + Math.Max(0, (int)server.Pairing.PinRemaining.TotalSeconds) + " s")} " +
                         $"paired={server.Pairing.DeviceCount} frames={server.FramesCaptured} url={server.LocalUrl}");
                return false;
            case "quit":
            case "exit":
            case "stop":
                quit.TrySetResult(0);
                return true;
            case "help":
                log.Line("stdin commands: pause | resume | release | disconnect-all | newpin | status | quit");
                return false;
            default:
                log.Line("unknown command '" + command + "' (pause | resume | release | disconnect-all | newpin | status | quit)");
                return false;
        }
    }

    private static bool ConsoleIsAttached()
    {
        try { return GetConsoleWindow() != IntPtr.Zero; } catch { return false; }
    }

    [DllImport("kernel32.dll")] private static extern IntPtr GetConsoleWindow();

    /// <summary>Atomically writes the ready JSON: {"url","pin",...} — see docs/ARCHITECTURE.md.</summary>
    public static void WriteReadyJson(string path, RiftDeskServer server, RiftDeskOptions options)
    {
        var dir = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);

        var pin = server.Pairing.CurrentPin;
        var display = server.Screen.DisplaySize;
        var ts = server.Tailscale.Status;
        var payload = new Dictionary<string, object?>
        {
            ["url"] = server.LocalUrl,
            ["primaryUrl"] = server.PrimaryUrl,
            ["pin"] = pin,
            ["hostName"] = options.HostName,
            ["version"] = RiftDeskOptions.ProductVersion,
            ["port"] = server.Port,
            ["scheme"] = server.Scheme,
            ["urls"] = server.Urls,
            ["lanUrls"] = server.LanUrls,
            ["loopbackUrl"] = server.LoopbackUrl,
            ["tailscaleUrl"] = ts.Url,
            ["tailscale"] = new Dictionary<string, object?>
            {
                ["state"] = ts.State.ToString(),
                ["enabled"] = ts.Enabled,
                ["serveConfigured"] = ts.ServeConfigured,
                ["url"] = ts.Url,
                ["directUrl"] = ts.DirectUrl,
                ["dnsName"] = ts.DnsName,
                ["ipv4"] = ts.IPv4,
                ["httpsPort"] = ts.HttpsPort,
                ["peerCount"] = ts.PeerCount,
                ["directPeerCount"] = ts.DirectPeerCount,
                ["error"] = ts.Error,
            },
            ["pinFixed"] = server.Pairing.IsFixedPin,
            ["pinExpiresAt"] = server.Pairing.PinExpiresAt?.ToString("O", CultureInfo.InvariantCulture),
            ["pinLifetimeSeconds"] = 300,
            ["inputEnabled"] = server.InputEnabled,
            ["audio"] = new Dictionary<string, object?>
            {
                ["enabled"] = server.AudioEnabled,
                ["capturing"] = server.AudioCapturing,
                ["listeners"] = server.AudioListenerCount,
                ["sampleRate"] = server.AudioSampleRate,
                ["channels"] = server.AudioChannels,
                ["bitsPerSample"] = 16,
                ["chunkMs"] = 20,
                ["error"] = server.LastAudioError,
            },
            ["clipboard"] = new Dictionary<string, object?>
            {
                ["enabled"] = server.ClipboardEnabled,
                ["maxChars"] = RiftDeskServer.MaxClipboardChars,
            },
            ["fps"] = options.Fps,
            ["quality"] = options.JpegQuality,
            ["display"] = new Dictionary<string, object?> { ["width"] = display.Width, ["height"] = display.Height, ["index"] = options.DisplayIndex },
            ["webRoot"] = server.WebRootPath,
            ["webRootAvailable"] = server.WebRootAvailable,
            ["dataDir"] = options.DataDirectory,
            ["pid"] = Environment.ProcessId,
            ["startedAt"] = DateTimeOffset.Now.ToString("O", CultureInfo.InvariantCulture),
        };

        var json = JsonSerializer.Serialize(payload, new JsonSerializerOptions { WriteIndented = true });
        var tmp = path + ".tmp-" + Environment.ProcessId.ToString(CultureInfo.InvariantCulture) + "-" + Guid.NewGuid().ToString("N").Substring(0, 8);
        File.WriteAllText(tmp, json);
        File.Move(tmp, path, overwrite: true);
    }
}
