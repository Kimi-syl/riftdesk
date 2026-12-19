using System.Net;
using System.Net.Sockets;

namespace RiftDesk.Core.Server;

/// <summary>The URLs a running host should advertise, based on its actual bind endpoint.</summary>
public sealed record ServerUrlSet(
    string LocalUrl,
    string LoopbackUrl,
    string PrimaryUrl,
    IReadOnlyList<string> Urls,
    IReadOnlyList<string> LanUrls);

/// <summary>Pure URL selection for <see cref="RiftDeskServer"/> (also covered by unit tests).</summary>
public static class ServerUrlBuilder
{
    public static ServerUrlSet Build(
        string scheme,
        int port,
        IPAddress bindAddress,
        IEnumerable<string>? lanCandidates = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(scheme);
        ArgumentNullException.ThrowIfNull(bindAddress);
        if (port is < 0 or > 65535) throw new ArgumentOutOfRangeException(nameof(port), "Port must be between 0 and 65535.");

        scheme = scheme.Trim().TrimEnd('/', ':').ToLowerInvariant();
        bool ipv4Any = bindAddress.Equals(IPAddress.Any);
        bool ipv6Any = bindAddress.Equals(IPAddress.IPv6Any);
        bool wildcard = ipv4Any || ipv6Any;
        bool loopback = IPAddress.IsLoopback(bindAddress);
        var lan = new List<string>();
        string localUrl;
        string loopbackUrl;

        if (wildcard)
        {
            // Kestrel is listening on every interface of this family. The host itself can use loopback,
            // while other devices must use one of the enumerated LAN addresses.
            var localIp = ipv4Any ? IPAddress.Loopback : IPAddress.IPv6Loopback;
            localUrl = Format(scheme, port, localIp);
            loopbackUrl = localUrl;
            var family = ipv4Any ? AddressFamily.InterNetwork : AddressFamily.InterNetworkV6;
            foreach (var candidate in lanCandidates ?? Array.Empty<string>())
            {
                if (!IPAddress.TryParse(candidate, out var ip)) continue;
                if (ip.AddressFamily != family || !IsUsableLanAddress(ip)) continue;
                var url = Format(scheme, port, ip);
                if (url == localUrl || lan.Contains(url, StringComparer.Ordinal)) continue;
                lan.Add(url);
            }
        }
        else
        {
            // A specific bind IP is the only reachable endpoint. In particular, do not advertise 127.0.0.1
            // when Kestrel was bound to a LAN/Tailscale address, and do not include other NIC addresses.
            localUrl = Format(scheme, port, bindAddress);
            loopbackUrl = loopback ? localUrl : string.Empty;
            if (!loopback) lan.Add(localUrl);
        }

        var urls = new List<string> { localUrl };
        foreach (var url in lan)
        {
            if (!urls.Contains(url, StringComparer.Ordinal)) urls.Add(url);
        }

        var primaryUrl = lan.Count > 0 ? lan[0] : localUrl;
        return new ServerUrlSet(localUrl, loopbackUrl, primaryUrl, urls, lan);
    }

    /// <summary>Formats an endpoint URL, bracketing IPv6 literals.</summary>
    public static string Format(string scheme, int port, IPAddress address)
    {
        var host = address.AddressFamily == AddressFamily.InterNetworkV6
            ? "[" + address + "]"
            : address.ToString();
        return $"{scheme}://{host}:{port}";
    }

    /// <summary>False for loopback, multicast, link-local and IPv4 APIPA addresses that phones cannot use.</summary>
    public static bool IsUsableLanAddress(IPAddress address)
    {
        if (IPAddress.IsLoopback(address)) return false;
        if (address.AddressFamily == AddressFamily.InterNetwork)
        {
            var bytes = address.GetAddressBytes();
            if (bytes[0] == 169 && bytes[1] == 254) return false; // APIPA / link-local
            return true;
        }
        if (address.AddressFamily == AddressFamily.InterNetworkV6)
        {
            if (address.IsIPv6LinkLocal || address.IsIPv6Multicast || address.IsIPv6SiteLocal) return false;
            return true;
        }
        return false;
    }
}
