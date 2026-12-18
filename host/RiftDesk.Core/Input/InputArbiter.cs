namespace RiftDesk.Core.Input;

/// <summary>
/// Refcounted ownership of physical keys and mouse buttons.
/// <para>
/// Ownership is keyed by <c>(connectionId, source, code)</c>: the server gives every WebSocket
/// connection a unique id, and the client's <c>source</c> is namespaced by it, so two clients may
/// both use <c>"kbd"</c> without colliding. The first owner of a key produces exactly one physical
/// key-down; the physical key-up is sent only when the last owner is gone. Duplicate downs and
/// ups from a source that does not hold the key are no-ops.
/// </para>
/// <para>
/// Releasing an owner releases its keys/buttons in LIFO order (reverse acquisition order).
/// Disabling input releases everything and ignores further input until re-enabled.
/// All members are thread-safe.
/// </para>
/// </summary>
public sealed class InputArbiter
{
    /// <summary>Maximum magnitude of a single relative mouse message (protocol §2.3).</summary>
    public const int RelativeMoveLimit = 2048;

    /// <summary>Maximum magnitude of a single wheel message (protocol §2.3).</summary>
    public const int WheelLimit = 1200;

    private readonly record struct OwnerRef(string ConnectionId, string Source);

    private sealed class OwnerState
    {
        public readonly List<string> Keys = new();              // acquisition order
        public readonly HashSet<string> KeySet = new(StringComparer.Ordinal);
        public readonly List<MouseButton> Buttons = new();      // acquisition order
        public readonly HashSet<MouseButton> ButtonSet = new();
    }

    private readonly object _gate = new();
    private readonly IInputSink _sink;
    private readonly Dictionary<string, HashSet<OwnerRef>> _keys = new(StringComparer.Ordinal);
    private readonly Dictionary<MouseButton, HashSet<OwnerRef>> _buttons = new();
    private readonly Dictionary<OwnerRef, OwnerState> _owners = new();
    private bool _enabled;

    public InputArbiter(IInputSink sink, bool enabled = true)
    {
        _sink = sink ?? throw new ArgumentNullException(nameof(sink));
        _enabled = enabled;
    }

    /// <summary>Raised after <see cref="SetEnabled"/> changes the state (argument = new state).</summary>
    public event Action<bool>? EnabledChanged;

    public bool Enabled
    {
        get { lock (_gate) return _enabled; }
    }

    /// <summary>Number of physical keys currently held down (injected key-down without key-up).</summary>
    public int HeldKeyCount
    {
        get { lock (_gate) return _keys.Count; }
    }

    /// <summary>Number of physical mouse buttons currently held down.</summary>
    public int HeldButtonCount
    {
        get { lock (_gate) return _buttons.Count; }
    }

    /// <summary>Number of distinct (connection, source) owners with at least one hold.</summary>
    public int HeldOwnerCount
    {
        get { lock (_gate) return _owners.Count; }
    }

    /// <summary>Number of exceptions thrown by the sink; the arbiter never lets a failed injection crash a connection.</summary>
    public int SinkErrorCount { get; private set; }

    public Exception? LastSinkError { get; private set; }

    // ------------------------------------------------------------------ keys

    /// <summary>First down for a code injects one key-down. Returns true when the ownership state changed.</summary>
    public bool KeyDown(string connectionId, string source, string code)
    {
        ArgumentNullException.ThrowIfNull(connectionId);
        ArgumentNullException.ThrowIfNull(source);
        if (!KeyMap.TryGet(code, out var scan)) return false;

        lock (_gate)
        {
            if (!_enabled) return false;
            var owner = new OwnerRef(connectionId, source);
            if (_owners.TryGetValue(owner, out var state) && state.KeySet.Contains(code)) return false; // duplicate down

            if (!_keys.TryGetValue(code, out var holders))
            {
                holders = new HashSet<OwnerRef>();
                _keys[code] = holders;
            }
            bool first = holders.Count == 0;
            holders.Add(owner);

            if (state == null)
            {
                state = new OwnerState();
                _owners[owner] = state;
            }
            state.Keys.Add(code);
            state.KeySet.Add(code);

            if (first) SafeSink(() => _sink.KeyDown(scan));
            return true;
        }
    }

