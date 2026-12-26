using System.Drawing;
using System.Net;
using RiftDesk.Core.Capture;
using RiftDesk.Core.Input;
using RiftDesk.Core.Protocol;
using RiftDesk.Core.Server;
using Xunit;

namespace RiftDesk.Tests;

public class ProtocolAndCaptureTests
{
    [Fact]
    public void Frame_round_trips_through_the_9_byte_header()
    {
        var jpeg = new byte[] { 0xFF, 0xD8, 1, 2, 3, 0xFF, 0xD9 };
        var frame = FrameProtocol.BuildFrame(0x01020304, 820, 1136, jpeg);

        Assert.Equal(9 + jpeg.Length, frame.Length);
        Assert.Equal(0x01, frame[0]);                       // kind = JPEG
        Assert.Equal(new byte[] { 0x01, 0x02, 0x03, 0x04 }, frame[1..5]);   // big-endian seq
        Assert.Equal(new byte[] { 0x03, 0x34 }, frame[5..7]);              // 820 big-endian
        Assert.Equal(new byte[] { 0x04, 0x70 }, frame[7..9]);              // 1136 big-endian

        Assert.True(FrameProtocol.TryParse(frame, out var kind, out var seq, out var width, out var height, out var payload));
        Assert.Equal(FrameProtocol.KindJpeg, kind);
        Assert.Equal(0x01020304u, seq);
        Assert.Equal(820, width);
        Assert.Equal(1136, height);
        Assert.Equal(jpeg, payload.ToArray());
    }

    [Fact]
    public void Frame_header_handles_extremes()
    {
        var frame = FrameProtocol.BuildFrame(uint.MaxValue, 70000, -5, ReadOnlySpan<byte>.Empty);
        Assert.True(FrameProtocol.TryParse(frame, out _, out var seq, out var width, out var height, out var payload));
        Assert.Equal(uint.MaxValue, seq);
        Assert.Equal(ushort.MaxValue, width);   // clamped to what the 16-bit field can carry
        Assert.Equal(0, height);
        Assert.Equal(0, payload.Length);
    }

    [Fact]
    public void Short_or_unknown_kind_frames_are_rejected()
    {
        Assert.False(FrameProtocol.TryParse(new byte[8], out _, out _, out _, out _, out _));
        var frame = FrameProtocol.BuildFrame(1, 10, 10, new byte[] { 1, 2, 3 });
        frame[0] = 0x02;
        Assert.False(FrameProtocol.TryParse(frame, out var kind, out _, out _, out _, out _));
        Assert.Equal(0x02, kind);
    }

    [Fact]
    public void Jpeg_markers_are_checked()
    {
        Assert.True(JpegInfo.HasJpegMarkers(new byte[] { 0xFF, 0xD8, 0x00, 0xFF, 0xD9 }));
        Assert.False(JpegInfo.HasJpegMarkers(new byte[] { 0xFF, 0xD8, 0x00, 0x00 }));
        Assert.False(JpegInfo.HasJpegMarkers(new byte[] { 0xFF, 0xD8, 0xFF }));   // too short
        Assert.False(JpegInfo.HasJpegMarkers(ReadOnlySpan<byte>.Empty));
        Assert.True(JpegInfo.HasJpegMarkers(new byte[] { 0xFF, 0xD8, 0xFF, 0xD9 }));   // 4 bytes is the minimum accepted
    }

    [Fact]
    public void Jpeg_dimensions_are_read_from_the_sof_marker()
    {
        // SOI, APP0-ish garbage, SOF0 (len 17, precision 8, h=48, w=64, 3 components), EOI.
        var jpeg = new byte[]
        {
            0xFF, 0xD8,
            0xFF, 0xE0, 0x00, 0x04, 0x00, 0x00,
            0xFF, 0xC0, 0x00, 0x11, 0x08, 0x00, 0x30, 0x00, 0x40, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
            0xFF, 0xD9,
        };

        Assert.True(JpegInfo.TryGetSize(jpeg, out var width, out var height));
        Assert.Equal(64, width);
        Assert.Equal(48, height);
    }

