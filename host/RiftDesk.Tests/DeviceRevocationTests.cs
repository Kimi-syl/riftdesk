using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using RiftDesk.Core.Pairing;
using RiftDesk.Core.Server;
using RiftDesk.Tests.Fakes;
using Xunit;

namespace RiftDesk.Tests;

public class DeviceRevocationTests
{
    [Fact]
    public async Task Revoking_one_device_disconnects_only_that_device_and_invalidates_its_token()
    {
        var fakeAudio = new FakeAudioSource();
        var server = await StartServerAsync(fakeAudio);
        try
        {
            var phone = Pair(server, "Phone");
            var tablet = Pair(server, "Tablet");
            var devices = server.Pairing.Devices;
            Assert.Equal(2, devices.Count);
            var phoneId = devices.Single(d => d.ClientName == "Phone").Id;

            using var phoneWs = new ClientWebSocket();
            using var tabletWs = new ClientWebSocket();
            await phoneWs.ConnectAsync(MainUri(server, phone), CancellationToken.None);
            await tabletWs.ConnectAsync(MainUri(server, tablet), CancellationToken.None);
            await ReceiveTextAsync(phoneWs, "\"type\":\"welcome\"");
            await ReceiveTextAsync(tabletWs, "\"type\":\"welcome\"");

            Assert.True(await WaitForAsync(() => server.Clients.Count == 2));
            Assert.Contains(server.Clients, c => c.ClientName == "Phone" && c.DeviceId == phoneId);
            Assert.Contains(server.Clients, c => c.ClientName == "Tablet" && c.DeviceId != phoneId);

            Assert.True(await server.RevokeDeviceAsync(phoneId));

            // The revoked device's socket is closed by the host; the other device keeps working.
            var closed = await ReceiveUntilCloseAsync(phoneWs);
            Assert.True(closed, "revoked device's socket should close");
            Assert.True(await WaitForAsync(() => server.Clients.Count == 1 && server.Clients[0].ClientName == "Tablet"));
            Assert.Single(server.Pairing.Devices);
            Assert.Equal("Tablet", server.Pairing.Devices[0].ClientName);

            // The revoked token is rejected everywhere; the other token still authenticates.
            Assert.Null(server.Pairing.Authenticate(phone));
            Assert.NotNull(server.Pairing.Authenticate(tablet));

            // Tablet still receives screen frames after the revocation (skip the up-front stream status text).
            var frame = await ReceiveBinaryAsync(tabletWs);
            Assert.Equal(WebSocketMessageType.Binary, frame.Type);

            // Revoking an unknown id is a harmless no-op.
            Assert.False(await server.RevokeDeviceAsync("t-does-not-exist"));
            Assert.False(await server.RevokeDeviceAsync(""));

            // Reconnecting with the revoked token fails at the upgrade.
            using var retry = new ClientWebSocket();
            await Assert.ThrowsAnyAsync<WebSocketException>(() => retry.ConnectAsync(MainUri(server, phone), CancellationToken.None));
        }
        finally
        {
            await CleanupAsync(server);
        }
    }

    [Fact]
    public async Task Revoking_all_devices_disconnects_everyone_and_clears_the_pairing_list()
    {
        var fakeAudio = new FakeAudioSource();
        var server = await StartServerAsync(fakeAudio);
        try
        {
            var tokenA = Pair(server, "Phone");
            var tokenB = Pair(server, "Tablet");
            Assert.Equal(2, server.Pairing.DeviceCount);

            using var a = new ClientWebSocket();
            using var b = new ClientWebSocket();
            await a.ConnectAsync(MainUri(server, tokenA), CancellationToken.None);
            await b.ConnectAsync(MainUri(server, tokenB), CancellationToken.None);
            await ReceiveTextAsync(a, "\"type\":\"welcome\"");
            await ReceiveTextAsync(b, "\"type\":\"welcome\"");
            Assert.True(await WaitForAsync(() => server.Clients.Count == 2));

            var removed = await server.RevokeAllDevicesAsync();
            Assert.Equal(2, removed);
            Assert.Equal(0, server.Pairing.DeviceCount);
            Assert.Empty(server.Pairing.Devices);
            Assert.True(await ReceiveUntilCloseAsync(a));
            Assert.True(await ReceiveUntilCloseAsync(b));
            Assert.True(await WaitForAsync(() => server.Clients.Count == 0));

            // A second revoke-all is a no-op.
            Assert.Equal(0, await server.RevokeAllDevicesAsync());
        }
        finally
        {
            await CleanupAsync(server);
        }
    }

