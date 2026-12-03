import { once } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { ExecutionManagedDesktopChannel } from './execution-managed-desktop-channel.js'

function frame(kind: number, payload = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(5)
  header[0] = kind
  header.writeUInt32BE(payload.length, 1)
  return Buffer.concat([header, payload])
}

function generation(value: number, data = ''): Buffer {
  const prefix = Buffer.alloc(4)
  prefix.writeUInt32BE(value)
  return Buffer.concat([prefix, Buffer.from(data)])
}

function setup() {
  const written: Buffer[] = []
  const raw = {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new Writable({
      write: (data: Buffer, _encoding, complete) => { written.push(data); complete() },
    }),
    assertCurrent: vi.fn(async () => {}),
    revokeInput: vi.fn(),
  }
  return { raw, written, channel: new ExecutionManagedDesktopChannel(raw) }
}

function write(stream: Writable, data: Buffer): Promise<void> {
  return new Promise((resolve, reject) => stream.write(data, error => error ? reject(error) : resolve()))
}

describe('the trusted managed desktop byte channel', () => {
  it('keeps Agent bytes opaque and releases display credentials only for the attached viewer', async () => {
    const { raw, written, channel } = setup()
    const ready = frame(5)
    raw.stdout.write(ready.subarray(0, 2))
    raw.stdout.write(ready.subarray(2))
    await channel.waitForDesktop()

    const misleading = frame(2, generation(1))
    await write(channel.stdin, misleading)
    expect(written).toEqual([frame(1, misleading)])

    const verifyHuman = vi.fn()
    const original = channel.connectViewer(verifyHuman)
    await vi.waitFor(() => expect(written[1]).toEqual(frame(2, generation(1))))
    raw.stdout.write(Buffer.concat([frame(6, generation(1, 'Abcd2345')), frame(7, generation(1, 'screen')),
      frame(1, Buffer.from('mcp response\n'))]))
    const view = await original
    expect(view.credential).toBe('Abcd2345')
    const [pixels] = await once(view.output, 'data')
    expect(pixels.toString()).toBe('screen')
    const [business] = await once(channel.stdout, 'data')
    expect(business.toString()).toBe('mcp response\n')
    await view.send(Buffer.from('input'))
    expect(written[2]).toEqual(frame(3, generation(1, 'input')))
    await view.close()
    expect(written[3]).toEqual(frame(4, generation(1)))
    await expect(view.send(Buffer.from('late input'))).rejects.toMatchObject({ code: 'NOT_READY' })

    raw.stdout.write(Buffer.concat([frame(7, generation(1, 'old screen')), frame(4, generation(1)),
      frame(1, Buffer.from('another response\n'))]))
    const [afterClose] = await once(channel.stdout, 'data')
    expect(afterClose.toString()).toBe('another response\n')
    expect(raw.revokeInput).not.toHaveBeenCalled()
    raw.stdout.end()
  })

  it('requires current authority after the domain proof and declines another viewer', async () => {
    const { raw, written, channel } = setup()
    raw.stdout.write(frame(5))
    await channel.waitForDesktop()
    let verified = true
    raw.assertCurrent.mockImplementationOnce(async () => { verified = false })
    const verifyHuman = () => { if (!verified) throw new Error('original human grant revoked') }
    await expect(channel.connectViewer(verifyHuman)).rejects.toThrow('revoked')
    expect(written).toEqual([])
    verified = true
    const original = channel.connectViewer(verifyHuman)
    await vi.waitFor(() => expect(written).toHaveLength(1))
    await expect(channel.connectViewer(verifyHuman)).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
    raw.stdout.write(frame(6, generation(1, 'Abcd2345')))
    const view = await original
    verified = false
    await expect(view.send(Buffer.from('input'))).rejects.toThrow('revoked')
    expect(written).toHaveLength(1)
    await view.close()
    raw.stdout.end()
  })

  it('fails closed on an invalid frame before any MCP or viewer bytes are published', async () => {
    for (const invalid of [frame(2, generation(1)), frame(1, Buffer.alloc(16385)), frame(7, generation(1, 'screen'))]) {
      const { raw, written, channel } = setup()
      raw.stdout.write(invalid)
      await expect(channel.waitForDesktop()).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
      expect(raw.revokeInput).toHaveBeenCalledOnce()
      expect(written).toEqual([])
    }
  })
})
