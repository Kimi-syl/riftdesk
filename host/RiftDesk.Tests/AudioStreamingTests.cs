using System.Buffers.Binary;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using RiftDesk.Core.Audio;
using RiftDesk.Core.Server;
using RiftDesk.Tests.Fakes;
using Xunit;

namespace RiftDesk.Tests;

public class AudioStreamingTests
{
    // ------------------------------------------------------------------ PCM conversion

    [Fact]
    public void Float_stereo_is_converted_to_s16le()
    {
        var input = new byte[4 * 4];
        BinaryPrimitives.WriteSingleLittleEndian(input.AsSpan(0, 4), 0.5f);
        BinaryPrimitives.WriteSingleLittleEndian(input.AsSpan(4, 4), -0.5f);
        BinaryPrimitives.WriteSingleLittleEndian(input.AsSpan(8, 4), 1.0f);
        BinaryPrimitives.WriteSingleLittleEndian(input.AsSpan(12, 4), -1.0f);

        var output = PcmConversion.ToStereo16(input, channels: 2, bitsPerSample: 32, isFloat: true);

        Assert.Equal(8, output.Length);
        Assert.Equal(16384, BinaryPrimitives.ReadInt16LittleEndian(output.AsSpan(0, 2)));
        Assert.Equal(-16384, BinaryPrimitives.ReadInt16LittleEndian(output.AsSpan(2, 2)));
        Assert.Equal(32767, BinaryPrimitives.ReadInt16LittleEndian(output.AsSpan(4, 2)));
        Assert.Equal(-32767, BinaryPrimitives.ReadInt16LittleEndian(output.AsSpan(6, 2)));
    }

    [Fact]
    public void Mono_is_duplicated_to_both_channels()
    {
        var input = new byte[4];
        BinaryPrimitives.WriteInt16LittleEndian(input.AsSpan(0, 2), 1000);
        BinaryPrimitives.WriteInt16LittleEndian(input.AsSpan(2, 2), -2000);

        var output = PcmConversion.ToStereo16(input, channels: 1, bitsPerSample: 16, isFloat: false);

        Assert.Equal(new short[] { 1000, 1000, -2000, -2000 }, ReadShorts(output));
    }

    [Fact]
    public void Multichannel_keeps_the_front_left_right_pair()
    {
        // 4-channel interleaved frame: FL, FR, BL, BR.
        var input = new byte[4 * 2];
        BinaryPrimitives.WriteInt16LittleEndian(input.AsSpan(0, 2), 1000);   // FL
        BinaryPrimitives.WriteInt16LittleEndian(input.AsSpan(2, 2), 4000);   // FR
        BinaryPrimitives.WriteInt16LittleEndian(input.AsSpan(4, 2), 9000);   // BL (ignored)
        BinaryPrimitives.WriteInt16LittleEndian(input.AsSpan(6, 2), 12000);  // BR (ignored)

        var output = PcmConversion.ToStereo16(input, channels: 4, bitsPerSample: 16, isFloat: false);

        Assert.Equal(new short[] { 1000, 4000 }, ReadShorts(output));
    }

    [Fact]
    public void Twenty_four_bit_pcm_is_converted_to_s16()
    {
        // One stereo frame: +full-scale-ish (0x7FFFFF) and -full-scale (0x800000).
        var input = new byte[] { 0xFF, 0xFF, 0x7F, 0x00, 0x00, 0x80 };

        var output = PcmConversion.ToStereo16(input, channels: 2, bitsPerSample: 24, isFloat: false);

        Assert.Equal(new short[] { 32767, -32767 }, ReadShorts(output));
    }

    [Fact]
    public void Partial_frames_and_unknown_formats_are_safe()
    {
        Assert.Empty(PcmConversion.ToStereo16(new byte[] { 1, 2, 3 }, channels: 2, bitsPerSample: 16, isFloat: false));
        Assert.Empty(PcmConversion.ToStereo16(new byte[16], channels: 0, bitsPerSample: 16, isFloat: false));
        Assert.Empty(PcmConversion.ToStereo16(ReadOnlySpan<byte>.Empty, channels: 2, bitsPerSample: 32, isFloat: true));
    }

    // ------------------------------------------------------------------ WebSocket audio

