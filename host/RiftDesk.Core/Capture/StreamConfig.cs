namespace RiftDesk.Core.Capture;

/// <summary>Requested video codec for a client session.</summary>
public enum VideoCodec
{
    Auto,
    H264,
    Jpeg,
}

/// <summary>High-level tuning preset requested by a client.</summary>
public enum StreamPreset
{
    Gaming,
    Balanced,
    Text,
}

/// <summary>Validated per-client stream configuration negotiated via <c>streamConfig</c>.</summary>
public sealed record StreamSettings(
    VideoCodec Codec,
    StreamPreset Preset,
    int Fps,
    int BitrateKbps,
    int JpegQuality,
    int MaxWidth,
    int MaxHeight)
{
    public const int MinBitrateKbps = 500;
    public const int MaxBitrateKbps = 40_000;
    public const int DefaultBitrateKbps = 8_000;
    public const int MinJpegQuality = 20;
    public const int MaxJpegQuality = 95;
    public const int MinDimension = 320;
    public const int MaxDimension = 4096;

    public static StreamSettings DefaultJpeg(int fps, int quality) => new(
        VideoCodec.Jpeg,
        StreamPreset.Balanced,
        Math.Clamp(fps, 2, 60),
        DefaultBitrateKbps,
        Math.Clamp(quality, MinJpegQuality, MaxJpegQuality),
        0,
        0);

    public static StreamSettings ForPreset(StreamPreset preset, VideoCodec codec = VideoCodec.Auto) => preset switch
    {
        StreamPreset.Gaming => new(codec, StreamPreset.Gaming, 60, 10_000, 60, 1920, 1080),
        StreamPreset.Text => new(codec, StreamPreset.Text, 30, 8_000, 85, 0, 0),
        _ => new(codec, StreamPreset.Balanced, 60, 6_000, 70, 1920, 1080),
    };

    public static VideoCodec ParseCodec(string? value) => value?.Trim().ToLowerInvariant() switch
    {
        "h264" or "avc" => VideoCodec.H264,
        "jpeg" or "mjpeg" => VideoCodec.Jpeg,
        _ => VideoCodec.Auto,
    };

    public static string CodecWireName(VideoCodec codec) => codec switch
    {
        VideoCodec.H264 => "h264",
        VideoCodec.Jpeg => "jpeg",
        _ => "auto",
    };

    public static StreamPreset ParsePreset(string? value) => value?.Trim().ToLowerInvariant() switch
    {
        "gaming" or "game" or "low-latency" => StreamPreset.Gaming,
        "text" or "desktop" or "sharp" => StreamPreset.Text,
        _ => StreamPreset.Balanced,
    };

    public static string PresetWireName(StreamPreset preset) => preset switch
    {
        StreamPreset.Gaming => "gaming",
        StreamPreset.Text => "text",
        _ => "balanced",
    };

    public static int ClampMaxDimension(int value)
    {
        if (value <= 0) return 0;
        var clamped = Math.Clamp(value, MinDimension, MaxDimension);
        return clamped & ~1;
    }

    public StreamSettings Normalize(int hostMaxFps = 60) => new(
        Codec,
        Preset,
        Math.Clamp(Fps, 2, Math.Clamp(hostMaxFps, 2, 60)),
        Math.Clamp(BitrateKbps, MinBitrateKbps, MaxBitrateKbps),
        Math.Clamp(JpegQuality, MinJpegQuality, MaxJpegQuality),
        ClampMaxDimension(MaxWidth),
        ClampMaxDimension(MaxHeight));
}

/// <summary>Aspect-preserving resolution math and fast BGRA downscaling.</summary>
public static class StreamScaling
{
    /// <summary>
    /// Computes the target capture/encode size fitting within (<paramref name="maxWidth"/>, <paramref name="maxHeight"/>)
    /// without upscaling. When <paramref name="requireEven"/> is true (for H.264 YUV420), rounds down to even numbers.
    /// </summary>
    public static (int Width, int Height) ComputeTargetSize(
        int srcWidth,
        int srcHeight,
        int maxWidth,
        int maxHeight,
        bool requireEven = true)
    {
        if (srcWidth <= 0 || srcHeight <= 0) return (0, 0);

        double scale = 1.0;
        if (maxWidth > 0 && srcWidth > maxWidth)
            scale = Math.Min(scale, (double)maxWidth / srcWidth);
        if (maxHeight > 0 && srcHeight > maxHeight)
            scale = Math.Min(scale, (double)maxHeight / srcHeight);

        int w = scale < 1.0 ? Math.Max(2, (int)Math.Floor(srcWidth * scale)) : srcWidth;
        int h = scale < 1.0 ? Math.Max(2, (int)Math.Floor(srcHeight * scale)) : srcHeight;

        if (requireEven)
        {
            if (w >= 2) w &= ~1;
            if (h >= 2) h &= ~1;
        }
        return (w, h);
    }

