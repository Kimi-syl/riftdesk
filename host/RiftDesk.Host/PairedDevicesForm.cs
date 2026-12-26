using RiftDesk.Core.Server;

namespace RiftDesk.Host;

/// <summary>
/// Modal dialog listing every paired device (name, paired date, last seen, live connection state)
/// with per-device revoke and revoke-all. Revoking disconnects the device and removes its stored token.
/// </summary>
internal sealed class PairedDevicesForm : Form
{
    private const int ClientWidth = 560;
    private const int ClientHeight = 430;

    private readonly RiftDeskServer _server;
    private readonly ListView _list;
    private readonly Label _summary;
    private readonly Label _empty;
    private readonly RDButton _btnRevoke;
    private readonly RDButton _btnRevokeAll;
    private readonly RDButton _btnClose;

    public PairedDevicesForm(RiftDeskServer server)
    {
        _server = server;

        Text = "RiftDesk \u2014 Paired devices";
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = false;
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.CenterParent;
        ClientSize = new Size(ClientWidth, ClientHeight);
        BackColor = Theme.Bg;
        ForeColor = Theme.Text;
        Font = Theme.Body;
        AutoScaleMode = AutoScaleMode.None;
        DoubleBuffered = true;
        try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { /* default icon */ }

        var heading = new Label
        {
            Text = "Paired devices",
            Font = Theme.Big,
            ForeColor = Theme.Text,
            BackColor = Theme.Bg,
            AutoSize = true,
            Location = new Point(20, 16),
        };
        _summary = new Label
        {
            Text = string.Empty,
            Font = Theme.Small,
            ForeColor = Theme.Muted,
            BackColor = Theme.Bg,
            AutoSize = true,
            Location = new Point(20, 44),
        };

        _list = new ListView
        {
            View = View.Details,
            FullRowSelect = true,
            HideSelection = false,
            MultiSelect = false,
            OwnerDraw = true,
            HeaderStyle = ColumnHeaderStyle.Nonclickable,
            BorderStyle = BorderStyle.FixedSingle,
            BackColor = Theme.Surface,
            ForeColor = Theme.Text,
            Font = Theme.Body,
            Location = new Point(20, 72),
            Size = new Size(520, 260),
            TabIndex = 0,
        };
        _list.Columns.Add("Device", 186);
        _list.Columns.Add("Paired", 112);
        _list.Columns.Add("Last seen", 112);
        _list.Columns.Add("Status", 84);
        _list.DrawColumnHeader += DrawColumnHeader;
        _list.DrawItem += (_, e) =>
        {
            if (e.Item == null) return;
            var selected = (e.State & ListViewItemStates.Selected) != 0;
            using var b = new SolidBrush(selected ? Theme.SurfaceHover : Theme.Surface);
            e.Graphics!.FillRectangle(b, e.Bounds);
        };
        _list.DrawSubItem += DrawSubItem;
        _list.SelectedIndexChanged += (_, _) => UpdateButtons();

        _empty = new Label
        {
            Text = "No devices are paired yet.\nScan the host QR code or open the web client and enter the PIN to pair one.",
            Font = Theme.Body,
            ForeColor = Theme.Dim,
            BackColor = Theme.Surface,
            TextAlign = ContentAlignment.MiddleCenter,
            Bounds = new Rectangle(22, 74, 516, 256),
            Visible = false,
        };

        var hint = new Label
        {
            Text = "Revoking a device disconnects it immediately and removes its stored token. It must pair again with a new PIN.",
            Font = Theme.Small,
            ForeColor = Theme.Dim,
            BackColor = Theme.Bg,
            AutoSize = false,
            Location = new Point(20, 340),
            Size = new Size(520, 26),
        };

        _btnRevoke = new RDButton
        {
            Text = "Revoke selected",
            Icon = "\uE74D",
            Style = ButtonStyle.Danger,
            Backdrop = Theme.Bg,
            Bounds = new Rectangle(20, 376, 164, 36),
        };
        _btnRevoke.Click += (_, _) => RevokeSelected();
        _list.KeyDown += (_, e) =>
        {
            if (e.KeyCode == Keys.Delete && _btnRevoke.Enabled) RevokeSelected();
        };

        _btnRevokeAll = new RDButton
        {
            Text = "Revoke all",
            Icon = "\uE8CD",
            Style = ButtonStyle.Danger,
            Backdrop = Theme.Bg,
            Bounds = new Rectangle(192, 376, 132, 36),
        };
        _btnRevokeAll.Click += (_, _) => RevokeAll();

        _btnClose = new RDButton
        {
            Text = "Close",
            Style = ButtonStyle.Secondary,
            Backdrop = Theme.Bg,
            Bounds = new Rectangle(444, 376, 96, 36),
        };
        _btnClose.Click += (_, _) => Close();

        Controls.AddRange(new Control[] { heading, _summary, _list, _empty, hint, _btnRevoke, _btnRevokeAll, _btnClose });
        _empty.BringToFront();
        CancelButton = null;

        KeyPreview = true;
        KeyDown += (_, e) => { if (e.KeyCode == Keys.Escape) Close(); };
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        try
        {
            int dark = 1;
            DwmSetWindowAttribute(Handle, 20, ref dark, sizeof(int));
        }
        catch { /* older Windows: default title bar */ }
    }

