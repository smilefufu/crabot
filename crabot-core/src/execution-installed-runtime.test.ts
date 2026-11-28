import fs from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import { createInstalledLinuxExecutionServices } from './execution-installed-runtime.js'

afterEach(() => { vi.restoreAllMocks() })
it('refuses an unsupported Root host with a closed repair stage before loading private state', async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
  const read = vi.spyOn(fs, 'openSync')
  await expect(createInstalledLinuxExecutionServices({} as Parameters<typeof createInstalledLinuxExecutionServices>[0], 'unused', () => {}))
    .rejects.toMatchObject({ code: 'NOT_READY', root_stage: 'verify_platform' })
  expect(read).not.toHaveBeenCalled()
})
