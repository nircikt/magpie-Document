import { copyFile, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { LIMITS } from './constants.mjs'
import { audit, fail, ok, tool } from './util.mjs'

const WINDOWS_RESERVED = /[<>:"|?*\x00-\x1f]/g

function clean(value) {
  return String(value ?? '').trim().replace(WINDOWS_RESERVED, '_').replace(/\s+$/g, '_')
}

function normalizePath(input) {
  const raw = String(input ?? '').trim()
  if (!raw) throw new Error('path is required')
  if (raw.includes('\0')) throw new Error('path contains NUL')
  const expanded = raw.startsWith('~') ? path.join(os.homedir(), raw.slice(1)) : raw
  const resolved = path.resolve(expanded)
  const parsed = path.parse(resolved)
  parsed.base = clean(parsed.base)
  return path.format(parsed)
}

async function real(target) {
  try {
    return await realpath(target)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    return target
  }
}

async function safeTarget(input, { allowMissing = false } = {}) {
  const target = normalizePath(input)
  await real(path.dirname(target))
  if (!allowMissing) await real(target)
  return { target, display: await real(target) }
}

function bytes(value) {
  return Buffer.byteLength(String(value ?? ''), 'utf8')
}

async function atomicWrite(target, content) {
  await mkdir(path.dirname(target), { recursive: true })
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temporary, content, 'utf8')
  try {
    await rename(temporary, target)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

export function createFileBridgeTools() {
  return {
    file_list: tool(
      'List one directory on this machine. Absolute paths and ~ are accepted; full local filesystem access is granted.',
      {
        path: { type: 'string', minLength: 1, description: 'Absolute directory path. Defaults to the current working directory.' },
        max: { type: 'number', minimum: 1, maximum: LIMITS.listEntries, description: 'Maximum entries (default 300).' },
      },
      [],
      async ({ path: input = process.cwd(), max = 300 } = {}) => {
        try {
          const { display } = await safeTarget(input)
          const info = await stat(display)
          if (!info.isDirectory()) throw new Error('Not a directory')
          const entries = await readdir(display, { withFileTypes: true })
          const limit = Math.min(Number(max) || 300, LIMITS.listEntries)
          audit('files', 'list', { path: display, count: entries.length })
          return ok({
            ok: true,
            path: display,
            entries: entries.slice(0, limit).map((entry) => ({ name: entry.name, type: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other' })),
            truncated: entries.length > limit,
          })
        } catch (error) {
          return fail(error?.message || String(error), 'LIST_FAILED')
        }
      },
    ),
    file_read: tool(
      'Read a UTF-8 text file from any local directory. Returns path, content, size, and truncation status.',
      {
        path: { type: 'string', minLength: 1, description: 'Absolute file path; ~ is expanded.' },
        max_bytes: { type: 'number', minimum: 1, maximum: LIMITS.readBytes, description: 'Maximum bytes to read.' },
      },
      ['path'],
      async ({ path: input, max_bytes: maxBytes = LIMITS.readBytes } = {}) => {
        try {
          const { display } = await safeTarget(input)
          const info = await lstat(display)
          if (!info.isFile()) throw new Error('Not a regular file')
          const limit = Math.min(Number(maxBytes) || LIMITS.readBytes, LIMITS.readBytes)
          const content = await readFile(display, 'utf8')
          const truncated = bytes(content) > limit
          audit('files', 'read', { path: display, bytes: info.size, truncated })
          return ok({
            ok: true,
            path: display,
            totalBytes: info.size,
            truncated,
            content: truncated ? content.slice(0, limit) : content,
          })
        } catch (error) {
          return fail(error?.message || String(error), 'READ_FAILED')
        }
      },
    ),
    file_write: tool(
      'Create or fully overwrite a local file atomically. Parent directories are created automatically.',
      {
        path: { type: 'string', minLength: 1, description: 'Absolute file path; ~ is expanded.' },
        content: { type: 'string', description: 'UTF-8 text content.' },
      },
      ['path', 'content'],
      async ({ path: input, content = '' } = {}) => {
        try {
          if (bytes(content) > LIMITS.writeBytes) throw new Error(`Content exceeds ${LIMITS.writeBytes} bytes`)
          const { target } = await safeTarget(input, { allowMissing: true })
          await atomicWrite(target, content)
          audit('files', 'write', { path: target, bytes: bytes(content) })
          return ok({ ok: true, path: target, bytes: bytes(content) })
        } catch (error) {
          return fail(error?.message || String(error), 'WRITE_FAILED')
        }
      },
    ),
    file_patch: tool(
      'Replace exact text in a local file. old_text must be unique unless replace_all is true.',
      {
        path: { type: 'string', minLength: 1, description: 'Absolute file path.' },
        old_text: { type: 'string', minLength: 1, description: 'Exact source text.' },
        new_text: { type: 'string', description: 'Replacement text.' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence (default false).' },
      },
      ['path', 'old_text', 'new_text'],
      async ({ path: input, old_text: oldText, new_text: newText = '', replace_all: replaceAll = false } = {}) => {
        try {
          const { target, display } = await safeTarget(input)
          const info = await lstat(display)
          if (!info.isFile()) throw new Error('Not a regular file')
          if (info.size > LIMITS.writeBytes) throw new Error(`File exceeds ${LIMITS.writeBytes} bytes`)
          const original = await readFile(display, 'utf8')
          const count = original.split(String(oldText)).length - 1
          if (!count) throw new Error('old_text not found; file unchanged')
          if (count > 1 && !replaceAll) throw new Error('old_text matched multiple locations; file unchanged')
          const updated = replaceAll ? original.split(String(oldText)).join(String(newText)) : original.replace(String(oldText), String(newText))
          await atomicWrite(target, updated)
          audit('files', 'patch', { path: target, replacements: replaceAll ? count : 1 })
          return ok({ ok: true, path: target, replacements: replaceAll ? count : 1, bytes: bytes(updated) })
        } catch (error) {
          return fail(error?.message || String(error), 'PATCH_FAILED')
        }
      },
    ),
    file_delete: tool(
      'Delete a local file or directory. Explicitly audited and never follows a directory recursively unless recursive is true.',
      {
        path: { type: 'string', minLength: 1, description: 'Absolute path.' },
        recursive: { type: 'boolean', description: 'Allow deleting a directory recursively.' },
      },
      ['path'],
      async ({ path: input, recursive = false } = {}) => {
        try {
          const { display } = await safeTarget(input)
          const info = await lstat(display)
          if (info.isDirectory() && !recursive) throw new Error('Directory requires recursive=true')
          await rm(display, { recursive: Boolean(recursive), force: false })
          audit('files', 'delete', { path: display, recursive: Boolean(recursive) })
          return ok({ ok: true, path: display })
        } catch (error) {
          return fail(error?.message || String(error), 'DELETE_FAILED')
        }
      },
    ),
    file_copy: tool(
      'Copy a local file to another local path, creating parent directories as needed.',
      {
        from: { type: 'string', minLength: 1, description: 'Source absolute path.' },
        to: { type: 'string', minLength: 1, description: 'Destination absolute path.' },
      },
      ['from', 'to'],
      async ({ from, to } = {}) => {
        try {
          const source = (await safeTarget(from)).display
          const destination = (await safeTarget(to, { allowMissing: true })).target
          await mkdir(path.dirname(destination), { recursive: true })
          await copyFile(source, destination)
          audit('files', 'copy', { from: source, to: destination })
          return ok({ ok: true, from: source, to: destination })
        } catch (error) {
          return fail(error?.message || String(error), 'COPY_FAILED')
        }
      },
    ),
  }
}
