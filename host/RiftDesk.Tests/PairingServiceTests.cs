using System.Text.Json;
using RiftDesk.Core.Pairing;
using RiftDesk.Tests.Fakes;
using Xunit;

namespace RiftDesk.Tests;

public class PairingServiceTests : IDisposable
{
    private readonly string _dir;
    private readonly ManualTimeProvider _clock = new();

    public PairingServiceTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "riftdesk-tests", "pairing-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
    }

    public void Dispose()
    {
        try { if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true); } catch { }
    }

    private PairingService NewService(string? fixedPin = null, bool pairingEnabled = true, string? dir = null)
        => new(dir ?? _dir, fixedPin, _clock, pairingEnabled);

    [Fact]
    public void Generated_pin_is_six_digits_and_has_a_300_second_lifetime()
    {
        using var pairing = NewService();
        var pin = pairing.CurrentPin;

        Assert.Matches("^[0-9]{6}$", pin);
        Assert.False(pairing.IsFixedPin);
        Assert.Equal(_clock.GetUtcNow() + TimeSpan.FromSeconds(300), pairing.PinExpiresAt);
        Assert.Equal(TimeSpan.FromSeconds(300), pairing.PinRemaining);
    }

    [Fact]
    public void Fixed_pin_never_expires_or_rotates()
    {
        using var pairing = NewService(fixedPin: "246810");
        Assert.Equal("246810", pairing.CurrentPin);
        Assert.True(pairing.IsFixedPin);
        Assert.Null(pairing.PinExpiresAt);
        Assert.Equal(TimeSpan.Zero, pairing.PinRemaining);

        _clock.Advance(TimeSpan.FromHours(5));
        Assert.Equal("246810", pairing.CurrentPin);
        Assert.Equal("246810", pairing.RotatePin());
        Assert.Equal("246810", pairing.CurrentPin);

        var result = pairing.TryPair("246810", "QA", "10.0.0.9");
        Assert.True(result.Success);
        Assert.Equal("246810", pairing.CurrentPin);   // fixed PIN does not rotate on success
    }

    [Theory]
    [InlineData("12345")]
    [InlineData("1234567")]
    [InlineData("12345a")]
    [InlineData(" 246810")]
    [InlineData("")]
    public void Invalid_fixed_pins_are_rejected(string fixedPin)
    {
        Assert.Throws<ArgumentException>(() => new PairingService(_dir, fixedPin, _clock));
    }

    [Fact]
    public void Correct_pin_returns_a_43_char_token_and_records_the_device()
    {
        using var pairing = NewService();
        var pin = pairing.CurrentPin;

        var result = pairing.TryPair(pin, "Living room laptop", "192.168.1.20");

        Assert.True(result.Success);
        Assert.Equal(PairStatus.Success, result.Status);
        Assert.NotNull(result.Token);
        Assert.Equal(43, result.Token!.Length);
        Assert.Matches("^[A-Za-z0-9_-]{43}$", result.Token);
        Assert.Equal("Living room laptop", result.ClientName);
        Assert.True(pairing.ValidateToken(result.Token));
        Assert.Equal(1, pairing.DeviceCount);
        Assert.Equal("Living room laptop", pairing.Devices[0].ClientName);
    }

    [Fact]
    public void Wrong_pin_is_rejected_and_no_token_is_created()
    {
        using var pairing = NewService();
        var wrong = pairing.CurrentPin == "000000" ? "111111" : "000000";

        var result = pairing.TryPair(wrong, "attacker", "10.0.0.5");

        Assert.Equal(PairStatus.InvalidPin, result.Status);
        Assert.False(result.Success);
        Assert.Null(result.Token);
        Assert.Equal(0, pairing.DeviceCount);
        Assert.Equal(1, pairing.FailureCount("10.0.0.5"));
    }

    [Fact]
    public void Null_or_garbage_pin_is_rejected_without_throwing()
    {
        using var pairing = NewService();
        Assert.Equal(PairStatus.InvalidPin, pairing.TryPair(null, "x", "1.1.1.1").Status);
        Assert.Equal(PairStatus.InvalidPin, pairing.TryPair("", "x", "1.1.1.1").Status);
        Assert.Equal(PairStatus.InvalidPin, pairing.TryPair("12345678901234567890", "x", "1.1.1.1").Status);
    }

    [Fact]
    public void Pin_rotates_when_it_expires()
    {
        using var pairing = NewService();
        var first = pairing.CurrentPin;
        var changed = 0;
        pairing.Changed += () => changed++;

        _clock.Advance(TimeSpan.FromSeconds(299));
        Assert.Equal(first, pairing.CurrentPin);
        Assert.Equal(TimeSpan.FromSeconds(1), pairing.PinRemaining);

        _clock.Advance(TimeSpan.FromSeconds(1));
        var second = pairing.CurrentPin;
        Assert.NotEqual(first, second);
        Assert.Equal(TimeSpan.FromSeconds(300), pairing.PinRemaining);
        Assert.True(changed >= 1);

        // The old PIN no longer pairs, the new one does.
        Assert.Equal(PairStatus.InvalidPin, pairing.TryPair(first, "old", "10.0.0.1").Status);
        Assert.True(pairing.TryPair(second, "new", "10.0.0.1").Success);
    }

    [Fact]
    public void Successful_pairing_rotates_the_pin()
    {
        using var pairing = NewService();
        var first = pairing.CurrentPin;

        Assert.True(pairing.TryPair(first, "client", "10.0.0.1").Success);

        var second = pairing.CurrentPin;
        Assert.NotEqual(first, second);
        Assert.Equal(PairStatus.InvalidPin, pairing.TryPair(first, "client-2", "10.0.0.1").Status);
        Assert.True(pairing.TryPair(second, "client-2", "10.0.0.1").Success);
        Assert.Equal(2, pairing.DeviceCount);
    }

    [Fact]
    public void RotatePin_changes_the_pin_and_resets_the_lifetime()
    {
        using var pairing = NewService();
        _clock.Advance(TimeSpan.FromSeconds(200));
        var first = pairing.CurrentPin;
        Assert.Equal(TimeSpan.FromSeconds(100), pairing.PinRemaining);

        var second = pairing.RotatePin();

        Assert.NotEqual(first, second);
        Assert.Equal(TimeSpan.FromSeconds(300), pairing.PinRemaining);
        Assert.Equal(second, pairing.CurrentPin);
    }

    [Fact]
    public void Fifth_failure_reports_invalid_pin_and_starts_a_60_second_lockout()
    {
        using var pairing = NewService(fixedPin: "246810");
        for (int i = 0; i < 4; i++)
            Assert.Equal(PairStatus.InvalidPin, pairing.TryPair("000000", "attacker", "10.0.0.5").Status);

        var fifth = pairing.TryPair("000000", "attacker", "10.0.0.5");
        Assert.Equal(PairStatus.InvalidPin, fifth.Status);
        Assert.Equal(0, fifth.RetryAfterSeconds);
        Assert.True(pairing.IsLockedOut("10.0.0.5", out var retry));
        Assert.Equal(60, retry);

        // While locked, even the correct PIN is rejected.
        var correct = pairing.TryPair("246810", "attacker", "10.0.0.5");
        Assert.Equal(PairStatus.RateLimited, correct.Status);
        Assert.InRange(correct.RetryAfterSeconds, 59, 60);
        Assert.Null(correct.Token);

        // Other IPs are unaffected.
        Assert.True(pairing.TryPair("246810", "friend", "10.0.0.6").Success);
    }

    [Fact]
    public void Lockout_expires_after_60_seconds()
    {
        using var pairing = NewService(fixedPin: "246810");
        for (int i = 0; i < 5; i++) pairing.TryPair("000000", "attacker", "10.0.0.5");

        _clock.Advance(TimeSpan.FromSeconds(59));
        Assert.Equal(PairStatus.RateLimited, pairing.TryPair("246810", "attacker", "10.0.0.5").Status);
        Assert.True(pairing.IsLockedOut("10.0.0.5", out var retry));
        Assert.Equal(1, retry);

        _clock.Advance(TimeSpan.FromSeconds(1));
        Assert.False(pairing.IsLockedOut("10.0.0.5", out _));
        Assert.True(pairing.TryPair("246810", "attacker", "10.0.0.5").Success);
    }

    [Fact]
    public void Failures_spread_wider_than_60_seconds_do_not_lock_out()
    {
        using var pairing = NewService(fixedPin: "246810");
        for (int i = 0; i < 4; i++)
        {
            pairing.TryPair("000000", "attacker", "10.0.0.5");
            _clock.Advance(TimeSpan.FromSeconds(30));
        }
        // 4 attempts over 90 s: the oldest fell out of the window, so the 5th is only the 4th counted.
        Assert.Equal(PairStatus.InvalidPin, pairing.TryPair("000000", "attacker", "10.0.0.5").Status);
        Assert.False(pairing.IsLockedOut("10.0.0.5", out _));
        Assert.True(pairing.TryPair("246810", "attacker", "10.0.0.5").Success);
    }

    [Fact]
    public void Successful_pairing_clears_the_failure_counter()
    {
        using var pairing = NewService(fixedPin: "246810");
        for (int i = 0; i < 4; i++) pairing.TryPair("000000", "x", "10.0.0.5");
        Assert.Equal(4, pairing.FailureCount("10.0.0.5"));

        Assert.True(pairing.TryPair("246810", "x", "10.0.0.5").Success);
        Assert.Equal(0, pairing.FailureCount("10.0.0.5"));

        // Four more failures still do not lock out.
        for (int i = 0; i < 4; i++) pairing.TryPair("000000", "x", "10.0.0.5");
        Assert.False(pairing.IsLockedOut("10.0.0.5", out _));
    }

    [Fact]
    public void Unknown_tokens_and_revoked_tokens_are_rejected()
    {
        using var pairing = NewService();
        var token = pairing.TryPair(pairing.CurrentPin, "client", "10.0.0.1").Token!;

        Assert.False(pairing.ValidateToken("not-a-token"));
        Assert.False(pairing.ValidateToken(""));
        Assert.False(pairing.ValidateToken(null));
        Assert.Null(pairing.Authenticate("not-a-token"));

        var device = pairing.Authenticate(token);
        Assert.NotNull(device);
        Assert.Equal("client", device!.ClientName);

        Assert.True(pairing.RevokeToken(device.Id));
        Assert.False(pairing.ValidateToken(token));
        Assert.False(pairing.RevokeToken(device.Id));
        Assert.Equal(0, pairing.DeviceCount);
    }

    [Fact]
    public void RevokeAll_removes_every_token()
    {
        using var pairing = NewService();
        var tokens = new List<string>();
        for (int i = 0; i < 3; i++) tokens.Add(pairing.TryPair(pairing.CurrentPin, "c" + i, "10.0.0.1").Token!);
        Assert.Equal(3, pairing.DeviceCount);

        Assert.Equal(3, pairing.RevokeAll());
        Assert.Equal(0, pairing.RevokeAll());
        Assert.All(tokens, t => Assert.False(pairing.ValidateToken(t)));
    }

    [Fact]
    public void Only_ten_tokens_are_kept_and_the_oldest_is_evicted()
    {
        using var pairing = NewService(fixedPin: "246810");
        var tokens = new List<string>();
        for (int i = 0; i < 12; i++)
        {
            var result = pairing.TryPair("246810", "device-" + i, "10.0.0.1");
            Assert.True(result.Success);
            tokens.Add(result.Token!);
            _clock.Advance(TimeSpan.FromSeconds(1));
        }

        Assert.Equal(PairingService.MaxTokens, pairing.DeviceCount);
        Assert.False(pairing.ValidateToken(tokens[0]));
        Assert.False(pairing.ValidateToken(tokens[1]));
        Assert.True(pairing.ValidateToken(tokens[2]));
        Assert.True(pairing.ValidateToken(tokens[11]));
        Assert.Equal(Enumerable.Range(2, 10).Select(i => "device-" + i), pairing.Devices.Select(d => d.ClientName));
    }

    [Fact]
    public void Pairing_disabled_rejects_pair_requests_but_keeps_existing_tokens()
    {
        using var pairing = NewService(fixedPin: "246810");
        var token = pairing.TryPair("246810", "client", "10.0.0.1").Token!;

        pairing.PairingEnabled = false;
        var result = pairing.TryPair("246810", "new", "10.0.0.1");
        Assert.Equal(PairStatus.PairingDisabled, result.Status);
        Assert.Null(result.Token);
        Assert.True(pairing.ValidateToken(token));

        pairing.PairingEnabled = true;
        Assert.True(pairing.TryPair("246810", "new", "10.0.0.1").Success);
    }

    [Fact]
    public void Blank_client_name_falls_back_and_long_names_are_truncated()
    {
        using var pairing = NewService(fixedPin: "246810");

        Assert.Equal("Remote client", pairing.TryPair("246810", null, "10.0.0.1").ClientName);
        Assert.Equal("Remote client", pairing.TryPair("246810", "   ", "10.0.0.1").ClientName);
        Assert.Equal("padded", pairing.TryPair("246810", "  padded  ", "10.0.0.1").ClientName);

        var longName = new string('x', 100);
        Assert.Equal(new string('x', 64), pairing.TryPair("246810", longName, "10.0.0.1").ClientName);
    }

    [Fact]
    public void Tokens_are_not_stored_in_plaintext_and_persist_across_restart()
    {
        string token;
        using (var pairing = NewService(fixedPin: "246810"))
        {
            token = pairing.TryPair("246810", "persistent", "10.0.0.1").Token!;
        }

        var statePath = Path.Combine(_dir, "state.json");
        Assert.True(File.Exists(statePath));
        var raw = File.ReadAllText(statePath);
        Assert.DoesNotContain(token, raw, StringComparison.Ordinal);
        Assert.DoesNotContain("246810", raw, StringComparison.Ordinal);
        using (var doc = JsonDocument.Parse(raw))
        {
            var entry = doc.RootElement.GetProperty("tokens")[0];
            Assert.Equal("persistent", entry.GetProperty("clientName").GetString());
            var hash = entry.GetProperty("hash").GetString()!;
            Assert.Equal(32, Convert.FromBase64String(hash).Length);
            Assert.StartsWith("t-", entry.GetProperty("id").GetString());
        }

        using var reloaded = NewService(fixedPin: "246810");
        Assert.Equal(1, reloaded.DeviceCount);
        Assert.True(reloaded.ValidateToken(token));
        Assert.Equal("persistent", reloaded.Devices[0].ClientName);
    }

    [Fact]
    public void Corrupt_state_file_is_ignored_and_does_not_prevent_startup()
    {
        File.WriteAllText(Path.Combine(_dir, "state.json"), "{ not valid json !!");
        using var pairing = NewService(fixedPin: "246810");
        Assert.Equal(0, pairing.DeviceCount);
        Assert.True(pairing.TryPair("246810", "client", "10.0.0.1").Success);
    }

    [Fact]
    public void Revoked_tokens_stay_revoked_after_restart()
    {
        string token;
        string id;
        using (var pairing = NewService(fixedPin: "246810"))
        {
            token = pairing.TryPair("246810", "client", "10.0.0.1").Token!;
            id = pairing.Devices[0].Id;
            pairing.RevokeToken(id);
        }

        using var reloaded = NewService(fixedPin: "246810");
        Assert.Equal(0, reloaded.DeviceCount);
        Assert.False(reloaded.ValidateToken(token));
    }

    [Fact]
    public void Failed_pairing_never_rotates_the_pin()
    {
        using var pairing = NewService();
        var pin = pairing.CurrentPin;
        for (int i = 0; i < 3; i++) pairing.TryPair("999999", "x", "10.0.0.1");
        Assert.Equal(pin, pairing.CurrentPin);
    }

    [Fact]
    public void Changed_event_fires_on_pair_rotate_revoke_and_toggle()
    {
        using var pairing = NewService(fixedPin: "246810");
        int count = 0;
        pairing.Changed += () => count++;

        pairing.TryPair("000000", "x", "10.0.0.1");   // failure: no change event
        Assert.Equal(0, count);

        var token = pairing.TryPair("246810", "client", "10.0.0.1").Token!;
        Assert.True(count >= 1);
        int afterPair = count;

        pairing.RevokeToken(pairing.Devices[0].Id);
        Assert.True(count > afterPair);
        Assert.False(pairing.ValidateToken(token));

        int beforeToggle = count;
        pairing.PairingEnabled = false;
        pairing.PairingEnabled = false;
        Assert.Equal(beforeToggle + 1, count);
    }
}
