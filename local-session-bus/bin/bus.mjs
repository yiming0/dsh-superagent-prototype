#!/usr/bin/env node
import { run } from '../src/cli.mjs'

run().then((code) => {
  if (typeof code === 'number') process.exitCode = code
}).catch(() => {
  process.stderr.write('local-session-bus: unexpected fatal error.\n')
  process.exitCode = 1
})
