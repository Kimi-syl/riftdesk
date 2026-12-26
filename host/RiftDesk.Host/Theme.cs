using System.Drawing.Drawing2D;
using System.Drawing.Text;

namespace RiftDesk.Host;

/// <summary>Dark palette and fonts shared by every control in the control panel.</summary>
internal static class Theme
{
    public static readonly Color Bg = Color.FromArgb(0x07, 0x0b, 0x12);
    public static readonly Color BgGlow = Color.FromArgb(0x0d, 0x17, 0x24);
    public static readonly Color Surface = Color.FromArgb(0x0e, 0x16, 0x22);
    public static readonly Color Surface2 = Color.FromArgb(0x13, 0x1d, 0x2b);
    public static readonly Color SurfaceHover = Color.FromArgb(0x1b, 0x27, 0x3a);
    public static readonly Color Border = Color.FromArgb(0x1e, 0x28, 0x36);
    public static readonly Color BorderStrong = Color.FromArgb(0x2e, 0x3c, 0x50);
    public static readonly Color Lime = Color.FromArgb(0xc8, 0xff, 0x4d);
    public static readonly Color LimeHover = Color.FromArgb(0xd8, 0xff, 0x78);
    public static readonly Color LimeDim = Color.FromArgb(0x22, 0x30, 0x12);
    public static readonly Color Cyan = Color.FromArgb(0x5c, 0xe1, 0xe6);
    public static readonly Color Pink = Color.FromArgb(0xff, 0x5c, 0x8a);
    public static readonly Color PinkDim = Color.FromArgb(0x2a, 0x14, 0x20);
    public static readonly Color PinkBorder = Color.FromArgb(0x4a, 0x22, 0x33);
    public static readonly Color Amber = Color.FromArgb(0xf5, 0xb9, 0x42);
    public static readonly Color AmberDim = Color.FromArgb(0x2c, 0x24, 0x12);
    public static readonly Color Text = Color.FromArgb(0xf2, 0xf6, 0xfb);
    public static readonly Color Muted = Color.FromArgb(0x8d, 0x9c, 0xae);
    public static readonly Color Dim = Color.FromArgb(0x5d, 0x6b, 0x7c);
    public static readonly Color Dark = Color.FromArgb(0x0b, 0x12, 0x20);

    public static readonly Font Title = new("Segoe UI", 20f, FontStyle.Bold);
    public static readonly Font Subtitle = new("Segoe UI", 9f, FontStyle.Regular);
    public static readonly Font Caps = new("Segoe UI", 8f, FontStyle.Bold);
    public static readonly Font Big = new("Segoe UI", 12f, FontStyle.Bold);
    public static readonly Font CardTitle = new("Segoe UI", 10f, FontStyle.Bold);
    public static readonly Font Body = new("Segoe UI", 9.5f, FontStyle.Regular);
    public static readonly Font BodyBold = new("Segoe UI", 9.5f, FontStyle.Bold);
    public static readonly Font Small = new("Segoe UI", 8.25f, FontStyle.Regular);
    public static readonly Font SmallBold = new("Segoe UI", 8.25f, FontStyle.Bold);
    public static readonly Font Pin = new("Consolas", 24f, FontStyle.Bold);
    public static readonly Font Mono = new("Consolas", 10f, FontStyle.Regular);
    public static readonly Font MonoSmall = new("Consolas", 9f, FontStyle.Regular);
    public static readonly Font Button = new("Segoe UI", 9f, FontStyle.Bold);
    public static readonly Font ButtonRegular = new("Segoe UI", 9f, FontStyle.Regular);
    public static readonly Font Icon = new("Segoe MDL2 Assets", 9f, FontStyle.Regular);
    public static readonly Font IconSmall = new("Segoe MDL2 Assets", 8f, FontStyle.Regular);
    public static readonly Font IconLarge = new("Segoe MDL2 Assets", 17f, FontStyle.Regular);
}

/// <summary>Caches pixel-sized copies of the design fonts for a given UI scale (independent of system DPI).</summary>
internal static class UiFonts
{
    private static readonly Dictionary<(Font, int), Font> Cache = new();
    private static readonly object Gate = new();

    /// <summary>
    /// Design fonts are point sizes for a 96-DPI layout (1 pt = 96/72 px). Scaling to pixel units here keeps
    /// text in exact proportion to the layout when <see cref="Draw.Scale"/> is below the Windows DPI scale
    /// (for example when the window has to shrink to fit a small screen).
    /// </summary>
    public static Font Get(Font design, float scale)
    {
        if (scale <= 0f) scale = 1f;
        int key = (int)MathF.Round(scale * 100f);
        lock (Gate)
        {
            if (Cache.TryGetValue((design, key), out var cached)) return cached;
            float px = MathF.Max(6f, design.SizeInPoints * (96f / 72f) * (key / 100f));
            var font = new Font(design.FontFamily, px, design.Style, GraphicsUnit.Pixel);
            Cache[(design, key)] = font;
            return font;
        }
    }
}

