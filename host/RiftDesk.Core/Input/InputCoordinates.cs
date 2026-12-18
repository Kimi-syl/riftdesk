using System.Drawing;

namespace RiftDesk.Core.Input;

/// <summary>Pure coordinate math shared by the Windows sink and the tests.</summary>
public static class InputCoordinates
{
    /// <summary>Clamps a normalized coordinate to 0..1. Non-finite values are rejected by the caller.</summary>
    public static double ClampNormalized(double value) => Math.Clamp(value, 0.0, 1.0);

    /// <summary>
    /// Maps a normalized point on the captured display to the 0..65535 absolute coordinate space
    /// used by <c>MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK</c>. The virtual desktop's
    /// top-left corner maps to 0 and its bottom-right pixel maps to 65535.
    /// </summary>
    public static (int X, int Y) MapToAbsolute(double normalizedX, double normalizedY, Rectangle display, Rectangle virtualScreen)
    {
        if (virtualScreen.Width <= 0 || virtualScreen.Height <= 0) return (0, 0);
        double nx = ClampNormalized(normalizedX);
        double ny = ClampNormalized(normalizedY);

        // Pixel position inside the captured display (inclusive of the display's last pixel).
        double px = display.Left + nx * Math.Max(0, display.Width - 1);
        double py = display.Top + ny * Math.Max(0, display.Height - 1);

        int ax = virtualScreen.Width <= 1
            ? 0
            : (int)Math.Round((px - virtualScreen.Left) * 65535.0 / (virtualScreen.Width - 1), MidpointRounding.AwayFromZero);
        int ay = virtualScreen.Height <= 1
            ? 0
            : (int)Math.Round((py - virtualScreen.Top) * 65535.0 / (virtualScreen.Height - 1), MidpointRounding.AwayFromZero);

        return (Math.Clamp(ax, 0, 65535), Math.Clamp(ay, 0, 65535));
    }
}
