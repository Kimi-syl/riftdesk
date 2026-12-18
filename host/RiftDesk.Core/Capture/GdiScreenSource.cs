using System.ComponentModel;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using RiftDesk.Core.Input;

namespace RiftDesk.Core.Capture;

/// <summary>
/// GDI screen capture of one physical display, with the cursor drawn into the frame and JPEG
/// encoding at the configured quality.
/// <list type="bullet">
/// <item><c>BitBlt</c> of the display at physical pixels into a 32-bit top-down DIB section.</item>
/// <item><c>GetCursorInfo</c> + <c>DrawIconEx</c> to composite the cursor.</item>
/// <item>GDI+ JPEG encoder with an explicit quality parameter.</item>
/// </list>
/// All GDI handles are created once per instance and released by <see cref="Dispose"/>.
/// <see cref="CaptureJpeg"/> is safe to call repeatedly and from multiple threads (serialized).
/// </summary>
public sealed class GdiScreenSource : IScreenSource
{
    private readonly object _gate = new();
    private readonly Rectangle _bounds;
    private readonly int _stride;
    private IntPtr _screenDc;
    private IntPtr _memDc;
    private IntPtr _dib;
    private IntPtr _oldBitmap;
    private IntPtr _bits;
    private bool _disposed;

    public GdiScreenSource(int displayIndex = 0)
    {
        var display = DisplayInfo.GetByIndex(displayIndex);
        _bounds = display.Bounds;
        _stride = _bounds.Width * 4;
        DisplaySize = new Size(_bounds.Width, _bounds.Height);
        CreateResources();
    }

    public Size DisplaySize { get; }

    public byte[] CaptureJpeg(int quality)
    {
        quality = Math.Clamp(quality, 20, 95);
        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);

