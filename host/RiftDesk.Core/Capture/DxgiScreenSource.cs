using System.Drawing;
using System.Runtime.InteropServices;
using RiftDesk.Core.Input;
using SharpGen.Runtime;
using Vortice.Direct3D;
using Vortice.Direct3D11;
using Vortice.DXGI;

namespace RiftDesk.Core.Capture;

/// <summary>
/// GPU-accelerated desktop capture using DXGI Desktop Duplication (<see cref="IDXGIOutputDuplication"/>).
/// Captures directly from the DWM compositor (works well with borderless/DirectX/Vulkan games) and reports
/// unchanged frames with near-zero CPU when the desktop is idle.
/// Callers should wrap this in <see cref="HybridScreenSource"/> so RDP/headless/Session 0 fall back to GDI.
/// </summary>
public sealed class DxgiScreenSource : IRawScreenSource
{
    private readonly object _gate = new();
    private readonly int _displayIndex;
    private ID3D11Device? _device;
    private ID3D11DeviceContext? _context;
    private IDXGIOutputDuplication? _duplication;
    private ID3D11Texture2D? _stagingTexture;
    private int _texWidth;
    private int _texHeight;
    private bool _disposed;

    private readonly RawFrame _rawFrame = new();
    private byte[] _fullBuffer = Array.Empty<byte>();
    private byte[] _scaledBuffer = Array.Empty<byte>();
    private bool _hasLastFrame;
    private ulong _lastCursorSig;

    // Cursor drawing onto the copied BGRA buffer using a small reusable memory DC + DIB only when needed.
    private IntPtr _memDc;
    private IntPtr _cursorDib;
    private IntPtr _oldBitmap;
    private IntPtr _cursorBits;
    private int _cursorDibW;
    private int _cursorDibH;

    public DxgiScreenSource(int displayIndex = 0)
    {
        _displayIndex = displayIndex;
        InitializeLocked();
    }

    public string CaptureBackendName => "DXGI Desktop Duplication";
    public Size DisplaySize { get; private set; }

