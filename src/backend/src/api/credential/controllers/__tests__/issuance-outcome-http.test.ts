/**
 * What a caller is told when issuing fails, over real HTTP and a real
 * database (SQLite by default, PostgreSQL with TEST_DATABASE_CLIENT=postgres).
 * Each case makes one step fail and compares the answer with the rows that
 * are actually left: "nothing was created" must never be said of a live
 * credential, because the caller would retry and issue it twice.
 */
import { fork, type ChildProcess } from 'node:child_process'
import path from 'node:path'

const postgres = process.env.TEST_DATABASE_CLIENT === 'postgres'
const ISSUE = '/api/credentials/issue'
const BATCH = '/api/credentials/batch-issue'

let child: ChildProcess | null = null
let env: any
let sequence = 0
let people = 0
let output = { stdout: '', stderr: '' }

function ipc(message: Record<string, unknown>): Promise<any> {
  const id = ++sequence
  return new Promise((resolve, reject) => {
    const listen = (answer: any) => {
      if (answer?.id !== id) return
      child!.off('message', listen)
      if (answer.error) reject(new Error(answer.error))
      else resolve(answer.result)
    }
    child!.on('message', listen)
    child!.send({ ...message, id })
  })
}
const sql = (statement: string) => ipc({ type: 'sql', sql: statement })
const count = async (table: string, where = '1=1') => Number((await sql(`select count(*) as n from ${table} where ${where}`))[0].n)

/** Makes `event` on `table` fail inside the database; returns how to undo it. */
async function failOn(table: string, event: 'INSERT' | 'UPDATE', when = postgres ? 'true' : '1', message = 'internal detail leak@example.test') {
  if (postgres) {
    await sql(`CREATE OR REPLACE FUNCTION outcome_fault() RETURNS trigger AS $$ BEGIN IF ${when} THEN RAISE EXCEPTION '${message}'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`)
    await sql(`CREATE TRIGGER outcome_fault BEFORE ${event} ON ${table} FOR EACH ROW EXECUTE FUNCTION outcome_fault()`)
  } else {
    await sql(`CREATE TRIGGER outcome_fault BEFORE ${event} ON ${table} WHEN ${when} BEGIN SELECT RAISE(ABORT, '${message}'); END`)
  }
  return () => sql(`DROP TRIGGER outcome_fault${postgres ? ` ON ${table}` : ''}`)
}
async function patch(name: string) {
  await ipc({ type: 'patch', name, on: true })
  return () => ipc({ type: 'patch', name, on: false })
}
/** Really cuts the PostgreSQL connection at `statement` (see the server script). */
type Moment = 'before' | 'atCommit' | 'afterCommit'
async function cutAt(statement: string, when: Moment, skip = 0) {
  const before = await ipc({ type: 'cut', data: { statement, when, skip } })
  // Undoing it checks that the cut happened: otherwise the case proves nothing.
  return async () => expect(await ipc({ type: 'cut', data: null })).toBe(before + 1)
}
async function setting(name: string, value: string | null) {
  const before = await ipc({ type: 'env', name, value })
  return () => ipc({ type: 'env', name, value: before })
}
/** Everything the server has written to its log since the previous call. */
async function serverLog() {
  const mark = `mark-${++sequence}`
  await ipc({ type: 'mark', name: mark })
  while (!output.stdout.includes(mark) || !output.stderr.includes(mark)) await new Promise(resolve => setTimeout(resolve, 5))
  const text = output.stdout + output.stderr
  output = { stdout: '', stderr: '' }
  return text
}
async function withoutTable(table: string) {
  await sql(`ALTER TABLE ${table} RENAME TO ${table}_away`)
  return () => sql(`ALTER TABLE ${table}_away RENAME TO ${table}`)
}

async function post(url: string, body: unknown, token: string | null = env.tokens.issuer) {
  const response = await fetch(env.baseUrl + url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, text, body: text ? JSON.parse(text) : null }
}
const person = () => ({ name: 'Nombre Reservado', email: `persona.${++people}@example.test` })
const request = (extra: Record<string, unknown> = {}) => ({ data: { achievementId: env.achievementId, recipient: person(), ...extra } })

/** Published rows only: a credential also keeps its draft row. */
const live = () => count('credentials', 'published_at is not null')
const signed = () => count('credentials', 'published_at is not null and signed_credential is not null')

