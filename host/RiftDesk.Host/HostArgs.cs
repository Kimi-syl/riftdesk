using System.Globalization;
using RiftDesk.Core.Server;

namespace RiftDesk.Host;

/// <summary>Parsed command line for RiftDesk.Host (see docs/ARCHITECTURE.md "Host CLI &amp; WinForms UI").</summary>
internal sealed class HostArgs
{
    public bool Headless { get; private set; }
    public int Port { get; private set; } = RiftDeskOptions.DefaultPort;
    public string Bind { get; private set; } = "0.0.0.0";
    public string? Pin { get; private set; }
    public string? WebRoot { get; private set; }
    public string? DataDir { get; private set; }
    public int Fps { get; private set; } = RiftDeskOptions.DefaultFps;
    public int Quality { get; private set; } = 60;
    public int Display { get; private set; }
    public bool NoInput { get; private set; }
    public bool Audio { get; private set; } = true;
    public bool Clipboard { get; private set; } = true;
    public bool H264 { get; private set; } = true;
    public bool Tailscale { get; private set; }
    public bool NoTailscale { get; private set; }
    public int TailscaleHttpsPort { get; private set; } = RiftDeskOptions.DefaultTailscaleHttpsPort;
    public string? TlsCert { get; private set; }
    public string? TlsPassword { get; private set; }
    public string? ReadyFile { get; private set; }
    public string? LogFile { get; private set; }
    public bool ShowHelp { get; private set; }

    /// <summary>First argument problem, or null when the command line is valid.</summary>
    public string? Error { get; private set; }

    public string HelpText =>
        """
        RiftDesk.Host 0.3.0 — Windows host for RiftDesk (remote play for your PC)

        Usage: RiftDesk.Host.exe [options]
          (no --headless)         start the dark control panel (WinForms UI)
          --headless              run without UI (QA / automation / dev); reads commands from stdin
          --port <int>            TCP port, default 47800; 0 = ephemeral
          --bind <ip>             bind address, default 0.0.0.0
          --pin <6 digits>        fixed dev/QA PIN (never rotates or expires); omit for a rotating PIN
          --webroot <dir>         directory containing index.html + assets
          --data-dir <dir>        state/log directory; default %LOCALAPPDATA%\RiftDesk
          --fps <2-60>            capture rate target, default 60 (actual fps depends on capture/encoder speed)
          --quality <20-95>       JPEG quality, default 60
          --no-h264               disable Media Foundation H.264 encoder (JPEG only)
          --display <index>       display index to capture, default 0
          --no-input              start with remote keyboard/mouse disabled
          --no-audio              do not share system audio (WASAPI loopback)
          --audio                 share system audio (default)
          --no-clipboard          disable on-demand clipboard text exchange with clients
          --clipboard             allow clipboard text exchange (default)
          --tailscale             enable native Tailscale Serve integration in headless mode (UI mode is automatic)
          --no-tailscale          disable native Tailscale Serve integration
          --tailscale-https-port <port>  Tailnet HTTPS port, default 47843
          --tls-cert <pfx>        serve HTTPS with this certificate
          --tls-password <pw>     password for the PFX
          --ready-file <path>     write {"url","pin",...} atomically once listening (headless)
          --log-file <path>       append log lines to this file
          --help                  show this help

        Headless stdin commands: pause | resume | release | disconnect-all | newpin | status | quit
        """;