    public byte[] CaptureJpeg(int quality)
    {
        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            var raw = CaptureRawLocked(0, 0, requireEven: false, forceChanged: true);
            return EncodeJpeg(raw, quality);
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
        // Reuse GDI+ encoding directly from the pinned BGRA32 buffer.
        quality = Math.Clamp(quality, StreamSettings.MinJpegQuality, StreamSettings.MaxJpegQuality);
        var handle = GCHandle.Alloc(frame.Buffer, GCHandleType.Pinned);
        try
        {
            using var bitmap = new Bitmap(frame.Width, frame.Height, frame.Stride, System.Drawing.Imaging.PixelFormat.Format32bppRgb, handle.AddrOfPinnedObject());
            using var ms = new MemoryStream(Math.Max(4096, frame.Width * frame.Height / 8));
            using var ep = new System.Drawing.Imaging.EncoderParameters(1);
            ep.Param[0] = new System.Drawing.Imaging.EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality);
            bitmap.Save(ms, JpegCodec, ep);
            return ms.ToArray();
        }
        finally
        {
            handle.Free();
        }
    }

    public void Dispose()
    {
        lock (_gate)
        {
            if (_disposed) return;
            _disposed = true;
            ReleaseResourcesLocked();
            ReleaseCursorResourcesLocked();
        }
    }

    private void InitializeLocked()
    {
        ReleaseResourcesLocked();

        var display = DisplayInfo.GetByIndex(_displayIndex);
        using var factory = DXGI.CreateDXGIFactory1<IDXGIFactory1>();

        IDXGIAdapter1? chosenAdapter = null;
        IDXGIOutput1? chosenOutput = null;

        try
        {
            uint adapterIndex = 0;
            while (factory.EnumAdapters1(adapterIndex++, out var adapter).Success)
            {
                bool matched = false;
                try
                {
                    uint outputIndex = 0;
                    while (adapter.EnumOutputs(outputIndex++, out var output).Success)
                    {
                        try
                        {
                            var desc = output.Description;
                            var rect = desc.DesktopCoordinates;
                            if (rect.Left == display.Bounds.Left && rect.Top == display.Bounds.Top
                                && (rect.Right - rect.Left) == display.Bounds.Width
                                && (rect.Bottom - rect.Top) == display.Bounds.Height)
                            {
                                chosenAdapter = adapter;
                                chosenOutput = output.QueryInterface<IDXGIOutput1>();
                                matched = true;
                                break;
                            }
                        }
                        finally
                        {
                            output.Dispose();
                        }
                    }
                }
                finally
                {
                    if (!matched) adapter.Dispose();
                }
                if (matched) break;
            }

            if (chosenAdapter == null || chosenOutput == null)
            {
                // Fallback to adapter 0, output 0 if exact coordinate match wasn't found.
                if (factory.EnumAdapters1(0, out var firstAdapter).Failure)
                    throw new InvalidOperationException("No DXGI adapter available.");
                chosenAdapter = firstAdapter;
                if (chosenAdapter.EnumOutputs(0, out var firstOutput).Failure)
                    throw new InvalidOperationException("No DXGI display output available.");
                try { chosenOutput = firstOutput.QueryInterface<IDXGIOutput1>(); }
                finally { firstOutput.Dispose(); }
            }

            D3D11.D3D11CreateDevice(
                chosenAdapter,
                DriverType.Unknown,
                DeviceCreationFlags.BgraSupport,
                new[] { FeatureLevel.Level_11_1, FeatureLevel.Level_11_0, FeatureLevel.Level_10_1 },
                out _device,
                out _,
                out _context).CheckError();

            _duplication = chosenOutput.DuplicateOutput(_device);
            var outDesc = _duplication.Description;
            _texWidth = (int)outDesc.ModeDescription.Width;
            _texHeight = (int)outDesc.ModeDescription.Height;
            if (_texWidth <= 0 || _texHeight <= 0)
                throw new InvalidOperationException($"DXGI output returned invalid size {_texWidth}x{_texHeight}.");

            DisplaySize = new Size(_texWidth, _texHeight);
            _stagingTexture = _device.CreateTexture2D(new Texture2DDescription
            {
                Width = (uint)_texWidth,
                Height = (uint)_texHeight,
                MipLevels = 1,
                ArraySize = 1,
                Format = Format.B8G8R8A8_UNorm,
                SampleDescription = new SampleDescription(1, 0),
                Usage = ResourceUsage.Staging,
                BindFlags = BindFlags.None,
                CPUAccessFlags = CpuAccessFlags.Read,
            });
            _hasLastFrame = false;
        }
        finally
        {
            chosenOutput?.Dispose();
            chosenAdapter?.Dispose();
        }
    }

    private RawFrame CaptureRawLocked(int maxWidth, int maxHeight, bool requireEven, bool forceChanged)
    {
        if (_duplication == null || _device == null || _context == null || _stagingTexture == null)
            throw new InvalidOperationException("DXGI capture is not initialized.");

        bool frameAcquired = false;
        bool desktopUpdated = false;
        IDXGIResource? desktopResource = null;
        try
        {
            var res = _duplication.AcquireNextFrame(0, out var frameInfo, out desktopResource);
            if (res == Vortice.DXGI.ResultCode.WaitTimeout)
            {
                // Desktop did not produce a new frame since last call.
                desktopUpdated = false;
            }
            else if (res.Failure)
            {
                // AccessLost (UAC, lock, mode switch, driver reset) — caller can rebuild or fall back to GDI.
                throw new InvalidOperationException($"DXGI AcquireNextFrame failed: 0x{res.Code:X8}");
            }
            else
            {
                frameAcquired = true;
                desktopUpdated = frameInfo.LastPresentTime != 0 || !_hasLastFrame;

                if (desktopUpdated && desktopResource != null)
                {
                    using var tex = desktopResource.QueryInterface<ID3D11Texture2D>();
                    _context.CopyResource(_stagingTexture, tex);
                }
            }
        }
        finally
        {
            desktopResource?.Dispose();
            if (frameAcquired)
            {
                try { _duplication.ReleaseFrame(); } catch { /* ignore */ }
            }
        }

        // Check cursor movement separately so mouse moves still show even when desktop pixels didn't change.
        ulong cursorSig = GetCursorSignature();
        bool cursorChanged = cursorSig != _lastCursorSig;
        _lastCursorSig = cursorSig;

        int srcW = _texWidth;
        int srcH = _texHeight;
        int srcStride = srcW * 4;
        int srcBytes = srcStride * srcH;

        bool changed = forceChanged || !_hasLastFrame || desktopUpdated || cursorChanged;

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
            if (_rawFrame.Buffer.Length < dstBytes) _rawFrame.Buffer = new byte[dstBytes];
            return _rawFrame;
        }

        if (_fullBuffer.Length < srcBytes) _fullBuffer = new byte[srcBytes];

        if (desktopUpdated || !_hasLastFrame)
        {
            var mapped = _context.Map(_stagingTexture, 0, MapMode.Read, Vortice.Direct3D11.MapFlags.None);
            try
            {
                unsafe
                {
                    byte* srcPtr = (byte*)mapped.DataPointer;
                    int rowPitch = (int)mapped.RowPitch;
                    int copyLen = Math.Min(srcStride, rowPitch);
                    fixed (byte* dstPtr = _fullBuffer)
                    {
                        for (int y = 0; y < srcH; y++)
                        {
                            Buffer.MemoryCopy(srcPtr + y * rowPitch, dstPtr + y * srcStride, copyLen, copyLen);
                        }
                    }
                }
            }
            finally
            {
                _context.Unmap(_stagingTexture, 0);
            }
            _hasLastFrame = true;
        }

        // Composite cursor on a temporary slice if downscaling, or directly onto output buffer (copy first so
        // _fullBuffer remains clean for cursor-only updates without re-mapping the staging texture!).
        byte[] sourceBuf;
        if (dstW == srcW && dstH == srcH)
        {
            if (_scaledBuffer.Length < dstBytes) _scaledBuffer = new byte[dstBytes];
            Buffer.BlockCopy(_fullBuffer, 0, _scaledBuffer, 0, dstBytes);
            CompositeCursorOnBgra(_scaledBuffer, srcW, srcH, srcStride);
            sourceBuf = _scaledBuffer;
        }
        else
        {
            if (_scaledBuffer.Length < dstBytes) _scaledBuffer = new byte[dstBytes];
            StreamScaling.DownscaleBgra(_fullBuffer, srcW, srcH, srcStride, _scaledBuffer.AsSpan(0, dstBytes), dstW, dstH, dstStride);
            // Draw scaled cursor approximation on the downscaled frame.
            CompositeCursorScaled(_scaledBuffer, dstW, dstH, dstStride, (double)dstW / srcW, (double)dstH / srcH);
            sourceBuf = _scaledBuffer;
        }

        _rawFrame.Buffer = sourceBuf;
        return _rawFrame;
    }

    private void ReleaseResourcesLocked()
    {
        try { _stagingTexture?.Dispose(); } catch { }
        _stagingTexture = null;
        try { _duplication?.Dispose(); } catch { }
        _duplication = null;
        try { _context?.Dispose(); } catch { }
        _context = null;
        try { _device?.Dispose(); } catch { }
        _device = null;
    }

    private static ulong GetCursorSignature()
    {
        var cursor = new CURSORINFO { cbSize = Marshal.SizeOf<CURSORINFO>() };
        if (!GetCursorInfo(ref cursor) || cursor.flags != CURSOR_SHOWING || cursor.hCursor == IntPtr.Zero) return 0;
        return ((ulong)(uint)cursor.ptScreenPos.X << 32) ^ (uint)cursor.ptScreenPos.Y ^ (ulong)cursor.hCursor.ToInt64();
    }

    private void CompositeCursorOnBgra(byte[] bgra, int width, int height, int stride) =>
        CompositeCursorScaled(bgra, width, height, stride, 1.0, 1.0);

    private void CompositeCursorScaled(byte[] bgra, int width, int height, int stride, double scaleX, double scaleY)
    {
        var cursor = new CURSORINFO { cbSize = Marshal.SizeOf<CURSORINFO>() };
        if (!GetCursorInfo(ref cursor) || cursor.flags != CURSOR_SHOWING || cursor.hCursor == IntPtr.Zero) return;
        if (!GetIconInfo(cursor.hCursor, out var icon)) return;

        try
        {
            var display = DisplayInfo.GetByIndex(_displayIndex);
            int curW = Math.Max(16, (int)Math.Round(32 * scaleX));
            int curH = Math.Max(16, (int)Math.Round(32 * scaleY));
            int drawX = (int)Math.Round((cursor.ptScreenPos.X - icon.xHotspot - display.Bounds.Left) * scaleX);
            int drawY = (int)Math.Round((cursor.ptScreenPos.Y - icon.yHotspot - display.Bounds.Top) * scaleY);
            if (drawX + curW <= 0 || drawY + curH <= 0 || drawX >= width || drawY >= height) return;

            // Render cursor into a tiny reusable DIB with the background patch, then copy back (no full-screen GDI copy).
            int patchX = Math.Clamp(drawX, 0, width);
            int patchY = Math.Clamp(drawY, 0, height);
            int patchW = Math.Clamp(drawX + curW, 0, width) - patchX;
            int patchH = Math.Clamp(drawY + curH, 0, height) - patchY;
            if (patchW <= 0 || patchH <= 0) return;

            EnsureCursorDibLocked(Math.Max(curW, patchW), Math.Max(curH, patchH));
            if (_memDc == IntPtr.Zero || _cursorBits == IntPtr.Zero) return;

            unsafe
            {
                byte* bits = (byte*)_cursorBits;
                int dibStride = _cursorDibW * 4;
                fixed (byte* buf = bgra)
                {
                    for (int y = 0; y < patchH; y++)
                        Buffer.MemoryCopy(buf + (patchY + y) * stride + patchX * 4, bits + y * dibStride, patchW * 4, patchW * 4);
                }

                DrawIconEx(_memDc, drawX - patchX, drawY - patchY, cursor.hCursor, curW, curH, 0, IntPtr.Zero, DI_NORMAL);

                fixed (byte* buf = bgra)
                {
                    for (int y = 0; y < patchH; y++)
                        Buffer.MemoryCopy(bits + y * dibStride, buf + (patchY + y) * stride + patchX * 4, patchW * 4, patchW * 4);
                }
            }
        }
        catch { /* cursor is best effort */ }
        finally
        {
            if (icon.hbmColor != IntPtr.Zero) DeleteObject(icon.hbmColor);
            if (icon.hbmMask != IntPtr.Zero) DeleteObject(icon.hbmMask);
        }
    }

    private void EnsureCursorDibLocked(int w, int h)
    {
        if (_memDc != IntPtr.Zero && _cursorDibW >= w && _cursorDibH >= h) return;
        ReleaseCursorResourcesLocked();

        _cursorDibW = Math.Max(64, w);
        _cursorDibH = Math.Max(64, h);
        _memDc = CreateCompatibleDC(IntPtr.Zero);
        if (_memDc == IntPtr.Zero) return;

        var info = new BITMAPINFO
        {
            bmiHeader = new BITMAPINFOHEADER
            {
                biSize = (uint)Marshal.SizeOf<BITMAPINFOHEADER>(),
                biWidth = _cursorDibW,
                biHeight = -_cursorDibH,
                biPlanes = 1,
                biBitCount = 32,
                biCompression = 0,
            },
        };
        _cursorDib = CreateDIBSection(_memDc, ref info, 0, out _cursorBits, IntPtr.Zero, 0);
        if (_cursorDib == IntPtr.Zero || _cursorBits == IntPtr.Zero) { ReleaseCursorResourcesLocked(); return; }
        _oldBitmap = SelectObject(_memDc, _cursorDib);
    }

    private void ReleaseCursorResourcesLocked()
    {
        if (_memDc != IntPtr.Zero)
        {
            if (_oldBitmap != IntPtr.Zero) { SelectObject(_memDc, _oldBitmap); _oldBitmap = IntPtr.Zero; }
            DeleteDC(_memDc);
            _memDc = IntPtr.Zero;
        }
        if (_cursorDib != IntPtr.Zero) { DeleteObject(_cursorDib); _cursorDib = IntPtr.Zero; }
        _cursorBits = IntPtr.Zero;
        _cursorDibW = 0;
        _cursorDibH = 0;
    }

    private static System.Drawing.Imaging.ImageCodecInfo JpegCodec =>
        _jpegCodec ??= System.Drawing.Imaging.ImageCodecInfo.GetImageEncoders()
            .FirstOrDefault(e => e.FormatID == System.Drawing.Imaging.ImageFormat.Jpeg.Guid)
            ?? throw new InvalidOperationException("No JPEG encoder is available in GDI+.");

    private static System.Drawing.Imaging.ImageCodecInfo? _jpegCodec;

    private const int CURSOR_SHOWING = 0x0001;
    private const uint DI_NORMAL = 0x0003;

    [StructLayout(LayoutKind.Sequential)] private struct POINT { public int X; public int Y; }
    [StructLayout(LayoutKind.Sequential)] private struct CURSORINFO { public int cbSize; public int flags; public IntPtr hCursor; public POINT ptScreenPos; }
    [StructLayout(LayoutKind.Sequential)] private struct ICONINFO { public int fIcon; public int xHotspot; public int yHotspot; public IntPtr hbmMask; public IntPtr hbmColor; }
    [StructLayout(LayoutKind.Sequential)] private struct BITMAPINFOHEADER { public uint biSize; public int biWidth; public int biHeight; public ushort biPlanes; public ushort biBitCount; public uint biCompression; public uint biSizeImage; public int biXPelsPerMeter; public int biYPelsPerMeter; public uint biClrUsed; public uint biClrImportant; }
    [StructLayout(LayoutKind.Sequential)] private struct BITMAPINFO { public BITMAPINFOHEADER bmiHeader; public uint bmiColors; }

    [DllImport("gdi32.dll", SetLastError = true)] private static extern IntPtr CreateCompatibleDC(IntPtr hdc);
    [DllImport("gdi32.dll", SetLastError = true)] private static extern bool DeleteDC(IntPtr hdc);
    [DllImport("gdi32.dll", SetLastError = true)] private static extern IntPtr CreateDIBSection(IntPtr hdc, ref BITMAPINFO pbmi, uint usage, out IntPtr ppvBits, IntPtr hSection, uint offset);
    [DllImport("gdi32.dll", SetLastError = true)] private static extern IntPtr SelectObject(IntPtr hdc, IntPtr hgdiobj);
    [DllImport("gdi32.dll", SetLastError = true)] private static extern bool DeleteObject(IntPtr hObject);
    [DllImport("user32.dll")] private static extern bool GetCursorInfo(ref CURSORINFO pci);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool GetIconInfo(IntPtr hIcon, out ICONINFO piconinfo);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool DrawIconEx(IntPtr hdc, int xLeft, int yTop, IntPtr hIcon, int cxWidth, int cyWidth, uint istepIfAniCur, IntPtr hbrFlickerFreeDraw, uint diFlags);
}
