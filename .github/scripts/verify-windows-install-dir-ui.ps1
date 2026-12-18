param(
 [Parameter(Mandatory=$true)][string]$Installer
)
$ErrorActionPreference = 'Stop'
$Installer = (Resolve-Path $Installer).Path
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') { throw 'Hosted runner required' }

$icacls = Join-Path $env:SystemRoot 'System32\icacls.exe'
$diskpartExe = Join-Path $env:SystemRoot 'System32\diskpart.exe'
$osStartMenu = Join-Path ([Environment]::GetFolderPath('Programs')) 'Crabot.lnk'
$menuBefore = if (Test-Path -LiteralPath $osStartMenu) { [IO.File]::ReadAllBytes($osStartMenu) } else { $null }
if (Test-Path -LiteralPath $osStartMenu) { Remove-Item -LiteralPath $osStartMenu -Force }
$osDesktopShortcut = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Crabot.lnk'
$desktopBefore = if (Test-Path -LiteralPath $osDesktopShortcut) { [IO.File]::ReadAllBytes($osDesktopShortcut) } else { $null }
if (Test-Path -LiteralPath $osDesktopShortcut) { Remove-Item -LiteralPath $osDesktopShortcut -Force }

# Clear leftover test registry state from earlier steps in this CI job so DirectoryPage opens cleanly.
if (Test-Path 'HKCU:\Software\Crabot\Desktop') {
 Remove-Item 'HKCU:\Software\Crabot\Desktop' -Recurse -Force
}
$uninstallRoot = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
if (Test-Path $uninstallRoot) {
 foreach ($key in @(Get-ChildItem $uninstallRoot -ErrorAction SilentlyContinue)) {
  if ($key.PSChildName -like 'Crabot-*') {
   $loc = (Get-ItemProperty $key.PSPath -Name 'InstallLocation' -ErrorAction SilentlyContinue).InstallLocation
   if ($loc -like '*Crabot wrapper UI*' -or $loc -like '*Crabot-ui-*') {
    Remove-Item $key.PSPath -Recurse -Force
   }
  }
 }
}
$locatorFile = Join-Path $env:LOCALAPPDATA 'Crabot\desktop-integration\installation.json'
if (Test-Path -LiteralPath $locatorFile) {
 $locRec = try { Get-Content -LiteralPath $locatorFile -Raw | ConvertFrom-Json } catch { $null }
 if ($locRec -and ($locRec.install_root -like '*Crabot wrapper UI*' -or $locRec.install_root -like '*Crabot-ui-*')) {
  Remove-Item -LiteralPath $locatorFile -Force
 }
}