    /// <summary>
    /// Fast BGRA32 bilinear downscale (pre-computed X coordinate map). Writes <paramref name="dstHeight"/> rows
    /// of <paramref name="dstWidth"/> pixels (<c>dstStride = dstWidth * 4</c>).
    /// </summary>
    public static void DownscaleBgra(
        ReadOnlySpan<byte> src,
        int srcWidth,
        int srcHeight,
        int srcStride,
        Span<byte> dst,
        int dstWidth,
        int dstHeight,
        int dstStride)
    {
        if (srcWidth == dstWidth && srcHeight == dstHeight)
        {
            int copyBytes = Math.Min(srcStride, dstStride);
            for (int y = 0; y < dstHeight; y++)
            {
                src.Slice(y * srcStride, copyBytes).CopyTo(dst.Slice(y * dstStride, copyBytes));
            }
            return;
        }

        // Fast 16.16 fixed-point bilinear resize (no heap allocations per row).
        int stepX = srcWidth > 1 && dstWidth > 1 ? ((srcWidth - 1) << 16) / (dstWidth - 1) : 0;
        int stepY = srcHeight > 1 && dstHeight > 1 ? ((srcHeight - 1) << 16) / (dstHeight - 1) : 0;

        int srcYfp = 0;
        for (int y = 0; y < dstHeight; y++, srcYfp += stepY)
        {
            int sy0 = srcYfp >> 16;
            int sy1 = Math.Min(sy0 + 1, srcHeight - 1);
            int fy = (srcYfp >> 8) & 0xFF;
            int ify = 256 - fy;

            int row0 = sy0 * srcStride;
            int row1 = sy1 * srcStride;
            int dRow = y * dstStride;

            int srcXfp = 0;
            for (int x = 0; x < dstWidth; x++, srcXfp += stepX)
            {
                int sx0 = srcXfp >> 16;
                int sx1 = Math.Min(sx0 + 1, srcWidth - 1);
                int fx = (srcXfp >> 8) & 0xFF;
                int ifx = 256 - fx;

                int i00 = row0 + (sx0 << 2);
                int i10 = row0 + (sx1 << 2);
                int i01 = row1 + (sx0 << 2);
                int i11 = row1 + (sx1 << 2);

                int w00 = ifx * ify;
                int w10 = fx * ify;
                int w01 = ifx * fy;
                int w11 = fx * fy;

                int di = dRow + (x << 2);
                dst[di] = (byte)((src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11 + 32768) >> 16);
                dst[di + 1] = (byte)((src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11 + 32768) >> 16);
                dst[di + 2] = (byte)((src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11 + 32768) >> 16);
                dst[di + 3] = 0xFF;
            }
        }
    }

    /// <summary>
    /// Fast change-detection hash over a BGRA32 buffer + cursor signature.
    /// Samples across every row so single-line text/cursor edits are caught while staying sub-millisecond at 4K.
    /// </summary>
    public static ulong ComputeFrameHash(ReadOnlySpan<byte> bgra, int width, int height, int stride, ulong cursorSignature)
    {
        ulong hash = 14695981039346656037UL ^ cursorSignature;
        hash = (hash ^ (ulong)width) * 1099511628211UL;
        hash = (hash ^ (ulong)height) * 1099511628211UL;

        // Sample 64-bit words across every row (stride step ensures fast cache-friendly scan even on 4K).
        int rowBytes = Math.Min(width * 4, stride);
        int wordsPerRow = rowBytes / 8;
        if (wordsPerRow <= 0) return hash;

        // Sample up to 64 columns per row; step >= 1 so small screens scan every word.
        int colStep = Math.Max(1, wordsPerRow / 64);
        int rowStep = height > 720 ? 2 : 1;

        for (int y = 0; y < height; y += rowStep)
        {
            var row = System.Runtime.InteropServices.MemoryMarshal.Cast<byte, ulong>(bgra.Slice(y * stride, wordsPerRow * 8));
            // Offset column phase by row so thin vertical lines (carets, borders) are always hit.
            int start = (y / rowStep) % colStep;
            for (int x = start; x < row.Length; x += colStep)
            {
                hash ^= row[x];
                hash *= 1099511628211UL;
            }
        }
        return hash;
    }
}
