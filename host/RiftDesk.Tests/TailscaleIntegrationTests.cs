using RiftDesk.Core.Tailscale;
using Xunit;

namespace RiftDesk.Tests;

public class TailscaleIntegrationTests
{
    private const string RunningStatus = """
        {
          "BackendState": "Running",
          "CertDomains": ["tail.ts.net"],
          "Self": {
            "HostName": "gaming-pc",
            "DNSName": "gaming-pc.tail.ts.net.",
            "Online": true,
            "TailscaleIPs": ["100.64.0.10", "fd7a:115c:a1e0::10"]
          },
          "Peer": {
            "p1": { "DNSName": "phone.tail.ts.net.", "CurAddr": "192.168.1.5:41641", "Online": true },
            "p2": { "DNSName": "laptop.tail.ts.net.", "Relay": "fra", "Online": true }
          }
        }
        """;

    private const string EmptyServeStatus = "{}";
    private const string OwnServeStatus = """
        {
          "TCP": { "7443": { "HTTPS": true } },
          "Web": {
            "gaming-pc.tail.ts.net:7443": {
              "Handlers": { "/": { "Proxy": "http://127.0.0.1:47800" } }
            }
          }
        }
        """;

    [Fact]
    public void Status_parser_reads_identity_and_direct_peer_count()
    {
        Assert.True(TailscaleStatusParser.TryParse(RunningStatus, out var info, out var error), error);
        Assert.Equal("Running", info.BackendState);
        Assert.Equal("gaming-pc", info.HostName);
        Assert.Equal("gaming-pc.tail.ts.net", info.DnsName);
        Assert.Equal("100.64.0.10", info.IPv4);
        Assert.True(info.Online);
        Assert.Equal(new[] { "tail.ts.net" }, info.CertDomains);
        Assert.Equal(2, info.PeerCount);
        Assert.Equal(1, info.DirectPeerCount);
    }

    [Fact]
    public async Task Configures_serve_and_removes_only_its_rule_on_stop()
    {
        var cli = new FakeCli(RunningStatus, EmptyServeStatus, Ok());
        using var integration = NewIntegration(cli);

        await integration.StartAsync();

        Assert.Equal(TailscaleState.Running, integration.Status.State);
        Assert.True(integration.Status.ServeConfigured);
        Assert.Equal("https://gaming-pc.tail.ts.net:7443", integration.Status.Url);
        Assert.Equal("http://100.64.0.10:47800", integration.Status.DirectUrl);
        Assert.Contains("serve --bg --https=7443 http://127.0.0.1:47800", cli.Calls);

        await integration.StopAsync();
        Assert.Contains("serve --https=7443 off", cli.Calls);
    }

    [Fact]
    public async Task Reuses_an_existing_matching_serve_rule_without_running_serve_again()
    {
        var cli = new FakeCli(RunningStatus, OwnServeStatus);
        using var integration = NewIntegration(cli);

        await integration.StartAsync();

        Assert.Equal(TailscaleState.Running, integration.Status.State);
        Assert.DoesNotContain(cli.Calls, c => c.StartsWith("serve --bg", StringComparison.Ordinal));

        await integration.StopAsync();
        Assert.DoesNotContain(cli.Calls, c => c.StartsWith("serve --https=", StringComparison.Ordinal) && c.EndsWith(" off", StringComparison.Ordinal));
    }

    [Fact]
    public async Task Refuses_a_port_with_public_funnel_enabled()
    {
        var funnel = """{"AllowFunnel":{"gaming-pc.tail.ts.net:7443":true}}""";
        var cli = new FakeCli(RunningStatus, funnel);
        using var integration = NewIntegration(cli);

        await integration.StartAsync();

        Assert.Equal(TailscaleState.Error, integration.Status.State);
        Assert.Contains("Funnel", integration.Status.Error);
        Assert.DoesNotContain(cli.Calls, c => c.StartsWith("serve --bg", StringComparison.Ordinal));
    }

