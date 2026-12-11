// The files guard: a model may have a document read only from the one folder the operator named.
//
// WHY: the document tools take a path, and the path comes from a language model. A model can be talked into asking
// for any file the server's user can read (a key file, a mailbox, a browser profile), and the bytes would be uploaded
// to the platform. So there is no default root, the tools do not exist without `--files-root`, and every path is
// resolved and checked here before anything opens it.
//
// WHY `realpath` BEFORE the check: a symlink inside the root can point anywhere. Comparing the path as typed passes a
// link that leads outside; comparing the resolved path does not. Both the root and the target are resolved, so a root
// that is itself reached through a link (a macOS `/tmp`, a Windows junction) still compares like with like.
//
// WHY the prefix check is by path segment: `/data/files-evil` starts with the text `/data/files` and is not inside it.
// `path.relative` compares whole segments, so a sibling folder that shares a prefix is outside.
//
// WHY every "not there" and "not inside" answer is one message: if a missing file said "not found" and an outside file
// said "not allowed", a model could probe which files exist anywhere on the machine. Both say the same thing, and no
// message repeats the path it was given.
//
// Accepted, not fixed: between this check and the SDK opening the file, someone with write access to the folder could
// swap the file for a link. The folder is the operator's own and this server has no tool that writes to it, so the
// window is not worth reading the file here and handing the SDK bytes instead of the path.

import type { Stats } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, posix, resolve, win32 } from 'node:path'
import { MAX_DOCUMENT_BYTES } from '@finsour/sdk'
import type { Guard, GuardDecision, ServerConfig } from '../contract'

/** `filesRoot` when it is set to something, else `null`. An empty string is "not set". */
export function filesRootOf(config: ServerConfig): string | null {
  return config.filesRoot === null || config.filesRoot === '' ? null : config.filesRoot
}

/**
 * Whether `target` is a file or folder strictly below `root`. Both must already be absolute and resolved. The
 * platform is a parameter so the Windows rules (case-insensitive, other drives are outside) can be tested anywhere.
 */
export function isInsideRoot(
  root: string,
  target: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const flavour = platform === 'win32' ? win32 : posix
  // Windows paths differ only by case; `D:\Files` and `d:\files` are the same folder.
  const fold = (value: string): string => (platform === 'win32' ? value.toLowerCase() : value)
  const rel = flavour.relative(fold(root), fold(target))
  // '' is the root itself, which is a folder, not a document. An absolute result is another drive.
  if (rel === '' || flavour.isAbsolute(rel)) return false
  return rel !== '..' && !rel.startsWith(`..${flavour.sep}`)
}

const NOT_FOUND = 'That file was not found inside the files folder.'

/**
 * Resolves `requested` (relative to `root`, or absolute) to the real path of a regular file inside `root` that is small
 * enough to upload. Throws an `Error` whose message is safe to show a model: it never contains a path.
 */
export async function resolveInsideRoot(root: string, requested: string): Promise<string> {
  let realRoot: string
  try {
    realRoot = await realpath(root)
  } catch {
    throw new Error('The files folder is not available.')
  }

  const candidate = isAbsolute(requested) ? requested : resolve(realRoot, requested)
  let realTarget: string
  try {
    realTarget = await realpath(candidate)
  } catch {
    throw new Error(NOT_FOUND)
  }
  if (!isInsideRoot(realRoot, realTarget)) throw new Error(NOT_FOUND)

  // `realTarget` has no links left in it, so `stat` and `lstat` agree here.
  let info: Stats
  try {
    info = await stat(realTarget)
  } catch {
    throw new Error(NOT_FOUND)
  }
  if (!info.isFile()) throw new Error('That path is not a regular file.')
  if (info.size > MAX_DOCUMENT_BYTES) {
    throw new Error(
      `That file is larger than the ${MAX_DOCUMENT_BYTES / (1024 * 1024)} MiB limit for documents.`,
    )
  }
  return realTarget
}

const ALLOW: GuardDecision = { kind: 'allow' }

const NO_ROOT: GuardDecision = {
  kind: 'refuse',
  reason:
    'Reading documents is switched off: this server was started without a files folder. The person who runs it can set one with --files-root <folder>. Nothing was sent.',
}

export const filesGuard: Guard = {
  name: 'files',
  visible(tool, config) {
    return tool.kind !== 'document' || filesRootOf(config) !== null
  },
  async before(call, context) {
    if (call.tool.kind !== 'document') return ALLOW
    return filesRootOf(context.config) === null ? NO_ROOT : ALLOW
  },
}
