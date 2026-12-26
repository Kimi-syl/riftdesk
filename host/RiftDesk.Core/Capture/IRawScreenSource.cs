using System.Buffers.Binary;
using System.Drawing;

namespace RiftDesk.Core.Capture;

/// <summary>
/// Reusable BGRA32 frame produced by an <see cref="IRawScreenSource"/>.
/// The underlying <see cref="Buffer"/> is owned and reused by the screen source between calls.
/// </summary>
public sealed class RawFrame
{
    public byte[] Buffer { get; set; } = Array.Empty<byte>();
    public int Width { get; set; }
    public int Height { get; set; }
    public int Stride { get; set; }
    public int DisplayWidth { get; set; }
    public int DisplayHeight { get; set; }
    public uint TimestampMs { get; set; }
    /// <summary>False when the screen pixels and cursor did not change since the previous capture.</summary>
    public bool Changed { get; set; } = true;
}

/// <summary>
/// Extended screen capture source that exposes raw BGRA32 frames (with optional downscaling and
/// static-frame change detection) so both JPEG and H.264 encoders can share one capture pass.
/// </summary>
public interface IRawScreenSource : IScreenSource
{
    /// <summary>Human-readable capture backend name (e.g. "DXGI Desktop Duplication", "GDI BitBlt").</summary>
    string CaptureBackendName { get; }

    /// <summary>
    /// Captures the display into a reusable BGRA32 frame, optionally downscaled to fit within
    /// (<paramref name="maxWidth"/>, <paramref name="maxHeight"/>). Zero means native resolution.
    /// When <paramref name="requireEven"/> is true, output dimensions are rounded down to even values (required for H.264).
    /// </summary>
    RawFrame CaptureRaw(int maxWidth, int maxHeight, bool requireEven = true, bool forceChanged = false);

    /// <summary>Encodes a previously captured <see cref="RawFrame"/> as JPEG at <paramref name="quality"/>.</summary>
    byte[] EncodeJpeg(RawFrame frame, int quality);
}

/// <summary>One encoded H.264 Annex-B access unit.</summary>
public readonly record struct EncodedH264Frame(byte[] Data, bool IsKeyframe, bool IsReset, uint TimestampMs);

/// <summary>Boundary for a real-time H.264 encoder (hardware or software Media Foundation in production).</summary>
public interface IH264Encoder : IDisposable
{
    string Name { get; }
    bool IsHardware { get; }
    int Width { get; }
    int Height { get; }
    int Fps { get; }
    int BitrateKbps { get; }

    void Configure(int width, int height, int fps, int bitrateKbps);

    /// <summary>Encodes one BGRA32 frame to H.264 Annex-B. Returns true when an output frame is ready.</summary>
    bool Encode(
        ReadOnlySpan<byte> bgra,
        int stride,
        int width,
        int height,
        uint timestampMs,
        bool forceKeyframe,
        out EncodedH264Frame frame);
}

/// <summary>
/// Helpers for H.264 Annex-B NAL unit inspection, SPS/PPS caching, and fast BGRA32→NV12 conversion.
/// </summary>
public static class H264AnnexB
{
    /// <summary>
    /// Scans Annex-B bytes for NAL units, updates cached SPS/PPS when found, and reports whether an IDR slice is present.
    /// </summary>
    public static void Inspect(
        ReadOnlySpan<byte> data,
        ref byte[]? cachedSps,
        ref byte[]? cachedPps,
        out bool isKeyframe,
        out bool hasSpsPps)
    {
        isKeyframe = false;
        bool hasSps = false;
        bool hasPps = false;

        int i = 0;
        while (i < data.Length)
        {
            int start = FindStartCode(data, i, out int scLen);
            if (start < 0) break;
            int nalStart = start + scLen;
            if (nalStart >= data.Length) break;

            int nextStart = FindStartCode(data, nalStart, out _);
            int nalEnd = nextStart >= 0 ? nextStart : data.Length;
            int nalType = data[nalStart] & 0x1F;

            switch (nalType)
            {
                case 5: // IDR slice
                    isKeyframe = true;
                    break;
                case 7: // SPS
                    hasSps = true;
                    cachedSps = data.Slice(start, nalEnd - start).ToArray();
                    break;
                case 8: // PPS
                    hasPps = true;
                    cachedPps = data.Slice(start, nalEnd - start).ToArray();
                    break;
            }

            i = nalEnd;
        }

        hasSpsPps = hasSps && hasPps;
    }

    /// <summary>Prepends cached SPS+PPS before an Annex-B frame if it is a keyframe missing parameter sets.</summary>
    public static byte[] EnsureParameterSetsOnKeyframe(
        byte[] annexB,
        ref byte[]? cachedSps,
        ref byte[]? cachedPps,
        out bool isKeyframe)
    {
        Inspect(annexB, ref cachedSps, ref cachedPps, out isKeyframe, out bool hasSpsPps);
        if (!isKeyframe || hasSpsPps || cachedSps == null || cachedPps == null)
            return annexB;

        var combined = new byte[cachedSps.Length + cachedPps.Length + annexB.Length];
        cachedSps.CopyTo(combined, 0);
        cachedPps.CopyTo(combined, cachedSps.Length);
        annexB.CopyTo(combined, cachedSps.Length + cachedPps.Length);
        return combined;
    }

