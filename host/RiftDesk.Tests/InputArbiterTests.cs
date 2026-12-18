using RiftDesk.Core.Input;
using RiftDesk.Tests.Fakes;
using Xunit;

namespace RiftDesk.Tests;

public class InputArbiterTests
{
    private const string ConnA = "c-1";
    private const string ConnB = "c-2";

    private static (InputArbiter arbiter, RecordingInputSink sink) NewArbiter(bool enabled = true)
    {
        var sink = new RecordingInputSink();
        return (new InputArbiter(sink, enabled), sink);
    }

    [Fact]
    public void Single_key_down_and_up_produces_exactly_one_physical_pair()
    {
        var (arbiter, sink) = NewArbiter();

        Assert.True(arbiter.KeyDown(ConnA, "kbd", "KeyW"));
        Assert.True(arbiter.KeyUp(ConnA, "kbd", "KeyW"));

        Assert.Equal(2, sink.Count);
        Assert.Equal(InputEventKind.KeyDown, sink.Events[0].Kind);
        Assert.Equal((ushort)0x11, sink.Events[0].Key.ScanCode);
        Assert.Equal(InputEventKind.KeyUp, sink.Events[1].Kind);
        Assert.Equal(0, arbiter.HeldKeyCount);
    }

    [Fact]
    public void Duplicate_down_from_same_source_is_a_noop()
    {
        var (arbiter, sink) = NewArbiter();

        Assert.True(arbiter.KeyDown(ConnA, "kbd", "KeyW"));
        Assert.False(arbiter.KeyDown(ConnA, "kbd", "KeyW"));
        Assert.False(arbiter.KeyDown(ConnA, "kbd", "KeyW"));

        Assert.Single(sink.Events);
        Assert.Equal(1, arbiter.HeldKeyCount);
    }

    [Fact]
    public void Up_from_a_source_that_does_not_hold_the_key_is_a_noop()
    {
        var (arbiter, sink) = NewArbiter();

        Assert.False(arbiter.KeyUp(ConnA, "kbd", "KeyW"));
        Assert.True(arbiter.KeyDown(ConnA, "kbd", "KeyW"));
        Assert.False(arbiter.KeyUp(ConnA, "other", "KeyW"));
        Assert.False(arbiter.KeyUp(ConnB, "kbd", "KeyW"));

        Assert.Single(sink.Events);
        Assert.Equal(1, arbiter.HeldKeyCount);
    }

    [Fact]
    public void Combo_holds_every_key_and_releases_in_lifo_order()
    {
        var (arbiter, sink) = NewArbiter();

        Assert.True(arbiter.KeyDown(ConnA, "kbd", "KeyW"));
        Assert.True(arbiter.KeyDown(ConnA, "kbd", "ShiftLeft"));
        Assert.True(arbiter.KeyDown(ConnA, "kbd", "Space"));

        Assert.Equal(3, arbiter.HeldKeyCount);
        Assert.Equal(new[] { 0x11, 0x2A, 0x39 }, sink.Events.Select(e => (int)e.Key.ScanCode).ToArray());
        Assert.All(sink.Events, e => Assert.Equal(InputEventKind.KeyDown, e.Kind));

        // A single up only releases that key; the other two stay held.
        Assert.True(arbiter.KeyUp(ConnA, "kbd", "ShiftLeft"));
        Assert.Equal(2, arbiter.HeldKeyCount);
        Assert.Equal(InputEventKind.KeyUp, sink.Events[3].Kind);
        Assert.Equal((ushort)0x2A, sink.Events[3].Key.ScanCode);

        // ReleaseConnection drops the rest, newest first.
        arbiter.ReleaseConnection(ConnA);
        Assert.Equal(0, arbiter.HeldKeyCount);
        var tail = sink.Events.Skip(4).Select(e => (e.Kind, e.Key.ScanCode)).ToArray();
        Assert.Equal(new[] { (InputEventKind.KeyUp, (ushort)0x39), (InputEventKind.KeyUp, (ushort)0x11) }, tail);
    }

    [Fact]
    public void Two_sources_on_one_connection_refcount_the_physical_key()
    {
        var (arbiter, sink) = NewArbiter();

        Assert.True(arbiter.KeyDown(ConnA, "kbd", "KeyW"));
        Assert.True(arbiter.KeyDown(ConnA, "macro", "KeyW"));   // second owner: no second key-down
        Assert.Single(sink.Events);

        Assert.True(arbiter.KeyUp(ConnA, "kbd", "KeyW"));       // still owned by "macro"
        Assert.Single(sink.Events);
        Assert.Equal(1, arbiter.HeldKeyCount);

        Assert.True(arbiter.KeyUp(ConnA, "macro", "KeyW"));
        Assert.Equal(2, sink.Count);
        Assert.Equal(InputEventKind.KeyUp, sink.Events[1].Kind);
        Assert.Equal(0, arbiter.HeldKeyCount);
    }

