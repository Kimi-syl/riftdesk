using System.Runtime.InteropServices;
using SharpGen.Runtime;
using Vortice.MediaFoundation;

namespace RiftDesk.Core.Capture;

/// <summary>
/// Real-time H.264 Annex-B encoder backed by Windows Media Foundation.
/// <list type="bullet">
/// <item>Prefers hardware MFTs (AMD AMF, NVIDIA NVENC, Intel QuickSync) for gaming-grade 60 fps with minimal CPU.</item>
/// <item>Falls back cleanly to Microsoft's built-in H.264 Encoder MFT (software) if no hardware encoder works.</item>
/// <item>Configured for ultra-low latency: zero B-frames, CBR rate control, low-latency mode, forced IDR keyframes.</item>
/// <item>Caches SPS/PPS and prepends them to every IDR keyframe so WebCodecs can join or recover instantly.</item>
/// </list>
/// </summary>
public sealed class MediaFoundationH264Encoder : IH264Encoder
{
    // Well-known Windows Media Foundation GUIDs (zero ambiguity across SDK/Vortice versions).
    private static readonly Guid MFVideoFormat_H264 = new("34363248-0000-0010-8000-00AA00389B71");
    private static readonly Guid MFVideoFormat_NV12 = new("3231564E-0000-0010-8000-00AA00389B71");
    private static readonly Guid MFMediaType_Video = new("73646976-0000-0010-8000-00AA00389B71");

    private static readonly Guid MFT_FRIENDLY_NAME_Attribute = new("314FFBAE-5B41-4C95-9C19-4E7D586FACE3");
    private static readonly Guid MF_TRANSFORM_ASYNC = new("F81A699A-649A-497D-8C73-29F8FED6AD7A");
    private static readonly Guid MF_TRANSFORM_ASYNC_UNLOCK = new("E5666D6B-3422-4EB6-A421-DA7DB1F8E207");
    private static readonly Guid MF_LOW_LATENCY = new("9C27891A-ED7A-40E1-88E8-B22727A024EE");

    private static readonly Guid CODECAPI_AVLowLatencyMode = new("9C27891A-ED7A-40E1-88E8-B22727A024EE");
    private static readonly Guid CODECAPI_AVEncCommonRealTime = new("143A0FF6-A131-43DA-B81E-98FBB8EC37F7");
    private static readonly Guid CODECAPI_AVEncCommonRateControlMode = new("1C0608E9-370C-4710-8A58-CB6181C42423");
    private static readonly Guid CODECAPI_AVEncCommonMeanBitRate = new("F7222374-2144-4815-B550-A37F8E12EE52");
    private static readonly Guid CODECAPI_AVEncCommonQualityVsSpeed = new("98332DFD-5774-48A8-8C83-B83D047C4A33");
    private static readonly Guid CODECAPI_AVEncMPVGOPSize = new("95F31B26-95A4-41AA-9303-246A7FC6EEF1");
    private static readonly Guid CODECAPI_AVEncMPVDefaultBPictureCount = new("8D390AAC-DC5C-4200-B57F-814D04BABAB2");
    private static readonly Guid CODECAPI_AVEncVideoForceKeyFrame = new("398C1B98-8353-475A-9EF2-8F265D260345");
    private static readonly Guid CODECAPI_AVEncCommonBufferSize = new("0DB96574-B6A4-4C8B-8106-3773DE0310CD");
    private static readonly Guid CODECAPI_AVEncH264CABACEnable = new("EE6CAD62-D305-4248-A50E-E1B255F7CAEF");

    private const uint MFT_ENUM_FLAG_SYNCMFT = 0x00000001;
    private const uint MFT_ENUM_FLAG_ASYNCMFT = 0x00000002;
    private const uint MFT_ENUM_FLAG_HARDWARE = 0x00000004;
    private const uint MFT_ENUM_FLAG_SORTANDFILTER = 0x00000040;

    private const uint MF_E_TRANSFORM_NEED_MORE_INPUT = 0xC00D6D72;
    private const uint MF_E_TRANSFORM_STREAM_CHANGE = 0xC00D6D61;
    private const uint MF_E_NO_EVENTS_AVAILABLE = 0xC00D3E80;
    private const uint MF_EVENT_FLAG_NO_WAIT = 0x00000001;

    private const int METransformNeedInput = 601;
    private const int METransformHaveOutput = 602;

