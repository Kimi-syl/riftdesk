using System.Diagnostics;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.Runtime.InteropServices;
using QRCoder;
using RiftDesk.Core.Input;
using RiftDesk.Core.Server;

namespace RiftDesk.Host;

/// <summary>
/// The RiftDesk control panel: one dark, fixed-size window with the pairing PIN, primary/Tailscale URL, QR code,
/// connected devices, the remote-input switch and stream settings. Headless mode never constructs this form.
/// </summary>
internal sealed class MainForm : Form
{
    // Design layout at 96 DPI = 560 x 932 logical units. Everything is multiplied by _scale (DeviceDpi / 96) so
    // the panel keeps the same proportions and readability at 125 %, 150 %, 200 % and higher Windows scaling.
    private const int W = 560, H = 932;
    private static readonly Rectangle CardDevices = new(22, 80, 516, 168);
    private static readonly Rectangle CardConnect = new(22, 260, 516, 252);
    private static readonly Rectangle CardTailscale = new(22, 524, 516, 112);
    private static readonly Rectangle CardControls = new(22, 648, 516, 196);

    private static readonly Rectangle RectCopy = new(436, 296, 84, 40);
    private static readonly Rectangle RectNewPin = new(40, 450, 124, 34);
    private static readonly Rectangle RectDevices = new(248, 200, 124, 34);
    private static readonly Rectangle RectDisconnect = new(380, 200, 140, 34);
    private static readonly Rectangle RectApply = new(436, 766, 84, 32);
    private static readonly Rectangle RectDisplay = new(296, 766, 132, 32);
    private static readonly Rectangle RectOpen = new(22, 860, 156, 36);
    private static readonly Rectangle RectQuit = new(442, 860, 96, 36);
    private static readonly Rectangle RectTailscale = new(342, 554, 174, 34);
    private static readonly Rectangle RectToggleInput = new(474, 672, 46, 26);
    private static readonly Rectangle RectToggleAudio = new(474, 704, 46, 26);
    private static readonly Rectangle RectFps = new(72, 772, 46, 24);
    private static readonly Rectangle RectQuality = new(184, 772, 46, 24);
    private static readonly Rectangle RectQr = new(396, 348, 124, 124);

    private float _scale = 1f;

    private readonly HostArgs _args;
    private readonly RiftDeskOptions _baseOptions;
    private readonly IReadOnlyList<DisplayInfo> _displays;
    private int _displayIndex;

    private RiftDeskServer? _server;
    private string? _lastError;
    private bool _closing;
    private bool _stopInProgress;
    private bool _restarting;
    private bool _suppressToggle;
    private bool _suppressAudioToggle;
    private bool _exitRequested;
    private bool _trayHintShown;
    private DateTime _copyResetAt;
    private string _qrUrl = string.Empty;
    private NotifyIcon _tray = null!;
    private ContextMenuStrip _trayMenu = null!;
    private ToolStripMenuItem _trayStartup = null!;
    private ToolStripMenuItem _trayClipboard = null!;
    private LogSink? _log;
    private string? _loggedCaptureError;
    private int _loggedClientCount = -1;

    private readonly System.Windows.Forms.Timer _timer = new() { Interval = 250 };

    private RDButton _btnCopy = null!;
    private RDButton _btnNewPin = null!;
    private RDButton _btnDisconnect = null!;
    private RDButton _btnDevices = null!;
    private RDButton _btnApply = null!;
    private RDButton _btnDisplay = null!;
    private RDButton _btnOpen = null!;
    private RDButton _btnQuit = null!;
    private RDButton _btnTailscale = null!;
    private RDToggle _toggle = null!;
    private RDToggle _toggleAudio = null!;
    private NumericUpDown _numFps = null!;
    private NumericUpDown _numQuality = null!;
    private QrView _qr = null!;

    public MainForm(HostArgs args)
    {
        _args = args;
        _baseOptions = args.ToOptions();
        _displays = DisplayInfo.GetAll();
        _displayIndex = _displays.Count == 0 ? 0 : Math.Clamp(_baseOptions.DisplayIndex, 0, _displays.Count - 1);
        _scale = DetectScale(W, H);
        try
        {
            var logFile = !string.IsNullOrWhiteSpace(args.LogFile) ? args.LogFile : Path.Combine(_baseOptions.DataDirectory, "host.log");
            _log = new LogSink(logFile, console: false);
        }
        catch
        {
            _log = null;
        }
        _log?.Line($"UI starting: RiftDesk {RiftDeskOptions.ProductVersion} - DPI scale {_scale:0.##} - data {_baseOptions.DataDirectory}");

        Text = "RiftDesk";
        FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false;
        MinimizeBox = true;
        StartPosition = FormStartPosition.CenterScreen;
        ClientSize = new Size(S(W), S(H));
        BackColor = Theme.Bg;
        ForeColor = Theme.Text;
        AutoScaleMode = AutoScaleMode.None;
        Font = Theme.Body;
        DoubleBuffered = true;
        SetStyle(ControlStyles.OptimizedDoubleBuffer | ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.ResizeRedraw, true);
        KeyPreview = true;
        try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { /* default icon */ }

        BuildControls();
        BuildTray();
        _timer.Tick += (_, _) => UpdateUi();
    }

    // ---------------------------------------------------------------- DPI scaling helpers