    [Fact]
    public void Two_connections_can_both_use_the_same_source_name()
    {
        var (arbiter, sink) = NewArbiter();

        Assert.True(arbiter.KeyDown(ConnA, "kbd", "KeyW"));
        Assert.True(arbiter.KeyDown(ConnB, "kbd", "KeyW"));
        Assert.Single(sink.Events);

        // Releasing connection A must not release connection B's hold.
        arbiter.ReleaseConnection(ConnA);
        Assert.Single(sink.Events);
        Assert.Equal(1, arbiter.HeldKeyCount);

        arbiter.ReleaseConnection(ConnB);
        Assert.Equal(2, sink.Count);
        Assert.Equal(InputEventKind.KeyUp, sink.Events[1].Kind);
    }

    [Fact]
    public void ReleaseConnection_leaves_keys_owned_by_other_connections_held()
    {
        var (arbiter, sink) = NewArbiter();
        arbiter.KeyDown(ConnA, "kbd", "KeyW");
        arbiter.KeyDown(ConnB, "kbd", "KeyW");
        arbiter.KeyDown(ConnB, "kbd", "ShiftLeft");

        arbiter.ReleaseConnection(ConnA);
        Assert.Equal(2, arbiter.HeldKeyCount);

        arbiter.ReleaseConnection(ConnB);
        Assert.Equal(0, arbiter.HeldKeyCount);
        Assert.Equal(2, sink.Events.Count(e => e.Kind == InputEventKind.KeyDown));
        Assert.Equal(2, sink.Events.Count(e => e.Kind == InputEventKind.KeyUp));
    }

    [Fact]
    public void ReleaseSource_only_releases_that_source()
    {
        var (arbiter, sink) = NewArbiter();
        arbiter.KeyDown(ConnA, "kbd", "KeyW");
        arbiter.KeyDown(ConnA, "pad", "Space");
        arbiter.MouseDown(ConnA, "pad", MouseButton.Left);

        arbiter.ReleaseSource(ConnA, "kbd");

        Assert.Equal(1, arbiter.HeldKeyCount);
        Assert.Equal(1, arbiter.HeldButtonCount);
        Assert.Equal(2, sink.Events.Count(e => e.Kind == InputEventKind.KeyDown));
        Assert.Equal(1, sink.Events.Count(e => e.Kind == InputEventKind.KeyUp));
    }

    [Fact]
    public void Mouse_buttons_refcount_like_keys()
    {
        var (arbiter, sink) = NewArbiter();

        Assert.True(arbiter.MouseDown(ConnA, "pad:fire:1", MouseButton.Left));
        Assert.True(arbiter.MouseDown(ConnA, "pad:fire:2", MouseButton.Left));
        Assert.True(arbiter.MouseDown(ConnA, "pad:fire:2", MouseButton.Right));
        Assert.Equal(2, sink.Events.Count(e => e.Kind == InputEventKind.ButtonDown));
        Assert.Equal(2, arbiter.HeldButtonCount);

        Assert.True(arbiter.MouseUp(ConnA, "pad:fire:1", MouseButton.Left));
        Assert.Equal(2, sink.Events.Count(e => e.Kind == InputEventKind.ButtonDown));
        Assert.True(arbiter.MouseUp(ConnA, "pad:fire:2", MouseButton.Left));
        Assert.Equal(1, sink.Events.Count(e => e.Kind == InputEventKind.ButtonUp));
        Assert.Equal(1, arbiter.HeldButtonCount);

        arbiter.ReleaseConnection(ConnA);
        Assert.Equal(2, sink.Events.Count(e => e.Kind == InputEventKind.ButtonUp));
        Assert.Equal(0, arbiter.HeldButtonCount);
    }

    [Fact]
    public void Keys_and_buttons_share_owner_lifetime()
    {
        var (arbiter, sink) = NewArbiter();
        arbiter.KeyDown(ConnA, "pad", "KeyE");
        arbiter.MouseDown(ConnA, "pad", MouseButton.Left);
        arbiter.ReleaseConnection(ConnA);

        Assert.Equal(1, sink.Events.Count(e => e.Kind == InputEventKind.KeyUp));
        Assert.Equal(1, sink.Events.Count(e => e.Kind == InputEventKind.ButtonUp));
        Assert.Equal(0, arbiter.HeldOwnerCount);
    }

