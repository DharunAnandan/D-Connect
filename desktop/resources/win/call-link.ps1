# D-Connect: ask Windows to keep the phone's Bluetooth calls link for this app (HFP). Windows drops
# the link unless an app registers for it; it allows that only to some apps (Phone Link, or a
# packaged app with the phoneLineTransportManagement capability). Prints one result line per phone.
$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $null = [Windows.ApplicationModel.Calls.PhoneLineTransportDevice, Windows.ApplicationModel.Calls, ContentType = WindowsRuntime]
  $null = [Windows.Devices.Enumeration.DeviceInformation, Windows.Devices.Enumeration, ContentType = WindowsRuntime]
  $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
  function Await($op, [Type]$t) { $task = $asTask.MakeGenericMethod($t).Invoke($null, @($op)); $null = $task.Wait(-1); $task.Result }
  $sel = [Windows.ApplicationModel.Calls.PhoneLineTransportDevice]::GetDeviceSelector()
  $devs = Await ([Windows.Devices.Enumeration.DeviceInformation]::FindAllAsync($sel)) ([Windows.Devices.Enumeration.DeviceInformationCollection])
  if ($devs.Count -eq 0) { [Console]::Out.WriteLine('no-phone'); exit 0 }
  foreach ($d in $devs) {
    $t = [Windows.ApplicationModel.Calls.PhoneLineTransportDevice]::FromId($d.Id)
    $acc = Await ($t.RequestAccessAsync()) ([Windows.Devices.Enumeration.DeviceAccessStatus])
    if ($t.IsRegistered()) { [Console]::Out.WriteLine("registered $($d.Name) (access $acc)"); continue }
    try { $t.RegisterApp(); [Console]::Out.WriteLine("registered $($d.Name) (access $acc)") }
    catch { [Console]::Out.WriteLine("denied $($d.Name) (access $acc): $($_.Exception.Message)") }
  }
} catch { [Console]::Out.WriteLine("error: $($_.Exception.Message)") }
