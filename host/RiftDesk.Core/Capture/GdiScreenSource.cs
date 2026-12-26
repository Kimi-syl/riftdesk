using System.ComponentModel;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using RiftDesk.Core.Input;

namespace RiftDesk.Core.Capture;

/// <summary>
/// GDI screen capture of one physical display, with cursor compositing, static-frame change detection,
/// fast downscaling, and reusable JPEG encoding buffers.
/// <list type="bullet">
/// <item><c>BitBlt</c> of the display at physical pixels into a 32-bit top-down DIB section.</item>
/// <item><c>GetCursorInfo</c> + <c>DrawIconEx</c> to composite the cursor.</item>
/// <item>Reusable GDI+ JPEG encoder + <see cref="RawFrame"/> for shared H.264/JPEG encoding.</item>
/// </list>
/// The display size is re-checked on every capture and the GDI resources are rebuilt when the display
/// changes (RDP window resizes, rotation, monitor mode switches) or when BitBlt fails transiently.
/// </summary>
public sealed class GdiScreenSource : IRawScreenSource
{
    private readonly object _gate = new();
    private readonly int _displayIndex;
    private Rectangle _bounds;
    private int _stride;
    private IntPtr _screenDc;
    private IntPtr _memDc;
    private IntPtr _dib;
    private IntPtr _oldBitmap;
    private IntPtr _bits;
    private bool _disposed;

    // Reusable encoding / scaling state (zero per-frame setup churn).
    private readonly RawFrame _rawFrame = new();
    private byte[] _scaledBuffer = Array.Empty<byte>();
    private byte[] _fullBuffer = Array.Empty<byte>();
    private MemoryStream? _jpegStream;
    private EncoderParameters? _encoderParams;
    private EncoderParameter? _qualityParam;
    private int _lastQuality = -1;
    private ulong _lastFrameHash;
    private bool _hasLastHash;

    public GdiScreenSource(int displayIndex = 0)
    {
        _displayIndex = displayIndex;
        var display = DisplayInfo.GetByIndex(displayIndex);
        _bounds = display.Bounds;
        _stride = _bounds.Width * 4;
        DisplaySize = new Size(_bounds.Width, _bounds.Height);
        try
        {
            CreateResourcesLocked();
        }
        catch
        {
            ReleaseResourcesLocked();
            throw;
        }
    }

    public string CaptureBackendName => "GDI BitBlt";
    public Size DisplaySize { get; private set; }

