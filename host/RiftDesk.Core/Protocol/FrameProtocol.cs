using System.Buffers.Binary;

namespace RiftDesk.Core.Protocol;

/// <summary>
/// Binary frame format (protocol §2.2):
/// <list type="bullet">
/// <item>JPEG (kind <c>0x01</c>): 9-byte big-endian header followed by JPEG bytes.</item>
/// <item>H.264 Annex-B (kind <c>0x02</c>): 14-byte big-endian header (adds flags + timestampMs) followed by Annex-B NAL units.</item>
/// </list>
/// </summary>
public static class FrameProtocol
{
    public const byte KindJpeg = 0x01;
    public const byte KindH264 = 0x02;

    public const int HeaderSize = 9;
    public const int H264HeaderSize = 14;

    /// <summary>H.264 frame contains an IDR keyframe (with SPS/PPS prepended when available).</summary>
    public const byte H264FlagKeyframe = 0x01;
    /// <summary>Encoder/resolution/SPS/PPS changed; client must reconfigure its decoder on this keyframe.</summary>
    public const byte H264FlagReset = 0x02;

    /// <summary>Builds one JPEG binary frame: kind(1) | seq(4) | width(2) | height(2) | JPEG.</summary>
    public static byte[] BuildFrame(uint seq, int width, int height, ReadOnlySpan<byte> jpeg)
    {
        var frame = new byte[HeaderSize + jpeg.Length];
        frame[0] = KindJpeg;
        BinaryPrimitives.WriteUInt32BigEndian(frame.AsSpan(1, 4), seq);
        BinaryPrimitives.WriteUInt16BigEndian(frame.AsSpan(5, 2), (ushort)Math.Clamp(width, 0, ushort.MaxValue));
        BinaryPrimitives.WriteUInt16BigEndian(frame.AsSpan(7, 2), (ushort)Math.Clamp(height, 0, ushort.MaxValue));
        jpeg.CopyTo(frame.AsSpan(HeaderSize));
        return frame;
    }

    /// <summary>Builds one H.264 binary frame: kind(1) | seq(4) | width(2) | height(2) | flags(1) | timestampMs(4) | Annex-B.</summary>
    public static byte[] BuildH264Frame(uint seq, int width, int height, byte flags, uint timestampMs, ReadOnlySpan<byte> annexB)
    {
        var frame = new byte[H264HeaderSize + annexB.Length];
        frame[0] = KindH264;
        BinaryPrimitives.WriteUInt32BigEndian(frame.AsSpan(1, 4), seq);
        BinaryPrimitives.WriteUInt16BigEndian(frame.AsSpan(5, 2), (ushort)Math.Clamp(width, 0, ushort.MaxValue));
        BinaryPrimitives.WriteUInt16BigEndian(frame.AsSpan(7, 2), (ushort)Math.Clamp(height, 0, ushort.MaxValue));
        frame[9] = flags;
        BinaryPrimitives.WriteUInt32BigEndian(frame.AsSpan(10, 4), timestampMs);
        annexB.CopyTo(frame.AsSpan(H264HeaderSize));
        return frame;
    }

    /// <summary>Parses a JPEG frame header. Returns false when the buffer is too short or the kind is not JPEG.</summary>
    public static bool TryParse(ReadOnlySpan<byte> frame, out byte kind, out uint seq, out int width, out int height, out ReadOnlySpan<byte> jpeg)
    {
        kind = 0; seq = 0; width = 0; height = 0; jpeg = default;
        if (frame.Length < HeaderSize) return false;
        kind = frame[0];
        seq = BinaryPrimitives.ReadUInt32BigEndian(frame.Slice(1, 4));
        width = BinaryPrimitives.ReadUInt16BigEndian(frame.Slice(5, 2));
        height = BinaryPrimitives.ReadUInt16BigEndian(frame.Slice(7, 2));
        jpeg = frame.Slice(HeaderSize);
        return kind == KindJpeg;
    }

    /// <summary>Parses an H.264 frame header. Returns false when the buffer is too short or the kind is not H.264.</summary>
    public static bool TryParseH264(ReadOnlySpan<byte> frame, out uint seq, out int width, out int height, out byte flags, out uint timestampMs, out ReadOnlySpan<byte> annexB)
    {
        seq = 0; width = 0; height = 0; flags = 0; timestampMs = 0; annexB = default;
        if (frame.Length < H264HeaderSize || frame[0] != KindH264) return false;
        seq = BinaryPrimitives.ReadUInt32BigEndian(frame.Slice(1, 4));
        width = BinaryPrimitives.ReadUInt16BigEndian(frame.Slice(5, 2));
        height = BinaryPrimitives.ReadUInt16BigEndian(frame.Slice(7, 2));
        flags = frame[9];
        timestampMs = BinaryPrimitives.ReadUInt32BigEndian(frame.Slice(10, 4));
        annexB = frame.Slice(H264HeaderSize);
        return true;
    }
}