    /// <summary>Removes this owner. The physical key-up is injected only when no owner remains.</summary>
    public bool KeyUp(string connectionId, string source, string code)
    {
        ArgumentNullException.ThrowIfNull(connectionId);
        ArgumentNullException.ThrowIfNull(source);
        if (!KeyMap.TryGet(code, out var scan)) return false;

        lock (_gate)
        {
            if (!_enabled) return false;
            var owner = new OwnerRef(connectionId, source);
            if (!_owners.TryGetValue(owner, out var state) || !state.KeySet.Remove(code)) return false;

            state.Keys.Remove(code);
            if (state.Keys.Count == 0 && state.Buttons.Count == 0) _owners.Remove(owner);
            if (!_keys.TryGetValue(code, out var holders)) return true;
            holders.Remove(owner);
            if (holders.Count == 0)
            {
                _keys.Remove(code);
                SafeSink(() => _sink.KeyUp(scan));
            }
            return true;
        }
    }

    // ------------------------------------------------------------------ mouse buttons

    public bool MouseDown(string connectionId, string source, MouseButton button)
    {
        ArgumentNullException.ThrowIfNull(connectionId);
        ArgumentNullException.ThrowIfNull(source);
        if (!IsValidButton(button)) return false;

        lock (_gate)
        {
            if (!_enabled) return false;
            var owner = new OwnerRef(connectionId, source);
            if (_owners.TryGetValue(owner, out var state) && state.ButtonSet.Contains(button)) return false;

            if (!_buttons.TryGetValue(button, out var holders))
            {
                holders = new HashSet<OwnerRef>();
                _buttons[button] = holders;
            }
            bool first = holders.Count == 0;
            holders.Add(owner);

            if (state == null)
            {
                state = new OwnerState();
                _owners[owner] = state;
            }
            state.Buttons.Add(button);
            state.ButtonSet.Add(button);

            if (first) SafeSink(() => _sink.MouseButtonDown(button));
            return true;
        }
    }

    public bool MouseUp(string connectionId, string source, MouseButton button)
    {
        ArgumentNullException.ThrowIfNull(connectionId);
        ArgumentNullException.ThrowIfNull(source);
        if (!IsValidButton(button)) return false;

        lock (_gate)
        {
            if (!_enabled) return false;
            var owner = new OwnerRef(connectionId, source);
            if (!_owners.TryGetValue(owner, out var state) || !state.ButtonSet.Remove(button)) return false;

            state.Buttons.Remove(button);
            if (state.Keys.Count == 0 && state.Buttons.Count == 0) _owners.Remove(owner);
            if (!_buttons.TryGetValue(button, out var holders)) return true;
            holders.Remove(owner);
            if (holders.Count == 0)
            {
                _buttons.Remove(button);
                SafeSink(() => _sink.MouseButtonUp(button));
            }
            return true;
        }
    }

    // ------------------------------------------------------------------ pointer / wheel

    /// <summary>Absolute move, normalized 0..1 on the captured display. Clamped; dropped when disabled.</summary>
    public bool MouseMoveAbsolute(double x, double y)
    {
        if (!double.IsFinite(x) || !double.IsFinite(y)) return false;
        lock (_gate)
        {
            if (!_enabled) return false;
            SafeSink(() => _sink.MouseMoveAbsolute(Math.Clamp(x, 0.0, 1.0), Math.Clamp(y, 0.0, 1.0)));
            return true;
        }
    }

    /// <summary>Relative move; each component is clamped to ±2048 per message.</summary>
    public bool MouseMoveRelative(int dx, int dy)
    {
        lock (_gate)
        {
            if (!_enabled) return false;
            SafeSink(() => _sink.MouseMoveRelative(Math.Clamp(dx, -RelativeMoveLimit, RelativeMoveLimit),
                                                   Math.Clamp(dy, -RelativeMoveLimit, RelativeMoveLimit)));
            return true;
        }
    }

