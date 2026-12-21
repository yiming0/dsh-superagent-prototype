/**
 * The S1 bus is plain Node ESM with no compile step. `build` is a syntax and
 * layout check so `pnpm build` is still a meaningful gate.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function collect(directory, suffix) {
  const files = []
  if (!existsSync(directory)) return files
  for (const name of readdirSync(directory)) {
    if (name === 'node_modules') continue
    const full = join(directory, name)
    if (statSync(full).isDirectory()) files.push(...collect(full, suffix))
    else if (full.endsWith(suffix)) files.push(full)
  }
  return files
}

const files = ['bin', 'src', 'test', 'scripts'].flatMap((directory) => collect(join(root, directory), '.mjs'))
if (files.length === 0) {
  process.stderr.write('local-session-bus build: no source files found.\n')
  process.exit(1)
}
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' })
  if (result.status !== 0) {
    process.stderr.write(`local-session-bus build: syntax check failed for ${file}.\n`)
    process.exit(1)
  }
}

const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
if (manifest.type !== 'module') {
  process.stderr.write('local-session-bus build: package.json must declare "type": "module".\n')
  process.exit(1)
}
if (!manifest.dependencies || typeof manifest.dependencies.ws !== 'string') {
  process.stderr.write('local-session-bus build: the ws dependency must be pinned in package.json.\n')
  process.exit(1)
}
process.stdout.write(`local-session-bus build: ${files.length} ESM files passed syntax check.\n`)
