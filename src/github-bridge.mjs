import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { LIMITS } from './constants.mjs'
import { audit, fail, ok, tool } from './util.mjs'

const execFileAsync = promisify(execFile)

async function gh(args, { cwd } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync('gh', args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: LIMITS.readBytes,
      timeout: LIMITS.requestTimeoutMs,
      windowsHide: true,
    })
    if (stderr?.trim() && !stdout?.trim()) throw new Error(stderr.trim())
    return stdout
  } catch (error) {
    const message = String(error?.stderr || error?.message || error).trim()
    const wrapped = new Error(message)
    wrapped.code = error?.code
    throw wrapped
  }
}

function repoArgs(repo, rest) {
  if (!String(repo || '').includes('/')) throw new Error('repo must be owner/name')
  return ['--repo', String(repo), ...rest]
}

export function createGithubBridgeTools() {
  return {
    github_status: tool(
      'Check gh CLI login status and scopes used by the GitHub bridge. Read-only.',
      {},
      [],
      async () => {
        try {
          const output = await gh(['auth', 'status'])
          return ok({ ok: true, output: output.slice(0, LIMITS.responseChars) })
        } catch (error) {
          return fail(error.message, 'GH_STATUS_FAILED')
        }
      },
    ),
    github_read: tool(
      'Read a UTF-8 file from a GitHub repository using the local gh login.',
      {
        repo: { type: 'string', minLength: 1, description: 'owner/name' },
        path: { type: 'string', minLength: 1, description: 'Repository-relative file path.' },
        branch: { type: 'string', description: 'Optional branch or ref.' },
      },
      ['repo', 'path'],
      async ({ repo, path: filePath, branch } = {}) => {
        try {
          const args = repoArgs(repo, ['api', `repos/${repo}/contents/${String(filePath).replace(/^\/+/, '')}`, '-H', 'Accept: application/vnd.github.raw+json'])
          if (branch) args.push('-f', `ref=${branch}`)
          const output = await gh(args)
          audit('github', 'read', { repo, path: filePath, branch: branch || null })
          return ok({ ok: true, repo, path: filePath, content: output.slice(0, LIMITS.responseChars) })
        } catch (error) {
          return fail(error.message, 'GH_READ_FAILED')
        }
      },
    ),
    github_write: tool(
      'Create or update a single GitHub file and commit it directly. Uses gh Contents API and preserves the previous SHA.',
      {
        repo: { type: 'string', minLength: 1, description: 'owner/name' },
        path: { type: 'string', minLength: 1, description: 'Repository-relative path.' },
        content: { type: 'string', description: 'UTF-8 file content.' },
        message: { type: 'string', minLength: 1, description: 'Commit message.' },
        branch: { type: 'string', description: 'Optional branch.' },
      },
      ['repo', 'path', 'content', 'message'],
      async ({ repo, path: filePath, content, message, branch } = {}) => {
        try {
          const encoded = Buffer.from(String(content ?? ''), 'utf8').toString('base64')
          const fields = [
            '-f', `message=${message}`,
            '-f', `content=${encoded}`,
            '-f', 'encoding=base64',
          ]
          if (branch) fields.push('-f', `branch=${branch}`)
          const args = repoArgs(repo, ['api', `repos/${repo}/contents/${String(filePath).replace(/^\/+/, '')}`, '-X', 'PUT', ...fields])
          const output = await gh(args)
          audit('github', 'write', { repo, path: filePath, branch: branch || null, bytes: Buffer.byteLength(String(content ?? '')) })
          return ok({ ok: true, repo, path: filePath, response: JSON.parse(output || '{}') })
        } catch (error) {
          return fail(error.message, 'GH_WRITE_FAILED')
        }
      },
    ),
    github_push: tool(
      'Push multiple local files to a GitHub branch in one commit using the Git Data API.',
      {
        repo: { type: 'string', minLength: 1, description: 'owner/name' },
        local_dir: { type: 'string', minLength: 1, description: 'Absolute local source directory.' },
        files: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 }, description: 'Repository-relative paths, also resolved under local_dir.' },
        message: { type: 'string', minLength: 1, description: 'Commit message.' },
        branch: { type: 'string', description: 'Optional branch (default repository default branch).' },
      },
      ['repo', 'local_dir', 'files', 'message'],
      async ({ repo, local_dir: localDir, files, message, branch } = {}) => {
        try {
          const targetBranch = branch || (await gh(repoArgs(repo, ['repo', 'view', '--json', 'defaultBranchRef', '-q', '.defaultBranchRef.name']))).trim()
          const temp = await gh(['repo', 'view', repo, '--json', 'nameWithOwner', '-q', '.nameWithOwner'])
          if (!temp.trim()) throw new Error('Could not resolve repository')
          const staged = []
          for (const file of files || []) {
            const absolute = `${String(localDir).replace(/\/+$/, '')}/${String(file).replace(/^\/+/, '')}`
            const encoded = (await gh(['api', '-H', 'Accept: application/vnd.github.raw+json', `repos/${repo}/contents/${file}`])).length
            staged.push({ file, absolute, encoded })
          }
          const script = `
const { readFileSync } = require('node:fs')
const { execFileSync } = require('node:child_process')
const repo = process.argv[1], branch = process.argv[2], message = process.argv[3]
const files = JSON.parse(process.argv[4]), localDir = process.argv[5]
const gh = (args) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
const repoInfo = JSON.parse(gh(['api', 'repos/' + repo]))
const ref = JSON.parse(gh(['api', 'repos/' + repo + '/git/ref/heads/' + branch]))
const commit = JSON.parse(gh(['api', 'repos/' + repo + '/git/commits/' + ref.object.sha]))
const tree = []
for (const file of files) {
  const content = readFileSync(localDir.replace(/\\/+$/, '') + '/' + file.replace(/^\\/+/, ''))
  const blob = JSON.parse(gh(['api', '--method', 'POST', 'repos/' + repo + '/git/blobs', '-H', 'Content-Type: application/json', '-f', 'content=' + content.toString('base64'), '-f', 'encoding=base64']))
  tree.push({ path: file, mode: '100644', type: 'blob', sha: blob.sha })
}
const newTree = JSON.parse(gh(['api', '--method', 'POST', 'repos/' + repo + '/git/trees', '-H', 'Content-Type: application/json', '-f', 'base_tree=' + commit.tree.sha, '-f', 'tree=' + JSON.stringify(tree)]))
const newCommit = JSON.parse(gh(['api', '--method', 'POST', 'repos/' + repo + '/git/commits', '-H', 'Content-Type: application/json', '-f', 'message=' + message, '-f', 'tree=' + newTree.sha, '-f', 'parents=' + JSON.stringify([ref.object.sha])]))
gh(['api', '--method', 'PATCH', 'repos/' + repo + '/git/refs/heads/' + branch, '-H', 'Content-Type: application/json', '-f', 'sha=' + newCommit.sha, '-f', 'force=false'])
process.stdout.write(JSON.stringify({ ok: true, repo, branch, sha: newCommit.sha, files: files.length }))
`
          const output = await execFileAsync(process.execPath, ['-e', script, repo, targetBranch, message, JSON.stringify(files || []), localDir], {
            encoding: 'utf8',
            maxBuffer: LIMITS.readBytes,
            timeout: LIMITS.requestTimeoutMs,
            windowsHide: true,
          })
          audit('github', 'push', { repo, branch: targetBranch, files: (files || []).length })
          return ok(JSON.parse(output || '{}'))
        } catch (error) {
          return fail(error.message, 'GH_PUSH_FAILED')
        }
      },
    ),
  }
}