    public byte[] CaptureJpeg(int quality)
    {
        quality = Math.Clamp(quality, StreamSettings.MinJpegQuality, StreamSettings.MaxJpegQuality);
        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            var frame = CaptureRawLocked(0, 0, requireEven: false, forceChanged: true);
            return EncodeJpegLocked(frame, quality);
        }
    }

    public RawFrame CaptureRaw(int maxWidth, int maxHeight, bool requireEven = true, bool forceChanged = false)
    {
        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            return CaptureRawLocked(maxWidth, maxHeight, requireEven, forceChanged);
        }
    }

    public byte[] EncodeJpeg(RawFrame frame, int quality)
    {
        quality = Math.Clamp(quality, StreamSettings.MinJpegQuality, StreamSettings.MaxJpegQuality);
        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            return EncodeJpegLocked(frame, quality);
        }
    }

    public void Dispose()
    {
        lock (_gate)
        {
            if (_disposed) return;
            _disposed = true;
            ReleaseResourcesLocked();
            _jpegStream?.Dispose();
            _jpegStream = null;
            _encoderParams?.Dispose();
            _encoderParams = null;
            _qualityParam?.Dispose();
            _qualityParam = null;
        }
    }

    // ------------------------------------------------------------------ internals

    private RawFrame CaptureRawLocked(int maxWidth, int maxHeight, bool requireEven, bool forceChanged)
    {
        RefreshDisplayLocked();
        ulong cursorSig;
        try
        {
            cursorSig = CaptureToDibLocked();
        }
        catch (Win32Exception)
        {
            RefreshBoundsOnlyLocked();
            ReleaseResourcesLocked();
            CreateResourcesLocked();
            _hasLastHash = false;
            cursorSig = CaptureToDibLocked();
        }

        int srcW = _bounds.Width;
        int srcH = _bounds.Height;
        int srcBytes = _stride * srcH;
        var srcSpan = GetDibSpanLocked(srcBytes);

        // Fast static-frame detection (avoids re-encoding unchanged desktop screens).
        ulong hash = StreamScaling.ComputeFrameHash(srcSpan, srcW, srcH, _stride, cursorSig);
        bool changed = forceChanged || !_hasLastHash || hash != _lastFrameHash;
        _lastFrameHash = hash;
        _hasLastHash = true;

        var (dstW, dstH) = StreamScaling.ComputeTargetSize(srcW, srcH, maxWidth, maxHeight, requireEven);
        int dstStride = dstW * 4;
        int dstBytes = dstStride * dstH;

        _rawFrame.Width = dstW;
        _rawFrame.Height = dstH;
        _rawFrame.Stride = dstStride;
        _rawFrame.DisplayWidth = srcW;
        _rawFrame.DisplayHeight = srcH;
        _rawFrame.TimestampMs = unchecked((uint)Environment.TickCount64);
        _rawFrame.Changed = changed;

        if (!changed)
        {
            // Still ensure buffer reference is valid in case caller needs it after force/reset.
            if (_rawFrame.Buffer.Length < dstBytes)
                _rawFrame.Buffer = new byte[dstBytes];
            return _rawFrame;
        }

        if (dstW == srcW && dstH == srcH)
        {
            if (_fullBuffer.Length < dstBytes) _fullBuffer = new byte[dstBytes];
            srcSpan.Slice(0, dstBytes).CopyTo(_fullBuffer);
            _rawFrame.Buffer = _fullBuffer;
        }
        else
        {
            if (_scaledBuffer.Length < dstBytes) _scaledBuffer = new byte[dstBytes];
            StreamScaling.DownscaleBgra(srcSpan, srcW, srcH, _stride, _scaledBuffer.AsSpan(0, dstBytes), dstW, dstH, dstStride);
            _rawFrame.Buffer = _scaledBuffer;
        }

        return _rawFrame;
    }

    private byte[] EncodeJpegLocked(RawFrame frame, int quality)
    {
        if (frame.Width <= 0 || frame.Height <= 0 || frame.Buffer.Length < frame.Stride * frame.Height)
            throw new InvalidOperationException("Cannot encode an empty frame as JPEG.");

        var handle = GCHandle.Alloc(frame.Buffer, GCHandleType.Pinned);
        try
        {
            using var bitmap = new Bitmap(frame.Width, frame.Height, frame.Stride, PixelFormat.Format32bppRgb, handle.AddrOfPinnedObject());
            int cap = Math.Max(4096, frame.Width * frame.Height / 8);
            _jpegStream ??= new MemoryStream(cap);
            _jpegStream.SetLength(0);
            if (_jpegStream.Capacity < cap) _jpegStream.Capacity = cap;

            if (_encoderParams == null || _qualityParam == null || _lastQuality != quality)
            {
                _encoderParams?.Dispose();
                _qualityParam?.Dispose();
                _qualityParam = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality);
                _encoderParams = new EncoderParameters(1);
                _encoderParams.Param[0] = _qualityParam;
                _lastQuality = quality;
            }

            bitmap.Save(_jpegStream, GetJpegEncoder(), _encoderParams);
            return _jpegStream.ToArray();
        }
        finally
        {
            handle.Free();
        }
    }

    private unsafe ReadOnlySpan<byte> GetDibSpanLocked(int length) => new(_bits.ToPointer(), length);

    private void RefreshDisplayLocked()
    {
        if (!RefreshBoundsOnlyLocked()) return;
        ReleaseResourcesLocked();
        CreateResourcesLocked();
        _hasLastHash = false;
    }

    /// <summary>Updates _bounds/_stride/DisplaySize from the current monitor layout. Returns true when they changed.</summary>
    private bool RefreshBoundsOnlyLocked()
    {
        DisplayInfo display;
        try
        {
            display = DisplayInfo.GetByIndex(_displayIndex);
        }
        catch
        {
            return false;
        }
        if (display.Bounds == _bounds) return false;
        _bounds = display.Bounds;
        _stride = _bounds.Width * 4;
        DisplaySize = new Size(_bounds.Width, _bounds.Height);
        return true;
    }

    private ulong CaptureToDibLocked()
    {
        if (_bounds.Width <= 0 || _bounds.Height <= 0)
            throw new InvalidOperationException($"Display has an invalid size ({_bounds.Width}x{_bounds.Height}).");
        if (_screenDc == IntPtr.Zero || _memDc == IntPtr.Zero || _bits == IntPtr.Zero)
            throw new Win32Exception("Screen capture resources are not initialized.");

        if (!BitBlt(_memDc, 0, 0, _bounds.Width, _bounds.Height, _screenDc, _bounds.Left, _bounds.Top, SRCCOPY | CAPTUREBLT)
            && !BitBlt(_memDc, 0, 0, _bounds.Width, _bounds.Height, _screenDc, _bounds.Left, _bounds.Top, SRCCOPY))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "BitBlt of the display failed.");

        return DrawCursorLocked();
    }

    private void CreateResourcesLocked()
    {
        if (_bounds.Width <= 0 || _bounds.Height <= 0)
            throw new InvalidOperationException($"Display has an invalid size ({_bounds.Width}x{_bounds.Height}).");

        _screenDc = GetDC(IntPtr.Zero);
        if (_screenDc == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "GetDC(desktop) failed.");

        _memDc = CreateCompatibleDC(_screenDc);
        if (_memDc == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateCompatibleDC failed.");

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
            throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateDIBSection failed.");

        _oldBitmap = SelectObject(_memDc, _dib);
        if (_oldBitmap == IntPtr.Zero || _oldBitmap == new IntPtr(-1))
        {
            _oldBitmap = IntPtr.Zero;
            throw new Win32Exception(Marshal.GetLastWin32Error(), "SelectObject(DIB) failed.");
        }
    }

    private void ReleaseResourcesLocked()
    {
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

    private ulong DrawCursorLocked()
    {
        var cursor = new CURSORINFO { cbSize = Marshal.SizeOf<CURSORINFO>() };
        if (!GetCursorInfo(ref cursor) || cursor.flags != CURSOR_SHOWING || cursor.hCursor == IntPtr.Zero) return 0;

        ulong sig = ((ulong)(uint)cursor.ptScreenPos.X << 32) ^ (uint)cursor.ptScreenPos.Y ^ (ulong)cursor.hCursor.ToInt64();
        if (!GetIconInfo(cursor.hCursor, out var icon)) return sig;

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
        return sig;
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
