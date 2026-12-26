using System.Collections.Concurrent;
using System.Drawing;
using RiftDesk.Core.Audio;
using RiftDesk.Core.Capture;
using RiftDesk.Core.Clipboard;
using RiftDesk.Core.Input;

namespace RiftDesk.Tests.Fakes;

public enum InputEventKind
{
    KeyDown,
    KeyUp,
    ButtonDown,
    ButtonUp,
    MoveAbsolute,
    MoveRelative,
    Wheel,
}

public sealed record InputEvent(
    InputEventKind Kind,
    ScanKey Key = default,
    MouseButton Button = default,
    double X = 0,
    double Y = 0,
    int Dx = 0,
    int Dy = 0,
    int WheelDelta = 0);

/// <summary>Thread-safe recording <see cref="IInputSink"/> so tests never touch the real desktop.</summary>
public sealed class RecordingInputSink : IInputSink
{
    private readonly object _gate = new();
    private readonly List<InputEvent> _events = new();

    public IReadOnlyList<InputEvent> Events
    {
        get { lock (_gate) return _events.ToList(); }
    }

    public int Count
    {
        get { lock (_gate) return _events.Count; }
    }

    public void Clear()
    {
        lock (_gate) _events.Clear();
    }

    public void KeyDown(ScanKey key) => Add(new InputEvent(InputEventKind.KeyDown, Key: key));
    public void KeyUp(ScanKey key) => Add(new InputEvent(InputEventKind.KeyUp, Key: key));
    public void MouseButtonDown(MouseButton button) => Add(new InputEvent(InputEventKind.ButtonDown, Button: button));
    public void MouseButtonUp(MouseButton button) => Add(new InputEvent(InputEventKind.ButtonUp, Button: button));
    public void MouseMoveAbsolute(double x, double y) => Add(new InputEvent(InputEventKind.MoveAbsolute, X: x, Y: y));
    public void MouseMoveRelative(int dx, int dy) => Add(new InputEvent(InputEventKind.MoveRelative, Dx: dx, Dy: dy));
    public void MouseWheel(int deltaY) => Add(new InputEvent(InputEventKind.Wheel, WheelDelta: deltaY));

    private void Add(InputEvent e)
    {
        lock (_gate) _events.Add(e);
    }

    public Task WaitForAsync(Func<IReadOnlyList<InputEvent>, bool> predicate, TimeSpan? timeout = null)
    {
        var limit = timeout ?? TimeSpan.FromSeconds(5);
        var deadline = DateTime.UtcNow + limit;
        while (DateTime.UtcNow < deadline)
        {
            if (predicate(Events)) return Task.CompletedTask;
            Thread.Sleep(10);
        }
        throw new TimeoutException("Timed out waiting for input events. Observed: " + Describe());
    }

    public async Task WaitForCountAsync(int count, TimeSpan? timeout = null)
    {
        await WaitForAsync(events => events.Count >= count, timeout).ConfigureAwait(false);
    }

    public string Describe()
    {
        var events = Events;
        if (events.Count == 0) return "(none)";
        return string.Join(", ", events.Select(e => e.Kind switch
        {
            InputEventKind.KeyDown or InputEventKind.KeyUp => $"{e.Kind}:0x{e.Key.ScanCode:X2}{(e.Key.Extended ? "+ext" : "")}",
            InputEventKind.ButtonDown or InputEventKind.ButtonUp => $"{e.Kind}:{e.Button}",
            InputEventKind.MoveAbsolute => $"{e.Kind}:{e.X:0.###},{e.Y:0.###}",
            InputEventKind.MoveRelative => $"{e.Kind}:{e.Dx},{e.Dy}",
            InputEventKind.Wheel => $"{e.Kind}:{e.WheelDelta}",
            _ => e.Kind.ToString(),
        }));
    }
}

/// <summary>Fake screen: a tiny fixed "JPEG" with a fake 64×48 display size.</summary>
public sealed class FakeScreenSource : IScreenSource
{
    public const int Width = 64;
    public const int Height = 48;

