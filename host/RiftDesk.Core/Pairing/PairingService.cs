using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace RiftDesk.Core.Pairing;

public enum PairStatus
{
    Success,
    InvalidPin,
    RateLimited,
    PairingDisabled,
}

/// <summary>Outcome of <see cref="PairingService.TryPair"/>.</summary>
public sealed record PairResult(PairStatus Status, string? Token, string? ClientName, int RetryAfterSeconds)
{
    public bool Success => Status == PairStatus.Success;

    internal static PairResult InvalidPin() => new(PairStatus.InvalidPin, null, null, 0);
    internal static PairResult Disabled() => new(PairStatus.PairingDisabled, null, null, 0);
    internal static PairResult Limited(int retryAfterSeconds) => new(PairStatus.RateLimited, null, null, retryAfterSeconds);
}

/// <summary>A paired device as shown to the host operator. Never contains the token or its hash.</summary>
public sealed record PairedDevice(string Id, string ClientName, DateTimeOffset CreatedAt, DateTimeOffset LastSeenAt);

/// <summary>
/// Pairing and token security (protocol §1).
/// <list type="bullet">
/// <item>6-digit PIN, 300 s lifetime, rotated on expiry, on successful pairing and on <see cref="RotatePin"/>.
/// A fixed PIN (dev/QA) never expires and never rotates.</item>
/// <item>Brute-force guard: the 5th failed attempt within 60 s from one IP starts a 60 s lockout; while locked
/// every attempt from that IP (even with the correct PIN) is rejected with <see cref="PairStatus.RateLimited"/>.
/// A successful pairing clears the failure counter for that IP.</item>
/// <item>Tokens: 32 random bytes base64url (43 chars). Only SHA-256(token) is stored, persisted atomically in
/// <c>&lt;data-dir&gt;/state.json</c>. At most 10 active tokens; adding an 11th evicts the oldest.</item>
/// <item>PINs are never persisted. PINs and tokens are never logged by this class.</item>
/// </list>
/// </summary>
public sealed class PairingService : IDisposable
{
    public const int PinLength = 6;
    public const int TokenLength = 43;
    public const int MaxTokens = 10;
    public const int MaxFailedAttempts = 5;
    public const int MaxClientNameLength = 64;

    public static readonly TimeSpan PinLifetime = TimeSpan.FromSeconds(300);
    public static readonly TimeSpan FailureWindow = TimeSpan.FromSeconds(60);
    public static readonly TimeSpan LockoutDuration = TimeSpan.FromSeconds(60);

    private readonly object _gate = new();
    private readonly TimeProvider _clock;
    private readonly string _dataDirectory;
    private readonly string _statePath;
    private readonly string? _fixedPin;
    private readonly List<TokenEntry> _tokens = new();          // oldest first
    private readonly Dictionary<string, List<DateTimeOffset>> _failures = new(StringComparer.Ordinal);
    private readonly Dictionary<string, DateTimeOffset> _lockedUntil = new(StringComparer.Ordinal);
    private string _pin = string.Empty;
    private DateTimeOffset _pinExpiresAt;
    private bool _pairingEnabled;
    private bool _dirty;

    public PairingService(string dataDirectory, string? fixedPin = null, TimeProvider? clock = null, bool pairingEnabled = true)
    {
        if (string.IsNullOrWhiteSpace(dataDirectory)) throw new ArgumentException("A data directory is required.", nameof(dataDirectory));
        if (fixedPin != null && !IsSixDigits(fixedPin))
            throw new ArgumentException("A fixed PIN must be exactly 6 decimal digits.", nameof(fixedPin));

        _dataDirectory = Path.GetFullPath(dataDirectory);
        _statePath = Path.Combine(_dataDirectory, "state.json");
        _clock = clock ?? TimeProvider.System;
        _fixedPin = fixedPin;
        _pairingEnabled = pairingEnabled;

        Load();

        lock (_gate)
        {
            if (_fixedPin != null)
            {
                _pin = _fixedPin;
                _pinExpiresAt = DateTimeOffset.MaxValue;
            }
            else
            {
                _pin = NewPin(previous: null);
                _pinExpiresAt = _clock.GetUtcNow() + PinLifetime;
            }
        }
    }

    /// <summary>Raised when the PIN, token set or pairing-enabled flag changes. May be raised on any thread.</summary>
    public event Action? Changed;

    /// <summary>When false, pairing requests are rejected with 503 (existing tokens keep working).</summary>
    public bool PairingEnabled
    {
        get { lock (_gate) return _pairingEnabled; }
        set
        {
            bool changed;
            lock (_gate)
            {
                changed = _pairingEnabled != value;
                _pairingEnabled = value;
            }
            if (changed) RaiseChanged();
        }
    }

