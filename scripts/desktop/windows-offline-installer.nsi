; Replace the fixed program directory; user data remains outside it. GUI first use
; owns existing-data admission; no second installer or business process waits here.
!include "common.nsh"
!include "MUI2.nsh"
!include "nsDialogs.nsh"
!include "extractAppPackage.nsh"
!define CRABOT_GUI "$%CRABOT_WINDOWS_GUI%"
!define CRABOT_DECODER "$%CRABOT_WINDOWS_DECODER%"
!define CRABOT_DIRECTORY_HELPER "$%CRABOT_WINDOWS_DIRECTORY_HELPER%"
!define CRABOT_FILE_TABLE "$%CRABOT_WINDOWS_FILE_TABLE%"
!macroundef extractUsing7za
!macro extractUsing7za FILE
  DetailPrint "正在解包程序到 $INSTDIR"
  nsExec::ExecToLog '"$PLUGINSDIR\7za.exe" x -y -bb1 -bsp0 -spd -scsUTF-8 "-x@$PLUGINSDIR\preserved-files.txt" "-o$INSTDIR" "${FILE}"'
  Pop $0
  ${If} $0 != 0
    SetErrorLevel 1
    Abort "程序解包尚未完成，原数据未改动。请重新运行安装包。"
  ${EndIf}
!macroend
RequestExecutionLevel user
InstallDir "$PROFILE\Crabot"
InstallDirRegKey HKCU "Software\Crabot\Desktop" "InstallLocation"
Var ExistingDesktopRoot
Var OverlayMode
Var CreateDesktopShortcut
Var DesktopShortcutCheckbox
Var UninstallLeftovers
Var UninstallDeleteData
Var UninstallDataDir
Var UninstallSummary
Var UninstallId
Var UninstallFileCount
Var UninstallDirCount
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_FUNCTION OpenCrabot
!define MUI_FINISHPAGE_RUN_TEXT "打开 Crabot"
!insertmacro MUI_PAGE_WELCOME
!define MUI_PAGE_CUSTOMFUNCTION_PRE DirectoryPage
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE DirectoryLeave
!insertmacro MUI_PAGE_DIRECTORY
Page custom ShortcutOptionsPage ShortcutOptionsLeave
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_INSTFILES
!define MUI_FINISHPAGE_TITLE "CRABOT 已卸载。"
!define MUI_FINISHPAGE_TEXT "$UninstallSummary"
!insertmacro MUI_UNPAGE_FINISH
; The removal lists every leftover here, so the details stay open.
ShowUninstDetails show
!insertmacro addLangs
Function .onInit
  !insertmacro check64BitAndSetRegView
!ifdef APP_ARM64
  ${IfNot} ${IsNativeARM64}
    MessageBox MB_OK|MB_ICONSTOP "此安装包仅适用于 Windows 11 ARM64 设备。请在 x64 设备上使用对应的 Windows x64 安装包。"
    SetErrorLevel 1
    Quit
  ${EndIf}
!endif
  StrCpy $CreateDesktopShortcut ${BST_CHECKED}
  ReadRegStr $0 HKLM "SOFTWARE\Microsoft\Windows NT\CurrentVersion" "CurrentBuildNumber"
!ifdef APP_ARM64
  IntCmp $0 22000 Supported Unsupported Supported
  Unsupported:
    MessageBox MB_OK|MB_ICONSTOP "Crabot (Windows ARM64) 需要 Windows 11 (Build 22000) 或更新版本。"
    SetErrorLevel 1
    Quit
!else
  IntCmp $0 19041 Supported Unsupported Supported
  Unsupported:
    MessageBox MB_OK|MB_ICONSTOP "Crabot 需要 Windows 10 (2004 / Build 19041) 或更新版本。"
    SetErrorLevel 1
    Quit
