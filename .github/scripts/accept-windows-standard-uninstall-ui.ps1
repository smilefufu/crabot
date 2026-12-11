param(
 [Parameter(Mandatory=$true)][ValidateSet('Attend','Find','Folders','Hold','Windows')][string]$Mode,
 [string]$OwnedPids = '',
 [string]$ImageLike = '',
 [switch]$CheckDeleteData,
 [uint32]$MenuPid = 0,
 [string]$HoldPath,
 [string]$StopFile,
 [int]$Minutes = 45
)
# Native input only for the standard removal: the application menu, its own
# confirmation dialog and the removal program's pages. Nothing here stops a
# service, deletes a file or decides a removal result.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') { throw 'Disposable hosted runner required' }
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type @'
using System;using System.Text;using System.Collections.Generic;using System.Runtime.InteropServices;
public class CrabotRemovalUI {
 public delegate bool Visitor(IntPtr window,IntPtr unused);
 [DllImport("user32.dll")] public static extern bool EnumWindows(Visitor callback,IntPtr unused);
 [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr window,Visitor callback,IntPtr unused);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window,out uint pid);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
 [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr window);
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
 [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr window,int id);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr window,StringBuilder text,int length);
 [DllImport("user32.dll",CharSet=CharSet.Unicode,EntryPoint="SendMessageTimeoutW")] public static extern IntPtr ReadText(IntPtr window,uint message,IntPtr length,StringBuilder text,uint flags,uint timeout,out IntPtr result);
 [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr window,uint message,IntPtr wparam,IntPtr lparam);
 [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window,uint message,IntPtr wparam,IntPtr lparam);
 public static IntPtr[] Windows(){var list=new List<IntPtr>();EnumWindows((w,u)=>{list.Add(w);return true;},IntPtr.Zero);return list.ToArray();}
 public static IntPtr[] Children(IntPtr window){var list=new List<IntPtr>();EnumChildWindows(window,(w,u)=>{list.Add(w);return true;},IntPtr.Zero);return list.ToArray();}
 public static uint Pid(IntPtr window){uint pid;GetWindowThreadProcessId(window,out pid);return pid;}
 public static string ClassName(IntPtr window){var text=new StringBuilder(256);GetClassName(window,text,text.Capacity);return text.ToString();}
 public static string Text(IntPtr window){var text=new StringBuilder(4096);IntPtr result;ReadText(window,0x000D,(IntPtr)text.Capacity,text,2,500,out result);return text.ToString();}
 // Electron's own dialog-helper sends TDM_CLICK_BUTTON (WM_USER+102) with IDs 100+index.
 public static void ClickTaskButton(IntPtr window,int index){SendMessage(window,0x0466,(IntPtr)(100+index),IntPtr.Zero);}
 // TDM_CLICK_VERIFICATION (WM_USER+113): wParam TRUE checks the verification box.
 public static void CheckTaskVerification(IntPtr window){SendMessage(window,0x0471,(IntPtr)1,IntPtr.Zero);}
 public static void Click(IntPtr window){PostMessage(window,0x00F5,IntPtr.Zero,IntPtr.Zero);}
 public static void Key(IntPtr window,uint message,uint key){PostMessage(window,message,(IntPtr)key,IntPtr.Zero);}
}
'@
$patterns = @(($ImageLike -split ';') | Where-Object { $_ })
function Test-ImagePath([string]$Path) {
 foreach ($candidate in $patterns) { if ($Path -like $candidate) { return $true } }
 return $false
}
function Emit([string]$Name,[hashtable]$Fields) {
 $record = [ordered]@{ event = $Name }
 foreach ($key in $Fields.Keys) { $record[$key] = $Fields[$key] }
 [Console]::Out.WriteLine((ConvertTo-Json -InputObject $record -Compress -Depth 4))
}
function Get-ProcessPath([uint32]$ProcessId) {
 $row = Get-CimInstance Win32_Process -Filter "ProcessId=$ProcessId" -ErrorAction SilentlyContinue
 if ($row) { return $row.ExecutablePath }
 return $null
}
if ($Mode -eq 'Folders') {
 ConvertTo-Json -InputObject @{ desktop = [Environment]::GetFolderPath('Desktop'); programs = [Environment]::GetFolderPath('Programs') } -Compress
 exit 0
}
if ($Mode -eq 'Find') {
 $rows = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and (Test-ImagePath $_.ExecutablePath) })
 ConvertTo-Json -InputObject @($rows | ForEach-Object { @{ pid = [uint32]$_.ProcessId; path = $_.ExecutablePath } }) -Compress
 exit 0
}
if ($Mode -eq 'Hold') {
 if (!$HoldPath -or !$StopFile) { throw 'Hold requires -HoldPath and -StopFile' }
 # Read sharing only: other readers keep working, a delete must fail.
 $stream = [IO.File]::Open($HoldPath, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
 try {
  Emit 'held' @{ path = $HoldPath }
  while (!(Test-Path -LiteralPath $StopFile)) { Start-Sleep -Milliseconds 200 }
 } finally { $stream.Dispose() }
 exit 0
}
$owned = [Collections.Generic.HashSet[uint32]]::new()
foreach ($value in ($OwnedPids -split ';')) { if ($value) { [void]$owned.Add([uint32]$value) } }
$imageCache = @{}
function Test-Owned([uint32]$ProcessId) {
 if ($owned.Contains($ProcessId)) { return $true }
 $key = [string]$ProcessId
 if (!$imageCache.ContainsKey($key)) {
  $image = Get-ProcessPath $ProcessId
  $imageCache[$key] = [bool]($image -and (Test-ImagePath $image))
 }
 return $imageCache[$key]
}
function Add-Descendants {
 $rows = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Select-Object ProcessId,ParentProcessId)
 $added = $true
 while ($added) {
  $added = $false
  foreach ($row in $rows) {
   if ($owned.Contains([uint32]$row.ParentProcessId) -and !$owned.Contains([uint32]$row.ProcessId)) {
    [void]$owned.Add([uint32]$row.ProcessId); $added = $true
   }
  }
 }
}
function Get-WindowRecord([IntPtr]$Window) {
 $texts = @([CrabotRemovalUI]::Children($Window) | ForEach-Object { [CrabotRemovalUI]::Text($_) } | Where-Object { $_ } | Select-Object -First 60)
 return @{ pid = [CrabotRemovalUI]::Pid($Window); class = [CrabotRemovalUI]::ClassName($Window); title = [CrabotRemovalUI]::Text($Window); texts = $texts }
}
if ($Mode -eq 'Windows') {
 $result = @(foreach ($window in [CrabotRemovalUI]::Windows()) {
  if (![CrabotRemovalUI]::IsWindowVisible($window)) { continue }
  $record = Get-WindowRecord $window
  if (!$record.title -and !$record.texts.Count) { continue }
  if ($OwnedPids -and !(($OwnedPids -split ';') -contains [string]$record.pid)) { continue }
  $record
 })
 ConvertTo-Json -InputObject $result -Compress -Depth 4
 exit 0
}
# Attend: confirm the application's own dialog, dismiss the removal program's
# pages, and report every other window it saw. Unknown windows are never clicked.
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
function Find-MenuItem([string]$NameLike) {
 $condition = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::MenuItem)
 foreach ($element in [Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Descendants, $condition)) {
  if ($element.Current.Name -like $NameLike) { return $element }
 }
 return $null
}
function Invoke-MenuUninstall([IntPtr]$Window, [int]$Attempt) {
 [void][CrabotRemovalUI]::SetForegroundWindow($Window)
 if ($Attempt -gt 1) {
  # The packaged window hides its menu bar: Alt reveals it and Down opens the first menu.
  [CrabotRemovalUI]::Key($Window, 0x0104, 0x12); [CrabotRemovalUI]::Key($Window, 0x0105, 0x12)
  Start-Sleep -Milliseconds 500
  [CrabotRemovalUI]::Key($Window, 0x0100, 0x28); [CrabotRemovalUI]::Key($Window, 0x0101, 0x28)
  Start-Sleep -Milliseconds 800
 }
 $element = Find-MenuItem '卸载 CRABOT*'
 if (!$element) { return $false }
 $invoke = $null
 if (!$element.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$invoke)) { return $false }
 $invoke.Invoke()
 return $true
}
$menuAttempts = 0
$menuDone = $false
$menuNext = Get-Date
$seen = [Collections.Generic.HashSet[string]]::new()
$deadline = (Get-Date).AddMinutes($Minutes)
$lastRefresh = Get-Date
while ((Get-Date) -lt $deadline) {
 if ($StopFile -and (Test-Path -LiteralPath $StopFile)) { Emit 'stopped' @{}; exit 0 }
 if (((Get-Date) - $lastRefresh).TotalMilliseconds -ge 1000) { Add-Descendants; $lastRefresh = Get-Date }
 foreach ($window in [CrabotRemovalUI]::Windows()) {
  if (![CrabotRemovalUI]::IsWindowVisible($window)) { continue }
  $owner = [CrabotRemovalUI]::Pid($window)
  if (!(Test-Owned $owner)) { continue }
  $record = Get-WindowRecord $window
  if ($record.title -eq '卸载 CRABOT' -or $record.title -eq '继续卸载') {
   if ($CheckDeleteData -and $record.title -eq '卸载 CRABOT') {
    [CrabotRemovalUI]::CheckTaskVerification($window); Emit 'delete-data-checked' @{}
   }
   [CrabotRemovalUI]::ClickTaskButton($window, 1)
   Emit 'confirm-clicked' @{ title = $record.title; checkbox = [bool]$CheckDeleteData; texts = $record.texts }
   Start-Sleep -Milliseconds 400
   continue
  }
  if ($record.title -eq '尚未卸载') {
   [CrabotRemovalUI]::ClickTaskButton($window, 0)
   Emit 'not-started' @{ texts = $record.texts }
   Start-Sleep -Milliseconds 400
   continue
  }
  if ($record.class -eq '#32770') {
   $button = [CrabotRemovalUI]::GetDlgItem($window, 1)
   if ($button -ne [IntPtr]::Zero -and [CrabotRemovalUI]::IsWindowEnabled($button) -and ([CrabotRemovalUI]::Text($button) -match '完成|Finish')) {
    Emit 'finish-clicked' @{ label = [CrabotRemovalUI]::Text($button); texts = $record.texts }
    [void][CrabotRemovalUI]::SetForegroundWindow($window)
    [CrabotRemovalUI]::Click($button)
    Start-Sleep -Milliseconds 600
    continue
   }
   if (($record.texts -join ' ') -match '卸载已取消|未能确认服务已停止|无法读取卸载交接文件|未找到卸载清单|未能读取卸载清单') {
    $ok = [IntPtr]::Zero
    foreach ($child in [CrabotRemovalUI]::Children($window)) {
     if ([CrabotRemovalUI]::IsWindowVisible($child) -and [CrabotRemovalUI]::ClassName($child) -eq 'Button' -and ([CrabotRemovalUI]::Text($child) -match '确定|OK')) { $ok = $child; break }
    }
    if ($ok -ne [IntPtr]::Zero) {
     Emit 'uninstaller-message' @{ texts = $record.texts }
     [CrabotRemovalUI]::Click($ok)
     Start-Sleep -Milliseconds 600
    }
    continue
   }
  }
  $signature = $record.class + '|' + $record.title
  if ($record.title -and $seen.Add($signature) -and $seen.Count -le 40) { Emit 'window' $record }
 }
 if ($MenuPid -and !$menuDone -and $menuAttempts -lt 3 -and (Get-Date) -ge $menuNext) {
  $menuAttempts++
  $main = [IntPtr]::Zero
  foreach ($window in [CrabotRemovalUI]::Windows()) {
   $class = [CrabotRemovalUI]::ClassName($window)
   if ([CrabotRemovalUI]::Pid($window) -eq $MenuPid -and [CrabotRemovalUI]::IsWindowVisible($window) -and $class -eq 'Chrome_WidgetWin_1') { $main = $window; break }
  }
  if ($main -eq [IntPtr]::Zero) { Emit 'menu-window-missing' @{ attempt = $menuAttempts } }
  elseif (Invoke-MenuUninstall $main $menuAttempts) { $menuDone = $true; Emit 'menu-clicked' @{ attempt = $menuAttempts } }
  else { Emit 'menu-item-not-found' @{ attempt = $menuAttempts } }
  $menuNext = (Get-Date).AddSeconds(4)
 }
 Start-Sleep -Milliseconds 150
}
Emit 'timeout' @{}
exit 0
