using System.Buffers.Binary;

namespace RiftDesk.Core.Audio;

/// <summary>
/// Converts common Windows audio mix formats (32-bit float or 8/16/24/32-bit integer PCM, mono or
/// multi-channel) into the single wire format RiftDesk streams: interleaved stereo 16-bit LE PCM
/// at the source's own sample rate.
/// </summary>
public static class PcmConversion
{
    public const int OutputChannels = 2;
    public const int OutputBitsPerSample = 16;

    /// <summary>Converts one buffer of interleaved samples to stereo s16le. Never throws on malformed/partial frames.</summary>
    public static byte[] ToStereo16(ReadOnlySpan<byte> input, int channels, int bitsPerSample, bool isFloat)
    {
        if (channels < 1 || bitsPerSample is not (8 or 16 or 24 or 32)) return Array.Empty<byte>();
        int bytesPerSample = bitsPerSample / 8;
        int frameSize = bytesPerSample * channels;
        int frames = input.Length / frameSize;
        if (frames <= 0) return Array.Empty<byte>();

        var output = new byte[frames * OutputChannels * sizeof(short)];
        int outOffset = 0;
        for (int f = 0; f < frames; f++)
        {
            int frameOffset = f * frameSize;
            float left = ReadSample(input, frameOffset, bitsPerSample, isFloat);
            // Mono is duplicated to both ears; multi-channel keeps the front L/R pair (channels 0 and 1).
            float right = channels == 1 ? left : ReadSample(input, frameOffset + bytesPerSample, bitsPerSample, isFloat);
            WriteS16(output, outOffset, left);
            WriteS16(output, outOffset + 2, right);
            outOffset += 4;
        }
        return output;
    }

    private static float ReadSample(ReadOnlySpan<byte> input, int offset, int bitsPerSample, bool isFloat)
    {
        switch (bitsPerSample)
        {
            case 32 when isFloat:
                return BinaryPrimitives.ReadSingleLittleEndian(input.Slice(offset, 4));
            case 32:
                return BinaryPrimitives.ReadInt32LittleEndian(input.Slice(offset, 4)) / 2147483648f;
            case 24:
            {
                int b0 = input[offset];
                int b1 = input[offset + 1];
                int b2 = input[offset + 2];
                int value = b0 | (b1 << 8) | (b2 << 16);
                if ((value & 0x800000) != 0) value |= unchecked((int)0xFF000000);
                return value / 8388608f;
            }
            case 16:
                return BinaryPrimitives.ReadInt16LittleEndian(input.Slice(offset, 2)) / 32768f;
            case 8:
                // 8-bit PCM is unsigned with a 128 midpoint.
                return (input[offset] - 128) / 128f;
            default:
                return 0f;
        }
    }

    private static void WriteS16(byte[] output, int offset, float sample)
    {
        if (float.IsNaN(sample)) sample = 0f;
        int value = (int)MathF.Round(sample * 32767f, MidpointRounding.AwayFromZero);
        if (value > short.MaxValue) value = short.MaxValue;
        else if (value < short.MinValue) value = short.MinValue;
        BinaryPrimitives.WriteInt16LittleEndian(output.AsSpan(offset, 2), (short)value);
    }
}