    private int _captures;

    // Minimal JPEG-like payload: SOI + APP0 (JFIF) + EOI. Enough for header/marker assertions.
    private static readonly byte[] Jpeg = BuildFakeJpeg();

    /// <summary>When true, <see cref="CaptureJpeg"/> throws to simulate a failing host capture.</summary>
    public bool Fail { get; set; }

    public Size DisplaySize => new(Width, Height);

    public int CaptureCount => Volatile.Read(ref _captures);

    public byte[] CaptureJpeg(int quality)
    {
        Interlocked.Increment(ref _captures);
        if (Fail) throw new InvalidOperationException("test capture failure");
        return (byte[])Jpeg.Clone();
    }

    private static byte[] BuildFakeJpeg()
    {
        var bytes = new List<byte> { 0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, (byte)'J', (byte)'F', (byte)'I', (byte)'F', 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xFF, 0xD9 };
        return bytes.ToArray();
    }

    public void Dispose() { }
}

/// <summary>Fake system-audio source: lets tests start/stop it and push PCM chunks by hand.</summary>
public sealed class FakeAudioSource : IAudioSource
{
    private readonly object _gate = new();
    private bool _capturing;
    private int _startCount;
    private int _stopCount;

    public int SampleRate { get; set; } = 48000;
    public int Channels => 2;
    public bool IsCapturing { get { lock (_gate) return _capturing; } }
    public string? LastError { get; private set; }
    public bool ThrowOnStart { get; set; }
    public string StartError { get; set; } = "No playback device for test.";
    public int StartCount { get { lock (_gate) return _startCount; } }
    public int StopCount { get { lock (_gate) return _stopCount; } }
    public int EmittedDropped;

    public event Action<byte[]>? DataAvailable;
    public event Action<string>? Failed;

    public void Start()
    {
        lock (_gate)
        {
            if (ThrowOnStart)
            {
                LastError = StartError;
                throw new InvalidOperationException(StartError);
            }
            _startCount++;
            _capturing = true;
        }
    }

    public void Stop()
    {
        lock (_gate)
        {
            if (!_capturing) return;
            _capturing = false;
            _stopCount++;
        }
    }

    public void Dispose() => Stop();

    /// <summary>Pushes one PCM chunk as if the capture device produced it.</summary>
    public void Emit(byte[] chunk)
    {
        if (!IsCapturing) return;
        DataAvailable?.Invoke(chunk);
    }

    /// <summary>Simulates a capture failure (device unplugged, etc.).</summary>
    public void Fail(string message)
    {
        lock (_gate)
        {
            LastError = message;
            _capturing = false;
        }
        Failed?.Invoke(message);
    }
}

/// <summary>Fake text clipboard: records reads/writes and can simulate an unavailable clipboard.</summary>
public sealed class FakeClipboard : IClipboard
{
    private readonly object _gate = new();
    private string? _text;
    private int _getCalls;
    private int _setCalls;
    private readonly List<string> _history = new();

    public bool FailSet { get; set; }

    public string? Text
    {
        get { lock (_gate) return _text; }
        set { lock (_gate) _text = value; }
    }

    public int GetCalls { get { lock (_gate) return _getCalls; } }
    public int SetCalls { get { lock (_gate) return _setCalls; } }
    public IReadOnlyList<string> SetHistory { get { lock (_gate) return _history.ToList(); } }

    public string? GetText()
    {
        lock (_gate)
        {
            _getCalls++;
            return _text;
        }
    }

    public bool SetText(string text)
    {
        lock (_gate)
        {
            _setCalls++;
            if (FailSet) return false;
            _text = text;
            _history.Add(text);
            return true;
        }
    }
}

/// <summary>Deterministic clock for pairing tests.</summary>
public sealed class ManualTimeProvider : TimeProvider
{
    private DateTimeOffset _now;

    public ManualTimeProvider(DateTimeOffset? start = null) => _now = start ?? new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero);

    public override DateTimeOffset GetUtcNow() => _now;

    public void Advance(TimeSpan delta) => _now += delta;
}
