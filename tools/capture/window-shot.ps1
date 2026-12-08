# Saves a PNG of a top-level window that belongs to a process, including its composited content.
#   powershell -File window-shot.ps1 -ProcessId <pid> -Out <file.png> [-Index 0]
# Windows are ordered by area, largest first; -Index picks another one of the same process tree.
param(
  [Parameter(Mandatory = $true)][int[]]$ProcessId,
  [Parameter(Mandatory = $true)][string]$Out,
  [int]$Index = 0,
  [string]$TitleLike = ''
)

Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class BonnieCapture {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc callback, IntPtr lParam);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdc, uint flags);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hWnd, int attribute, out RECT rect, int size);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();

  public static string Title(IntPtr hWnd) {
    var text = new StringBuilder(512);
    GetWindowText(hWnd, text, text.Capacity);
    return text.ToString();
  }

  public static RECT Frame(IntPtr hWnd) {
    RECT rect;
    // The extended frame excludes the invisible resize border.
    if (DwmGetWindowAttribute(hWnd, 9, out rect, Marshal.SizeOf(typeof(RECT))) != 0) GetWindowRect(hWnd, out rect);
    return rect;
  }

  public static List<IntPtr> Windows(HashSet<uint> processIds) {
    var found = new List<IntPtr>();
    EnumWindows((hWnd, lParam) => {
      uint owner;
      GetWindowThreadProcessId(hWnd, out owner);
      if (processIds.Contains(owner) && IsWindowVisible(hWnd)) {
        RECT rect;
        GetWindowRect(hWnd, out rect);
        if (rect.Right - rect.Left > 300 && rect.Bottom - rect.Top > 200) found.Add(hWnd);
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
'@ -ReferencedAssemblies System.Drawing

[void][BonnieCapture]::SetProcessDPIAware()
$ids = New-Object 'System.Collections.Generic.HashSet[uint32]'
foreach ($id in $ProcessId) { [void]$ids.Add([uint32]$id) }
$windows = [BonnieCapture]::Windows($ids)
if ($TitleLike) { $windows = @($windows | Where-Object { [BonnieCapture]::Title($_) -like $TitleLike }) }
$ordered = @($windows | Sort-Object { $r = [BonnieCapture]::Frame($_); -(($r.Right - $r.Left) * ($r.Bottom - $r.Top)) })
if ($ordered.Count -le $Index) { Write-Error "No window with index $Index for the given process ids."; exit 1 }
$target = $ordered[$Index]

$outer = New-Object BonnieCapture+RECT
[void][BonnieCapture]::GetWindowRect($target, [ref]$outer)
$frame = [BonnieCapture]::Frame($target)
$full = New-Object System.Drawing.Bitmap ($outer.Right - $outer.Left), ($outer.Bottom - $outer.Top)
$graphics = [System.Drawing.Graphics]::FromImage($full)
$hdc = $graphics.GetHdc()
# 2 = PW_RENDERFULLCONTENT: needed for windows drawn by the GPU compositor.
[void][BonnieCapture]::PrintWindow($target, $hdc, 2)
$graphics.ReleaseHdc($hdc)
$graphics.Dispose()

$crop = New-Object System.Drawing.Rectangle ($frame.Left - $outer.Left), ($frame.Top - $outer.Top), ($frame.Right - $frame.Left), ($frame.Bottom - $frame.Top)
$image = $full.Clone($crop, $full.PixelFormat)
$image.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$image.Dispose()
$full.Dispose()
Write-Output "$Out $($crop.Width)x$($crop.Height) $([BonnieCapture]::Title($target))"
