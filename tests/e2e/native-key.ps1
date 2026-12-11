# Posts one key press to the visible windows of a process, the way the keyboard driver would
# deliver it. Used by the tests for keys the browser itself must handle before any page.
param(
  [Parameter(Mandatory = $true)][int]$ProcessId,
  [Parameter(Mandatory = $true)][int]$VirtualKey
)

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class BonnieTestKeys {
  private delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);
  [DllImport("user32.dll")] private static extern bool EnumWindows(EnumProc callback, IntPtr lParam);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr hwnd, StringBuilder name, int max);
  [DllImport("user32.dll")] private static extern uint MapVirtualKey(uint code, uint mapType);
  [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam);

  public static int Press(int processId, int virtualKey) {
    int sent = 0;
    uint scan = MapVirtualKey((uint)virtualKey, 0);
    EnumWindows((hwnd, unused) => {
      uint owner;
      GetWindowThreadProcessId(hwnd, out owner);
      if (owner != (uint)processId || !IsWindowVisible(hwnd)) return true;
      StringBuilder name = new StringBuilder(128);
      GetClassName(hwnd, name, name.Capacity);
      if (!name.ToString().StartsWith("Chrome_WidgetWin")) return true;
      long down = 1L | ((long)scan << 16);
      long up = down | (1L << 30) | (1L << 31);
      PostMessage(hwnd, 0x0100, (IntPtr)virtualKey, (IntPtr)down);
      PostMessage(hwnd, 0x0101, (IntPtr)virtualKey, (IntPtr)up);
      sent += 1;
      return true;
    }, IntPtr.Zero);
    return sent;
  }
}
'@

$sent = [BonnieTestKeys]::Press($ProcessId, $VirtualKey)
Write-Output $sent
if ($sent -lt 1) { exit 1 }