    public bool IsFixedPin => _fixedPin != null;

    /// <summary>True when a fixed dev/QA PIN is in use (never expires, never rotates).</summary>
    public bool FixedPin => IsFixedPin;

    /// <summary>The current PIN. Reading it rotates an expired PIN first.</summary>
    public string CurrentPin
    {
        get
        {
            bool changed = false;
            string pin;
            lock (_gate)
            {
                changed = EnsureFreshLocked(_clock.GetUtcNow());
                pin = _pin;
            }
            if (changed) RaiseChanged();
            return pin;
        }
    }

    /// <summary>When the current PIN expires, or null for a fixed PIN.</summary>
    public DateTimeOffset? PinExpiresAt
    {
        get
        {
            bool changed = false;
            DateTimeOffset? result;
            lock (_gate)
            {
                changed = EnsureFreshLocked(_clock.GetUtcNow());
                result = _fixedPin != null ? null : _pinExpiresAt;
            }
            if (changed) RaiseChanged();
            return result;
        }
    }

    /// <summary>Time left before the PIN rotates; <see cref="TimeSpan.Zero"/> for a fixed PIN.</summary>
    public TimeSpan PinRemaining
    {
        get
        {
            bool changed = false;
            TimeSpan result;
            lock (_gate)
            {
                var now = _clock.GetUtcNow();
                changed = EnsureFreshLocked(now);
                result = _fixedPin != null ? TimeSpan.Zero : (_pinExpiresAt > now ? _pinExpiresAt - now : TimeSpan.Zero);
            }
            if (changed) RaiseChanged();
            return result;
        }
    }

    /// <summary>Snapshot of paired devices (no secrets). Ordered oldest first.</summary>
    public IReadOnlyList<PairedDevice> Devices
    {
        get
        {
            lock (_gate)
                return _tokens.Select(t => new PairedDevice(t.Id, t.ClientName, t.CreatedAt, t.LastSeenAt)).ToList();
        }
    }

    public int DeviceCount
    {
        get { lock (_gate) return _tokens.Count; }
    }

    public int FailureCount(string ipAddress)
    {
        lock (_gate)
            return _failures.TryGetValue(NormalizeIp(ipAddress), out var list) ? list.Count : 0;
    }

    public bool IsLockedOut(string ipAddress, out int retryAfterSeconds)
    {
        var ip = NormalizeIp(ipAddress);
        lock (_gate)
        {
            var now = _clock.GetUtcNow();
            if (_lockedUntil.TryGetValue(ip, out var until) && now < until)
            {
                retryAfterSeconds = Math.Max(1, (int)Math.Ceiling((until - now).TotalSeconds));
                return true;
            }
        }
        retryAfterSeconds = 0;
        return false;
    }

    /// <summary>Rotates the PIN (no-op for a fixed PIN). Returns the current PIN.</summary>
    public string RotatePin()
    {
        string pin;
        bool changed;
        lock (_gate)
        {
            var now = _clock.GetUtcNow();
            if (_fixedPin != null)
            {
                return _pin;
            }
            _pin = NewPin(_pin);
            _pinExpiresAt = now + PinLifetime;
            changed = true;
            pin = _pin;
        }
        if (changed) RaiseChanged();
        return pin;
    }

    /// <summary>Rotates the PIN if it has expired. Returns true when a rotation happened.</summary>
    public void EnsureFresh()
    {
        bool changed;
        lock (_gate) changed = EnsureFreshLocked(_clock.GetUtcNow());
        if (changed) RaiseChanged();
    }