    protected override void OnShown(EventArgs e)
    {
        base.OnShown(e);
        _server.ClientsChanged += OnServerChanged;
        _server.PairingChanged += OnServerChanged;
        RefreshDevices();
    }

    protected override void OnFormClosed(FormClosedEventArgs e)
    {
        try { _server.ClientsChanged -= OnServerChanged; } catch { }
        try { _server.PairingChanged -= OnServerChanged; } catch { }
        base.OnFormClosed(e);
    }

    private void OnServerChanged()
    {
        if (IsDisposed) return;
        try
        {
            if (IsHandleCreated) BeginInvoke(new Action(RefreshDevices));
        }
        catch { /* form closing */ }
    }

    private void RefreshDevices()
    {
        if (IsDisposed) return;
        var devices = _server.Pairing.Devices;
        var connectedIds = new HashSet<string>(
            _server.Clients.Select(c => c.DeviceId).Where(id => !string.IsNullOrEmpty(id)),
            StringComparer.Ordinal);

        _list.BeginUpdate();
        _list.Items.Clear();
        foreach (var d in devices.OrderByDescending(d => d.LastSeenAt))
        {
            var connected = connectedIds.Contains(d.Id);
            var item = new ListViewItem(string.IsNullOrWhiteSpace(d.ClientName) ? "Remote client" : d.ClientName)
            {
                Tag = d.Id,
                ForeColor = connected ? Theme.Lime : Theme.Text,
            };
            item.SubItems.Add(FormatWhen(d.CreatedAt));
            item.SubItems.Add(FormatWhen(d.LastSeenAt));
            item.SubItems.Add(connected ? "Connected" : "Paired");
            _list.Items.Add(item);
        }
        _list.EndUpdate();

        var count = devices.Count;
        _summary.Text = count == 0
            ? "No paired devices"
            : count == 1
                ? $"1 paired device \u00b7 {connectedIds.Count} connected now"
                : $"{count} paired devices \u00b7 {connectedIds.Count} connected now";
        _empty.Visible = count == 0;
        UpdateButtons();
    }

    private void UpdateButtons()
    {
        _btnRevoke.Enabled = _list.SelectedItems.Count > 0;
        _btnRevokeAll.Enabled = _server.Pairing.DeviceCount > 0;
    }

