import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_DOCUMENT_BYTES } from '@finsour/sdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createGuardChain } from '../../src/guards/chain'
import { isInsideRoot, resolveInsideRoot } from '../../src/guards/files'
import { makeCall, makeConfig, makeContext, makeTool } from './helpers'

const documentTool = makeTool({
  name: 'documents_vehicle_rc',
  title: 'Vehicle RC document',
  operationId: 'documents.vehicleRc',
  family: 'documents',
  kind: 'document',
})

describe('files guard', () => {
  // The red-proof: take filesGuard out of the chain and this test fails by name.
  it('refuses when the files guard is in the chain', async () => {
    const chain = createGuardChain()
    const { context } = makeContext()

    // No --files-root: the tool is not listed, and a call by id is refused.
    expect(chain.visible(documentTool, makeConfig({ filesRoot: null }), true)).toBe(false)
    const decision = await chain.before(makeCall(documentTool), context)
    expect(decision.kind).toBe('refuse')
    if (decision.kind === 'refuse') expect(decision.reason).toContain('--files-root')
  })

  it('treats an empty --files-root as no root', () => {
    expect(createGuardChain().visible(documentTool, makeConfig({ filesRoot: '' }), true)).toBe(
      false,
    )
  })

  it('shows and allows document tools once a root is set', async () => {
    const chain = createGuardChain()
    const config = makeConfig({ filesRoot: tmpdir() })
    expect(chain.visible(documentTool, config, true)).toBe(true)
    const { context } = makeContext({ config: { filesRoot: tmpdir() } })
    expect((await chain.before(makeCall(documentTool), context)).kind).toBe('allow')
  })

  it('has no opinion about tools that do not read files', async () => {
    const chain = createGuardChain()
    const lookup = makeTool()
    expect(chain.visible(lookup, makeConfig({ filesRoot: null }), true)).toBe(true)
    const { context } = makeContext()
    expect((await chain.before(makeCall(lookup), context)).kind).toBe('allow')
  })
})