    public static HostArgs Parse(string[] args)
    {
        var a = new HostArgs();
        for (int i = 0; i < args.Length; i++)
        {
            var raw = args[i];
            if (string.IsNullOrEmpty(raw)) continue;
            string name = raw;
            string? inline = null;
            int eq = raw.IndexOf('=');
            if (raw.StartsWith("--", StringComparison.Ordinal) && eq > 2)
            {
                name = raw.Substring(0, eq);
                inline = raw.Substring(eq + 1);
            }

            string? TakeValue()
            {
                if (inline != null) return inline;
                if (i + 1 < args.Length && !(args[i + 1].StartsWith("--", StringComparison.Ordinal) && args[i + 1].Length > 2))
                {
                    i++;
                    return args[i];
                }
                return null;
            }

            switch (name.ToLowerInvariant())
            {
                case "--headless": a.Headless = true; break;
                case "--no-input": a.NoInput = true; break;
                case "--no-audio": a.Audio = false; break;
                case "--audio": a.Audio = true; break;
                case "--no-clipboard": a.Clipboard = false; break;
                case "--clipboard": a.Clipboard = true; break;
                case "--no-h264": a.H264 = false; break;
                case "--h264": a.H264 = true; break;
                case "--tailscale": a.Tailscale = true; break;
                case "--no-tailscale": a.NoTailscale = true; break;
                case "--tailscale-https-port":
                    if (!int.TryParse(TakeValue(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var tailscalePort)
                        || tailscalePort < 1 || tailscalePort > 65535)
                        return Fail(a, "--tailscale-https-port needs an integer between 1 and 65535");
                    a.TailscaleHttpsPort = tailscalePort;
                    break;
                case "--help":
                case "-h":
                case "/?":
                    a.ShowHelp = true;
                    break;
                case "--port":
                    if (!int.TryParse(TakeValue(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var port) || port < 0 || port > 65535)
                        return Fail(a, "--port needs an integer between 0 and 65535");
                    a.Port = port;
                    break;
                case "--bind":
                    a.Bind = TakeValue() ?? string.Empty;
                    try { RiftDeskOptions.ParseBindAddress(a.Bind); }
                    catch (ArgumentException ex) { return Fail(a, "--bind: " + ex.Message); }
                    break;
                case "--pin":
                    a.Pin = TakeValue();
                    if (a.Pin == null || a.Pin.Length != 6 || a.Pin.Any(c => c < '0' || c > '9'))
                        return Fail(a, "--pin must be exactly 6 decimal digits");
                    break;
                case "--webroot": a.WebRoot = TakeValue(); break;
                case "--data-dir": a.DataDir = TakeValue(); break;
                case "--fps":
                    if (!int.TryParse(TakeValue(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var fps))
                        return Fail(a, "--fps needs an integer (clamped to 2-60)");
                    a.Fps = Math.Clamp(fps, RiftDeskOptions.MinFps, RiftDeskOptions.MaxFps);
                    break;
                case "--quality":
                    if (!int.TryParse(TakeValue(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var quality))
                        return Fail(a, "--quality needs an integer (clamped to 20-95)");
                    a.Quality = Math.Clamp(quality, 20, 95);
                    break;
                case "--display":
                    if (!int.TryParse(TakeValue(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var display) || display < 0 || display > 32)
                        return Fail(a, "--display needs a display index (0, 1, ...)");
                    a.Display = display;
                    break;
                case "--tls-cert": a.TlsCert = TakeValue(); break;
                case "--tls-password": a.TlsPassword = TakeValue(); break;
                case "--ready-file": a.ReadyFile = TakeValue(); break;
                case "--log-file": a.LogFile = TakeValue(); break;
                default:
                    return Fail(a, "Unknown option '" + raw + "'");
            }
        }

        if (a.TlsCert != null && !File.Exists(a.TlsCert))
            return Fail(a, "--tls-cert file not found: " + a.TlsCert);
        return a;
    }

    private static HostArgs Fail(HostArgs a, string message)
    {
        a.Error ??= message;
        return a;
    }

    /// <summary>Resolves --webroot (or a sensible default) and --data-dir, then builds normalized options.</summary>
    public RiftDeskOptions ToOptions()
    {
        var options = new RiftDeskOptions
        {
            Port = Port,
            BindAddress = Bind,
            WebRoot = ResolveWebRoot(WebRoot),
            DataDirectory = ResolveDataDir(DataDir),
            Fps = Fps,
            JpegQuality = Quality,
            EnableH264 = H264,
            DisplayIndex = Display,
            InputEnabled = !NoInput,
            AudioEnabled = Audio,
            ClipboardEnabled = Clipboard,
            FixedPin = Pin,
            TlsCertPath = TlsCert,
            TlsCertPassword = TlsPassword,
            TailscaleEnabled = !NoTailscale && (Tailscale || !Headless),
            TailscaleHttpsPort = TailscaleHttpsPort,
        };
        return options.Normalize();
    }

    public static string ResolveDataDir(string? explicitDir)
    {
        if (!string.IsNullOrWhiteSpace(explicitDir)) return Path.GetFullPath(explicitDir.Trim());
        return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "RiftDesk");
    }

    /// <summary>
    /// --webroot if given; else &lt;exe dir&gt;\wwwroot when it contains index.html; else a client\dist found next to the
    /// working directory or an ancestor (dev checkout layout host\RiftDesk.Host → ..\..\client\dist). Falls back to
    /// &lt;exe dir&gt;\wwwroot even when missing: the server then serves a clear "web client not found" page.
    /// </summary>
    public static string ResolveWebRoot(string? explicitRoot)
    {
        if (!string.IsNullOrWhiteSpace(explicitRoot)) return Path.GetFullPath(explicitRoot.Trim());

        var baseDir = AppContext.BaseDirectory;
        var candidates = new List<string> { Path.Combine(baseDir, "wwwroot") };

        void AddAncestors(string start)
        {
            try
            {
                var dir = new DirectoryInfo(start);
                for (int depth = 0; depth < 8 && dir != null; depth++, dir = dir.Parent)
                {
                    candidates.Add(Path.Combine(dir.FullName, "client", "dist"));
                    candidates.Add(Path.Combine(dir.FullName, "wwwroot"));
                }
            }
            catch { /* ignore */ }
        }

        AddAncestors(Environment.CurrentDirectory);
        AddAncestors(baseDir);

        foreach (var candidate in candidates)
        {
            try
            {
                if (File.Exists(Path.Combine(candidate, "index.html"))) return Path.GetFullPath(candidate);
            }
            catch { /* ignore */ }
        }
        return Path.GetFullPath(Path.Combine(baseDir, "wwwroot"));
    }
}
