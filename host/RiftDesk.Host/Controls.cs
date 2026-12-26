using System.Drawing.Drawing2D;

namespace RiftDesk.Host;

internal enum ButtonStyle
{
    Primary,
    Secondary,
    Ghost,
    Danger,
}

/// <summary>Owner-drawn rounded button with hover/pressed states and an optional Segoe MDL2 icon glyph.</summary>
internal sealed class RDButton : Control
{
    private bool _hover;
    private bool _pressed;

    public RDButton()
    {
        SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer |
                 ControlStyles.ResizeRedraw | ControlStyles.SupportsTransparentBackColor, true);
        SetStyle(ControlStyles.Selectable, false);
        TabStop = false;
        Font = Theme.Button;
        Size = new Size(120, 34);
        Cursor = Cursors.Hand;
    }

    public ButtonStyle Style { get; set; } = ButtonStyle.Secondary;

    /// <summary>Segoe MDL2 Assets glyph shown left of the text.</summary>
    public string Icon { get; set; } = string.Empty;

    /// <summary>Colour painted behind the button (the card surface, or the page background in the footer).</summary>
    public Color Backdrop { get; set; } = Theme.Surface;

    public void SetHover(bool hover)
    {
        _hover = hover;
        Invalidate();
    }

    public void SetPressed(bool pressed)
    {
        _pressed = pressed;
        Invalidate();
    }

    protected override void OnMouseEnter(EventArgs e)
    {
        base.OnMouseEnter(e);
        _hover = true;
        Invalidate();
    }

    protected override void OnMouseLeave(EventArgs e)
    {
        base.OnMouseLeave(e);
        _hover = false;
        _pressed = false;
        Invalidate();
    }

    protected override void OnMouseDown(MouseEventArgs e)
    {
        base.OnMouseDown(e);
        if (e.Button == MouseButtons.Left)
        {
            _pressed = true;
            Invalidate();
        }
    }

    protected override void OnMouseUp(MouseEventArgs e)
    {
        base.OnMouseUp(e);
        if (_pressed)
        {
            _pressed = false;
            Invalidate();
        }
    }

    protected override void OnEnabledChanged(EventArgs e)
    {
        base.OnEnabledChanged(e);
        Cursor = Enabled ? Cursors.Hand : Cursors.Default;
        Invalidate();
    }

    protected override void OnTextChanged(EventArgs e)
    {
        base.OnTextChanged(e);
        Invalidate();
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.PixelOffsetMode = PixelOffsetMode.HighQuality;
        g.Clear(Backdrop);

        Color bg, fg, border;
        bool filled = true;
        switch (Style)
        {
            case ButtonStyle.Primary:
                bg = _pressed ? Color.FromArgb(0xb4, 0xe8, 0x3c) : _hover ? Theme.LimeHover : Theme.Lime;
                fg = Theme.Dark;
                border = Color.Empty;
                break;
            case ButtonStyle.Danger:
                bg = _pressed ? Color.FromArgb(0x3a, 0x1b, 0x2b) : _hover ? Color.FromArgb(0x33, 0x18, 0x26) : Theme.PinkDim;
                fg = Theme.Pink;
                border = Theme.PinkBorder;
                break;
            case ButtonStyle.Ghost:
                bg = _pressed ? Theme.Surface2 : _hover ? Theme.Surface2 : Color.Empty;
                fg = _hover || _pressed ? Theme.Text : Theme.Muted;
                border = Color.Empty;
                filled = bg != Color.Empty;
                break;
            default:
                bg = _pressed ? Theme.SurfaceHover : _hover ? Theme.SurfaceHover : Theme.Surface2;
                fg = Theme.Text;
                border = _hover ? Theme.BorderStrong : Theme.Border;
                break;
        }

        if (!Enabled)
        {
            bg = Color.FromArgb(0x11, 0x19, 0x25);
            fg = Theme.Dim;
            border = Color.FromArgb(0x18, 0x21, 0x2e);
            filled = true;
        }

        var r = new RectangleF(0.5f, 0.5f, Width - 1f, Height - 1f);
        if (filled) Draw.FillRound(g, r, 9f, bg);
        if (border != Color.Empty) Draw.StrokeRound(g, r, 9f, border);

        var font = Font;
        float scale = Math.Max(1f, DeviceDpi / 96f);
        int tw = Draw.MeasureW(g, Text, font);
        int iconW = string.IsNullOrEmpty(Icon) ? 0 : (int)MathF.Round(18 * scale);
        float total = iconW + tw;
        float x = (Width - total) / 2f;
        if (!string.IsNullOrEmpty(Icon))
        {
            var iconFont = Icon.Length > 0 && Font.Size >= 9.5f ? Theme.Icon : Theme.IconSmall;
            Draw.TextIn(g, Icon, iconFont, fg, new Rectangle((int)Math.Round(x), 0, iconW, Height),
                TextFormatFlags.Left | TextFormatFlags.VerticalCenter);
            x += iconW;
        }
        Draw.TextIn(g, Text, font, fg, new Rectangle((int)Math.Round(x), 0, tw + 4, Height),
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter);
    }
}