            if (!BitBlt(_memDc, 0, 0, _bounds.Width, _bounds.Height, _screenDc, _bounds.Left, _bounds.Top, SRCCOPY | CAPTUREBLT))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "BitBlt of the display failed.");

            DrawCursorLocked();

            // Wrap the DIB section's pixels (no copy) and let GDI+ encode the JPEG.
            using var bitmap = new Bitmap(_bounds.Width, _bounds.Height, _stride, PixelFormat.Format32bppRgb, _bits);
            using var stream = new MemoryStream(Math.Max(4096, _bounds.Width * _bounds.Height / 8));
            var encoder = GetJpegEncoder();
            using var parameters = new EncoderParameters(1);
            parameters.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality);
            bitmap.Save(stream, encoder, parameters);
            return stream.ToArray();
        }
    }

    public void Dispose()
    {
        lock (_gate)
        {
            if (_disposed) return;
            _disposed = true;

            if (_memDc != IntPtr.Zero)
            {
                if (_oldBitmap != IntPtr.Zero) { SelectObject(_memDc, _oldBitmap); _oldBitmap = IntPtr.Zero; }
                DeleteDC(_memDc);
                _memDc = IntPtr.Zero;
            }
            if (_dib != IntPtr.Zero) { DeleteObject(_dib); _dib = IntPtr.Zero; }
            if (_screenDc != IntPtr.Zero) { ReleaseDC(IntPtr.Zero, _screenDc); _screenDc = IntPtr.Zero; }
            _bits = IntPtr.Zero;
        }
    }

    // ------------------------------------------------------------------ internals

    private void CreateResources()
    {
        if (_bounds.Width <= 0 || _bounds.Height <= 0)
            throw new InvalidOperationException($"Display has an invalid size ({_bounds.Width}x{_bounds.Height}).");

        _screenDc = GetDC(IntPtr.Zero);
        if (_screenDc == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "GetDC(desktop) failed.");

        _memDc = CreateCompatibleDC(_screenDc);
        if (_memDc == IntPtr.Zero)
        {
            int err = Marshal.GetLastWin32Error();
            Dispose();
            throw new Win32Exception(err, "CreateCompatibleDC failed.");
        }

        var info = new BITMAPINFO
        {
            bmiHeader = new BITMAPINFOHEADER
            {
                biSize = (uint)Marshal.SizeOf<BITMAPINFOHEADER>(),
                biWidth = _bounds.Width,
                biHeight = -_bounds.Height,     // negative = top-down DIB
                biPlanes = 1,
                biBitCount = 32,
                biCompression = BI_RGB,
                biSizeImage = 0,
            },
        };

        _dib = CreateDIBSection(_memDc, ref info, DIB_RGB_COLORS, out _bits, IntPtr.Zero, 0);
        if (_dib == IntPtr.Zero || _bits == IntPtr.Zero)
        {
            int err = Marshal.GetLastWin32Error();
            Dispose();
            throw new Win32Exception(err, "CreateDIBSection failed.");
        }

        _oldBitmap = SelectObject(_memDc, _dib);
        if (_oldBitmap == IntPtr.Zero || _oldBitmap == new IntPtr(-1))
        {
            int err = Marshal.GetLastWin32Error();
            _oldBitmap = IntPtr.Zero;
            Dispose();
            throw new Win32Exception(err, "SelectObject(DIB) failed.");
        }
    }

    private void DrawCursorLocked()
    {
        var cursor = new CURSORINFO { cbSize = Marshal.SizeOf<CURSORINFO>() };
        if (!GetCursorInfo(ref cursor) || cursor.flags != CURSOR_SHOWING || cursor.hCursor == IntPtr.Zero) return;
        if (!GetIconInfo(cursor.hCursor, out var icon)) return;

        try
        {
            int x = cursor.ptScreenPos.X - icon.xHotspot - _bounds.Left;
            int y = cursor.ptScreenPos.Y - icon.yHotspot - _bounds.Top;
            DrawIconEx(_memDc, x, y, cursor.hCursor, 0, 0, 0, IntPtr.Zero, DI_NORMAL);
        }
        finally
        {
            // GetIconInfo creates copies of the bitmaps; they must be deleted by the caller.
            if (icon.hbmColor != IntPtr.Zero) DeleteObject(icon.hbmColor);
            if (icon.hbmMask != IntPtr.Zero) DeleteObject(icon.hbmMask);
        }
    }

    private static ImageCodecInfo GetJpegEncoder() =>
        _jpegEncoder ??= ImageCodecInfo.GetImageEncoders().FirstOrDefault(e => e.FormatID == ImageFormat.Jpeg.Guid)
            ?? throw new InvalidOperationException("No JPEG encoder is available in GDI+.");

    private static ImageCodecInfo? _jpegEncoder;

    // ------------------------------------------------------------------ native

    private const uint SRCCOPY = 0x00CC0020;
    private const uint CAPTUREBLT = 0x40000000;
    private const uint BI_RGB = 0;
    private const uint DIB_RGB_COLORS = 0;
    private const int CURSOR_SHOWING = 0x0001;
    private const uint DI_NORMAL = 0x0003;

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT { public int X; public int Y; }

    [StructLayout(LayoutKind.Sequential)]
    private struct CURSORINFO
    {
        public int cbSize;
        public int flags;
        public IntPtr hCursor;
        public POINT ptScreenPos;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ICONINFO
    {
        public int fIcon;
        public int xHotspot;
        public int yHotspot;
        public IntPtr hbmMask;
        public IntPtr hbmColor;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BITMAPINFOHEADER
    {
        public uint biSize;
        public int biWidth;
        public int biHeight;
        public ushort biPlanes;
        public ushort biBitCount;
        public uint biCompression;
        public uint biSizeImage;
        public int biXPelsPerMeter;
        public int biYPelsPerMeter;
        public uint biClrUsed;
        public uint biClrImportant;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BITMAPINFO
    {
        public BITMAPINFOHEADER bmiHeader;
        // One palette entry is enough: 32bpp BI_RGB bitmaps never use the color table.
        public uint bmiColors;
    }

    [DllImport("user32.dll")] private static extern IntPtr GetDC(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
    [DllImport("gdi32.dll", SetLastError = true)] private static extern IntPtr CreateCompatibleDC(IntPtr hdc);
    [DllImport("gdi32.dll", SetLastError = true)] private static extern bool DeleteDC(IntPtr hdc);
    [DllImport("gdi32.dll", SetLastError = true)] private static extern IntPtr CreateDIBSection(IntPtr hdc, ref BITMAPINFO pbmi, uint usage, out IntPtr ppvBits, IntPtr hSection, uint offset);
    [DllImport("gdi32.dll", SetLastError = true)] private static extern IntPtr SelectObject(IntPtr hdc, IntPtr hgdiobj);
    [DllImport("gdi32.dll", SetLastError = true)] private static extern bool DeleteObject(IntPtr hObject);
    [DllImport("gdi32.dll", SetLastError = true)] private static extern bool BitBlt(IntPtr hdcDest, int xDest, int yDest, int width, int height, IntPtr hdcSrc, int xSrc, int ySrc, uint rop);
    [DllImport("user32.dll")] private static extern bool GetCursorInfo(ref CURSORINFO pci);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool GetIconInfo(IntPtr hIcon, out ICONINFO piconinfo);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool DrawIconEx(IntPtr hdc, int xLeft, int yTop, IntPtr hIcon, int cxWidth, int cyWidth, uint istepIfAniCur, IntPtr hbrFlickerFreeDraw, uint diFlags);
}