    [Fact]
    public async Task Audio_websocket_streams_pcm_after_hello_and_stops_capture_when_last_listener_leaves()
    {
        var fake = new FakeAudioSource();
        var server = await StartServerAsync(fake);
        try
        {
            // Capture is lazy: nothing starts until a client actually asks for audio.
            Assert.False(server.AudioCapturing);
            Assert.Equal(0, fake.StartCount);

            var token = Pair(server);
            using var ws = new ClientWebSocket();
            await ws.ConnectAsync(AudioUri(server, token), CancellationToken.None);

            var hello = await ReceiveAsync(ws);
            Assert.Equal(WebSocketMessageType.Text, hello.Type);
            using (var doc = JsonDocument.Parse(hello.Data))
            {
                var root = doc.RootElement;
                Assert.Equal("audioHello", root.GetProperty("type").GetString());
                Assert.Equal(48000, root.GetProperty("sampleRate").GetInt32());
                Assert.Equal(2, root.GetProperty("channels").GetInt32());
                Assert.Equal(16, root.GetProperty("bitsPerSample").GetInt32());
                Assert.Equal(20, root.GetProperty("chunkMs").GetInt32());
                Assert.Equal("s16le", root.GetProperty("format").GetString());
            }

            Assert.True(await WaitForAsync(() => fake.StartCount == 1 && server.AudioCapturing && server.AudioListenerCount == 1));

            var chunk = new byte[3840];
            for (int i = 0; i < chunk.Length; i++) chunk[i] = (byte)(i * 31);
            fake.Emit(chunk);

            var audio = await ReceiveAsync(ws);
            Assert.Equal(WebSocketMessageType.Binary, audio.Type);
            Assert.Equal(chunk, audio.Data);

            await ws.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "done", CancellationToken.None);
            Assert.True(await WaitForAsync(() => server.AudioListenerCount == 0 && !server.AudioCapturing && fake.StopCount >= 1));
        }
        finally
        {
            await CleanupAsync(server);
        }
    }

    [Fact]
    public async Task Audio_websocket_requires_a_valid_token()
    {
        var fake = new FakeAudioSource();
        var server = await StartServerAsync(fake);
        try
        {
            Pair(server);
            using var ws = new ClientWebSocket();
            await Assert.ThrowsAnyAsync<WebSocketException>(() => ws.ConnectAsync(AudioUri(server, "not-a-real-token"), CancellationToken.None));
            Assert.False(server.AudioCapturing);
            Assert.Equal(0, fake.StartCount);
            Assert.Equal(0, server.AudioListenerCount);
        }
        finally
        {
            await CleanupAsync(server);
        }
    }

    [Fact]
    public async Task Audio_websocket_is_unavailable_when_host_disabled_sharing()
    {
        var fake = new FakeAudioSource();
        var server = await StartServerAsync(fake, audioEnabled: false);
        try
        {
            var token = Pair(server);
            using var ws = new ClientWebSocket();
            await Assert.ThrowsAnyAsync<WebSocketException>(() => ws.ConnectAsync(AudioUri(server, token), CancellationToken.None));
            Assert.False(server.AudioEnabled);
            Assert.False(server.AudioCapturing);
            Assert.Equal(0, fake.StartCount);
        }
        finally
        {
            await CleanupAsync(server);
        }
    }

    [Fact]
    public async Task Disabling_audio_closes_listeners_notifies_sessions_and_stops_capture()
    {
        var fake = new FakeAudioSource();
        var server = await StartServerAsync(fake);
        try
        {
            var token = Pair(server);
            using var main = new ClientWebSocket();
            await main.ConnectAsync(MainUri(server, token), CancellationToken.None);
            var welcome = await ReceiveTextAsync(main, "\"type\":\"welcome\"");
            using (var doc = JsonDocument.Parse(welcome))
                Assert.True(doc.RootElement.GetProperty("audio").GetBoolean());

            using var audio = new ClientWebSocket();
            await audio.ConnectAsync(AudioUri(server, token), CancellationToken.None);
            var hello = await ReceiveAsync(audio);
            Assert.Equal(WebSocketMessageType.Text, hello.Type);
            Assert.True(await WaitForAsync(() => server.AudioCapturing && fake.StartCount == 1));

            server.SetAudioEnabled(false);
            Assert.False(server.AudioEnabled);

            var state = await ReceiveTextAsync(main, "\"type\":\"audio\"");
            using (var doc = JsonDocument.Parse(state))
                Assert.False(doc.RootElement.GetProperty("enabled").GetBoolean());

            var closed = await ReceiveAsync(audio);
            Assert.Equal(WebSocketMessageType.Close, closed.Type);
            await AckCloseAsync(audio);
            Assert.True(await WaitForAsync(() => !server.AudioCapturing && fake.StopCount >= 1 && server.AudioListenerCount == 0));

            // New listeners are refused while sharing is off.
            using var blocked = new ClientWebSocket();
            await Assert.ThrowsAnyAsync<WebSocketException>(() => blocked.ConnectAsync(AudioUri(server, token), CancellationToken.None));

            server.SetAudioEnabled(true);
            var stateOn = await ReceiveTextAsync(main, "\"type\":\"audio\"");
            using (var doc = JsonDocument.Parse(stateOn))
                Assert.True(doc.RootElement.GetProperty("enabled").GetBoolean());
        }
        finally
        {
            await CleanupAsync(server);
        }
    }

    [Fact]
    public async Task Capture_start_failure_is_reported_and_can_be_retried()
    {
        var fake = new FakeAudioSource { ThrowOnStart = true, StartError = "No playback device." };
        var server = await StartServerAsync(fake);
        try
        {
            var token = Pair(server);
            using (var audio = new ClientWebSocket())
            {
                await audio.ConnectAsync(AudioUri(server, token), CancellationToken.None);
                var error = await ReceiveAsync(audio);
                Assert.Equal(WebSocketMessageType.Text, error.Type);
                using var doc = JsonDocument.Parse(error.Data);
                Assert.Equal("audioError", doc.RootElement.GetProperty("type").GetString());
                Assert.Equal("No playback device.", doc.RootElement.GetProperty("message").GetString());

                var closed = await ReceiveAsync(audio);
                Assert.Equal(WebSocketMessageType.Close, closed.Type);
                await AckCloseAsync(audio);
            }

            Assert.Equal("No playback device.", server.LastAudioError);
            Assert.False(server.AudioCapturing);
            Assert.True(await WaitForAsync(() => server.AudioListenerCount == 0));

            // Once a device is available again, the next listener succeeds without restarting the host.
            fake.ThrowOnStart = false;
            using var retry = new ClientWebSocket();
            await retry.ConnectAsync(AudioUri(server, token), CancellationToken.None);
            var hello = await ReceiveAsync(retry);
            Assert.Equal(WebSocketMessageType.Text, hello.Type);
            using var helloDoc = JsonDocument.Parse(hello.Data);
            Assert.Equal("audioHello", helloDoc.RootElement.GetProperty("type").GetString());
            Assert.True(await WaitForAsync(() => server.AudioCapturing && fake.StartCount == 1));
        }
        finally
        {
            await CleanupAsync(server);
        }
    }

    [Fact]
    public async Task Unexpected_capture_failure_notifies_listeners_and_cleans_up()
    {
        var fake = new FakeAudioSource();
        var server = await StartServerAsync(fake);
        try
        {
            var token = Pair(server);
            using var ws = new ClientWebSocket();
            await ws.ConnectAsync(AudioUri(server, token), CancellationToken.None);
            _ = await ReceiveAsync(ws); // audioHello
            Assert.True(await WaitForAsync(() => server.AudioCapturing));

            fake.Emit(new byte[3840]);
            var chunk = await ReceiveAsync(ws);
            Assert.Equal(WebSocketMessageType.Binary, chunk.Type);

            fake.Fail("device removed");
            var error = await ReceiveAsync(ws);
            Assert.Equal(WebSocketMessageType.Text, error.Type);
            using (var doc = JsonDocument.Parse(error.Data))
            {
                Assert.Equal("audioError", doc.RootElement.GetProperty("type").GetString());
                Assert.Contains("device removed", doc.RootElement.GetProperty("message").GetString());
            }

            var closed = await ReceiveAsync(ws);
            Assert.Equal(WebSocketMessageType.Close, closed.Type);
            await AckCloseAsync(ws);
            Assert.True(await WaitForAsync(() => !server.AudioCapturing && server.AudioListenerCount == 0));
            Assert.Contains("device removed", server.LastAudioError);
        }
        finally
        {
            await CleanupAsync(server);
        }
    }

    // ------------------------------------------------------------------ helpers

    private static short[] ReadShorts(byte[] bytes)
    {
        var result = new short[bytes.Length / 2];
        for (int i = 0; i < result.Length; i++) result[i] = BinaryPrimitives.ReadInt16LittleEndian(bytes.AsSpan(i * 2, 2));
        return result;
    }

    private static async Task<RiftDeskServer> StartServerAsync(FakeAudioSource audio, bool audioEnabled = true)
    {
        var dataDir = Path.Combine(Path.GetTempPath(), "riftdesk-audio-tests-" + Guid.NewGuid().ToString("N"));
        var options = new RiftDeskOptions
        {
            Port = 0,
            BindAddress = "127.0.0.1",
            WebRoot = dataDir,
            DataDirectory = dataDir,
            FixedPin = "246810",
            TailscaleEnabled = false,
            AudioEnabled = audioEnabled,
        };
        return await RiftDeskServer.StartAsync(
            options,
            input: new RecordingInputSink(),
            screen: new FakeScreenSource(),
            tailscaleCli: null,
            audioSourceFactory: () => audio);
    }

    private static async Task CleanupAsync(RiftDeskServer server)
    {
        var dir = server.Options.DataDirectory;
        try { await server.DisposeAsync(); } catch { }
        try { if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true); } catch { }
    }

    private static string Pair(RiftDeskServer server)
    {
        var result = server.Pairing.TryPair(server.Pairing.CurrentPin, "audio-test", "127.0.0.1");
        Assert.True(result.Success);
        return result.Token!;
    }

    private static Uri MainUri(RiftDeskServer server, string token) =>
        new(server.LocalUrl.Replace("http://", "ws://", StringComparison.OrdinalIgnoreCase) + "/ws?token=" + Uri.EscapeDataString(token));

    private static Uri AudioUri(RiftDeskServer server, string token) =>
        new(server.LocalUrl.Replace("http://", "ws://", StringComparison.OrdinalIgnoreCase) + "/ws/audio?token=" + Uri.EscapeDataString(token));

    private static async Task<(WebSocketMessageType Type, byte[] Data)> ReceiveAsync(ClientWebSocket ws, int timeoutSeconds = 5)
    {
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(timeoutSeconds));
        var buffer = new byte[128 * 1024];
        using var ms = new MemoryStream();
        while (true)
        {
            var result = await ws.ReceiveAsync(buffer, cts.Token);
            if (result.MessageType == WebSocketMessageType.Close) return (WebSocketMessageType.Close, Array.Empty<byte>());
            ms.Write(buffer, 0, result.Count);
            if (result.EndOfMessage) return (result.MessageType, ms.ToArray());
        }
    }

    private static async Task<string> ReceiveTextAsync(ClientWebSocket ws, string mustContain, int timeoutSeconds = 5)
    {
        var deadline = DateTime.UtcNow.AddSeconds(timeoutSeconds);
        var seen = new List<string>();
        while (DateTime.UtcNow < deadline)
        {
            var (type, data) = await ReceiveAsync(ws, timeoutSeconds);
            if (type == WebSocketMessageType.Close) throw new Xunit.Sdk.XunitException("Socket closed while waiting for text containing " + mustContain);
            if (type != WebSocketMessageType.Text) continue; // skip screen frames
            var text = Encoding.UTF8.GetString(data);
            if (text.Contains(mustContain, StringComparison.Ordinal)) return text;
            seen.Add(text);
        }
        throw new TimeoutException("Did not receive text containing " + mustContain + ". Texts seen: " + string.Join(" | ", seen));
    }

    private static async Task AckCloseAsync(ClientWebSocket ws)
    {
        try
        {
            if (ws.State == WebSocketState.CloseReceived)
                await ws.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, string.Empty, CancellationToken.None);
        }
        catch { /* already closed */ }
    }

    private static async Task<bool> WaitForAsync(Func<bool> predicate, int timeoutMs = 4000)
    {
        var deadline = Environment.TickCount64 + timeoutMs;
        while (Environment.TickCount64 < deadline)
        {
            if (predicate()) return true;
            await Task.Delay(15);
        }
        return predicate();
    }
}