    private const int MF_VERSION = 0x00020070;

    private readonly object _gate = new();
    private bool _mfStarted;
    private IMFTransform? _transform;
    private IMFMediaEventGenerator? _eventGen;
    private ICodecApiCom? _codecApi;
    private bool _isAsync;
    private bool _isHardware;
    private bool _outputProvidesSamples;
    private int _outputBufferSize;
    private int _inputStreamId;
    private int _outputStreamId;
    private bool _streamingStarted;
    private bool _disposed;

    private int _width;
    private int _height;
    private int _fps;
    private int _bitrateKbps;
    private bool _needsResetFlag = true;
    private long _sampleIndex;

    private byte[] _nv12Buffer = Array.Empty<byte>();
    private byte[]? _cachedSps;
    private byte[]? _cachedPps;
    private string _name = "Media Foundation H.264";
    private readonly bool _allowHardware;

    /// <summary>True when at least one usable H.264 encoder MFT exists on this machine.</summary>
    public static bool IsAvailable(bool preferHardware = true)
    {
        try
        {
            using var probe = new MediaFoundationH264Encoder(preferHardware);
            probe.Configure(640, 360, 30, 2000);
            return true;
        }
        catch
        {
            return false;
        }
    }

    public MediaFoundationH264Encoder(bool allowHardware = true)
    {
        _allowHardware = allowHardware;
        MediaFactory.MFStartup(true).CheckError();
        _mfStarted = true;
    }

    public string Name => _name;
    public bool IsHardware => _isHardware;
    public int Width => _width;
    public int Height => _height;
    public int Fps => _fps;
    public int BitrateKbps => _bitrateKbps;

    public void Configure(int width, int height, int fps, int bitrateKbps)
    {
        width = Math.Max(16, width & ~1);
        height = Math.Max(16, height & ~1);
        fps = Math.Clamp(fps, 2, 60);
        bitrateKbps = Math.Clamp(bitrateKbps, StreamSettings.MinBitrateKbps, StreamSettings.MaxBitrateKbps);

        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);

            if (_transform != null && _width == width && _height == height && _fps == fps && _bitrateKbps == bitrateKbps)
                return;

            // Fast path: live bitrate-only update without tearing down the MFT!
            if (_transform != null && _width == width && _height == height && _fps == fps && _codecApi != null)
            {
                try
                {
                    SetCodecUInt32(_codecApi, CODECAPI_AVEncCommonMeanBitRate, (uint)(bitrateKbps * 1000));
                    _bitrateKbps = bitrateKbps;
                    return;
                }
                catch { /* fall through to rebuild */ }
            }

            ReleaseTransformLocked();
            _width = width;
            _height = height;
            _fps = fps;
            _bitrateKbps = bitrateKbps;
            _cachedSps = null;
            _cachedPps = null;
            _needsResetFlag = true;
            _sampleIndex = 0;

            int nv12Size = width * height * 3 / 2;
            if (_nv12Buffer.Length < nv12Size) _nv12Buffer = new byte[nv12Size];

