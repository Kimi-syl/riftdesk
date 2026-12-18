# Generates the mock host's test-pattern JPEG frames (native/tools/frames/frame-*.jpg).
# Windows PowerShell 5.1 / System.Drawing. Run:  powershell -ExecutionPolicy Bypass -File native/tools/gen-frames.ps1
param(
    [int]$Count = 8,
    [int]$Width = 1280,
    [int]$Height = 720,
    [int]$Quality = 60
)

Add-Type -AssemblyName System.Drawing
$outDir = Join-Path $PSScriptRoot 'frames'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
$params = New-Object System.Drawing.Imaging.EncoderParameters(1)
$params.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]$Quality)

$bgA = [System.Drawing.Color]::FromArgb(7, 11, 18)
$bgB = [System.Drawing.Color]::FromArgb(14, 22, 34)
$lime = [System.Drawing.Color]::FromArgb(200, 255, 77)
$cyan = [System.Drawing.Color]::FromArgb(92, 225, 230)
$pink = [System.Drawing.Color]::FromArgb(255, 92, 138)
$white = [System.Drawing.Color]::FromArgb(242, 246, 251)
$muted = [System.Drawing.Color]::FromArgb(141, 156, 174)

for ($i = 0; $i -lt $Count; $i++) {
    $bmp = New-Object System.Drawing.Bitmap $Width, $Height
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit

    # Background gradient.
    $rect = New-Object System.Drawing.Rectangle 0, 0, $Width, $Height
    $grad = New-Object System.Drawing.Drawing2D.LinearGradientBrush($rect, $bgA, $bgB, 35.0)
    $g.FillRectangle($grad, $rect)

    # Grid lines so frame motion and tearing are easy to spot.
    $gridPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(22, 255, 255, 255), 1)
    for ($x = 0; $x -lt $Width; $x += 80) { $g.DrawLine($gridPen, $x, 0, $x, $Height) }
    for ($y = 0; $y -lt $Height; $y += 80) { $g.DrawLine($gridPen, 0, $y, $Width, $y) }

    # Moving bar (horizontal sweep) and orbiting dot.
    $phase = $i / [double]$Count
    $barX = [int](($Width - 160) * $phase)
    $barBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(200, $lime))
    $g.FillRectangle($barBrush, $barX, 0, 16, $Height)

    $angle = $phase * 2 * [Math]::PI
    $cx = [int]($Width / 2 + [Math]::Cos($angle) * ($Width * 0.30))
    $cy = [int]($Height / 2 + [Math]::Sin($angle) * ($Height * 0.28))
    $dotBrush = New-Object System.Drawing.SolidBrush($cyan)
    $g.FillEllipse($dotBrush, $cx - 46, $cy - 46, 92, 92)

    # Corner markers.
    $pinkBrush = New-Object System.Drawing.SolidBrush($pink)
    $g.FillRectangle($pinkBrush, 24, 24, 64, 64)
    $g.FillRectangle($pinkBrush, $Width - 88, $Height - 88, 64, 64)

    # Text.
    $big = New-Object System.Drawing.Font('Segoe UI', 120, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
    $mid = New-Object System.Drawing.Font('Consolas', 44, [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
    $small = New-Object System.Drawing.Font('Consolas', 28, [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
    $whiteBrush = New-Object System.Drawing.SolidBrush($white)
    $mutedBrush = New-Object System.Drawing.SolidBrush($muted)
    $limeBrush = New-Object System.Drawing.SolidBrush($lime)

    $g.DrawString("RIFTDESK MOCK HOST", $mid, $whiteBrush, 120, 110)
    $g.DrawString("frame $($i + 1) of $Count", $big, $limeBrush, 116, 190)
    $g.DrawString("${Width}x${Height} JPEG q$Quality - native client test pattern", $small, $mutedBrush, 120, 350)
    $g.DrawString("seq / fps / latency are in the client toolbar", $small, $mutedBrush, 120, 396)
    $g.DrawString((Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $small, $mutedBrush, 120, $Height - 80)

    $bmp.Save((Join-Path $outDir ("frame-{0:d3}.jpg" -f $i)), $codec, $params)

    $g.Dispose(); $bmp.Dispose()
    $grad.Dispose(); $gridPen.Dispose(); $barBrush.Dispose(); $dotBrush.Dispose(); $pinkBrush.Dispose()
    $big.Dispose(); $mid.Dispose(); $small.Dispose(); $whiteBrush.Dispose(); $mutedBrush.Dispose(); $limeBrush.Dispose()
}

Write-Host "wrote $Count frames to $outDir"