    /// <summary>
    /// Layout scale = Windows DPI scale, capped so the whole window still fits inside the primary working area
    /// (at 200 % DPI on a 2360x1552 display the full 932-unit design would otherwise be taller than the screen).
    /// </summary>
    private static float DetectScale(int designWidth, int designHeight, float? dpiScaleOverride = null)
    {
        float dpiScale = dpiScaleOverride ?? 1f;
        if (dpiScaleOverride == null)
        {
            try
            {
                using var g = Graphics.FromHwnd(IntPtr.Zero);
                dpiScale = g.DpiX / 96f;
            }
            catch
            {
                dpiScale = 1f;
            }
        }
        dpiScale = Math.Clamp(dpiScale, 1f, 4f);
        try
        {
            var area = Screen.PrimaryScreen?.WorkingArea;
            if (area is { Width: > 0, Height: > 0 })
            {
                // Reserve room for the title bar and window borders.
                float fitW = (area.Value.Width - 24f) / (designWidth + 16f);
                float fitH = (area.Value.Height - 24f) / (designHeight + 56f);
                float fit = MathF.Min(fitW, fitH);
                if (fit > 0f) dpiScale = MathF.Min(dpiScale, fit);
            }
        }
        catch { /* keep DPI scale */ }
        return Math.Clamp(dpiScale, 0.5f, 4f);
    }

    private int S(int v) => (int)MathF.Round(v * _scale, MidpointRounding.AwayFromZero);
    private Point P(int x, int y) => new(S(x), S(y));
    private Rectangle R(int x, int y, int w, int h) => new(S(x), S(y), S(w), S(h));
    private Rectangle R(Rectangle logical) => R(logical.X, logical.Y, logical.Width, logical.Height);

    protected override void OnDpiChanged(DpiChangedEventArgs e)
    {
        base.OnDpiChanged(e);
        _scale = DetectScale(W, H, e.DeviceDpiNew / 96f);
        try { Bounds = e.SuggestedRectangle; } catch { /* keep bounds */ }
        ApplyLayout();
        Invalidate(true);
    }

    private string PrimaryUrl
    {
        get
        {
            var s = _server;
            if (s == null) return string.Empty;
            var ts = s.Tailscale.Status;
            if (ts.Enabled && ts.IsRunning && !string.IsNullOrWhiteSpace(ts.Url)) return ts.Url;
            return s.PrimaryUrl;
        }
    }

    private void BuildControls()
    {
        _btnCopy = AddButton("Copy", ButtonStyle.Secondary, "\uE8C8", RectCopy, () => CopyUrl());
        _btnNewPin = AddButton("New PIN", ButtonStyle.Secondary, "\uE72C", RectNewPin, NewPin);
        _btnDevices = AddButton("Paired (0)", ButtonStyle.Secondary, "\uE77B", RectDevices, OpenDevicesDialog);
        _btnDisconnect = AddButton("Disconnect all", ButtonStyle.Danger, "\uE8CD", RectDisconnect, () => _ = DisconnectAllAsync());
        _btnApply = AddButton("Apply", ButtonStyle.Secondary, "\uE73E", RectApply, () => _ = ApplyAsync());
        _btnDisplay = AddButton(DisplayLabel(), ButtonStyle.Secondary, string.Empty, RectDisplay, CycleDisplay);
        _btnDisplay.Font = Theme.Small;
        _btnOpen = AddButton("Open web client", ButtonStyle.Primary, "\uE774", RectOpen, OpenWebClient);
        _btnOpen.Backdrop = Theme.Bg;
        _btnQuit = AddButton("Quit", ButtonStyle.Danger, "\uE7E8", RectQuit, ExitFromTray);
        _btnQuit.Backdrop = Theme.Bg;
        _btnTailscale = AddButton("Retry Tailscale", ButtonStyle.Secondary, "\uE72C", RectTailscale, () => _ = RetryTailscaleAsync());

        _toggle = new RDToggle { Enabled = false };
        _toggle.CheckedChanged += (_, _) => OnToggleChanged();
        Controls.Add(_toggle);

        _toggleAudio = new RDToggle { Enabled = false };
        _toggleAudio.CheckedChanged += (_, _) => OnAudioToggleChanged();
        Controls.Add(_toggleAudio);

        _numFps = AddNumeric(RiftDeskOptions.MinFps, RiftDeskOptions.MaxFps, _baseOptions.Fps, RectFps);
        _numQuality = AddNumeric(20, 95, _baseOptions.JpegQuality, RectQuality);

        _qr = new QrView();
        Controls.Add(_qr);

        ApplyLayout();
        SetButtonsEnabled(false);
    }

    /// <summary>Positions every child control from the 96-DPI design rectangles using the current _scale.</summary>
    private void ApplyLayout()
    {
        if (_btnCopy == null) return;
        _btnCopy.Bounds = R(RectCopy);
        _btnNewPin.Bounds = R(RectNewPin);
        _btnDevices.Bounds = R(RectDevices);
        _btnDisconnect.Bounds = R(RectDisconnect);
        _btnApply.Bounds = R(RectApply);
        _btnDisplay.Bounds = R(RectDisplay);
        _btnOpen.Bounds = R(RectOpen);
        _btnQuit.Bounds = R(RectQuit);
        _btnTailscale.Bounds = R(RectTailscale);
        _toggle.Bounds = R(RectToggleInput);
        _toggleAudio.Bounds = R(RectToggleAudio);
        _numFps.Bounds = R(RectFps);
        _numQuality.Bounds = R(RectQuality);
        _qr.Bounds = R(RectQr);

        // Scale fonts explicitly so they stay proportional to the layout even when _scale is capped to fit the screen.
        Font = UiFonts.Get(Theme.Body, _scale);
        var buttonFont = UiFonts.Get(Theme.Button, _scale);
        _btnCopy.Font = buttonFont;
        _btnNewPin.Font = buttonFont;
        _btnDevices.Font = buttonFont;
        _btnDisconnect.Font = buttonFont;
        _btnApply.Font = buttonFont;
        _btnOpen.Font = buttonFont;
        _btnQuit.Font = buttonFont;
        _btnTailscale.Font = buttonFont;
        _btnDisplay.Font = UiFonts.Get(Theme.Small, _scale);
        _numFps.Font = UiFonts.Get(Theme.Small, _scale);
        _numQuality.Font = UiFonts.Get(Theme.Small, _scale);
    }

