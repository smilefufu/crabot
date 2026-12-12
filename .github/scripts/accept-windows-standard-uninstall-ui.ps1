param(
 [Parameter(Mandatory=$true)][ValidateSet('Attend','Find','Folders','Hold','Registry','Windows')][string]$Mode,
 [string]$OwnedPids = '',
 [string]$ImageLike = '',
 [string]$Root = '',
 [switch]$CheckDeleteData,
 [uint32]$MenuPid = 0,
 [string]$RegKey = '',
 [string]$RegValue = '',
 [string]$RegNameLike = '',
 [switch]$RegList,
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
$patterns = @(($ImageLike -split ';') | Where-Object { $_ })
function Test-ImagePath([string]$Path) {
 foreach ($candidate in $patterns) { if ($Path -like $candidate) { return $true } }
 return $false
}
# JSON made of printable ASCII only: whatever code page the redirected stream
# has, the reader gets the text as it was.
function Write-Json($Value) {
 $json = ConvertTo-Json -InputObject $Value -Compress -Depth 6
 [Console]::Out.WriteLine([regex]::Replace($json, '[^\x20-\x7E]', { param($found) '\u{0:x4}' -f [int][char]$found.Value }))
}
function Emit([string]$Name,[hashtable]$Fields) {
 $record = [ordered]@{ event = $Name }
 foreach ($key in $Fields.Keys) { $record[$key] = $Fields[$key] }
 Write-Json $record
}
function Get-ProcessRow([uint32]$ProcessId) {
 return Get-CimInstance Win32_Process -Filter "ProcessId=$ProcessId" -ErrorAction SilentlyContinue
}
if ($Mode -eq 'Folders') {
 Write-Json @{ desktop = [Environment]::GetFolderPath('Desktop'); programs = [Environment]::GetFolderPath('Programs') }
 exit 0
}
if ($Mode -eq 'Registry') {
 if (!$RegKey) { throw 'Registry requires -RegKey' }
 # reg.exe writes UTF-16 once its output is redirected; the shell provider keeps every character.
 $path = 'Registry::' + ($RegKey -replace '^HKCU\\', 'HKEY_CURRENT_USER\')
 if ($RegList) {
  $names = @(Get-ChildItem -LiteralPath $path -ErrorAction SilentlyContinue | Where-Object { !$RegNameLike -or $_.PSChildName -like $RegNameLike } | ForEach-Object { $_.Name })
  Write-Json $names
  exit 0
 }
 if ($RegValue) {
  $value = (Get-ItemProperty -LiteralPath $path -Name $RegValue -ErrorAction SilentlyContinue).$RegValue
  if ($null -eq $value) { exit 3 }
  Write-Json @{ $RegValue = $value }
  exit 0
 }
 $item = Get-ItemProperty -LiteralPath $path -ErrorAction SilentlyContinue
 if (!$item) { exit 3 }
 $record = [ordered]@{}
 foreach ($property in $item.PSObject.Properties) {
  if ($property.Name -notin 'PSPath','PSParentPath','PSChildName','PSDrive','PSProvider') { $record[$property.Name] = $property.Value }
 }
 Write-Json $record
 exit 0
}
if ($Mode -eq 'Find') {
 $rows = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and (Test-ImagePath $_.ExecutablePath) })
 Write-Json @($rows | ForEach-Object { @{ pid = [uint32]$_.ProcessId; path = $_.ExecutablePath } })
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
# Window access is compiled once the modes that only read text are over.
Add-Type @'
using System;using System.Text;using System.Collections.Generic;using System.Runtime.InteropServices;
public class CrabotRemovalUI {
 public delegate bool Visitor(IntPtr window,IntPtr unused);
 [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left,Top,Right,Bottom; }
 [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X,Y; }
 [DllImport("user32.dll")] public static extern bool EnumWindows(Visitor callback,IntPtr unused);
 [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr window,Visitor callback,IntPtr unused);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window,out uint pid);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
 [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr window);
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
 [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr window,int id);
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window,out RECT rect);
 [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr window,ref POINT point);
 [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr window,IntPtr after,int x,int y,int width,int height,uint flags);
 [DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y);
 [DllImport("user32.dll")] public static extern void mouse_event(uint flags,uint dx,uint dy,uint data,UIntPtr extra);
 [DllImport("user32.dll")] public static extern void keybd_event(byte key,byte scan,uint flags,UIntPtr extra);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr window,StringBuilder text,int length);
 [DllImport("user32.dll",CharSet=CharSet.Unicode,EntryPoint="SendMessageTimeoutW")] public static extern IntPtr ReadText(IntPtr window,uint message,IntPtr length,StringBuilder text,uint flags,uint timeout,out IntPtr result);
 [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr window,uint message,IntPtr wparam,IntPtr lparam);
 [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window,uint message,IntPtr wparam,IntPtr lparam);
 public static IntPtr[] Windows(){var list=new List<IntPtr>();EnumWindows((w,u)=>{list.Add(w);return true;},IntPtr.Zero);return list.ToArray();}
 public static IntPtr[] Children(IntPtr window){var list=new List<IntPtr>();EnumChildWindows(window,(w,u)=>{list.Add(w);return true;},IntPtr.Zero);return list.ToArray();}
 public static uint Pid(IntPtr window){uint pid;GetWindowThreadProcessId(window,out pid);return pid;}
 public static string ClassName(IntPtr window){var text=new StringBuilder(256);GetClassName(window,text,text.Capacity);return text.ToString();}
 public static string Text(IntPtr window){var text=new StringBuilder(4096);IntPtr result;ReadText(window,0x000D,(IntPtr)text.Capacity,text,2,500,out result);return text.ToString();}
 public static int[] Rect(IntPtr window){RECT rect;GetWindowRect(window,out rect);return new int[]{rect.Left,rect.Top,rect.Right,rect.Bottom};}
 // Real input, as a person at the machine gives it: it reaches whatever has the focus.
 public static void Raise(IntPtr window){SetWindowPos(window,new IntPtr(-1),0,0,0,0,0x0001|0x0002|0x0040);}
 public static void ClickAt(IntPtr window,int x,int y){POINT point=new POINT();point.X=x;point.Y=y;ClientToScreen(window,ref point);SetCursorPos(point.X,point.Y);mouse_event(2,0,0,0,UIntPtr.Zero);mouse_event(4,0,0,0,UIntPtr.Zero);}
 public static void TypeKey(byte key){keybd_event(key,0,0,UIntPtr.Zero);keybd_event(key,0,2,UIntPtr.Zero);}
 // Electron's own dialog-helper sends TDM_CLICK_BUTTON (WM_USER+102) with IDs 100+index.
 public static void ClickTaskButton(IntPtr window,int index){SendMessage(window,0x0466,(IntPtr)(100+index),IntPtr.Zero);}
 // TDM_CLICK_VERIFICATION (WM_USER+113): wParam TRUE checks the verification box.
 public static void CheckTaskVerification(IntPtr window){SendMessage(window,0x0471,(IntPtr)1,IntPtr.Zero);}
 public static void Click(IntPtr window){PostMessage(window,0x00F5,IntPtr.Zero,IntPtr.Zero);}
}
'@
$owned = [Collections.Generic.HashSet[uint32]]::new()
foreach ($value in ($OwnedPids -split ';')) { if ($value) { [void]$owned.Add([uint32]$value) } }
$imageCache = @{}
function Test-Owned([uint32]$ProcessId) {
 if ($owned.Contains($ProcessId)) { return $true }
 $key = [string]$ProcessId
 if (!$imageCache.ContainsKey($key)) {
  $row = Get-ProcessRow $ProcessId
  $ok = [bool]($row -and $row.ExecutablePath -and (Test-ImagePath $row.ExecutablePath))
  if ($ok -and $Root) { $ok = Test-ScenarioProcess $row }
  $imageCache[$key] = $ok
 }
 return $imageCache[$key]
}
# Whatever was not named directly belongs to this scenario only when its image
# or command line names the scenario's installation root: a removal program copy
# in TEMP carries it as "_?=", and the application lives under it. A process of
# an earlier scenario, whose parent id the system may have handed to this one,
# names another root and stays out.
function Test-ScenarioProcess($Row) {
 $text = [string]$Row.ExecutablePath + ' ' + [string]$Row.CommandLine
 return $text.Contains($Root)
}
function Add-Descendants {
 $rows = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Select-Object ProcessId,ParentProcessId)
 $added = $true
 while ($added) {
  $added = $false
  foreach ($row in $rows) {
   if ($owned.Contains([uint32]$row.ParentProcessId) -and !$owned.Contains([uint32]$row.ProcessId)) {
    if ($Root) {
     $child = Get-ProcessRow ([uint32]$row.ProcessId)
     if (!$child -or !(Test-ScenarioProcess $child)) { continue }
    }
    [void]$owned.Add([uint32]$row.ProcessId); $added = $true
   }
  }
 }
}
function Get-WindowRecord([IntPtr]$Window) {
 $texts = @([CrabotRemovalUI]::Children($Window) | ForEach-Object { [CrabotRemovalUI]::Text($_) } | Where-Object { $_ } | Select-Object -First 60)
 return @{ pid = [CrabotRemovalUI]::Pid($Window); class = [CrabotRemovalUI]::ClassName($Window); title = [CrabotRemovalUI]::Text($Window); texts = $texts }
}
function Wait-Gone([IntPtr]$Window) {
 # One answer per dialog: wait until it left before windows are looked at again.
 $deadline = (Get-Date).AddSeconds(6)
 while (((Get-Date) -lt $deadline) -and ([CrabotRemovalUI]::Windows() -contains $Window)) { Start-Sleep -Milliseconds 100 }
}
if ($Mode -eq 'Windows') {
 $result = @(foreach ($window in [CrabotRemovalUI]::Windows()) {
  if (![CrabotRemovalUI]::IsWindowVisible($window)) { continue }
  $record = Get-WindowRecord $window
  if (!$record.title -and !$record.texts.Count) { continue }
  if ($OwnedPids -and !(($OwnedPids -split ';') -contains [string]$record.pid)) { continue }
  $record
 })
 Write-Json $result
 exit 0
}
# Attend: confirm the application's own dialog, dismiss the removal program's
# pages, and report every other window it saw. Unknown windows are never clicked.
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
function Read-AccessibleText([IntPtr]$Window) {
 try {
  $root = [Windows.Automation.AutomationElement]::FromHandle($Window)
  return @($root.FindAll([Windows.Automation.TreeScope]::Subtree, [Windows.Automation.Condition]::TrueCondition) |
    ForEach-Object { $_.Current.Name } | Where-Object { $_ } | Select-Object -First 60)
 } catch { return @('unreadable: ' + $_.Exception.Message) }
}
$menuItemCondition = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::MenuItem)
function Find-MenuElements([IntPtr]$Window) {
 # A menu is a window of its own, so an open one is searched like any other.
 try { return @([Windows.Automation.AutomationElement]::FromHandle($Window).FindAll([Windows.Automation.TreeScope]::Subtree, $menuItemCondition)) } catch { return @() }
}
function Find-MenuItem([string]$NameLike, [IntPtr]$Only) {
 foreach ($window in [CrabotRemovalUI]::Windows()) {
  if ($Only -ne [IntPtr]::Zero -and $window -ne $Only) { continue }
  if (!(Test-Owned ([CrabotRemovalUI]::Pid($window)))) { continue }
  foreach ($element in (Find-MenuElements $window)) {
   try { if ($element.Current.Name -like $NameLike) { return $element } } catch {}
  }
 }
 return $null
}
function Invoke-Element($Element) {
 $pattern = $null
 try { if ($Element.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { $pattern.Invoke(); return $true } } catch {}
 try {
  if ($Element.TryGetCurrentPattern([Windows.Automation.LegacyIAccessiblePattern]::Pattern, [ref]$pattern)) { $pattern.DoDefaultAction(); return $true }
 } catch {}
 return $false
}
function Get-MainWindow {
 $best = [IntPtr]::Zero; $area = 0
 foreach ($window in [CrabotRemovalUI]::Windows()) {
  if ([CrabotRemovalUI]::Pid($window) -ne $MenuPid -or ![CrabotRemovalUI]::IsWindowVisible($window) -or [CrabotRemovalUI]::ClassName($window) -ne 'Chrome_WidgetWin_1') { continue }
  $rect = [CrabotRemovalUI]::Rect($window)
  $size = ($rect[2] - $rect[0]) * ($rect[3] - $rect[1])
  if ($size -gt $area) { $area = $size; $best = $window }
 }
 return $best
}
function Show-MainWindow([IntPtr]$Main) {
 [CrabotRemovalUI]::Raise($Main)
 # The caption takes a click without doing anything else, and gives the focus.
 [CrabotRemovalUI]::ClickAt($Main, 400, -12)
 Start-Sleep -Milliseconds 500
}
function Open-FirstMenu([IntPtr]$Main, [bool]$Reveal) {
 # The packaged window hides its menu bar; Alt shows it again.
 if ($Reveal) { [CrabotRemovalUI]::TypeKey([byte]0x12); Start-Sleep -Milliseconds 700 }
 # Released over a visible bar, Alt already opens the first menu itself.
 if (Find-MenuItem '卸载 CRABOT*' ([IntPtr]::Zero)) { return }
 # Else its first title is where the bar sits once the bar is visible.
 [CrabotRemovalUI]::ClickAt($Main, 24, 10)
 Start-Sleep -Milliseconds 700
}
# A menu the application does not expose is still a menu: with nothing selected,
# Up takes the last item, so the removal is three keys away. Separators are skipped.
function Select-UninstallByKey([IntPtr]$Main) {
 [CrabotRemovalUI]::TypeKey([byte]0x1B); Start-Sleep -Milliseconds 400
 [CrabotRemovalUI]::ClickAt($Main, 24, 10); Start-Sleep -Milliseconds 800
 foreach ($key in 0x26, 0x26, 0x26, 0x0D) { [CrabotRemovalUI]::TypeKey([byte]$key); Start-Sleep -Milliseconds 300 }
}
function Get-MenuDiagnostic([IntPtr]$Main) {
 $items = @(foreach ($window in [CrabotRemovalUI]::Windows()) {
  if (!(Test-Owned ([CrabotRemovalUI]::Pid($window)))) { continue }
  foreach ($element in (Find-MenuElements $window)) { try { $name = $element.Current.Name; if ($name) { $name } } catch {} }
 }) | Select-Object -First 40
 $record = @{ class = ''; title = '' }
 if ($Main -ne [IntPtr]::Zero) { $record = Get-WindowRecord $Main }
 return @{ menu_items = @($items); main_class = $record.class; main_title = $record.title }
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
    [void][CrabotRemovalUI]::CheckTaskVerification($window); Emit 'delete-data-checked' @{}
   }
   [void][CrabotRemovalUI]::ClickTaskButton($window, 1)
   Emit 'confirm-clicked' @{ title = $record.title; checkbox = [bool]$CheckDeleteData; texts = $record.texts }
   Wait-Gone $window
   continue
  }
  if ($record.title -eq '尚未卸载') {
   # Read before answering: the reason is the point of this event, and the dialog
   # leaves when it is answered. Its text has no window of its own, so it is read
   # through accessibility.
   Emit 'not-started' @{ texts = $record.texts; detail = @(Read-AccessibleText $window) }
   [void][CrabotRemovalUI]::ClickTaskButton($window, 0)
   Wait-Gone $window
   continue
  }
  if ($record.class -eq '#32770') {
   $button = [CrabotRemovalUI]::GetDlgItem($window, 1)
   if ($button -ne [IntPtr]::Zero -and [CrabotRemovalUI]::IsWindowEnabled($button) -and ([CrabotRemovalUI]::Text($button) -match '完成|Finish')) {
    Emit 'finish-clicked' @{ label = [CrabotRemovalUI]::Text($button); texts = $record.texts }
    [void][CrabotRemovalUI]::SetForegroundWindow($window)
    [CrabotRemovalUI]::Click($button)
    Wait-Gone $window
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
     Wait-Gone $window
    }
    continue
   }
  }
  $signature = $record.class + '|' + $record.title
  if ($record.title -and $seen.Add($signature) -and $seen.Count -le 40) { Emit 'window' $record }
 }
 # The first look only wakes the application's accessibility; the second one
 # shows its hidden menu bar; the last one uses keys, which need nothing from
 # the application. A window that is not there at all is reported once.
 if ($MenuPid -and !$menuDone -and $menuAttempts -lt 3 -and (Get-Date) -ge $menuNext) {
  $menuAttempts++
  $main = Get-MainWindow
  $item = Find-MenuItem '卸载 CRABOT*' ([IntPtr]::Zero)
  if (!$item -and $main -ne [IntPtr]::Zero -and $menuAttempts -ge 2) {
   Show-MainWindow $main
   Open-FirstMenu $main ($menuAttempts -eq 2)
   $item = Find-MenuItem '卸载 CRABOT*' ([IntPtr]::Zero)
  }
  if ($item -and (Invoke-Element $item)) { $menuDone = $true; Emit 'menu-clicked' @{ attempt = $menuAttempts } }
  elseif ($menuAttempts -eq 3) {
   if ($main -eq [IntPtr]::Zero) { Emit 'menu-failed' @{ reason = 'window-missing' } }
   else {
    Select-UninstallByKey $main
    $menuDone = $true
    # What the application exposed is kept with the keys that were sent instead.
    Emit 'menu-keys-sent' @{ menu_items = (Get-MenuDiagnostic $main).menu_items }
   }
  }
  $menuNext = (Get-Date).AddSeconds(3)
 }
 Start-Sleep -Milliseconds 150
}
Emit 'timeout' @{}
exit 0
