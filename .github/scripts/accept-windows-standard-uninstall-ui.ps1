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
 [DllImport("user32.dll")] public static extern IntPtr SetActiveWindow(IntPtr window);
 [DllImport("user32.dll")] public static extern IntPtr SetFocus(IntPtr window);
 [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr window,bool fAltTab);
 [DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(uint processId);
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr window);
 [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window,int cmd);
 [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
 [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint attach,uint attachTo,bool fAttach);
 [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
 [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT point);
 [DllImport("user32.dll")] public static extern IntPtr GetParent(IntPtr window);
 [DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr window);
 [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
 [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr window,int id);
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window,out RECT rect);
 [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr window,out RECT rect);
 [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr window,ref POINT point);
 [DllImport("user32.dll")] public static extern bool ScreenToClient(IntPtr window,ref POINT point);
 [StructLayout(LayoutKind.Sequential)] public struct GUITHREADINFO { public int cbSize; public uint flags; public IntPtr hwndActive,hwndFocus,hwndCapture,hwndMenuOwner,hwndMoveSize,hwndCaret; public RECT rcCaret; }
 [DllImport("user32.dll")] public static extern bool GetGUIThreadInfo(uint threadId,ref GUITHREADINFO info);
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
 public static bool Focus(IntPtr window){
  if (IsIconic(window)) { ShowWindow(window,9); }
  Raise(window);
  uint pid=Pid(window);
  if (pid!=0) { AllowSetForegroundWindow(pid); }
  IntPtr fg=GetForegroundWindow();
  uint dummy=0;
  uint curTid=GetCurrentThreadId();
  uint fgTid=fg!=IntPtr.Zero ? GetWindowThreadProcessId(fg,out dummy) : 0;
  uint targetTid=GetWindowThreadProcessId(window,out dummy);
  bool attachedFg=false, attachedTarget=false;
  try {
   if (fgTid!=0 && fgTid!=curTid) { attachedFg=AttachThreadInput(curTid,fgTid,true); }
   if (targetTid!=0 && targetTid!=curTid && targetTid!=fgTid) { attachedTarget=AttachThreadInput(curTid,targetTid,true); }
   if (GetForegroundWindow()!=window) { SwitchToThisWindow(window,true); }
   BringWindowToTop(window);
   bool ok=SetForegroundWindow(window);
   if (!ok) { SetActiveWindow(window); SetFocus(window); }
   return ok;
  } finally {
   if (attachedTarget) { AttachThreadInput(curTid,targetTid,false); }
   if (attachedFg) { AttachThreadInput(curTid,fgTid,false); }
  }
 }
 public static IntPtr HandleAt(IntPtr window,int x,int y){
  POINT point=new POINT();point.X=x;point.Y=y;
  if (!ClientToScreen(window,ref point)) { return IntPtr.Zero; }
  return WindowFromPoint(point);
 }
 public static uint WindowAt(IntPtr window,int x,int y){
  IntPtr hit=HandleAt(window,x,y);
  return hit!=IntPtr.Zero ? Pid(hit) : 0;
 }
 public static int[] ClientOrigin(IntPtr window){POINT p=new POINT();p.X=0;p.Y=0;return ClientToScreen(window,ref p) ? new int[]{p.X,p.Y} : new int[]{0,0};}
 public static int[] ClientSize(IntPtr window){RECT r;return GetClientRect(window,out r) ? new int[]{r.Right-r.Left,r.Bottom-r.Top} : new int[]{0,0};}
 public static int[] ToClient(IntPtr window,int sx,int sy){POINT p=new POINT();p.X=sx;p.Y=sy;return ScreenToClient(window,ref p) ? new int[]{p.X,p.Y} : new int[]{-1,-1};}
 public static bool[] GuiThreadMatch(IntPtr window){
  uint dummy=0;uint tid=GetWindowThreadProcessId(window,out dummy);
  GUITHREADINFO info=new GUITHREADINFO();info.cbSize=Marshal.SizeOf(typeof(GUITHREADINFO));
  if (tid==0 || !GetGUIThreadInfo(tid,ref info)) { return new bool[]{false,false,false}; }
  return new bool[]{true,info.hwndActive==window,info.hwndFocus==window};
 }
 public static void PostActivate(IntPtr window){
  PostMessage(window,0x0086,new IntPtr(1),IntPtr.Zero);
  PostMessage(window,0x0006,new IntPtr(1),IntPtr.Zero);
  PostMessage(window,0x0007,IntPtr.Zero,IntPtr.Zero);
 }
 public static void ClickAt(IntPtr window,int x,int y){POINT point=new POINT();point.X=x;point.Y=y;ClientToScreen(window,ref point);SetCursorPos(point.X,point.Y);mouse_event(2,0,0,0,UIntPtr.Zero);mouse_event(4,0,0,0,UIntPtr.Zero);}
 public static void TypeKey(byte key){keybd_event(key,0,0,UIntPtr.Zero);keybd_event(key,0,2,UIntPtr.Zero);}
 public static void PostAlt(IntPtr window,bool sysKeyUp){
  PostMessage(window,0x0104,new IntPtr(0x12),new IntPtr(0x20380001));
  System.Threading.Thread.Sleep(120);
  PostMessage(window,sysKeyUp ? 0x0105u : 0x0101u,new IntPtr(0x12),new IntPtr(unchecked((int)0xC0380001u)));
 }
 public static void PostClick(IntPtr window,int x,int y){
  IntPtr lp=new IntPtr((y<<16)|(x & 0xFFFF));
  PostMessage(window,0x0200,IntPtr.Zero,lp);
  System.Threading.Thread.Sleep(30);
  PostMessage(window,0x0201,new IntPtr(1),lp);
  System.Threading.Thread.Sleep(60);
  PostMessage(window,0x0202,IntPtr.Zero,lp);
 }
 public static void PostKey(IntPtr window,byte key,uint scan,bool extended){
  uint down=1u|(scan<<16)|(extended ? 0x01000000u : 0u);
  uint up=down|0xC0000000u;
  PostMessage(window,0x0100,new IntPtr(key),new IntPtr(unchecked((int)down)));
  System.Threading.Thread.Sleep(40);
  PostMessage(window,0x0101,new IntPtr(key),new IntPtr(unchecked((int)up)));
 }
 // Electron's own dialog-helper sends TDM_CLICK_BUTTON (WM_USER+102) with IDs 100+index.
 public static void ClickTaskButton(IntPtr window,int index){SendMessage(window,0x0466,(IntPtr)(100+index),IntPtr.Zero);}
 // TDM_CLICK_VERIFICATION (WM_USER+113): wParam TRUE checks the verification box.
 public static void CheckTaskVerification(IntPtr window){SendMessage(window,0x0471,(IntPtr)1,IntPtr.Zero);}
 public static void Click(IntPtr window){
  IntPtr parent=GetParent(window);int id=GetDlgCtrlID(window);
  if (parent!=IntPtr.Zero && id>0) { PostMessage(parent,0x0111,new IntPtr(id & 0xFFFF),window); }
  else { PostMessage(window,0x00F5,IntPtr.Zero,IntPtr.Zero); }
 }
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
$buttonCondition = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Button)
$menuBarCondition = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::MenuBar)
function Find-ElementsByCondition([IntPtr]$Window, $Condition) {
 try {
  $root = [Windows.Automation.AutomationElement]::FromHandle($Window)
  if (!$root) { return @() }
  return @($root.FindAll([Windows.Automation.TreeScope]::Subtree, $Condition))
 } catch { return @() }
}
function Find-MenuElements([IntPtr]$Window) {
 # A menu is a window of its own, so an open one is searched like any other.
 return Find-ElementsByCondition $Window $menuItemCondition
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
function Find-TopMenuButton([IntPtr]$Main) {
 if ($Main -eq [IntPtr]::Zero) { return $null }
 foreach ($cond in @($buttonCondition, $menuItemCondition)) {
  foreach ($element in (Find-ElementsByCondition $Main $cond)) {
   try { if ($element.Current.Name -like 'CRABOT*') { return $element } } catch {}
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
function Expand-Element($Element) {
 $pattern = $null
 try { if ($Element.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) { $pattern.Expand(); return $true } } catch {}
 return Invoke-Element $Element
}
function Try-ExpandTopMenu([IntPtr]$Main) {
 $top = Find-TopMenuButton $Main
 if ($top -and (Expand-Element $top)) { Start-Sleep -Milliseconds 600; return $true }
 return $false
}
function Get-ElementScreenCenter($Element) {
 if (!$Element) { return $null }
 try {
  $r = $Element.Current.BoundingRectangle
  if ($r.IsEmpty -or [double]::IsInfinity($r.Left) -or [double]::IsInfinity($r.Top) -or !($r.Width -gt 0 -and $r.Height -gt 0)) { return $null }
  return @([int]($r.Left + ($r.Width / 2)), [int]($r.Top + ($r.Height / 2)))
 } catch { return $null }
}
function Find-OwnedPopupWindows([IntPtr]$Main) {
 $list = @()
 foreach ($w in [CrabotRemovalUI]::Windows()) {
  if ([CrabotRemovalUI]::Pid($w) -ne $MenuPid -or ![CrabotRemovalUI]::IsWindowVisible($w) -or $w -eq $Main) { continue }
  $cls = [CrabotRemovalUI]::ClassName($w)
  if ($cls -eq '#32768' -or $cls -like 'Chrome_WidgetWin_*') { $list += $w }
 }
 return $list
}
function PostClick-Element($Element, [IntPtr]$Fallback) {
 $center = Get-ElementScreenCenter $Element
 if (!$center) { return $false }
 $target = [IntPtr]::Zero
 try {
  $native = [IntPtr]$Element.Current.NativeWindowHandle
  if ($native -ne [IntPtr]::Zero) { $target = $native }
 } catch {}
 if ($target -eq [IntPtr]::Zero) {
  foreach ($w in @(Find-OwnedPopupWindows $Fallback)) {
   $wr = [CrabotRemovalUI]::Rect($w)
   if ($center[0] -ge $wr[0] -and $center[0] -lt $wr[2] -and $center[1] -ge $wr[1] -and $center[1] -lt $wr[3]) { $target = $w; break }
  }
 }
 if ($target -eq [IntPtr]::Zero) { $target = $Fallback }
 if ($target -eq [IntPtr]::Zero) { return $false }
 $pt = [CrabotRemovalUI]::ToClient($target, [int]$center[0], [int]$center[1])
 if ($pt[0] -ge 0 -and $pt[1] -ge 0) {
  [CrabotRemovalUI]::PostClick($target, [int]$pt[0], [int]$pt[1])
  return $true
 }
 return $false
}
function Test-RemovalDialogOpen {
 foreach ($w in [CrabotRemovalUI]::Windows()) {
  if (![CrabotRemovalUI]::IsWindowVisible($w)) { continue }
  if (!(Test-Owned ([CrabotRemovalUI]::Pid($w)))) { continue }
  $t = [CrabotRemovalUI]::Text($w)
  if ($t -eq '卸载 CRABOT' -or $t -eq '继续卸载' -or $t -eq '尚未卸载') { return $true }
 }
 return $false
}
function Try-InvokeUninstallItem([IntPtr]$Main) {
 $item = Find-MenuItem '卸载 CRABOT*' ([IntPtr]::Zero)
 if (!$item) { return @{ found = $false; opened = $false } }
 [void](Invoke-Element $item)
 Start-Sleep -Milliseconds 600
 if (Test-RemovalDialogOpen) { return @{ found = $true; opened = $true } }
 [void](PostClick-Element $item $Main)
 Start-Sleep -Milliseconds 600
 return @{ found = $true; opened = (Test-RemovalDialogOpen) }
}
function Get-CaptionPoint([IntPtr]$Main) {
 $rect = [CrabotRemovalUI]::Rect($Main)
 $w = [Math]::Max(80, $rect[2] - $rect[0])
 $cx = [Math]::Min(400, [int]($w / 2))
 return @($cx, -12)
}
function Test-ForegroundInteractive([IntPtr]$Main) {
 if ($Main -eq [IntPtr]::Zero) { return $false }
 if ([CrabotRemovalUI]::GetForegroundWindow() -ne $Main) { return $false }
 $cp = Get-CaptionPoint $Main
 return ([CrabotRemovalUI]::WindowAt($Main, $cp[0], $cp[1]) -eq $MenuPid)
}
function Show-MainWindow([IntPtr]$Main) {
 [void][CrabotRemovalUI]::Focus($Main)
 try { $el = [Windows.Automation.AutomationElement]::FromHandle($Main); if ($el) { $el.SetFocus() } } catch {}
 $rect = [CrabotRemovalUI]::Rect($Main)
 $cp = Get-CaptionPoint $Main
 # Only click caption when the caption point actually belongs to our window (never hit overlay proxies).
 if ($rect[1] -ge 0 -and ($rect[0] + $cp[0]) -ge 0 -and ([CrabotRemovalUI]::WindowAt($Main, $cp[0], $cp[1]) -eq $MenuPid)) {
  [CrabotRemovalUI]::ClickAt($Main, $cp[0], $cp[1])
 }
 Start-Sleep -Milliseconds 400
}
function Open-FirstMenu([IntPtr]$Main, [bool]$Reveal) {
 # The packaged window hides its menu bar; Alt shows it again.
 if ($Reveal) { [CrabotRemovalUI]::TypeKey([byte]0x12); Start-Sleep -Milliseconds 700 }
 # Released over a visible bar, Alt already opens the first menu itself.
 if (Find-MenuItem '卸载 CRABOT*' ([IntPtr]::Zero)) { return }
 if ((Try-ExpandTopMenu $Main) -and (Find-MenuItem '卸载 CRABOT*' ([IntPtr]::Zero))) { return }
 # Else its first title is where the bar sits once the bar is visible.
 [CrabotRemovalUI]::ClickAt($Main, 24, 10)
 Start-Sleep -Milliseconds 700
}
function Send-PopupKeys([IntPtr]$Target) {
 foreach ($i in 1, 2, 3) { [CrabotRemovalUI]::PostKey($Target, [byte]0x26, [uint32]0x48, $true); Start-Sleep -Milliseconds 250 }
 [CrabotRemovalUI]::PostKey($Target, [byte]0x0D, [uint32]0x1C, $false); Start-Sleep -Milliseconds 400
}
# Fallback when the hosted runner denies foreground/hardware input: activate,
# reveal Electron's Views MenuBar via message-level Alt or render-host focus,
# and click or invoke UIA Button / MenuItem elements without OS focus.
function Open-MenuByMessage([IntPtr]$Main, [int]$Attempt) {
 $hit = Try-InvokeUninstallItem $Main
 if ($hit.found) { return @{ clicked = $true; opened = $hit.opened; phase = 'already-open-item' } }
 $top = Find-TopMenuButton $Main
 if (!$top) {
  [CrabotRemovalUI]::PostActivate($Main); Start-Sleep -Milliseconds 250
  if (($Attempt % 2) -eq 0) {
   $cs = [CrabotRemovalUI]::ClientSize($Main)
   if ($cs[0] -ge 32 -and $cs[1] -ge 80) {
    [CrabotRemovalUI]::PostClick($Main, 8, $cs[1] - 48); Start-Sleep -Milliseconds 200
   }
  }
  $top = Find-TopMenuButton $Main
  if (!$top) {
   $useSysUp = (($Attempt % 2) -eq 1)
   [CrabotRemovalUI]::PostAlt($Main, $useSysUp); Start-Sleep -Milliseconds 700
   $top = Find-TopMenuButton $Main
  }
  if (!$top -and $Attempt -ge 6) {
   $renderChild = [IntPtr]::Zero
   foreach ($ch in [CrabotRemovalUI]::Children($Main)) {
    if ([CrabotRemovalUI]::ClassName($ch) -eq 'Chrome_RenderWidgetHostHWND') { $renderChild = $ch; break }
   }
   if ($renderChild -ne [IntPtr]::Zero) {
    [CrabotRemovalUI]::PostActivate($Main)
    [CrabotRemovalUI]::PostAlt($renderChild, $true); Start-Sleep -Milliseconds 700
    $top = Find-TopMenuButton $Main
   }
  }
 }
 if ($top) {
  [void](Expand-Element $top); Start-Sleep -Milliseconds 600
  $hit = Try-InvokeUninstallItem $Main
  if ($hit.found) { return @{ clicked = $true; opened = $hit.opened; phase = 'top-expand-item' } }
  [void](PostClick-Element $top $Main); Start-Sleep -Milliseconds 600
  $hit = Try-InvokeUninstallItem $Main
  if ($hit.found) { return @{ clicked = $true; opened = $hit.opened; phase = 'top-click-item' } }
  [CrabotRemovalUI]::PostKey($Main, [byte]0x28, [uint32]0x50, $true); Start-Sleep -Milliseconds 500
  $hit = Try-InvokeUninstallItem $Main
  if ($hit.found) { return @{ clicked = $true; opened = $hit.opened; phase = 'top-down-item' } }
  $popups = @(Find-OwnedPopupWindows $Main)
  if ($popups.Count -gt 0) {
   Send-PopupKeys $popups[0]
   if (!(Test-RemovalDialogOpen)) { Send-PopupKeys $Main }
   return @{ clicked = $false; opened = (Test-RemovalDialogOpen); phase = 'top-found-popup-keys' }
  }
  return @{ clicked = $false; opened = (Test-RemovalDialogOpen); phase = 'top-found-no-popup' }
 }
 if ($Attempt -ge 5) {
  [CrabotRemovalUI]::PostClick($Main, 28, 12); Start-Sleep -Milliseconds 500
  $hit = Try-InvokeUninstallItem $Main
  if ($hit.found) { return @{ clicked = $true; opened = $hit.opened; phase = 'blind-click-item' } }
  $popups = @(Find-OwnedPopupWindows $Main)
  if ($popups.Count -gt 0) {
   Send-PopupKeys $popups[0]
   return @{ clicked = $false; opened = (Test-RemovalDialogOpen); phase = 'blind-click-popup-keys' }
  }
 }
 return @{ clicked = $false; opened = (Test-RemovalDialogOpen); phase = 'no-top-menu' }
}
# A menu the application does not expose is still a menu: with nothing selected,
# Up takes the last item, so the removal is three keys away. Separators are skipped.
function Select-UninstallByKey([IntPtr]$Main) {
 [CrabotRemovalUI]::TypeKey([byte]0x1B); Start-Sleep -Milliseconds 400
 if (!(Try-ExpandTopMenu $Main)) {
  [CrabotRemovalUI]::ClickAt($Main, 24, 10); Start-Sleep -Milliseconds 800
 }
 foreach ($key in 0x26, 0x26, 0x26, 0x0D) { [CrabotRemovalUI]::TypeKey([byte]$key); Start-Sleep -Milliseconds 300 }
}
function Get-MenuDiagnostic([IntPtr]$Main, [string]$Phase) {
 $items = @(foreach ($window in [CrabotRemovalUI]::Windows()) {
  if (!(Test-Owned ([CrabotRemovalUI]::Pid($window)))) { continue }
  foreach ($element in (Find-MenuElements $window)) { try { $name = $element.Current.Name; if ($name) { $name } } catch {} }
 }) | Select-Object -First 40
 $record = @{ class = ''; title = '' }
 $rect = @()
 $iconic = $false
 $captionPid = [uint32]0
 $captionClass = ''
 $captionTitle = ''
 $captionRect = @()
 $clientOrigin = @(0, 0)
 $clientSize = @(0, 0)
 $guiActiveMatch = $false
 $guiFocusMatch = $false
 $topButtons = @()
 $ownedWins = @()
 if ($Main -ne [IntPtr]::Zero) {
  $record = Get-WindowRecord $Main
  $rect = @([CrabotRemovalUI]::Rect($Main))
  $iconic = [CrabotRemovalUI]::IsIconic($Main)
  $cp = Get-CaptionPoint $Main
  $capHwnd = [CrabotRemovalUI]::HandleAt($Main, $cp[0], $cp[1])
  if ($capHwnd -ne [IntPtr]::Zero) {
   $captionPid = [CrabotRemovalUI]::Pid($capHwnd)
   $captionClass = [CrabotRemovalUI]::ClassName($capHwnd)
   $captionTitle = [CrabotRemovalUI]::Text($capHwnd)
   $captionRect = @([CrabotRemovalUI]::Rect($capHwnd))
  }
  $clientOrigin = @([CrabotRemovalUI]::ClientOrigin($Main))
  $clientSize = @([CrabotRemovalUI]::ClientSize($Main))
  $gti = [CrabotRemovalUI]::GuiThreadMatch($Main)
  $guiActiveMatch = [bool]$gti[1]
  $guiFocusMatch = [bool]$gti[2]
  $topButtons = @(
   foreach ($pair in @(@('Button', $buttonCondition), @('MenuBar', $menuBarCondition), @('MenuItem', $menuItemCondition))) {
    foreach ($el in (Find-ElementsByCondition $Main $pair[1])) {
     try { $n = $el.Current.Name; if ($n) { $pair[0] + ':' + $n } } catch {}
    }
   }
  ) | Select-Object -First 20
  $ownedWins = @(foreach ($w in [CrabotRemovalUI]::Windows()) {
   if ([CrabotRemovalUI]::Pid($w) -ne $MenuPid -or ![CrabotRemovalUI]::IsWindowVisible($w)) { continue }
   @{ class = [CrabotRemovalUI]::ClassName($w); title = [CrabotRemovalUI]::Text($w); rect = @([CrabotRemovalUI]::Rect($w)); is_main = ($w -eq $Main) }
  }) | Select-Object -First 20
 }
 $fg = [CrabotRemovalUI]::GetForegroundWindow()
 $fgTitle = if ($fg -ne [IntPtr]::Zero) { [CrabotRemovalUI]::Text($fg) } else { '' }
 $fgClass = if ($fg -ne [IntPtr]::Zero) { [CrabotRemovalUI]::ClassName($fg) } else { '' }
 return @{
  phase = $Phase;
  menu_items = @($items); main_class = $record.class; main_title = $record.title;
  rect = @($rect); iconic = [bool]$iconic; caption_pid = $captionPid;
  caption_class = $captionClass; caption_title = $captionTitle; caption_rect = @($captionRect);
  client_origin = @($clientOrigin); client_size = @($clientSize);
  gui_active_match = [bool]$guiActiveMatch; gui_focus_match = [bool]$guiFocusMatch;
  top_buttons = @($topButtons); owned_windows = @($ownedWins);
  fg_match = [bool]($fg -eq $Main -and $Main -ne [IntPtr]::Zero);
  fg_title = $fgTitle; fg_class = $fgClass;
  screen = @([CrabotRemovalUI]::GetSystemMetrics(0), [CrabotRemovalUI]::GetSystemMetrics(1));
 }
}
$menuAttempts = 0
$menuDone = $false
$menuKeysEmitted = $false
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
   $menuDone = $true
   if ($CheckDeleteData -and $record.title -eq '卸载 CRABOT') {
    [void][CrabotRemovalUI]::CheckTaskVerification($window); Emit 'delete-data-checked' @{}
   }
   [void][CrabotRemovalUI]::ClickTaskButton($window, 1)
   Emit 'confirm-clicked' @{ title = $record.title; checkbox = [bool]$CheckDeleteData; texts = $record.texts }
   Wait-Gone $window
   continue
  }
  if ($record.title -eq '尚未卸载') {
   $menuDone = $true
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
    $menuDone = $true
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
 if ($MenuPid -and !$menuDone -and $menuAttempts -lt 10 -and (Get-Date) -ge $menuNext) {
  $menuAttempts++
  $main = Get-MainWindow
  if ($menuAttempts -eq 1) {
   $item = Find-MenuItem '卸载 CRABOT*' ([IntPtr]::Zero)
   if ($item -and (Invoke-Element $item)) { $menuDone = $true; Emit 'menu-clicked' @{ attempt = $menuAttempts } }
  } elseif ($main -eq [IntPtr]::Zero) {
   if ($menuAttempts -ge 3) { $menuDone = $true; Emit 'menu-failed' @{ reason = 'window-missing' } }
  } else {
   $hit = Try-InvokeUninstallItem $main
   if ($hit.found) {
    if ($hit.opened) { $menuDone = $true; Emit 'menu-clicked' @{ attempt = $menuAttempts; phase = 'direct-open' } }
    else {
     $diag = Get-MenuDiagnostic $main 'direct-clicked-wait-dialog'
     $diag['attempt'] = $menuAttempts
     Emit 'menu-retry' $diag
    }
   } elseif ($menuAttempts -le 3) {
    Show-MainWindow $main
    if (Test-ForegroundInteractive $main) {
     Open-FirstMenu $main ($menuAttempts -eq 2)
     $hit = Try-InvokeUninstallItem $main
     if ($hit.found -and $hit.opened) { $menuDone = $true; Emit 'menu-clicked' @{ attempt = $menuAttempts } }
     elseif ($menuAttempts -eq 3) {
      Select-UninstallByKey $main
      $menuKeysEmitted = $true
      $diag = Get-MenuDiagnostic $main 'hardware-keys'
      $diag['attempt'] = $menuAttempts
      Emit 'menu-keys-sent' $diag
     }
    } else {
     $res = Open-MenuByMessage $main $menuAttempts
     if ($res.opened) { $menuDone = $true; Emit 'menu-clicked' @{ attempt = $menuAttempts; mode = 'message'; phase = $res.phase } }
     elseif ($menuAttempts -eq 3 -and !$menuKeysEmitted) {
      $menuKeysEmitted = $true
      $diag = Get-MenuDiagnostic $main $res.phase
      $diag['attempt'] = $menuAttempts
      Emit 'menu-keys-sent' $diag
     } else {
      $diag = Get-MenuDiagnostic $main $res.phase
      $diag['attempt'] = $menuAttempts
      Emit 'menu-retry' $diag
     }
    }
   } else {
    $res = Open-MenuByMessage $main $menuAttempts
    if ($res.opened) { $menuDone = $true; Emit 'menu-clicked' @{ attempt = $menuAttempts; mode = 'message'; phase = $res.phase } }
    else {
     $diag = Get-MenuDiagnostic $main $res.phase
     $diag['attempt'] = $menuAttempts
     $ev = if (!$menuKeysEmitted) { $menuKeysEmitted = $true; 'menu-keys-sent' } else { 'menu-retry' }
     Emit $ev $diag
    }
   }
  }
  $menuNext = (Get-Date).AddSeconds(4)
 }
 Start-Sleep -Milliseconds 150
}
Emit 'timeout' @{}
exit 0