    [Fact]
    public void ReleaseAll_releases_every_key_and_button()
    {
        var (arbiter, sink) = NewArbiter();
        arbiter.KeyDown(ConnA, "kbd", "KeyW");
        arbiter.KeyDown(ConnA, "kbd", "ShiftLeft");
        arbiter.KeyDown(ConnB, "kbd", "Space");
        arbiter.MouseDown(ConnB, "kbd", MouseButton.Left);

        arbiter.ReleaseAll();

        Assert.Equal(0, arbiter.HeldKeyCount);
        Assert.Equal(0, arbiter.HeldButtonCount);
        Assert.Equal(0, arbiter.HeldOwnerCount);
        Assert.Equal(3, sink.Events.Count(e => e.Kind == InputEventKind.KeyUp));
        Assert.Equal(1, sink.Events.Count(e => e.Kind == InputEventKind.ButtonUp));
        // 4 downs + 4 ups, and every hold now has its matching up.
        Assert.Equal(8, sink.Count);
    }

    [Fact]
    public void ReleaseAll_twice_does_not_duplicate_ups()
    {
        var (arbiter, sink) = NewArbiter();
        arbiter.KeyDown(ConnA, "kbd", "KeyW");
        arbiter.ReleaseAll();
        arbiter.ReleaseAll();
        Assert.Single(sink.Events, e => e.Kind == InputEventKind.KeyUp);
    }

    [Fact]
    public void Absolute_move_is_clamped_to_unit_range()
    {
        var (arbiter, sink) = NewArbiter();

        Assert.True(arbiter.MouseMoveAbsolute(0.25, 0.75));
        Assert.True(arbiter.MouseMoveAbsolute(-3.0, 9.5));
        Assert.True(arbiter.MouseMoveAbsolute(double.NaN, 0.5) == false);
        Assert.True(arbiter.MouseMoveAbsolute(0.5, double.PositiveInfinity) == false);

        Assert.Equal(2, sink.Count);
        Assert.Equal(0.25, sink.Events[0].X, 6);
        Assert.Equal(0.75, sink.Events[0].Y, 6);
        Assert.Equal(0.0, sink.Events[1].X, 6);
        Assert.Equal(1.0, sink.Events[1].Y, 6);
    }

    [Fact]
    public void Relative_move_and_wheel_are_clamped_per_message()
    {
        var (arbiter, sink) = NewArbiter();

        arbiter.MouseMoveRelative(-14, 3);
        arbiter.MouseMoveRelative(99999, -99999);
        arbiter.MouseWheel(-120);
        arbiter.MouseWheel(99999);

        Assert.Equal((-14, 3), (sink.Events[0].Dx, sink.Events[0].Dy));
        Assert.Equal((InputArbiter.RelativeMoveLimit, -InputArbiter.RelativeMoveLimit), (sink.Events[1].Dx, sink.Events[1].Dy));
        Assert.Equal(-120, sink.Events[2].WheelDelta);
        Assert.Equal(InputArbiter.WheelLimit, sink.Events[3].WheelDelta);
    }

    [Fact]
    public void Unknown_key_code_is_ignored_without_injection()
    {
        var (arbiter, sink) = NewArbiter();

        Assert.False(arbiter.KeyDown(ConnA, "kbd", "KeyF13"));
        Assert.False(arbiter.KeyDown(ConnA, "kbd", "NotAKey"));
        Assert.False(arbiter.KeyUp(ConnA, "kbd", "KeyF13"));

        Assert.Empty(sink.Events);
        Assert.Equal(0, arbiter.HeldKeyCount);
    }

    [Fact]
    public void Disabling_input_releases_everything_and_ignores_further_input()
    {
        var (arbiter, sink) = NewArbiter();
        arbiter.KeyDown(ConnA, "kbd", "KeyW");
        arbiter.MouseDown(ConnA, "kbd", MouseButton.Left);
        int eventsBefore = sink.Count;

        Assert.True(arbiter.SetEnabled(false));
        Assert.False(arbiter.Enabled);
        Assert.False(arbiter.SetEnabled(false));   // no change → false
        Assert.Equal(eventsBefore + 2, sink.Count);
        Assert.Equal(0, arbiter.HeldKeyCount);
        Assert.Equal(0, arbiter.HeldButtonCount);

        // Everything is dropped while disabled.
        Assert.False(arbiter.KeyDown(ConnA, "kbd", "KeyW"));
        Assert.False(arbiter.MouseDown(ConnA, "kbd", MouseButton.Left));
        Assert.False(arbiter.MouseMoveAbsolute(0.5, 0.5));
        Assert.False(arbiter.MouseMoveRelative(10, 10));
        Assert.False(arbiter.MouseWheel(120));
        Assert.Equal(eventsBefore + 2, sink.Count);

        // Re-enabling accepts input again.
        Assert.True(arbiter.SetEnabled(true));
        Assert.True(arbiter.KeyDown(ConnA, "kbd", "KeyW"));
        Assert.Equal(eventsBefore + 3, sink.Count);
    }