/// <summary>Animated-free pill switch: lime track when on, dark track when off.</summary>
internal sealed class RDToggle : Control
{
    private bool _checked;
    private bool _hover;

    public RDToggle()
    {
        SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer |
                 ControlStyles.ResizeRedraw | ControlStyles.SupportsTransparentBackColor, true);
        SetStyle(ControlStyles.Selectable, false);
        TabStop = false;
        Size = new Size(46, 26);
        Cursor = Cursors.Hand;
    }

    public event EventHandler? CheckedChanged;

    public bool Checked
    {
        get => _checked;
        set
        {
            if (_checked == value) return;
            _checked = value;
            Invalidate();
            CheckedChanged?.Invoke(this, EventArgs.Empty);
        }
    }

    protected override void OnMouseEnter(EventArgs e)
    {
        base.OnMouseEnter(e);
        _hover = true;
        Invalidate();
    }

    protected override void OnMouseLeave(EventArgs e)
    {
        base.OnMouseLeave(e);
        _hover = false;
        Invalidate();
    }

    protected override void OnMouseDown(MouseEventArgs e)
    {
        base.OnMouseDown(e);
        if (e.Button == MouseButtons.Left && Enabled) Checked = !Checked;
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.Clear(Theme.Surface);
        var track = new RectangleF(0.5f, 0.5f, Width - 1f, Height - 1f);
        var trackColor = !Enabled ? Color.FromArgb(0x16, 0x1f, 0x2c)
            : _checked ? (_hover ? Theme.LimeHover : Theme.Lime)
            : (_hover ? Theme.BorderStrong : Theme.Surface2);
        Draw.FillRound(g, track, Height / 2f, trackColor);
        if (!_checked) Draw.StrokeRound(g, track, Height / 2f, Theme.BorderStrong);
        float knob = Height - 8f;
        float kx = _checked ? Width - knob - 4f : 4f;
        using var b = new SolidBrush(!Enabled ? Theme.Dim : _checked ? Theme.Dark : Theme.Muted);
        g.FillEllipse(b, kx, 4f, knob, knob);
    }
}

/// <summary>Paints a QR bitmap (from QRCoder) inside a light rounded panel so it scans reliably in the dark UI.</summary>
internal sealed class QrView : Control
{
    private Bitmap? _bitmap;

    public QrView()
    {
        SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer |
                 ControlStyles.ResizeRedraw | ControlStyles.SupportsTransparentBackColor, true);
        SetStyle(ControlStyles.Selectable, false);
        TabStop = false;
        Size = new Size(124, 124);
    }

    public void SetBitmap(Bitmap? bitmap)
    {
        var old = _bitmap;
        _bitmap = bitmap;
        old?.Dispose();
        Invalidate();
    }

    public bool HasBitmap => _bitmap != null;

    protected override void OnPaint(PaintEventArgs e)
    {
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.PixelOffsetMode = PixelOffsetMode.HighQuality;
        g.Clear(Theme.Surface);
        g.InterpolationMode = InterpolationMode.NearestNeighbor;
        var panel = new RectangleF(0.5f, 0.5f, Width - 1f, Height - 1f);
        Draw.FillRound(g, panel, 12f, Color.FromArgb(0xea, 0xf0, 0xf7));
        if (_bitmap != null)
        {
            int pad = Math.Max(9, (int)MathF.Round(9f * Width / 124f));
            var target = new Rectangle(pad, pad, Width - pad * 2, Height - pad * 2);
            // Integer-scale nearest neighbour keeps modules crisp.
            int scale = Math.Max(1, Math.Min(target.Width / _bitmap.Width, target.Height / _bitmap.Height));
            if (scale >= 1 && _bitmap.Width * scale <= target.Width && _bitmap.Height * scale <= target.Height)
            {
                int w = _bitmap.Width * scale, h = _bitmap.Height * scale;
                var dst = new Rectangle(target.X + (target.Width - w) / 2, target.Y + (target.Height - h) / 2, w, h);
                g.DrawImage(_bitmap, dst, 0, 0, _bitmap.Width, _bitmap.Height, GraphicsUnit.Pixel);
            }
            else
            {
                g.DrawImage(_bitmap, target);
            }
        }
        else
        {
            Draw.TextIn(g, "QR", Theme.SmallBold, Theme.Dim, new Rectangle(0, 0, Width, Height),
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter);
        }
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _bitmap?.Dispose();
            _bitmap = null;
        }
        base.Dispose(disposing);
    }
}