    [Fact]
    public async Task Refuses_a_port_serving_another_application()
    {
        var conflict = """
            {
              "TCP": { "7443": { "HTTPS": true } },
              "Web": { "gaming-pc.tail.ts.net:7443": { "Handlers": { "/": { "Proxy": "http://127.0.0.1:9999" } } } }
            }
            """;
        var cli = new FakeCli(RunningStatus, conflict);
        using var integration = NewIntegration(cli);

        await integration.StartAsync();

        Assert.Equal(TailscaleState.Error, integration.Status.State);
        Assert.Contains("different application", integration.Status.Error);
        Assert.DoesNotContain(cli.Calls, c => c.StartsWith("serve --bg", StringComparison.Ordinal));
    }

    [Fact]
    public async Task Requires_https_certificates_before_publishing()
    {
        var noCerts = RunningStatus.Replace("\"CertDomains\": [\"tail.ts.net\"],", string.Empty, StringComparison.Ordinal);
        var cli = new FakeCli(noCerts, EmptyServeStatus);
        using var integration = NewIntegration(cli);

        await integration.StartAsync();

        Assert.Equal(TailscaleState.Error, integration.Status.State);
        Assert.Contains("MagicDNS", integration.Status.Error);
        Assert.DoesNotContain(cli.Calls, c => c.StartsWith("serve --bg", StringComparison.Ordinal));
    }

    [Fact]
    public async Task Reports_not_installed_and_not_connected_without_thinking_serve()
    {
        var missing = new FakeCli(RunningStatus, EmptyServeStatus) { Executable = null };
        using (var integration = NewIntegration(missing))
        {
            await integration.StartAsync();
            Assert.Equal(TailscaleState.NotInstalled, integration.Status.State);
        }

        var stopped = new FakeCli("""{"BackendState":"Stopped","Self":{"DNSName":"","TailscaleIPs":[]}}""", EmptyServeStatus);
        using (var integration = NewIntegration(stopped))
        {
            await integration.StartAsync();
            Assert.Equal(TailscaleState.NotConnected, integration.Status.State);
            Assert.Contains("Stopped", integration.Status.Error);
        }
    }

    [Fact]
    public async Task Does_not_publish_when_local_host_is_tls()
    {
        var cli = new FakeCli(RunningStatus, EmptyServeStatus);
        using var integration = new TailscaleIntegration(true, 7443, cli: cli);
        integration.SetTarget(47800, "https", "https://127.0.0.1:47800");

        await integration.StartAsync();

        Assert.Equal(TailscaleState.Error, integration.Status.State);
        Assert.Contains("use HTTP", integration.Status.Error);
        Assert.Equal("https://100.64.0.10:47800", integration.Status.DirectUrl);
        Assert.DoesNotContain(cli.Calls, c => c.StartsWith("serve --bg", StringComparison.Ordinal));
    }

    private static TailscaleIntegration NewIntegration(FakeCli cli)
    {
        var integration = new TailscaleIntegration(true, 7443, cli: cli);
        integration.SetTarget(47800, "http", "http://127.0.0.1:47800");
        return integration;
    }

    private static TailscaleCommandResult Ok(string stdout = "") => new(0, stdout, string.Empty, false, null);

    private sealed class FakeCli : ITailscaleCli
    {
        private readonly Queue<TailscaleCommandResult> _queued;
        public FakeCli(params object[] results) =>
            _queued = new Queue<TailscaleCommandResult>(results.Select(r => r as TailscaleCommandResult ?? Ok((string)r)));

        public string? Executable { get; set; } = @"C:\fake\tailscale.exe";
        public List<string> Calls { get; } = new();

        public string? ResolveExecutable() => Executable;

        public Task<TailscaleCommandResult> RunAsync(string executablePath, IReadOnlyList<string> arguments, CancellationToken ct = default)
        {
            Calls.Add(string.Join(" ", arguments));
            if (arguments.Count >= 2 && arguments[0] == "serve" && arguments[^1] == "off") return Task.FromResult(Ok());
            var result = _queued.Count > 0 ? _queued.Dequeue() : Ok();
            return Task.FromResult(result);
        }
    }
}