    /// <summary>
    /// Converts length-prefixed (AVCC) H.264 NALUs to Annex-B start codes if the data does not already start with one.
    /// </summary>
    public static byte[] NormalizeToAnnexB(ReadOnlySpan<byte> data)
    {
        if (data.Length >= 4 && data[0] == 0 && data[1] == 0 && (data[2] == 1 || (data[2] == 0 && data[3] == 1)))
            return data.ToArray();

        // Attempt 4-byte length-prefix conversion (safety fallback if an MFT emits AVCC).
        using var ms = new MemoryStream(data.Length + 32);
        int pos = 0;
        while (pos + 4 <= data.Length)
        {
            int len = BinaryPrimitives.ReadInt32BigEndian(data.Slice(pos, 4));
            pos += 4;
            if (len <= 0 || pos + len > data.Length)
                return data.ToArray(); // Not AVCC — return raw bytes unchanged.
            ms.Write(new byte[] { 0, 0, 0, 1 });
            ms.Write(data.Slice(pos, len));
            pos += len;
        }
        return ms.Length > 0 ? ms.ToArray() : data.ToArray();
    }

    private static int FindStartCode(ReadOnlySpan<byte> data, int from, out int length)
    {
        length = 0;
        for (int i = from; i <= data.Length - 3; i++)
        {
            if (data[i] != 0 || data[i + 1] != 0) continue;
            if (data[i + 2] == 1)
            {
                length = 3;
                return i;
            }
            if (i + 3 < data.Length && data[i + 2] == 0 && data[i + 3] == 1)
            {
                length = 4;
                return i;
            }
        }
        return -1;
    }

    /// <summary>
    /// Converts BGRA32 pixels (top-down) into packed NV12 (Y plane followed by interleaved UV plane)
    /// using BT.601 studio-swing integer arithmetic. Dimensions must be even.
    /// </summary>
    public static void ConvertBgraToNv12(
        ReadOnlySpan<byte> bgra,
        int bgraStride,
        Span<byte> nv12,
        int width,
        int height)
    {
        int w = width & ~1;
        int h = height & ~1;
        int yPlaneSize = w * h;
        Span<byte> yPlane = nv12.Slice(0, yPlaneSize);
        Span<byte> uvPlane = nv12.Slice(yPlaneSize, yPlaneSize / 2);

        for (int y = 0; y < h; y += 2)
        {
            int srcRow0 = y * bgraStride;
            int srcRow1 = (y + 1) * bgraStride;
            int yRow0 = y * w;
            int yRow1 = (y + 1) * w;
            int uvRow = (y >> 1) * w;

            for (int x = 0; x < w; x += 2)
            {
                int i00 = srcRow0 + (x << 2);
                int i01 = i00 + 4;
                int i10 = srcRow1 + (x << 2);
                int i11 = i10 + 4;

                int b00 = bgra[i00], g00 = bgra[i00 + 1], r00 = bgra[i00 + 2];
                int b01 = bgra[i01], g01 = bgra[i01 + 1], r01 = bgra[i01 + 2];
                int b10 = bgra[i10], g10 = bgra[i10 + 1], r10 = bgra[i10 + 2];
                int b11 = bgra[i11], g11 = bgra[i11 + 1], r11 = bgra[i11 + 2];

                // BT.601 limited range: Y = ((66R + 129G + 25B + 128) >> 8) + 16
                yPlane[yRow0 + x] = (byte)(((66 * r00 + 129 * g00 + 25 * b00 + 128) >> 8) + 16);
                yPlane[yRow0 + x + 1] = (byte)(((66 * r01 + 129 * g01 + 25 * b01 + 128) >> 8) + 16);
                yPlane[yRow1 + x] = (byte)(((66 * r10 + 129 * g10 + 25 * b10 + 128) >> 8) + 16);
                yPlane[yRow1 + x + 1] = (byte)(((66 * r11 + 129 * g11 + 25 * b11 + 128) >> 8) + 16);

                // Average 2x2 block for crisp chroma without aliasing.
                int r = (r00 + r01 + r10 + r11 + 2) >> 2;
                int g = (g00 + g01 + g10 + g11 + 2) >> 2;
                int b = (b00 + b01 + b10 + b11 + 2) >> 2;

                uvPlane[uvRow + x] = (byte)Math.Clamp(((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128, 16, 240);
                uvPlane[uvRow + x + 1] = (byte)Math.Clamp(((112 * r - 94 * g - 18 * b + 128) >> 8) + 128, 16, 240);
            }
        }
    }
}
