@echo off
setlocal
set "CQ_ROOT=C:\CrabotQualification\g3-events-20261126-a1"
set "CQ_CSC=%SystemRoot%\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if not exist "%CQ_CSC%" exit /b 10
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "$p='C:\CrabotQualification'; if(Test-Path -LiteralPath $p){$i=Get-Item -LiteralPath $p -Force; if(-not $i.PSIsContainer -or (($i.Attributes -band [IO.FileAttributes]::ReparsePoint)-ne 0)){exit 12}}"
if errorlevel 1 exit /b 12
if not exist "C:\CrabotQualification" mkdir "C:\CrabotQualification"
if errorlevel 1 exit /b 13
if exist "%CQ_ROOT%" exit /b 14
mkdir "%CQ_ROOT%"
if errorlevel 1 exit /b 15
> "%CQ_ROOT%\.compile-owner" echo g3-events-20261126-a1
mkdir "%CQ_ROOT%\CompileTemp"
if errorlevel 1 exit /b 16
set "TEMP=%CQ_ROOT%\CompileTemp"
set "TMP=%CQ_ROOT%\CompileTemp"
"%CQ_CSC%" /nologo /target:exe /platform:anycpu /optimize+ /r:System.Core.dll /r:System.Xml.Linq.dll /r:System.Web.Extensions.dll /out:"%CQ_ROOT%\events.exe" "%~dp0windows-g3-events.cs"
if errorlevel 1 exit /b 17
"%CQ_ROOT%\events.exe" "%~dp0."
set "CQ_EXIT=%errorlevel%"
echo CRABOT_G3_EVENTS_END %CQ_EXIT%
exit /b %CQ_EXIT%