    [Theory]
    [InlineData(new byte[0])]
    [InlineData(new byte[] { 0xFF, 0xD8 })]
    [InlineData(new byte[] { 0xFF, 0xD8, 0xFF, 0xD9 })]
    [InlineData(new byte[] { 0x00, 0x00, 0xFF, 0xD8, 0xFF, 0xD9 })]
    public void Non_jpeg_or_markerless_data_has_no_size(byte[] data)
    {
        Assert.False(JpegInfo.TryGetSize(data, out var width, out var height));
        Assert.Equal(0, width);
        Assert.Equal(0, height);
    }

    [Fact]
    public void Absolute_mapping_covers_the_whole_display()
    {
        var display = new Rectangle(0, 0, 820, 1136);
        var virtualScreen = new Rectangle(0, 0, 820, 1136);

        Assert.Equal((0, 0), InputCoordinates.MapToAbsolute(0, 0, display, virtualScreen));
        Assert.Equal((65535, 65535), InputCoordinates.MapToAbsolute(1, 1, display, virtualScreen));
        Assert.Equal((32768, 32768), InputCoordinates.MapToAbsolute(0.5, 0.5, display, virtualScreen));
        // Out-of-range normalized values are clamped, not extrapolated.
        Assert.Equal((0, 0), InputCoordinates.MapToAbsolute(-1, -1, display, virtualScreen));
        Assert.Equal((65535, 65535), InputCoordinates.MapToAbsolute(5, 5, display, virtualScreen));
    }

    [Fact]
    public void Absolute_mapping_respects_display_offset_in_the_virtual_desktop()
    {
        // A 1920x1080 primary at (0,0) with the captured 820x1136 display to its right.
        var display = new Rectangle(1920, 0, 820, 1136);
        var virtualScreen = new Rectangle(0, 0, 2740, 1136);

        var (left, top) = InputCoordinates.MapToAbsolute(0, 0, display, virtualScreen);
        Assert.Equal((int)Math.Round(1920 * 65535.0 / 2739, MidpointRounding.AwayFromZero), left);
        Assert.Equal(0, top);

        var (right, bottom) = InputCoordinates.MapToAbsolute(1, 1, display, virtualScreen);
        Assert.Equal(65535, right);
        Assert.Equal(65535, bottom);

        // A point never leaves the captured display's own rectangle.
        var (midX, midY) = InputCoordinates.MapToAbsolute(0.5, 0.5, display, virtualScreen);
        Assert.InRange(midX, left, right);
        Assert.InRange(midY, top, bottom);
    }

    [Fact]
    public void Absolute_mapping_handles_degenerate_rectangles()
    {
        Assert.Equal((0, 0), InputCoordinates.MapToAbsolute(0.5, 0.5, new Rectangle(0, 0, 0, 0), new Rectangle(0, 0, 100, 100)));
        Assert.Equal((0, 0), InputCoordinates.MapToAbsolute(0.5, 0.5, new Rectangle(0, 0, 1, 1), new Rectangle(0, 0, 1, 1)));
    }

    [Fact]
    public void Wildcard_bind_advertises_loopback_and_only_usable_lan_addresses()
    {
        var urls = ServerUrlBuilder.Build(
            "http", 47800, IPAddress.Any,
            new[] { "192.168.1.20", "169.254.10.20", "127.0.0.1", "10.0.0.5", "192.168.1.20", "not-an-ip" });

        Assert.Equal("http://127.0.0.1:47800", urls.LocalUrl);
        Assert.Equal("http://127.0.0.1:47800", urls.LoopbackUrl);
        Assert.Equal("http://192.168.1.20:47800", urls.PrimaryUrl);
        Assert.Equal(new[] { "http://192.168.1.20:47800", "http://10.0.0.5:47800" }, urls.LanUrls);
        Assert.Equal(new[] { "http://127.0.0.1:47800", "http://192.168.1.20:47800", "http://10.0.0.5:47800" }, urls.Urls);
    }