/// <summary>Small GDI+ helpers: rounded rectangles and text drawing that never clips.</summary>
internal static class Draw
{
    /// <summary>
    /// Layout scale used by callers that paint in 96-DPI design coordinates (MainForm).
    /// Custom controls that already paint in their own scaled pixels leave this at 1.
    /// </summary>
    public static float Scale { get; set; } = 1f;

    private static float S(float v) => v * Scale;

    private static Font FontFor(Font font) => Scale == 1f ? font : UiFonts.Get(font, Scale);

    private static RectangleF ScaledRect(RectangleF r) =>
        Scale == 1f ? r : new RectangleF(r.X * Scale, r.Y * Scale, r.Width * Scale, r.Height * Scale);

    private static Rectangle ScaledRect(Rectangle r) =>
        Scale == 1f
            ? r
            : new Rectangle(
                (int)MathF.Round(r.X * Scale),
                (int)MathF.Round(r.Y * Scale),
                (int)MathF.Round(r.Width * Scale),
                (int)MathF.Round(r.Height * Scale));

    public static GraphicsPath Round(RectangleF r, float radius)
    {
        var path = new GraphicsPath();
        float d = Math.Min(radius * 2f, Math.Min(r.Width, r.Height));
        if (d <= 0.5f)
        {
            path.AddRectangle(r);
            return path;
        }
        path.AddArc(r.X, r.Y, d, d, 180, 90);
        path.AddArc(r.Right - d, r.Y, d, d, 270, 90);
        path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
        path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
        path.CloseFigure();
        return path;
    }

    public static void FillRound(Graphics g, RectangleF r, float radius, Color color)
    {
        using var p = Round(ScaledRect(r), radius * Scale);
        using var b = new SolidBrush(color);
        g.FillPath(b, p);
    }

    public static void StrokeRound(Graphics g, RectangleF r, float radius, Color color, float width = 1f)
    {
        using var p = Round(ScaledRect(r), radius * Scale);
        using var pen = new Pen(color, Math.Max(1f, width * Scale));
        g.DrawPath(pen, p);
    }

    /// <summary>Top-left anchored single line text.</summary>
    public static void Text(Graphics g, string text, Font font, Color color, float x, float y)
    {
        TextRenderer.DrawText(g, text, FontFor(font), new Point((int)MathF.Round(S(x)), (int)MathF.Round(S(y))), color,
            TextFormatFlags.NoPadding | TextFormatFlags.SingleLine | TextFormatFlags.NoPrefix);
    }

    /// <summary>Text inside a rectangle; pass alignment flags (Left/Center/Right, VerticalCenter, EndEllipsis).</summary>
    public static void TextIn(Graphics g, string text, Font font, Color color, Rectangle r, TextFormatFlags flags)
    {
        TextRenderer.DrawText(g, text, FontFor(font), ScaledRect(r), color, flags | TextFormatFlags.NoPadding | TextFormatFlags.SingleLine | TextFormatFlags.NoPrefix);
    }

    /// <summary>Width in 96-DPI design units (callers add it to design coordinates).</summary>
    public static int MeasureW(Graphics g, string text, Font font)
    {
        int pixels = TextRenderer.MeasureText(g, text, FontFor(font), new Size(int.MaxValue, int.MaxValue),
            TextFormatFlags.NoPadding | TextFormatFlags.SingleLine | TextFormatFlags.NoPrefix).Width;
        return Scale == 1f ? pixels : (int)MathF.Round(pixels / Scale);
    }

    public static int LineH(Font font) => font.Height;

    /// <summary>Draws a status pill (rounded capsule with a coloured dot and label) and returns its width in design units.</summary>
    public static int Pill(Graphics g, float x, float y, string text, Color dot, Color background, Color foreground, Font? font = null)
    {
        font ??= Theme.SmallBold;
        int tw = MeasureW(g, text, font);
        int h = 24;
        int w = 12 + 8 + 6 + tw + 12;
        var r = new RectangleF(x, y, w, h);
        FillRound(g, r, h / 2f, background);
        using (var b = new SolidBrush(dot))
            g.FillEllipse(b, S(x + 11), S(y + h / 2f - 3.5f), S(7), S(7));
        TextIn(g, text, font, foreground, new Rectangle((int)x + 24, (int)y, w - 24, h), TextFormatFlags.Left | TextFormatFlags.VerticalCenter);
        return w;
    }

    public static void Divider(Graphics g, float x1, float x2, float y)
    {
        using var pen = new Pen(Theme.Border, Math.Max(1f, Scale));
        g.DrawLine(pen, S(x1), S(y), S(x2), S(y));
    }
}
