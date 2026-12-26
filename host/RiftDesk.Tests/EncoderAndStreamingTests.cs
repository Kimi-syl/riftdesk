using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Drawing;
using RiftDesk.Core.Capture;
using RiftDesk.Core.Protocol;
using RiftDesk.Core.Server;
using RiftDesk.Tests.Fakes;
using Xunit;

namespace RiftDesk.Tests;

public class EncoderAndStreamingTests
{
    [Fact]
    public void H264_frame_round_trips_through_14_byte_header()
    {
        var payload = new byte[] { 0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xE0, 0x1F, 0x00, 0x00, 0x00, 0x01, 0x65, 0x88 };
        byte flags = FrameProtocol.H264FlagKeyframe | FrameProtocol.H264FlagReset;
        var frame = FrameProtocol.BuildH264Frame(0x11223344, 1920, 1080, flags, 0x01020304, payload);

        Assert.Equal(FrameProtocol.H264HeaderSize + payload.Length, frame.Length);
        Assert.Equal(FrameProtocol.KindH264, frame[0]);
        Assert.True(FrameProtocol.TryParseH264(frame, out var seq, out var w, out var h, out var parsedFlags, out var ts, out var annexB));
        Assert.Equal(0x11223344u, seq);
        Assert.Equal(1920, w);
        Assert.Equal(1080, h);
        Assert.Equal(flags, parsedFlags);
        Assert.Equal(0x01020304u, ts);
        Assert.Equal(payload, annexB.ToArray());

        // JPEG parser must reject H.264 frames.
        Assert.False(FrameProtocol.TryParse(frame, out _, out _, out _, out _, out _));
    }

    [Fact]
    public void Stream_scaling_preserves_aspect_ratio_and_even_dimensions()
    {
        Assert.Equal((1920, 1080), StreamScaling.ComputeTargetSize(1920, 1080, 1920, 1080, requireEven: true));
        Assert.Equal((1920, 1080), StreamScaling.ComputeTargetSize(3840, 2160, 1920, 1080, requireEven: true));
        Assert.Equal((1280, 720), StreamScaling.ComputeTargetSize(2560, 1440, 1280, 720, requireEven: true));
        // Never upscales smaller sources.
        Assert.Equal((800, 600), StreamScaling.ComputeTargetSize(800, 600, 1920, 1080, requireEven: true));
        // Rounds odd dimensions down to even when required for YUV420/H.264.
        Assert.Equal((1366, 768), StreamScaling.ComputeTargetSize(1367, 769, 0, 0, requireEven: true));
        Assert.Equal((1367, 769), StreamScaling.ComputeTargetSize(1367, 769, 0, 0, requireEven: false));
    }

    [Fact]
    public void Downscale_bgra_and_nv12_conversion_produce_expected_pixels()
    {
        // Solid red 4x4 BGRA32 (B=0, G=0, R=255, A=255)
        var src = new byte[4 * 4 * 4];
        for (int i = 0; i < src.Length; i += 4) { src[i] = 0; src[i + 1] = 0; src[i + 2] = 255; src[i + 3] = 255; }

        var dst = new byte[2 * 2 * 4];
        StreamScaling.DownscaleBgra(src, 4, 4, 16, dst, 2, 2, 8);
        Assert.Equal(255, dst[2]); // R channel preserved
        Assert.Equal(0, dst[0]);   // B channel preserved

        var nv12 = new byte[4 * 4 * 3 / 2];
        H264AnnexB.ConvertBgraToNv12(src, 16, nv12, 4, 4);
        // BT.601 studio-swing red: Y ~ 82, U ~ 90, V ~ 240
        Assert.InRange(nv12[0], 78, 86);
        Assert.InRange(nv12[16], 86, 94);     // U
        Assert.InRange(nv12[17], 235, 240);   // V
    }

    [Fact]
    public void AnnexB_caches_and_prepends_sps_pps_onto_keyframes_missing_them()
    {
        byte[]? sps = null;
        byte[]? pps = null;

        var firstKeyframe = new byte[]
        {
            0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xE0, 0x1F, // SPS
            0x00, 0x00, 0x00, 0x01, 0x68, 0xCE, 0x3C, 0x80, // PPS
            0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84,       // IDR
        };
        var out1 = H264AnnexB.EnsureParameterSetsOnKeyframe(firstKeyframe, ref sps, ref pps, out bool kf1);
        Assert.True(kf1);
        Assert.NotNull(sps);
        Assert.NotNull(pps);
        Assert.Equal(firstKeyframe, out1);

        var idrOnly = new byte[] { 0x00, 0x00, 0x00, 0x01, 0x65, 0x99, 0xAA };
        var out2 = H264AnnexB.EnsureParameterSetsOnKeyframe(idrOnly, ref sps, ref pps, out bool kf2);
        Assert.True(kf2);
        Assert.Equal(sps!.Length + pps!.Length + idrOnly.Length, out2.Length);
        Assert.Equal(0x67, out2[4]); // starts with SPS

        var pFrame = new byte[] { 0x00, 0x00, 0x00, 0x01, 0x41, 0x9A, 0x22 };
        var out3 = H264AnnexB.EnsureParameterSetsOnKeyframe(pFrame, ref sps, ref pps, out bool kf3);
        Assert.False(kf3);
        Assert.Equal(pFrame, out3);
    }

