import { describe, expect, it, vi } from 'vitest'
import {
  buildWindowsMsysMetadataSnippet,
  msysPgidFileForLog,
  parseMsysPgidFile,
  parseMsysPsOutput,
  resolveMsysCompanionBinary,
  selectMsysKillTargets,
  terminateWindowsMsysShellTree,
} from '../../../src/engine/bg-entities/msys-process-tree.js'
import {
  wrapCommandWithExitSentinel,
  wrapCommandWithInlineStreamCapture,
} from '../../../src/engine/bg-entities/bg-shell.js'

describe('MSYS2 metadata parsing and ps tree selection', () => {
  it('derives .msyspgid sidecar path and emits win32 proc snippet only on win32', () => {
    expect(msysPgidFileForLog('/logs/shell_abc.log')).toBe('/logs/shell_abc.msyspgid')
    const snippet = buildWindowsMsysMetadataSnippet('/logs/shell_abc.msyspgid', (s) => `'${s}'`)
    expect(snippet).toContain('/proc/$$/winpid')
    expect(snippet).toContain('/proc/$$/pgid')

    const winInline = wrapCommandWithInlineStreamCapture(
      'echo hi', '/tmp/a.ec', '/tmp/a.out', '/tmp/a.err', '/tmp/a.out.fifo', '/tmp/a.err.fifo', 'win32', '/tmp/a.msyspgid',
    )
    expect(winInline).toContain('/proc/$$/winpid')
    expect(winInline).toContain("'/tmp/a.msyspgid'")

    const macInline = wrapCommandWithInlineStreamCapture(
      'echo hi', '/tmp/a.ec', '/tmp/a.out', '/tmp/a.err', '/tmp/a.out.fifo', '/tmp/a.err.fifo', 'darwin', '/tmp/a.msyspgid',
    )
    expect(macInline).not.toContain('/proc/$$/winpid')

    expect(wrapCommandWithExitSentinel('echo hi', '/tmp/a.ec', '/tmp/a.msyspgid', 'win32')).toContain('/proc/$$/winpid')
    expect(wrapCommandWithExitSentinel('echo hi', '/tmp/a.ec', '/tmp/a.msyspgid', 'darwin')).not.toContain('/proc/$$/winpid')
  })

  it('parses valid .msyspgid files and rejects malformed ones', () => {
    expect(parseMsysPgidFile('3495 3495 142220\n')).toEqual({
      msysPid: 3495,
      msysPgid: 3495,
      msysRootWinpid: 142220,
    })
    expect(parseMsysPgidFile('3495 3495 \n')).toBeNull()
    expect(parseMsysPgidFile('')).toBeNull()
    expect(parseMsysPgidFile('0 3495 142220')).toBeNull()
  })

  it('parses real MSYS2 ps -a output including state prefix flags and detached children', () => {
    const sample = [
      '      PID    PPID    PGID     WINPID   TTY         UID    STIME COMMAND',
      '     3117       1    3111     124348  ?         197609 17:58:34 /usr/bin/bash',
      'I    3119    3117    3111     133744  ?         197609 17:58:35 /usr/bin/grep -rl foo /d/',
      'S    3490    3119    3473     121960  ?         197609 18:01:12 C:\\Program Files\\Git\\usr\\bin\\find.exe',
      '     9999       1    9999      55555  ?         197609 18:01:15 /usr/bin/python3',
    ].join('\n')

    const rows = parseMsysPsOutput(sample)
    expect(rows).toEqual([
      { pid: 3117, ppid: 1, pgid: 3111, winpid: 124348, command: '/usr/bin/bash' },
      { pid: 3119, ppid: 3117, pgid: 3111, winpid: 133744, command: '/usr/bin/grep -rl foo /d/' },
      { pid: 3490, ppid: 3119, pgid: 3473, winpid: 121960, command: 'C:\\Program Files\\Git\\usr\\bin\\find.exe' },
      { pid: 9999, ppid: 1, pgid: 9999, winpid: 55555, command: '/usr/bin/python3' },
    ])

    const selected = selectMsysKillTargets(rows, {
      rootPid: 124348,
      msysPgid: 3111,
      msysRootWinpid: 124348,
    })
    expect(selected.verified).toBe(true)
    expect(selected.msysPids).toEqual(expect.arrayContaining([3117, 3119, 3490]))
    expect(selected.msysPids).not.toContain(9999)
    expect(selected.winPids).toEqual(expect.arrayContaining([124348, 133744, 121960]))
    expect(selected.winPids).not.toContain(55555)
  })

  it('refuses unrelated group kill when root WINPID mismatches (PID reuse protection)', () => {
    const rows = parseMsysPsOutput([
      '      PID    PPID    PGID     WINPID   TTY         UID    STIME COMMAND',
      '     3117       1    3111     888888  ?         197609 17:58:34 /usr/bin/bash',
    ].join('\n'))

    const selected = selectMsysKillTargets(rows, {
      rootPid: 124348,
      msysPgid: 3111,
      msysRootWinpid: 124348,
    })
    expect(selected).toEqual({ verified: false, msysPids: [], winPids: [124348] })
  })

  it('resolves companion ps.exe and kill.exe from either usr/bin/bash.exe or bin/bash.exe', () => {
    expect(
      resolveMsysCompanionBinary(
        'D:\\crabot\\git\\usr\\bin\\bash.exe',
        'ps.exe',
        (p) => p === 'D:\\crabot\\git\\usr\\bin\\ps.exe',
      ),
    ).toBe('D:\\crabot\\git\\usr\\bin\\ps.exe')

    expect(
      resolveMsysCompanionBinary(
        'C:\\Program Files\\Git\\bin\\bash.exe',
        'kill.exe',
        (p) => p === 'C:\\Program Files\\Git\\usr\\bin\\kill.exe',
      ),
    ).toBe('C:\\Program Files\\Git\\usr\\bin\\kill.exe')

    expect(resolveMsysCompanionBinary('C:\\Git\\bin\\bash.exe', 'ps.exe', () => false)).toBeNull()
  })

  it('terminateWindowsMsysShellTree executes kill -9 + taskkill on verified tree, and falls back when unverified', async () => {
    const calls: Array<{ file: string; args: string[] }> = []
    const fallbackKill = vi.fn()

    await terminateWindowsMsysShellTree(
      { pid: 124348, pgid: 124348, msys_pgid: 3111, msys_root_winpid: 124348 },
      {
        resolveBashPath: () => 'D:\\git\\usr\\bin\\bash.exe',
        existsSync: (p) => p.endsWith('ps.exe') || p.endsWith('kill.exe'),
        execCommand: async (file, args) => {
          calls.push({ file, args: [...args] })
          if (file.endsWith('ps.exe')) {
            return {
              stdout: [
                '      PID    PPID    PGID     WINPID   TTY         UID    STIME COMMAND',
                '     3117       1    3111     124348  ?         197609 17:58:34 /usr/bin/bash',
                '     3119       1    3111     133744  ?         197609 17:58:35 /usr/bin/grep',
              ].join('\n'),
              stderr: '',
            }
          }
          return { stdout: '', stderr: '' }
        },
        fallbackKill,
      },
    )

    expect(fallbackKill).not.toHaveBeenCalled()
    expect(calls[0]).toEqual({ file: 'D:\\git\\usr\\bin\\ps.exe', args: ['-a'] })
    expect(calls[1]).toEqual({ file: 'D:\\git\\usr\\bin\\kill.exe', args: ['-9', '3117', '3119'] })
    expect(calls.slice(2)).toEqual([
      { file: 'taskkill', args: ['/F', '/T', '/PID', '124348'] },
      { file: 'taskkill', args: ['/F', '/T', '/PID', '133744'] },
    ])

    // Unverified fallback test
    const fallbackOnly = vi.fn()
    await terminateWindowsMsysShellTree(
      { pid: 124348, pgid: 124348, msys_pgid: 3111, msys_root_winpid: 999999 },
      {
        resolveBashPath: () => 'D:\\git\\usr\\bin\\bash.exe',
        existsSync: (p) => p.endsWith('ps.exe'),
        execCommand: async () => ({
          stdout: '     3117       1    3111     124348  ?         197609 17:58:34 /usr/bin/bash\n',
          stderr: '',
        }),
        fallbackKill: fallbackOnly,
      },
    )
    expect(fallbackOnly).toHaveBeenCalledWith(124348)
  })
})
