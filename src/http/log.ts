// One JSON line per event, on stderr. Remote mode has no stdout protocol to protect (the protocol is HTTP), but the
// stdio rule still holds here for the same reason: a log line is the one place a secret escapes by accident.
//
// WHAT A LINE MAY CARRY: the event name and scalars the caller chose (`keyRef`, `sessionId`, `status`, a short
// `reason`, a count). It never carries the API key, the Authorization or X-Api-Key header, a tool's input, a tool's
// result, or an error's message (a library's message can quote the text it choked on, which is the call's input). A
// caller identifies a key by `keyRef`, the first 12 hex characters of its SHA-256, which says "the same key as before"
// without being usable as one.
//
// BACKSTOP: a string value that looks like a key is replaced before it is written. No caller should ever pass one;
// this is the last line of defence for the day one does.

export type LogFields = Readonly<Record<string, string | number | boolean | undefined>>

const KEY_SHAPE = /fs_(?:live|test)_[\x21-\x7e]*/g

function scrub(value: string): string {
  return value.replace(KEY_SHAPE, '[key]')
}

export function logEvent(event: string, fields: LogFields = {}): void {
  const line: Record<string, string | number | boolean> = {
    ts: new Date().toISOString(),
    event,
  }
  for (const [name, value] of Object.entries(fields)) {
    if (value === undefined) continue
    line[name] = typeof value === 'string' ? scrub(value) : value
  }
  process.stderr.write(`${JSON.stringify(line)}\n`)
}

/** An error as a log field: its class and code, never its message or stack. */
export function errorClass(err: unknown): string {
  if (!(err instanceof Error)) return typeof err
  const code = (err as { code?: unknown }).code
  return typeof code === 'string' ? `${err.name}:${code}` : err.name
}
