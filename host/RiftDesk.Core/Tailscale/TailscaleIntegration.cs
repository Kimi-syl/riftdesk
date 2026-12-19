namespace RiftDesk.Core.Tailscale;

/// <summary>
/// Optional native Tailscale integration for the Windows host. It uses the installed Tailscale CLI/service:
/// reads tailnet identity from <c>tailscale status --json</c> and publishes the local host through
/// <c>tailscale serve</c> on an explicit HTTPS port. It never enables Funnel or sends data to another cloud.
/// </summary>
public sealed class TailscaleIntegration : IDisposable
{
    private readonly object _gate = new();
    private readonly bool _enabled;
    private readonly int _httpsPort;
    private readonly ITailscaleCli _cli;
    private TailscaleStatus _status;
    private string? _executable;
    private int _hostPort;
    private string _scheme = "http";
    private string _localTargetUrl = string.Empty;
    private bool _serveOwned;

    public TailscaleIntegration(
        bool enabled,
        int httpsPort,
        string? executableOverride = null,
        ITailscaleCli? cli = null)
    {
        if (httpsPort is < 1 or > 65535) throw new ArgumentOutOfRangeException(nameof(httpsPort), "HTTPS port must be between 1 and 65535.");
        _enabled = enabled;
        _httpsPort = httpsPort;
        _cli = cli ?? new SystemTailscaleCli(executableOverride);
        _status = TailscaleStatus.Disabled(httpsPort);
    }

    public TailscaleStatus Status
    {
        get { lock (_gate) return _status; }
    }

    public event Action? Changed;

    /// <summary>Sets the local Kestrel endpoint that Tailscale Serve should proxy to.</summary>
    public void SetTarget(int hostPort, string scheme, string localTargetUrl)
    {
        lock (_gate)
        {
            _hostPort = hostPort;
            _scheme = scheme;
            _localTargetUrl = localTargetUrl.Trim().TrimEnd('/');
        }
    }

    public async Task StartAsync(CancellationToken ct = default)
    {
        if (!_enabled)
        {
            SetStatus(TailscaleStatus.Disabled(_httpsPort));
            return;
        }
        try
        {
            await ConfigureAsync(ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            SetStatus(BaseStatus(TailscaleState.Error, serveConfigured: false, ex.Message));
        }
    }

    public Task RefreshAsync(CancellationToken ct = default) => StartAsync(ct);

    /// <summary>Removes the Serve HTTPS rule we added, best effort, before the host exits.</summary>
    public async Task StopAsync()
    {
        string? exe;
        bool owned;
        lock (_gate)
        {
            exe = _executable;
            owned = _serveOwned;
            _serveOwned = false;
        }
        if (!owned || string.IsNullOrWhiteSpace(exe)) return;
        try
        {
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(2));
            await _cli.RunAsync(exe, new[] { "serve", $"--https={_httpsPort}", "off" }, cts.Token).ConfigureAwait(false);
        }
        catch
        {
            /* Tailscale may already be stopped; the host never depends on cleanup succeeding. */
        }
    }

    public void Dispose() => StopAsync().GetAwaiter().GetResult();

