using System.Buffers.Binary;

namespace RiftDesk.Core.Protocol;

/// <summary>Binary frame format (protocol §2.2): 9-byte big-endian header followed by JPEG bytes.</summary>
public static class FrameProtocol
{
    public const byte KindJpeg = 0x01;
    public const int HeaderSize = 9;

    /// <summary>Builds one binary frame: kind(1) | seq(4) | width(2) | height(2) | JPEG.</summary>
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

    /// <summary>Parses a frame header. Returns false when the buffer is too short or the kind is unknown.</summary>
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
}