    [Fact]
    public async Task Server_negotiates_h264_skips_unchanged_frames_and_honors_requestKeyframe()
    {
        var screen = new FakeRawScreenSource();
        var encoder = new FakeH264Encoder();
        var dataDir = Path.Combine(Path.GetTempPath(), "riftdesk-h264-tests-" + Guid.NewGuid().ToString("N"));
        var options = new RiftDeskOptions
        {
            Port = 0,
            BindAddress = "127.0.0.1",
            WebRoot = dataDir,
            DataDirectory = dataDir,
            FixedPin = "246810",
            TailscaleEnabled = false,
            Fps = 60,
        };
        var server = await RiftDeskServer.StartAsync(
            options,
            input: new RecordingInputSink(),
            screen: screen,
            h264EncoderFactory: _ => encoder);
        try
        {
            Assert.True(server.H264Available);
            var pair = server.Pairing.TryPair(server.Pairing.CurrentPin, "h264-test", "127.0.0.1");
            Assert.True(pair.Success);

            using var ws = new ClientWebSocket();
            var uri = new Uri(server.LocalUrl.Replace("http://", "ws://", StringComparison.OrdinalIgnoreCase) + "/ws?token=" + Uri.EscapeDataString(pair.Token!));
            await ws.ConnectAsync(uri, CancellationToken.None);

            var welcomeText = await ReceiveTextAsync(ws, "\"type\":\"welcome\"");
            using (var doc = JsonDocument.Parse(welcomeText))
            {
                var codecs = doc.RootElement.GetProperty("stream").GetProperty("codecs").EnumerateArray().Select(e => e.GetString()).ToArray();
                Assert.Contains("h264", codecs);
                Assert.Contains("jpeg", codecs);
            }

            // Negotiate H.264 gaming stream.
            var cfg = Encoding.UTF8.GetBytes("{\"type\":\"streamConfig\",\"codec\":\"h264\",\"preset\":\"gaming\",\"fps\":60,\"bitrateKbps\":10000,\"maxWidth\":1920,\"maxHeight\":1080}");
            await ws.SendAsync(cfg, WebSocketMessageType.Text, true, CancellationToken.None);

            var codecText = await ReceiveTextAsync(ws, "\"type\":\"streamCodec\"");
            using (var doc = JsonDocument.Parse(codecText))
            {
                Assert.Equal("h264", doc.RootElement.GetProperty("codec").GetString());
            }

            var frame1 = await ReceiveBinaryKindAsync(ws, FrameProtocol.KindH264);
            Assert.True(FrameProtocol.TryParseH264(frame1, out var seq1, out var w, out var h, out var flags1, out _, out _));
            Assert.Equal(64, w);
            Assert.Equal(48, h);
            Assert.NotEqual(0, flags1 & FrameProtocol.H264FlagKeyframe);
            Assert.Contains("HW", server.ActiveEncoderName);

            // Stop changing frames — server should skip idle encoding!
            screen.Changed = false;
            var skippedBefore = server.FramesSkippedUnchanged;
            await Task.Delay(120);
            Assert.True(server.FramesSkippedUnchanged > skippedBefore);

            // Requesting a keyframe must wake the pump and emit a fresh IDR even while screen is static.
            var req = Encoding.UTF8.GetBytes("{\"type\":\"requestKeyframe\"}");
            await ws.SendAsync(req, WebSocketMessageType.Text, true, CancellationToken.None);

            // Drain any P-frame that was already queued before screen.Changed became false.
            uint seq2 = seq1;
            bool gotRequestedKeyframe = false;
            var kfDeadline = DateTime.UtcNow.AddSeconds(5);
            while (DateTime.UtcNow < kfDeadline)
            {
                var nextFrame = await ReceiveBinaryKindAsync(ws, FrameProtocol.KindH264);
                Assert.True(FrameProtocol.TryParseH264(nextFrame, out var nextSeq, out _, out _, out var nextFlags, out _, out _));
                if (nextSeq > seq1 && (nextFlags & FrameProtocol.H264FlagKeyframe) != 0)
                {
                    seq2 = nextSeq;
                    gotRequestedKeyframe = true;
                    break;
                }
            }
            Assert.True(gotRequestedKeyframe, "Did not receive requested IDR keyframe after requestKeyframe.");
            Assert.True(seq2 > seq1);
        }
        finally
        {
            try { await server.DisposeAsync(); } catch { }
            try { if (Directory.Exists(dataDir)) Directory.Delete(dataDir, true); } catch { }
        }
    }