    [Fact]
    public async Task Paired_device_records_survive_a_host_restart_and_can_still_be_revoked()
    {
        var dataDir = Path.Combine(Path.GetTempPath(), "riftdesk-revoke-tests-" + Guid.NewGuid().ToString("N"));
        RiftDeskServer? first = null;
        RiftDeskServer? second = null;
        try
        {
            first = await StartServerAsync(new FakeAudioSource(), dataDir);
            Pair(first, "Phone");
            var id = first.Pairing.Devices.Single().Id;
            await first.DisposeAsync();
            first = null;

            second = await StartServerAsync(new FakeAudioSource(), dataDir);
            var reloaded = second.Pairing.Devices.Single();
            Assert.Equal(id, reloaded.Id);
            Assert.Equal("Phone", reloaded.ClientName);
            Assert.True(await second.RevokeDeviceAsync(id));
            Assert.Empty(second.Pairing.Devices);
        }
        finally
        {
            if (first != null) await CleanupAsync(first);
            if (second != null) await CleanupAsync(second);
            try { if (Directory.Exists(dataDir)) Directory.Delete(dataDir, recursive: true); } catch { }
        }
    }

    // ------------------------------------------------------------------ helpers

    private static async Task<RiftDeskServer> StartServerAsync(FakeAudioSource audio, string? dataDir = null)
    {
        dataDir ??= Path.Combine(Path.GetTempPath(), "riftdesk-revoke-tests-" + Guid.NewGuid().ToString("N"));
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
            screen: new FakeScreenSource(),
            audioSourceFactory: () => audio);
    }

    private static async Task CleanupAsync(RiftDeskServer server)
    {
        var dir = server.Options.DataDirectory;
        try { await server.DisposeAsync(); } catch { }
        try { if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true); } catch { }
    }

    private static string Pair(RiftDeskServer server, string name)
    {
        var result = server.Pairing.TryPair(server.Pairing.CurrentPin, name, "127.0.0.1");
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

    private static async Task<(WebSocketMessageType Type, byte[] Data)> ReceiveBinaryAsync(ClientWebSocket ws, int timeoutSeconds = 5)
    {
        var deadline = DateTime.UtcNow.AddSeconds(timeoutSeconds);
        while (DateTime.UtcNow < deadline)
        {
            var message = await ReceiveNextAsync(ws, timeoutSeconds);
            if (message.Type == WebSocketMessageType.Close) return message;
            if (message.Type == WebSocketMessageType.Binary) return message;
        }
        throw new TimeoutException("Did not receive a binary screen frame.");
    }

    private static async Task<string> ReceiveTextAsync(ClientWebSocket ws, string mustContain, int timeoutSeconds = 5)
    {
        var deadline = DateTime.UtcNow.AddSeconds(timeoutSeconds);
        while (DateTime.UtcNow < deadline)
        {
            var (type, data) = await ReceiveNextAsync(ws, timeoutSeconds);
            if (type == WebSocketMessageType.Close) throw new Xunit.Sdk.XunitException("Socket closed while waiting for " + mustContain);
            if (type != WebSocketMessageType.Text) continue;
            var text = Encoding.UTF8.GetString(data);
            if (text.Contains(mustContain, StringComparison.Ordinal)) return text;
        }
        throw new TimeoutException("Did not receive text containing " + mustContain);
    }

    private static async Task<bool> ReceiveUntilCloseAsync(ClientWebSocket ws, int timeoutSeconds = 5)
    {
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(timeoutSeconds));
        var buffer = new byte[128 * 1024];
        try
        {
            while (ws.State == WebSocketState.Open || ws.State == WebSocketState.CloseReceived)
            {
                var result = await ws.ReceiveAsync(buffer, cts.Token);
                if (result.MessageType == WebSocketMessageType.Close)
                {
                    try { if (ws.State == WebSocketState.CloseReceived) await ws.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, string.Empty, CancellationToken.None); } catch { }
                    return true;
                }
            }
            return ws.State == WebSocketState.Closed;
        }
        catch (WebSocketException)
        {
            // An abort still means the host dropped this device.
            return true;
        }
        catch (OperationCanceledException)
        {
            return false;
        }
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