describe('resolveInsideRoot', () => {
  let sandbox = ''
  let root = ''
  let outside = ''
  let canSymlink = true

  beforeAll(async () => {
    sandbox = await mkdtemp(join(tmpdir(), 'finsour-mcp-files-'))
    root = join(sandbox, 'files')
    outside = join(sandbox, 'outside')
    await mkdir(join(root, 'sub'), { recursive: true })
    await mkdir(outside, { recursive: true })
    await mkdir(join(sandbox, 'files-evil'), { recursive: true })
    await writeFile(join(root, 'card.pdf'), 'fake pdf bytes')
    await writeFile(join(root, 'sub', 'inner.png'), 'fake png bytes')
    await writeFile(join(outside, 'secret.pdf'), 'fake secret bytes')
    await writeFile(join(sandbox, 'files-evil', 'card.pdf'), 'fake sibling bytes')
    try {
      await symlink(join(outside, 'secret.pdf'), join(root, 'escape.pdf'), 'file')
      await symlink(join(root, 'card.pdf'), join(root, 'alias.pdf'), 'file')
    } catch {
      // Windows without the symlink privilege, or a file system without links.
      canSymlink = false
    }
  })

  afterAll(async () => {
    // `rm` removes a symlink itself and never follows it.
    if (sandbox !== '') await rm(sandbox, { recursive: true, force: true })
  })

  it('accepts a relative path inside the root', async () => {
    expect(await resolveInsideRoot(root, 'card.pdf')).toBe(await realpath(join(root, 'card.pdf')))
    expect(await resolveInsideRoot(root, join('sub', 'inner.png'))).toBe(
      await realpath(join(root, 'sub', 'inner.png')),
    )
  })

  it('accepts an absolute path inside the root', async () => {
    const absolute = join(root, 'card.pdf')
    expect(await resolveInsideRoot(root, absolute)).toBe(await realpath(absolute))
  })

  it('refuses a ../ escape, and its message names no path', async () => {
    const error = await resolveInsideRoot(root, join('..', 'outside', 'secret.pdf')).catch(
      (e: unknown) => e,
    )
    expect(error).toBeInstanceOf(Error)
    const message = (error as Error).message
    expect(message).toMatch(/not found inside the files folder/)
    expect(message).not.toContain(outside)
    expect(message).not.toContain('secret.pdf')
  })

  it('refuses an absolute path outside the root', async () => {
    await expect(resolveInsideRoot(root, join(outside, 'secret.pdf'))).rejects.toThrow(
      /not found inside the files folder/,
    )
  })

  it('refuses a sibling folder that merely starts with the same text', async () => {
    await expect(resolveInsideRoot(root, join(sandbox, 'files-evil', 'card.pdf'))).rejects.toThrow(
      /not found inside the files folder/,
    )
  })

  it('answers a missing file and an outside file with the same message (no way to probe)', async () => {
    const missing = await resolveInsideRoot(root, 'no-such-file.pdf').catch((e: Error) => e.message)
    const escaped = await resolveInsideRoot(root, join('..', 'outside', 'secret.pdf')).catch(
      (e: Error) => e.message,
    )
    expect(missing).toBe(escaped)
  })

  it('refuses a symlink inside the root that points outside it', async (task) => {
    if (!canSymlink) task.skip()
    await expect(resolveInsideRoot(root, 'escape.pdf')).rejects.toThrow(
      /not found inside the files folder/,
    )
  })

  it('accepts a symlink that stays inside the root, and returns the real path', async (task) => {
    if (!canSymlink) task.skip()
    expect(await resolveInsideRoot(root, 'alias.pdf')).toBe(await realpath(join(root, 'card.pdf')))
  })

  it('refuses a folder', async () => {
    await expect(resolveInsideRoot(root, 'sub')).rejects.toThrow(/not a regular file/)
  })

  it('refuses the root itself', async () => {
    await expect(resolveInsideRoot(root, '.')).rejects.toThrow(/not found inside the files folder/)
  })

  it('refuses a file over MAX_DOCUMENT_BYTES and accepts one of exactly that size', async () => {
    await writeFile(join(root, 'exact.pdf'), Buffer.alloc(MAX_DOCUMENT_BYTES))
    await writeFile(join(root, 'huge.pdf'), Buffer.alloc(MAX_DOCUMENT_BYTES + 1))
    await expect(resolveInsideRoot(root, 'huge.pdf')).rejects.toThrow(
      /larger than the 10 MiB limit/,
    )
    expect(await resolveInsideRoot(root, 'exact.pdf')).toBe(await realpath(join(root, 'exact.pdf')))
  })

  it('says so, without a path, when the files folder itself is missing', async () => {
    const error = await resolveInsideRoot(join(sandbox, 'no-such-folder'), 'card.pdf').catch(
      (e: Error) => e.message,
    )
    expect(error).toBe('The files folder is not available.')
  })
})

describe('isInsideRoot', () => {
  it('compares whole path segments on POSIX, and is case-sensitive', () => {
    expect(isInsideRoot('/srv/files', '/srv/files/a.pdf', 'linux')).toBe(true)
    expect(isInsideRoot('/srv/files', '/srv/files/sub/a.pdf', 'linux')).toBe(true)
    expect(isInsideRoot('/srv/files', '/srv/files-evil/a.pdf', 'linux')).toBe(false)
    expect(isInsideRoot('/srv/files', '/srv/Files/a.pdf', 'linux')).toBe(false)
    expect(isInsideRoot('/srv/files', '/srv/other/a.pdf', 'linux')).toBe(false)
    expect(isInsideRoot('/srv/files', '/srv/files', 'linux')).toBe(false)
    expect(isInsideRoot('/srv/files', '/srv/files/..hidden', 'linux')).toBe(true)
  })

  it('ignores case on Windows, and treats another drive as outside', () => {
    expect(isInsideRoot('C:\\Files', 'c:\\files\\a.pdf', 'win32')).toBe(true)
    expect(isInsideRoot('C:\\Files', 'C:\\FILES\\Sub\\a.pdf', 'win32')).toBe(true)
    expect(isInsideRoot('C:\\Files', 'C:\\Files-evil\\a.pdf', 'win32')).toBe(false)
    expect(isInsideRoot('C:\\Files', 'D:\\Files\\a.pdf', 'win32')).toBe(false)
    expect(isInsideRoot('C:\\Files', 'C:\\Other\\a.pdf', 'win32')).toBe(false)
  })
})