!endif
  Supported:
  ; The archive is the only large TEMP file. Decoded programs go to the chosen disk.
  System::Call 'Kernel32::GetDiskFreeSpaceExW(t "$TEMP", *l .r1, p 0, p 0)i.r0'
  StrCmp $0 0 TempUnknown
  FileOpen $3 "$EXEPATH" r
  IfErrors TempUnknown
  FileSeek $3 0 END $4
  FileClose $3
  System::Int64Op $4 + 67108864
  Pop $2
  System::Int64Op $1 < $2
  Pop $0
  StrCmp $0 1 TempFull FindDesktop
  TempUnknown:
    MessageBox MB_OK|MB_ICONSTOP "无法读取系统临时目录空间，请确认临时目录可用后重试。尚未写入安装目录。"
    SetErrorLevel 1
    Quit
  TempFull:
    MessageBox MB_OK|MB_ICONSTOP "系统临时目录空间不足以暂存压缩包，尚未写入安装目录。请释放空间或更改系统临时目录后重试。"
    SetErrorLevel 1
    Quit
  FindDesktop:
  IfFileExists "$INSTDIR\desktop-installation.json" RegisteredTarget
  StrCmp $INSTDIR "$PROFILE\Crabot" 0 RegistryDone
  Goto RegistrySearch
  RegisteredTarget:
    StrCpy $ExistingDesktopRoot $INSTDIR
    Goto RegistryDone
  RegistrySearch:
  ; Existing desktop upgrades retain their original program location. This OS
  ; registration is a location hint; the GUI verifies actual binding and data.
  StrCpy $0 0
  RegistryLoop:
    EnumRegKey $1 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall" $0
    StrCmp $1 "" RegistryDone
    IntOp $0 $0 + 1
    StrCpy $2 $1 7
    StrCmp $2 "Crabot-" 0 RegistryLoop
    ReadRegStr $2 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\$1" "InstallLocation"
    IfFileExists "$2\desktop-installation.json" 0 RegistryLoop
    StrCmp $ExistingDesktopRoot "" 0 RegistryDone
    StrCpy $ExistingDesktopRoot $2
    StrCpy $INSTDIR $2
    Goto RegistryLoop
  RegistryDone:
FunctionEnd
Function DirectoryPage
  StrCmp $ExistingDesktopRoot "" Done
  Abort
  Done:
FunctionEnd
Function ShortcutOptionsPage
  !insertmacro MUI_HEADER_TEXT "选择附加任务" "选择安装 Crabot 时要执行的附加任务。"
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}
  ${NSD_CreateCheckbox} 0 12u 100% 12u "创建桌面快捷方式"
  Pop $DesktopShortcutCheckbox
  ${NSD_SetState} $DesktopShortcutCheckbox $CreateDesktopShortcut
  nsDialogs::Show
FunctionEnd
Function ShortcutOptionsLeave
  ${NSD_GetState} $DesktopShortcutCheckbox $CreateDesktopShortcut
FunctionEnd
Function FormatDirectoryError
  ${If} $0 == 10
    StrCpy $2 "不能直接安装到磁盘根目录（如 D:\）。请指定一个子文件夹（例如 D:\Crabot）。"
  ${ElseIf} $0 == 11
    StrCpy $2 "所选磁盘分区不支持 Windows 目录权限保护（需要本地固定 NTFS/ReFS 分区，不能使用 FAT32/exFAT、只读卷或移动磁盘）。请改选 NTFS 分区上的目录。$\r$\n详情：$1"
  ${ElseIf} $0 == 12
    StrCpy $2 "所选路径已存在同名文件或符号链接/联接点，无法作为安装目录。请选择其它普通文件夹。"
  ${ElseIf} $0 == 13
    StrCpy $2 "所选目录 $INSTDIR 非空且不是已有的 Crabot 安装目录（未修改任何文件）。$\r$\n请勿把安装包或个人文件直接放在安装目录内；请选择一个新的空目录（如 D:\Crabot），或先移出目录内文件后重试。"
  ${ElseIf} $0 == 14
    StrCpy $2 "所选目录 $INSTDIR 已存在，但其访问权限不符合安全要求（未修改已有权限或数据）：允许其他用户/组写入或目录所有者不是当前账号。$\r$\n建议更换为一个新的空目录安装；若需沿用此目录，请先移除其他用户/组（如 Authenticated Users / Users / Everyone）的写入权限后重试。$\r$\n详情：$1"
  ${ElseIf} $0 == 15
    StrCpy $2 "空目录 $INSTDIR 正被资源管理器或终端占用，无法初始化目录权限。请关闭打开该文件夹的窗口后重试，或更换目录名。"
  ${Else}
    StrCpy $2 "无法准备程序目录 $INSTDIR。尚未解包程序；原数据未改动。错误：$0 $1"
  ${EndIf}