    private RDButton AddButton(string text, ButtonStyle style, string icon, Rectangle logicalBounds, Action onClick)
    {
        var b = new RDButton { Text = text, Style = style, Icon = icon, Bounds = R(logicalBounds) };
        b.Click += (_, _) => onClick();
        Controls.Add(b);
        return b;
    }

    private NumericUpDown AddNumeric(int min, int max, int value, Rectangle logicalBounds)
    {
        var n = new NumericUpDown
        {
            Minimum = min,
            Maximum = max,
            Value = Math.Clamp(value, min, max),
            Bounds = R(logicalBounds),
            BorderStyle = BorderStyle.None,
            BackColor = Theme.Surface2,
            ForeColor = Theme.Text,
            Font = Theme.Small,
            TextAlign = HorizontalAlignment.Center,
            TabStop = false,
        };
        try { n.AutoSize = false; } catch { /* keep default sizing */ }
        Controls.Add(n);
        return n;
    }

    private void SetButtonsEnabled(bool enabled)
    {
        _btnCopy.Enabled = enabled;
        _btnNewPin.Enabled = enabled;
        _btnDisconnect.Enabled = enabled;
        _btnDevices.Enabled = enabled;
        _btnApply.Enabled = enabled;
        _btnOpen.Enabled = enabled;
        _btnTailscale.Enabled = enabled;
        _toggleAudio.Enabled = enabled;
        _btnDisplay.Enabled = enabled && _displays.Count > 1;
    }