    /// <summary>
    /// Attempts to pair with a PIN. Never throws for wrong/expired PINs: inspect <see cref="PairResult.Status"/>.
    /// On success the returned token is the only time the raw token is available.
    /// </summary>
    public PairResult TryPair(string? pin, string? clientName, string? ipAddress)
    {
        var ip = NormalizeIp(ipAddress);
        var name = NormalizeClientName(clientName);
        bool changed = false;
        PairResult result;

        lock (_gate)
        {
            if (!_pairingEnabled)
            {
                return PairResult.Disabled();
            }

            var now = _clock.GetUtcNow();

            // Lockout check comes before the PIN comparison: a locked IP is rejected even with the correct PIN.
            if (_lockedUntil.TryGetValue(ip, out var until))
            {
                if (now < until)
                {
                    return PairResult.Limited(Math.Max(1, (int)Math.Ceiling((until - now).TotalSeconds)));
                }
                _lockedUntil.Remove(ip);
                _failures.Remove(ip);
            }

            changed |= EnsureFreshLocked(now);

            if (!FixedTimeEquals(_pin, pin ?? string.Empty))
            {
                var list = _failures.TryGetValue(ip, out var existing) ? existing : (_failures[ip] = new List<DateTimeOffset>());
                list.RemoveAll(t => now - t > FailureWindow);
                list.Add(now);
                if (list.Count >= MaxFailedAttempts)
                {
                    // The 5th failure itself is reported as invalid_pin; the lock starts now.
                    _lockedUntil[ip] = now + LockoutDuration;
                    _failures.Remove(ip);
                }
                PruneFailuresLocked(now);
                return PairResult.InvalidPin();
            }

            // Success: clear the failure counter for this IP.
            _failures.Remove(ip);
            _lockedUntil.Remove(ip);

            string token = NewToken();
            while (_tokens.Count >= MaxTokens) _tokens.RemoveAt(0);   // evict the oldest token
            _tokens.Add(new TokenEntry
            {
                Id = NewTokenId(),
                Hash = HashToken(token),
                ClientName = name,
                CreatedAt = now,
                LastSeenAt = now,
            });
            _dirty = true;
            SaveLocked();

            // Single-use PIN: a successful pairing always rotates the PIN and starts a fresh 300 s lifetime.
            // A fixed (--pin) PIN is never rotated.
            if (_fixedPin == null)
            {
                _pin = NewPin(_pin);
                _pinExpiresAt = now + PinLifetime;
            }

            result = new PairResult(PairStatus.Success, token, name, 0);
            changed = true;
        }

        if (changed) RaiseChanged();
        return result;
    }

    /// <summary>True when the token is an active paired token. Updates the device's last-seen time.</summary>
    public bool ValidateToken(string? token) => Authenticate(token) != null;

    /// <summary>
    /// Validates a token and returns the paired device (null when invalid/revoked). The raw token is never stored;
    /// comparison happens on SHA-256 digests with a constant-time compare.
    /// </summary>
    public PairedDevice? Authenticate(string? token)
    {
        if (string.IsNullOrEmpty(token) || token.Length > 512) return null;
        var hash = HashToken(token);
        var hashBytes = Convert.FromBase64String(hash);

        lock (_gate)
        {
            for (int i = 0; i < _tokens.Count; i++)
            {
                var entry = _tokens[i];
                if (entry.Hash.Length != hash.Length) continue;
                var stored = Convert.FromBase64String(entry.Hash);
                if (stored.Length != hashBytes.Length || !CryptographicOperations.FixedTimeEquals(stored, hashBytes)) continue;

                entry.LastSeenAt = _clock.GetUtcNow();
                _dirty = true;
                return new PairedDevice(entry.Id, entry.ClientName, entry.CreatedAt, entry.LastSeenAt);
            }
        }
        return null;
    }

    /// <summary>Revokes one paired device by id. Returns true when a token was removed.</summary>
    public bool RevokeToken(string id)
    {
        bool removed;
        lock (_gate)
        {
            removed = _tokens.RemoveAll(t => string.Equals(t.Id, id, StringComparison.Ordinal)) > 0;
            if (removed) { _dirty = true; SaveLocked(); }
        }
        if (removed) RaiseChanged();
        return removed;
    }

    /// <summary>Revokes every paired device. Returns how many tokens were removed.</summary>
    public int RevokeAll()
    {
        int count;
        lock (_gate)
        {
            count = _tokens.Count;
            _tokens.Clear();
            _dirty = true;
            SaveLocked();
        }
        if (count > 0) RaiseChanged();
        return count;
    }

    /// <summary>Persists pending changes (e.g. last-seen timestamps). Safe to call at any time.</summary>
    public void Flush()
    {
        lock (_gate)
        {
            if (_dirty) SaveLocked();
        }
    }

    public void Dispose() => Flush();

    // ------------------------------------------------------------------ internals

    private bool EnsureFreshLocked(DateTimeOffset now)
    {
        if (_fixedPin != null) return false;
        if (now < _pinExpiresAt) return false;
        _pin = NewPin(_pin);
        _pinExpiresAt = now + PinLifetime;
        return true;
    }

    private void PruneFailuresLocked(DateTimeOffset now)
    {
        if (_failures.Count <= 256) return;
        foreach (var key in _failures.Keys.ToList())
        {
            var list = _failures[key];
            list.RemoveAll(t => now - t > FailureWindow);
            if (list.Count == 0) _failures.Remove(key);
        }
    }

    private static string NewPin(string? previous)
    {
        // 6 random decimal digits, zero padded. Never repeat the PIN being replaced.
        for (int attempt = 0; attempt < 16; attempt++)
        {
            var candidate = RandomNumberGenerator.GetInt32(0, 1_000_000).ToString("D6", System.Globalization.CultureInfo.InvariantCulture);
            if (!string.Equals(candidate, previous, StringComparison.Ordinal)) return candidate;
        }
        return RandomNumberGenerator.GetInt32(0, 1_000_000).ToString("D6", System.Globalization.CultureInfo.InvariantCulture);
    }