FunctionEnd
Function DirectoryLeave
  InitPluginsDir
  IfFileExists "$PLUGINSDIR\directory.exe" +2
  File /oname=$PLUGINSDIR\directory.exe "${CRABOT_DIRECTORY_HELPER}"
  nsExec::ExecToStack '"$PLUGINSDIR\directory.exe" "$INSTDIR" --check-target'
  Pop $0
  Pop $1
  ${If} $0 != 0
    Call FormatDirectoryError
    MessageBox MB_OK|MB_ICONEXCLAMATION "$2"
    Abort
  ${EndIf}
FunctionEnd
Section "安装 Crabot"
  ; An interrupted removal keeps its marker until the uninstaller ends, so the
  ; user chooses between finishing that removal and reinstalling over it.
  IfFileExists "$INSTDIR\.desktop-removal.json" 0 RemovalStateChecked
  MessageBox MB_YESNOCANCEL|MB_ICONINFORMATION "检测到上次卸载中断，数据已保留。$\r$\n$\r$\n[是] 保留数据重新安装$\r$\n[否] 继续卸载$\r$\n[取消] 退出安装程序" /SD IDYES IDYES RemovalStateChecked IDNO ResumeRemoval
  SetErrorLevel 1
  Abort "已取消安装，未做更改。"
  ResumeRemoval:
  ; Hand off without waiting: the installer owns no step of a removal, and the
  ; uninstaller copies itself to TEMP on its own so it can delete uninstall.exe.
  IfFileExists "$INSTDIR\uninstall.exe" 0 RemovalRunnerMissing
  Exec '"$INSTDIR\uninstall.exe"'
  SetErrorLevel 0
  Quit
  RemovalRunnerMissing:
  SetErrorLevel 1
  Abort "未找到卸载程序，未做更改。请改选保留数据重新安装。"
  RemovalStateChecked:
  IfFileExists "$INSTDIR\program\desktop-payload.json" +2
!ifdef APP_ARM64_UNPACKED_SIZE
  AddSize ${APP_ARM64_UNPACKED_SIZE}
!else
  AddSize ${APP_64_UNPACKED_SIZE}
