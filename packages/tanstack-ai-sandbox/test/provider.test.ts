import { beforeEach, describe, expect, it, vi } from 'vitest'

const created: Array<Record<string, unknown>> = []

vi.mock('@kosa8/sdk/cloud', () => ({
  Kosa8Cloud: class {
    sandboxes = {
      create: async (opts: Record<string, unknown>) => {
        created.push(opts)
        return { id: 'sbx_new', state: 'running', files: {} }
      },
    }
  },
}))

const { kosa8Sandbox, egressFor } = await import('../src/provider')

beforeEach(() => {
  created.length = 0
})

describe('network policy', () => {
  it("blocks all egress when the policy's network capability is deny", () => {
    expect(
      egressFor(
        { internet: true, allow: ['example.com'], presets: ['npm'] },
        { capabilities: { network: 'deny' } },
      ),
    ).toEqual({ internet: false })
  })

  it('keeps the configured egress otherwise', () => {
    const egress = { allow: ['example.com'] }
    expect(egressFor(egress, { capabilities: { network: 'allow' } })).toBe(egress)
    expect(egressFor(egress, undefined)).toBe(egress)
  })

  it('applies the policy on create and on restore', async () => {
    const provider = kosa8Sandbox({ egress: { internet: true } })
    const policy = { capabilities: { network: 'deny' as const } }
    await provider.create({ policy })
    await provider.restoreSnapshot!({ snapshotId: 'snap_1', policy })
    expect(created.map((c) => c.egress)).toEqual([
      { internet: false },
      { internet: false },
    ])
  })
})

describe('restoreSnapshot', () => {
  it('sends neither size nor region, which the API refuses with a snapshot', async () => {
    const provider = kosa8Sandbox({ size: '4x8', region: 'us-ash1', ttlS: 600 })
    await provider.restoreSnapshot!({ snapshotId: 'snap_1', env: { A: '1' } })
    const [opts] = created
    expect(opts).toMatchObject({ snapshot: 'snap_1', ttlS: 600, env: { A: '1' } })
    expect(opts).not.toHaveProperty('size')
    expect(opts).not.toHaveProperty('region')
  })
})
