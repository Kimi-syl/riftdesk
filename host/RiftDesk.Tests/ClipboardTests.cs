using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using RiftDesk.Core.Server;
using RiftDesk.Tests.Fakes;
using Xunit;

namespace RiftDesk.Tests;

public class ClipboardTests
{
    [Fact]
    public async Task Clipboard_get_and_set_round_trip_bounded_text()
    {
        var clipboard = new FakeClipboard { Text = "hello from the PC" };
        var server = await StartServerAsync(clipboard);
        try
        {
            var token = Pair(server);
            using var ws = new ClientWebSocket();
            await ws.ConnectAsync(MainUri(server, token), CancellationToken.None);
            var welcome = await ReceiveTextAsync(ws, "\"type\":\"welcome\"");
            using (var doc = JsonDocument.Parse(welcome))
                Assert.True(doc.RootElement.GetProperty("clipboard").GetBoolean());

            await SendAsync(ws, """{"type":"clipboardGet","requestId":"r1"}""");
            var getReply = await ReceiveTextAsync(ws, "\"type\":\"clipboard\"");
            using (var doc = JsonDocument.Parse(getReply))
            {
                var root = doc.RootElement;
                Assert.Equal("clipboard", root.GetProperty("type").GetString());
                Assert.Equal("hello from the PC", root.GetProperty("text").GetString());
                Assert.Equal("r1", root.GetProperty("requestId").GetString());
                Assert.Equal(JsonValueKind.Null, root.GetProperty("error").ValueKind);
                Assert.False(root.GetProperty("truncated").GetBoolean());
            }
            Assert.Equal(1, clipboard.GetCalls);

            await SendAsync(ws, """{"type":"clipboardSet","text":"from the phone","requestId":"r2"}""");
            var setReply = await ReceiveTextAsync(ws, "\"type\":\"clipboardSet\"");
            using (var doc = JsonDocument.Parse(setReply))
            {
                var root = doc.RootElement;
                Assert.True(root.GetProperty("ok").GetBoolean());
                Assert.Equal("r2", root.GetProperty("requestId").GetString());
                Assert.Equal(JsonValueKind.Null, root.GetProperty("error").ValueKind);
            }
            Assert.Equal("from the phone", clipboard.Text);
            Assert.Equal(new[] { "from the phone" }, clipboard.SetHistory);
        }
        finally
        {
            await CleanupAsync(server);
        }
    }

    [Fact]
    public async Task Clipboard_reports_empty_truncated_oversized_and_unavailable_cases()
    {
        var clipboard = new FakeClipboard { Text = null };
        var server = await StartServerAsync(clipboard);
        try
        {
            var token = Pair(server);
            using var ws = new ClientWebSocket();
            await ws.ConnectAsync(MainUri(server, token), CancellationToken.None);
            await ReceiveTextAsync(ws, "\"type\":\"welcome\"");

            // Empty host clipboard.
            await SendAsync(ws, """{"type":"clipboardGet","requestId":"e1"}""");
            using (var doc = JsonDocument.Parse(await ReceiveTextAsync(ws, "\"type\":\"clipboard\"")))
            {
                Assert.Equal("empty", doc.RootElement.GetProperty("error").GetString());
                Assert.Equal(JsonValueKind.Null, doc.RootElement.GetProperty("text").ValueKind);
                Assert.Equal("e1", doc.RootElement.GetProperty("requestId").GetString());
            }

            // Oversized host clipboard is truncated to MaxClipboardChars and flagged.
            clipboard.Text = new string('a', RiftDeskServer.MaxClipboardChars + 500);
            await SendAsync(ws, """{"type":"clipboardGet","requestId":"t1"}""");
            using (var doc = JsonDocument.Parse(await ReceiveTextAsync(ws, "\"type\":\"clipboard\"")))
            {
                Assert.Equal(RiftDeskServer.MaxClipboardChars, doc.RootElement.GetProperty("text").GetString()!.Length);
                Assert.True(doc.RootElement.GetProperty("truncated").GetBoolean());
                Assert.Equal(JsonValueKind.Null, doc.RootElement.GetProperty("error").ValueKind);
            }

            // Oversized client -> host set is rejected without touching the clipboard.
            var tooBig = new string('b', RiftDeskServer.MaxClipboardChars + 1);
            await SendAsync(ws, JsonSerializer.Serialize(new { type = "clipboardSet", text = tooBig, requestId = "big" }));
            using (var doc = JsonDocument.Parse(await ReceiveTextAsync(ws, "\"type\":\"clipboardSet\"")))
            {
                Assert.False(doc.RootElement.GetProperty("ok").GetBoolean());
                Assert.Equal("too_large", doc.RootElement.GetProperty("error").GetString());
                Assert.Equal("big", doc.RootElement.GetProperty("requestId").GetString());
            }
            Assert.Equal(0, clipboard.SetCalls);

            // Exactly at the limit is accepted.
            var atLimit = new string('c', RiftDeskServer.MaxClipboardChars);
            await SendAsync(ws, JsonSerializer.Serialize(new { type = "clipboardSet", text = atLimit, requestId = "max" }));
            using (var doc = JsonDocument.Parse(await ReceiveTextAsync(ws, "\"type\":\"clipboardSet\"")))
                Assert.True(doc.RootElement.GetProperty("ok").GetBoolean());
            Assert.Equal(atLimit, clipboard.Text);

            // Clipboard locked by another app: reported as unavailable, connection stays open.
            clipboard.FailSet = true;
            await SendAsync(ws, """{"type":"clipboardSet","text":"nope","requestId":"u1"}""");
            using (var doc = JsonDocument.Parse(await ReceiveTextAsync(ws, "\"type\":\"clipboardSet\"")))
            {
                Assert.False(doc.RootElement.GetProperty("ok").GetBoolean());
                Assert.Equal("clipboard_unavailable", doc.RootElement.GetProperty("error").GetString());
            }
            clipboard.FailSet = false;

            // The session still answers pings afterwards.
            await SendAsync(ws, """{"type":"ping","t":42}""");
            var pong = await ReceiveTextAsync(ws, "\"type\":\"pong\"");
            Assert.Contains("\"t\":42", pong);
        }
        finally
        {
            await CleanupAsync(server);
        }
    }