    private static string NewToken()
    {
        // 32 random bytes, base64url without padding = 43 characters.
        var bytes = RandomNumberGenerator.GetBytes(32);
        return Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');
    }

    private static string NewTokenId()
    {
        Span<byte> bytes = stackalloc byte[6];
        RandomNumberGenerator.Fill(bytes);
        return "t-" + Convert.ToHexString(bytes).ToLowerInvariant();
    }

    private static string HashToken(string token)
    {
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(token));
        return Convert.ToBase64String(hash);
    }

    private static bool FixedTimeEquals(string expected, string actual)
    {
        // Hash both sides so the comparison is over fixed-length 32-byte digests regardless of input length.
        Span<byte> a = stackalloc byte[32];
        Span<byte> b = stackalloc byte[32];
        SHA256.HashData(Encoding.UTF8.GetBytes(expected), a);
        SHA256.HashData(Encoding.UTF8.GetBytes(actual), b);
        return CryptographicOperations.FixedTimeEquals(a, b);
    }

    private static bool IsSixDigits(string value)
    {
        if (value.Length != PinLength) return false;
        foreach (var ch in value) if (ch < '0' || ch > '9') return false;
        return true;
    }

    private static string NormalizeIp(string? ipAddress) => string.IsNullOrWhiteSpace(ipAddress) ? "unknown" : ipAddress.Trim();

    private static string NormalizeClientName(string? clientName)
    {
        var name = (clientName ?? string.Empty).Trim();
        if (name.Length == 0) return "Remote client";
        if (name.Length > MaxClientNameLength) name = name[..MaxClientNameLength];
        return name;
    }

    private void RaiseChanged()
    {
        try { Changed?.Invoke(); } catch { /* listeners must never break pairing */ }
    }

    // ------------------------------------------------------------------ persistence

    private void Load()
    {
        try
        {
            if (!File.Exists(_statePath)) return;
            var json = File.ReadAllText(_statePath);
            var state = JsonSerializer.Deserialize<StateFile>(json, JsonOptions);
            if (state?.Tokens == null) return;

            foreach (var entry in state.Tokens.OrderBy(t => t.CreatedAt))
            {
                if (entry == null || string.IsNullOrWhiteSpace(entry.Hash)) continue;
                byte[] hashBytes;
                try { hashBytes = Convert.FromBase64String(entry.Hash); } catch { continue; }
                if (hashBytes.Length != 32) continue;
                if (_tokens.Count >= MaxTokens) _tokens.RemoveAt(0);
                _tokens.Add(new TokenEntry
                {
                    Id = string.IsNullOrWhiteSpace(entry.Id) ? NewTokenId() : entry.Id!,
                    Hash = entry.Hash!,
                    ClientName = NormalizeClientName(entry.ClientName),
                    CreatedAt = entry.CreatedAt,
                    LastSeenAt = entry.LastSeenAt,
                });
            }
        }
        catch
        {
            // A missing/corrupt state file must never prevent the host from starting; pair again to recover.
            _tokens.Clear();
        }
    }

    private void SaveLocked()
    {
        try
        {
            Directory.CreateDirectory(_dataDirectory);
            var state = new StateFile
            {
                Version = 1,
                Tokens = _tokens.Select(t => new TokenFile
                {
                    Id = t.Id,
                    Hash = t.Hash,
                    ClientName = t.ClientName,
                    CreatedAt = t.CreatedAt,
                    LastSeenAt = t.LastSeenAt,
                }).ToList(),
            };
            var json = JsonSerializer.Serialize(state, JsonOptions);
            var tempPath = _statePath + ".tmp";
            File.WriteAllText(tempPath, json, new UTF8Encoding(false));
            File.Move(tempPath, _statePath, overwrite: true);   // atomic replace on the same volume
            _dirty = false;
        }
        catch
        {
            // Keep running with in-memory tokens; persistence is retried on the next change/flush.
            _dirty = true;
        }
    }

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        WriteIndented = true,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    private sealed class TokenEntry
    {
        public string Id { get; set; } = string.Empty;
        public string Hash { get; set; } = string.Empty;
        public string ClientName { get; set; } = string.Empty;
        public DateTimeOffset CreatedAt { get; set; }
        public DateTimeOffset LastSeenAt { get; set; }
    }

    private sealed class StateFile
    {
        public int Version { get; set; } = 1;
        public List<TokenFile> Tokens { get; set; } = new();
    }

    private sealed class TokenFile
    {
        public string? Id { get; set; }
        public string? Hash { get; set; }
        public string? ClientName { get; set; }
        public DateTimeOffset CreatedAt { get; set; }
        public DateTimeOffset LastSeenAt { get; set; }
    }
}
