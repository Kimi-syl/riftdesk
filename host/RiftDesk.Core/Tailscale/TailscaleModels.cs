using System.Text.Json;

namespace RiftDesk.Core.Tailscale;

public enum TailscaleState
{
    Disabled,
    NotInstalled,
    NotConnected,
    Running,
    Error,
}

/// <summary>Operator-facing tailnet status snapshot. Never contains credentials or node keys.</summary>
public sealed record TailscaleStatus(
    TailscaleState State,
    bool Enabled,
    bool ServeConfigured,
    string? BackendState,
    string? HostName,
    string? DnsName,
    string? IPv4,
    string? Url,
    string? DirectUrl,
    string? Error,
    int HttpsPort,
    int PeerCount,
    int DirectPeerCount)
{
    public bool IsRunning => State == TailscaleState.Running;

    public static TailscaleStatus Disabled(int httpsPort) =>
        new(TailscaleState.Disabled, false, false, null, null, null, null, null, null, null, httpsPort, 0, 0);
}

public sealed record TailscaleNodeInfo(
    string BackendState,
    string HostName,
    string DnsName,
    string IPv4,
    bool Online,
    IReadOnlyList<string> CertDomains,
    int PeerCount,
    int DirectPeerCount);

public enum TailscaleServeRouteState
{
    AlreadyConfigured,
    NeedsConfigure,
    PublicFunnel,
    Conflict,
}

public static class TailscaleStatusParser
{
    public static bool TryParse(string json, out TailscaleNodeInfo info, out string error)
    {
        info = new TailscaleNodeInfo(string.Empty, string.Empty, string.Empty, string.Empty, false, Array.Empty<string>(), 0, 0);
        error = string.Empty;
        try
        {
            using var doc = JsonDocument.Parse(json);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                error = "Tailscale status was not a JSON object.";
                return false;
            }

            string backend = GetString(root, "BackendState");
            string hostName = string.Empty;
            string dns = string.Empty;
            string ipv4 = string.Empty;
            bool online = true;
            if (root.TryGetProperty("Self", out var self) && self.ValueKind == JsonValueKind.Object)
            {
                hostName = GetString(self, "HostName");
                dns = TrimDots(GetString(self, "DNSName"));
                if (self.TryGetProperty("Online", out var onlineEl)
                    && onlineEl.ValueKind is JsonValueKind.True or JsonValueKind.False)
                    online = onlineEl.GetBoolean();
                if (self.TryGetProperty("TailscaleIPs", out var ips) && ips.ValueKind == JsonValueKind.Array)
                {
                    foreach (var ip in ips.EnumerateArray())
                    {
                        if (ip.ValueKind == JsonValueKind.String && !ip.GetString()!.Contains(':'))
                        {
                            ipv4 = ip.GetString()!;
                            break;
                        }
                    }
                }
            }

            var certDomains = new List<string>();
            if (root.TryGetProperty("CertDomains", out var domains) && domains.ValueKind == JsonValueKind.Array)
            {
                foreach (var domain in domains.EnumerateArray())
                {
                    if (domain.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(domain.GetString()))
                        certDomains.Add(TrimDots(domain.GetString()!));
                }
            }

            int peerCount = 0;
            int directPeerCount = 0;
            if (root.TryGetProperty("Peer", out var peers) && peers.ValueKind == JsonValueKind.Object)
            {
                foreach (var peer in peers.EnumerateObject())
                {
                    if (peer.Value.ValueKind != JsonValueKind.Object) continue;
                    peerCount++;
                    if (!string.IsNullOrWhiteSpace(GetString(peer.Value, "CurAddr"))) directPeerCount++;
                }
            }

            info = new TailscaleNodeInfo(backend, hostName, dns, ipv4, online, certDomains, peerCount, directPeerCount);
            return true;
        }
        catch (Exception ex) when (ex is JsonException or InvalidOperationException)
        {
            error = "Invalid Tailscale status JSON.";
            return false;
        }
    }

    private static string GetString(JsonElement obj, string name) =>
        obj.TryGetProperty(name, out var el) && el.ValueKind == JsonValueKind.String ? el.GetString() ?? string.Empty : string.Empty;

    private static string TrimDots(string value) => value.Trim().TrimEnd('.');
}

