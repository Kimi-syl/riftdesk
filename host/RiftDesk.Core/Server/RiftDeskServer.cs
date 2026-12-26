using System.Buffers;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Server.Kestrel.Core;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using RiftDesk.Core.Audio;
using RiftDesk.Core.Capture;
using RiftDesk.Core.Clipboard;
using RiftDesk.Core.Input;
using RiftDesk.Core.Pairing;
using RiftDesk.Core.Protocol;
using RiftDesk.Core.Tailscale;

namespace RiftDesk.Core.Server;

/// <summary>A connected (authenticated) client as shown to the host operator.</summary>
public sealed record ClientInfo(string Id, string DeviceId, string ClientName, string RemoteAddress, DateTimeOffset ConnectedAt);

/// <summary>
/// The RiftDesk host server: Kestrel (webroot + /api + /ws), pairing, refcounted input, GDI capture and
/// per-connection WebSocket streaming. Shared by the WinForms control panel and the headless CLI.
/// </summary>
public sealed class RiftDeskServer : IAsyncDisposable
{
    private const int WsCloseRestarting = 1012;
    private const int WsCloseHeartbeat = 4408;
    private const int WsClosePolicy = 1008;
    private const int AudioChunkMs = 20;
    private const int AudioQueueDepth = 8;
    private const int JpegInFlightWindow = 2;
    private const int H264QueueDepth = 8;
    private const int H264MaxConsecutiveFailures = 3;
    /// <summary>Maximum clipboard text length exchanged with clients (characters).</summary>
    public const int MaxClipboardChars = 8192;

    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
    };

    private static readonly Dictionary<string, string> ContentTypes = new(StringComparer.OrdinalIgnoreCase)
    {
        [".html"] = "text/html; charset=utf-8",
        [".htm"] = "text/html; charset=utf-8",
        [".js"] = "text/javascript; charset=utf-8",
        [".mjs"] = "text/javascript; charset=utf-8",
        [".css"] = "text/css; charset=utf-8",
        [".json"] = "application/json; charset=utf-8",
        [".map"] = "application/json; charset=utf-8",
        [".webmanifest"] = "application/manifest+json; charset=utf-8",
        [".svg"] = "image/svg+xml",
        [".png"] = "image/png",
        [".jpg"] = "image/jpeg",
        [".jpeg"] = "image/jpeg",
        [".gif"] = "image/gif",
        [".ico"] = "image/x-icon",
        [".webp"] = "image/webp",
        [".txt"] = "text/plain; charset=utf-8",
        [".wasm"] = "application/wasm",
        [".woff"] = "font/woff",
        [".woff2"] = "font/woff2",
        [".ttf"] = "font/ttf",
        [".mp3"] = "audio/mpeg",
        [".wav"] = "audio/wav",
        [".ogg"] = "audio/ogg",
    };

    private readonly RiftDeskOptions _options;
    private readonly PairingService _pairing;
    private readonly InputArbiter _arbiter;
    private readonly TailscaleIntegration _tailscale;
    private readonly Func<IAudioSource> _audioFactory;
    private readonly IClipboard _clipboard;
    private bool _clipboardEnabled;
    private readonly object _audioGate = new();
    private readonly List<AudioSubscriber> _audioSubscribers = new();
    private IAudioSource? _audioSource;
    private bool _audioEnabled;
    private string? _audioLastError;
    private int _audioCapturing;
    private readonly IScreenSource _screen;
    private readonly bool _ownsScreen;
    private readonly Func<bool, IH264Encoder>? _h264Factory;
    private readonly object _encoderGate = new();
    private IH264Encoder? _h264Encoder;
    private bool _h264HardwareFailed;
    private bool _h264Disabled;
    private int _h264ConsecutiveFailures;
    private bool _h264Available;
    private string _activeEncoderName = "GDI JPEG";
    private bool _activeEncoderHardware;
    private readonly CancellationTokenSource _cts = new();
    private readonly object _stopGate = new();
    private readonly object _clientGate = new();
    private readonly Dictionary<string, Connection> _clients = new(StringComparer.Ordinal);
    private readonly string _webRoot;
    private readonly IPAddress _bindAddress;
    private WebApplication? _app;
    private Task? _stopTask;
    private Task? _pumpTask;
    private Task? _watchdogTask;
    private int _nextClientNumber;
    private int _stopped;
    private int _stopping;
    private int _clientCount;
    private string? _lastCaptureError;
    private long _captureErrorCount;
    private long _framesCaptured;
    private long _framesSkippedUnchanged;
    private int _streamError; // 0 = capture healthy, 1 = capture failing (broadcast as {"type":"stream"})
    private string? _streamErrorMessage;
    private bool _timerResolutionRaised;
    private int _forceCaptureFrame = 1;

    // Shared latest JPEG frame (captured once per tick, fanned out to JPEG clients).
    private readonly object _frameGate = new();
    private byte[]? _frameBytes;
    private int _frameWidth;
    private int _frameHeight;
    private long _frameGeneration;
    private TaskCompletionSource _frameSignal = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly SemaphoreSlim _captureWake = new(0, 1);

    private sealed record H264Packet(byte[] Data, int Width, int Height, bool IsKeyframe, bool IsReset, uint TimestampMs, long Generation);

    private RiftDeskServer(
        RiftDeskOptions options,
        PairingService pairing,
        InputArbiter arbiter,
        IScreenSource screen,
        bool ownsScreen,
        string webRoot,
        ITailscaleCli? tailscaleCli,
        Func<IAudioSource>? audioSourceFactory,
        IClipboard? clipboard,
        Func<bool, IH264Encoder>? h264EncoderFactory,
        bool h264Available)
    {
        _options = options;
        _pairing = pairing;
        _arbiter = arbiter;
        _screen = screen;
        _ownsScreen = ownsScreen;
        _h264Factory = h264EncoderFactory;
        _h264Available = h264Available;
        _activeEncoderName = screen is IRawScreenSource raw ? $"{raw.CaptureBackendName} · JPEG" : "JPEG";
        _webRoot = webRoot;
        _bindAddress = RiftDeskOptions.ParseBindAddress(options.BindAddress);
        _tailscale = new TailscaleIntegration(options.TailscaleEnabled, options.TailscaleHttpsPort, options.TailscaleExecutablePath, tailscaleCli);
        _audioFactory = audioSourceFactory ?? (() => new WasapiLoopbackAudioSource());
        _audioEnabled = options.AudioEnabled;
        _clipboard = clipboard ?? new WindowsClipboard();
        _clipboardEnabled = options.ClipboardEnabled;
        _pairing.Changed += OnPairingChanged;
        _arbiter.EnabledChanged += OnInputEnabledChanged;
    }

    // ------------------------------------------------------------------ public surface

    public RiftDeskOptions Options => _options;
    public PairingService Pairing => _pairing;
    public InputArbiter Input => _arbiter;
    public TailscaleIntegration Tailscale => _tailscale;
    public IScreenSource Screen => _screen;
    public bool InputEnabled => _arbiter.Enabled;
    public bool IsStopping => Volatile.Read(ref _stopping) != 0;
    public string WebRootPath => _webRoot;
    public bool WebRootAvailable => Directory.Exists(_webRoot) && File.Exists(Path.Combine(_webRoot, "index.html"));

    /// <summary>All client-facing URLs, with the host-local URL first.</summary>
    public IReadOnlyList<string> Urls { get; private set; } = Array.Empty<string>();
    /// <summary>Addresses other devices can use (the bound LAN IP, or all usable LAN addresses for a wildcard bind).</summary>
    public IReadOnlyList<string> LanUrls { get; private set; } = Array.Empty<string>();
    /// <summary>The URL the host itself should use (bound IP for a specific non-loopback bind, otherwise loopback).</summary>
    public string LocalUrl { get; private set; } = string.Empty;
    /// <summary>Loopback URL when Kestrel is reachable over loopback; empty for a specific non-loopback bind.</summary>
    public string LoopbackUrl { get; private set; } = string.Empty;
    /// <summary>Best URL to show other devices: first usable LAN URL, falling back to <see cref="LocalUrl"/>.</summary>
    public string PrimaryUrl { get; private set; } = string.Empty;
    public int Port { get; private set; }
    public string Scheme { get; private set; } = "http";

    /// <summary>Raised (any thread) when a client connects or disconnects.</summary>
    public event Action? ClientsChanged;
    /// <summary>Raised (any thread) when the PIN, paired devices or pairing-enabled flag changes.</summary>
    public event Action? PairingChanged;
    /// <summary>Raised (any thread) when remote input is enabled/disabled.</summary>
    public event Action<bool>? InputEnabledChanged;
    /// <summary>Raised (any thread) after a frame is captured; argument is the captured frame count.</summary>
    public event Action<long>? FrameCaptured;

    public long FramesCaptured => Interlocked.Read(ref _framesCaptured);
    public long FramesSkippedUnchanged => Interlocked.Read(ref _framesSkippedUnchanged);
    public long CaptureErrorCount => Interlocked.Read(ref _captureErrorCount);
    public string? LastCaptureError => Volatile.Read(ref _lastCaptureError);
    public bool H264Available => Volatile.Read(ref _h264Available) && !Volatile.Read(ref _h264Disabled);
    public string ActiveEncoderName => Volatile.Read(ref _activeEncoderName);
    public string CaptureBackendName => _screen is IRawScreenSource raw ? raw.CaptureBackendName : _screen.GetType().Name;

    public IReadOnlyList<ClientInfo> Clients
    {
        get
        {
            lock (_clientGate)
                return _clients.Values.Select(c => new ClientInfo(c.Id, c.DeviceId, c.ClientName, c.RemoteAddress, c.ConnectedAt)).ToList();
        }
    }

    // ------------------------------------------------------------------ audio surface

    /// <summary>Whether the host currently shares system audio with clients.</summary>
    public bool AudioEnabled => Volatile.Read(ref _audioEnabled);

    /// <summary>True while system audio capture is running (at least one audio listener).</summary>
    public bool AudioCapturing => Volatile.Read(ref _audioCapturing) != 0;

    /// <summary>Number of open audio (/ws/audio) listener connections.</summary>
    public int AudioListenerCount
    {
        get { lock (_audioGate) return _audioSubscribers.Count; }
    }

    /// <summary>Last system-audio capture error, cleared on the next successful start.</summary>
    public string? LastAudioError => Volatile.Read(ref _audioLastError);

    /// <summary>Sample rate of the current/last audio capture (48 kHz when no capture has started yet).</summary>
    public int AudioSampleRate
    {
        get { lock (_audioGate) return _audioSource?.SampleRate ?? RiftDeskOptions.DefaultAudioSampleRate; }
    }

    /// <summary>Output channel count of the audio stream (always stereo).</summary>
    public int AudioChannels => PcmConversion.OutputChannels;

    // ------------------------------------------------------------------ clipboard surface

    /// <summary>Whether paired clients may read/write the host clipboard text on request.</summary>
    public bool ClipboardEnabled => Volatile.Read(ref _clipboardEnabled);

    /// <summary>Enables or disables on-demand clipboard text exchange for connected clients.</summary>
    public void SetClipboardEnabled(bool enabled) => Volatile.Write(ref _clipboardEnabled, enabled);

    /// <summary>Raised (any thread) when audio sharing is toggled, listeners connect/disconnect, or capture fails.</summary>
    public event Action? AudioChanged;

    /// <summary>
    /// Turns system audio sharing on or off. Turning it off stops capture immediately and closes every
    /// audio listener (main session sockets stay connected and receive a new <c>welcome</c>-less
    /// <c>audio</c> state message: <c>{"type":"audio","enabled":false}</c>).
    /// </summary>
    public void SetAudioEnabled(bool enabled)
    {
        bool changed;
        IAudioSource? toDispose = null;
        lock (_audioGate)
        {
            changed = _audioEnabled != enabled;
            Volatile.Write(ref _audioEnabled, enabled);
            if (!enabled)
            {
                toDispose = DetachAudioCaptureLocked();
                foreach (var sub in _audioSubscribers) sub.Channel.Writer.TryComplete();
            }
            else
            {
                Volatile.Write(ref _audioLastError, null);
            }
        }
        DisposeAudioSource(toDispose);
        if (changed)
        {
            BroadcastAudioState(enabled);
            RaiseAudioChanged();
        }
    }

    /// <summary>
    /// Starts the host. Uses <see cref="HybridScreenSource"/> (DXGI with GDI fallback) and
    /// <see cref="MediaFoundationH264Encoder"/> (HW preferred, SW fallback) unless fakes are injected.
    /// </summary>
    public static async Task<RiftDeskServer> StartAsync(
        RiftDeskOptions options,
        IInputSink? input = null,
        IScreenSource? screen = null,
        CancellationToken ct = default,
        ITailscaleCli? tailscaleCli = null,
        Func<IAudioSource>? audioSourceFactory = null,
        IClipboard? clipboard = null,
        Func<bool, IH264Encoder>? h264EncoderFactory = null)
    {
        ArgumentNullException.ThrowIfNull(options);
        var normalized = options.Normalize();

        var pairing = new PairingService(normalized.DataDirectory, normalized.FixedPin, pairingEnabled: normalized.PairingEnabled);
        IScreenSource screenSource;
        bool ownsScreen;
        if (screen != null)
        {
            screenSource = screen;
            ownsScreen = false;
        }
        else
        {
            try
            {
                screenSource = new HybridScreenSource(normalized.DisplayIndex);
                ownsScreen = true;
            }
            catch (Exception ex)
            {
                pairing.Dispose();
                throw new InvalidOperationException("Could not open the display for capture: " + ex.Message, ex);
            }
        }

        Func<bool, IH264Encoder>? effectiveH264Factory = h264EncoderFactory;
        bool h264Available = false;
        if (normalized.EnableH264 && screenSource is IRawScreenSource)
        {
            if (effectiveH264Factory != null)
            {
                h264Available = true;
            }
            else
            {
                effectiveH264Factory = allowHw => new MediaFoundationH264Encoder(allowHw);
                h264Available = MediaFoundationH264Encoder.IsAvailable(preferHardware: true);
            }
        }

        var sink = input ?? new WindowsInputSink(normalized.DisplayIndex);
        var arbiter = new InputArbiter(sink, normalized.InputEnabled);
        var webRoot = Path.GetFullPath(normalized.WebRoot ?? Path.Combine(AppContext.BaseDirectory, "wwwroot"));

        var server = new RiftDeskServer(normalized, pairing, arbiter, screenSource, ownsScreen, webRoot, tailscaleCli, audioSourceFactory, clipboard, effectiveH264Factory, h264Available);
        try
        {
            await server.StartCoreAsync(ct).ConfigureAwait(false);
            return server;
        }
        catch
        {
            await server.DisposeCoreAsync().ConfigureAwait(false);
            throw;
        }
    }

    /// <summary>Enables or disables remote input. Disabling releases every hold immediately and notifies clients.</summary>
    public void SetInputEnabled(bool enabled) => _arbiter.SetEnabled(enabled);

    /// <summary>Releases all held input and disconnects every client (close code 1000).</summary>
    public async Task DisconnectAllAsync()
    {
        _arbiter.ReleaseAll();
        var clients = SnapshotClients();
        if (clients.Count == 0) return;
        try
        {
            await Task.WhenAll(clients.Select(c => CloseConnectionAsync(c, WebSocketCloseStatus.NormalClosure, "Disconnected by host")))
                .WaitAsync(TimeSpan.FromSeconds(_options.CloseGrace.TotalSeconds + 2)).ConfigureAwait(false);
        }
        catch { /* best effort */ }
    }

    /// <summary>
    /// Revokes one paired device and closes every live connection authenticated with that token.
    /// The device must pair again with a fresh PIN. Returns false when the id is unknown.
    /// </summary>
    public async Task<bool> RevokeDeviceAsync(string deviceId)
    {
        if (string.IsNullOrWhiteSpace(deviceId)) return false;
        if (!_pairing.RevokeToken(deviceId)) return false;
        await CloseDeviceConnectionsAsync(deviceId, "Device revoked").ConfigureAwait(false);
        return true;
    }

    /// <summary>Revokes every paired device and closes all live connections. Returns how many tokens were removed.</summary>
    public async Task<int> RevokeAllDevicesAsync()
    {
        var removed = _pairing.RevokeAll();
        var clients = SnapshotClients();
        if (clients.Count == 0) return removed;
        _arbiter.ReleaseAll();
        try
        {
            await Task.WhenAll(clients.Select(c => CloseConnectionAsync(c, WebSocketCloseStatus.NormalClosure, "Paired devices revoked")))
                .WaitAsync(TimeSpan.FromSeconds(_options.CloseGrace.TotalSeconds + 2)).ConfigureAwait(false);
        }
        catch { /* best effort */ }
        return removed;
    }

    private async Task CloseDeviceConnectionsAsync(string deviceId, string description)
    {
        var matching = SnapshotClients().Where(c => string.Equals(c.DeviceId, deviceId, StringComparison.Ordinal)).ToList();
        if (matching.Count == 0) return;
        try
        {
            await Task.WhenAll(matching.Select(c => CloseConnectionAsync(c, WebSocketCloseStatus.NormalClosure, description)))
                .WaitAsync(TimeSpan.FromSeconds(_options.CloseGrace.TotalSeconds + 2)).ConfigureAwait(false);
        }
        catch { /* best effort */ }
    }

    /// <summary>Stops the host: notifies and closes clients (1012), releases all input, stops Kestrel, disposes resources.</summary>
    public Task StopAsync()
    {
        lock (_stopGate) return _stopTask ??= StopCoreAsync();
    }

    public ValueTask DisposeAsync() => new(StopAsync());

    // ------------------------------------------------------------------ startup / shutdown

    private async Task StartCoreAsync(CancellationToken ct)
    {
        var builder = WebApplication.CreateBuilder(new WebApplicationOptions
        {
            Args = Array.Empty<string>(),
            ContentRootPath = AppContext.BaseDirectory,
            EnvironmentName = Environments.Production,
        });
        builder.Logging.ClearProviders();
        builder.Logging.SetMinimumLevel(LogLevel.Warning);
        builder.WebHost.ConfigureKestrel(k =>
        {
            k.AddServerHeader = false;
            k.Limits.MaxRequestBodySize = 128 * 1024;
            k.Limits.KeepAliveTimeout = TimeSpan.FromSeconds(30);
            k.Listen(_bindAddress, _options.Port, listen =>
            {
                if (_options.TlsCertPath != null)
                    listen.UseHttps(_options.TlsCertPath, _options.TlsCertPassword);
            });
        });

        var app = builder.Build();
        app.UseWebSockets(new WebSocketOptions { KeepAliveInterval = TimeSpan.FromSeconds(15) });
        app.Run(HandleRequestAsync);
        _app = app;

        await app.StartAsync(ct).ConfigureAwait(false);

        // Resolve the actual port (relevant when Port == 0).
        int port = _options.Port;
        var addresses = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()?.Addresses;
        if (addresses != null)
        {
            foreach (var address in addresses)
            {
                if (Uri.TryCreate(address, UriKind.Absolute, out var uri) && uri.Port > 0) { port = uri.Port; break; }
            }
        }
        Port = port;
        Scheme = _options.TlsCertPath != null ? "https" : "http";
        IEnumerable<string> lanCandidates = Array.Empty<string>();
        if (_bindAddress.Equals(IPAddress.Any))
            lanCandidates = GetLanAddresses(AddressFamily.InterNetwork);
        else if (_bindAddress.Equals(IPAddress.IPv6Any))
            lanCandidates = GetLanAddresses(AddressFamily.InterNetworkV6);

        var advertised = ServerUrlBuilder.Build(Scheme, port, _bindAddress, lanCandidates);
        LocalUrl = advertised.LocalUrl;
        LoopbackUrl = advertised.LoopbackUrl;
        PrimaryUrl = advertised.PrimaryUrl;
        Urls = advertised.Urls;
        LanUrls = advertised.LanUrls;

        string localTarget = Scheme == "http" && !string.IsNullOrWhiteSpace(LoopbackUrl) ? LoopbackUrl : LocalUrl;
        _tailscale.SetTarget(Port, Scheme, localTarget);
        await _tailscale.StartAsync(ct).ConfigureAwait(false);

        // Windows' default timer granularity is ~15.6 ms, which quantizes 30-60 fps pacing; ask for 1 ms
        // resolution for the lifetime of the server (paired with timeEndPeriod in DisposeCoreAsync).
        try { _timerResolutionRaised = TimeBeginPeriod(1) == 0; } catch { _timerResolutionRaised = false; }

        _pumpTask = Task.Run(() => PumpLoopAsync(_cts.Token));
        _watchdogTask = Task.Run(() => WatchdogLoopAsync(_cts.Token));
    }

    private async Task StopCoreAsync()
    {
        if (Interlocked.Exchange(ref _stopped, 1) != 0) return;
        Volatile.Write(ref _stopping, 1);

        // Stop system audio capture first so listeners close cleanly before the main sockets go away.
        IAudioSource? audioToDispose;
        lock (_audioGate)
        {
            audioToDispose = DetachAudioCaptureLocked();
            foreach (var sub in _audioSubscribers) sub.Channel.Writer.TryComplete();
        }
        DisposeAudioSource(audioToDispose);

        var clients = SnapshotClients();
        if (clients.Count > 0)
        {
            // 1. Best-effort serverShutdown to every client.
            var shutdownBytes = Encoding.UTF8.GetBytes("{\"type\":\"serverShutdown\"}");
            try
            {
                await Task.WhenAll(clients.Select(c => SendAsync(c, shutdownBytes, WebSocketMessageType.Text, _cts.Token)))
                    .WaitAsync(TimeSpan.FromSeconds(1)).ConfigureAwait(false);
            }
            catch { /* best effort */ }

            // 2. Close every connection with 1012.
            try
            {
                await Task.WhenAll(clients.Select(c => CloseConnectionAsync(c, (WebSocketCloseStatus)WsCloseRestarting, "Host shutting down")))
                    .WaitAsync(_options.CloseGrace + TimeSpan.FromSeconds(2)).ConfigureAwait(false);
            }
            catch { /* best effort */ }
        }

        // 3. Hard safety: release everything.
        _arbiter.ReleaseAll();

        // 4. Stop loops and abort anything still connected.
        try { _cts.Cancel(); } catch { }
        foreach (var c in SnapshotClients()) c.Abort();
        try
        {
            if (_pumpTask != null) await _pumpTask.ConfigureAwait(false);
            if (_watchdogTask != null) await _watchdogTask.ConfigureAwait(false);
        }
        catch { /* cancellation */ }
        try
        {
            if (clients.Count > 0)
                await Task.WhenAll(clients.Select(c => c.Completion.Task)).WaitAsync(TimeSpan.FromSeconds(1.5)).ConfigureAwait(false);
        }
        catch { /* best effort */ }

        // 5. Stop Kestrel and dispose resources.
        try { if (_app != null) await _app.StopAsync(TimeSpan.FromSeconds(3)).ConfigureAwait(false); } catch { }
        try { if (_app != null) await _app.DisposeAsync().ConfigureAwait(false); } catch { }
        _app = null;

        await DisposeCoreAsync().ConfigureAwait(false);
    }

    private async Task DisposeCoreAsync()
    {
        try { _cts.Cancel(); } catch { }
        IAudioSource? audioToDispose;
        lock (_audioGate)
        {
            audioToDispose = DetachAudioCaptureLocked();
            foreach (var sub in _audioSubscribers) sub.Channel.Writer.TryComplete();
        }
        DisposeAudioSource(audioToDispose);
        try { await _tailscale.StopAsync().ConfigureAwait(false); } catch { }
        DisposeH264Encoder();
        if (_ownsScreen) { try { _screen.Dispose(); } catch { } }
        try { _pairing.Changed -= OnPairingChanged; } catch { }
        try { _arbiter.EnabledChanged -= OnInputEnabledChanged; } catch { }
        try { _pairing.Dispose(); } catch { }
        if (_timerResolutionRaised)
        {
            _timerResolutionRaised = false;
            try { TimeEndPeriod(1); } catch { }
        }
        _cts.Dispose();
        await Task.CompletedTask.ConfigureAwait(false);
    }

    [DllImport("winmm.dll", EntryPoint = "timeBeginPeriod")]
    private static extern uint TimeBeginPeriod(uint uMilliseconds);

    [DllImport("winmm.dll", EntryPoint = "timeEndPeriod")]
    private static extern uint TimeEndPeriod(uint uMilliseconds);

    // ------------------------------------------------------------------ events

    private void OnPairingChanged()
    {
        try { PairingChanged?.Invoke(); } catch { }
    }

    private void OnInputEnabledChanged(bool enabled)
    {
        var text = enabled ? "{\"type\":\"input\",\"enabled\":true}" : "{\"type\":\"input\",\"enabled\":false}";
        var bytes = Encoding.UTF8.GetBytes(text);
        foreach (var c in SnapshotClients())
        {
            _ = SendAsync(c, bytes, WebSocketMessageType.Text, CancellationToken.None);
        }
        try { InputEnabledChanged?.Invoke(enabled); } catch { }
    }

    // ------------------------------------------------------------------ HTTP pipeline

    private async Task HandleRequestAsync(HttpContext ctx)
    {
        try
        {
            var path = ctx.Request.Path;
            bool isApi = path.StartsWithSegments("/api", StringComparison.OrdinalIgnoreCase);
            if (isApi)
            {
                ctx.Response.Headers["Access-Control-Allow-Origin"] = "*";
                ctx.Response.Headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
                ctx.Response.Headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization";
                if (HttpMethods.IsOptions(ctx.Request.Method)) { ctx.Response.StatusCode = 204; return; }
                await HandleApiAsync(ctx).ConfigureAwait(false);
                return;
            }
            if (path.Equals("/ws/audio", StringComparison.OrdinalIgnoreCase) || path.Equals("/ws/audio/", StringComparison.OrdinalIgnoreCase))
            {
                await HandleAudioWebSocketAsync(ctx).ConfigureAwait(false);
                return;
            }
            if (path.Equals("/ws", StringComparison.OrdinalIgnoreCase) || path.Equals("/ws/", StringComparison.OrdinalIgnoreCase))
            {
                await HandleWebSocketAsync(ctx).ConfigureAwait(false);
                return;
            }
            await ServeStaticAsync(ctx).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ctx.RequestAborted.IsCancellationRequested) { /* client went away */ }
        catch (Exception ex)
        {
            RecordError(ex);
            if (!ctx.Response.HasStarted)
            {
                try
                {
                    ctx.Response.Clear();
                    ctx.Response.StatusCode = 500;
                    ctx.Response.ContentType = "application/json; charset=utf-8";
                    await ctx.Response.WriteAsync("{\"error\":\"server_error\",\"message\":\"Internal host error.\"}").ConfigureAwait(false);
                }
                catch { }
            }
        }
    }

    private async Task HandleApiAsync(HttpContext ctx)
    {
        var path = ctx.Request.Path;
        var method = ctx.Request.Method;

        if (path.Equals("/api/hello", StringComparison.OrdinalIgnoreCase))
        {
            if (!HttpMethods.IsGet(method) && !HttpMethods.IsHead(method)) { await MethodNotAllowedAsync(ctx, "GET, HEAD").ConfigureAwait(false); return; }
            await WriteJsonAsync(ctx, 200, new
            {
                service = "riftdesk",
                version = RiftDeskOptions.ProductVersion,
                hostName = _options.HostName,
                pairing = _pairing.PairingEnabled,
                pinLength = PairingService.PinLength,
            }).ConfigureAwait(false);
            return;
        }

        if (path.Equals("/api/pair", StringComparison.OrdinalIgnoreCase))
        {
            if (!HttpMethods.IsPost(method)) { await MethodNotAllowedAsync(ctx, "POST, OPTIONS").ConfigureAwait(false); return; }
            await HandlePairAsync(ctx).ConfigureAwait(false);
            return;
        }

        if (path.Equals("/api/status", StringComparison.OrdinalIgnoreCase))
        {
            if (!HttpMethods.IsGet(method) && !HttpMethods.IsHead(method)) { await MethodNotAllowedAsync(ctx, "GET, HEAD").ConfigureAwait(false); return; }
            var token = ExtractToken(ctx.Request);
            var device = _pairing.Authenticate(token);
            if (device == null)
            {
                ctx.Response.Headers["WWW-Authenticate"] = "Bearer";
                await WriteJsonAsync(ctx, 401, new { error = "unauthorized", message = "A valid pairing token is required." }).ConfigureAwait(false);
                return;
            }
            var size = _screen.DisplaySize;
            await WriteJsonAsync(ctx, 200, new
            {
                hostName = _options.HostName,
                version = RiftDeskOptions.ProductVersion,
                display = new { width = size.Width, height = size.Height },
                inputEnabled = _arbiter.Enabled,
                audio = AudioEnabled,
                clipboard = ClipboardEnabled,
            }).ConfigureAwait(false);
            return;
        }

        await WriteJsonAsync(ctx, 404, new { error = "not_found", message = "Unknown API endpoint." }).ConfigureAwait(false);
    }

    private async Task HandlePairAsync(HttpContext ctx)
    {
        const int maxBody = 64 * 1024;
        if (ctx.Request.ContentLength is > maxBody)
        {
            await WriteJsonAsync(ctx, 400, new { error = "invalid_request", message = "Request body is too large." }).ConfigureAwait(false);
            return;
        }
        byte[]? body;
        try { body = await ReadBodyAsync(ctx.Request, maxBody, ctx.RequestAborted).ConfigureAwait(false); }
        catch (Exception)
        {
            await WriteJsonAsync(ctx, 400, new { error = "invalid_request", message = "Could not read the request body." }).ConfigureAwait(false);
            return;
        }
        if (body == null)
        {
            await WriteJsonAsync(ctx, 400, new { error = "invalid_request", message = "Request body is too large." }).ConfigureAwait(false);
            return;
        }

        JsonDocument doc;
        try { doc = JsonDocument.Parse(body); }
        catch (JsonException)
        {
            await WriteJsonAsync(ctx, 400, new { error = "invalid_request", message = "Request body must be valid JSON." }).ConfigureAwait(false);
            return;
        }

        using (doc)
        {
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                await WriteJsonAsync(ctx, 400, new { error = "invalid_request", message = "Request body must be a JSON object." }).ConfigureAwait(false);
                return;
            }

            string? pin = null;
            if (!root.TryGetProperty("pin", out var pinEl) || pinEl.ValueKind != JsonValueKind.String)
            {
                await WriteJsonAsync(ctx, 400, new { error = "invalid_request", message = "pin is required and must be a string." }).ConfigureAwait(false);
                return;
            }
            pin = pinEl.GetString() ?? string.Empty;
            if (pin.Length != PairingService.PinLength || !pin.All(ch => ch >= '0' && ch <= '9'))
            {
                await WriteJsonAsync(ctx, 400, new { error = "invalid_request", message = "pin must be a 6-digit string." }).ConfigureAwait(false);
                return;
            }

            string? clientName = null;
            if (root.TryGetProperty("clientName", out var nameEl) && nameEl.ValueKind != JsonValueKind.Null)
            {
                if (nameEl.ValueKind != JsonValueKind.String)
                {
                    await WriteJsonAsync(ctx, 400, new { error = "invalid_request", message = "clientName must be a string." }).ConfigureAwait(false);
                    return;
                }
                clientName = nameEl.GetString() ?? string.Empty;
                clientName = clientName.Trim();
                if (clientName.Length > PairingService.MaxClientNameLength)
                {
                    await WriteJsonAsync(ctx, 400, new { error = "invalid_request", message = "clientName must be at most 64 characters." }).ConfigureAwait(false);
                    return;
                }
                if (clientName.Any(ch => ch < 0x20 || ch == 0x7f))
                {
                    await WriteJsonAsync(ctx, 400, new { error = "invalid_request", message = "clientName must contain printable characters only." }).ConfigureAwait(false);
                    return;
                }
            }

            var remoteIp = NormalizeRemoteIp(ctx.Connection.RemoteIpAddress);
            var result = _pairing.TryPair(pin, clientName, remoteIp);
            switch (result.Status)
            {
                case PairStatus.Success:
                    await WriteJsonAsync(ctx, 200, new
                    {
                        token = result.Token,
                        hostName = _options.HostName,
                        version = RiftDeskOptions.ProductVersion,
                    }).ConfigureAwait(false);
                    return;
                case PairStatus.RateLimited:
                    ctx.Response.Headers["Retry-After"] = result.RetryAfterSeconds.ToString(System.Globalization.CultureInfo.InvariantCulture);
                    await WriteJsonAsync(ctx, 429, new
                    {
                        error = "rate_limited",
                        message = $"Too many attempts. Try again in {result.RetryAfterSeconds} seconds.",
                        retryAfterSeconds = result.RetryAfterSeconds,
                    }).ConfigureAwait(false);
                    return;
                case PairStatus.PairingDisabled:
                    await WriteJsonAsync(ctx, 503, new { error = "pairing_disabled", message = "Pairing is disabled on this host." }).ConfigureAwait(false);
                    return;
                default:
                    await WriteJsonAsync(ctx, 401, new { error = "invalid_pin", message = "That PIN is not valid. Check the PIN shown on the host." }).ConfigureAwait(false);
                    return;
            }
        }
    }

    /// <summary>Reads the request body; returns null when it exceeds <paramref name="maxBytes"/>.</summary>
    private static async Task<byte[]?> ReadBodyAsync(HttpRequest request, int maxBytes, CancellationToken ct)
    {
        using var ms = new MemoryStream();
        var buffer = ArrayPool<byte>.Shared.Rent(8192);
        try
        {
            while (true)
            {
                int read = await request.Body.ReadAsync(buffer.AsMemory(0, buffer.Length), ct).ConfigureAwait(false);
                if (read <= 0) break;
                ms.Write(buffer, 0, read);
                if (ms.Length > maxBytes) return null;
            }
        }
        finally { ArrayPool<byte>.Shared.Return(buffer); }
        return ms.ToArray();
    }

    private static async Task MethodNotAllowedAsync(HttpContext ctx, string allow)
    {
        ctx.Response.Headers.Allow = allow;
        await WriteJsonAsync(ctx, 405, new { error = "method_not_allowed", message = "Method not allowed." }).ConfigureAwait(false);
    }

    private static async Task WriteJsonAsync(HttpContext ctx, int status, object payload)
    {
        var bytes = JsonSerializer.SerializeToUtf8Bytes(payload, JsonOpts);
        ctx.Response.StatusCode = status;
        ctx.Response.ContentType = "application/json; charset=utf-8";
        ctx.Response.ContentLength = bytes.Length;
        if (HttpMethods.IsHead(ctx.Request.Method)) return;
        await ctx.Response.Body.WriteAsync(bytes, ctx.RequestAborted).ConfigureAwait(false);
    }

    private static string? ExtractToken(HttpRequest request)
    {
        string? token = null;
        if (request.Query.TryGetValue("token", out var values))
        {
            token = values.Count > 0 ? values[0] : null;
        }
        if (string.IsNullOrEmpty(token))
        {
            var header = request.Headers.Authorization.ToString();
            if (!string.IsNullOrEmpty(header) && header.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase))
                token = header["Bearer ".Length..].Trim();
        }
        return string.IsNullOrEmpty(token) ? null : token;
    }

    private static string? NormalizeRemoteIp(IPAddress? address)
    {
        if (address == null) return null;
        if (address.IsIPv4MappedToIPv6) address = address.MapToIPv4();
        return address.ToString();
    }

    // ------------------------------------------------------------------ static files

    private async Task ServeStaticAsync(HttpContext ctx)
    {
        if (!HttpMethods.IsGet(ctx.Request.Method) && !HttpMethods.IsHead(ctx.Request.Method))
        {
            ctx.Response.StatusCode = 405;
            ctx.Response.Headers.Allow = "GET, HEAD";
            ctx.Response.ContentType = "text/plain; charset=utf-8";
            await ctx.Response.WriteAsync("Method not allowed.").ConfigureAwait(false);
            return;
        }

        var rawPath = ctx.Request.Path.Value ?? "/";
        string decoded;
        try { decoded = Uri.UnescapeDataString(rawPath); }
        catch { await WriteTextAsync(ctx, 400, "Bad request.").ConfigureAwait(false); return; }
        if (decoded.Contains('\0') || decoded.Contains("..", StringComparison.Ordinal) || decoded.Contains('\\'))
        {
            await WriteTextAsync(ctx, 404, "Not found.").ConfigureAwait(false);
            return;
        }

        var index = Path.Combine(_webRoot, "index.html");
        if (!Directory.Exists(_webRoot))
        {
            if (decoded is "/" or "" or "/index.html")
                await WriteHtmlAsync(ctx, 200, MissingWebRootHtml()).ConfigureAwait(false);
            else
                await WriteTextAsync(ctx, 404, "Not found.").ConfigureAwait(false);
            return;
        }

        var rel = decoded.TrimStart('/');
        if (rel.Length == 0) rel = "index.html";
        var rootWithSep = _webRoot.EndsWith(Path.DirectorySeparatorChar) ? _webRoot : _webRoot + Path.DirectorySeparatorChar;
        var candidate = Path.GetFullPath(Path.Combine(_webRoot, rel.Replace('/', Path.DirectorySeparatorChar)));
        if (!candidate.StartsWith(rootWithSep, StringComparison.OrdinalIgnoreCase))
        {
            await WriteTextAsync(ctx, 404, "Not found.").ConfigureAwait(false);
            return;
        }

        if (!File.Exists(candidate))
        {
            // SPA fallback: extension-less routes go to index.html when it exists; otherwise a clear hint.
            if (Path.GetExtension(rel).Length == 0)
            {
                if (File.Exists(index)) candidate = index;
                else { await WriteHtmlAsync(ctx, 200, MissingWebRootHtml()).ConfigureAwait(false); return; }
            }
            else
            {
                await WriteTextAsync(ctx, 404, "Not found.").ConfigureAwait(false);
                return;
            }
        }

        var contentType = ContentTypes.TryGetValue(Path.GetExtension(candidate), out var ct) ? ct : "application/octet-stream";
        var info = new FileInfo(candidate);
        ctx.Response.StatusCode = 200;
        ctx.Response.ContentType = contentType;
        ctx.Response.Headers.CacheControl = "no-cache";
        ctx.Response.ContentLength = info.Length;
        if (HttpMethods.IsHead(ctx.Request.Method)) return;
        await ctx.Response.SendFileAsync(candidate, ctx.RequestAborted).ConfigureAwait(false);
    }

    private static async Task WriteTextAsync(HttpContext ctx, int status, string text)
    {
        ctx.Response.StatusCode = status;
        ctx.Response.ContentType = "text/plain; charset=utf-8";
        if (HttpMethods.IsHead(ctx.Request.Method)) return;
        await ctx.Response.WriteAsync(text).ConfigureAwait(false);
    }

    private static async Task WriteHtmlAsync(HttpContext ctx, int status, string html)
    {
        ctx.Response.StatusCode = status;
        ctx.Response.ContentType = "text/html; charset=utf-8";
        if (HttpMethods.IsHead(ctx.Request.Method)) return;
        await ctx.Response.WriteAsync(html).ConfigureAwait(false);
    }

    private string MissingWebRootHtml()
    {
        var path = WebUtility.HtmlEncode(_webRoot);
        return "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
               "<title>RiftDesk host</title><style>" +
               "html,body{margin:0;height:100%;background:#070b12;color:#f2f6fb;font:15px/1.55 'Segoe UI',system-ui,sans-serif}" +
               "main{max-width:640px;margin:0 auto;padding:56px 24px}" +
               "h1{font-size:22px;margin:0 0 4px;letter-spacing:-.02em}span{color:#c8ff4d}" +
               "p{color:#b9c6d6;margin:14px 0}code{font:13px Consolas,monospace;background:#0e1622;border:1px solid #1e2a3a;border-radius:6px;padding:2px 6px;color:#cfe3ff}" +
               "pre{background:#0e1622;border:1px solid #1e2a3a;border-radius:10px;padding:14px 16px;overflow:auto;font:13px/1.5 Consolas,monospace;color:#cfe3ff}" +
               "ul{color:#b9c6d6;padding-left:20px}li{margin:4px 0}" +
               "</style></head><body><main>" +
               "<h1>RiftDesk <span>host</span> is running</h1>" +
               "<p>The web client has not been built yet, so there is nothing to serve at this address.</p>" +
               "<p>Expected web root: <code>" + path + "</code></p>" +
               "<p>Build the client and restart the host (or point <code>--webroot</code> at the build output):</p>" +
               "<pre>cd client\npnpm install\npnpm build\n# then restart the host with --webroot client/dist</pre>" +
               "<p>The host API is already live:</p><ul>" +
               "<li><code>GET /api/hello</code> — public host info</li>" +
               "<li><code>POST /api/pair</code> — exchange the host PIN for a token</li>" +
               "<li><code>GET /api/status</code> — authenticated status</li>" +
               "<li><code>WS /ws?token=…</code> — screen stream and input</li>" +
               "</ul></main></body></html>";
    }

    // ------------------------------------------------------------------ WebSocket: accept + lifecycle

    private async Task HandleWebSocketAsync(HttpContext ctx)
    {
        if (!ctx.WebSockets.IsWebSocketRequest)
        {
            await WriteJsonAsync(ctx, 400, new { error = "bad_request", message = "Expected a WebSocket upgrade request." }).ConfigureAwait(false);
            return;
        }

        var token = ExtractToken(ctx.Request);
        var device = _pairing.Authenticate(token);
        if (device == null)
        {
            ctx.Response.Headers["WWW-Authenticate"] = "Bearer";
            await WriteJsonAsync(ctx, 401, new { error = "unauthorized", message = "A valid pairing token is required." }).ConfigureAwait(false);
            return;
        }

        if (IsStopping)
        {
            await WriteJsonAsync(ctx, 503, new { error = "shutting_down", message = "The host is shutting down." }).ConfigureAwait(false);
            return;
        }

        WebSocket socket;
        try
        {
            socket = await ctx.WebSockets.AcceptWebSocketAsync().ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            RecordError(ex);
            return;
        }

        var id = "c-" + Interlocked.Increment(ref _nextClientNumber).ToString(System.Globalization.CultureInfo.InvariantCulture);
        var remote = NormalizeRemoteIp(ctx.Connection.RemoteIpAddress) ?? "unknown";
        var conn = new Connection(id, device.Id, device.ClientName, remote, socket, StreamSettings.DefaultJpeg(_options.Fps, _options.JpegQuality));
        AddClient(conn);
        try
        {
            await RunConnectionAsync(conn, _cts.Token).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            RecordError(ex);
            conn.Abort();
        }
        finally
        {
            conn.Completion.TrySetResult();
        }
    }

    private void AddClient(Connection conn)
    {
        lock (_clientGate) _clients[conn.Id] = conn;
        Volatile.Write(ref _clientCount, _clients.Count);
        Interlocked.Exchange(ref _forceCaptureFrame, 1);
        try { _captureWake.Release(); } catch (SemaphoreFullException) { }
        try { ClientsChanged?.Invoke(); } catch { }
    }

    private void RemoveClient(Connection conn)
    {
        bool removed;
        lock (_clientGate) removed = _clients.Remove(conn.Id);
        if (removed)
        {
            Volatile.Write(ref _clientCount, _clients.Count);
            try { ClientsChanged?.Invoke(); } catch { }
        }
    }

    private List<Connection> SnapshotClients()
    {
        lock (_clientGate) return _clients.Values.ToList();
    }

    private async Task RunConnectionAsync(Connection conn, CancellationToken serverCt)
    {
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(serverCt);
        var ct = linked.Token;
        var size = _screen.DisplaySize;
        try
        {
            var codecs = H264Available ? new[] { "h264", "jpeg" } : new[] { "jpeg" };
            var welcome = JsonSerializer.Serialize(new
            {
                type = "welcome",
                hostName = _options.HostName,
                version = RiftDeskOptions.ProductVersion,
                display = new { width = size.Width, height = size.Height },
                stream = new
                {
                    fps = _options.Fps,
                    quality = _options.JpegQuality,
                    codecs,
                    activeCodec = conn.ActiveCodec,
                    encoder = ActiveEncoderName,
                    captureBackend = CaptureBackendName,
                },
                inputEnabled = _arbiter.Enabled,
                audio = AudioEnabled,
                clipboard = ClipboardEnabled,
                clientId = conn.Id,
            }, JsonOpts);
            if (!await SendAsync(conn, Encoding.UTF8.GetBytes(welcome), WebSocketMessageType.Text, ct).ConfigureAwait(false))
                return;

            // Tell the client up front whether the host's screen capture is working (so a failure shows the real reason).
            var failing = Volatile.Read(ref _streamError) != 0;
            var streamStatus = JsonSerializer.SerializeToUtf8Bytes(new
            {
                type = "stream",
                ok = !failing,
                message = failing ? _streamErrorMessage : null,
            }, JsonOpts);
            if (!await SendAsync(conn, streamStatus, WebSocketMessageType.Text, ct).ConfigureAwait(false))
                return;

            var receive = ReceiveLoopAsync(conn, ct);
            var frames = FrameLoopAsync(conn, ct);
            await receive.ConfigureAwait(false);
            linked.Cancel();
            try { await frames.ConfigureAwait(false); } catch { }
        }
        catch (OperationCanceledException) { }
        catch (Exception ex) { RecordError(ex); }
        finally
        {
            try { linked.Cancel(); } catch { }
            // Hard safety: whatever happened to this socket, release everything it held, right now.
            _arbiter.ReleaseConnection(conn.Id);
            RemoveClient(conn);
            try { await conn.SendCloseAsync(WebSocketCloseStatus.NormalClosure, "Closing").ConfigureAwait(false); } catch { }
            try { conn.Socket.Abort(); } catch { }
            try { conn.Socket.Dispose(); } catch { }
            conn.Completion.TrySetResult();
        }
    }

    private async Task CloseConnectionAsync(Connection conn, WebSocketCloseStatus status, string description)
    {
        if (Interlocked.Exchange(ref conn.CloseRequested, 1) != 0)
        {
            await WaitOrAbortAsync(conn).ConfigureAwait(false);
            return;
        }
        try { await conn.SendCloseAsync(status, description).ConfigureAwait(false); } catch { }
        await WaitOrAbortAsync(conn).ConfigureAwait(false);
    }

    private async Task WaitOrAbortAsync(Connection conn)
    {
        var completed = await Task.WhenAny(conn.Completion.Task, Task.Delay(_options.CloseGrace)).ConfigureAwait(false);
        if (completed != conn.Completion.Task) conn.Abort();
    }

    // ------------------------------------------------------------------ WebSocket: receive

    private async Task ReceiveLoopAsync(Connection conn, CancellationToken ct)
    {
        var buffer = ArrayPool<byte>.Shared.Rent(8192);
        using var ms = new MemoryStream();
        bool discard = false;
        int violations = 0;
        try
        {
            while (!ct.IsCancellationRequested && conn.Socket.State == WebSocketState.Open)
            {
                ValueWebSocketReceiveResult result;
                try
                {
                    result = await conn.Socket.ReceiveAsync(buffer.AsMemory(), ct).ConfigureAwait(false);
                }
                catch (OperationCanceledException) { return; }
                catch (WebSocketException) { return; }
                catch (ObjectDisposedException) { return; }
                catch (Exception) { return; }

                Volatile.Write(ref conn.LastMessageTick, Environment.TickCount64);

                if (result.MessageType == WebSocketMessageType.Close)
                {
                    var status = conn.Socket.CloseStatus ?? WebSocketCloseStatus.NormalClosure;
                    await conn.SendCloseAsync(status, conn.Socket.CloseStatusDescription ?? "Closing").ConfigureAwait(false);
                    return;
                }

                if (discard)
                {
                    if (result.EndOfMessage) discard = false;
                    continue;
                }

                if (ms.Length + result.Count > _options.MaxInboundMessageBytes)
                {
                    ms.SetLength(0);
                    discard = !result.EndOfMessage;
                    violations++;
                    await TrySendErrorAsync(conn, "bad_message", $"Message exceeds {_options.MaxInboundMessageBytes} bytes.", ct).ConfigureAwait(false);
                    if (violations >= _options.MaxAbuseBeforeClose)
                    {
                        await conn.SendCloseAsync((WebSocketCloseStatus)WsClosePolicy, "Too many malformed messages").ConfigureAwait(false);
                        return;
                    }
                    continue;
                }

                if (result.Count > 0) ms.Write(buffer, 0, result.Count);
                if (!result.EndOfMessage) continue;

                var payload = ms.ToArray();
                ms.SetLength(0);

                if (result.MessageType == WebSocketMessageType.Binary)
                {
                    violations++;
                    await TrySendErrorAsync(conn, "bad_message", "Binary messages are not accepted from clients.", ct).ConfigureAwait(false);
                    if (violations >= _options.MaxAbuseBeforeClose) return;
                    continue;
                }

                var error = await ProcessTextAsync(conn, payload, ct).ConfigureAwait(false);
                if (error != null)
                {
                    violations++;
                    await TrySendErrorAsync(conn, "bad_message", error, ct).ConfigureAwait(false);
                    if (violations >= _options.MaxAbuseBeforeClose)
                    {
                        await conn.SendCloseAsync((WebSocketCloseStatus)WsClosePolicy, "Too many malformed messages").ConfigureAwait(false);
                        return;
                    }
                }
            }
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
        }
    }

    /// <summary>Handles one text message. Returns an error description for malformed input, or null.</summary>
    private async Task<string?> ProcessTextAsync(Connection conn, byte[] payload, CancellationToken ct)
    {
        JsonDocument doc;
        try { doc = JsonDocument.Parse(payload); }
        catch (JsonException) { return "Message must be valid JSON."; }

        using (doc)
        {
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return "Message must be a JSON object.";
            if (!root.TryGetProperty("type", out var typeEl) || typeEl.ValueKind != JsonValueKind.String)
                return "Message is missing a string 'type'.";
            var type = typeEl.GetString();

            switch (type)
            {
                case "ping":
                {
                    var t = root.TryGetProperty("t", out var tEl) ? tEl.GetRawText() : "null";
                    await SendAsync(conn, Encoding.UTF8.GetBytes("{\"type\":\"pong\",\"t\":" + t + "}"), WebSocketMessageType.Text, ct).ConfigureAwait(false);
                    return null;
                }
                case "ack":
                {
                    if (root.TryGetProperty("seq", out var seqEl) && seqEl.ValueKind == JsonValueKind.Number && seqEl.TryGetUInt32(out var seq))
                    {
                        long current = Volatile.Read(ref conn.AckedSeq);
                        if (seq > current) Volatile.Write(ref conn.AckedSeq, seq);
                        var previous = Interlocked.Exchange(ref conn.AckSignal, new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously));
                        previous.TrySetResult();
                    }
                    return null;
                }
                case "streamConfig":
                {
                    await HandleStreamConfigAsync(conn, root, ct).ConfigureAwait(false);
                    return null;
                }
                case "requestKeyframe":
                {
                    conn.RequestKeyframe();
                    Interlocked.Exchange(ref _forceCaptureFrame, 1);
                    try { _captureWake.Release(); } catch (SemaphoreFullException) { }
                    return null;
                }
                case "key":
                {
                    var action = GetString(root, "action");
                    var code = GetString(root, "code");
                    if (action is not ("down" or "up")) return "key.action must be 'down' or 'up'.";
                    if (string.IsNullOrEmpty(code)) return "key.code is required.";
                    if (!TryGetSource(root, out var source, out var sourceError)) return sourceError;
                    if (!KeyMap.IsSupported(code))
                    {
                        await TrySendErrorAsync(conn, "unsupported_key", "Unsupported key code: " + code, ct).ConfigureAwait(false);
                        return null;
                    }
                    if (action == "down") _arbiter.KeyDown(conn.Id, source, code!);
                    else _arbiter.KeyUp(conn.Id, source, code!);
                    return null;
                }
                case "mouse":
                {
                    var action = GetString(root, "action");
                    switch (action)
                    {
                        case "move":
                        {
                            if (!TryGetNumber(root, "x", out var x) || !TryGetNumber(root, "y", out var y))
                                return "mouse.x and mouse.y must be numbers.";
                            _arbiter.MouseMoveAbsolute(x, y);
                            return null;
                        }
                        case "moveRel":
                        {
                            if (!TryGetNumber(root, "dx", out var dx) || !TryGetNumber(root, "dy", out var dy))
                                return "mouse.dx and mouse.dy must be numbers.";
                            _arbiter.MouseMoveRelative(ToClampedInt(dx, InputArbiter.RelativeMoveLimit), ToClampedInt(dy, InputArbiter.RelativeMoveLimit));
                            return null;
                        }
                        case "wheel":
                        {
                            if (!TryGetNumber(root, "deltaY", out var delta))
                                return "mouse.deltaY must be a number.";
                            _arbiter.MouseWheel(ToClampedInt(delta, InputArbiter.WheelLimit));
                            return null;
                        }
                        case "down":
                        case "up":
                        {
                            if (!TryGetSource(root, out var source, out var sourceError)) return sourceError;
                            var buttonName = GetString(root, "button");
                            MouseButton? button = buttonName switch
                            {
                                "left" => MouseButton.Left,
                                "right" => MouseButton.Right,
                                "middle" => MouseButton.Middle,
                                _ => null,
                            };
                            if (button == null) return "mouse.button must be 'left', 'right' or 'middle'.";
                            if (action == "down") _arbiter.MouseDown(conn.Id, source, button.Value);
                            else _arbiter.MouseUp(conn.Id, source, button.Value);
                            return null;
                        }
                        default:
                            return "Unsupported mouse action.";
                    }
                }
                case "releaseAll":
                    _arbiter.ReleaseConnection(conn.Id);
                    return null;
                case "clipboardGet":
                {
                    var requestId = GetString(root, "requestId");
                    await SendClipboardTextAsync(conn, requestId, ct).ConfigureAwait(false);
                    return null;
                }
                case "clipboardSet":
                {
                    var requestId = GetString(root, "requestId");
                    var text = GetString(root, "text");
                    bool ok;
                    string? error = null;
                    if (!ClipboardEnabled)
                    {
                        ok = false;
                        error = "clipboard_disabled";
                    }
                    else if (text == null)
                    {
                        ok = false;
                        error = "invalid_request";
                    }
                    else if (text.Length > MaxClipboardChars)
                    {
                        ok = false;
                        error = "too_large";
                    }
                    else
                    {
                        try { ok = _clipboard.SetText(text); }
                        catch { ok = false; }
                        if (!ok) error = "clipboard_unavailable";
                    }
                    var reply = JsonSerializer.SerializeToUtf8Bytes(new { type = "clipboardSet", ok, error, requestId }, JsonOpts);
                    await SendAsync(conn, reply, WebSocketMessageType.Text, ct).ConfigureAwait(false);
                    return null;
                }
                default:
                    return null; // unknown types are ignored
            }
        }
    }

    /// <summary>Answers a clipboardGet request with the host's clipboard text (bounded to <see cref="MaxClipboardChars"/>).</summary>
    private async Task SendClipboardTextAsync(Connection conn, string? requestId, CancellationToken ct)
    {
        string? text = null;
        string? error = null;
        bool truncated = false;
        if (!ClipboardEnabled)
        {
            error = "clipboard_disabled";
        }
        else
        {
            try { text = _clipboard.GetText(); }
            catch { text = null; }
            if (string.IsNullOrEmpty(text))
            {
                text = null;
                error = "empty";
            }
            else if (text.Length > MaxClipboardChars)
            {
                text = text[..MaxClipboardChars];
                truncated = true;
            }
        }
        var payload = JsonSerializer.SerializeToUtf8Bytes(new { type = "clipboard", text, error, truncated, requestId }, JsonOpts);
        await SendAsync(conn, payload, WebSocketMessageType.Text, ct).ConfigureAwait(false);
    }

    private static string? GetString(JsonElement root, string name) =>
        root.TryGetProperty(name, out var el) && el.ValueKind == JsonValueKind.String ? el.GetString() : null;

    private static bool TryGetNumber(JsonElement root, string name, out double value)
    {
        value = 0;
        if (!root.TryGetProperty(name, out var el) || el.ValueKind != JsonValueKind.Number) return false;
        if (!el.TryGetDouble(out value)) return false;
        return double.IsFinite(value);
    }

    private static bool TryGetSource(JsonElement root, out string source, out string? error)
    {
        source = string.Empty;
        error = null;
        if (!root.TryGetProperty("source", out var el) || el.ValueKind != JsonValueKind.String)
        {
            error = "source is required and must be a string of 1-80 characters.";
            return false;
        }
        var value = el.GetString() ?? string.Empty;
        if (value.Length is < 1 or > 80)
        {
            error = "source must be 1-80 characters.";
            return false;
        }
        source = value;
        return true;
    }

    private static int ToClampedInt(double value, int limit)
    {
        var clamped = Math.Clamp(value, -limit, limit);
        return (int)Math.Round(clamped, MidpointRounding.AwayFromZero);
    }

    // ------------------------------------------------------------------ audio (system loopback -> /ws/audio)

    /// <summary>
    /// Dedicated WebSocket for system audio: <c>GET /ws/audio?token=…</c>. Authenticated like <c>/ws</c>.
    /// On success the host sends <c>audioHello</c> (format) and then raw stereo s16le PCM chunks of ~20 ms.
    /// Audio capture starts lazily on the first listener and stops when the last one leaves or sharing is disabled.
    /// </summary>
    private async Task HandleAudioWebSocketAsync(HttpContext ctx)
    {
        if (!ctx.WebSockets.IsWebSocketRequest)
        {
            await WriteJsonAsync(ctx, 400, new { error = "bad_request", message = "Expected a WebSocket upgrade request." }).ConfigureAwait(false);
            return;
        }

        var token = ExtractToken(ctx.Request);
        if (_pairing.Authenticate(token) == null)
        {
            ctx.Response.Headers["WWW-Authenticate"] = "Bearer";
            await WriteJsonAsync(ctx, 401, new { error = "unauthorized", message = "A valid pairing token is required." }).ConfigureAwait(false);
            return;
        }

        if (IsStopping)
        {
            await WriteJsonAsync(ctx, 503, new { error = "shutting_down", message = "The host is shutting down." }).ConfigureAwait(false);
            return;
        }
        if (!AudioEnabled)
        {
            await WriteJsonAsync(ctx, 503, new { error = "audio_disabled", message = "System audio sharing is turned off on this host." }).ConfigureAwait(false);
            return;
        }

        WebSocket socket;
        try
        {
            socket = await ctx.WebSockets.AcceptWebSocketAsync().ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            RecordError(ex);
            return;
        }

        var subscriber = new AudioSubscriber(socket);
        string? startError;
        bool added = false;
        int sampleRate = RiftDeskOptions.DefaultAudioSampleRate;
        lock (_audioGate)
        {
            if (!_audioEnabled)
            {
                startError = "System audio sharing was turned off on this host.";
            }
            else
            {
                startError = EnsureAudioCaptureLocked();
                if (startError == null)
                {
                    _audioSubscribers.Add(subscriber);
                    added = true;
                    sampleRate = _audioSource?.SampleRate ?? RiftDeskOptions.DefaultAudioSampleRate;
                }
            }
        }

        using var linked = CancellationTokenSource.CreateLinkedTokenSource(_cts.Token);
        var ct = linked.Token;
        try
        {
            if (startError != null)
            {
                if (AudioEnabled)
                {
                    await SendAudioTextAsync(subscriber, new { type = "audioError", message = startError }, ct).ConfigureAwait(false);
                }
                await CloseOutputAndAwaitAckAsync(socket, "audio unavailable").ConfigureAwait(false);
                return;
            }

            RaiseAudioChanged();
            var hello = new
            {
                type = "audioHello",
                sampleRate,
                channels = PcmConversion.OutputChannels,
                bitsPerSample = PcmConversion.OutputBitsPerSample,
                chunkMs = AudioChunkMs,
                format = "s16le",
            };
            if (!await SendAudioTextAsync(subscriber, hello, ct).ConfigureAwait(false)) return;

            var sendTask = AudioSendLoopAsync(subscriber, ct);
            var receiveTask = AudioReceiveLoopAsync(subscriber, ct);
            var completed = await Task.WhenAny(sendTask, receiveTask).ConfigureAwait(false);
            if (completed == sendTask)
            {
                // Server-initiated close (disabled, capture failed, or host stopping): send the close frame
                // and let the client's acknowledgement complete the receive loop. Never cancel a pending
                // ReceiveAsync: in .NET that aborts the socket and the client sees an unclean drop.
                try
                {
                    if (socket.State == WebSocketState.Open)
                    {
                        await socket.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "closing", CancellationToken.None)
                            .WaitAsync(TimeSpan.FromMilliseconds(800)).ConfigureAwait(false);
                    }
                }
                catch { /* best effort */ }
                await Task.WhenAny(receiveTask, Task.Delay(800, CancellationToken.None)).ConfigureAwait(false);
            }
            linked.Cancel();
            try { await Task.WhenAll(sendTask, receiveTask).ConfigureAwait(false); } catch { /* cancellation / close */ }
        }
        catch (OperationCanceledException) { }
        catch (Exception ex)
        {
            RecordError(ex);
        }
        finally
        {
            IAudioSource? audioToDispose = null;
            lock (_audioGate)
            {
                if (added) _audioSubscribers.Remove(subscriber);
                if (_audioEnabled && _audioSubscribers.Count == 0 && _audioSource != null)
                {
                    audioToDispose = DetachAudioCaptureLocked();
                }
            }
            DisposeAudioSource(audioToDispose);
            await CloseAudioSocketAsync(socket, "closing").ConfigureAwait(false);
            RaiseAudioChanged();
        }
    }

    /// <summary>Sends a close frame and waits briefly for the client's close acknowledgement (clean close for the peer).</summary>
    private static async Task CloseOutputAndAwaitAckAsync(WebSocket socket, string description)
    {
        try
        {
            if (socket.State == WebSocketState.Open)
            {
                await socket.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, description, CancellationToken.None)
                    .WaitAsync(TimeSpan.FromMilliseconds(800)).ConfigureAwait(false);
            }
        }
        catch { /* best effort */ }
        if (socket.State == WebSocketState.CloseSent)
        {
            using var cts = new CancellationTokenSource(TimeSpan.FromMilliseconds(800));
            var scratch = new byte[64];
            try
            {
                while (socket.State == WebSocketState.CloseSent)
                {
                    var result = await socket.ReceiveAsync(scratch, cts.Token).ConfigureAwait(false);
                    if (result.MessageType == WebSocketMessageType.Close) break;
                }
            }
            catch { /* timed out or aborted */ }
        }
    }

    /// <summary>Best-effort clean close for a socket that is still open, then abort/dispose.</summary>
    private static async Task CloseAudioSocketAsync(WebSocket socket, string description)
    {
        try
        {
            if (socket.State is WebSocketState.Open or WebSocketState.CloseReceived)
            {
                await socket.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, description, CancellationToken.None)
                    .WaitAsync(TimeSpan.FromMilliseconds(800)).ConfigureAwait(false);
            }
        }
        catch { /* best effort */ }
        try { socket.Abort(); } catch { }
        try { socket.Dispose(); } catch { }
    }

    /// <summary>Starts capture if needed. Caller must hold <see cref="_audioGate"/>. Returns a friendly error or null.</summary>
    private string? EnsureAudioCaptureLocked()
    {
        if (_audioSource != null) return null;
        IAudioSource source;
        try
        {
            source = _audioFactory();
        }
        catch (Exception ex)
        {
            var msg = "System audio capture is unavailable: " + ex.Message;
            Volatile.Write(ref _audioLastError, msg);
            return msg;
        }

        source.DataAvailable += OnAudioData;
        source.Failed += OnAudioSourceFailed;
        try
        {
            source.Start();
        }
        catch (Exception ex)
        {
            source.DataAvailable -= OnAudioData;
            source.Failed -= OnAudioSourceFailed;
            try { source.Dispose(); } catch { }
            var msg = string.IsNullOrWhiteSpace(ex.Message) ? "System audio capture could not start." : ex.Message;
            Volatile.Write(ref _audioLastError, msg);
            return msg;
        }

        _audioSource = source;
        Volatile.Write(ref _audioCapturing, 1);
        Volatile.Write(ref _audioLastError, null);
        return null;
    }

    /// <summary>Detaches the capture source so the caller can stop/dispose it outside the lock. Caller holds <see cref="_audioGate"/>.</summary>
    private IAudioSource? DetachAudioCaptureLocked()
    {
        var source = _audioSource;
        _audioSource = null;
        Volatile.Write(ref _audioCapturing, 0);
        if (source != null)
        {
            source.DataAvailable -= OnAudioData;
            source.Failed -= OnAudioSourceFailed;
        }
        return source;
    }

    private static void DisposeAudioSource(IAudioSource? source)
    {
        if (source == null) return;
        try { source.Stop(); } catch { }
        try { source.Dispose(); } catch { }
    }

    private void OnAudioData(byte[] chunk)
    {
        if (!AudioEnabled) return;
        lock (_audioGate)
        {
            foreach (var sub in _audioSubscribers) sub.Channel.Writer.TryWrite(chunk);
        }
    }

    private void OnAudioSourceFailed(string message)
    {
        Volatile.Write(ref _audioLastError, message);
        // Hop off the capture thread: stopping/disposing the source may join it.
        _ = Task.Run(() =>
        {
            IAudioSource? toDispose;
            lock (_audioGate)
            {
                toDispose = DetachAudioCaptureLocked();
                foreach (var sub in _audioSubscribers) sub.Channel.Writer.TryComplete();
            }
            DisposeAudioSource(toDispose);
            RaiseAudioChanged();
        });
    }

    private async Task AudioSendLoopAsync(AudioSubscriber sub, CancellationToken ct)
    {
        try
        {
            while (await sub.Channel.Reader.WaitToReadAsync(ct).ConfigureAwait(false))
            {
                while (sub.Channel.Reader.TryRead(out var chunk))
                {
                    if (sub.Socket.State != WebSocketState.Open) return;
                    if (!await SendAudioBinaryAsync(sub, chunk, ct).ConfigureAwait(false)) return;
                }
            }
            // Channel completed: audio was disabled, the capture failed, or the host is stopping.
            var error = Volatile.Read(ref _audioLastError);
            if (AudioEnabled && !IsStopping && error != null)
            {
                await SendAudioTextAsync(sub, new { type = "audioError", message = error }, ct).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) { }
        catch (Exception) { /* socket failure: the receive loop/finally cleans up */ }
    }

    private async Task<bool> SendAudioBinaryAsync(AudioSubscriber sub, byte[] chunk, CancellationToken ct)
    {
        bool acquired = false;
        try
        {
            await sub.SendLock.WaitAsync(TimeSpan.FromSeconds(2), ct).ConfigureAwait(false);
            acquired = true;
            if (sub.Socket.State != WebSocketState.Open) return false;
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(_options.SendTimeout);
            await sub.Socket.SendAsync(chunk.AsMemory(), WebSocketMessageType.Binary, endOfMessage: true, timeout.Token).ConfigureAwait(false);
            return true;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return false;
        }
        catch (Exception)
        {
            return false;
        }
        finally
        {
            if (acquired) sub.SendLock.Release();
        }
    }

    private async Task<bool> SendAudioTextAsync(AudioSubscriber sub, object payload, CancellationToken ct)
    {
        if (sub.Socket.State != WebSocketState.Open) return false;
        var bytes = JsonSerializer.SerializeToUtf8Bytes(payload, JsonOpts);
        bool acquired = false;
        try
        {
            await sub.SendLock.WaitAsync(TimeSpan.FromSeconds(2), ct).ConfigureAwait(false);
            acquired = true;
            if (sub.Socket.State != WebSocketState.Open) return false;
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(_options.SendTimeout);
            await sub.Socket.SendAsync(bytes.AsMemory(), WebSocketMessageType.Text, endOfMessage: true, timeout.Token).ConfigureAwait(false);
            return true;
        }
        catch (Exception)
        {
            return false;
        }
        finally
        {
            if (acquired) sub.SendLock.Release();
        }
    }

    private async Task AudioReceiveLoopAsync(AudioSubscriber sub, CancellationToken ct)
    {
        var buffer = ArrayPool<byte>.Shared.Rent(1024);
        try
        {
            while (!ct.IsCancellationRequested && sub.Socket.State == WebSocketState.Open)
            {
                ValueWebSocketReceiveResult result;
                try { result = await sub.Socket.ReceiveAsync(buffer.AsMemory(), ct).ConfigureAwait(false); }
                catch (OperationCanceledException) { return; }
                catch (Exception) { return; }
                if (result.MessageType == WebSocketMessageType.Close) return;
            }
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
        }
    }

    private void BroadcastAudioState(bool enabled)
    {
        var bytes = Encoding.UTF8.GetBytes(enabled ? "{\"type\":\"audio\",\"enabled\":true}" : "{\"type\":\"audio\",\"enabled\":false}");
        foreach (var c in SnapshotClients())
        {
            _ = SendAsync(c, bytes, WebSocketMessageType.Text, CancellationToken.None);
        }
    }

    private void RaiseAudioChanged()
    {
        try { AudioChanged?.Invoke(); } catch { }
    }

    // ------------------------------------------------------------------ WebSocket: send + frames

    private async Task<bool> TrySendErrorAsync(Connection conn, string code, string message, CancellationToken ct)
    {
        var json = JsonSerializer.Serialize(new { type = "error", code, message }, JsonOpts);
        return await SendAsync(conn, Encoding.UTF8.GetBytes(json), WebSocketMessageType.Text, ct).ConfigureAwait(false);
    }

    private async Task<bool> SendAsync(Connection conn, byte[] payload, WebSocketMessageType messageType, CancellationToken ct)
    {
        if (conn.Socket.State != WebSocketState.Open) return false;
        bool acquired = false;
        try
        {
            await conn.SendLock.WaitAsync(TimeSpan.FromSeconds(2), ct).ConfigureAwait(false);
            acquired = true;
            if (conn.Socket.State != WebSocketState.Open) return false;
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(_options.SendTimeout);
            await conn.Socket.SendAsync(payload.AsMemory(), messageType, endOfMessage: true, timeout.Token).ConfigureAwait(false);
            return true;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return false;
        }
        catch (Exception)
        {
            // A failed/timed-out send means the socket is unusable; abort so the receive loop unwinds and input is released.
            conn.Abort();
            return false;
        }
        finally
        {
            if (acquired) conn.SendLock.Release();
        }
    }

    private async Task FrameLoopAsync(Connection conn, CancellationToken ct)
    {
        uint seq = 0;
        long lastJpegGeneration = 0;
        while (!ct.IsCancellationRequested)
        {
            if (string.Equals(conn.ActiveCodec, "h264", StringComparison.Ordinal))
            {
                H264Packet? packet;
                try
                {
                    packet = await conn.WaitNextH264Async(ct).ConfigureAwait(false);
                }
                catch (OperationCanceledException) { return; }

                if (packet == null) continue; // switched back to JPEG or woken by config change

                if (conn.WaitForKeyframe && !packet.IsKeyframe)
                {
                    conn.RequestKeyframe();
                    Interlocked.Exchange(ref _forceCaptureFrame, 1);
                    try { _captureWake.Release(); } catch (SemaphoreFullException) { }
                    continue;
                }
                conn.WaitForKeyframe = false;

                seq = unchecked(seq + 1);
                byte flags = 0;
                if (packet.IsKeyframe) flags |= FrameProtocol.H264FlagKeyframe;
                if (packet.IsReset) flags |= FrameProtocol.H264FlagReset;
                var h264Frame = FrameProtocol.BuildH264Frame(seq, packet.Width, packet.Height, flags, packet.TimestampMs, packet.Data);
                if (!await SendAsync(conn, h264Frame, WebSocketMessageType.Binary, ct).ConfigureAwait(false)) return;
                Interlocked.Increment(ref conn.FramesSent);
                continue;
            }

            long generation = 0;
            byte[]? jpeg = null;
            int width = 0;
            int height = 0;
            while (!ct.IsCancellationRequested && !string.Equals(conn.ActiveCodec, "h264", StringComparison.Ordinal))
            {
                lock (_frameGate)
                {
                    if (_frameGeneration > lastJpegGeneration && _frameBytes != null)
                    {
                        generation = _frameGeneration;
                        jpeg = _frameBytes;
                        width = _frameWidth;
                        height = _frameHeight;
                    }
                    else generation = 0;
                }
                if (jpeg != null) break;

                var signal = Volatile.Read(ref _frameSignal);
                lock (_frameGate)
                {
                    if (_frameGeneration > lastJpegGeneration && _frameBytes != null) continue;
                }
                try { await signal.Task.WaitAsync(ct).ConfigureAwait(false); }
                catch (OperationCanceledException) { return; }
                catch (TimeoutException) { return; }
            }

            if (jpeg == null || string.Equals(conn.ActiveCodec, "h264", StringComparison.Ordinal)) continue;

            lastJpegGeneration = generation;
            seq = unchecked(seq + 1);
            if (width <= 0 || height <= 0)
            {
                var size = _screen.DisplaySize;
                width = size.Width;
                height = size.Height;
            }
            var frame = FrameProtocol.BuildFrame(seq, width, height, jpeg);
            if (!await SendAsync(conn, frame, WebSocketMessageType.Binary, ct).ConfigureAwait(false)) return;
            Interlocked.Increment(ref conn.FramesSent);
            // Pipeline up to JpegInFlightWindow frames so Wi-Fi/Tailscale RTT never caps FPS to 1000/RTT.
            await WaitForAckWindowAsync(conn, seq, JpegInFlightWindow, ct).ConfigureAwait(false);
        }
    }

    private async Task WaitForAckWindowAsync(Connection conn, uint seq, int window, CancellationToken ct)
    {
        long minAck = (long)seq - (window - 1);
        if (minAck <= 0) return;
        long deadline = Environment.TickCount64 + (long)_options.AckTimeout.TotalMilliseconds;
        while (!ct.IsCancellationRequested && Volatile.Read(ref conn.AckedSeq) < minAck)
        {
            int remaining = (int)(deadline - Environment.TickCount64);
            if (remaining <= 0) return;
            var signal = Volatile.Read(ref conn.AckSignal);
            try { await signal.Task.WaitAsync(TimeSpan.FromMilliseconds(remaining), ct).ConfigureAwait(false); }
            catch (TimeoutException) { return; }
            catch (OperationCanceledException) { return; }
        }
    }

    // ------------------------------------------------------------------ stream negotiation + encoder lifecycle

    private async Task HandleStreamConfigAsync(Connection conn, JsonElement root, CancellationToken ct)
    {
        var current = conn.DesiredStream;
        var preset = root.TryGetProperty("preset", out var pEl) && pEl.ValueKind == JsonValueKind.String
            ? StreamSettings.ParsePreset(pEl.GetString())
            : current.Preset;
        var defaults = StreamSettings.ForPreset(preset, current.Codec);

        var codec = root.TryGetProperty("codec", out var cEl) && cEl.ValueKind == JsonValueKind.String
            ? StreamSettings.ParseCodec(cEl.GetString())
            : current.Codec;
        int fps = TryGetNumber(root, "fps", out var fpsVal) ? (int)Math.Round(fpsVal) : (root.TryGetProperty("preset", out _) ? defaults.Fps : current.Fps);
        int bitrateKbps = TryGetNumber(root, "bitrateKbps", out var brVal) ? (int)Math.Round(brVal) : (root.TryGetProperty("preset", out _) ? defaults.BitrateKbps : current.BitrateKbps);
        int quality = TryGetNumber(root, "quality", out var qVal) ? (int)Math.Round(qVal) : (root.TryGetProperty("preset", out _) ? defaults.JpegQuality : current.JpegQuality);
        int maxW = TryGetNumber(root, "maxWidth", out var wVal) ? (int)Math.Round(wVal) : (root.TryGetProperty("preset", out _) ? defaults.MaxWidth : current.MaxWidth);
        int maxH = TryGetNumber(root, "maxHeight", out var hVal) ? (int)Math.Round(hVal) : (root.TryGetProperty("preset", out _) ? defaults.MaxHeight : current.MaxHeight);

        var updated = new StreamSettings(codec, preset, fps, bitrateKbps, quality, maxW, maxH).Normalize(_options.Fps);
        conn.DesiredStream = updated;

        string targetCodec = (updated.Codec is VideoCodec.Auto or VideoCodec.H264) && H264Available ? "h264" : "jpeg";
        bool codecChanged = !string.Equals(conn.ActiveCodec, targetCodec, StringComparison.Ordinal);
        conn.SetActiveCodec(targetCodec);
        if (targetCodec == "h264") conn.RequestKeyframe();
        if (codecChanged)
        {
            // Wake both JPEG and H.264 waiters so FrameLoopAsync switches codec immediately.
            var prev = Interlocked.Exchange(ref _frameSignal, new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously));
            prev.TrySetResult();
            conn.WakeH264Waiter();
        }

        Interlocked.Exchange(ref _forceCaptureFrame, 1);
        try { _captureWake.Release(); } catch (SemaphoreFullException) { }

        var display = _screen.DisplaySize;
        var (targetW, targetH) = StreamScaling.ComputeTargetSize(display.Width, display.Height, updated.MaxWidth, updated.MaxHeight, requireEven: targetCodec == "h264");
        await SendStreamCodecAsync(conn, targetCodec, targetW, targetH, updated, ct).ConfigureAwait(false);
    }

    private async Task SendStreamCodecAsync(Connection conn, string codec, int width, int height, StreamSettings settings, CancellationToken ct)
    {
        bool isH264 = string.Equals(codec, "h264", StringComparison.Ordinal);
        var encoder = isH264 ? ActiveEncoderName : $"{CaptureBackendName} · JPEG";
        bool hardware = isH264 && Volatile.Read(ref _activeEncoderHardware);
        var payload = JsonSerializer.SerializeToUtf8Bytes(new
        {
            type = "streamCodec",
            codec,
            encoder,
            width,
            height,
            fps = settings.Fps,
            bitrateKbps = settings.BitrateKbps,
            quality = settings.JpegQuality,
            hardware,
        }, JsonOpts);
        await SendAsync(conn, payload, WebSocketMessageType.Text, ct).ConfigureAwait(false);
    }

    private void NotifyH264ClientsEncoderChanged(int width, int height)
    {
        foreach (var c in SnapshotClients())
        {
            if (!string.Equals(c.ActiveCodec, "h264", StringComparison.Ordinal)) continue;
            _ = SendStreamCodecAsync(c, "h264", width, height, c.DesiredStream, CancellationToken.None);
        }
    }

    private IH264Encoder? EnsureH264Encoder(int width, int height, int fps, int bitrateKbps, out bool encoderChanged)
    {
        encoderChanged = false;
        if (Volatile.Read(ref _h264Disabled) || _h264Factory == null) return null;
        lock (_encoderGate)
        {
            if (_h264Encoder != null)
            {
                bool sizeChanged = _h264Encoder.Width != (width & ~1) || _h264Encoder.Height != (height & ~1);
                _h264Encoder.Configure(width, height, fps, bitrateKbps);
                _activeEncoderName = _h264Encoder.Name;
                Volatile.Write(ref _activeEncoderHardware, _h264Encoder.IsHardware);
                encoderChanged = sizeChanged;
                return _h264Encoder;
            }

            // Try hardware MFT first, then fall back to software H.264 MFT before giving up to JPEG.
            bool[] attempts = _h264HardwareFailed ? new[] { false } : new[] { true, false };
            foreach (bool allowHw in attempts)
            {
                IH264Encoder? candidate = null;
                try
                {
                    candidate = _h264Factory(allowHw);
                    candidate.Configure(width, height, fps, bitrateKbps);
                    _h264Encoder = candidate;
                    _activeEncoderName = candidate.Name;
                    Volatile.Write(ref _activeEncoderHardware, candidate.IsHardware);
                    encoderChanged = true;
                    return candidate;
                }
                catch
                {
                    try { candidate?.Dispose(); } catch { }
                    if (allowHw) _h264HardwareFailed = true;
                }
            }

            Volatile.Write(ref _h264Disabled, true);
            Volatile.Write(ref _h264Available, false);
            Volatile.Write(ref _activeEncoderHardware, false);
            _activeEncoderName = $"{CaptureBackendName} · JPEG";
            return null;
        }
    }

    private void FallbackClientsFromH264ToJpeg()
    {
        var clients = SnapshotClients();
        var display = _screen.DisplaySize;
        foreach (var c in clients)
        {
            if (!string.Equals(c.ActiveCodec, "h264", StringComparison.Ordinal)) continue;
            c.SetActiveCodec("jpeg");
            var (w, h) = StreamScaling.ComputeTargetSize(display.Width, display.Height, c.DesiredStream.MaxWidth, c.DesiredStream.MaxHeight, requireEven: false);
            _ = SendStreamCodecAsync(c, "jpeg", w, h, c.DesiredStream, CancellationToken.None);
        }
        var prev = Interlocked.Exchange(ref _frameSignal, new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously));
        prev.TrySetResult();
        Interlocked.Exchange(ref _forceCaptureFrame, 1);
    }

    private void DisposeH264Encoder()
    {
        lock (_encoderGate)
        {
            try { _h264Encoder?.Dispose(); } catch { }
            _h264Encoder = null;
        }
    }

    // ------------------------------------------------------------------ capture pump + watchdog

    private async Task PumpLoopAsync(CancellationToken ct)
    {
        long h264Generation = 0;
        var rawSource = _screen as IRawScreenSource;
        while (!ct.IsCancellationRequested)
        {
            var clients = SnapshotClients();
            if (clients.Count == 0)
            {
                try { await _captureWake.WaitAsync(ct).ConfigureAwait(false); }
                catch (OperationCanceledException) { break; }
                continue;
            }

            bool anyH264 = false;
            bool anyJpeg = false;
            bool anyNeedsKeyframe = false;
            int targetFps = 2;
            int jpegQuality = 20;
            int bitrateKbps = StreamSettings.MinBitrateKbps;
            int maxW = -1;
            int maxH = -1;

            foreach (var c in clients)
            {
                var s = c.DesiredStream;
                if (s.Fps > targetFps) targetFps = s.Fps;
                if (string.Equals(c.ActiveCodec, "h264", StringComparison.Ordinal))
                {
                    anyH264 = true;
                    if (c.NeedsKeyframe) anyNeedsKeyframe = true;
                    if (s.BitrateKbps > bitrateKbps) bitrateKbps = s.BitrateKbps;
                }
                else
                {
                    anyJpeg = true;
                    if (s.JpegQuality > jpegQuality) jpegQuality = s.JpegQuality;
                }
                // 0 means native resolution, which wins over any explicit cap.
                if (s.MaxWidth == 0 || maxW == 0) maxW = 0;
                else if (s.MaxWidth > maxW) maxW = s.MaxWidth;
                if (s.MaxHeight == 0 || maxH == 0) maxH = 0;
                else if (s.MaxHeight > maxH) maxH = s.MaxHeight;
            }
            if (maxW < 0) maxW = 0;
            if (maxH < 0) maxH = 0;
            targetFps = Math.Clamp(targetFps, 2, _options.Fps);
            jpegQuality = Math.Clamp(jpegQuality, StreamSettings.MinJpegQuality, StreamSettings.MaxJpegQuality);
            bitrateKbps = Math.Clamp(bitrateKbps, StreamSettings.MinBitrateKbps, StreamSettings.MaxBitrateKbps);
            var interval = TimeSpan.FromMilliseconds(1000.0 / targetFps);

            var started = Stopwatch.GetTimestamp();
            bool forceFrame = Interlocked.Exchange(ref _forceCaptureFrame, 0) != 0 || anyNeedsKeyframe;
            string? captureError = null;

            try
            {
                if (rawSource != null)
                {
                    var raw = rawSource.CaptureRaw(maxW, maxH, requireEven: anyH264, forceChanged: forceFrame);

                    if (Volatile.Read(ref _streamError) == 1)
                    {
                        Volatile.Write(ref _lastCaptureError, null);
                        _streamErrorMessage = null;
                        if (Interlocked.Exchange(ref _streamError, 0) == 1)
                            BroadcastStreamStatus(true, null);
                    }

                    if (!raw.Changed && !forceFrame)
                    {
                        Interlocked.Increment(ref _framesSkippedUnchanged);
                    }
                    else
                    {
                        bool produced = false;

                        if (anyH264)
                        {
                            try
                            {
                                var encoder = EnsureH264Encoder(raw.Width, raw.Height, targetFps, bitrateKbps, out bool encoderChanged);
                                if (encoder == null)
                                {
                                    FallbackClientsFromH264ToJpeg();
                                    anyJpeg = true;
                                }
                                else
                                {
                                    if (encoderChanged) NotifyH264ClientsEncoderChanged(encoder.Width, encoder.Height);
                                    if (encoder.Encode(raw.Buffer, raw.Stride, raw.Width, raw.Height, raw.TimestampMs, anyNeedsKeyframe, out var encoded))
                                {
                                    _h264ConsecutiveFailures = 0;
                                    var gen = ++h264Generation;
                                    var packet = new H264Packet(encoded.Data, encoder.Width, encoder.Height, encoded.IsKeyframe, encoded.IsReset, encoded.TimestampMs, gen);
                                    foreach (var c in clients)
                                    {
                                        if (!string.Equals(c.ActiveCodec, "h264", StringComparison.Ordinal)) continue;
                                        if (encoded.IsKeyframe) c.ClearNeedsKeyframe();
                                        c.EnqueueH264(packet);
                                    }
                                    produced = true;
                                    }
                                }
                            }
                            catch
                            {
                                _h264ConsecutiveFailures++;
                                // If HW encoder fails at runtime, dispose it so next attempt falls back to SW H.264.
                                if (!_h264HardwareFailed && Volatile.Read(ref _activeEncoderHardware))
                                {
                                    _h264HardwareFailed = true;
                                    DisposeH264Encoder();
                                    Interlocked.Exchange(ref _forceCaptureFrame, 1);
                                }
                                else if (_h264ConsecutiveFailures >= H264MaxConsecutiveFailures)
                                {
                                    DisposeH264Encoder();
                                    Volatile.Write(ref _h264Disabled, true);
                                    Volatile.Write(ref _h264Available, false);
                                    Volatile.Write(ref _activeEncoderHardware, false);
                                    _activeEncoderName = $"{CaptureBackendName} · JPEG";
                                    FallbackClientsFromH264ToJpeg();
                                    anyJpeg = true;
                                }
                            }
                        }

                        if (anyJpeg)
                        {
                            var jpeg = rawSource.EncodeJpeg(raw, jpegQuality);
                            if (jpeg.Length > 0)
                            {
                                lock (_frameGate)
                                {
                                    _frameBytes = jpeg;
                                    _frameWidth = raw.Width;
                                    _frameHeight = raw.Height;
                                    _frameGeneration++;
                                }
                                var previous = Interlocked.Exchange(ref _frameSignal, new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously));
                                previous.TrySetResult();
                                produced = true;
                            }
                        }

                        if (produced)
                        {
                            var captured = Interlocked.Increment(ref _framesCaptured);
                            try { FrameCaptured?.Invoke(captured); } catch { }
                        }
                    }
                }
                else
                {
                    // Legacy IScreenSource path (unit test fakes).
                    var jpeg = _screen.CaptureJpeg(jpegQuality);
                    if (Volatile.Read(ref _streamError) == 1)
                    {
                        Volatile.Write(ref _lastCaptureError, null);
                        _streamErrorMessage = null;
                        if (Interlocked.Exchange(ref _streamError, 0) == 1)
                            BroadcastStreamStatus(true, null);
                    }
                    if (jpeg != null && jpeg.Length > 0)
                    {
                        var size = _screen.DisplaySize;
                        lock (_frameGate)
                        {
                            _frameBytes = jpeg;
                            _frameWidth = size.Width;
                            _frameHeight = size.Height;
                            _frameGeneration++;
                        }
                        var previous = Interlocked.Exchange(ref _frameSignal, new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously));
                        previous.TrySetResult();
                        var captured = Interlocked.Increment(ref _framesCaptured);
                        try { FrameCaptured?.Invoke(captured); } catch { }
                    }
                }
            }
            catch (Exception ex)
            {
                Interlocked.Increment(ref _captureErrorCount);
                captureError = ex.GetType().Name + ": " + ex.Message;
            }

            if (captureError != null)
            {
                Volatile.Write(ref _lastCaptureError, captureError);
                _streamErrorMessage = captureError;
                if (Interlocked.Exchange(ref _streamError, 1) == 0)
                    BroadcastStreamStatus(false, captureError);
            }

            var elapsed = Stopwatch.GetElapsedTime(started);
            var delay = interval - elapsed;
            if (delay > TimeSpan.Zero)
            {
                try { await Task.Delay(delay, ct).ConfigureAwait(false); }
                catch (OperationCanceledException) { break; }
            }
        }
    }

    private async Task WatchdogLoopAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try { await Task.Delay(_options.HeartbeatCheckInterval, ct).ConfigureAwait(false); }
            catch (OperationCanceledException) { break; }

            long now = Environment.TickCount64;
            long timeoutMs = (long)_options.HeartbeatTimeout.TotalMilliseconds;
            foreach (var c in SnapshotClients())
            {
                if (Volatile.Read(ref c.CloseRequested) != 0) continue;
                if (now - Volatile.Read(ref c.LastMessageTick) < timeoutMs) continue;
                _ = CloseConnectionAsync(c, (WebSocketCloseStatus)WsCloseHeartbeat, "Heartbeat timeout");
            }
        }
    }

    // ------------------------------------------------------------------ helpers

    /// <summary>Pushes the screen-capture health state to every session socket (sent on changes and on connect).</summary>
    private void BroadcastStreamStatus(bool ok, string? message)
    {
        var bytes = JsonSerializer.SerializeToUtf8Bytes(new { type = "stream", ok, message }, JsonOpts);
        foreach (var c in SnapshotClients())
        {
            _ = SendAsync(c, bytes, WebSocketMessageType.Text, CancellationToken.None);
        }
    }

    private void RecordError(Exception ex)
    {
        Volatile.Write(ref _lastErrorText, ex.GetType().Name + ": " + ex.Message);
        Interlocked.Increment(ref _errorCount);
    }

    private string? _lastErrorText;
    private long _errorCount;
    public string? LastError => Volatile.Read(ref _lastErrorText);
    public long ErrorCount => Interlocked.Read(ref _errorCount);

    private static IEnumerable<string> GetLanAddresses(AddressFamily family)
    {
        var candidates = new List<(string Address, int Priority)>();
        foreach (var nic in NetworkInterface.GetAllNetworkInterfaces())
        {
            try
            {
                if (nic.OperationalStatus != OperationalStatus.Up) continue;
                if (nic.NetworkInterfaceType is NetworkInterfaceType.Loopback or NetworkInterfaceType.Tunnel) continue;

                var properties = nic.GetIPProperties();
                bool hasGateway = properties.GatewayAddresses.Any(g =>
                    g.Address.AddressFamily == family
                    && !g.Address.Equals(IPAddress.Any)
                    && !g.Address.Equals(IPAddress.IPv6Any));
                int priority = nic.NetworkInterfaceType switch
                {
                    NetworkInterfaceType.Wireless80211 => 0,
                    NetworkInterfaceType.Ethernet or NetworkInterfaceType.GigabitEthernet or NetworkInterfaceType.FastEthernetT or NetworkInterfaceType.FastEthernetFx => 1,
                    _ => 3,
                };
                if (!hasGateway) priority += 2; // virtual switches / adapters without a default route come later

                foreach (var unicast in properties.UnicastAddresses)
                {
                    var address = unicast.Address;
                    if (address.AddressFamily != family) continue;
                    if (!ServerUrlBuilder.IsUsableLanAddress(address)) continue;
                    candidates.Add((address.ToString(), priority));
                }
            }
            catch
            {
                // Enumeration is best effort: one broken/virtual adapter must not hide the others.
            }
        }
        return candidates
            .OrderBy(c => c.Priority)
            .ThenBy(c => c.Address, StringComparer.OrdinalIgnoreCase)
            .Select(c => c.Address)
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();
    }

    // ------------------------------------------------------------------ audio connection state

    private sealed class AudioSubscriber
    {
        public AudioSubscriber(WebSocket socket)
        {
            Socket = socket;
            Channel = System.Threading.Channels.Channel.CreateBounded<byte[]>(new BoundedChannelOptions(AudioQueueDepth)
            {
                SingleReader = true,
                SingleWriter = false,
                FullMode = BoundedChannelFullMode.DropOldest,
            });
        }

        public WebSocket Socket { get; }
        public Channel<byte[]> Channel { get; }
        public SemaphoreSlim SendLock { get; } = new(1, 1);
    }

    // ------------------------------------------------------------------ connection state

    private sealed class Connection
    {
        private readonly object _h264Gate = new();
        private readonly Queue<H264Packet> _h264Queue = new(H264QueueDepth);
        private TaskCompletionSource _h264Signal = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private int _needsKeyframe = 1;
        private string _activeCodec = "jpeg";

        public Connection(string id, string deviceId, string clientName, string remoteAddress, WebSocket socket, StreamSettings initialStream)
        {
            Id = id;
            DeviceId = deviceId;
            ClientName = clientName;
            RemoteAddress = remoteAddress;
            Socket = socket;
            DesiredStream = initialStream;
            ConnectedAt = DateTimeOffset.UtcNow;
            LastMessageTick = Environment.TickCount64;
        }

        public string Id { get; }
        public string DeviceId { get; }
        public string ClientName { get; }
        public string RemoteAddress { get; }
        public WebSocket Socket { get; }
        public DateTimeOffset ConnectedAt { get; }
        public SemaphoreSlim SendLock { get; } = new(1, 1);
        public TaskCompletionSource Completion { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public StreamSettings DesiredStream;
        public long LastMessageTick;
        public long AckedSeq;
        public TaskCompletionSource AckSignal = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public int CloseRequested;
        public long FramesSent;
        public bool WaitForKeyframe = true;

        public string ActiveCodec => Volatile.Read(ref _activeCodec);
        public bool NeedsKeyframe => Volatile.Read(ref _needsKeyframe) != 0;

        public void SetActiveCodec(string codec)
        {
            Volatile.Write(ref _activeCodec, codec);
            lock (_h264Gate) _h264Queue.Clear();
            if (codec == "h264")
            {
                WaitForKeyframe = true;
                RequestKeyframe();
            }
            WakeH264Waiter();
        }

        public void RequestKeyframe() => Volatile.Write(ref _needsKeyframe, 1);
        public void ClearNeedsKeyframe() => Volatile.Write(ref _needsKeyframe, 0);

        public void EnqueueH264(H264Packet packet)
        {
            TaskCompletionSource prev;
            lock (_h264Gate)
            {
                if (_h264Queue.Count >= H264QueueDepth)
                {
                    // Slow client fell behind: drop queue and jump cleanly to the next IDR keyframe (zero corruption, zero latency spiral).
                    _h264Queue.Clear();
                    if (!packet.IsKeyframe)
                    {
                        WaitForKeyframe = true;
                        RequestKeyframe();
                        return;
                    }
                }
                _h264Queue.Enqueue(packet);
                prev = _h264Signal;
                _h264Signal = new(TaskCreationOptions.RunContinuationsAsynchronously);
            }
            prev.TrySetResult();
        }

        public async Task<H264Packet?> WaitNextH264Async(CancellationToken ct)
        {
            while (!ct.IsCancellationRequested && string.Equals(ActiveCodec, "h264", StringComparison.Ordinal))
            {
                TaskCompletionSource sig;
                lock (_h264Gate)
                {
                    if (_h264Queue.Count > 0) return _h264Queue.Dequeue();
                    sig = _h264Signal;
                }
                await sig.Task.WaitAsync(ct).ConfigureAwait(false);
            }
            return null;
        }

        public void WakeH264Waiter()
        {
            TaskCompletionSource prev;
            lock (_h264Gate)
            {
                prev = _h264Signal;
                _h264Signal = new(TaskCreationOptions.RunContinuationsAsynchronously);
            }
            prev.TrySetResult();
        }

        public void Abort()
        {
            try { Socket.Abort(); } catch { }
        }

        /// <summary>Sends a close frame if the socket still allows it. Never throws.</summary>
        public async Task SendCloseAsync(WebSocketCloseStatus status, string description)
        {
            bool acquired = false;
            try
            {
                await SendLock.WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false);
                acquired = true;
                if (Socket.State is WebSocketState.Open or WebSocketState.CloseReceived)
                {
                    await Socket.CloseOutputAsync(status, description, CancellationToken.None)
                        .WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false);
                }
            }
            catch { /* best effort */ }
            finally
            {
                if (acquired) SendLock.Release();
            }
        }
    }
}