    /// <summary>Wheel delta in Windows units; clamped to ±1200 per message.</summary>
    public bool MouseWheel(int deltaY)
    {
        lock (_gate)
        {
            if (!_enabled) return false;
            SafeSink(() => _sink.MouseWheel(Math.Clamp(deltaY, -WheelLimit, WheelLimit)));
            return true;
        }
    }

    // ------------------------------------------------------------------ release

    /// <summary>Releases everything owned by one source of one connection (LIFO per owner).</summary>
    public void ReleaseSource(string connectionId, string source)
    {
        ArgumentNullException.ThrowIfNull(connectionId);
        ArgumentNullException.ThrowIfNull(source);
        lock (_gate)
        {
            ReleaseOwnerLocked(new OwnerRef(connectionId, source));
        }
    }

    /// <summary>Releases every key and mouse button owned by a connection (all sources), LIFO per owner.</summary>
    public void ReleaseConnection(string connectionId)
    {
        ArgumentNullException.ThrowIfNull(connectionId);
        lock (_gate)
        {
            List<OwnerRef>? owners = null;
            foreach (var owner in _owners.Keys)
            {
                if (string.Equals(owner.ConnectionId, connectionId, StringComparison.Ordinal))
                    (owners ??= new List<OwnerRef>()).Add(owner);
            }
            if (owners == null) return;
            foreach (var owner in owners) ReleaseOwnerLocked(owner);
        }
    }

    /// <summary>Releases every key and mouse button owned by anyone. Used on disable, shutdown and "Disconnect all".</summary>
    public void ReleaseAll()
    {
        lock (_gate) ReleaseAllLocked();
    }

    // ------------------------------------------------------------------ enable / disable

    /// <summary>
    /// Enables or disables remote input. Disabling releases every hold first (synchronously),
    /// then ignores key/mouse input until re-enabled. Returns true when the state changed.
    /// </summary>
    public bool SetEnabled(bool enabled)
    {
        bool changed;
        lock (_gate)
        {
            changed = _enabled != enabled;
            if (!changed) return false;
            _enabled = enabled;
            if (!enabled) ReleaseAllLocked();
        }
        try { EnabledChanged?.Invoke(enabled); } catch { /* UI listeners must not break input */ }
        return changed;
    }

    // ------------------------------------------------------------------ internals

    private static bool IsValidButton(MouseButton button) =>
        button is MouseButton.Left or MouseButton.Right or MouseButton.Middle;

    private void ReleaseOwnerLocked(OwnerRef owner)
    {
        if (!_owners.Remove(owner, out var state)) return;

        // LIFO: newest hold is released first.
        for (int i = state.Keys.Count - 1; i >= 0; i--)
        {
            var code = state.Keys[i];
            if (!_keys.TryGetValue(code, out var holders)) continue;
            holders.Remove(owner);
            if (holders.Count == 0)
            {
                _keys.Remove(code);
                if (KeyMap.TryGet(code, out var scan)) SafeSink(() => _sink.KeyUp(scan));
            }
        }
        for (int i = state.Buttons.Count - 1; i >= 0; i--)
        {
            var button = state.Buttons[i];
            if (!_buttons.TryGetValue(button, out var holders)) continue;
            holders.Remove(owner);
            if (holders.Count == 0)
            {
                _buttons.Remove(button);
                SafeSink(() => _sink.MouseButtonUp(button));
            }
        }
    }

    private void ReleaseAllLocked()
    {
        // Snapshot owners first: releasing mutates the dictionary.
        var owners = new List<OwnerRef>(_owners.Keys);
        foreach (var owner in owners) ReleaseOwnerLocked(owner);

        // Defensive: any holder left without an owner entry (should not happen) is released too.
        foreach (var pair in _keys.ToList())
        {
            _keys.Remove(pair.Key);
            if (KeyMap.TryGet(pair.Key, out var scan)) SafeSink(() => _sink.KeyUp(scan));
        }
        foreach (var button in _buttons.Keys.ToList())
        {
            _buttons.Remove(button);
            SafeSink(() => _sink.MouseButtonUp(button));
        }
        _owners.Clear();
    }

    private void SafeSink(Action action)
    {
        try
        {
            action();
        }
        catch (Exception ex)
        {
            SinkErrorCount++;
            LastSinkError = ex;
        }
    }
}