    // ---------------------------------------------------------------- lifecycle

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        try
        {
            int dark = 1;
            DwmSetWindowAttribute(Handle, 20, ref dark, sizeof(int));
            int caption = 0x00120B07; // COLORREF 0x00BBGGRR = #070b12
            DwmSetWindowAttribute(Handle, 35, ref caption, sizeof(int));
            int text = 0x00FBF6F2; // #f2f6fb
            DwmSetWindowAttribute(Handle, 36, ref text, sizeof(int));
            int border = 0x0036281E; // #1e2836
            DwmSetWindowAttribute(Handle, 34, ref border, sizeof(int));
        }
        catch { /* older Windows: default title bar */ }
    }

    protected override async void OnShown(EventArgs e)
    {
        base.OnShown(e);
        _timer.Start();
        await StartServerAsync(_baseOptions);
    }

    protected override async void OnFormClosing(FormClosingEventArgs e)
    {
        // The window's close button minimizes to the tray so the host keeps serving; Quit / tray Exit really exits.
        if (!_exitRequested && !_closing && e.CloseReason == CloseReason.UserClosing && _server != null)
        {
            e.Cancel = true;
            base.OnFormClosing(e);
            Hide();
            if (!_trayHintShown)
            {
                _trayHintShown = true;
                try
                {
                    _tray.ShowBalloonTip(2500, "RiftDesk is still running",
                        "The host keeps sharing in the system tray. Right-click the tray icon to exit.", ToolTipIcon.Info);
                }
                catch { /* notifications disabled */ }
            }
            return;
        }

        if (_closing || _server == null)
        {
            base.OnFormClosing(e);
            if (_server != null)
            {
                try { _server.StopAsync().Wait(TimeSpan.FromSeconds(2)); } catch { /* ignore */ }
            }
            return;
        }

        // First pass: cancel the close, release all held input and stop the host, then close for real.
        e.Cancel = true;
        base.OnFormClosing(e);
        if (_stopInProgress) return;
        _stopInProgress = true;
        _timer.Stop();
        try { await _server.StopAsync(); } catch { /* ignore */ }
        _log?.Line("host stopped");
        _closing = true;
        Close();
    }

    protected override void OnFormClosed(FormClosedEventArgs e)
    {
        _timer.Stop();
        _timer.Dispose();
        try { _tray.Visible = false; _tray.Dispose(); } catch { /* ignore */ }
        try { _trayMenu.Dispose(); } catch { /* ignore */ }
        try { _log?.Line("UI closing"); _log?.Dispose(); } catch { /* ignore */ }
        _log = null;
        var s = _server;
        _server = null;
        if (s != null)
        {
            try { s.DisposeAsync().AsTask().Wait(TimeSpan.FromSeconds(2)); } catch { /* ignore */ }
        }
        base.OnFormClosed(e);
    }

    private async Task StartServerAsync(RiftDeskOptions options)
    {
        try
        {
            var server = await RiftDeskServer.StartAsync(options);
            if (IsDisposed)
            {
                try { await server.DisposeAsync(); } catch { /* ignore */ }
                return;
            }
            _log?.Line($"host listening on {server.LocalUrl}" +
                       (server.LanUrls.Count > 0 ? " (LAN: " + string.Join(", ", server.LanUrls) + ")" : string.Empty) +
                       $" · display {server.Screen.DisplaySize.Width}x{server.Screen.DisplaySize.Height} · fps {options.Fps} · quality {options.JpegQuality}");
            AttachServer(server);
        }
        catch (Exception ex)
        {
            _lastError = ex.Message;
            _log?.Error("host failed to start: " + ex.Message);
            UpdateUi();
        }
    }

    private void AttachServer(RiftDeskServer server)
    {
        _server = server;
        _lastError = null;
        server.ClientsChanged += OnServerChanged;
        server.PairingChanged += OnServerChanged;
        server.InputEnabledChanged += OnInputEnabledChanged;
        server.AudioChanged += OnServerChanged;
        server.Tailscale.Changed += OnServerChanged;
        UpdateQr();
        UpdateUi();
    }

    private void OnServerChanged()
    {
        if (IsDisposed || !IsHandleCreated) return;
        try { BeginInvoke(new Action(UpdateUi)); } catch { /* form closing */ }
    }

    private void OnInputEnabledChanged(bool enabled)
    {
        if (IsDisposed || !IsHandleCreated) return;
        try { BeginInvoke(new Action(UpdateUi)); } catch { /* form closing */ }
    }

    // ---------------------------------------------------------------- actions

    private void CopyUrl()
    {
        var url = PrimaryUrl;
        if (url.Length == 0) return;
        try
        {
            Clipboard.SetText(url);
            _btnCopy.Text = "Copied";
            _btnCopy.Icon = "\uE73E";
            _copyResetAt = DateTime.UtcNow.AddSeconds(1.6);
        }
        catch
        {
            _btnCopy.Text = "Copy failed";
            _copyResetAt = DateTime.UtcNow.AddSeconds(1.6);
        }
        UpdateUi();
    }

    private void NewPin()
    {
        var s = _server;
        if (s == null || s.Pairing.IsFixedPin) return;
        try { s.Pairing.RotatePin(); } catch { /* ignore */ }
        UpdateUi();
    }

    private async Task DisconnectAllAsync()
    {
        var s = _server;
        if (s == null) return;
        try { await s.DisconnectAllAsync(); } catch { /* ignore */ }
        UpdateUi();
    }

    private void OnToggleChanged()
    {
        if (_suppressToggle) return;
        var s = _server;
        if (s == null) return;
        s.SetInputEnabled(_toggle.Checked);
        UpdateUi();
    }

    private void OnAudioToggleChanged()
    {
        if (_suppressAudioToggle) return;
        var s = _server;
        if (s == null) return;
        s.SetAudioEnabled(_toggleAudio.Checked);
        UpdateUi();
    }

    private void CycleDisplay()
    {
        if (_displays.Count <= 1) return;
        _displayIndex = (_displayIndex + 1) % _displays.Count;
        _btnDisplay.Text = DisplayLabel();
        _btnDisplay.Invalidate();
    }

    private string DisplayLabel()
    {
        if (_displays.Count == 0) return "No displays";
        var d = _displays[_displayIndex];
        return $"Display {d.Index + 1} · {d.Bounds.Width}×{d.Bounds.Height}";
    }

    private async Task ApplyAsync()
    {
        if (_server == null || _restarting) return;
        _restarting = true;
        UpdateUi();
        try
        {
            var options = _args.ToOptions();
            options.Fps = (int)_numFps.Value;
            options.JpegQuality = (int)_numQuality.Value;
            options.DisplayIndex = _displays.Count > 0 ? _displays[_displayIndex].Index : options.DisplayIndex;
            options.InputEnabled = _toggle.Checked;

            var old = _server;
            _server = null;
            await old.StopAsync();
            await old.DisposeAsync();
            var next = await RiftDeskServer.StartAsync(options);
            if (IsDisposed)
            {
                try { await next.DisposeAsync(); } catch { /* ignore */ }
                return;
            }
            AttachServer(next);
        }
        catch (Exception ex)
        {
            _lastError = ex.Message;
        }
        finally
        {
            _restarting = false;
            UpdateUi();
        }
    }

    private void OpenWebClient()
    {
        var url = PrimaryUrl;
        if (url.Length == 0) return;
        try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch { /* ignore */ }
    }

    private async Task RetryTailscaleAsync()
    {
        var s = _server;
        if (s == null || _restarting) return;
        _btnTailscale.Enabled = false;
        try { await s.Tailscale.RefreshAsync(); } catch { /* status carries the failure */ }
        if (!IsDisposed)
        {
            UpdateQr();
            UpdateUi();
        }
    }

    // ---------------------------------------------------------------- tray & paired devices

    private void BuildTray()
    {
        _trayMenu = new ContextMenuStrip();
        _trayMenu.Items.Add("Open RiftDesk", null, (_, _) => RestoreFromTray());
        _trayMenu.Items.Add(new ToolStripSeparator());
        _trayMenu.Items.Add("Copy link", null, (_, _) => CopyUrl());
        _trayMenu.Items.Add("New PIN", null, (_, _) => NewPin());
        _trayMenu.Items.Add("Disconnect all", null, (_, _) => _ = DisconnectAllAsync());
        _trayMenu.Items.Add("Paired devices\u2026", null, (_, _) => { RestoreFromTray(); OpenDevicesDialog(); });
        _trayClipboard = new ToolStripMenuItem("Allow clipboard exchange");
        _trayClipboard.Click += (_, _) =>
        {
            _trayClipboard.Checked = !_trayClipboard.Checked;
            _server?.SetClipboardEnabled(_trayClipboard.Checked);
        };
        _trayMenu.Items.Add(_trayClipboard);
        _trayMenu.Items.Add(new ToolStripSeparator());
        _trayStartup = new ToolStripMenuItem("Start with Windows");
        _trayStartup.Click += (_, _) => ToggleStartWithWindows();
        _trayMenu.Items.Add(_trayStartup);
        _trayMenu.Items.Add(new ToolStripSeparator());
        _trayMenu.Items.Add("Exit RiftDesk", null, (_, _) => ExitFromTray());
        _trayMenu.Opening += (_, _) =>
        {
            _trayStartup.Checked = IsStartWithWindowsEnabled();
            _trayClipboard.Checked = _server?.ClipboardEnabled ?? false;
            var ready = _server != null && !_restarting;
            foreach (ToolStripItem item in _trayMenu.Items)
            {
                if (item is not ToolStripMenuItem mi) continue;
                if (mi.Text is "Open RiftDesk" or "Exit RiftDesk") { mi.Enabled = true; continue; }
                mi.Enabled = ready;
            }
        };

        _tray = new NotifyIcon
        {
            Icon = Icon ?? SystemIcons.Application,
            Text = "RiftDesk",
            ContextMenuStrip = _trayMenu,
            Visible = true,
        };
        _tray.DoubleClick += (_, _) => RestoreFromTray();
    }

    private void RestoreFromTray()
    {
        try
        {
            if (!Visible) Show();
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Activate();
            BringToFront();
        }
        catch { /* ignore */ }
    }

    private void ExitFromTray()
    {
        _exitRequested = true;
        Close();
    }

    private void OpenDevicesDialog()
    {
        var s = _server;
        if (s == null) return;
        using var dlg = new PairedDevicesForm(s);
        dlg.ShowDialog(this);
        UpdateUi();
    }

    private const string RunKeyPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private const string RunValueName = "RiftDesk";

    private static bool IsStartWithWindowsEnabled()
    {
        try
        {
            using var key = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(RunKeyPath);
            return key?.GetValue(RunValueName) is string value && value.Length > 0;
        }
        catch { return false; }
    }

    private void ToggleStartWithWindows()
    {
        try
        {
            using var key = Microsoft.Win32.Registry.CurrentUser.CreateSubKey(RunKeyPath);
            if (IsStartWithWindowsEnabled())
            {
                key.DeleteValue(RunValueName, throwOnMissingValue: false);
            }
            else
            {
                var exe = Environment.ProcessPath ?? Application.ExecutablePath;
                key.SetValue(RunValueName, "\"" + exe + "\"", Microsoft.Win32.RegistryValueKind.String);
            }
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, "Could not update the Windows startup setting:\n\n" + ex.Message, "RiftDesk", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
    }

    private void UpdateQr()
    {
        var url = PrimaryUrl;
        if (url.Length == 0 || url == _qrUrl) return;
        try
        {
            using var generator = new QRCodeGenerator();
            using var data = generator.CreateQrCode(url, QRCodeGenerator.ECCLevel.M);
            using var png = new PngByteQRCode(data);
            var bytes = png.GetGraphic(4);
            using var ms = new MemoryStream(bytes);
            using var decoded = new Bitmap(ms);
            _qr.SetBitmap(new Bitmap(decoded));
            _qrUrl = url;
        }
        catch
        {
            _qr.SetBitmap(null);
            _qrUrl = string.Empty;
        }
    }

    private void UpdateUi()
    {
        if (IsDisposed) return;
        var s = _server;
        bool ready = s != null && !_restarting;
        SetButtonsEnabled(ready);
        _toggle.Enabled = ready;
        _numFps.Enabled = ready;
        _numQuality.Enabled = ready;
        if (s != null)
        {
            var on = s.InputEnabled;
            if (_toggle.Checked != on)
            {
                _suppressToggle = true;
                _toggle.Checked = on;
                _suppressToggle = false;
            }
            var audioOn = s.AudioEnabled;
            if (_toggleAudio.Checked != audioOn)
            {
                _suppressAudioToggle = true;
                _toggleAudio.Checked = audioOn;
                _suppressAudioToggle = false;
            }
            _btnNewPin.Enabled = ready && !s.Pairing.IsFixedPin;
            _btnCopy.Enabled = ready && PrimaryUrl.Length > 0;
            _btnDisconnect.Enabled = ready && s.Clients.Count > 0;
            _btnDevices.Enabled = ready;
            var pairedLabel = "Paired (" + s.Pairing.DeviceCount.ToString(System.Globalization.CultureInfo.InvariantCulture) + ")";
            if (_btnDevices.Text != pairedLabel)
            {
                _btnDevices.Text = pairedLabel;
                _btnDevices.Invalidate();
            }
        }
        try
        {
            var trayText = s == null
                ? "RiftDesk \u2014 starting\u2026"
                : $"RiftDesk \u2014 {s.Clients.Count} connected \u00b7 {s.Pairing.DeviceCount} paired";
            if (trayText.Length > 63) trayText = trayText[..63];
            if (_tray != null && _tray.Text != trayText) _tray.Text = trayText;
        }
        catch { /* tray unavailable */ }

        // Lightweight diagnostics in <data-dir>\host.log (or --log-file): connect/disconnect and capture health.
        if (s != null)
        {
            if (s.Clients.Count != _loggedClientCount)
            {
                _loggedClientCount = s.Clients.Count;
                var names = s.Clients.Count > 0 ? " (" + string.Join(", ", s.Clients.Select(c => c.ClientName)) + ")" : string.Empty;
                _log?.Line($"clients: {s.Clients.Count} connected{names}");
            }
            var captureError = s.LastCaptureError;
            if (!string.Equals(captureError, _loggedCaptureError, StringComparison.Ordinal))
            {
                _loggedCaptureError = captureError;
                if (captureError != null)
                {
                    _log?.Error("screen capture failed: " + captureError);
                    _log?.Line($"display: {s.Screen.DisplaySize.Width}x{s.Screen.DisplaySize.Height} · frames captured {s.FramesCaptured}");
                }
                else
                {
                    _log?.Line("screen capture recovered");
                }
            }
        }
        if (_copyResetAt != default && DateTime.UtcNow >= _copyResetAt)
        {
            _copyResetAt = default;
            _btnCopy.Text = "Copy";
            _btnCopy.Icon = "\uE8C8";
            _btnCopy.Invalidate();
        }
        UpdateQr();
        Invalidate();
    }

    // ---------------------------------------------------------------- painting

    protected override void OnPaint(PaintEventArgs e)
    {
        base.OnPaint(e);
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.PixelOffsetMode = PixelOffsetMode.HighQuality;
        g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;

        var previousScale = Draw.Scale;
        Draw.Scale = _scale;
        try
        {
            PaintBackdrop(g);
            PaintHeader(g);
            PaintDevices(g);
            PaintConnect(g);
            PaintTailscale(g);
            PaintControls(g);
            PaintFooter(g);
        }
        finally
        {
            Draw.Scale = previousScale;
        }
    }

    private void PaintTailscale(Graphics g)
    {
        Draw.FillRound(g, CardTailscale, 16f, Theme.Surface);
        Draw.StrokeRound(g, new RectangleF(CardTailscale.X + 0.5f, CardTailscale.Y + 0.5f, CardTailscale.Width - 1f, CardTailscale.Height - 1f), 16f, Theme.Border);
        Draw.Text(g, "TAILSCALE", Theme.Caps, Theme.Muted, 40, 539);

        var s = _server;
        var ts = s?.Tailscale.Status;
        string title;
        string detail;
        Color titleColor;
        if (ts == null || ts.State == RiftDesk.Core.Tailscale.TailscaleState.Disabled)
        {
            title = "Disabled";
            titleColor = Theme.Dim;
            detail = "Start with Tailscale integration enabled, or use --tailscale in headless mode.";
        }
        else if (ts.IsRunning)
        {
            title = "Connected · " + (ts.DnsName ?? ts.HostName ?? "tailnet");
            titleColor = Theme.Lime;
            detail = !string.IsNullOrWhiteSpace(ts.Url) ? ts.Url : (ts.DirectUrl ?? string.Empty);
        }
        else if (ts.State == RiftDesk.Core.Tailscale.TailscaleState.NotInstalled)
        {
            title = "Tailscale not installed";
            titleColor = Theme.Amber;
            detail = ts.Error ?? "Install Tailscale for Windows, then click Retry Tailscale.";
        }
        else if (ts.State == RiftDesk.Core.Tailscale.TailscaleState.NotConnected)
        {
            title = "Tailscale not connected";
            titleColor = Theme.Amber;
            detail = ts.Error ?? "Sign in and connect Tailscale, then click Retry Tailscale.";
        }
        else
        {
            title = "Tailscale needs attention";
            titleColor = Theme.Pink;
            detail = ts.Error ?? "Check Tailscale Serve and click Retry Tailscale.";
        }

        Draw.TextIn(g, title, Theme.BodyBold, titleColor, new Rectangle(40, 557, 292, 26),
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis);
        Draw.TextIn(g, detail, Theme.Small, Theme.Muted, new Rectangle(40, 592, 476, 26),
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis);
    }

    private void PaintBackdrop(Graphics g)
    {
        float s = _scale;
        using (var b = new SolidBrush(Theme.Bg)) g.FillRectangle(b, 0, 0, W * s, H * s);
        // Soft lime glow behind the header, faint cyan glow bottom-right.
        using (var path = new GraphicsPath())
        {
            path.AddEllipse(-200 * s, -220 * s, 620 * s, 560 * s);
            using var pgb = new PathGradientBrush(path)
            {
                CenterColor = Color.FromArgb(34, 0xc8, 0xff, 0x4d),
                SurroundColors = new[] { Color.FromArgb(0, 0xc8, 0xff, 0x4d) },
                CenterPoint = new PointF(90 * s, 40 * s),
            };
            g.FillPath(pgb, path);
        }
        using (var path = new GraphicsPath())
        {
            path.AddEllipse(300 * s, 420 * s, 520 * s, 520 * s);
            using var pgb = new PathGradientBrush(path)
            {
                CenterColor = Color.FromArgb(16, 0x5c, 0xe1, 0xe6),
                SurroundColors = new[] { Color.FromArgb(0, 0x5c, 0xe1, 0xe6) },
                CenterPoint = new PointF(540 * s, 700 * s),
            };
            g.FillPath(pgb, path);
        }
    }

    private void PaintHeader(Graphics g)
    {
        // Logo tile
        Draw.FillRound(g, new RectangleF(22, 16, 44, 44), 13f, Theme.Lime);
        Draw.TextIn(g, "\uE7F4", Theme.IconLarge, Theme.Dark, new Rectangle(22, 16, 44, 44),
            TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter);

        Draw.Text(g, "RiftDesk", Theme.Title, Theme.Text, 78, 9);
        Draw.Text(g, "Remote play for your PC", Theme.Subtitle, Theme.Muted, 78, 43);

        string label;
        Color dot, bg, fg;
        if (_server == null && _lastError == null)
        {
            label = "STARTING"; dot = Theme.Amber; bg = Theme.AmberDim; fg = Theme.Amber;
        }
        else if (_server == null)
        {
            label = "OFFLINE"; dot = Theme.Pink; bg = Theme.PinkDim; fg = Theme.Pink;
        }
        else
        {
            label = "LIVE"; dot = Theme.Lime; bg = Theme.LimeDim; fg = Theme.Lime;
        }
        int tw = Draw.MeasureW(g, label, Theme.SmallBold);
        float pillW = 12 + 8 + 6 + tw + 12;
        Draw.Pill(g, W - 22 - pillW, 26, label, dot, bg, fg);
    }

    private void PaintDevices(Graphics g)
    {
        Draw.FillRound(g, CardDevices, 16f, Theme.Surface);
        Draw.StrokeRound(g, new RectangleF(CardDevices.X + 0.5f, CardDevices.Y + 0.5f, CardDevices.Width - 1f, CardDevices.Height - 1f), 16f, Theme.Border);

        Draw.Text(g, "CONNECTED DEVICES", Theme.Caps, Theme.Muted, 40, 95);

        var s = _server;
        int count = s?.Clients.Count ?? 0;
        var chip = new RectangleF(496, 92, 24, 22);
        Draw.FillRound(g, chip, 11f, count > 0 ? Theme.LimeDim : Theme.Surface2);
        Draw.TextIn(g, count.ToString(), Theme.SmallBold, count > 0 ? Theme.Lime : Theme.Muted, Rectangle.Round(chip),
            TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter);

        string status;
        Color statusColor;
        if (s == null && _lastError != null)
        {
            status = "Host failed to start";
            statusColor = Theme.Pink;
        }
        else if (s == null)
        {
            status = "Starting…";
            statusColor = Theme.Muted;
        }
        else if (count == 0)
        {
            status = "Waiting for a device";
            statusColor = Theme.Text;
        }
        else
        {
            status = count == 1 ? "1 device connected" : $"{count} devices connected";
            statusColor = Theme.Text;
        }
        Draw.Text(g, status, Theme.Big, statusColor, 40, 118);

        if (s == null)
        {
            var msg = _lastError ?? "Open the web client or scan the QR code to pair a device.";
            Draw.TextIn(g, msg, Theme.Small, _lastError != null ? Theme.Pink : Theme.Dim, new Rectangle(40, 148, 480, 40),
                TextFormatFlags.Left | TextFormatFlags.Top | TextFormatFlags.WordBreak | TextFormatFlags.EndEllipsis);
            return;
        }

        if (count == 0)
        {
            Draw.TextIn(g, "Open the web client or scan the QR code to pair a device.", Theme.Small, Theme.Dim, new Rectangle(40, 150, 480, 20),
                TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis);
            return;
        }

        var now = DateTimeOffset.Now;
        int rows = Math.Min(count, 2);
        for (int i = 0; i < rows; i++)
        {
            var c = s.Clients[i];
            int y = 146 + i * 24;
            using (var b = new SolidBrush(Theme.Lime)) g.FillEllipse(b, S(40), S(y + 8), S(8), S(8));
            Draw.TextIn(g, c.ClientName, Theme.BodyBold, Theme.Text, new Rectangle(56, y, 250, 24),
                TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis);
            var right = ShortAddress(c.RemoteAddress) + "  ·  " + FormatDuration(now - c.ConnectedAt);
            if (i == rows - 1 && count > rows) right = $"+{count - rows} more  ·  " + right;
            Draw.TextIn(g, right, Theme.Small, Theme.Muted, new Rectangle(306, y, 214, 24),
                TextFormatFlags.Right | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis);
        }
    }

    private void PaintConnect(Graphics g)
    {
        Draw.FillRound(g, CardConnect, 16f, Theme.Surface);
        Draw.StrokeRound(g, new RectangleF(CardConnect.X + 0.5f, CardConnect.Y + 0.5f, CardConnect.Width - 1f, CardConnect.Height - 1f), 16f, Theme.Border);

        Draw.Text(g, "CONNECT A DEVICE", Theme.Caps, Theme.Muted, 40, 275);

        var urlRect = new RectangleF(40, 296, 386, 40);
        Draw.FillRound(g, urlRect, 10f, Theme.Surface2);
        Draw.StrokeRound(g, new RectangleF(40.5f, 296.5f, 385f, 39f), 10f, Theme.Border);
        var url = PrimaryUrl;
        Draw.TextIn(g, url.Length > 0 ? url : "waiting for host…", Theme.Mono, url.Length > 0 ? Theme.Text : Theme.Dim,
            new Rectangle(54, 296, 358, 40), TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis);

        Draw.Text(g, "PAIRING PIN", Theme.Caps, Theme.Muted, 40, 349);

        var s = _server;
        var pin = s?.Pairing.CurrentPin ?? string.Empty;
        bool hasPin = pin.Length == 6;
        for (int i = 0; i < 6; i++)
        {
            var cell = new RectangleF(40 + i * 50, 364, 44, 58);
            Draw.FillRound(g, cell, 10f, Theme.Surface2);
            Draw.StrokeRound(g, new RectangleF(cell.X + 0.5f, cell.Y + 0.5f, cell.Width - 1f, cell.Height - 1f), 10f,
                hasPin ? Color.FromArgb(0x2c, 0x3c, 0x26) : Theme.Border);
            Draw.TextIn(g, hasPin ? pin[i].ToString() : "·", Theme.Pin, hasPin ? Theme.Lime : Theme.Dim,
                new Rectangle((int)cell.X, (int)cell.Y, (int)cell.Width, (int)cell.Height),
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter);
        }

        string countdown;
        if (s == null) countdown = " ";
        else if (s.Pairing.IsFixedPin) countdown = "Fixed PIN (--pin) · never rotates";
        else
        {
            var rem = s.Pairing.PinRemaining;
            countdown = rem <= TimeSpan.Zero
                ? "Refreshing PIN…"
                : "New PIN in " + FormatDuration(rem);
        }
        Draw.Text(g, countdown, Theme.Small, Theme.Muted, 40, 429);

        Draw.Text(g, "Type this PIN on the device", Theme.Small, Theme.Dim, 178, 459);
        Draw.TextIn(g, "Scan to open", Theme.Small, Theme.Muted, new Rectangle(396, 478, 124, 16),
            TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter);
    }

    private void PaintControls(Graphics g)
    {
        Draw.FillRound(g, CardControls, 16f, Theme.Surface);
        Draw.StrokeRound(g, new RectangleF(CardControls.X + 0.5f, CardControls.Y + 0.5f, CardControls.Width - 1f, CardControls.Height - 1f), 16f, Theme.Border);

        Draw.Text(g, "CONTROLS", Theme.Caps, Theme.Muted, 40, 660);
        Draw.Text(g, "Allow remote keyboard & mouse", Theme.Body, Theme.Text, 40, 677);
        Draw.Text(g, "When off, every held key and button is released immediately.", Theme.Small, Theme.Dim, 40, 694);

        var s = _server;
        Draw.Text(g, "Share system audio", Theme.Body, Theme.Text, 40, 708);
        string audioLine;
        Color audioColor;
        if (s == null)
        {
            audioLine = "Streams PC sound to paired devices when they turn sound on.";
            audioColor = Theme.Dim;
        }
        else if (!s.AudioEnabled)
        {
            audioLine = "Off: devices cannot hear PC sound.";
            audioColor = Theme.Dim;
        }
        else if (s.LastAudioError != null && !s.AudioCapturing)
        {
            audioLine = s.LastAudioError;
            audioColor = Theme.Pink;
        }
        else if (s.AudioCapturing)
        {
            audioLine = $"Live · {s.AudioListenerCount} listener{(s.AudioListenerCount == 1 ? string.Empty : "s")} · {s.AudioSampleRate / 1000.0:0.#} kHz stereo";
            audioColor = Theme.Lime;
        }
        else
        {
            audioLine = "Ready · WASAPI loopback starts when a device turns sound on.";
            audioColor = Theme.Dim;
        }
        Draw.TextIn(g, audioLine, Theme.Small, audioColor, new Rectangle(40, 728, 482, 18),
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis);

        Draw.Divider(g, 40, 520, 756);

        Draw.Text(g, "FPS", Theme.Small, Theme.Muted, 40, 777);
        Draw.Text(g, "Quality", Theme.Small, Theme.Muted, 132, 777);
        Draw.Text(g, "Display", Theme.Small, Theme.Muted, 244, 777);

        // Numeric wells (the NumericUpDown controls sit inside these rounded wells).
        Draw.FillRound(g, new RectangleF(68, 768, 54, 32), 9f, Theme.Surface2);
        Draw.StrokeRound(g, new RectangleF(68.5f, 768.5f, 53f, 31f), 9f, Theme.Border);
        Draw.FillRound(g, new RectangleF(180, 768, 54, 32), 9f, Theme.Surface2);
        Draw.StrokeRound(g, new RectangleF(180.5f, 768.5f, 53f, 31f), 9f, Theme.Border);

        var encLine = s != null
            ? $"Encoder: {s.ActiveEncoderName} · Capture: {s.CaptureBackendName} · skipped {s.FramesSkippedUnchanged} idle"
            : "Changing stream settings restarts capture; paired devices reconnect automatically.";
        Draw.TextIn(g, encLine, Theme.Small, Theme.Dim, new Rectangle(40, 814, 482, 18),
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis);
    }

    private void PaintFooter(Graphics g)
    {
        var text = $"RiftDesk {RiftDeskOptions.ProductVersion}  ·  {_baseOptions.HostName}  ·  data: {_baseOptions.DataDirectory}";
        Draw.TextIn(g, text, Theme.Small, Theme.Dim, new Rectangle(22, 904, 516, 16),
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis);
    }

    // ---------------------------------------------------------------- helpers

    private static string ShortAddress(string address)
    {
        if (string.IsNullOrEmpty(address)) return string.Empty;
        var a = address.Trim();
        if (a.StartsWith("::ffff:", StringComparison.OrdinalIgnoreCase)) a = a.Substring(7);
        if (a.StartsWith("[", StringComparison.Ordinal))
        {
            int end = a.IndexOf(']');
            if (end > 0) a = a.Substring(1, end - 1);
        }
        else
        {
            int first = a.IndexOf(':');
            int last = a.LastIndexOf(':');
            if (first > 0 && first == last) a = a.Substring(0, first);
        }
        if (a == "::1" || a == "127.0.0.1") return "this PC";
        return a;
    }

    private static string FormatDuration(TimeSpan t)
    {
        if (t < TimeSpan.Zero) t = TimeSpan.Zero;
        return t.TotalHours >= 1
            ? $"{(int)t.TotalHours}:{t.Minutes:00}:{t.Seconds:00}"
            : $"{t.Minutes}:{t.Seconds:00}";
    }

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);
}
