import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { packageWindowsInstaller } from '../../scripts/desktop/package-windows-installer.mjs'

test('Windows packaging contains one final program tree and no Electron installer or duplicate runtime payload', async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'crabot-single-extraction-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const output = path.join(root, 'output'), source = path.join(root, 'source'), directory = path.join(source, 'offline')
  const coreRoot = path.join(directory, 'core'), guiRoot = path.join(directory, 'gui')
  await fs.mkdir(output); await fs.mkdir(path.join(coreRoot, 'bin'), { recursive: true }); await fs.mkdir(guiRoot, { recursive: true })
  await fs.writeFile(path.join(coreRoot, 'bin/crabot.exe'), 'native CLI bytes')
  await fs.writeFile(path.join(coreRoot, 'runtime.bin'), 'one runtime copy')
  await fs.writeFile(path.join(guiRoot, 'Crabot.exe'), 'actual user GUI bytes')
  await fs.writeFile(path.join(coreRoot, 'core-files.json'), JSON.stringify({ schema_version: 1, files: {
    'bin/crabot.exe': { type: 'file', sha256: 'a'.repeat(64) }, 'runtime.bin': { type: 'file', sha256: 'b'.repeat(64) },
  } }))
  for (const name of ['core-release.json', 'desktop-host.json']) await fs.writeFile(path.join(coreRoot, name), '{}')
  const selection = { schema_version: 1, version: '1.2.3', gui_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', core_id: 'b'.repeat(64) }
  const record = { schema_version: 1, platform: 'win32', arch: 'x64', selection, gui: { 'Crabot.exe': { type: 'file', sha256: 'c'.repeat(64) } } }
  await packageWindowsInstaller({ root, output, source, payload: { directory, coreRoot, guiRoot, record }, distribute: false })
  const files = (await fs.readdir(path.join(output, 'programs'), { recursive: true, withFileTypes: true })).filter(entry => entry.isFile())
  assert.equal(files.length, 8)
  assert.equal(await fs.readFile(path.join(output, 'programs/program/gui/Crabot.exe'), 'utf8'), 'actual user GUI bytes')
  assert.equal(await fs.readFile(path.join(output, 'programs/program/core/runtime.bin'), 'utf8'), 'one runtime copy')
  assert.equal(await fs.readFile(path.join(output, 'programs/bin/crabot.exe'), 'utf8'), 'native CLI bytes')
  const plan = await fs.readFile(path.join(output, 'program-files.tsv'), 'utf8')
  assert.match(plan, /program\/core\/core-files\.json\n/)
  assert.match(plan, /program\/gui\/Crabot\.exe\n/)
  assert.doesNotMatch(plan, /data\//)
  const location = JSON.parse(await fs.readFile(path.join(output, 'installer-location.json'), 'utf8'))
  assert.equal(location.bootstrap, 'windows-first-launch')
  assert.equal(path.resolve(output, location.executable), path.join(output, 'programs/program/gui/Crabot.exe'))
  for (const absent of ['data', 'desktop-installation.json', 'current-release.json', 'resources/offline', 'CrabotInstaller.exe', 'app/releases', 'releases']) {
    await assert.rejects(fs.lstat(path.join(output, 'programs', absent)), { code: 'ENOENT' })
  }
})

test('Windows install section replaces only fixed programs and launches GUI after Finish without data admission', async () => {
  const source = await fs.readFile(new URL('../../scripts/desktop/windows-offline-installer.nsi', import.meta.url), 'utf8')
  const section = source.slice(source.indexOf('Section "安装 Crabot"'), source.indexOf('SectionEnd'))
  assert.match(section, /SetOutPath "\$INSTDIR"/)
  assert.doesNotMatch(section, /ExecWait|--install-root|StrCpy \$INSTDIR|taskkill|Stop-Process|migrate/i)
  const removals = section.split('\n').filter(line => /^\s*RMDir/.test(line))
  assert.equal(removals.length, 0, 'never delete the whole runtime before overlay preparation')
  assert.match(section, /--prepare-overlay/)
  assert.match(source, /-x@\$PLUGINSDIR\\preserved-files\.txt/)
  assert.match(section, /finish-fixed-install\.mjs/)
  assert.match(section, /--check-programs/)
  assert.match(source, /!include "nsDialogs\.nsh"/)
  assert.match(source, /!insertmacro MUI_PAGE_DIRECTORY[\s\S]*Page custom ShortcutOptionsPage ShortcutOptionsLeave[\s\S]*!insertmacro MUI_PAGE_INSTFILES/)
  assert.match(source, /Function \.onInit[\s\S]*StrCpy \$CreateDesktopShortcut \$\{BST_CHECKED\}/)
  assert.match(source, /Function ShortcutOptionsPage[\s\S]*创建桌面快捷方式[\s\S]*\$\{NSD_SetState\} \$DesktopShortcutCheckbox \$CreateDesktopShortcut/)
  assert.match(source, /!define MUI_PAGE_CUSTOMFUNCTION_LEAVE DirectoryLeave[\s\S]*!insertmacro MUI_PAGE_DIRECTORY/)
  assert.match(source, /Function DirectoryLeave[\s\S]*--check-target/)
  for (const code of [10, 11, 12, 13, 14, 15]) assert.match(source, new RegExp(`\\$\\{(?:ElseIf|If)\\}\\s+\\$0 == ${code}\\b`))
  assert.ok(section.indexOf('WriteRegStr HKCU "Software\\Crabot\\Desktop" "InstallLocation"') > section.indexOf('finish-fixed-install.mjs'), 'InstallLocation registry update must wait until installation finishes')
  assert.match(section, /SetOutPath "\$INSTDIR\\program\\gui"/)
  assert.match(section, /CreateShortcut "\$SMPROGRAMS\\Crabot\.lnk" "\$INSTDIR\\\$\{CRABOT_GUI\}" "" "\$INSTDIR\\\$\{CRABOT_GUI\}" 0 SW_SHOWNORMAL "" "Crabot"/)
  assert.match(section, /\$\{If\} \$CreateDesktopShortcut == \$\{BST_CHECKED\}[\s\S]*CreateShortcut "\$DESKTOP\\Crabot\.lnk" "\$INSTDIR\\\$\{CRABOT_GUI\}" "" "\$INSTDIR\\\$\{CRABOT_GUI\}" 0 SW_SHOWNORMAL "" "Crabot"[\s\S]*ClearErrors/)
  assert.ok(section.lastIndexOf('SetOutPath "$INSTDIR"') > section.indexOf('ShortcutReady:'), 'installer restores $OUTDIR after creating shortcuts')
  assert.match(source, /7za\.exe.*-o\$INSTDIR/)
  assert.match(source, /Function OpenCrabot[\s\S]*Exec '/)
  assert.doesNotMatch(source, /Nsis7z::Extract|APP_64_UNPACKED_SIZE\} \* 1024/)
  assert.match(section, /!ifdef APP_ARM64_UNPACKED_SIZE[\s\S]*AddSize \$\{APP_ARM64_UNPACKED_SIZE\}[\s\S]*!else[\s\S]*AddSize \$\{APP_64_UNPACKED_SIZE\}[\s\S]*!endif/)
  const installerConfig = await fs.readFile(new URL('../../scripts/desktop/package-installers.mjs', import.meta.url), 'utf8')
  assert.match(installerConfig, /createDesktopShortcut:\s*true/)
})

test('Windows installer gates on Windows 11 for ARM64 and Windows 10 2004 (Build 19041) for x64', async () => {
  const source = await fs.readFile(new URL('../../scripts/desktop/windows-offline-installer.nsi', import.meta.url), 'utf8')
  const init = source.slice(source.indexOf('Function .onInit'), source.indexOf('FunctionEnd'))
  assert.match(init, /!ifdef APP_ARM64[\s\S]*\$\{IfNot\} \$\{IsNativeARM64\}[\s\S]*!endif/)
  assert.match(init, /ReadRegStr \$0 HKLM "SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion" "CurrentBuildNumber"/)
  const gate = init.slice(init.indexOf('CurrentBuildNumber'))
  const armBranch = gate.slice(gate.indexOf('!ifdef APP_ARM64'), gate.indexOf('!else'))
  const x64Branch = gate.slice(gate.indexOf('!else'), gate.indexOf('!endif'))
  assert.match(armBranch, /IntCmp \$0 22000 Supported Unsupported Supported/)
  assert.ok(armBranch.includes('Crabot (Windows ARM64) 需要 Windows 11 (Build 22000) 或更新版本。'))
  assert.doesNotMatch(armBranch, /IntCmp \$0 19041/)
  assert.match(x64Branch, /IntCmp \$0 19041 Supported Unsupported Supported/)
  assert.ok(x64Branch.includes('Crabot 需要 Windows 10 (2004 / Build 19041) 或更新版本。'))
  assert.doesNotMatch(x64Branch, /IntCmp \$0 22000/)
})