    [Fact]
    public async Task Clipboard_is_off_when_disabled_on_the_host()
    {
        var clipboard = new FakeClipboard { Text = "secret" };
        var server = await StartServerAsync(clipboard, clipboardEnabled: false);
        try
        {
            var token = Pair(server);
            using var ws = new ClientWebSocket();
            await ws.ConnectAsync(MainUri(server, token), CancellationToken.None);
            var welcome = await ReceiveTextAsync(ws, "\"type\":\"welcome\"");
            using (var doc = JsonDocument.Parse(welcome))
                Assert.False(doc.RootElement.GetProperty("clipboard").GetBoolean());

            await SendAsync(ws, """{"type":"clipboardGet","requestId":"d1"}""");
            using (var doc = JsonDocument.Parse(await ReceiveTextAsync(ws, "\"type\":\"clipboard\"")))
            {
                Assert.Equal("clipboard_disabled", doc.RootElement.GetProperty("error").GetString());
                Assert.Equal(JsonValueKind.Null, doc.RootElement.GetProperty("text").ValueKind);
            }

            await SendAsync(ws, """{"type":"clipboardSet","text":"x","requestId":"d2"}""");
            using (var doc = JsonDocument.Parse(await ReceiveTextAsync(ws, "\"type\":\"clipboardSet\"")))
            {
                Assert.False(doc.RootElement.GetProperty("ok").GetBoolean());
                Assert.Equal("clipboard_disabled", doc.RootElement.GetProperty("error").GetString());
            }

            Assert.Equal(0, clipboard.GetCalls);
            Assert.Equal(0, clipboard.SetCalls);
            Assert.Equal("secret", clipboard.Text);
        }
        finally
        {
            await CleanupAsync(server);
        }
    }

    // ------------------------------------------------------------------ helpers

    private static async Task<RiftDeskServer> StartServerAsync(FakeClipboard clipboard, bool clipboardEnabled = true)
    {
        var dataDir = Path.Combine(Path.GetTempPath(), "riftdesk-clipboard-tests-" + Guid.NewGuid().ToString("N"));
        var options = new RiftDeskOptions
        {
            Port = 0,
            BindAddress = "127.0.0.1",
            WebRoot = dataDir,
            DataDirectory = dataDir,
            FixedPin = "246810",
            TailscaleEnabled = false,
            ClipboardEnabled = clipboardEnabled,
        };
        return await RiftDeskServer.StartAsync(
            options,
            input: new RecordingInputSink(),
            screen: new FakeScreenSource(),
            audioSourceFactory: () => new FakeAudioSource(),
            clipboard: clipboard);
    }

    private static async Task CleanupAsync(RiftDeskServer server)
    {
        var dir = server.Options.DataDirectory;
        try { await server.DisposeAsync(); } catch { }
        try { if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true); } catch { }
    }

    private static string Pair(RiftDeskServer server)
    {
        var result = server.Pairing.TryPair(server.Pairing.CurrentPin, "clipboard-test", "127.0.0.1");
        Assert.True(result.Success);
        return result.Token!;
    }

    private static Uri MainUri(RiftDeskServer server, string token) =>
        new(server.LocalUrl.Replace("http://", "ws://", StringComparison.OrdinalIgnoreCase) + "/ws?token=" + Uri.EscapeDataString(token));

    private static async Task SendAsync(ClientWebSocket ws, string text)
    {
        var bytes = Encoding.UTF8.GetBytes(text);
        await ws.SendAsync(bytes, WebSocketMessageType.Text, endOfMessage: true, CancellationToken.None);
    }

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
}
