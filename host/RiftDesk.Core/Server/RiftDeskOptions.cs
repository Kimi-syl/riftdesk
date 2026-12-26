using System.Net;

namespace RiftDesk.Core.Server;

/// <summary>Configuration for <see cref="RiftDeskServer"/> (protocol §1 and architecture "Core seams").</summary>
public sealed class RiftDeskOptions
{
    public const string ProductVersion = "0.3.0";
    public const int DefaultPort = 47800;
    public const int DefaultTailscaleHttpsPort = 47843;
    public const int DefaultAudioSampleRate = 48000;

    /// <summary>TCP port; 0 asks the OS for an ephemeral port (used by tests).</summary>
    public int Port { get; set; } = DefaultPort;

    /// <summary>Bind address: "0.0.0.0" (default, LAN), "127.0.0.1", "::", or a specific IP.</summary>
    public string BindAddress { get; set; } = "0.0.0.0";

    /// <summary>Directory with the built web client. Null → <c>wwwroot</c> next to the executable. Missing is tolerated.</summary>
    public string? WebRoot { get; set; }

    /// <summary>Directory for persisted state (paired-token hashes). Default %LOCALAPPDATA%\RiftDesk.</summary>
    public string DataDirectory { get; set; } = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "RiftDesk");

    /// <summary>Capture rate bounds (target frames per second).</summary>
    public const int MinFps = 2;
    public const int MaxFps = 60;
    public const int DefaultFps = 60;

    /// <summary>
    /// Capture-rate target in frames per second, clamped to <see cref="MinFps"/>–<see cref="MaxFps"/> (default 60).
    /// The actual rate is limited by capture/JPEG-encode speed (GDI, no hardware encoding) and by client acks/network.
    /// </summary>
    public int Fps { get; set; } = DefaultFps;

    /// <summary>JPEG quality; clamped to 20–95.</summary>
    public int JpegQuality { get; set; } = 60;

    /// <summary>Default H.264 bitrate target in kbps (when clients negotiate H.264 without specifying one).</summary>
    public int DefaultBitrateKbps { get; set; } = 8_000;

    /// <summary>Enable Windows Media Foundation H.264 encoding (hardware preferred, software fallback) when available.</summary>
    public bool EnableH264 { get; set; } = true;

    /// <summary>Display index (see <see cref="Input.DisplayInfo.GetAll"/>).</summary>
    public int DisplayIndex { get; set; }

    /// <summary>Whether remote keyboard/mouse input is accepted at start.</summary>
    public bool InputEnabled { get; set; } = true;

    /// <summary>Fixed 6-digit dev/QA PIN. Never expires, never rotates.</summary>
    public string? FixedPin { get; set; }

    /// <summary>Whether <c>POST /api/pair</c> is accepted (existing tokens keep working when false).</summary>
    public bool PairingEnabled { get; set; } = true;

    public string? TlsCertPath { get; set; }
    public string? TlsCertPassword { get; set; }

    /// <summary>Whether the host shares system audio (WASAPI loopback) with clients over <c>/ws/audio</c>.</summary>
    public bool AudioEnabled { get; set; } = true;

    /// <summary>Whether paired clients may read/write plain-text clipboard content on request.</summary>
    public bool ClipboardEnabled { get; set; } = true;

    /// <summary>Publish the host on the local Tailscale tailnet via `tailscale serve` when available.</summary>
    public bool TailscaleEnabled { get; set; }

    /// <summary>Tailnet HTTPS port for Tailscale Serve (explicitly typed by RiftDesk clients). Default 47843.</summary>
    public int TailscaleHttpsPort { get; set; } = DefaultTailscaleHttpsPort;

    /// <summary>Optional explicit tailscale.exe path (tests/custom installs). Null uses standard discovery.</summary>
    public string? TailscaleExecutablePath { get; set; }

    /// <summary>Machine name announced in hello/status/welcome/ready.</summary>
    public string HostName { get; set; } = Environment.MachineName;

    // ---------------------------------------------------------------- test seams

    /// <summary>How long the streamer waits for an ack before sending the next frame anyway.</summary>
    public TimeSpan AckTimeout { get; set; } = TimeSpan.FromSeconds(1);

    /// <summary>A connection that sends nothing at all for this long is closed with code 4408.</summary>
    public TimeSpan HeartbeatTimeout { get; set; } = TimeSpan.FromSeconds(25);

    /// <summary>How often the heartbeat watchdog runs.</summary>
    public TimeSpan HeartbeatCheckInterval { get; set; } = TimeSpan.FromMilliseconds(500);

    /// <summary>Largest inbound text message accepted (bytes).</summary>
    public int MaxInboundMessageBytes { get; set; } = 16 * 1024;

    /// <summary>Malformed messages tolerated on one connection before it is closed.</summary>
    public int MaxAbuseBeforeClose { get; set; } = 10;

    /// <summary>Per-send timeout; a stalled socket is aborted.</summary>
    public TimeSpan SendTimeout { get; set; } = TimeSpan.FromSeconds(5);

    /// <summary>How long a closing connection gets to complete the close handshake before it is aborted.</summary>
    public TimeSpan CloseGrace { get; set; } = TimeSpan.FromSeconds(1);

    /// <summary>Returns a validated, normalized copy. Throws <see cref="ArgumentException"/> for impossible values.</summary>
    public RiftDeskOptions Normalize()
    {
        if (Port is < 0 or > 65535) throw new ArgumentException("Port must be between 0 and 65535.", nameof(Port));
        if (Fps is < MinFps or > MaxFps) throw new ArgumentException($"Fps must be between {MinFps} and {MaxFps}.", nameof(Fps));
        if (JpegQuality is < 20 or > 95) throw new ArgumentException("JpegQuality must be between 20 and 95.", nameof(JpegQuality));
        if (DefaultBitrateKbps is < 500 or > 40000) throw new ArgumentException("DefaultBitrateKbps must be between 500 and 40000.", nameof(DefaultBitrateKbps));
        if (AckTimeout <= TimeSpan.Zero) throw new ArgumentException("AckTimeout must be positive.", nameof(AckTimeout));
        if (HeartbeatTimeout <= TimeSpan.Zero) throw new ArgumentException("HeartbeatTimeout must be positive.", nameof(HeartbeatTimeout));
        if (HeartbeatCheckInterval <= TimeSpan.Zero) throw new ArgumentException("HeartbeatCheckInterval must be positive.", nameof(HeartbeatCheckInterval));
        if (MaxInboundMessageBytes < 1024) throw new ArgumentException("MaxInboundMessageBytes must be at least 1024.", nameof(MaxInboundMessageBytes));
        if (MaxAbuseBeforeClose < 1) throw new ArgumentException("MaxAbuseBeforeClose must be at least 1.", nameof(MaxAbuseBeforeClose));
        if (SendTimeout <= TimeSpan.Zero) throw new ArgumentException("SendTimeout must be positive.", nameof(SendTimeout));
        if (CloseGrace <= TimeSpan.Zero) throw new ArgumentException("CloseGrace must be positive.", nameof(CloseGrace));
        if (string.IsNullOrWhiteSpace(BindAddress)) throw new ArgumentException("BindAddress is required.", nameof(BindAddress));
        if (FixedPin != null && (FixedPin.Length != 6 || FixedPin.Any(c => c < '0' || c > '9')))
            throw new ArgumentException("FixedPin must be exactly 6 decimal digits.", nameof(FixedPin));
        if (string.IsNullOrWhiteSpace(DataDirectory)) throw new ArgumentException("DataDirectory is required.", nameof(DataDirectory));
        if (TlsCertPath != null && !File.Exists(TlsCertPath)) throw new ArgumentException("TlsCertPath does not exist: " + TlsCertPath, nameof(TlsCertPath));
        if (TailscaleHttpsPort is < 1 or > 65535) throw new ArgumentException("TailscaleHttpsPort must be between 1 and 65535.", nameof(TailscaleHttpsPort));

        return new RiftDeskOptions
        {
            Port = Port,
            BindAddress = BindAddress.Trim(),
            WebRoot = string.IsNullOrWhiteSpace(WebRoot) ? null : WebRoot.Trim(),
            DataDirectory = DataDirectory.Trim(),
            Fps = Fps,
            JpegQuality = JpegQuality,
            DefaultBitrateKbps = DefaultBitrateKbps,
            EnableH264 = EnableH264,
            DisplayIndex = DisplayIndex,
            InputEnabled = InputEnabled,
            FixedPin = FixedPin,
            PairingEnabled = PairingEnabled,
            TlsCertPath = TlsCertPath,
            TlsCertPassword = TlsCertPassword,
            AudioEnabled = AudioEnabled,
            ClipboardEnabled = ClipboardEnabled,
            TailscaleEnabled = TailscaleEnabled,
            TailscaleHttpsPort = TailscaleHttpsPort,
            TailscaleExecutablePath = string.IsNullOrWhiteSpace(TailscaleExecutablePath) ? null : TailscaleExecutablePath.Trim(),
            HostName = string.IsNullOrWhiteSpace(HostName) ? Environment.MachineName : HostName.Trim(),
            AckTimeout = AckTimeout,
            HeartbeatTimeout = HeartbeatTimeout,
            HeartbeatCheckInterval = HeartbeatCheckInterval,
            MaxInboundMessageBytes = MaxInboundMessageBytes,
            MaxAbuseBeforeClose = MaxAbuseBeforeClose,
            SendTimeout = SendTimeout,
            CloseGrace = CloseGrace,
        };
    }

    /// <summary>Parses a bind address: "*" or "0.0.0.0" → any IPv4; "::" → any IPv6; "localhost" → loopback; else an IP literal.</summary>
    public static IPAddress ParseBindAddress(string value)
    {
        switch (value.Trim())
        {
            case "*":
            case "0.0.0.0":
            case "any":
                return IPAddress.Any;
            case "::":
            case "[::]":
                return IPAddress.IPv6Any;
            case "localhost":
                return IPAddress.Loopback;
            default:
                if (IPAddress.TryParse(value.Trim().Trim('[', ']'), out var ip)) return ip;
                throw new ArgumentException("BindAddress is not a valid IP address: " + value);
        }
    }
}
