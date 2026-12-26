using NAudio.Wave;

namespace RiftDesk.Core.Audio;

/// <summary>
/// Captures everything the Windows default playback device is playing (system sound / game audio)
/// using WASAPI loopback, and emits 20 ms chunks of interleaved stereo 16-bit PCM.
/// Low latency: no encoding, no buffering beyond one chunk; the device mix sample rate is kept.
/// </summary>
public sealed class WasapiLoopbackAudioSource : IAudioSource
{
    public const int ChunkMilliseconds = 20;

    private readonly object _gate = new();
    private WasapiLoopbackCapture? _capture;
    private readonly MemoryStream _pending = new();
    private int _chunkBytes;
    private int _sampleRate = 48000;
    private int _sourceChannels;
    private int _sourceBitsPerSample;
    private bool _sourceIsFloat;
    private bool _stopping;
    private volatile bool _capturing;

    public int SampleRate
    {
        get { lock (_gate) return _sampleRate; }
    }

    public int Channels => PcmConversion.OutputChannels;

    public bool IsCapturing => _capturing;

    public string? LastError { get; private set; }

    public event Action<byte[]>? DataAvailable;
    public event Action<string>? Failed;

    public void Start()
    {
        lock (_gate)
        {
            if (_capture != null) return;
            LastError = null;

            WasapiLoopbackCapture capture;
            try
            {
                capture = new WasapiLoopbackCapture();
            }
            catch (Exception ex)
            {
                LastError = "No Windows playback device is available for audio capture (" + ex.Message + ").";
                throw new InvalidOperationException(LastError, ex);
            }

            try
            {
                var format = capture.WaveFormat;
                if (format.SampleRate is < 8000 or > 192000 || format.Channels < 1)
                    throw new InvalidOperationException("Unsupported audio capture format (" + format.SampleRate + " Hz, " + format.Channels + " channels).");

                _sampleRate = format.SampleRate;
                _sourceChannels = format.Channels;
                _sourceBitsPerSample = format.BitsPerSample;
                _sourceIsFloat = format.Encoding == WaveFormatEncoding.IeeeFloat;
                if (!_sourceIsFloat && format.Encoding != WaveFormatEncoding.Pcm)
                    throw new InvalidOperationException("Unsupported audio capture encoding: " + format.Encoding + ".");
                _chunkBytes = (int)Math.Max(4, (long)_sampleRate * PcmConversion.OutputChannels * 2 * ChunkMilliseconds / 1000);
                _pending.SetLength(0);
                _stopping = false;
                _capture = capture;
                capture.DataAvailable += OnDataAvailable;
                capture.RecordingStopped += OnRecordingStopped;
                capture.StartRecording();
                _capturing = true;
            }
            catch (Exception ex)
            {
                try { capture.DataAvailable -= OnDataAvailable; } catch { }
                try { capture.RecordingStopped -= OnRecordingStopped; } catch { }
                try { capture.Dispose(); } catch { }
                _capture = null;
                _capturing = false;
                LastError = ex is InvalidOperationException && ex.Message.StartsWith("Unsupported", StringComparison.Ordinal)
                    ? ex.Message
                    : "Could not start system audio capture: " + ex.Message;
                throw new InvalidOperationException(LastError, ex);
            }
        }
    }

    public void Stop()
    {
        WasapiLoopbackCapture? capture;
        lock (_gate)
        {
            capture = _capture;
            if (capture == null) return;
            _stopping = true;
            _capture = null;
            _capturing = false;
        }
        try { capture.DataAvailable -= OnDataAvailable; } catch { }
        try { capture.RecordingStopped -= OnRecordingStopped; } catch { }
        try { capture.StopRecording(); } catch { }
        try { capture.Dispose(); } catch { }
        lock (_gate)
        {
            _pending.SetLength(0);
        }
    }

    public void Dispose() => Stop();

    private void OnDataAvailable(object? sender, WaveInEventArgs e)
    {
        if (e.BytesRecorded <= 0) return;
        List<byte[]>? chunks = null;
        lock (_gate)
        {
            if (_capture == null || _stopping) return;
            byte[] converted;
            try
            {
                converted = PcmConversion.ToStereo16(e.Buffer.AsSpan(0, e.BytesRecorded), _sourceChannels, _sourceBitsPerSample, _sourceIsFloat);
            }
            catch
            {
                return;
            }
            if (converted.Length == 0) return;
            _pending.Write(converted, 0, converted.Length);

            while (_pending.Length >= _chunkBytes)
            {
                var chunk = new byte[_chunkBytes];
                var buffer = _pending.GetBuffer();
                Buffer.BlockCopy(buffer, 0, chunk, 0, _chunkBytes);
                int remaining = (int)_pending.Length - _chunkBytes;
                if (remaining > 0) Buffer.BlockCopy(buffer, _chunkBytes, buffer, 0, remaining);
                _pending.SetLength(remaining);
                (chunks ??= new List<byte[]>()).Add(chunk);
            }
        }

        if (chunks == null) return;
        var handler = DataAvailable;
        if (handler == null) return;
        foreach (var chunk in chunks)
        {
            try { handler(chunk); } catch { /* a slow/broken listener must never kill capture */ }
        }
    }

    private void OnRecordingStopped(object? sender, StoppedEventArgs e)
    {
        string? error = null;
        lock (_gate)
        {
            if (!ReferenceEquals(sender, _capture)) return; // stale event from a capture we already stopped
            _capturing = false;
            if (_stopping) return;
            // Unexpected stop (device unplugged, default device changed, ...). Leave disposal to Stop(),
            // which the owner calls off the capture thread.
            if (e.Exception != null)
            {
                LastError = "System audio capture stopped: " + e.Exception.Message;
                error = LastError;
            }
            else
            {
                LastError = "System audio capture stopped unexpectedly.";
                error = LastError;
            }
            _capturing = false;
        }
        if (error != null)
        {
            try { Failed?.Invoke(error); } catch { }
        }
    }
}
