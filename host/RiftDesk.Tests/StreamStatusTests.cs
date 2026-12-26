using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using RiftDesk.Core.Server;
using RiftDesk.Tests.Fakes;
using Xunit;

namespace RiftDesk.Tests;

public class StreamStatusTests
{
    [Fact]
    public async Task Clients_are_told_when_screen_capture_fails_and_recovers()
    {
        var screen = new FakeScreenSource();
        var server = await StartServerAsync(screen);
        try
        {
            var token = Pair(server);
            using var ws = new ClientWebSocket();
            await ws.ConnectAsync(MainUri(server, token), CancellationToken.None);

            var welcome = await ReceiveTextAsync(ws, "\"type\":\"welcome\"");
            Assert.Contains("\"type\":\"welcome\"", welcome);
            // A healthy host announces ok=true right after welcome.
            var okStatus = await ReceiveTextAsync(ws, "\"type\":\"stream\"");
            using (var doc = JsonDocument.Parse(okStatus))
            {
                Assert.True(doc.RootElement.GetProperty("ok").GetBoolean());
                Assert.Equal(JsonValueKind.Null, doc.RootElement.GetProperty("message").ValueKind);
            }

            // Capture starts failing: connected clients get ok=false + the real error message.
            screen.Fail = true;
            var errorStatus = await ReceiveTextAsync(ws, "\"ok\":false");
            using (var doc = JsonDocument.Parse(errorStatus))
            {
                Assert.Equal("stream", doc.RootElement.GetProperty("type").GetString());
                Assert.False(doc.RootElement.GetProperty("ok").GetBoolean());
                Assert.Contains("test capture failure", doc.RootElement.GetProperty("message").GetString());
            }
            Assert.Contains("test capture failure", server.LastCaptureError);

            // A client connecting while capture is broken is told immediately after welcome.
            using (var second = new ClientWebSocket())
            {
                await second.ConnectAsync(MainUri(server, token), CancellationToken.None);
                await ReceiveTextAsync(second, "\"type\":\"welcome\"");
                var initial = await ReceiveTextAsync(second, "\"type\":\"stream\"");
                using var doc = JsonDocument.Parse(initial);
                Assert.False(doc.RootElement.GetProperty("ok").GetBoolean());
                Assert.Contains("test capture failure", doc.RootElement.GetProperty("message").GetString());
            }

            // Recovery: everyone gets ok=true and LastCaptureError clears.
            screen.Fail = false;
            var recovered = await ReceiveTextAsync(ws, "\"ok\":true");
            using (var doc = JsonDocument.Parse(recovered))
            {
                Assert.Equal("stream", doc.RootElement.GetProperty("type").GetString());
                Assert.True(doc.RootElement.GetProperty("ok").GetBoolean());
            }
            Assert.True(await WaitForAsync(() => server.LastCaptureError == null));

            // Frames flow again after recovery.
            var frame = await ReceiveNextAsync(ws);
            Assert.Equal(WebSocketMessageType.Binary, frame.Type);
        }
        finally
        {
            await CleanupAsync(server);
        }
    }

    [Fact]
    public async Task Healthy_hosts_announce_ok_stream_status_on_connect()
    {
        var screen = new FakeScreenSource();
        var server = await StartServerAsync(screen);
        try
        {
            var token = Pair(server);
            using var ws = new ClientWebSocket();
            await ws.ConnectAsync(MainUri(server, token), CancellationToken.None);
            var welcomeText = await ReceiveTextAsync(ws, "\"type\":\"welcome\"");
            using (var welcome = JsonDocument.Parse(welcomeText))
                Assert.Equal(60, welcome.RootElement.GetProperty("stream").GetProperty("fps").GetInt32());
            var status = await ReceiveTextAsync(ws, "\"type\":\"stream\"");
            using var doc = JsonDocument.Parse(status);
            Assert.True(doc.RootElement.GetProperty("ok").GetBoolean());
            Assert.Equal(JsonValueKind.Null, doc.RootElement.GetProperty("message").ValueKind);
        }
        finally
        {
            await CleanupAsync(server);
        }
    }

    // ------------------------------------------------------------------ helpers

    private static async Task<RiftDeskServer> StartServerAsync(FakeScreenSource screen)
    {
        var dataDir = Path.Combine(Path.GetTempPath(), "riftdesk-stream-tests-" + Guid.NewGuid().ToString("N"));
        var options = new RiftDeskOptions
        {
            Port = 0,
            BindAddress = "127.0.0.1",
            WebRoot = dataDir,
            DataDirectory = dataDir,
            FixedPin = "246810",
            TailscaleEnabled = false,
        };
        return await RiftDeskServer.StartAsync(
            options,
            input: new RecordingInputSink(),
            screen: screen,
            audioSourceFactory: () => new FakeAudioSource());
    }

    private static async Task CleanupAsync(RiftDeskServer server)
    {
        var dir = server.Options.DataDirectory;
        try { await server.DisposeAsync(); } catch { }
        try { if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true); } catch { }
    }

    private static string Pair(RiftDeskServer server)
    {
        var result = server.Pairing.TryPair(server.Pairing.CurrentPin, "stream-test", "127.0.0.1");
        Assert.True(result.Success);
        return result.Token!;
    }

    private static Uri MainUri(RiftDeskServer server, string token) =>
        new(server.LocalUrl.Replace("http://", "ws://", StringComparison.OrdinalIgnoreCase) + "/ws?token=" + Uri.EscapeDataString(token));

    private static async Task<(WebSocketMessageType Type, byte[] Data)> ReceiveNextAsync(ClientWebSocket ws, int timeoutSeconds = 5)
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
        while (DateTime.UtcNow < deadline)
        {
            var (type, data) = await ReceiveNextAsync(ws, timeoutSeconds);
            if (type == WebSocketMessageType.Close) throw new Xunit.Sdk.XunitException("Socket closed while waiting for text containing " + mustContain);
            if (type != WebSocketMessageType.Text) continue; // skip screen frames
            var text = Encoding.UTF8.GetString(data);
            if (text.Contains(mustContain, StringComparison.Ordinal)) return text;
        }
        throw new TimeoutException("Did not receive text containing " + mustContain);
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
