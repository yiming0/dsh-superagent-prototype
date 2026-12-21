/** Fake CLI programs and command execution that work on both POSIX shells and Windows .cmd wrappers. */
import { execFile } from 'node:child_process'
import { chmodSync, writeFileSync } from 'node:fs'
import { spawnInvocation, WINDOWS } from '../../src/infra/platform.ts'

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`

/**
 * Writes a Node.js fake CLI. On POSIX `basePath` is an executable `#!/bin/sh` wrapper around a `.cjs` file;
 * on Windows `basePath.cmd` runs the `.cjs` file through the current Node executable. Returns the file to execute.
 */
export function program(basePath: string, source: string): string {
  const script = `${basePath}.cjs`
  writeFileSync(script, source)
  if (WINDOWS) {
    const wrapper = `${basePath}.cmd`
    writeFileSync(wrapper, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`)
    return wrapper
  }
  writeFileSync(basePath, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"\n`)
  chmodSync(basePath, 0o755)
  return basePath
}

/** Runs a program (wrapping `.cmd`/`.bat` through cmd.exe on Windows) and rejects with stdout/stderr attached like execFile. */
export function runProgram(programPath: string, args: readonly string[] = [], options: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number } = {}) {
  const invocation = spawnInvocation(programPath, args)
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    execFile(invocation.program, invocation.args, { ...options, encoding: 'utf8', windowsHide: true }, (error, stdout, stderr) => {
      if (error) { Object.assign(error, { stdout, stderr }); reject(error) }
      else resolve({ stdout, stderr })
    })
  })
}
