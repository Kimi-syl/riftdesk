namespace RiftDesk.Core.Capture;

/// <summary>Small JPEG helpers: marker checks and SOF dimension parsing for the frame header.</summary>
public static class JpegInfo
{
    /// <summary>True when the buffer starts with SOI (FF D8) and ends with EOI (FF D9).</summary>
    public static bool HasJpegMarkers(ReadOnlySpan<byte> data)
    {
        return data.Length >= 4
            && data[0] == 0xFF && data[1] == 0xD8
            && data[^2] == 0xFF && data[^1] == 0xD9;
    }

    /// <summary>Parses the JPEG pixel size from the first SOF marker (baseline, extended or progressive).</summary>
    public static bool TryGetSize(ReadOnlySpan<byte> jpeg, out int width, out int height)
    {
        width = 0;
        height = 0;
        if (jpeg.Length < 4 || jpeg[0] != 0xFF || jpeg[1] != 0xD8) return false;

        int i = 2;
        while (i + 3 < jpeg.Length)
        {
            if (jpeg[i] != 0xFF) { i++; continue; }
            byte marker = jpeg[i + 1];
            if (marker == 0xFF) { i++; continue; }                  // fill byte
            if (marker == 0xD8 || marker == 0x01 || (marker >= 0xD0 && marker <= 0xD7)) { i += 2; continue; }
            if (marker == 0xD9 || marker == 0xDA) break;            // EOI / start of scan: no SOF ahead
            if (i + 4 > jpeg.Length) break;
            int segmentLength = (jpeg[i + 2] << 8) | jpeg[i + 3];
            if (segmentLength < 2) break;

            bool isSof = marker is 0xC0 or 0xC1 or 0xC2 or 0xC3 or 0xC5 or 0xC6 or 0xC7 or 0xC9 or 0xCA or 0xCB or 0xCD or 0xCE or 0xCF;
            if (isSof)
            {
                if (i + 9 > jpeg.Length) break;
                height = (jpeg[i + 5] << 8) | jpeg[i + 6];
                width = (jpeg[i + 7] << 8) | jpeg[i + 8];
                return width > 0 && height > 0;
            }
            i += 2 + segmentLength;
        }
        return false;
    }
}
