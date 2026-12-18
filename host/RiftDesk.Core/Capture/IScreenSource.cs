using System.Drawing;

namespace RiftDesk.Core.Capture;

/// <summary>The screen capture boundary. <see cref="GdiScreenSource"/> is production; tests use a fake.</summary>
public interface IScreenSource : IDisposable
{
    /// <summary>Physical pixel size of the captured display (also the size of each captured JPEG).</summary>
    Size DisplaySize { get; }

    /// <summary>Captures the display and returns one complete JPEG frame (SOI..EOI).</summary>
    byte[] CaptureJpeg(int quality);
}
