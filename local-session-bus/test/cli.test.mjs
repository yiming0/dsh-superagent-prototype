import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ConfigError, UsageError, loadPrincipals, parseArgs } from '../src/config.mjs'
import { DLP_RULE_COUNT, hasHighConfidenceCredential } from '../src/dlp.mjs'
import {
  agent,
  getMessages,
  httpRequest,
  human,
  makeTempDir,
  postMessage,
  runCli,
  sleep,
  spawnBusCandidate,
  startBus,
  writePrincipals,
} from './helpers.mjs'

/** Resolve when a raw candidate either prints the listening line or exits. */
function settleCandidate(candidate) {
  return new Promise((resolve) => {
    let done = false
    const finish = (value) => {
      if (done) return
      done = true
      resolve(value)
    }
    const check = () => {
      if (candidate.stdout().includes('LOCAL_SESSION_BUS_LISTENING ')) finish({ candidate, listening: true })
    }
    candidate.child.stdout.on('data', check)
    candidate.closed.then((result) => {
      check()
      if (!done) finish({ candidate, listening: false, ...result })
    })
    check()
  })
}

describe('unit: CLI arguments and principals', () => {
  test('parseArgs accepts the documented flags, defaults and --flag=value form', () => {
    const parsed = parseArgs([
      '--db', 'nested/bus.sqlite', '--principals=principals.json', '--port', '0',
      '--host', '127.0.0.1', '--port-file', 'run/port.json', '--ws-ping-interval-ms', '250',
      '--worker-event-ttl-ms', '500', '--sse-heartbeat-ms=120', '--sse-max-connections', '3',
      '--approval-default-ttl-ms', '5000', '--approval-max-ttl-ms=60000', '--approval-sweep-ms', '0',
    ])
    assert.equal(parsed.help, false)
    assert.equal(parsed.host, '127.0.0.1')
    assert.equal(parsed.port, 0)
    assert.equal(parsed.wsPingIntervalMs, 250)
    assert.equal(parsed.workerEventTtlMs, 500)
    assert.equal(parsed.sseHeartbeatMs, 120)
    assert.equal(parsed.sseMaxConnections, 3)
    assert.equal(parsed.approvalDefaultTtlMs, 5000)
    assert.equal(parsed.approvalMaxTtlMs, 60000)
    assert.equal(parsed.approvalSweepMs, 0)
    assert.ok(parsed.dbPath.endsWith(join('nested', 'bus.sqlite')))
    assert.ok(parsed.principalsPath.endsWith('principals.json'))
    assert.ok(parsed.portFilePath.endsWith(join('run', 'port.json')))
    assert.equal(parseArgs(['--help']).help, true)
    const defaults = parseArgs(['--db', 'x', '--principals', 'p'])
    assert.equal(defaults.workerEventTtlMs, 3600000)
    assert.equal(defaults.sseHeartbeatMs, 15000)
    assert.equal(defaults.sseMaxConnections, 64)
    assert.equal(defaults.approvalDefaultTtlMs, 86400000)
    assert.equal(defaults.approvalMaxTtlMs, 604800000)
    assert.equal(defaults.approvalSweepMs, 1000)
  })

  test('parseArgs rejects non-loopback hosts and malformed values without echoing them', () => {
    for (const host of ['0.0.0.0', '::', '::1', 'localhost', '127.0.0.2', '192.168.1.10', 'example.com']) {
      assert.throws(() => parseArgs(['--db', 'x', '--principals', 'p', '--host', host]), (error) => {
        assert.ok(error instanceof UsageError)
        assert.ok(!error.message.includes(host))
        return true
      })
    }
    assert.throws(() => parseArgs(['--db', 'x', '--principals', 'p', '--port', '70000']), UsageError)
    assert.throws(() => parseArgs(['--db', 'x', '--principals', 'p', '--port', '-1']), UsageError)
    assert.throws(() => parseArgs(['--db', 'x', '--principals', 'p', '--port', 'abc']), UsageError)
    assert.throws(() => parseArgs(['--principals', 'p']), UsageError)
    assert.throws(() => parseArgs(['--db', 'x']), UsageError)
    assert.throws(() => parseArgs(['--db', 'x', '--principals', 'p', '--bogus', '1']), UsageError)
    assert.throws(() => parseArgs(['--db', 'x', '--principals', 'p', '--db', 'y']), UsageError)
    assert.throws(() => parseArgs(['positional']), UsageError)
    assert.throws(() => parseArgs(['--db', 'x', '--principals', 'p', '--port']), UsageError)
    assert.throws(() => parseArgs(['--db', 'x', '--principals', 'p', '--ws-ping-interval-ms', '1']), UsageError)
    assert.throws(() => parseArgs(['--db', 'x', '--principals', 'p', '--worker-event-ttl-ms', '0']), UsageError)
    assert.throws(() => parseArgs(['--db', 'x', '--principals', 'p', '--worker-event-ttl-ms', 'abc']), UsageError)
    assert.throws(() => parseArgs(['--db', 'x', '--principals', 'p', '--worker-event-ttl-ms', '2592000001']), UsageError)
    assert.throws(() => parseArgs(['--db', 'x', '--principals', 'p', '--sse-heartbeat-ms', '9']), UsageError)
    assert.throws(() => parseArgs(['--db', 'x', '--principals', 'p', '--sse-heartbeat-ms', 'abc']), UsageError)
    assert.throws(() => parseArgs(['--db', 'x', '--principals', 'p', '--sse-max-connections', '0']), UsageError)
    assert.throws(() => parseArgs(['--db', 'x', '--principals', 'p', '--sse-max-connections', '10001']), UsageError)
    assert.throws(() => parseArgs(['--db', 'x', '--principals', 'p', '--sse-max-connections', 'abc']), UsageError)
    assert.throws(() => parseArgs(['--db', 'x', '--principals', 'p', '--approval-default-ttl-ms', '99']), UsageError)
    assert.throws(() => parseArgs(['--db', 'x', '--principals', 'p', '--approval-default-ttl-ms', 'abc']), UsageError)
    assert.throws(() => parseArgs(['--db', 'x', '--principals', 'p', '--approval-max-ttl-ms', '99']), UsageError)
    assert.throws(() => parseArgs(['--db', 'x', '--principals', 'p', '--approval-max-ttl-ms', 'abc']), UsageError)
    assert.throws(() => parseArgs(['--db', 'x', '--principals', 'p', '--approval-sweep-ms', '-1']), UsageError)
    assert.throws(() => parseArgs(['--db', 'x', '--principals', 'p', '--approval-sweep-ms', 'abc']), UsageError)
    assert.throws(() => parseArgs(['--db', 'x', '--principals', 'p', '--approval-sweep-ms', '86400001']), UsageError)
    // default TTL must not exceed max TTL, regardless of flag order.
    assert.throws(() => parseArgs(['--db', 'x', '--principals', 'p', '--approval-default-ttl-ms', '2000', '--approval-max-ttl-ms', '1000']), UsageError)
    assert.equal(parseArgs(['--db', 'x', '--principals', 'p', '--approval-default-ttl-ms', '2000']).approvalDefaultTtlMs, 2000)
    assert.equal(parseArgs(['--db', 'x', '--principals', 'p', '--approval-default-ttl-ms', '100', '--approval-max-ttl-ms', '100']).approvalDefaultTtlMs, 100)
  })

  test('loadPrincipals validates shape, duplicates and token characters without leaking tokens', () => {
    const dir = makeTempDir()
    try {
      const good = writePrincipals(dir)
      const loaded = loadPrincipals(good)
      assert.equal(loaded.count, 2)
      assert.deepEqual(loaded.authenticate(human.token), { id: 'alice', kind: 'human' })
      assert.deepEqual(loaded.authenticate(agent.token), { id: 'orchestrator', kind: 'agent' })
      assert.equal(loaded.authenticate('wrong-token'), undefined)
      assert.equal(loaded.authenticate(''), undefined)
      assert.equal(loaded.authenticate(undefined), undefined)
      assert.equal(typeof loaded.warnings, 'object')

      const secret = 'super-secret-token-value-1234567890'
      const cases = [
        ['not json', '{'],
        ['empty array', '[]'],
        ['not an array', JSON.stringify({ id: 'a', kind: 'human', token: 'x' })],
        ['bad kind', JSON.stringify([{ id: 'a', kind: 'robot', token: secret }])],
        ['empty token', JSON.stringify([{ id: 'a', kind: 'human', token: '' }])],
        ['token with space', JSON.stringify([{ id: 'a', kind: 'human', token: `${secret} extra` }])],
        ['token too long', JSON.stringify([{ id: 'a', kind: 'human', token: 'x'.repeat(513) }])],
        ['missing field', JSON.stringify([{ id: 'a', kind: 'human' }])],
        ['extra field', JSON.stringify([{ id: 'a', kind: 'human', token: secret, role: 'admin' }])],
        ['bad id', JSON.stringify([{ id: 'has space', kind: 'human', token: secret }])],
        ['duplicate id', JSON.stringify([{ id: 'a', kind: 'human', token: secret }, { id: 'a', kind: 'agent', token: `${secret}-2` }])],
        ['duplicate token', JSON.stringify([{ id: 'a', kind: 'human', token: secret }, { id: 'b', kind: 'agent', token: secret }])],
      ]
      for (const [name, contents] of cases) {
        const file = join(dir, `bad-${name.replaceAll(' ', '-')}.json`)
        writeFileSync(file, contents)
        assert.throws(() => loadPrincipals(file), (error) => {
          assert.ok(error instanceof ConfigError, name)
          assert.ok(!error.message.includes(secret), `${name}: error leaked the token`)
          return true
        }, name)
      }
      assert.throws(() => loadPrincipals(join(dir, 'missing.json')), (error) => error instanceof ConfigError && error.code === 'principals_unreadable')
    } finally {
      // Best effort cleanup; the OS temp directory is disposable.
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  })
})

describe('unit: high-confidence credential guard', () => {
  test('matches the required credential families', () => {
    assert.ok(DLP_RULE_COUNT >= 4)
    const positives = [
      'ghp_Aa11Bb22Cc33Dd44Ee55Ff66Gg77Hh88Ii99Jj00',
      'prefix ghp_0123456789abcdef0123456789abcdef0123456789 suffix',
      'github_pat_11AA22BB33CC44DD55EE66FF77GG88HH99II00JJ',
      'token=github_pat_abcdefgh12345678',
      'ghp_test123',
      'github_pat_test12',
      'gho_0123456789abcdef0123456789abcdef',
      'ghs_0123456789abcdef0123456789abcdef',
      'ghu_0123456789abcdef0123456789abcdef',
      'ghr_0123456789abcdef0123456789abcdef',
      '-----BEGIN PRIVATE KEY-----',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----',
      '-----BEGIN OPENSSH PRIVATE KEY-----',
      '-----BEGIN EC PRIVATE KEY-----',
      '-----BEGIN ENCRYPTED PRIVATE KEY-----',
      'sk-1234567890abcdef1234567890abcdef',
      'use sk-proj-canaryCanary1234567890 here',
      'sk-ant-api03-canary0123456789',
      'sk-test-secret',
      'sk-test12',
    ]
    for (const sample of positives) assert.equal(hasHighConfidenceCredential(sample), true, sample)
    assert.equal(hasHighConfidenceCredential('nothing', undefined, null, 42), false)
  })

  test('does not flag ordinary prose or lookalike words', () => {
    const negatives = [
      'Please fix the login button on the settings page.',
      '这个任务涉及 task-1234567890 的标签处理。',
      'risk-123456789 evaluation',
      'sk-short',
      'sk-learn',
      'ghp_short',
      'github_pat_short',
      '-----BEGIN PUBLIC KEY-----',
      '-----BEGIN CERTIFICATE-----',
      '-----BEGIN PRIVATE KEY BLOCK-----',
      'the key is in the vault, not here',
    ]
    for (const sample of negatives) assert.equal(hasHighConfidenceCredential(sample), false, sample)
  })
})

describe('process: CLI startup and shutdown', () => {
  test('--help prints usage and exits 0', async () => {
    const result = await runCli(['--help'])
    assert.equal(result.code, 0)
    assert.equal(result.stderr, '')
    assert.match(result.stdout, /Usage: node bin\/bus\.mjs/)
    assert.match(result.stdout, /--principals/)
    assert.match(result.stdout, /LOCAL_SESSION_BUS_LISTENING/)
  })

  test('missing required flags and invalid hosts exit non-zero with no listening line', async () => {
    const dir = makeTempDir()
    try {
      const principals = writePrincipals(dir)
      const db = join(dir, 'bus.sqlite')
      const missing = await runCli(['--principals', principals])
      assert.equal(missing.code, 2)
      assert.equal(missing.stdout, '')
      assert.match(missing.stderr, /--db is required/)

      for (const host of ['0.0.0.0', '::', 'localhost', '127.0.0.2']) {
        const result = await runCli([
          '--host', host, '--port', '0', '--db', db, '--principals', principals,
          '--port-file', join(dir, `port-${host.replaceAll(':', '_')}.json`),
        ])
        assert.equal(result.code, 2, host)
        assert.equal(result.stdout, '', host)
        assert.match(result.stderr, /127\.0\.0\.1/, host)
        assert.ok(!existsSync(join(dir, `port-${host.replaceAll(':', '_')}.json`)), host)
      }
      assert.equal(existsSync(db), false, 'no database should be created for rejected arguments')
    } finally {
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  })

  test('invalid principals fail startup without printing tokens', async () => {
    const dir = makeTempDir()
    try {
      const token = 'super-secret-token-value-1234567890'
      const principals = join(dir, 'principals.json')
      writeFileSync(principals, JSON.stringify([{ id: 'a', kind: 'robot', token }]))
      const portFile = join(dir, 'port.json')
      const result = await runCli(['--port', '0', '--db', join(dir, 'bus.sqlite'), '--principals', principals, '--port-file', portFile])
      assert.equal(result.code, 1)
      assert.equal(result.stdout, '')
      assert.match(result.stderr, /principals_invalid/)
      assert.ok(!result.stderr.includes(token))
      assert.ok(!existsSync(portFile))

      writeFileSync(principals, '{not json')
      const second = await runCli(['--port', '0', '--db', join(dir, 'bus.sqlite'), '--principals', principals])
      assert.equal(second.code, 1)
      assert.match(second.stderr, /principals_invalid/)
    } finally {
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  })

  test('stdout listening line and --port-file JSON are parseable and agree', async () => {
    const bus = await startBus()
    try {
      const lines = bus.stdout().split(/\r?\n/).filter((line) => line.length > 0)
      assert.equal(lines.length, 1)
      const prefix = 'LOCAL_SESSION_BUS_LISTENING '
      assert.ok(lines[0].startsWith(prefix))
      const fromStdout = JSON.parse(lines[0].slice(prefix.length))
      const fromFile = JSON.parse(readFileSync(bus.portFile, 'utf8'))
      assert.deepEqual(fromStdout, fromFile)
      assert.deepEqual(Object.keys(fromFile).sort(), ['host', 'pid', 'port', 'url'])
      assert.equal(fromFile.host, '127.0.0.1')
      assert.equal(fromFile.url, `http://127.0.0.1:${fromFile.port}`)
      assert.equal(fromFile.pid, bus.child.pid)
      assert.ok(fromFile.port > 0 && fromFile.port <= 65535)
      assert.ok(!bus.stdout().includes(human.token))
      assert.ok(!bus.stderr().includes(human.token))
      assert.ok(!bus.stderr().includes(agent.token))
      assert.match(bus.stderr(), /"event":"started"/)

      const health = await httpRequest(bus, { path: '/healthz' })
      assert.equal(health.status, 200)
      assert.deepEqual(health.json, { ok: true })
    } finally {
      await bus.stop()
      bus.cleanup()
    }
  })

  test('only one bus process may own a database; the lock is reclaimed after exit', async () => {
    const dir = makeTempDir()
    let first
    let second
    try {
      first = await startBus({ dir })
      const secondPortFile = join(dir, 'second-port.json')
      const conflict = await runCli([
        '--host', '127.0.0.1', '--port', '0', '--db', first.dbPath, '--principals', first.principalsPath, '--port-file', secondPortFile,
      ])
      assert.equal(conflict.code, 1)
      assert.equal(conflict.stdout, '')
      assert.match(conflict.stderr, /bus_already_running/)
      assert.ok(!existsSync(secondPortFile))
      const health = await httpRequest(first, { path: '/healthz' })
      assert.equal(health.status, 200)

      await first.stop()
      first = null
      // Restart on the same DB: the OS releases a hard-killed process's advisory lock automatically.
      second = await startBus({ dir, principalsPath: join(dir, 'principals.json'), portFile: join(dir, 'port-second.json') })
      const health2 = await httpRequest(second, { path: '/healthz' })
      assert.equal(health2.status, 200)
      const sent = await postMessage(second, human.token, { conversation: 'lock-test', kind: 'command', payload: { text: 'hello after reclaim' } })
      assert.equal(sent.status, 200)
      assert.equal(sent.json.seq, 1)
      const history = await getMessages(second, agent.token, 'lock-test')
      assert.equal(history.json.items.length, 1)
    } finally {
      if (first) await first.stop()
      if (second) await second.stop()
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* ignore */ }
    }
  })

  test('repeated simultaneous cold starts on one database elect exactly one writer', async () => {
    const dir = makeTempDir()
    const principals = writePrincipals(dir)
    const dbPath = join(dir, 'bus.sqlite')
    const rounds = 5
    const candidatesPerRound = 6
    try {
      for (let round = 0; round < rounds; round++) {
        // Spawn all candidates back-to-back without awaiting readiness so they
        // race through argument parsing, principals loading and lock acquisition.
        const launches = []
        for (let index = 0; index < candidatesPerRound; index++) {
          const portFile = join(dir, `race-${round}-${index}.port.json`)
          const candidate = spawnBusCandidate({ principalsPath: principals, dbPath, portFile })
          launches.push({ candidate, portFile, outcome: settleCandidate(candidate) })
        }
        const settled = await Promise.all(launches.map((launch) => launch.outcome))
        const winners = settled.filter((item) => item.listening)
        const losers = settled.filter((item) => !item.listening)
        try {
          assert.equal(winners.length, 1, `round ${round}: exactly one candidate must listen, got ${winners.length}`)
          assert.equal(losers.length, candidatesPerRound - 1, `round ${round}: every other candidate must exit`)
          for (const loser of losers) {
            assert.equal(loser.code, 1, `round ${round}: loser must exit with code 1`)
            assert.equal(loser.candidate.stdout(), '', `round ${round}: loser must not print a listening line`)
            assert.equal(loser.candidate.stderr().includes('LOCAL_SESSION_BUS_LISTENING'), false)
            assert.match(loser.candidate.stderr(), /bus_already_running/, `round ${round}: loser must fail with bus_already_running`)
            assert.equal(existsSync(loser.candidate.portFile), false, `round ${round}: loser must not publish a port file`)
          }

          const winner = winners[0].candidate
          const others = launches.filter((launch) => launch.candidate !== winner)
          for (const other of others) assert.equal(existsSync(other.portFile), false, `round ${round}: only the winner may publish a port file`)
          const info = JSON.parse(readFileSync(winner.portFile, 'utf8'))
          assert.equal(info.pid, winner.child.pid, `round ${round}: port file must belong to the one listening process`)
          const busView = { port: info.port }
          assert.equal((await httpRequest(busView, { path: '/healthz' })).status, 200, `round ${round}: winner is healthy`)

          if (round === 0) {
            // While the winner is alive, yet another start on the same DB must fail explicitly.
            const latePortFile = join(dir, 'race-late.port.json')
            const late = await runCli(['--host', '127.0.0.1', '--port', '0', '--db', dbPath, '--principals', principals, '--port-file', latePortFile])
            assert.equal(late.code, 1)
            assert.equal(late.stdout, '')
            assert.match(late.stderr, /bus_already_running/)
            assert.equal(existsSync(latePortFile), false)
            assert.equal((await httpRequest(busView, { path: '/healthz' })).status, 200, 'winner still healthy after a rejected contender')
          }

          // The elected winner is the sole writer and can commit; then it stops and the next round races again.
          const posted = await postMessage(busView, human.token, {
            id: `race-${round}`, conversation: 'race', kind: 'command', payload: { text: `round ${round}` },
          })
          assert.equal(posted.status, 200, `round ${round}: winner can commit`)
          assert.equal(posted.json.seq, round + 1, `round ${round}: seq follows the previously elected writers`)
        } finally {
          for (const launch of launches) await launch.candidate.stop()
        }
      }

      // All rounds used the same DB and all writes survived; only the round winners ever wrote.
      const final = await startBus({ dir, dbPath, principalsPath: principals, portFile: join(dir, 'race-final.port.json') })
      try {
        assert.equal((await httpRequest(final, { path: '/healthz' })).status, 200)
        const all = await getMessages(final, agent.token, 'race')
        assert.equal(all.status, 200)
        assert.deepEqual(all.json.items.map((item) => item.id), Array.from({ length: rounds }, (_, index) => `race-${index}`))
        assert.deepEqual(all.json.items.map((item) => item.seq), Array.from({ length: rounds }, (_, index) => index + 1))
        assert.equal(all.json.next_seq, rounds)
      } finally {
        await final.stop()
      }
    } finally {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { /* ignore */ }
    }
  })

  test('pre-fix JSON lock files are honored while their owner lives and reclaimed only once it is gone', async () => {
    const dir = makeTempDir()
    let bus
    try {
      const principals = writePrincipals(dir)
      const dbPath = join(dir, 'bus.sqlite')
      const lockPath = `${dbPath}.lock`

      // A live legacy owner (the test runner process) must be respected and its file left untouched.
      const legacyLive = JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() })
      writeFileSync(lockPath, legacyLive)
      const blocked = await runCli([
        '--host', '127.0.0.1', '--port', '0', '--db', dbPath, '--principals', principals, '--port-file', join(dir, 'legacy-live.port.json'),
      ])
      assert.equal(blocked.code, 1)
      assert.equal(blocked.stdout, '')
      assert.match(blocked.stderr, /bus_already_running/)
      assert.equal(readFileSync(lockPath, 'utf8'), legacyLive, 'a live legacy lock must never be removed')
      assert.equal(existsSync(join(dir, 'legacy-live.port.json')), false)

      // A dead legacy pid is reclaimed and the bus starts on the same database.
      const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)'])
      assert.ok(dead.pid > 0)
      writeFileSync(lockPath, JSON.stringify({ pid: dead.pid, started_at: new Date().toISOString() }))
      bus = await startBus({ dir, dbPath, principalsPath: principals, portFile: join(dir, 'legacy-dead.port.json') })
      assert.equal(bus.info.pid, bus.child.pid)
      assert.equal((await httpRequest(bus, { path: '/healthz' })).status, 200)
      assert.ok(!readFileSync(lockPath, 'utf8').includes(`"pid":${dead.pid}`), 'legacy JSON lock must be replaced by the advisory lock')

      await bus.stop()
      bus = null

      // An interrupted pre-fix writer can leave a partial JSON file. It is only
      // reclaimed after a short grace period, never instantly.
      writeFileSync(lockPath, '{"pid": ')
      const longAgo = new Date(Date.now() - 10_000)
      utimesSync(lockPath, longAgo, longAgo)
      bus = await startBus({ dir, dbPath, principalsPath: principals, portFile: join(dir, 'legacy-partial.port.json') })
      assert.equal((await httpRequest(bus, { path: '/healthz' })).status, 200)
    } finally {
      if (bus) await bus.stop()
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* ignore */ }
    }
  })

  test('an unknown newer database schema version is refused', async () => {
    const dir = makeTempDir()
    try {
      const principals = writePrincipals(dir)
      const dbPath = join(dir, 'bus.sqlite')
      const db = new DatabaseSync(dbPath)
      db.exec('PRAGMA user_version = 99')
      db.close()
      const result = await runCli(['--port', '0', '--db', dbPath, '--principals', principals, '--port-file', join(dir, 'port.json')])
      assert.equal(result.code, 1)
      assert.equal(result.stdout, '')
      assert.match(result.stderr, /unsupported_schema_version/)
    } finally {
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  })

  test('loose principals permissions are advisory on POSIX only', { skip: process.platform === 'win32' }, async () => {
    const dir = makeTempDir()
    let bus
    try {
      const principals = writePrincipals(dir)
      chmodSync(principals, 0o644)
      bus = await startBus({ dir, principalsPath: principals })
      await sleep(50)
      assert.match(bus.stderr(), /principals_file_permissions_loose/)
      const health = await httpRequest(bus, { path: '/healthz' })
      assert.equal(health.status, 200)
    } finally {
      if (bus) await bus.stop()
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  })
})