!endif
  InitPluginsDir
  File /oname=$PLUGINSDIR\7za.exe "${CRABOT_DECODER}"
  IfFileExists "$PLUGINSDIR\directory.exe" +2
  File /oname=$PLUGINSDIR\directory.exe "${CRABOT_DIRECTORY_HELPER}"
  File /oname=$PLUGINSDIR\program-files.tsv "${CRABOT_FILE_TABLE}"
  nsExec::ExecToStack '"$PLUGINSDIR\directory.exe" "$INSTDIR"'
  Pop $0
  Pop $1
  ${If} $0 != 0
    SetErrorLevel 1
    DetailPrint "$1"
    Call FormatDirectoryError
    Abort "$2"
  ${EndIf}
  CheckRunning:
  nsExec::ExecToStack '"$PLUGINSDIR\directory.exe" "$INSTDIR" --check-programs'
  Pop $0
  Pop $1
  StrCmp $0 0 NotRunning
  StrCmp $0 2 InUse
  SetErrorLevel 1
  Abort "无法检查本安装的程序文件。错误：$1"
  InUse:
  MessageBox MB_RETRYCANCEL|MB_ICONINFORMATION "Crabot 程序文件仍在使用中。请退出 Crabot（包括托盘后台），然后重试。$\r$\n$1" /SD IDCANCEL IDRETRY CheckRunning
  SetErrorLevel 1
  Abort "已取消安装，尚未替换程序，原数据保留。"
  NotRunning:
  ; Only the dedicated product directory is replaced. Never remove INSTDIR,
  ; data, workspaces, historical runtimes or the installation/data binding.
  IfFileExists "$INSTDIR\program\*" 0 ProgramReady
  IfFileExists "$INSTDIR\program\desktop-payload.json" KnownProgram
  ReadRegStr $0 HKCU "Software\Crabot\Desktop" "InstallLocation"
  StrCmp $0 "$INSTDIR" KnownProgram
  SetErrorLevel 1
  Abort "所选位置已有无法识别的 program 文件夹，未删除或覆盖。请选择其它程序位置。"
  KnownProgram:
  ProgramReady:
  StrCpy $OverlayMode ""
  IfSilent 0 PrepareOverlay
  StrCpy $OverlayMode "--silent"
  PrepareOverlay:
  DetailPrint "正在比较运行环境并检查需要替换的文件"
  nsExec::ExecToStack '"$PLUGINSDIR\directory.exe" "$INSTDIR" --prepare-overlay "$PLUGINSDIR\program-files.tsv" "$PLUGINSDIR\preserved-files.txt" --parent=$HWNDPARENT $OverlayMode'
  Pop $0
  Pop $1
  StrCmp $0 0 OverlayReady
  StrCmp $0 2 OverlayInUse
  StrCmp $0 3 OverlayCancelled
  SetErrorLevel 1
  Abort "无法准备程序覆盖。用户数据未改动。错误：$1"
  OverlayInUse:
  MessageBox MB_RETRYCANCEL|MB_ICONINFORMATION "需要替换的程序文件仍被使用。请关闭对应程序后重试。尚未替换程序。$\r$\n$1" /SD IDCANCEL IDRETRY CheckRunning
  OverlayCancelled:
  SetErrorLevel 1
  Abort "已取消安装，尚未替换程序，原数据保留。"
  OverlayReady:
  SetOutPath "$INSTDIR"
  !insertmacro extractEmbeddedAppPackage
  IfFileExists "\\?\$INSTDIR\${CRABOT_GUI}" Ready
    SetErrorLevel 1
    Abort "程序解包尚未完成，原数据未改动。请重新运行安装包。"
  Ready:
  ; Written before any entry can reference it, so a failed install never leaves
  ; a registered uninstaller pointing at a missing file.
  ClearErrors
  WriteUninstaller "$INSTDIR\uninstall.exe"
  IfErrors 0 UninstallerWritten
  SetErrorLevel 1
  Abort "无法写入卸载程序，请重新运行安装包。用户数据未改动。"
  UninstallerWritten:
  DetailPrint "正在核对程序并更新启动入口（不转换数据）"
  nsExec::ExecToStack '"$INSTDIR\program\core\.product-runtime\node\node.exe" "$INSTDIR\program\core\scripts\desktop\finish-fixed-install.mjs" "$INSTDIR"'
  Pop $0
  Pop $1
  StrCmp $0 0 EntriesReady
  SetErrorLevel 1
  Abort "程序安装尚未完成。用户数据未改动，请重新运行安装包。错误：$1"
  EntriesReady:
  WriteRegStr HKCU "Software\Crabot\Desktop" "InstallLocation" "$INSTDIR"
  SetOutPath "$INSTDIR\program\gui"
  ClearErrors
  CreateShortcut "$SMPROGRAMS\Crabot.lnk" "$INSTDIR\${CRABOT_GUI}" "" "$INSTDIR\${CRABOT_GUI}" 0 SW_SHOWNORMAL "" "Crabot"
  IfErrors 0 StartMenuReady
  SetErrorLevel 1
  Abort "无法更新开始菜单入口，请重新运行安装包。用户数据未改动。"
  StartMenuReady:
  ; A missing uninstall entry must not fail an otherwise complete installation.
  ClearErrors
  CreateShortcut "$SMPROGRAMS\卸载 Crabot.lnk" "$INSTDIR\uninstall.exe" "" "$INSTDIR\uninstall.exe" 0 SW_SHOWNORMAL "" "卸载 Crabot"
  IfErrors 0 UninstallLinkReady
  DetailPrint "未能创建开始菜单卸载入口，仍可从系统的“已安装应用”列表卸载。"
  ClearErrors
  UninstallLinkReady:
  ${If} $CreateDesktopShortcut == ${BST_CHECKED}
    ClearErrors
    CreateShortcut "$DESKTOP\Crabot.lnk" "$INSTDIR\${CRABOT_GUI}" "" "$INSTDIR\${CRABOT_GUI}" 0 SW_SHOWNORMAL "" "Crabot"
    IfErrors 0 ShortcutReady
    DetailPrint "未能创建桌面快捷方式（可能受桌面权限或目录保护限制），开始菜单入口已就绪。"
    ClearErrors
  ${EndIf}
  ShortcutReady:
  SetOutPath "$INSTDIR"