public static class TailscaleServeConfig
{
    public static bool TryEvaluate(
        string json,
        string dnsName,
        int httpsPort,
        string localTargetUrl,
        out TailscaleServeRouteState state,
        out string error)
    {
        state = TailscaleServeRouteState.NeedsConfigure;
        error = string.Empty;
        try
        {
            using var doc = JsonDocument.Parse(json);
            if (doc.RootElement.ValueKind != JsonValueKind.Object)
            {
                error = "Tailscale Serve status was not a JSON object.";
                return false;
            }
            state = Evaluate(doc.RootElement, dnsName, httpsPort, localTargetUrl);
            return true;
        }
        catch (JsonException)
        {
            error = "Invalid Tailscale Serve status JSON.";
            return false;
        }
    }

    public static TailscaleServeRouteState Evaluate(
        JsonElement config,
        string dnsName,
        int httpsPort,
        string localTargetUrl)
    {
        string portKey = httpsPort.ToString(System.Globalization.CultureInfo.InvariantCulture);
        string portSuffix = ":" + portKey;
        dnsName = dnsName.Trim().TrimEnd('.');
        localTargetUrl = localTargetUrl.Trim().TrimEnd('/');

        if (config.TryGetProperty("AllowFunnel", out var funnel) && funnel.ValueKind == JsonValueKind.Object)
        {
            foreach (var entry in funnel.EnumerateObject())
            {
                if (entry.Value.ValueKind == JsonValueKind.True && entry.Name.EndsWith(portSuffix, StringComparison.OrdinalIgnoreCase))
                    return TailscaleServeRouteState.PublicFunnel;
            }
        }

        bool tcpExists = false;
        bool tcpIsHttps = false;
        if (config.TryGetProperty("TCP", out var tcp) && tcp.ValueKind == JsonValueKind.Object
            && tcp.TryGetProperty(portKey, out var tcpEntry))
        {
            tcpExists = true;
            tcpIsHttps = tcpEntry.ValueKind == JsonValueKind.Object
                && tcpEntry.TryGetProperty("HTTPS", out var https) && https.ValueKind == JsonValueKind.True;
        }
        if (tcpExists && !tcpIsHttps) return TailscaleServeRouteState.Conflict;

        int webCount = 0;
        bool hasCurrentDns = false;
        bool allOurs = true;
        if (config.TryGetProperty("Web", out var web) && web.ValueKind == JsonValueKind.Object)
        {
            foreach (var entry in web.EnumerateObject())
            {
                if (!entry.Name.EndsWith(portSuffix, StringComparison.OrdinalIgnoreCase)) continue;
                webCount++;
                if (string.Equals(entry.Name, $"{dnsName}{portSuffix}", StringComparison.OrdinalIgnoreCase)) hasCurrentDns = true;
                if (!IsOwnWebEntry(entry.Value, localTargetUrl)) allOurs = false;
            }
        }

        if (webCount == 0) return tcpExists ? TailscaleServeRouteState.Conflict : TailscaleServeRouteState.NeedsConfigure;
        if (!allOurs) return TailscaleServeRouteState.Conflict;
        return tcpIsHttps && hasCurrentDns
            ? TailscaleServeRouteState.AlreadyConfigured
            : TailscaleServeRouteState.NeedsConfigure;
    }

    private static bool IsOwnWebEntry(JsonElement entry, string localTargetUrl)
    {
        if (entry.ValueKind != JsonValueKind.Object) return false;
        if (!entry.TryGetProperty("Handlers", out var handlers) || handlers.ValueKind != JsonValueKind.Object) return false;
        int count = 0;
        string? proxy = null;
        foreach (var handler in handlers.EnumerateObject())
        {
            count++;
            if (!string.Equals(handler.Name, "/", StringComparison.Ordinal)) return false;
            if (handler.Value.ValueKind != JsonValueKind.Object) return false;
            if (handler.Value.TryGetProperty("Path", out _) || handler.Value.TryGetProperty("Text", out _)) return false;
            if (handler.Value.TryGetProperty("Proxy", out var p) && p.ValueKind == JsonValueKind.String)
                proxy = p.GetString()?.Trim().TrimEnd('/');
        }
        return count == 1 && (string.Equals(proxy, localTargetUrl, StringComparison.OrdinalIgnoreCase)
            || string.Equals(proxy, localTargetUrl.Replace("://127.0.0.1:", "://localhost:", StringComparison.Ordinal), StringComparison.OrdinalIgnoreCase));
    }
}
