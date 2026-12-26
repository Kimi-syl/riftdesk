using System.Drawing;

namespace RiftDesk.Core.Capture;

/// <summary>
/// Production screen capture wrapper: tries GPU-accelerated DXGI Desktop Duplication first for
/// gaming-grade frame rates and zero-CPU idle detection, and transparently falls back to
/// <see cref="GdiScreenSource"/> when DXGI is unavailable (RDP sessions, Session 0, mode switches).
/// </summary>
public sealed class HybridScreenSource : IRawScreenSource
{
    private readonly object _gate = new();
    private readonly int _displayIndex;
    private IRawScreenSource _active;
    private bool _usingDxgi;
    private int _consecutiveDxgiFailures;
    private bool _disposed;

    public HybridScreenSource(int displayIndex = 0)
    {
        _displayIndex = displayIndex;
        try
        {
            _active = new DxgiScreenSource(displayIndex);
            _usingDxgi = true;
        }
        catch
        {
            _active = new GdiScreenSource(displayIndex);
            _usingDxgi = false;
        }
    }

    public string CaptureBackendName
    {
        get { lock (_gate) return _active.CaptureBackendName; }
    }

    public Size DisplaySize
    {
        get { lock (_gate) return _active.DisplaySize; }
    }

    public byte[] CaptureJpeg(int quality)
    {
        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            try
            {
                var bytes = _active.CaptureJpeg(quality);
                _consecutiveDxgiFailures = 0;
                return bytes;
            }
            catch
            {
                if (!FallbackToGdiLocked()) throw;
                return _active.CaptureJpeg(quality);
            }
        }
    }

    public RawFrame CaptureRaw(int maxWidth, int maxHeight, bool requireEven = true, bool forceChanged = false)
    {
        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            try
            {
                var frame = _active.CaptureRaw(maxWidth, maxHeight, requireEven, forceChanged);
                _consecutiveDxgiFailures = 0;
                return frame;
            }
            catch
            {
                if (!FallbackToGdiLocked()) throw;
                return _active.CaptureRaw(maxWidth, maxHeight, requireEven, forceChanged);
            }
        }
    }

    public byte[] EncodeJpeg(RawFrame frame, int quality)
    {
        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            return _active.EncodeJpeg(frame, quality);
        }
    }

    public void Dispose()
    {
        lock (_gate)
        {
            if (_disposed) return;
            _disposed = true;
            try { _active.Dispose(); } catch { }
        }
    }

    private bool FallbackToGdiLocked()
    {
        if (!_usingDxgi) return false;
        _consecutiveDxgiFailures++;
        if (_consecutiveDxgiFailures < 2)
        {
            // Try rebuilding DXGI once (handles transient mode switch / UAC).
            try
            {
                var old = _active;
                _active = new DxgiScreenSource(_displayIndex);
                try { old.Dispose(); } catch { }
                return true;
            }
            catch
            {
                // Fall through to GDI permanently for this session.
            }
        }

        try
        {
            var old = _active;
            _active = new GdiScreenSource(_displayIndex);
            _usingDxgi = false;
            try { old.Dispose(); } catch { }
            return true;
        }
        catch
        {
            return false;
        }
    }
}