SectionEnd
Function OpenCrabot
  ; Finish exits this installer instead of waiting for first-use dialogs.
  Exec '"$INSTDIR\${CRABOT_GUI}"'
FunctionEnd
; One undeletable file must never stop or roll back the removal: it is reported
; as a leftover and the uninstall still ends as completed. A target that is
; already gone is not a leftover: a resumed removal meets its own earlier work
; and the data record can be both listed and removed at the end.
!macro RemoveFile PATH
  ; A path over 260 characters is reached only with the "\\?\" prefix, and the
  ; existence check needs it as much as the deletion: without it the file reads
  ; as absent, so it is neither deleted nor reported. The prefix is written for
  ; a drive path, which every path here is; the removal program runs after the
  ; application, so the registers it borrows are free.
  StrCpy $R8 "${PATH}"
  StrCpy $R7 $R8 1 1
  ${If} $R7 == ":"
    StrCpy $R8 "\\?\$R8"
  ${EndIf}
  ${If} ${FileExists} "$R8"
    ClearErrors
    Delete "$R8"
    ${If} ${Errors}
      IntOp $UninstallLeftovers $UninstallLeftovers + 1
      DetailPrint "未能删除：${PATH}"
    ${EndIf}
  ${EndIf}
!macroend
!macro RemoveTree PATH
  ; "dir\*.*" also holds for an empty directory: FindFirstFile reports the "."
  ; entry for every directory wildcard.
  ${If} ${FileExists} "${PATH}\*.*"
    ClearErrors
    RMDir /r "${PATH}"
    ${If} ${Errors}
      IntOp $UninstallLeftovers $UninstallLeftovers + 1
      DetailPrint "未能删除：${PATH}"
    ${EndIf}
  ${EndIf}