    [Fact]
    public void EnabledChanged_event_fires_with_new_state()
    {
        var (arbiter, _) = NewArbiter();
        var seen = new List<bool>();
        arbiter.EnabledChanged += seen.Add;

        arbiter.SetEnabled(false);
        arbiter.SetEnabled(false);
        arbiter.SetEnabled(true);

        Assert.Equal(new[] { false, true }, seen);
    }

    [Fact]
    public void Disabled_arbiter_ignores_input_from_the_start()
    {
        var (arbiter, sink) = NewArbiter(enabled: false);
        Assert.False(arbiter.KeyDown(ConnA, "kbd", "KeyW"));
        Assert.False(arbiter.MouseMoveRelative(1, 1));
        Assert.Empty(sink.Events);
        Assert.True(arbiter.SetEnabled(true));
        Assert.True(arbiter.KeyDown(ConnA, "kbd", "KeyW"));
    }

    [Fact]
    public void Sink_failures_are_counted_and_do_not_break_the_arbiter()
    {
        var sink = new ThrowingSink();
        var arbiter = new InputArbiter(sink);

        Assert.True(arbiter.KeyDown(ConnA, "kbd", "KeyW"));
        Assert.Equal(1, arbiter.SinkErrorCount);
        Assert.IsType<InvalidOperationException>(arbiter.LastSinkError);
        Assert.Equal(1, arbiter.HeldKeyCount);
        Assert.True(arbiter.KeyUp(ConnA, "kbd", "KeyW"));
        Assert.Equal(2, arbiter.SinkErrorCount);
        Assert.Equal(0, arbiter.HeldKeyCount);
    }

    [Fact]
    public async Task Concurrent_use_from_many_connections_keeps_counts_consistent()
    {
        var sink = new RecordingInputSink();
        var arbiter = new InputArbiter(sink);
        var keys = new[] { "KeyW", "KeyA", "KeyS", "KeyD", "ShiftLeft", "Space" };

        var tasks = Enumerable.Range(0, 8).Select(worker => Task.Run(() =>
        {
            var conn = "c-" + worker;
            for (int i = 0; i < 200; i++)
            {
                var key = keys[(worker + i) % keys.Length];
                arbiter.KeyDown(conn, "kbd", key);
                if (i % 3 == 0) arbiter.MouseDown(conn, "kbd", MouseButton.Left);
                arbiter.MouseMoveRelative(1, -1);
                arbiter.KeyUp(conn, "kbd", key);
                if (i % 3 == 0) arbiter.MouseUp(conn, "kbd", MouseButton.Left);
                if (i % 17 == 0) arbiter.ReleaseConnection(conn);
            }
            arbiter.ReleaseConnection(conn);
        })).ToArray();

        await Task.WhenAll(tasks);

        Assert.Equal(0, arbiter.HeldKeyCount);
        Assert.Equal(0, arbiter.HeldButtonCount);
        Assert.Equal(0, arbiter.HeldOwnerCount);

        // Every physical key-down is matched by exactly one key-up.
        var downs = sink.Events.Where(e => e.Kind == InputEventKind.KeyDown).GroupBy(e => e.Key).ToDictionary(g => g.Key, g => g.Count());
        var ups = sink.Events.Where(e => e.Kind == InputEventKind.KeyUp).GroupBy(e => e.Key).ToDictionary(g => g.Key, g => g.Count());
        foreach (var (key, count) in downs) Assert.Equal(count, ups[key]);
        Assert.Equal(0, arbiter.SinkErrorCount);
    }

    private sealed class ThrowingSink : IInputSink
    {
        public void KeyDown(ScanKey key) => throw new InvalidOperationException("boom");
        public void KeyUp(ScanKey key) => throw new InvalidOperationException("boom");
        public void MouseButtonDown(MouseButton button) => throw new InvalidOperationException("boom");
        public void MouseButtonUp(MouseButton button) => throw new InvalidOperationException("boom");
        public void MouseMoveAbsolute(double x, double y) => throw new InvalidOperationException("boom");
        public void MouseMoveRelative(int dx, int dy) => throw new InvalidOperationException("boom");
        public void MouseWheel(int deltaY) => throw new InvalidOperationException("boom");
    }
}