$drive = if (Test-Path 'D:\') { 'D:\' } else { [IO.Path]::GetPathRoot($env:RUNNER_TEMP) }
$uid = [guid]::NewGuid().ToString('N').Substring(0, 12)
$emptyTarget = Join-Path $drive ("Crabot-ui-empty-" + $uid)
$dirtyTarget = Join-Path $drive ("Crabot-ui-dirty-" + $uid)
$broadTarget = Join-Path $drive ("Crabot-ui-broad-" + $uid)
$fatRoot = Join-Path $env:RUNNER_TEMP ("crabot-fat32-" + $uid)
New-Item $fatRoot -ItemType Directory | Out-Null
$fatDisk = Join-Path $fatRoot 'fat32.vhd'
$fatLetter = @('R','S','T','U','V','W','X','Y','Z') | Where-Object { !(Test-Path ($_ + ':\')) } | Select-Object -Last 1
if (!$fatLetter) { throw 'No free drive letter for FAT32 test VHD' }
$fatTarget = "${fatLetter}:\Crabot-fat32"

function Invoke-DiskPart([string[]]$Commands) {
 $script = Join-Path $fatRoot 'diskpart.txt'
 $Commands | Set-Content $script -Encoding ascii
 & $diskpartExe /s $script | Write-Output
 if ($LASTEXITCODE -ne 0) { throw "diskpart failed ($LASTEXITCODE)" }
}

function Get-OwnerSid([string]$Path) {
 return (Get-Acl -LiteralPath $Path).GetOwner([Security.Principal.SecurityIdentifier]).Value
}

function Test-RuleSidPresent([string]$Path, [string]$Sid) {
 $acl = Get-Acl -LiteralPath $Path
 foreach ($r in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
  if ($r.IdentityReference.Value -eq $Sid) { return $true }
 }
 return $false
}

function Stop-OwnedCrabot([string]$Root) {
 $cmd = Join-Path $Root 'bin\crabot.exe'
 if ((Test-Path -LiteralPath $cmd) -and (Test-Path -LiteralPath (Join-Path $Root 'data'))) {
  $prev = $ErrorActionPreference
  try {
   $ErrorActionPreference = 'Continue'
   & $cmd stop 2>&1 | Out-String | Write-Output
  } catch {} finally {
   $ErrorActionPreference = $prev
  }
 }
 foreach ($row in @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($Root + '\', [StringComparison]::OrdinalIgnoreCase) })) {
  $p = Get-Process -Id $row.ProcessId -ErrorAction SilentlyContinue
  if ($p) {
   $p.Kill()
   [void]$p.WaitForExit(5000)
   $p.Dispose()
  }
 }
}

Add-Type @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public class InstallDirUI {
 public delegate bool Visitor(IntPtr hwnd, IntPtr unused);
 [DllImport("user32.dll")] public static extern bool EnumWindows(Visitor callback, IntPtr unused);
 [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr hwnd, Visitor callback, IntPtr unused);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
 [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr hwnd);
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
 [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr hwnd, int id);
 [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hwnd, StringBuilder text, int length);
 [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "SendMessageTimeoutW")]
 public static extern IntPtr ReadText(IntPtr hwnd, uint message, IntPtr length, StringBuilder text, uint flags, uint timeout, out IntPtr result);
 [DllImport("user32.dll", CharSet = CharSet.Unicode)]
 public static extern IntPtr SendMessageW(IntPtr hwnd, uint message, IntPtr wparam, [MarshalAs(UnmanagedType.LPWStr)] string lparam);
 [DllImport("user32.dll")]
 public static extern bool PostMessageW(IntPtr hwnd, uint message, IntPtr wparam, IntPtr lparam);

 public static IntPtr[] Windows() {
  var list = new List<IntPtr>();
  EnumWindows((h, u) => { list.Add(h); return true; }, IntPtr.Zero);
  return list.ToArray();
 }
 public static IntPtr[] Children(IntPtr hwnd) {
  var list = new List<IntPtr>();
  EnumChildWindows(hwnd, (h, u) => { list.Add(h); return true; }, IntPtr.Zero);
  return list.ToArray();
 }
 public static uint Pid(IntPtr hwnd) { uint p; GetWindowThreadProcessId(hwnd, out p); return p; }
 public static string ClassName(IntPtr hwnd) {
  var sb = new StringBuilder(256);
  GetClassName(hwnd, sb, sb.Capacity);
  return sb.ToString();
 }
 public static string Text(IntPtr hwnd) {
  var sb = new StringBuilder(4096);
  IntPtr res;
  ReadText(hwnd, 0x000D, (IntPtr)sb.Capacity, sb, 2, 500, out res);
  return sb.ToString();
 }
 public static void SetText(IntPtr hwnd, string value) {
  SendMessageW(hwnd, 0x000C, IntPtr.Zero, value);
 }
 [DllImport("user32.dll")] public static extern IntPtr GetParent(IntPtr hwnd);
 [DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr hwnd);
 public static void ClickAsync(IntPtr hwnd) {
  IntPtr parent = GetParent(hwnd);
  int id = GetDlgCtrlID(hwnd);
  if (parent != IntPtr.Zero && id > 0) {
   PostMessageW(parent, 0x0111, (IntPtr)(id & 0xFFFF), hwnd);
  } else {
   PostMessageW(hwnd, 0x00F5, IntPtr.Zero, IntPtr.Zero);
  }
 }
 [DllImport("user32.dll", EntryPoint = "SendMessageW")]
 public static extern IntPtr SendMessagePtr(IntPtr hwnd, uint message, IntPtr wparam, IntPtr lparam);
 public static int GetCheck(IntPtr hwnd) {
  return (int)SendMessagePtr(hwnd, 0x00F0, IntPtr.Zero, IntPtr.Zero);
 }
 public static void ClickSync(IntPtr hwnd) {
  SendMessagePtr(hwnd, 0x00F5, IntPtr.Zero, IntPtr.Zero);
 }
 public static IntPtr FindVisibleControlByText(IntPtr root, string className, string needle) {
  foreach (var c in Children(root)) {
   if (IsWindowVisible(c) && ClassName(c) == className && Text(c).Contains(needle)) { return c; }
  }
  return IntPtr.Zero;
 }
 public static IntPtr FindEdit(IntPtr wizard) {
  foreach (var c in Children(wizard)) {
   if (IsWindowVisible(c) && ClassName(c) == "Edit") { return c; }
  }
  return IntPtr.Zero;
 }
}
'@

$process = $null
$owned = [Collections.Generic.HashSet[uint32]]::new()
try {
 # Prepare synthetic fixtures on fixed NTFS/ReFS drive and FAT32 VHD.
 New-Item -ItemType Directory -Path $emptyTarget | Out-Null
 & $icacls $emptyTarget /grant '*S-1-5-11:(OI)(CI)(M)' | Write-Output
 if ($LASTEXITCODE -ne 0) { throw "icacls failed for emptyTarget" }

 New-Item -ItemType Directory -Path $dirtyTarget | Out-Null
 [IO.File]::WriteAllText((Join-Path $dirtyTarget 'my-file.txt'), 'do-not-delete')

 New-Item -ItemType Directory -Path (Join-Path $broadTarget 'bin') | Out-Null
 New-Item -ItemType Directory -Path (Join-Path $broadTarget 'data') | Out-Null
 [IO.File]::WriteAllText((Join-Path $broadTarget 'bin\crabot.exe'), 'marker')
 [IO.File]::WriteAllText((Join-Path $broadTarget 'data\keep.txt'), 'preserve-broad-data')
 & $icacls $broadTarget /grant '*S-1-5-11:(OI)(CI)(M)' | Write-Output
 if ($LASTEXITCODE -ne 0) { throw "icacls failed for broadTarget" }

 # 12288 MB expandable VHD exposes ~12 GiB FAT32 free space so NSIS Next/Install remains enabled into DirectoryLeave.
 Invoke-DiskPart @("create vdisk file=`"$fatDisk`" maximum=12288 type=expandable", "select vdisk file=`"$fatDisk`"", 'attach vdisk', 'create partition primary', 'format fs=fat32 quick label=CrabotFat32', "assign letter=$fatLetter")
 $fatVol = Get-Volume -DriveLetter $fatLetter
 if ($fatVol.FileSystem -ne 'FAT32') { throw "Expected FAT32 volume, got $($fatVol.FileSystem)" }
 Write-Output "CRABOT_FAT32_READY letter=$fatLetter free=$($fatVol.SizeRemaining)"

 $defaultProfileCrabot = Join-Path $env:USERPROFILE 'Crabot'
 if (Test-Path -LiteralPath $defaultProfileCrabot) { throw "Unexpected pre-existing default profile directory: $defaultProfileCrabot" }

 # Scenario A: silent /S /D=... rejections against non-root invalid targets
 $silentDirty = Start-Process $Installer -ArgumentList "/S /D=$dirtyTarget" -Wait -PassThru
 if ($silentDirty.ExitCode -eq 0) { throw "Silent install to dirty target $dirtyTarget unexpectedly succeeded" }
 if ([IO.File]::ReadAllText((Join-Path $dirtyTarget 'my-file.txt')) -ne 'do-not-delete') { throw 'Silent dirty rejection modified my-file.txt' }
 if (Test-Path -LiteralPath (Join-Path $dirtyTarget 'program')) { throw 'Silent dirty rejection created program directory' }
 if (Test-Path 'HKCU:\Software\Crabot\Desktop') { throw 'Silent dirty rejection wrote InstallLocation registry' }
 if (Test-Path -LiteralPath $defaultProfileCrabot) { throw "Silent dirty rejection unexpectedly fell back to $defaultProfileCrabot" }

 $silentBroad = Start-Process $Installer -ArgumentList "/S /D=$broadTarget" -Wait -PassThru
 if ($silentBroad.ExitCode -eq 0) { throw "Silent install to broad target $broadTarget unexpectedly succeeded" }
 if ([IO.File]::ReadAllText((Join-Path $broadTarget 'data\keep.txt')) -ne 'preserve-broad-data') { throw 'Silent broad rejection modified data\keep.txt' }
 if (!(Test-RuleSidPresent $broadTarget 'S-1-5-11')) { throw 'Silent broad rejection mutated ACL' }
 if (Test-Path -LiteralPath (Join-Path $broadTarget 'program')) { throw 'Silent broad rejection created program directory' }
 if (Test-Path 'HKCU:\Software\Crabot\Desktop') { throw 'Silent broad rejection wrote InstallLocation registry' }
 if (Test-Path -LiteralPath $defaultProfileCrabot) { throw "Silent broad rejection unexpectedly fell back to $defaultProfileCrabot" }

 $silentFat = Start-Process $Installer -ArgumentList "/S /D=$fatTarget" -Wait -PassThru
 if ($silentFat.ExitCode -eq 0) { throw "Silent install to FAT32 target $fatTarget unexpectedly succeeded" }
 if (Test-Path -LiteralPath $fatTarget) { throw "Silent FAT32 rejection created $fatTarget" }
 if (Test-Path 'HKCU:\Software\Crabot\Desktop') { throw 'Silent FAT32 rejection wrote InstallLocation registry' }
 if (Test-Path -LiteralPath $defaultProfileCrabot) { throw "Silent FAT32 rejection unexpectedly fell back to $defaultProfileCrabot" }

 Write-Output "CRABOT_UI_SILENT_REJECTIONS dirty_exit=$($silentDirty.ExitCode) broad_exit=$($silentBroad.ExitCode) fat32_exit=$($silentFat.ExitCode) ok=true"

 # Scenario B: interactive GUI walkthrough
 $process = Start-Process $Installer -PassThru
 $null = $process.Handle
 [void]$owned.Add([uint32]$process.Id)

 function Refresh-Owned {
  foreach ($row in @(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId)) {
   if ($owned.Contains([uint32]$row.ParentProcessId)) { [void]$owned.Add([uint32]$row.ProcessId) }
  }
 }

 function Expect-Rejection([IntPtr]$Wizard, [IntPtr]$Edit, [IntPtr]$NextBtn, [string]$TargetPath, [string]$Pattern, [string]$CaseName) {
  [InstallDirUI]::SetText($Edit, $TargetPath)
  Start-Sleep -Milliseconds 300
  if ([InstallDirUI]::Text($Edit) -ne $TargetPath) { throw "Failed to populate edit control for $CaseName" }
  if (![InstallDirUI]::IsWindowEnabled($NextBtn)) { throw "Next/Install button disabled unexpectedly for $CaseName ($TargetPath)" }
  [void][InstallDirUI]::SetForegroundWindow($Wizard)
  [InstallDirUI]::ClickAsync($NextBtn)

  $popup = [IntPtr]::Zero
  $popLimit = (Get-Date).AddSeconds(30)
  while ((Get-Date) -lt $popLimit) {
   Refresh-Owned
   $process.Refresh()
   if ($process.HasExited) { throw "Installer exited unexpectedly during $CaseName rejection (code $($process.ExitCode))" }
   foreach ($w in [InstallDirUI]::Windows()) {
    if ($w -ne $Wizard -and [InstallDirUI]::IsWindowVisible($w) -and $owned.Contains([InstallDirUI]::Pid($w)) -and [InstallDirUI]::ClassName($w) -eq '#32770') {
     $popup = $w; break
    }
   }
   if ($popup -ne [IntPtr]::Zero) { break }
   Start-Sleep -Milliseconds 150
  }
  if ($popup -eq [IntPtr]::Zero) { throw "Expected MessageBox popup for $CaseName ($TargetPath)" }

  $texts = @([InstallDirUI]::Text($popup)) + @([InstallDirUI]::Children($popup) | ForEach-Object { [InstallDirUI]::Text($_) })
  $joined = ($texts | Where-Object { $_ }) -join "`n"
  Write-Output ("CRABOT_UI_DIR_POPUP case=$CaseName text=" + ($joined -replace '\r?\n', ' | '))
  if ($joined -notmatch $Pattern) { throw "Unexpected popup text for $CaseName`: $joined" }

  $okBtn = [IntPtr]::Zero
  foreach ($c in [InstallDirUI]::Children($popup)) {
   if ([InstallDirUI]::IsWindowVisible($c) -and [InstallDirUI]::ClassName($c) -eq 'Button') { $okBtn = $c; break }
  }
  if ($okBtn -eq [IntPtr]::Zero) { throw "No OK button found in popup for $CaseName" }
  [void][InstallDirUI]::SetForegroundWindow($popup)
  [InstallDirUI]::ClickAsync($okBtn)

  $closeLimit = (Get-Date).AddSeconds(10)
  while ((Get-Date) -lt $closeLimit -and [InstallDirUI]::IsWindowVisible($popup)) { Start-Sleep -Milliseconds 100 }
  Start-Sleep -Milliseconds 250
  $process.Refresh()
  if ($process.HasExited) { throw "Installer exited after closing popup for $CaseName" }
  if ([InstallDirUI]::FindEdit($Wizard) -eq [IntPtr]::Zero) { throw "Wizard left Directory page after rejection for $CaseName" }
  Write-Output "CRABOT_UI_DIR_REJECT case=$CaseName ok=true"
 }

 # 1) Wait for Welcome page and click Next
 $wizard = [IntPtr]::Zero
 $welcomeLimit = (Get-Date).AddMinutes(2)
 while ((Get-Date) -lt $welcomeLimit) {
  Refresh-Owned
  foreach ($w in [InstallDirUI]::Windows()) {
   if ([InstallDirUI]::IsWindowVisible($w) -and $owned.Contains([InstallDirUI]::Pid($w)) -and [InstallDirUI]::ClassName($w) -eq '#32770') {
    $btn = [InstallDirUI]::GetDlgItem($w, 1)
    if ($btn -ne [IntPtr]::Zero -and [InstallDirUI]::IsWindowEnabled($btn) -and ([InstallDirUI]::Text($btn) -match '下一步|Next')) {
     $wizard = $w
     [void][InstallDirUI]::SetForegroundWindow($w)
     [InstallDirUI]::ClickAsync($btn)
     break
    }
   }
  }
  if ($wizard -ne [IntPtr]::Zero) { break }
  $process.Refresh()
  if ($process.HasExited) { throw "Installer exited before Welcome page ($($process.ExitCode))" }
  Start-Sleep -Milliseconds 200
 }
 if ($wizard -eq [IntPtr]::Zero) { throw 'Timed out waiting for Welcome page' }

 # 2) Wait for Directory page Edit box
 $edit = [IntPtr]::Zero
 $nextBtn = [IntPtr]::Zero
 $dirLimit = (Get-Date).AddSeconds(30)
 while ((Get-Date) -lt $dirLimit) {
  $edit = [InstallDirUI]::FindEdit($wizard)
  $nextBtn = [InstallDirUI]::GetDlgItem($wizard, 1)
  if ($edit -ne [IntPtr]::Zero -and $nextBtn -ne [IntPtr]::Zero) { break }
  Start-Sleep -Milliseconds 150
 }
 if ($edit -eq [IntPtr]::Zero) { throw 'Timed out waiting for Directory page Edit control' }
 Write-Output ("CRABOT_UI_DIR_PAGE_READY next=" + [InstallDirUI]::Text($nextBtn))

 # Case 4: Drive root D:\ in UI
 [InstallDirUI]::SetText($edit, $drive)
 Start-Sleep -Milliseconds 300
 if (![InstallDirUI]::IsWindowEnabled($nextBtn)) {
  Write-Output 'CRABOT_UI_DIR_REJECT case=drive_root method=button_disabled ok=true'
 } else {
  Expect-Rejection $wizard $edit $nextBtn $drive '不能直接安装到磁盘根目录' 'drive_root'
 }

 # Case 5: FAT32 partition
 Expect-Rejection $wizard $edit $nextBtn $fatTarget '(?s)不支持 Windows 目录权限保护.*FAT32' 'fat32'
 if (Test-Path -LiteralPath $fatTarget) { throw "FAT32 rejection created $fatTarget" }

 # Case 2: Unknown non-empty directory
 Expect-Rejection $wizard $edit $nextBtn $dirtyTarget '非空且不是已有的 Crabot 安装目录' 'unknown_nonempty'
 if ([IO.File]::ReadAllText((Join-Path $dirtyTarget 'my-file.txt')) -ne 'do-not-delete') { throw 'Dirty directory file was modified' }
 if (Test-Path 'HKCU:\Software\Crabot\Desktop') { throw 'InstallLocation registry was written after rejected directory' }

 # Case 3a: Existing broad-ACL Crabot directory
 Expect-Rejection $wizard $edit $nextBtn $broadTarget '(?s)访问权限不符合安全要求.*Authenticated Users' 'broad_existing'
 if ([IO.File]::ReadAllText((Join-Path $broadTarget 'data\keep.txt')) -ne 'preserve-broad-data') { throw 'Broad directory data was modified' }
 if (!(Test-RuleSidPresent $broadTarget 'S-1-5-11')) { throw 'Broad directory ACL was modified unexpectedly' }

 # Case 1: Empty inherited broad-ACL directory (exact D:\Crabot reproduction) -> installs cleanly and locks ACL
 [InstallDirUI]::SetText($edit, $emptyTarget)
 Start-Sleep -Milliseconds 300
 if ([InstallDirUI]::Text($edit) -ne $emptyTarget) { throw 'Failed to set emptyTarget path' }
 if (![InstallDirUI]::IsWindowEnabled($nextBtn)) { throw 'Install button disabled for emptyTarget' }
 [void][InstallDirUI]::SetForegroundWindow($wizard)
 [InstallDirUI]::ClickAsync($nextBtn)

 # Wait for ShortcutOptionsPage ("选择附加任务") and verify desktop shortcut checkbox defaults to checked
 $shortcutCb = [IntPtr]::Zero
 $taskPageOk = $false
 $optLimit = (Get-Date).AddSeconds(30)
 while ((Get-Date) -lt $optLimit) {
  Refresh-Owned
  foreach ($w in [InstallDirUI]::Windows()) {
   if ($w -ne $wizard -and [InstallDirUI]::IsWindowVisible($w) -and $owned.Contains([InstallDirUI]::Pid($w)) -and [InstallDirUI]::ClassName($w) -eq '#32770') {
    $popTexts = @([InstallDirUI]::Text($w)) + @([InstallDirUI]::Children($w) | ForEach-Object { [InstallDirUI]::Text($_) })
    throw ('Unexpected popup before ShortcutOptionsPage: ' + (($popTexts | Where-Object { $_ }) -join ' | '))
   }
  }
  $shortcutCb = [InstallDirUI]::FindVisibleControlByText($wizard, 'Button', '创建桌面快捷方式')
  $wizardTexts = @([InstallDirUI]::Text($wizard)) + @([InstallDirUI]::Children($wizard) | ForEach-Object { [InstallDirUI]::Text($_) })
  $taskPageOk = (($wizardTexts -join "`n") -match '选择附加任务')
  $installBtn = [InstallDirUI]::GetDlgItem($wizard, 1)
  if ($shortcutCb -ne [IntPtr]::Zero -and $taskPageOk -and $installBtn -ne [IntPtr]::Zero -and [InstallDirUI]::IsWindowEnabled($installBtn) -and ([InstallDirUI]::Text($installBtn) -match '安装|Install')) { break }
  $process.Refresh()
  if ($process.HasExited) { throw "Installer exited before ShortcutOptionsPage in Case 1 ($($process.ExitCode))" }
  Start-Sleep -Milliseconds 150
 }
 if ($shortcutCb -eq [IntPtr]::Zero -or !$taskPageOk) { throw 'Timed out waiting for ShortcutOptionsPage in Case 1' }
 if ([InstallDirUI]::GetCheck($shortcutCb) -ne 1) { throw "Desktop shortcut checkbox was not checked by default (state=$([InstallDirUI]::GetCheck($shortcutCb)))" }
 Write-Output 'CRABOT_UI_CASE1_TASK_OPTIONS desktop_shortcut_default_checked=true'
 [void][InstallDirUI]::SetForegroundWindow($wizard)
 [InstallDirUI]::ClickAsync([InstallDirUI]::GetDlgItem($wizard, 1))

 $finished = $false
 $finishLimit = (Get-Date).AddMinutes(10)
 while ((Get-Date) -lt $finishLimit) {
  Refresh-Owned
  foreach ($w in [InstallDirUI]::Windows()) {
   if (!$owned.Contains([InstallDirUI]::Pid($w)) -or ![InstallDirUI]::IsWindowVisible($w)) { continue }
   $texts = @([InstallDirUI]::Text($w)) + @([InstallDirUI]::Children($w) | ForEach-Object { [InstallDirUI]::Text($_) })
   $all = ($texts | Where-Object { $_ }) -join "`n"
   if ($w -ne $wizard -and [InstallDirUI]::ClassName($w) -eq '#32770') {
    throw "Unexpected popup during Case 1 install: $all"
   }
   if ($all -match '安装已中止|安装程序并未成功|无法创建程序目录|无法准备程序目录|Installation Aborted') {
    throw "Case 1 installer visibly aborted: $all"
   }
   if ($w -eq $wizard) {
    $b = [InstallDirUI]::GetDlgItem($w, 1)
    if ($b -ne [IntPtr]::Zero -and [InstallDirUI]::IsWindowEnabled($b) -and ([InstallDirUI]::Text($b) -match '完成|Finish')) {
     $finished = $true; break
    }
   }
  }
  if ($finished) { break }
  $process.Refresh()
  if ($process.HasExited) { throw "Installer exited before Finish in Case 1 ($($process.ExitCode))" }
  Start-Sleep -Milliseconds 300
 }
 if (!$finished) { throw 'Timed out waiting for Finish page in Case 1' }

 # Verify private ACL and deferred InstallLocation right before clicking Finish
 $currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
 if ((Get-OwnerSid $emptyTarget) -ne $currentSid) { throw "Unexpected owner on installed $emptyTarget" }
 $emptyAcl = Get-Acl -LiteralPath $emptyTarget
 if (!$emptyAcl.AreAccessRulesProtected) { throw "Installed $emptyTarget DACL is not protected" }
 $rules = @($emptyAcl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
 if ($rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $currentSid -or $rules[0].AccessControlType -ne 'Allow') {
  throw "Installed $emptyTarget did not lock down to current user only"
 }
 $regLoc = (Get-ItemProperty 'HKCU:\Software\Crabot\Desktop' -Name 'InstallLocation').InstallLocation
 if ($regLoc -ne $emptyTarget) { throw "Expected InstallLocation=$emptyTarget, got $regLoc" }
 $expectedGuiExe = [IO.Path]::GetFullPath((Join-Path $emptyTarget 'program\gui\Crabot.exe'))
 $expectedGuiDir = [IO.Path]::GetFullPath((Join-Path $emptyTarget 'program\gui'))
 $wshell = New-Object -ComObject WScript.Shell
 foreach ($entryItem in @(@{ name = 'start_menu'; path = $osStartMenu }, @{ name = 'desktop'; path = $osDesktopShortcut })) {
  if (!(Test-Path -LiteralPath $entryItem.path)) { throw "Case 1 missing $($entryItem.name) shortcut at $($entryItem.path)" }
  $lnk = $wshell.CreateShortcut($entryItem.path)
  if ($lnk.TargetPath -ne $expectedGuiExe) { throw "Case 1 $($entryItem.name) TargetPath mismatch: $($lnk.TargetPath) != $expectedGuiExe" }
  if ($lnk.WorkingDirectory -ne $expectedGuiDir) { throw "Case 1 $($entryItem.name) WorkingDirectory mismatch: $($lnk.WorkingDirectory) != $expectedGuiDir" }
  if ($lnk.Description -ne 'Crabot') { throw "Case 1 $($entryItem.name) Description mismatch: $($lnk.Description)" }
 }
 Write-Output "CRABOT_UI_CASE1_PREFINISH path=$emptyTarget acl_private=true registry_ok=true start_menu_ok=true desktop_shortcut_ok=true"

 # Click Finish -> launches Crabot.exe and exits 0
 $finishBtn = [InstallDirUI]::GetDlgItem($wizard, 1)
 [void][InstallDirUI]::SetForegroundWindow($wizard)
 [InstallDirUI]::ClickAsync($finishBtn)
 if (!$process.WaitForExit(60000) -or $process.ExitCode -ne 0) {
  throw "Installer failed to exit 0 after Finish ($($process.HasExited) / $($process.ExitCode))"
 }

 $readyOk = $false
 $command = Join-Path $emptyTarget 'bin\crabot.exe'
 $bootLog = Join-Path $emptyTarget 'data\desktop-profile\bootstrap.log'
 $readyLimit = (Get-Date).AddMinutes(4)
 while ((Get-Date) -lt $readyLimit) {
  if ((Test-Path -LiteralPath (Join-Path $emptyTarget 'desktop-installation.json')) -and (Test-Path -LiteralPath $command) -and (Test-Path -LiteralPath $bootLog)) {
   $bootLines = @(Get-Content -LiteralPath $bootLog -ErrorAction SilentlyContinue | Where-Object { $_.Trim() } | ForEach-Object { try { $_ | ConvertFrom-Json } catch { $null } })
   if (@($bootLines | Where-Object { $_ -and $_.phase -eq 'app-ready' }).Count -gt 0) {
    $raw = & $command status --json 2>&1
    if ($LASTEXITCODE -eq 0) {
     $status = try { ($raw -join "`n") | ConvertFrom-Json } catch { $null }
     if ($status -and $status.running -eq $true -and $status.data_dir -eq (Join-Path $emptyTarget 'data')) {
      $mods = @($status.modules | Where-Object { $_.module_id -in @('admin-web','crabot-agent','memory-default') -and $_.status -eq 'running' })
      if ($mods.Count -eq 3) { $readyOk = $true; break }
     }
    }
   }
  }
  Start-Sleep -Milliseconds 500
 }
 if (!$readyOk) {
  if (Test-Path -LiteralPath $bootLog) { Get-Content -LiteralPath $bootLog | Write-Output }
  throw 'Case 1 first launch from Finish did not reach ready status'
 }
 $installedRecord = Get-Content (Join-Path $emptyTarget 'desktop-installation.json') -Raw | ConvertFrom-Json
 if ($installedRecord.install_root -ne $emptyTarget) { throw "Unexpected install_root $($installedRecord.install_root)" }
 Write-Output "CRABOT_UI_CASE1_LAUNCHED root=$emptyTarget ready=true"

 # Case 3b: real packaged Crabot.exe checks windowsRoot BEFORE creating data/desktop-profile and logs failure to AppData bootstrap.log
 Stop-OwnedCrabot $emptyTarget
 Start-Sleep -Milliseconds 500
 Remove-Item -LiteralPath (Join-Path $emptyTarget 'data') -Recurse -Force
 Remove-Item -LiteralPath (Join-Path $emptyTarget 'desktop-installation.json') -Force
 & $icacls $emptyTarget /grant '*S-1-5-11:(OI)(CI)(M)' | Write-Output
 if ($LASTEXITCODE -ne 0) { throw 'icacls grant failed for Case 3b' }

 $fallbackDir = Join-Path $env:APPDATA 'Crabot\bootstrap\desktop-profile'
 if (Test-Path -LiteralPath $fallbackDir) { Remove-Item -LiteralPath $fallbackDir -Recurse -Force }
 $fallbackLog = Join-Path $fallbackDir 'bootstrap.log'

 $guiExe = Join-Path $emptyTarget 'program\gui\Crabot.exe'
 $guiProc = Start-Process $guiExe -PassThru
 [void]$owned.Add([uint32]$guiProc.Id)
 $matchedFailure = $null
 $case3Limit = (Get-Date).AddSeconds(60)
 while ((Get-Date) -lt $case3Limit) {
  if (Test-Path -LiteralPath $fallbackLog) {
   $records = @(Get-Content -LiteralPath $fallbackLog -ErrorAction SilentlyContinue | Where-Object { $_.Trim() } | ForEach-Object { try { $_ | ConvertFrom-Json } catch { $null } })
   $matchedFailure = @($records | Where-Object { $_ -and $_.phase -eq 'data-preparation-failed' -and $_.code -eq 'CRABOT_DATA_NOT_PRIVATE' }) | Select-Object -First 1
   if ($matchedFailure) { break }
  }
  $guiProc.Refresh()
  if ($guiProc.HasExited) { break }
  Start-Sleep -Milliseconds 250
 }
 if (!$matchedFailure) {
  if (Test-Path -LiteralPath $fallbackLog) { Get-Content -LiteralPath $fallbackLog | Write-Output }
  throw "Case 3b packaged Crabot.exe did not record CRABOT_DATA_NOT_PRIVATE to $fallbackLog (exited=$($guiProc.HasExited))"
 }
 if ($matchedFailure.detail -notlike "*$emptyTarget*" -or $matchedFailure.detail -notmatch 'Authenticated Users|S-1-5-11') {
  throw "Case 3b bootstrap.log detail did not identify unexpected broad ACL on $emptyTarget`: $($matchedFailure.detail)"
 }
 Start-Sleep -Seconds 1
 if (Test-Path -LiteralPath (Join-Path $emptyTarget 'data')) { throw 'Case 3b created data directory even though windowsRoot failed ACL check' }
 if (!(Test-RuleSidPresent $emptyTarget 'S-1-5-11')) { throw 'Case 3b mutated original directory permissions' }
 Write-Output ("CRABOT_UI_CASE3B_BOOTSTRAP_LOG ok=true data_created=false detail=" + ($matchedFailure.detail -replace '\r?\n', ' '))
 Stop-OwnedCrabot $emptyTarget
 Start-Sleep -Seconds 1

 # Case 6: remediate broad ACL, write data/sentinel.txt, silent overwrite install preserves sentinel
 & $icacls $emptyTarget /remove:g '*S-1-5-11' | Write-Output
 if ($LASTEXITCODE -ne 0) { throw 'icacls remove failed for Case 6' }
 $dataDir = Join-Path $emptyTarget 'data'
 New-Item -ItemType Directory -Path $dataDir | Out-Null
 $sentinel = Join-Path $dataDir 'sentinel.txt'
 [IO.File]::WriteAllText($sentinel, 'keep-on-reinstall')
 if (Test-Path -LiteralPath $osDesktopShortcut) { Remove-Item -LiteralPath $osDesktopShortcut -Force }
 $silentUpgrade = Start-Process $Installer -ArgumentList "/S /D=$emptyTarget" -Wait -PassThru
 if ($silentUpgrade.ExitCode -ne 0) { throw "Case 6 silent reinstall failed ($($silentUpgrade.ExitCode))" }
 if ([IO.File]::ReadAllText($sentinel) -ne 'keep-on-reinstall') { throw 'Case 6 did not preserve data/sentinel.txt' }
 if (!(Test-Path -LiteralPath (Join-Path $emptyTarget 'program\desktop-payload.json'))) { throw 'Case 6 missing desktop-payload.json' }
 if (!(Test-Path -LiteralPath $osDesktopShortcut)) { throw 'Case 6 silent reinstall did not create Desktop Crabot.lnk' }
 if ($wshell.CreateShortcut($osDesktopShortcut).TargetPath -ne $expectedGuiExe) { throw 'Case 6 Desktop shortcut target mismatch' }
 Write-Output 'CRABOT_UI_CASE6_REINSTALL preserved_data=true desktop_shortcut_silent=true exit=0'

 # Case 7: Interactive reinstall with "创建桌面快捷方式" unchecked leaves Desktop\Crabot.lnk absent while updating Start Menu
 Remove-Item -LiteralPath $osDesktopShortcut -Force
 $p7 = Start-Process $Installer -PassThru
 $null = $p7.Handle
 [void]$owned.Add([uint32]$p7.Id)
 try {
  $w7 = [IntPtr]::Zero
  $w7Limit = (Get-Date).AddMinutes(2)
  while ((Get-Date) -lt $w7Limit) {
   Refresh-Owned
   foreach ($w in [InstallDirUI]::Windows()) {
    if ([InstallDirUI]::IsWindowVisible($w) -and $owned.Contains([InstallDirUI]::Pid($w)) -and [InstallDirUI]::ClassName($w) -eq '#32770') {
     $btn = [InstallDirUI]::GetDlgItem($w, 1)
     if ($btn -ne [IntPtr]::Zero -and [InstallDirUI]::IsWindowEnabled($btn) -and ([InstallDirUI]::Text($btn) -match '下一步|Next')) {
      $w7 = $w
      [void][InstallDirUI]::SetForegroundWindow($w)
      [InstallDirUI]::ClickAsync($btn)
      break
     }
    }
   }
   if ($w7 -ne [IntPtr]::Zero) { break }
   $p7.Refresh(); if ($p7.HasExited) { throw "Case 7 exited before Welcome ($($p7.ExitCode))" }
   Start-Sleep -Milliseconds 150
  }
  if ($w7 -eq [IntPtr]::Zero) { throw 'Case 7 timed out waiting for Welcome' }

  $cb7 = [IntPtr]::Zero
  $clickedDirNext = $false
  $c7Limit = (Get-Date).AddSeconds(45)
  while ((Get-Date) -lt $c7Limit) {
   Refresh-Owned
   $cb7 = [InstallDirUI]::FindVisibleControlByText($w7, 'Button', '创建桌面快捷方式')
   $btn7 = [InstallDirUI]::GetDlgItem($w7, 1)
   if ($cb7 -ne [IntPtr]::Zero -and $btn7 -ne [IntPtr]::Zero -and [InstallDirUI]::IsWindowEnabled($btn7) -and ([InstallDirUI]::Text($btn7) -match '安装|Install')) { break }
   if (!$clickedDirNext) {
    $edit7 = [InstallDirUI]::FindEdit($w7)
    if ($edit7 -ne [IntPtr]::Zero -and $btn7 -ne [IntPtr]::Zero -and [InstallDirUI]::IsWindowEnabled($btn7) -and ([InstallDirUI]::Text($btn7) -match '下一步|Next')) {
     $clickedDirNext = $true
     [void][InstallDirUI]::SetForegroundWindow($w7)
     [InstallDirUI]::ClickAsync($btn7)
    }
   }
   $p7.Refresh(); if ($p7.HasExited) { throw "Case 7 exited before ShortcutOptionsPage ($($p7.ExitCode))" }
   Start-Sleep -Milliseconds 150
  }
  if ($cb7 -eq [IntPtr]::Zero) { throw 'Case 7 timed out waiting for ShortcutOptionsPage' }
  if ([InstallDirUI]::GetCheck($cb7) -ne 1) { throw 'Case 7 checkbox was not checked by default' }
  [void][InstallDirUI]::SetForegroundWindow($w7)
  [InstallDirUI]::ClickSync($cb7)
  $uncheckLimit = (Get-Date).AddSeconds(5)
  while ((Get-Date) -lt $uncheckLimit -and [InstallDirUI]::GetCheck($cb7) -ne 0) { Start-Sleep -Milliseconds 50 }
  if ([InstallDirUI]::GetCheck($cb7) -ne 0) { throw 'Case 7 failed to uncheck desktop shortcut option' }
  [InstallDirUI]::ClickAsync([InstallDirUI]::GetDlgItem($w7, 1))

  $done7 = $false
  $f7Limit = (Get-Date).AddMinutes(10)
  while ((Get-Date) -lt $f7Limit) {
   Refresh-Owned
   $btn7 = [InstallDirUI]::GetDlgItem($w7, 1)
   if ($btn7 -ne [IntPtr]::Zero -and [InstallDirUI]::IsWindowEnabled($btn7) -and ([InstallDirUI]::Text($btn7) -match '完成|Finish')) { $done7 = $true; break }
   $p7.Refresh(); if ($p7.HasExited) { throw "Case 7 exited before Finish ($($p7.ExitCode))" }
   Start-Sleep -Milliseconds 250
  }
  if (!$done7) { throw 'Case 7 timed out waiting for Finish' }
  $runCb = [InstallDirUI]::FindVisibleControlByText($w7, 'Button', '打开 Crabot')
  if ($runCb -ne [IntPtr]::Zero -and [InstallDirUI]::GetCheck($runCb) -eq 1) {
   [InstallDirUI]::ClickSync($runCb)
   $rLimit = (Get-Date).AddSeconds(5)
   while ((Get-Date) -lt $rLimit -and [InstallDirUI]::GetCheck($runCb) -ne 0) { Start-Sleep -Milliseconds 50 }
  }
  [InstallDirUI]::ClickAsync([InstallDirUI]::GetDlgItem($w7, 1))
  if (!$p7.WaitForExit(60000) -or $p7.ExitCode -ne 0) { throw "Case 7 failed to exit 0 ($($p7.HasExited) / $($p7.ExitCode))" }
  if (Test-Path -LiteralPath $osDesktopShortcut) { throw 'Case 7 created Desktop Crabot.lnk despite unchecked option' }
  if (!(Test-Path -LiteralPath $osStartMenu) -or $wshell.CreateShortcut($osStartMenu).TargetPath -ne $expectedGuiExe) { throw 'Case 7 Start Menu shortcut missing or wrong target' }
  Write-Output 'CRABOT_UI_CASE7_UNCHECKED_DESKTOP desktop_shortcut_created=false start_menu_ok=true exit=0'
 } finally {
  $p7.Refresh()
  if (!$p7.HasExited) { $p7.Kill(); [void]$p7.WaitForExit(5000) }
 }

 $summary = @{
  windows_ui_install_dir_acceptance = $true
  silent_invalid_targets_rejected = $true
  ui_drive_root_blocked = $true
  ui_fat32_rejected = $true
  ui_unknown_nonempty_rejected = $true
  ui_broad_existing_rejected = $true
  empty_broad_dir_recreated_private_and_booted = $true
  broad_install_root_gui_logged_fallback_without_data_profile = $true
  reinstall_preserved_user_data = $true
  desktop_shortcut_default_checked_and_created = $true
  desktop_shortcut_silent_created = $true
  desktop_shortcut_unchecked_skipped = $true
 } | ConvertTo-Json -Compress
 Write-Output ("CRABOT_WINDOWS_INSTALL_DIR_UI_ACCEPTANCE " + $summary)
} finally {
 foreach ($r in @($emptyTarget)) { Stop-OwnedCrabot $r }
 if ($process) {
  $process.Refresh()
  if (!$process.HasExited) { $process.Kill(); [void]$process.WaitForExit(5000) }
 }
 foreach ($id in $owned) {
  try {
   $p = [Diagnostics.Process]::GetProcessById($id)
   $img = $p.MainModule.FileName
   if ($img -and $img.StartsWith($emptyTarget + '\', [StringComparison]::OrdinalIgnoreCase)) {
    $p.Kill(); [void]$p.WaitForExit(5000)
   }
  } catch {}
 }
 if (Test-Path -LiteralPath $fatDisk) {
  try { Invoke-DiskPart @("select vdisk file=`"$fatDisk`"", 'detach vdisk') } catch {}
 }
 foreach ($p in @($fatRoot, $emptyTarget, $dirtyTarget, $broadTarget)) {
  if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Recurse -Force -ErrorAction SilentlyContinue }
 }
 if (Test-Path 'HKCU:\Software\Crabot\Desktop') { Remove-Item 'HKCU:\Software\Crabot\Desktop' -Recurse -Force -ErrorAction SilentlyContinue }
 if (Test-Path $uninstallRoot) {
  foreach ($key in @(Get-ChildItem $uninstallRoot -ErrorAction SilentlyContinue)) {
   if ($key.PSChildName -like 'Crabot-*') {
    $loc = (Get-ItemProperty $key.PSPath -Name 'InstallLocation' -ErrorAction SilentlyContinue).InstallLocation
    if ($loc -like '*Crabot-ui-*') { Remove-Item $key.PSPath -Recurse -Force -ErrorAction SilentlyContinue }
   }
  }
 }
 if (Test-Path -LiteralPath $locatorFile) {
  $locRec = try { Get-Content -LiteralPath $locatorFile -Raw | ConvertFrom-Json } catch { $null }
  if ($locRec -and ($locRec.install_root -like '*Crabot-ui-*')) {
   Remove-Item -LiteralPath $locatorFile -Force -ErrorAction SilentlyContinue
  }
 }
 if ($menuBefore) { [IO.File]::WriteAllBytes($osStartMenu, $menuBefore) }
 elseif (Test-Path -LiteralPath $osStartMenu) { Remove-Item -LiteralPath $osStartMenu -Force -ErrorAction SilentlyContinue }
 if ($desktopBefore) { [IO.File]::WriteAllBytes($osDesktopShortcut, $desktopBefore) }
 elseif (Test-Path -LiteralPath $osDesktopShortcut) { Remove-Item -LiteralPath $osDesktopShortcut -Force -ErrorAction SilentlyContinue }
}