    private async Task ConfigureAsync(CancellationToken ct)
    {
        string? exe = _cli.ResolveExecutable();
        if (string.IsNullOrWhiteSpace(exe))
        {
            SetStatus(TailscaleStatus.Disabled(_httpsPort) with
            {
                State = TailscaleState.NotInstalled,
                Enabled = true,
                Error = "Tailscale for Windows is not installed.",
            });
            return;
        }

        string hostPort;
        string scheme;
        string localTarget;
        lock (_gate)
        {
            _executable = exe;
            hostPort = _hostPort.ToString(System.Globalization.CultureInfo.InvariantCulture);
            scheme = _scheme;
            localTarget = _localTargetUrl;
        }

        var statusResult = await _cli.RunAsync(exe, new[] { "status", "--json" }, ct).ConfigureAwait(false);
        if (!statusResult.Ok)
        {
            SetStatus(TailscaleStatus.Disabled(_httpsPort) with
            {
                State = TailscaleState.NotConnected,
                Enabled = true,
                Error = DescribeFailure("Tailscale is not connected", statusResult),
            });
            return;
        }
        if (!TailscaleStatusParser.TryParse(statusResult.StdOut, out var node, out var parseError))
        {
            SetStatus(TailscaleStatus.Disabled(_httpsPort) with
            {
                State = TailscaleState.Error,
                Enabled = true,
                Error = parseError,
            });
            return;
        }

        _lastNode = node;
        string? directUrl = string.IsNullOrWhiteSpace(node.IPv4) ? null : $"{scheme}://{node.IPv4}:{hostPort}";
        TailscaleStatus BaseStatus(TailscaleState state, bool serveConfigured, string? error) =>
            new(state, true, serveConfigured, node.BackendState, node.HostName, node.DnsName, node.IPv4,
                serveConfigured && !string.IsNullOrWhiteSpace(node.DnsName)
                    ? $"https://{node.DnsName}:{_httpsPort}"
                    : null,
                directUrl, error, _httpsPort, node.PeerCount, node.DirectPeerCount);

        if (!string.Equals(node.BackendState, "Running", StringComparison.OrdinalIgnoreCase))
        {
            SetStatus(BaseStatus(TailscaleState.NotConnected, false,
                $"Tailscale is {node.BackendState}; sign in to Tailscale and connect this PC to your tailnet."));
            return;
        }
        if (!node.Online)
        {
            SetStatus(BaseStatus(TailscaleState.NotConnected, false, "Tailscale is reconnecting..."));
            return;
        }
        if (string.IsNullOrWhiteSpace(node.DnsName))
        {
            SetStatus(BaseStatus(TailscaleState.Error, false,
                "Tailscale DNS name unavailable. Enable MagicDNS in the Tailscale admin console."));
            return;
        }
        if (!localTarget.StartsWith("http://", StringComparison.OrdinalIgnoreCase))
        {
            SetStatus(BaseStatus(TailscaleState.Error, false,
                "Tailscale Serve auto-setup requires the local host to use HTTP (omit --tls-cert). The direct tailnet URL remains available."));
            return;
        }

        var serveStatusResult = await _cli.RunAsync(exe, new[] { "serve", "status", "--json" }, ct).ConfigureAwait(false);
        if (!serveStatusResult.Ok)
        {
            SetStatus(BaseStatus(TailscaleState.Error, false,
                DescribeFailure("Could not read Tailscale Serve configuration", serveStatusResult)));
            return;
        }
        if (!TailscaleServeConfig.TryEvaluate(serveStatusResult.StdOut, node.DnsName, _httpsPort, localTarget,
                out var route, out var serveParseError))
        {
            SetStatus(BaseStatus(TailscaleState.Error, false, serveParseError));
            return;
        }

        switch (route)
        {
            case TailscaleServeRouteState.PublicFunnel:
                SetStatus(BaseStatus(TailscaleState.Error, false,
                    $"Tailscale port {_httpsPort} has public Funnel access enabled; refusing to reuse it."));
                return;
            case TailscaleServeRouteState.Conflict:
                SetStatus(BaseStatus(TailscaleState.Error, false,
                    $"Tailscale port {_httpsPort} already serves a different application."));
                return;
            case TailscaleServeRouteState.AlreadyConfigured:
                SetStatus(BaseStatus(TailscaleState.Running, true, null));
                return;
            case TailscaleServeRouteState.NeedsConfigure:
                break;
        }

        if (node.CertDomains.Count == 0)
        {
            SetStatus(BaseStatus(TailscaleState.Error, false,
                "Enable MagicDNS and HTTPS Certificates in your Tailscale Admin Console, then click Apply to retry."));
            return;
        }

        var serveArgs = new[] { "serve", "--bg", $"--https={_httpsPort}", localTarget };
        var serveResult = await _cli.RunAsync(exe, serveArgs, ct).ConfigureAwait(false);
        if (!serveResult.Ok)
        {
            SetStatus(BaseStatus(TailscaleState.Error, false,
                DescribeFailure("Tailscale Serve could not publish RiftDesk", serveResult)));
            return;
        }
        lock (_gate) _serveOwned = true;
        SetStatus(BaseStatus(TailscaleState.Running, true, null));
    }

    private TailscaleNodeInfo? _lastNode;

    private TailscaleStatus BaseStatus(TailscaleState state, bool serveConfigured, string? error)
    {
        lock (_gate)
        {
            var node = _lastNode;
            string? url = serveConfigured && node != null && !string.IsNullOrWhiteSpace(node.DnsName)
                ? $"https://{node.DnsName}:{_httpsPort}"
                : null;
            string? direct = node != null && !string.IsNullOrWhiteSpace(node.IPv4) && _hostPort > 0
                ? $"{_scheme}://{node.IPv4}:{_hostPort}"
                : null;
            return new TailscaleStatus(state, true, serveConfigured, node?.BackendState, node?.HostName,
                node?.DnsName, node?.IPv4, url, direct, error, _httpsPort, node?.PeerCount ?? 0,
                node?.DirectPeerCount ?? 0);
        }
    }

    private void SetStatus(TailscaleStatus next)
    {
        bool changed;
        lock (_gate)
        {
            changed = _status != next;
            _status = next;
        }
        if (changed)
        {
            try { Changed?.Invoke(); } catch { }
        }
    }

    private static string DescribeFailure(string prefix, TailscaleCommandResult result)
    {
        if (!string.IsNullOrWhiteSpace(result.Failure)) return $"{prefix}: {result.Failure}";
        var detail = result.StdErr.Trim();
        if (detail.Length > 300) detail = detail[..300];
        return detail.Length > 0 ? $"{prefix}: {detail}" : $"{prefix} (exit {result.ExitCode}).";
    }
}