    private async void RevokeSelected()
    {
        if (_list.SelectedItems.Count == 0) return;
        var item = _list.SelectedItems[0];
        var id = item.Tag as string;
        if (string.IsNullOrEmpty(id)) return;
        var name = item.Text;
        var confirm = MessageBox.Show(
            this,
            $"Revoke \u201c{name}\u201d?\n\nThe device is disconnected immediately and must pair again with a new PIN.",
            "Revoke device",
            MessageBoxButtons.YesNo,
            MessageBoxIcon.Warning);
        if (confirm != DialogResult.Yes) return;
        try { await _server.RevokeDeviceAsync(id); } catch { /* best effort */ }
        if (!IsDisposed) RefreshDevices();
    }

    private async void RevokeAll()
    {
        var count = _server.Pairing.DeviceCount;
        if (count == 0) return;
        var confirm = MessageBox.Show(
            this,
            $"Revoke all {count} paired device{(count == 1 ? string.Empty : "s")}?\n\nEvery device is disconnected immediately and must pair again with a new PIN.",
            "Revoke all devices",
            MessageBoxButtons.YesNo,
            MessageBoxIcon.Warning);
        if (confirm != DialogResult.Yes) return;
        try { await _server.RevokeAllDevicesAsync(); } catch { /* best effort */ }
        if (!IsDisposed) RefreshDevices();
    }

    private static string FormatWhen(DateTimeOffset when)
    {
        var local = when.ToLocalTime();
        var delta = DateTimeOffset.Now - local;
        if (delta < TimeSpan.Zero) return "just now";
        if (delta < TimeSpan.FromMinutes(1)) return "just now";
        if (delta < TimeSpan.FromHours(1)) return $"{(int)delta.TotalMinutes} min ago";
        if (delta < TimeSpan.FromDays(1)) return $"{(int)delta.TotalHours} h ago";
        return local.ToString("yyyy-MM-dd HH:mm");
    }

    private static void DrawColumnHeader(object? sender, DrawListViewColumnHeaderEventArgs e)
    {
        var g = e.Graphics;
        if (g == null) return;
        using (var b = new SolidBrush(Theme.Surface2)) g.FillRectangle(b, e.Bounds);
        using (var pen = new Pen(Theme.Border)) g.DrawLine(pen, e.Bounds.Left, e.Bounds.Bottom - 1, e.Bounds.Right, e.Bounds.Bottom - 1);
        var rect = new Rectangle(e.Bounds.X + 8, e.Bounds.Y, e.Bounds.Width - 12, e.Bounds.Height);
        TextRenderer.DrawText(
            g,
            e.Header?.Text ?? string.Empty,
            Theme.SmallBold,
            rect,
            Theme.Muted,
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix);
    }

    private static void DrawSubItem(object? sender, DrawListViewSubItemEventArgs e)
    {
        var selected = (e.ItemState & ListViewItemStates.Selected) != 0;
        Color color;
        Font font;
        if (e.ColumnIndex == 0)
        {
            color = selected ? Theme.Text : (e.Item?.ForeColor ?? Theme.Text);
            font = Theme.BodyBold;
        }
        else if (e.ColumnIndex == 3)
        {
            var connected = string.Equals(e.SubItem?.Text, "Connected", StringComparison.Ordinal);
            color = connected ? Theme.Lime : Theme.Muted;
            font = connected ? Theme.SmallBold : Theme.Small;
        }
        else
        {
            color = Theme.Muted;
            font = Theme.Small;
        }
        var bounds = e.Bounds;
        bounds.X += 8;
        bounds.Width = Math.Max(8, bounds.Width - 12);
        TextRenderer.DrawText(
            e.Graphics,
            e.SubItem?.Text ?? string.Empty,
            font,
            bounds,
            color,
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix);
        using var line = new Pen(Color.FromArgb(0x16, 0x20, 0x2e));
        e.Graphics.DrawLine(line, e.Bounds.Left, e.Bounds.Bottom - 1, e.Bounds.Right, e.Bounds.Bottom - 1);
    }

    [System.Runtime.InteropServices.DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);
}
