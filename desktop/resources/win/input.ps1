# D-Connect: the phone as touchpad and keyboard for this PC (Windows). Runs once and stays,
# reading one command per line on stdin:
#   m <dx> <dy>      move the pointer        b <flags>    mouse button (MOUSEEVENTF_*)
#   w <delta>        scroll                   h <delta>    scroll sideways
#   kd <vk> / ku <vk>   key down / up         t <base64>   type text (UTF-8)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DcInput {
  [DllImport("user32.dll")] static extern void mouse_event(uint f, int x, int y, int d, IntPtr e);
  [DllImport("user32.dll")] static extern void keybd_event(byte k, byte s, uint f, IntPtr e);
  public static void Move(int dx, int dy) { mouse_event(0x0001, dx, dy, 0, IntPtr.Zero); }
  public static void Btn(uint f) { mouse_event(f, 0, 0, 0, IntPtr.Zero); }
  public static void Wheel(int d) { mouse_event(0x0800, 0, 0, d, IntPtr.Zero); }
  public static void HWheel(int d) { mouse_event(0x1000, 0, 0, d, IntPtr.Zero); }
  public static void Key(byte k, bool up) { keybd_event(k, 0, up ? 2u : 0u, IntPtr.Zero); }
}
'@
[Console]::Out.WriteLine('ready')
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($line -eq $null) { break }
  $p = $line.Split(' ')
  try {
    switch ($p[0]) {
      'm'  { [DcInput]::Move([int]$p[1], [int]$p[2]) }
      'b'  { [DcInput]::Btn([uint32]$p[1]) }
      'w'  { [DcInput]::Wheel([int]$p[1]) }
      'h'  { [DcInput]::HWheel([int]$p[1]) }
      'kd' { [DcInput]::Key([byte]$p[1], $false) }
      'ku' { [DcInput]::Key([byte]$p[1], $true) }
      't'  {
        $s = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($p[1]))
        $s = [regex]::Replace($s, '[+^%~(){}\[\]]', '{$0}') -replace "`r?`n", '{ENTER}'
        [System.Windows.Forms.SendKeys]::SendWait($s)
      }
    }
  } catch {}
}