!macroend
Function un.onInit
  ; NSIS starts a copy of this uninstaller from TEMP and passes the installation
  ; root as "_?=$INSTDIR\"; dropping that separator keeps the checks below exact.
  StrCpy $0 $INSTDIR 1 -1
  StrCmp $0 "\" 0 RemovalRoot
  StrCpy $0 $INSTDIR 1 -2
  StrCmp $0 ":" RemovalRoot
  StrCpy $INSTDIR $INSTDIR -1
 RemovalRoot:
  ; Only the handoff decides what to do: the GUI writes it after stopping this
  ; instance, and an interrupted removal leaves it behind for a resume.
  IfFileExists "$INSTDIR\.desktop-removal-handoff.ini" RemovalReady
  ; Silent runs must not open the GUI confirmation dialog.
  IfSilent RemovalMissing
  IfFileExists "$INSTDIR\program\gui\Crabot.exe" 0 RemovalMissing
  StrCpy $0 1
  ExecWait '"$INSTDIR\program\gui\Crabot.exe" --uninstall' $0
  ; 3: the application was already open. It asks the user in its own time and
  ; starts the removal program itself, so the program that raised the request
  ; only says so and leaves: one program deletes, however long the user takes.
  StrCmp $0 "3" 0 RemovalRaised
  DetailPrint "卸载请求已交给正在运行的 CRABOT，请在应用窗口中确认。"
  IfSilent RemovalHandedOver
  MessageBox MB_OK|MB_ICONINFORMATION "卸载请求已交给正在运行的 CRABOT，请在应用窗口中确认。"
 RemovalHandedOver:
  SetErrorLevel 0
  Quit
 RemovalRaised:
  ; The application starts the removal program that deletes and exits with 0
  ; once it has. Without a handoff the user cancelled or the stop was refused;
  ; with a handoff and a non-zero exit it could not start that program, so the
  ; handoff it wrote is carried out here.
  IfFileExists "$INSTDIR\.desktop-removal-handoff.ini" 0 RemovalMissing
  StrCmp $0 "0" 0 RemovalReady
  Quit
 RemovalMissing:
  DetailPrint "卸载未获应用确认，或未能确认服务已停止，未做更改。"
  IfSilent RemovalCancelled
  MessageBox MB_OK|MB_ICONINFORMATION "卸载未获应用确认，或未能确认服务已停止，未做更改。"
 RemovalCancelled:
  SetErrorLevel 2
  Quit
 RemovalReady:
  ; A handoff that cannot be parsed would silently remove nothing and still end
  ; as completed, so it counts as no handoff at all.
  ReadINIStr $UninstallId "$INSTDIR\.desktop-removal-handoff.ini" "removal" "installation_id"
  StrCmp $UninstallId "" 0 RemovalCounts
  DetailPrint "无法读取卸载交接文件，未做更改。"
  IfSilent RemovalCancelled
  MessageBox MB_OK|MB_ICONSTOP "无法读取卸载交接文件，未做更改。请重新运行卸载程序。"
  Goto RemovalCancelled
 RemovalCounts:
  ReadINIStr $UninstallFileCount "$INSTDIR\.desktop-removal-handoff.ini" "removal" "file_count"
  ReadINIStr $UninstallDirCount "$INSTDIR\.desktop-removal-handoff.ini" "removal" "dir_count"
  IntOp $0 $UninstallFileCount + $UninstallDirCount
  StrCmp $0 "0" RemovalGuiWait
  IfFileExists "$INSTDIR\.desktop-removal-files.txt" RemovalGuiWait
  DetailPrint "未找到卸载清单，未做更改。"
  IfSilent RemovalCancelled
  MessageBox MB_OK|MB_ICONSTOP "未找到卸载清单，未做更改。请重新运行卸载程序。"
  Goto RemovalCancelled
 RemovalGuiWait:
  ; The GUI can still be shutting down after the handoff: wait for it, never
  ; kill it, and continue once the wait times out.
  ReadINIStr $0 "$INSTDIR\.desktop-removal-handoff.ini" "removal" "gui_pid"
  StrCmp $0 "" RemovalGuiGone
  StrCmp $0 "0" RemovalGuiGone
  System::Call 'kernel32::OpenProcess(i 0x100000, i 0, i $0) p.r1'
  StrCmp $1 "0" RemovalGuiGone
  System::Call 'kernel32::WaitForSingleObject(p $1, i 30000) i.r2'
  System::Call 'kernel32::CloseHandle(p $1)'
 RemovalGuiGone:
FunctionEnd
Section "un.卸载 Crabot"
  ; One removal program at a time: a second one, raised while another was
  ; already under way, would delete the same list.
  System::Call 'kernel32::CreateMutexW(i 0, i 0, w "Local\\CrabotUninstall") p.r1 ?e'
  Pop $0
  ${If} $0 == 183
    DetailPrint "另一个卸载程序已在运行，本次未做更改。"
    IfSilent removalAlreadyRunning
    MessageBox MB_OK|MB_ICONINFORMATION "另一个卸载程序已在运行，本次未做更改。"
    removalAlreadyRunning:
    SetErrorLevel 0
    Quit
  ${EndIf}
  StrCpy $UninstallLeftovers 0
  StrCpy $R9 "$INSTDIR\.desktop-removal-handoff.ini"
  ; The list is opened before anything is removed: a list that cannot be read
  ; means no program would be removed, and that must never end as uninstalled.
  FileOpen $3 "$INSTDIR\.desktop-removal-files.txt" r
  IfErrors 0 RemovalListOpen
  SetErrorLevel 2
  Abort "未能读取卸载清单，未做更改。可重新运行卸载程序。"
 RemovalListOpen:
  ReadINIStr $0 $R9 "removal" "start_menu_link"
  StrCmp $0 "1" 0 StartMenuLinkDone
  !insertmacro RemoveFile "$SMPROGRAMS\Crabot.lnk"
 StartMenuLinkDone:
  ; The installer writes this entry itself, so it is always this removal's own.
  !insertmacro RemoveFile "$SMPROGRAMS\卸载 Crabot.lnk"
  ReadINIStr $0 $R9 "removal" "desktop_link"
  StrCmp $0 "1" 0 DesktopLinkDone
  !insertmacro RemoveFile "$DESKTOP\Crabot.lnk"
 DesktopLinkDone:
  ; The list is plain ASCII without BOM: FileRead turns bytes into characters
  ; through the system codepage, so ASCII is the only encoding every locale
  ; reads back identically, and one sequential pass replaces tens of thousands
  ; of INI lookups. The first file_count lines are files, the rest directories.
  IntOp $0 $UninstallFileCount + $UninstallDirCount
  StrCpy $1 0
 RemovalLine:
  IntCmp $1 $0 RemovalListDone
  FileRead $3 $2
  StrCmp $2 "" RemovalLineNext
  ; FileRead keeps the line terminator, so CRLF and LF both have to be trimmed.
  StrCpy $4 $2 1 -1
  ${If} $4 == "$\n"
    StrCpy $4 $2 1 -2
    ${If} $4 == "$\r"
      StrCpy $2 $2 -2
    ${Else}
      StrCpy $2 $2 -1
    ${EndIf}
  ${EndIf}
  StrCmp $2 "" RemovalLineNext
  IntCmp $1 $UninstallFileCount RemovalLineDir RemovalLineFile RemovalLineDir
 RemovalLineFile:
  !insertmacro RemoveFile "$INSTDIR\$2"
  Goto RemovalLineNext
 RemovalLineDir:
  ; The same prefix: a directory 260 characters deep cannot be removed without it.
  RMDir "\\?\$INSTDIR\$2"
 RemovalLineNext:
  IntOp $1 $1 + 1
  Goto RemovalLine
 RemovalListDone:
  FileClose $3
  ReadINIStr $UninstallDeleteData $R9 "removal" "delete_data"
  ReadINIStr $UninstallDataDir $R9 "removal" "data_dir"
  StrCmp $UninstallDeleteData "1" 0 DataChecked
  ; Only a real directory that is not the installation root or above it may be
  ; removed; anything else is kept and reported instead of guessed at.
  StrCmp $UninstallDataDir "" DataRefused
  StrCpy $0 $UninstallDataDir 1 -1
  StrCmp $0 "\" 0 DataRootReady
  StrCpy $UninstallDataDir $UninstallDataDir -1
 DataRootReady:
  StrLen $0 $UninstallDataDir
  IntCmp $0 3 DataRefused DataRefused
  StrCmp $UninstallDataDir $INSTDIR DataRefused
  IntOp $0 $0 + 1
  StrCpy $1 $INSTDIR $0
  StrCmp $1 "$UninstallDataDir\" DataRefused
  FindFirst $3 $4 "$UninstallDataDir\*.*"
  StrCmp $4 "" DataDirDone
 DataEntry:
  StrCmp $4 "." DataNext
  StrCmp $4 ".." DataNext
  StrCmp $4 "workspaces" DataNext
  System::Call 'kernel32::GetFileAttributesW(t "$UninstallDataDir\$4") i.r5'
  StrCmp $5 "-1" DataNext
  IntOp $5 $5 & 16
  StrCmp $5 "16" 0 DataFile
  !insertmacro RemoveTree "$UninstallDataDir\$4"
  Goto DataNext
 DataFile:
  !insertmacro RemoveFile "$UninstallDataDir\$4"
 DataNext:
  FindNext $3 $4
  StrCmp $4 "" 0 DataEntry
 DataDirDone:
  FindClose $3
  ClearErrors
  ; workspaces is kept on purpose, so this normally leaves the directory here.
  RMDir "$UninstallDataDir"
  Goto DataChecked
 DataRefused:
  StrCpy $UninstallDeleteData "0"
  DetailPrint "数据目录位置无法核对，未删除应用数据。"
 DataChecked:
  !insertmacro RemoveTree "$INSTDIR\app\removals"
  StrCmp $UninstallDeleteData "1" 0 DataRecordKept
  !insertmacro RemoveFile "$INSTDIR\desktop-installation.json"
 DataRecordKept:
  !insertmacro RemoveFile "$INSTDIR\.desktop-removal-files.txt"
  !insertmacro RemoveFile "$R9"
  !insertmacro RemoveFile "$INSTDIR\uninstall.exe"
  ; The system entries stay until the very end: an interrupted removal must keep
  ; a way to retry from Windows. The key name is built from the installation id,
  ; so only a UUID-shaped id is accepted instead of some other key.
  StrLen $0 $UninstallId
  StrCmp $0 36 0 UninstallEntryKept
  StrCpy $1 0
 IdScan:
  StrCpy $2 $UninstallId 1 $1
  ${If} $1 == 8
  ${OrIf} $1 == 13
  ${OrIf} $1 == 18
  ${OrIf} $1 == 23
    StrCmp $2 "-" 0 UninstallEntryKept
    Goto IdNext
  ${EndIf}
  ${If} $2 == "0"
  ${OrIf} $2 == "1"
  ${OrIf} $2 == "2"
  ${OrIf} $2 == "3"
  ${OrIf} $2 == "4"
  ${OrIf} $2 == "5"
  ${OrIf} $2 == "6"
  ${OrIf} $2 == "7"
  ${OrIf} $2 == "8"
  ${OrIf} $2 == "9"
  ${OrIf} $2 == "a"
  ${OrIf} $2 == "b"
  ${OrIf} $2 == "c"
  ${OrIf} $2 == "d"
  ${OrIf} $2 == "e"
  ${OrIf} $2 == "f"
    Goto IdNext
  ${EndIf}
  Goto UninstallEntryKept
 IdNext:
  IntOp $1 $1 + 1
  StrCmp $1 36 0 IdScan
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Crabot-$UninstallId"
  Goto UninstallEntryDone
 UninstallEntryKept:
  DetailPrint "安装标识格式异常，保留系统卸载条目。"
 UninstallEntryDone:
  ReadRegStr $0 HKCU "Software\Crabot\Desktop" "InstallLocation"
  StrCmp $0 $INSTDIR 0 InstallLocationKept
  DeleteRegValue HKCU "Software\Crabot\Desktop" "InstallLocation"
 InstallLocationKept:
  ; Every start is refused while this marker exists, so it is released last.
  !insertmacro RemoveFile "$INSTDIR\.desktop-removal.json"
  RMDir "$INSTDIR"
  StrCpy $UninstallSummary ""
  ${If} $UninstallDeleteData == "1"
    StrCpy $UninstallSummary "应用数据已删除。"
    ${If} ${FileExists} "$UninstallDataDir\workspaces"
      StrCpy $UninstallSummary "$UninstallSummary 工作成果保留在 $UninstallDataDir\workspaces。"
    ${EndIf}
  ${ElseIf} $UninstallDataDir != ""
    StrCpy $UninstallSummary "应用数据保留在 $UninstallDataDir。"
  ${EndIf}
  ${If} $UninstallLeftovers > 0
    StrCpy $UninstallSummary "$UninstallSummary 有 $UninstallLeftovers 项未能删除，可稍后手动删除（见详细信息）。"
  ${EndIf}
  SetErrorLevel 0
SectionEnd