    [Fact]
    public void Specific_lan_bind_advertises_only_that_endpoint()
    {
        var urls = ServerUrlBuilder.Build(
            "https", 47801, IPAddress.Parse("192.168.1.50"),
            new[] { "10.0.0.5", "192.168.1.20" });

        Assert.Equal("https://192.168.1.50:47801", urls.LocalUrl);
        Assert.Equal(string.Empty, urls.LoopbackUrl);
        Assert.Equal("https://192.168.1.50:47801", urls.PrimaryUrl);
        Assert.Equal(new[] { "https://192.168.1.50:47801" }, urls.LanUrls);
        Assert.Equal(new[] { "https://192.168.1.50:47801" }, urls.Urls);
    }

    [Fact]
    public void Loopback_and_ipv6_binds_are_formatted_as_reachable_urls()
    {
        var v4Loopback = ServerUrlBuilder.Build("http", 47800, IPAddress.Parse("127.0.0.2"));
        Assert.Equal("http://127.0.0.2:47800", v4Loopback.LocalUrl);
        Assert.Equal("http://127.0.0.2:47800", v4Loopback.LoopbackUrl);
        Assert.Empty(v4Loopback.LanUrls);

        var v6Specific = ServerUrlBuilder.Build("http", 47800, IPAddress.Parse("fd00::5"));
        Assert.Equal("http://[fd00::5]:47800", v6Specific.LocalUrl);
        Assert.Equal(string.Empty, v6Specific.LoopbackUrl);
        Assert.Equal(new[] { "http://[fd00::5]:47800" }, v6Specific.LanUrls);

        var v6Any = ServerUrlBuilder.Build(
            "https", 47800, IPAddress.IPv6Any,
            new[] { "fd00::20", "fe80::1", "::1", "192.168.1.20" });
        Assert.Equal("https://[::1]:47800", v6Any.LocalUrl);
        Assert.Equal("https://[fd00::20]:47800", v6Any.PrimaryUrl);
        Assert.Equal(new[] { "https://[fd00::20]:47800" }, v6Any.LanUrls);
    }

    [Fact]
    public void Options_default_to_60_fps_and_accept_2_to_60()
    {
        Assert.Equal(60, new RiftDeskOptions().Fps);
        Assert.Equal(60, new RiftDeskOptions().Normalize().Fps);
        Assert.Equal(60, new RiftDeskOptions { Fps = 60 }.Normalize().Fps);
        Assert.Equal(2, new RiftDeskOptions { Fps = 2 }.Normalize().Fps);
        Assert.Throws<ArgumentException>(() => new RiftDeskOptions { Fps = 61 }.Normalize());
        Assert.Throws<ArgumentException>(() => new RiftDeskOptions { Fps = 1 }.Normalize());
    }

    [Fact]
    public void Gdi_capture_smoke_produces_a_jpeg_when_a_desktop_is_available()
    {
        GdiScreenSource source;
        try
        {
            source = new GdiScreenSource(0);
        }
        catch
        {
            return;   // no interactive desktop: capture is covered by fakes in the integration tests
        }

        using (source)
        {
            Assert.True(source.DisplaySize.Width > 0 && source.DisplaySize.Height > 0);
            byte[] jpeg;
            try
            {
                jpeg = source.CaptureJpeg(50);
            }
            catch
            {
                return;   // a locked or disconnected session can refuse BitBlt; not a product failure
            }

            Assert.True(jpeg.Length > 500, $"JPEG was only {jpeg.Length} bytes");
            Assert.True(JpegInfo.HasJpegMarkers(jpeg));
            Assert.True(JpegInfo.TryGetSize(jpeg, out var width, out var height));
            Assert.Equal(source.DisplaySize.Width, width);
            Assert.Equal(source.DisplaySize.Height, height);
        }
    }
}
