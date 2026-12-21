/** Cross-platform path, command-line, shell, and child-process helpers shared by setup, commands, and worker shims. */
import { spawn, type ChildProcess } from 'node:child_process'
import { delimiter, isAbsolute } from 'node:path'

/** True on a Windows Node process; POSIX behavior stays unchanged when false. */
export const WINDOWS = process.platform === 'win32'
/** Absolute path on POSIX (`/x`), a drive (`C:\x` or `C:/x`), or a UNC share (`\\server\x`). */
export const ABSOLUTE_PATH = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/
export const isAbsolutePath = (value: string): boolean => ABSOLUTE_PATH.test(value)
/** The shell used by `executor.prepare`: PowerShell on Windows, `sh` elsewhere. */
export const SHELL = WINDOWS ? 'pwsh' : 'sh'
/** argv that runs `command` through the platform's prepare shell. */
export const shellInvocation = (command: string): string[] => WINDOWS
  ? [SHELL, '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command]
  : [SHELL, '-c', command]

/** Quote one argument for the Windows CRT command-line parser; used when a `.cmd`/`.bat` wrapper needs cmd.exe. */
function quoteWindowsArg(value: string): string {
  if (value === '') return '""'
  if (!/[\s"]/.test(value)) return value
  let result = '"'
  let backslashes = 0
  for (const char of value) {
    if (char === '\\') { backslashes++; continue }
    if (char === '"') { result += `${'\\'.repeat(backslashes * 2 + 1)}"`; backslashes = 0; continue }
    if (backslashes) { result += '\\'.repeat(backslashes); backslashes = 0 }
    result += char
  }
  if (backslashes) result += '\\'.repeat(backslashes * 2)
  return `${result}"`
}

/** Windows only: one command line for cmd.exe. */
export function windowsCommandLine(program: string, args: readonly string[]): string {
  return [program, ...args].map(quoteWindowsArg).join(' ')
}

/** Parse the command line produced by {@link windowsCommandLine}; used by tests' fake subprocess and worker shims. */
export function parseWindowsCommandLine(line: string): string[] {
  const result: string[] = []
  let current = ''
  let quoted = false
  let started = false
  for (let index = 0; index < line.length; index++) {
    const char = line[index]!
    if (!quoted && /\s/.test(char)) {
      if (started) { result.push(current); current = ''; started = false }
      continue
    }
    started = true
    if (char === '"') { quoted = !quoted; continue }
    if (char === '\\' && quoted) {
      let slashes = 1
      while (line[index + 1] === '\\') { slashes++; index++ }
      if (line[index + 1] === '"') {
        current += '\\'.repeat(Math.floor(slashes / 2))
        if (slashes % 2 === 1) { current += '"'; index++ }
      } else current += '\\'.repeat(slashes)
      continue
    }
    current += char
  }
  if (started) result.push(current)
  return result
}

/**
 * Converts a program and its arguments into something `child_process.spawn`/`execFile` can launch on this platform.
 * On Windows, `.cmd`/`.bat` files cannot be created directly by CreateProcess, so they run through `cmd.exe /d /s /c`.
 */
export function spawnInvocation(program: string, args: readonly string[]): { program: string; args: string[] } {
  if (!WINDOWS || !/\.(?:cmd|bat)$/i.test(program)) return { program, args: [...args] }
  return { program: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', windowsCommandLine(program, args)] }
}

/** Returns the logical program and arguments when argv is a wrapped Windows batch invocation. */
export function unwrapInvocation(argv: readonly string[]): string[] {
  if (!WINDOWS || argv.length < 5 || !/(?:^|[\\/])cmd(?:\.exe)?$/i.test(argv[0]!) || argv[1] !== '/d' || argv[2] !== '/s' || argv[3] !== '/c') return [...argv]
  return parseWindowsCommandLine(argv[4]!)
}

/** Ends a long-running child. Windows is stopped as a process tree (cmd.exe wrappers included); POSIX uses SIGTERM. */
export function terminateProcess(child: ChildProcess): void {
  if (child.exitCode !== null) return
  if (!WINDOWS) { try { child.kill('SIGTERM') } catch { /* Already gone. */ } return }
  if (child.pid !== undefined) {
    try {
      const killer = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `taskkill /PID ${child.pid} /T /F`], { stdio: 'ignore', windowsHide: true })
      killer.on('error', () => { try { child.kill() } catch { /* Already gone. */ } })
      return
    } catch { /* Fall through to child.kill. */ }
  }
  try { child.kill() } catch { /* Already gone. */ }
}

export { delimiter, isAbsolute }
