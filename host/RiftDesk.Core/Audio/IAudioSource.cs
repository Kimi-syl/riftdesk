namespace RiftDesk.Core.Audio;

/// <summary>
/// The system-audio capture boundary. <see cref="WasapiLoopbackAudioSource"/> is production
/// (Windows WASAPI loopback of the default playback device); tests use a fake.
/// Every chunk is interleaved stereo 16-bit little-endian PCM at <see cref="SampleRate"/>.
/// </summary>
public interface IAudioSource : IDisposable
{
    /// <summary>Output sample rate in Hz (the capture device mix rate, typically 48000 or 44100).</summary>
    int SampleRate { get; }

    /// <summary>Output channel count (always 2: stereo).</summary>
    int Channels { get; }

    /// <summary>True while the source is actively capturing.</summary>
    bool IsCapturing { get; }

    /// <summary>Last capture error, if any.</summary>
    string? LastError { get; }

    /// <summary>Raised on a capture thread with one chunk of stereo s16le PCM. Never blocks the capture thread.</summary>
    event Action<byte[]>? DataAvailable;

    /// <summary>Raised when capture stops unexpectedly (device removed, format change, etc.).</summary>
    event Action<string>? Failed;

    /// <summary>Starts capturing. Throws <see cref="InvalidOperationException"/> with a friendly reason when no device is usable.</summary>
    void Start();

    /// <summary>Stops capturing and releases the device. Safe to call multiple times.</summary>
    void Stop();
}