    [Fact]
    public void MediaFoundation_h264_encoder_produces_valid_annexb_keyframe_when_available()
    {
        MediaFoundationH264Encoder encoder;
        try
        {
            encoder = new MediaFoundationH264Encoder(allowHardware: true);
            encoder.Configure(640, 360, 30, 3000);
        }
        catch
        {
            return; // headless runner without Media Foundation H.264 MFT
        }

        using (encoder)
        {
            var bgra = new byte[640 * 360 * 4];
            for (int i = 0; i < bgra.Length; i += 4)
            {
                bgra[i] = (byte)(i % 255);
                bgra[i + 1] = 120;
                bgra[i + 2] = 200;
                bgra[i + 3] = 255;
            }

            bool gotKeyframe = false;
            for (int f = 0; f < 5; f++)
            {
                if (encoder.Encode(bgra, 640 * 4, 640, 360, (uint)(f * 33), forceKeyframe: f == 0, out var outFrame))
                {
                    if (outFrame.IsKeyframe && outFrame.Data.Length > 10)
                    {
                        gotKeyframe = true;
                        break;
                    }
                }
            }
            Assert.True(gotKeyframe, $"Encoder '{encoder.Name}' (HW={encoder.IsHardware}) did not emit a keyframe.");
        }
    }

    private sealed class FakeRawScreenSource : IRawScreenSource
    {
        private readonly byte[] _buf = new byte[64 * 48 * 4];
        public bool Changed { get; set; } = true;
        public string CaptureBackendName => "FakeRaw";
        public Size DisplaySize => new(64, 48);
        public byte[] CaptureJpeg(int quality) => new byte[] { 0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x02, 0xFF, 0xD9 };
        public RawFrame CaptureRaw(int maxWidth, int maxHeight, bool requireEven = true, bool forceChanged = false) => new()
        {
            Buffer = _buf,
            Width = 64,
            Height = 48,
            Stride = 64 * 4,
            DisplayWidth = 64,
            DisplayHeight = 48,
            TimestampMs = unchecked((uint)Environment.TickCount64),
            Changed = Changed || forceChanged,
        };
        public byte[] EncodeJpeg(RawFrame frame, int quality) => CaptureJpeg(quality);
        public void Dispose() { }
    }

    private sealed class FakeH264Encoder : IH264Encoder
    {
        public string Name => "Fake H.264 (HW)";
        public bool IsHardware => true;
        public int Width { get; private set; }
        public int Height { get; private set; }
        public int Fps { get; private set; }
        public int BitrateKbps { get; private set; }
        private bool _first = true;

        public void Configure(int width, int height, int fps, int bitrateKbps)
        {
            Width = width;
            Height = height;
            Fps = fps;
            BitrateKbps = bitrateKbps;
        }

        public bool Encode(ReadOnlySpan<byte> bgra, int stride, int width, int height, uint timestampMs, bool forceKeyframe, out EncodedH264Frame frame)
        {
            bool kf = _first || forceKeyframe;
            bool reset = _first;
            _first = false;
            var data = kf
                ? new byte[] { 0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xE0, 0x1F, 0x00, 0x00, 0x00, 0x01, 0x65, 0x88 }
                : new byte[] { 0x00, 0x00, 0x00, 0x01, 0x41, 0x9A };
            frame = new EncodedH264Frame(data, kf, reset, timestampMs);
            return true;
        }

        public void Dispose() { }
    }

    private static async Task<string> ReceiveTextAsync(ClientWebSocket ws, string mustContain)
    {
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var buffer = new byte[64 * 1024];
        using var ms = new MemoryStream();
        while (true)
        {
            ms.SetLength(0);
            WebSocketReceiveResult r;
            do
            {
                r = await ws.ReceiveAsync(buffer, cts.Token);
                ms.Write(buffer, 0, r.Count);
            } while (!r.EndOfMessage);
            if (r.MessageType == WebSocketMessageType.Close) throw new Exception("Socket closed");
            if (r.MessageType != WebSocketMessageType.Text) continue;
            var text = Encoding.UTF8.GetString(ms.ToArray());
            if (text.Contains(mustContain, StringComparison.Ordinal)) return text;
        }
    }

    private static async Task<byte[]> ReceiveBinaryKindAsync(ClientWebSocket ws, byte expectedKind)
    {
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var buffer = new byte[64 * 1024];
        using var ms = new MemoryStream();
        while (true)
        {
            ms.SetLength(0);
            WebSocketReceiveResult r;
            do
            {
                r = await ws.ReceiveAsync(buffer, cts.Token);
                ms.Write(buffer, 0, r.Count);
            } while (!r.EndOfMessage);
            if (r.MessageType == WebSocketMessageType.Close) throw new Exception("Socket closed");
            if (r.MessageType != WebSocketMessageType.Binary) continue;
            var data = ms.ToArray();
            if (data.Length > 0 && data[0] == expectedKind) return data;
        }
    }
}