/** Runs `act` with the fault in place and reports what it left in the database. */
async function during<T>(fault: Promise<() => Promise<unknown>> | null, act: () => Promise<T>) {
  const before = { live: await live(), signed: await signed() }
  const undo = await fault
  try {
    const answer = await act()
    return { answer, live: (await live()) - before.live, signed: (await signed()) - before.signed }
  } finally {
    await undo?.()
  }
}

function expectNoInternals(text: string) {
  expect(text).not.toMatch(/internal detail|leak@|persona\.\d+@|insert into|update "|update `|select |smtp|Connection terminated|ISSUER_/i)
}

describe('outcome of a failed issuance', () => {
  beforeAll(async () => {
    env = await new Promise((resolve, reject) => {
      const stderr: string[] = []
      child = fork(path.resolve(__dirname, 'issuance-outcome-http.server.cjs'), [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
      child.stdout?.on('data', chunk => { output.stdout += chunk })
      child.stderr?.on('data', chunk => { stderr.push(chunk.toString()); output.stderr += chunk })
      child.on('message', (message: any) => {
        if (message?.type === 'ready') resolve(message)
        else if (message?.type === 'error') reject(new Error(message.message))
      })
      child.once('exit', code => reject(new Error(`server exited (${code}): ${stderr.join('')}`)))
    })
  }, 120_000)

  afterAll(async () => {
    const server = child
    if (!server) return
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => { server.kill('SIGKILL'); resolve() }, 10_000)
      server.once('exit', () => { clearTimeout(timer); resolve() })
      if (server.connected) server.send({ type: 'shutdown' })
    })
  }, 15_000)

  // In every case, whatever fails: the server log never names the person.
  let log = ''
  beforeEach(async () => { log = ''; await serverLog() })
  const readLog = async () => (log += await serverLog())
  afterEach(async () => {
    expect(await readLog()).not.toMatch(/persona\.\d+(@|%40)|Nombre Reservado|leak@|not-an-address@/)
  })

  test('a complete issuance keeps its answer', async () => {
    const { answer, ...left } = await during(null, () => post(ISSUE, request({ evidence: [{ name: 'E', description: 'd' }] })))
    expect(answer.status).toBe(200)
    expect(Object.keys(answer.body).sort()).toEqual(['credential', 'notification', 'openBadge'])
    expect(answer.body.notification).toEqual({ sent: true, error: null })
    expect(answer.body.openBadge.proof.type).toBe('DataIntegrityProof')
    expect(left).toEqual({ live: 1, signed: 1 })
  })

  describe('nothing was created: 4xx and credentialCreated false', () => {
    test.each<[string, () => unknown, string | RegExp]>([
      ['no data', () => ({}), 'Missing required data'],
      ['no achievement', () => ({ data: { recipient: person() } }), 'Achievement ID is required'],
      ['invalid email', () => request({ recipient: { name: 'x', email: '@@ ' } }), 'email must be a valid email'],
      ['no recipient', () => request({ recipient: {} }), 'Unable to find or create recipient profile'],
      ['invalid metadata', () => request({ subject: 'text' }), /^Metadatos: /],
      ['incomplete results', () => request({ result: [{}] }), 'result requires resultDescription'],
      ['invalid expiration date', () => request({ expirationDate: 'never' }), 'expirationDate must be a valid date'],
      ['invalid awarded date', () => request({ awardedDate: 'never' }), 'awardedDate must be a valid date'],
      ['null evidence item', () => request({ evidence: [null] }), 'evidence[0] must be an object'],
      ['evidence name that cannot be stored', () => request({ evidence: [{ name: { a: 1 } }] }), 'evidence[0].name must be a string'],
      ['evidence name that does not fit', () => request({ evidence: [{ name: 'x'.repeat(256) }] }), 'evidence[0].name must have at most 255 characters'],
      ['evidence that is not a list', () => request({ evidence: { length: 1 } }), 'evidence must be an array'],
    ])('%s', async (_name, body, message) => {
      const { answer, ...left } = await during(null, () => post(ISSUE, body()))
      expect(answer.status).toBe(400)
      expect(answer.body.error.details).toEqual({ credentialCreated: false })
      if (typeof message === 'string') expect(answer.body.error.message).toBe(message)
      else expect(answer.body.error.message).toMatch(message)
      expect(left).toEqual({ live: 0, signed: 0 })
    })

    test.each<[string, () => Promise<() => Promise<unknown>>]>([
      ['the recipient profile cannot be saved', () => failOn('profiles', 'INSERT')],
      ['the status list slot cannot be reserved', () => failOn('revocation_lists', 'UPDATE')],
      ['the achievement cannot be read', () => withoutTable('achievements')],
    ])('%s, without leaking why', async (_name, fault) => {
      const { answer, ...left } = await during(fault(), () => post(ISSUE, request()))
      expect(answer.status).toBe(400)
      expect(answer.body.error).toMatchObject({ message: 'Failed to issue credential', details: { credentialCreated: false } })
      expectNoInternals(answer.text)
      expect(left).toEqual({ live: 0, signed: 0 })
    })
  })

  test('a server that is not configured says so only in its log', async () => {
    const { answer, ...left } = await during(setting('ISSUER_PROFILE_NAME', null), () => post(ISSUE, request()))
    expect(answer.status).toBe(400)
    expect(answer.body.error).toMatchObject({ message: 'Failed to issue credential', details: { credentialCreated: false } })
    expect(await readLog()).toContain('ISSUER_PROFILE_NAME')
    expect(left).toEqual({ live: 0, signed: 0 })
  })
  test('a profile that may not sign is told why', async () => {
    const { achievementId } = env.organizations.platform
    const { answer, ...left } = await during(setting('ISSUER_DID_WEB_PROFILE_ID', '999999'), () => post(ISSUE, request({ achievementId })))
    expect(answer.status).toBe(400)
    expect(answer.body.error).toMatchObject({ message: 'Issuer profile is not authorized for this did:web', details: { credentialCreated: false } })
    expect(left).toEqual({ live: 0, signed: 0 })
  })

  describe('signing as an organization', () => {
    const REFUSED = 'The platform DID signs only EndorsementCredential: issue from an organization profile'
    const scheduled = async (achievementId: number) => {
      const id = await ipc({ type: 'schedule', data: {
        status: 'pending', achievementId, recipientEmail: person().email, scheduledDate: new Date(0).toISOString(), scheduledById: env.issuerUserId,
      } })
      await post('/api/scheduled-issuances/run-check', {})
      return (await sql(`select status, failure_reason as reason from scheduled_issuances where id = ${id}`))[0]
    }

    test('the platform issues nothing to a person, and says why without naming settings', async () => {
      const { achievementId } = env.organizations.platform
      const { answer, ...left } = await during(null, async () => ({
        one: await post(ISSUE, request({ achievementId })),
        batch: await post(BATCH, { data: { achievementId, recipients: [person()] } }),
        scheduled: await scheduled(achievementId),
      }))
      expect([answer.one.status, answer.one.body.error.message, answer.one.body.error.details]).toEqual([400, REFUSED, { credentialCreated: false }])
      expect(answer.batch.body.results).toEqual([expect.objectContaining({ success: false, error: REFUSED, credentialCreated: false })])
      expect(answer.scheduled).toEqual({ status: 'failed', reason: REFUSED })
      expect(left).toEqual({ live: 0, signed: 0 })
    })
    test('the database failing while the policy is checked is not a refusal', async () => {
      const { answer, ...left } = await during(patch('policy'), async () => ({
        one: await post(ISSUE, request()),
        batch: await post(BATCH, { data: { achievementId: env.achievementId, recipients: [person()] } }),
        scheduled: await scheduled(env.achievementId),
      }))
      const hidden = 'Failed to issue credential'
      expect([answer.one.status, answer.one.body.error.message, answer.one.body.error.details]).toEqual([400, hidden, { credentialCreated: false }])
      expect(answer.batch.body.results).toEqual([expect.objectContaining({ success: false, error: hidden, credentialCreated: false })])
      expect(answer.scheduled).toEqual({ status: 'failed', reason: hidden })
      expectNoInternals(answer.one.text + answer.batch.body.results[0].error)
      expect(await readLog()).toContain('Connection terminated unexpectedly')
      expect(left).toEqual({ live: 0, signed: 0 })
    })
    // Signing checks it again, when the credential already exists.
    test('the database failing when signing checks the policy again: it was created', async () => {
      const { answer, ...left } = await during(patch('policyWhenSigning'), () => post(ISSUE, request()))
      expect([answer.status, answer.body.error.details]).toEqual([500, { credentialCreated: true }])
      expectNoInternals(answer.text)
      expect(left).toEqual({ live: 1, signed: 0 })
    })
    test('a profile that cannot be signed is rejected before creating anything', async () => {
      const url = (value: string) => sql(`update profiles set url = '${value}' where id = ${env.profileId}`)
      const http = async () => { await url('http://issuer.example.test'); return () => url('https://issuer.example.test') }
      const { answer, ...left } = await during(http(), () => post(ISSUE, request()))
      expect(answer.status).toBe(400)
      expect(answer.body.error).toMatchObject({ message: expect.stringMatching(/^Metadatos: issuer.url /), details: { credentialCreated: false } })
      expect(left).toEqual({ live: 0, signed: 0 })
    })
  })

  test('401, 403 and 404 are the same as before', async () => {
    expect((await post(ISSUE, request(), 'not-a-token')).status).toBe(401)
    const forbidden = await post(ISSUE, request(), env.tokens.other)
    expect(forbidden.body.error).toEqual({ status: 403, name: 'ForbiddenError', message: 'Only the owner of the issuer profile can issue this achievement', details: {} })
    const missing = await post(ISSUE, request({ achievementId: 999999 }))
    expect(missing.body.error).toEqual({ status: 404, name: 'NotFoundError', message: 'Published achievement not found', details: {} })
  })

  describe('it was created but not finished: 500 and credentialCreated true', () => {
    test.each<[string, () => Promise<() => Promise<unknown>>]>([
      ['linking it to the recipient', () => failOn('profiles', 'UPDATE')],
      ['saving the evidence', () => failOn('evidences', 'INSERT')],
      ['signing it', () => patch('signing')],
      ['saving the signature', () => failOn('credentials', 'UPDATE', 'NEW.signed_credential IS NOT NULL')],
    ])('%s fails', async (_name, fault) => {
      // The profile already has an owner, so only the link updates it.
      const recipient = person()
      expect((await post(ISSUE, request({ recipient }))).status).toBe(200)
      const { answer, ...left } = await during(fault(), () => post(ISSUE, request({ recipient, evidence: [{ name: 'E' }] })))
      expect(answer.status).toBe(500)
      expect(answer.body.error.details).toEqual({ credentialCreated: true })
      expectNoInternals(answer.text)
      expect(left).toEqual({ live: 1, signed: 0 })
      // Whoever looks into it needs to know which one.
      const [{ credential_id: id }] = await sql('select credential_id from credentials order by id desc limit 1')
      expect(await readLog()).toMatch(new RegExp(`\\[credential.issue\\].*internal detail.*${id}`))
    })
  })

  describe('nobody can tell: 500 without credentialCreated', () => {
    test.each<[string, () => Promise<() => Promise<unknown>>, number]>([
      ['the row was committed but the answer was lost', () => patch('lostAnswer'), 1],
      ['the database refuses the row', () => failOn('credentials', 'INSERT'), 0],
    ])('%s', async (_name, fault, rows) => {
      const { answer, ...left } = await during(fault(), () => post(ISSUE, request()))
      expect(answer.status).toBe(500)
      expect(answer.body.error.details).toEqual({})
      expectNoInternals(answer.text)
      expect(left).toEqual({ live: rows, signed: 0 })
    })
  })

  describe('a finished issuance stays a success', () => {
    test.each<[string, () => Promise<() => Promise<unknown>>, string]>([
      ['the audit entry', () => failOn('audit_log_entries', 'INSERT'), 'credential.issue audit entry for credential ID by user USER failed'],
      ['the email', () => patch('email'), 'email for credential ID failed: 550 5.1.1'],
      ['the webhooks', () => withoutTable('webhook_subscriptions'), 'credential.issued webhook for credential ID failed'],
    ])('%s fails', async (_name, fault, logged) => {
      const { answer, ...left } = await during(fault(), () => post(ISSUE, request()))
      expect(answer.status).toBe(200)
      expect(answer.body.openBadge.proof.type).toBe('DataIntegrityProof')
      const { sent, error } = answer.body.notification
      expect([sent, error]).toEqual(_name === 'the email' ? [false, 'Failed to send notification email'] : [true, null])
      expect(answer.text).not.toMatch(/smtp|Relay|internal detail/)
      expect(await readLog()).toContain(logged.replace('ID', answer.body.credential.id).replace('USER', env.issuerUserId))
      expect(left).toEqual({ live: 1, signed: 1 })
      const id = encodeURIComponent(answer.body.credential.credentialId)
      const verified: any = await (await fetch(`${env.baseUrl}/api/credentials/${id}/verify`)).json()
      expect(verified.verified).toBe(true)
    })
  })

  describe('batch', () => {
    const batch = (recipients: unknown[]) => ({ data: { achievementId: env.achievementId, recipients } })

    test('each recipient says what was left', async () => {
      const { answer, ...left } = await during(null, () => post(BATCH, batch([{ name: 'x', email: '@@ ' }, null, person()])))
      expect(answer.status).toBe(200)
      expect(answer.body.results).toEqual([
        { success: false, recipient: '@@ ', error: 'email must be a valid email', credentialCreated: false },
        { success: false, error: 'Failed to issue credential', credentialCreated: false },
        expect.objectContaining({ success: true }),
      ])
      expect(left).toEqual({ live: 1, signed: 1 })
    })
    test('an unsigned credential is reported as created, without the reason', async () => {
      const { answer, ...left } = await during(patch('signing'), () => post(BATCH, batch([person()])))
      const [result] = answer.body.results
      expect(result).toMatchObject({ success: false, credentialCreated: true })
      expectNoInternals(result.error)
      expect(left).toEqual({ live: 1, signed: 0 })
    })
    test('the email failing is reported without the mail server or the address', async () => {
      const { answer } = await during(patch('email'), () => post(BATCH, batch([person()])))
      expect(answer.body.results[0].data.notification).toEqual({ sent: false, error: 'Failed to send notification email' })
      expect(answer.text).not.toMatch(/smtp|Relay/)
    })
    test('an internal reason that quotes the name is logged without it', async () => {
      const quoting = () => failOn('credentials', 'INSERT', undefined, 'internal detail for Nombre Reservado leak@example.test')
      await during(quoting(), () => post(ISSUE, request()))
      await during(quoting(), () => post(BATCH, batch([person()])))
      expect((await readLog()).match(/internal detail for \[personal data\] \[email\]/g)).toHaveLength(2)
    })
    test('the log tells recipients apart by position', async () => {
      await post(BATCH, batch([person(), { name: 'Nombre Reservado', email: 'not-an-address@' }]))
      expect(await readLog()).toContain(`Achievement ${env.achievementId}, recipient #1: email must be a valid email`)
    })
    test('an unknown outcome carries no credentialCreated', async () => {
      const { answer } = await during(patch('lostAnswer'), () => post(BATCH, batch([person()])))
      expect(answer.body.results[0].success).toBe(false)
      expect(answer.body.results[0]).not.toHaveProperty('credentialCreated')
    })
    test('the audit entry failing does not hide what was issued', async () => {
      const { answer, ...left } = await during(failOn('audit_log_entries', 'INSERT'), () => post(BATCH, batch([person()])))
      expect(answer.status).toBe(200)
      expect(answer.body.results[0].success).toBe(true)
      expect(left).toEqual({ live: 1, signed: 1 })
    })
    test('a rejected batch issues nothing', async () => {
      const { answer, ...left } = await during(null, () => post(BATCH, batch([])))
      expect(answer.status).toBe(400)
      expect(answer.body.error.details).toEqual({ credentialCreated: false })
      expect(left).toEqual({ live: 0, signed: 0 })
    })
  })

  describe('scheduled', () => {
    const schedule = async () => {
      const id = await ipc({ type: 'schedule', data: {
        status: 'pending', achievementId: env.achievementId, recipientEmail: person().email, recipientName: 'Persona',
        scheduledDate: new Date(Date.now() - 60_000).toISOString(), scheduledById: env.issuerUserId,
      } })
      return async () => (await sql(`select status, issued_credential_id, failure_reason from scheduled_issuances where id = ${id}`))[0]
    }
    const scan = () => post('/api/scheduled-issuances/run-check', {})

    test('records which credential was issued', async () => {
      const item = await schedule()
      const { answer } = await during(null, scan)
      expect(answer.body.data).toEqual({ processed: 1, issued: 1, failed: 0 })
      expect(await item()).toEqual({ status: 'issued', issued_credential_id: expect.stringMatching(/^urn:uuid:/), failure_reason: null })
    })
    test('is not issued twice when its result cannot be saved', async () => {
      const item = await schedule()
      const first = await during(failOn('scheduled_issuances', 'UPDATE', `NEW.status = 'issued'`), scan)
      expect(first.live).toBe(1)
      expect((await item()).status).toBe('failed')
      expect((await item()).failure_reason).toMatch(/Check whether the credential exists/)
      expect((await during(null, scan)).live).toBe(0)
    })
    test('issues nothing when it cannot be taken out of the queue', async () => {
      const item = await schedule()
      expect((await during(failOn('scheduled_issuances', 'UPDATE'), scan)).live).toBe(0)
      expect((await item()).status).toBe('pending')
      expect((await during(null, scan)).live).toBe(1)
    })
    test('two scans at once issue it once', async () => {
      const items = [await schedule(), await schedule(), await schedule()]
      const { answer: answers, ...left } = await during(null, () => Promise.all([scan(), scan(), scan(), scan()]))
      expect(left).toEqual({ live: 3, signed: 3 })
      expect(answers.reduce((total, answer) => total + answer.body.data.issued, 0)).toBe(3)
      expect(answers.reduce((total, answer) => total + answer.body.data.failed, 0)).toBe(0)
      for (const item of items) expect((await item()).status).toBe('issued')
    })
    test('cancelling while it is being issued says so', async () => {
      await schedule()
      const [{ id }] = await sql('select max(id) as id from scheduled_issuances')
      const undo = await patch('slowEmail')
      const running = scan()
      while (await count('scheduled_issuances', `id = ${id} and status = 'pending'`)) await new Promise(resolve => setTimeout(resolve, 5))
      const cancelled = await post(`/api/scheduled-issuances/${id}/cancel`, {})
      expect([cancelled.status, cancelled.body.error.message]).toEqual([400, 'Cannot cancel — its issuance has already started'])
      expect((await running).body.data.issued).toBe(1)
      await undo()
    })
    test('is either cancelled or issued, never both', async () => {
      for (let round = 0; round < 5; round++) {
        const item = await schedule()
        const [{ id }] = await sql('select max(id) as id from scheduled_issuances')
        const { answer: [cancelled], live: created } = await during(null, () => Promise.all([post(`/api/scheduled-issuances/${id}/cancel`, {}), scan()]))
        expect([(await item()).status, cancelled.status, created]).toEqual(cancelled.status === 200 ? ['cancelled', 200, 0] : ['issued', 400, 1])
      }
    })
    test('an unfinished credential says it exists, without the reason', async () => {
      const item = await schedule()
      const { answer, live: created } = await during(patch('signing'), scan)
      expect(answer.body.data).toEqual({ processed: 1, issued: 0, failed: 1 })
      expect(created).toBe(1)
      const { status, failure_reason: reason } = await item()
      expect(status).toBe('failed')
      expect(reason).toMatch(/^The credential was created/)
      expectNoInternals(reason)
    })
  })

  describe('renew and revoke', () => {
    /** What this server says, and what the published list tells other verifiers. */
    const seenAsRevoked = async (id: number) => {
      const [row] = await sql(`select revoked, credential_id from credentials where id = ${id}`)
      const verified: any = await (await fetch(`${env.baseUrl}/api/credentials/${encodeURIComponent(row.credential_id)}/verify`)).json()
      return { row: Boolean(row.revoked), list: await ipc({ type: 'bit', data: id }), verified: verified.verified }
    }
    const expectHalfDone = (answer: any) => {
      expect(answer.status).toBe(500)
      expect(answer.body.error).toMatchObject({ message: expect.stringMatching(/was revoked in the status list/), details: { statusListUpdated: true } })
      expectNoInternals(answer.text)
    }
    const NOWHERE = { row: false, list: false, verified: true }
    const EVERYWHERE = { row: true, list: true, verified: false }
    const expectUnconfirmed = (answer: any) => {
      expect(answer.status).toBe(500)
      expect(answer.body.error).toMatchObject({ message: 'The revocation could not be confirmed. It is safe to try again.', details: {} })
      expectNoInternals(answer.text)
    }
    const issued = async () => (await post(ISSUE, request())).body.credential.id
    const revoke = (id: number) => post(`/api/credentials/${id}/revoke`, { reason: 'test' })

    test('a rejected renewal says that nothing was created', async () => {
      const id = await issued()
      const { answer, ...left } = await during(null, () => post(`/api/credentials/${id}/renew`, { newExpirationDate: 'never' }))
      expect(answer.status).toBe(400)
      expect(answer.body.error.details).toEqual({ credentialCreated: false })
      expect(left).toEqual({ live: 0, signed: 0 })
    })
    test('revoking stays a success when the audit entry or the event fail', async () => {
      for (const fault of [() => failOn('audit_log_entries', 'INSERT'), () => patch('eventBus')]) {
        const id = await issued()
        const { answer } = await during(fault(), () => revoke(id))
        expect(answer.status).toBe(200)
      }
    })
    test.each([['abc'], ['99999999999']])('revoking %s is rejected before asking the database', async id => {
      const answer = await post(`/api/credentials/${id}/revoke`, {})
      expect([answer.status, answer.body.error.message]).toEqual([400, 'Credential ID is not valid'])
    })
    test('revoking answers 401, 403 and 404 as before', async () => {
      const id = await issued()
      const revokeAs = (target: number, token: string) => post(`/api/credentials/${target}/revoke`, {}, token)
      expect((await revokeAs(id, 'not-a-token')).status).toBe(401)
      expect((await revokeAs(id, env.tokens.other)).body.error).toEqual({ status: 403, name: 'ForbiddenError', message: 'Only the owner of the issuer profile can revoke this credential', details: {} })
      expect((await revokeAs(999999, env.tokens.issuer)).body.error).toEqual({ status: 404, name: 'NotFoundError', message: 'Credential not found', details: {} })
    })
    test.each<[string, () => Promise<() => Promise<unknown>>]>([
      ['reading the credential', () => withoutTable('credentials')],
      ['updating the status list', () => failOn('revocation_lists', 'UPDATE')],
    ])('revoking claims nothing when %s fails', async (_name, fault) => {
      const id = await issued()
      const undo = await fault()
      const answer = await revoke(id).finally(undo)
      expectUnconfirmed(answer)
      expect(await readLog()).toContain(`[credential.revoke] Credential ${id}: `)
      expect((await revoke(id)).status).toBe(200)
    })
    test('revoking changes nothing while the status list fails, and can be repeated', async () => {
      const id = await issued()
      const { answer } = await during(failOn('revocation_lists', 'UPDATE'), () => revoke(id))
      expectUnconfirmed(answer)
      expect(await seenAsRevoked(id)).toEqual(NOWHERE)
      expect((await revoke(id)).status).toBe(200)
      expect(await seenAsRevoked(id)).toEqual(EVERYWHERE)
    })
    test('revoking says that it is half done when only the record fails, and repeating finishes it', async () => {
      const id = await issued()
      const { answer } = await during(failOn('credentials', 'UPDATE'), () => revoke(id))
      expectHalfDone(answer)
      expect(await seenAsRevoked(id)).toEqual({ row: false, list: true, verified: false })
      expect((await revoke(id)).status).toBe(200)
      expect(await seenAsRevoked(id)).toEqual(EVERYWHERE)
    })
    test('revoking finishes what an earlier version left with an outdated list', async () => {
      const id = await issued()
      await sql(`update credentials set revoked = true where id = ${id}`)
      expect(await seenAsRevoked(id)).toEqual({ row: true, list: false, verified: false })
      expect((await revoke(id)).status).toBe(200)
      expect(await seenAsRevoked(id)).toEqual(EVERYWHERE)
    })
    test('revoking twice, or without a status list, is a success', async () => {
      const id = await issued()
      expect([(await revoke(id)).status, (await revoke(id)).status]).toEqual([200, 200])
      const older = await issued()
      await sql(`update credentials set status_list_index = null where id = ${older}`)
      await sql(`delete from credentials_status_list_lnk where credential_id = ${older}`)
      const { answer } = await during(failOn('credentials', 'UPDATE'), () => revoke(older))
      expectUnconfirmed(answer)
      expect((await revoke(older)).status).toBe(200)
      expect(await count('credentials', `id = ${older} and revoked = true`)).toBe(1)
    })
    ;(postgres ? test : test.skip).each<[string, string, Moment, 'unconfirmed' | 'half' | 'done', any]>([
      ['the list', 'update "public"."revocation_lists"', 'before', 'unconfirmed', NOWHERE],
      ['the list', 'update "public"."revocation_lists"', 'atCommit', 'unconfirmed', NOWHERE],
      ['the list', 'update "public"."revocation_lists"', 'afterCommit', 'done', EVERYWHERE],
      ['the record', 'update "public"."credentials" set "revoked"', 'before', 'half', { ...EVERYWHERE, row: false }],
      ['the record', 'update "public"."credentials" set "revoked"', 'atCommit', 'half', { ...EVERYWHERE, row: false }],
      ['the record', 'update "public"."credentials" set "revoked"', 'afterCommit', 'done', EVERYWHERE],
    ])('revoking with the connection cut at %s (%s, %s): %s', async (_name, statement, when, outcome, left) => {
      const id = await issued()
      const undo = await cutAt(statement, when)
      const answer = await revoke(id)
      await undo()
      if (outcome === 'done') expect(answer.status).toBe(200)
      else (outcome === 'half' ? expectHalfDone : expectUnconfirmed)(answer)
      expect(await seenAsRevoked(id)).toEqual(left)
      expect((await revoke(id)).status).toBe(200)
      expect(await seenAsRevoked(id)).toEqual(EVERYWHERE)
    })
  })

  ;(postgres ? describe : describe.skip)('the connection to PostgreSQL is cut', () => {
    const insert = 'insert into "public"."credentials"'
    test.each<[string, string, Moment, any, number]>([
      ['before creating it', 'update "public"."revocation_lists"', 'before', { credentialCreated: false }, 0],
      ['while creating it', insert, 'before', {}, 0],
      ['when committing it', insert, 'atCommit', {}, 0],
      ['while saving the evidence', 'insert into "public"."evidences"', 'before', { credentialCreated: true }, 1],
      ['when committing the evidence', 'insert into "public"."evidences"', 'atCommit', { credentialCreated: true }, 1],
      ['while saving the signature', '"signed_credential" = $', 'before', { credentialCreated: true }, 1],
      ['when committing the signature', '"signed_credential" = $', 'atCommit', { credentialCreated: true }, 1],
    ])('%s', async (_name, statement, when, details, rows) => {
      const { answer, ...left } = await during(cutAt(statement, when), () => post(ISSUE, request({ evidence: [{ name: 'E' }] })))
      expect(answer.status).toBe(details.credentialCreated === false ? 400 : 500)
      expect(answer.body.error.details).toEqual(details)
      expectNoInternals(answer.text)
      expect(left).toEqual({ live: rows, signed: 0 })
    })
    test.each([insert, 'insert into "public"."evidences"', '"signed_credential" = $'])('after committing %s: it is complete', async statement => {
      const { answer, ...left } = await during(cutAt(statement, 'afterCommit'), () => post(ISSUE, request({ evidence: [{ name: 'E' }] })))
      expect(answer.status).toBe(200)
      expect(answer.body.openBadge.evidence).toEqual([expect.objectContaining({ name: 'E' })])
      expect(left).toEqual({ live: 1, signed: 1 })
    })
    // The policy asks twice when issuing starts; the third time is to sign.
    const policy = 'select "t0"."id", "t0"."did_slug" from "public"."profiles"'
    test.each<[string, number, any, number]>([
      ['before issuing', 0, { credentialCreated: false }, 0],
      ['before issuing, the second time', 1, { credentialCreated: false }, 0],
      ['when signing', 2, { credentialCreated: true }, 1],
    ])('while the signing policy is checked, %s', async (_name, skip, details, rows) => {
      const { answer, ...left } = await during(cutAt(policy, 'before', skip), () => post(ISSUE, request()))
      expect(answer.status).toBe(details.credentialCreated ? 500 : 400)
      expect(answer.body.error.details).toEqual(details)
      if (!details.credentialCreated) expect(answer.body.error.message).toBe('Failed to issue credential')
      expectNoInternals(answer.text)
      expect(left).toEqual({ live: rows, signed: 0 })
    })
    test('while taking a scheduled item: it is never issued twice', async () => {
      const id = await ipc({ type: 'schedule', data: {
        status: 'pending', achievementId: env.achievementId, recipientEmail: person().email, scheduledDate: new Date(0).toISOString(), scheduledById: env.issuerUserId,
      } })
      const scan = () => post('/api/scheduled-issuances/run-check', {})
      expect((await during(cutAt('update "public"."scheduled_issuances"', 'before'), scan)).live).toBe(0)
      expect((await during(null, scan)).live).toBe(1)
      expect((await during(null, scan)).live).toBe(0)
      expect(await count('scheduled_issuances', `id = ${id} and status = 'issued'`)).toBe(1)
    })
  })
})