            var candidates = new List<(string Friendly, bool IsHw, IMFActivate Activate)>();
            try
            {
                if (_allowHardware)
                    EnumEncoders(MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_ASYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER, true, candidates);
                EnumEncoders(MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER, false, candidates);

                Exception? lastError = null;
                foreach (var c in candidates)
                {
                    if (TryActivateAndConfigureLocked(c.Activate, c.Friendly, c.IsHw, width, height, fps, bitrateKbps, out var err))
                    {
                        return;
                    }
                    lastError = err;
                }

                throw new InvalidOperationException(
                    "No usable Windows Media Foundation H.264 encoder was found." +
                    (lastError != null ? " Last error: " + lastError.Message : string.Empty),
                    lastError);
            }
            finally
            {
                foreach (var c in candidates)
                {
                    try { c.Activate.Dispose(); } catch { }
                }
            }
        }
    }

    public bool Encode(
        ReadOnlySpan<byte> bgra,
        int stride,
        int width,
        int height,
        uint timestampMs,
        bool forceKeyframe,
        out EncodedH264Frame frame)
    {
        frame = default;
        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            if (_transform == null) return false;
            if ((width & ~1) != _width || (height & ~1) != _height)
            {
                Configure(width, height, _fps, _bitrateKbps);
            }

            if (forceKeyframe)
                TryForceKeyframeLocked();

            int nv12Size = _width * _height * 3 / 2;
            H264AnnexB.ConvertBgraToNv12(bgra, stride, _nv12Buffer.AsSpan(0, nv12Size), _width, _height);

            if (!_streamingStarted)
            {
                _transform.ProcessMessage(TMessageType.MessageNotifyBeginStreaming, UIntPtr.Zero);
                _transform.ProcessMessage(TMessageType.MessageNotifyStartOfStream, UIntPtr.Zero);
                _streamingStarted = true;
            }

            using var sample = CreateInputSample(nv12Size, timestampMs);

            if (_isAsync)
                return EncodeAsyncMftLocked(sample, timestampMs, out frame);

            return EncodeSyncMftLocked(sample, timestampMs, out frame);
        }
    }

    public void Dispose()
    {
        lock (_gate)
        {
            if (_disposed) return;
            _disposed = true;
            ReleaseTransformLocked();
            if (_mfStarted)
            {
                _mfStarted = false;
                try { MediaFactory.MFShutdown(); } catch { }
            }
        }
    }

    // ------------------------------------------------------------------ encode paths

    private bool EncodeSyncMftLocked(IMFSample sample, uint timestampMs, out EncodedH264Frame frame)
    {
        frame = default;
        if (_transform == null) return false;

        _transform.ProcessInput(_inputStreamId, sample, 0);

        // Drain all available output (usually 1 packet per input with low-latency + zero B-frames).
        using var combined = new MemoryStream(32 * 1024);
        bool gotAny = false;
        while (true)
        {
            var chunk = PullSyncOutputLocked();
            if (chunk == null) break;
            combined.Write(chunk);
            gotAny = true;
        }

        if (!gotAny || combined.Length == 0) return false;
        return FinalizeEncodedFrameLocked(combined.ToArray(), timestampMs, out frame);
    }

    private byte[]? PullSyncOutputLocked()
    {
        if (_transform == null) return null;

        IMFMediaBuffer? ownedBuffer = null;
        IMFSample? ownedSample = null;
        try
        {
            var output = new OutputDataBuffer
            {
                StreamID = _outputStreamId,
                Sample = null,
                Status = 0,
                Events = null,
            };

            if (!_outputProvidesSamples)
            {
                ownedBuffer = MediaFactory.MFCreateMemoryBuffer(Math.Max(65536, _outputBufferSize));
                ownedSample = MediaFactory.MFCreateSample();
                ownedSample.AddBuffer(ownedBuffer);
                output.Sample = ownedSample;
            }

            var hr = _transform.ProcessOutput(ProcessOutputFlags.None, 1, ref output, out _);
            try { output.Events?.Dispose(); } catch { }

            if (hr.Code == unchecked((int)MF_E_TRANSFORM_NEED_MORE_INPUT))
                return null;

            if (hr.Code == unchecked((int)MF_E_TRANSFORM_STREAM_CHANGE))
            {
                ReapplyOutputMediaTypeLocked();
                return null;
            }

            if (hr.Failure)
                hr.CheckError();

            var resultSample = output.Sample;
            if (resultSample == null) return null;

            try
            {
                return ExtractBytesFromSample(resultSample);
            }
            finally
            {
                if (_outputProvidesSamples || !ReferenceEquals(resultSample, ownedSample))
                    resultSample.Dispose();
            }
        }
        finally
        {
            ownedSample?.Dispose();
            ownedBuffer?.Dispose();
        }
    }

    private bool EncodeAsyncMftLocked(IMFSample sample, uint timestampMs, out EncodedH264Frame frame)
    {
        frame = default;
        if (_transform == null || _eventGen == null) return false;

        // Wait briefly for METransformNeedInput, submit frame, then wait for METransformHaveOutput.
        var deadline = Environment.TickCount64 + 1500;
        bool inputSubmitted = false;
        using var combined = new MemoryStream(32 * 1024);

        while (Environment.TickCount64 < deadline)
        {
            IMFMediaEvent? ev = null;
            try
            {
                ev = _eventGen.GetEvent((int)MF_EVENT_FLAG_NO_WAIT);
            }
            catch (SharpGenException ex) when (ex.ResultCode.Code == unchecked((int)MF_E_NO_EVENTS_AVAILABLE))
            {
                Thread.SpinWait(64);
                continue;
            }
            catch
            {
                break;
            }

            if (ev == null) continue;
            using (ev)
            {
                int evType = (int)ev.EventType;
                if (evType == METransformNeedInput && !inputSubmitted)
                {
                    _transform.ProcessInput(_inputStreamId, sample, 0);
                    inputSubmitted = true;
                }
                else if (evType == METransformHaveOutput)
                {
                    var chunk = PullSyncOutputLocked();
                    if (chunk != null && chunk.Length > 0)
                    {
                        combined.Write(chunk);
                        if (inputSubmitted) break;
                    }
                }
            }
        }

        if (combined.Length == 0) return false;
        return FinalizeEncodedFrameLocked(combined.ToArray(), timestampMs, out frame);
    }

    private bool FinalizeEncodedFrameLocked(byte[] raw, uint timestampMs, out EncodedH264Frame frame)
    {
        var annexB = H264AnnexB.NormalizeToAnnexB(raw);
        var withParams = H264AnnexB.EnsureParameterSetsOnKeyframe(annexB, ref _cachedSps, ref _cachedPps, out bool isKeyframe);
        bool isReset = isKeyframe && _needsResetFlag;
        if (isReset) _needsResetFlag = false;
        frame = new EncodedH264Frame(withParams, isKeyframe, isReset, timestampMs);
        return true;
    }

    private IMFSample CreateInputSample(int nv12Size, uint timestampMs)
    {
        var buffer = MediaFactory.MFCreateMemoryBuffer(nv12Size);
        buffer.Lock(out IntPtr ptr, out int maxLen, out _);
        try
        {
            int copy = Math.Min(nv12Size, maxLen);
            Marshal.Copy(_nv12Buffer, 0, ptr, copy);
        }
        finally
        {
            buffer.Unlock();
        }
        buffer.CurrentLength = nv12Size;

        var sample = MediaFactory.MFCreateSample();
        sample.AddBuffer(buffer);
        buffer.Dispose();

        long hnsPerFrame = 10_000_000L / Math.Max(1, _fps);
        sample.SampleTime = _sampleIndex++ * hnsPerFrame;
        sample.SampleDuration = hnsPerFrame;
        return sample;
    }

    private static byte[] ExtractBytesFromSample(IMFSample sample)
    {
        using var buffer = sample.ConvertToContiguousBuffer();
        buffer.Lock(out IntPtr ptr, out _, out int currentLen);
        try
        {
            if (currentLen <= 0) return Array.Empty<byte>();
            var bytes = new byte[currentLen];
            Marshal.Copy(ptr, bytes, 0, currentLen);
            return bytes;
        }
        finally
        {
            buffer.Unlock();
        }
    }

    // ------------------------------------------------------------------ MFT enumeration & setup

    private static void EnumEncoders(uint flags, bool isHw, List<(string, bool, IMFActivate)> target)
    {
        var outputInfo = new RegisterTypeInfo
        {
            GuidMajorType = MFMediaType_Video,
            GuidSubtype = MFVideoFormat_H264,
        };

        MediaFactory.MFTEnumEx(
            TransformCategoryGuids.VideoEncoder,
            flags,
            null,
            outputInfo,
            out IntPtr ppActivate,
            out uint count);

        if (ppActivate == IntPtr.Zero || count == 0) return;
        try
        {
            for (int i = 0; i < count; i++)
            {
                IntPtr ptr = Marshal.ReadIntPtr(ppActivate, i * IntPtr.Size);
                if (ptr == IntPtr.Zero) continue;
                var act = new IMFActivate(ptr);
                string name = isHw ? "Hardware H.264" : "Microsoft H.264 (SW)";
                try
                {
                    var fn = act.GetString(MFT_FRIENDLY_NAME_Attribute);
                    if (!string.IsNullOrWhiteSpace(fn)) name = fn.Trim();
                }
                catch { }
                target.Add((name, isHw, act));
            }
        }
        finally
        {
            Marshal.FreeCoTaskMem(ppActivate);
        }
    }

    private bool TryActivateAndConfigureLocked(
        IMFActivate activate,
        string friendlyName,
        bool isHw,
        int width,
        int height,
        int fps,
        int bitrateKbps,
        out Exception? error)
    {
        error = null;
        IMFTransform? transform = null;
        try
        {
            transform = activate.ActivateObject<IMFTransform>();

            bool isAsync = false;
            IMFMediaEventGenerator? eventGen = null;
            try
            {
                var attrs = transform.Attributes;
                if (attrs != null)
                {
                    using (attrs)
                    {
                        try
                        {
                            if (attrs.GetUInt32(MF_TRANSFORM_ASYNC) != 0)
                            {
                                isAsync = true;
                                attrs.Set(MF_TRANSFORM_ASYNC_UNLOCK, 1u);
                                eventGen = transform.QueryInterface<IMFMediaEventGenerator>();
                            }
                        }
                        catch { }
                        try { attrs.Set(MF_LOW_LATENCY, 1u); } catch { }
                    }
                }
            }
            catch { }

            try
            {
                var inIds = new int[1];
                var outIds = new int[1];
                transform.GetStreamIDs(1, inIds, 1, outIds);
                _inputStreamId = inIds[0];
                _outputStreamId = outIds[0];
            }
            catch
            {
                _inputStreamId = 0;
                _outputStreamId = 0;
            }

            // Configure low-latency properties via ICodecAPI before setting media types.
            ICodecApiCom? codecApi = null;
            try
            {
                if (Marshal.QueryInterface(transform.NativePointer, ref CodecApiIid, out IntPtr pCodecApi) == 0 && pCodecApi != IntPtr.Zero)
                {
                    try
                    {
                        codecApi = (ICodecApiCom)Marshal.GetObjectForIUnknown(pCodecApi);
                    }
                    finally
                    {
                        Marshal.Release(pCodecApi);
                    }
                }
                if (codecApi != null)
                {
                    SetCodecBool(codecApi, CODECAPI_AVLowLatencyMode, true);
                    SetCodecBool(codecApi, CODECAPI_AVEncCommonRealTime, true);
                    SetCodecUInt32(codecApi, CODECAPI_AVEncCommonRateControlMode, 0u); // CBR
                    SetCodecUInt32(codecApi, CODECAPI_AVEncCommonMeanBitRate, (uint)(bitrateKbps * 1000));
                    SetCodecUInt32(codecApi, CODECAPI_AVEncCommonBufferSize, (uint)(bitrateKbps * 1000 / 2)); // tight VBV for low latency
                    SetCodecUInt32(codecApi, CODECAPI_AVEncCommonQualityVsSpeed, 25u); // favor speed for real-time gaming
                    SetCodecUInt32(codecApi, CODECAPI_AVEncMPVGOPSize, (uint)(fps * 2));
                    SetCodecUInt32(codecApi, CODECAPI_AVEncMPVDefaultBPictureCount, 0u); // zero B-frames!
                    SetCodecBool(codecApi, CODECAPI_AVEncH264CABACEnable, false); // CAVLC decodes faster & fits baseline
                }
            }
            catch { /* optional properties */ }

            using (var outputType = MediaFactory.MFCreateMediaType())
            {
                outputType.Set(MediaTypeAttributeKeys.MajorType, MFMediaType_Video);
                outputType.Set(MediaTypeAttributeKeys.Subtype, MFVideoFormat_H264);
                outputType.Set(MediaTypeAttributeKeys.AvgBitrate, (uint)(bitrateKbps * 1000));
                outputType.Set(MediaTypeAttributeKeys.InterlaceMode, 2u); // progressive
                outputType.Set(MediaTypeAttributeKeys.FrameSize, PackUInt64((uint)width, (uint)height));
                outputType.Set(MediaTypeAttributeKeys.FrameRate, PackUInt64((uint)fps, 1u));
                outputType.Set(MediaTypeAttributeKeys.PixelAspectRatio, PackUInt64(1u, 1u));
                outputType.Set(MediaTypeAttributeKeys.Mpeg2Profile, 66u); // H.264 Baseline profile (universal HW decode!)
                transform.SetOutputType(_outputStreamId, outputType, 0);
            }

            using (var inputType = MediaFactory.MFCreateMediaType())
            {
                inputType.Set(MediaTypeAttributeKeys.MajorType, MFMediaType_Video);
                inputType.Set(MediaTypeAttributeKeys.Subtype, MFVideoFormat_NV12);
                inputType.Set(MediaTypeAttributeKeys.InterlaceMode, 2u); // progressive
                inputType.Set(MediaTypeAttributeKeys.FrameSize, PackUInt64((uint)width, (uint)height));
                inputType.Set(MediaTypeAttributeKeys.FrameRate, PackUInt64((uint)fps, 1u));
                inputType.Set(MediaTypeAttributeKeys.PixelAspectRatio, PackUInt64(1u, 1u));
                transform.SetInputType(_inputStreamId, inputType, 0);
            }

            var outInfo = transform.GetOutputStreamInfo(_outputStreamId);
            const uint ProvidesSamples = 0x00000100;
            _outputProvidesSamples = ((uint)outInfo.Flags & ProvidesSamples) != 0;
            _outputBufferSize = Math.Max(65536, (int)outInfo.Size);

            _transform = transform;
            _eventGen = eventGen;
            _codecApi = codecApi;
            _isAsync = isAsync;
            _isHardware = isHw;
            _name = isHw ? $"{friendlyName} (HW)" : friendlyName;
            _streamingStarted = false;
            return true;
        }
        catch (Exception ex)
        {
            error = ex;
            try { transform?.Dispose(); } catch { }
            return false;
        }
    }

    private void ReapplyOutputMediaTypeLocked()
    {
        if (_transform == null) return;
        using var newType = _transform.GetOutputAvailableType(_outputStreamId, 0);
        _transform.SetOutputType(_outputStreamId, newType, 0);
        var outInfo = _transform.GetOutputStreamInfo(_outputStreamId);
        const uint ProvidesSamples = 0x00000100;
        _outputProvidesSamples = ((uint)outInfo.Flags & ProvidesSamples) != 0;
        _outputBufferSize = Math.Max(65536, (int)outInfo.Size);
    }

    private void TryForceKeyframeLocked()
    {
        if (_codecApi == null) return;
        try { SetCodecUInt32(_codecApi, CODECAPI_AVEncVideoForceKeyFrame, 1u); } catch { }
    }

    private void ReleaseTransformLocked()
    {
        if (_transform != null && _streamingStarted)
        {
            try { _transform.ProcessMessage(TMessageType.MessageNotifyEndOfStream, UIntPtr.Zero); } catch { }
            try { _transform.ProcessMessage(TMessageType.MessageNotifyEndStreaming, UIntPtr.Zero); } catch { }
        }
        _streamingStarted = false;
        if (_codecApi != null)
        {
            try { Marshal.ReleaseComObject(_codecApi); } catch { }
            _codecApi = null;
        }
        try { _eventGen?.Dispose(); } catch { }
        _eventGen = null;
        try { _transform?.Dispose(); } catch { }
        _transform = null;
    }

    private static ulong PackUInt64(uint high, uint low) => ((ulong)high << 32) | low;

    private static Guid CodecApiIid = new("901DB4C7-31CE-41A2-85DC-8FA0BF41B8DA");

    private static void SetCodecBool(ICodecApiCom api, Guid key, bool value)
    {
        try
        {
            object boxed = value;
            api.SetValue(ref key, ref boxed);
        }
        catch { }
    }

    private static void SetCodecUInt32(ICodecApiCom api, Guid key, uint value)
    {
        try
        {
            object boxed = value;
            api.SetValue(ref key, ref boxed);
        }
        catch { }
    }

    [ComImport]
    [Guid("901DB4C7-31CE-41A2-85DC-8FA0BF41B8DA")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface ICodecApiCom
    {
        [PreserveSig] int IsSupported([In] ref Guid api);
        [PreserveSig] int IsModifiable([In] ref Guid api);
        [PreserveSig] int GetParameterRange([In] ref Guid api, [MarshalAs(UnmanagedType.Struct)] out object valueMin, [MarshalAs(UnmanagedType.Struct)] out object valueMax, [MarshalAs(UnmanagedType.Struct)] out object steppingDelta);
        [PreserveSig] int GetParameterValues([In] ref Guid api, out IntPtr values, out uint valuesCount);
        [PreserveSig] int GetDefaultValue([In] ref Guid api, [MarshalAs(UnmanagedType.Struct)] out object value);
        [PreserveSig] int GetValue([In] ref Guid api, [MarshalAs(UnmanagedType.Struct)] out object value);
        [PreserveSig] int SetValue([In] ref Guid api, [In, MarshalAs(UnmanagedType.Struct)] ref object value);
    }
}
