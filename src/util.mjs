import { randomUUID } from 'node:crypto'

export function xsrfOf(credential) {
  return /(?:^|;\s*)TOK=([^;]+)/.exec(String(credential?.cookie ?? ''))?.[1] || ''
}

export async function withTimeout(promise, ms, message) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}

export function audit(namespace, action, details = {}) {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    id: randomUUID(),
    namespace,
    action,
    details,
  })
  process.stderr.write(`${line}\n`)
}
