/**
 * Each credential has its own number in its issuer's status list, and other
 * verifiers read only that number: if two share it, revoking one revokes both.
 * Two real servers on one database (SQLite by default, PostgreSQL with
 * TEST_DATABASE_CLIENT=postgres) take numbers and revoke at the same time.
 * With SQLite, Strapi itself fails with "database is locked" when two
 * processes issue, so there the whole issuance runs in one of them.
 */
import { fork, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const postgres = process.env.TEST_DATABASE_CLIENT === 'postgres'
const onPostgres = postgres ? test : test.skip
const LENGTH = 131072
const BATCH = postgres ? 200 : 30

interface Server { child: ChildProcess, info: any }
let first: Server
let second: Server
let other: Server
let env: any
let sequence = 0
let people = 0

function start(join?: any): Promise<Server> {
  return new Promise((resolve, reject) => {
    const child = fork(path.resolve(__dirname, 'issuance-outcome-http.server.cjs'), [], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { ...process.env, ...(join ? { OUTCOME_JOIN: JSON.stringify(join) } : {}) },
    })
    let stderr = ''
    child.stderr?.on('data', chunk => { stderr += chunk })
    child.on('message', (message: any) => {
      if (message?.type === 'ready') resolve({ child, info: message })
      else if (message?.type === 'error') reject(new Error(message.message))
    })
    child.once('exit', code => reject(new Error(`server exited (${code}): ${stderr}`)))
  })
}
const stop = (server?: Server) => !server || server.child.exitCode !== null ? undefined : new Promise<void>(resolve => {
  const timer = setTimeout(() => { server.child.kill('SIGKILL'); resolve() }, 10_000)
  server.child.once('exit', () => { clearTimeout(timer); resolve() })
  if (server.child.connected) server.child.send({ type: 'shutdown' })
})
function ipc(message: Record<string, unknown>, { child } = first): Promise<any> {
  const id = ++sequence
  return new Promise((resolve, reject) => {
    const listen = (answer: any) => {
      if (answer?.id !== id) return
      child.off('message', listen)
      if (answer.error) reject(new Error(answer.error))
      else resolve(answer.result)
    }
    child.on('message', listen)
    child.send({ ...message, id })
  })
}
const sql = (statement: string): Promise<any[]> => ipc({ type: 'sql', sql: statement })
async function post(url: string, body: unknown, server = first, token = env.tokens.issuer) {
  const response = await fetch(server.info.baseUrl + url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: (await response.json()) as any }
}
const person = () => ({ name: 'Persona', email: `persona.${++people}@example.test` })
const issue = (server = first) => post('/api/credentials/issue', { data: { achievementId: env.achievementId, recipient: person() } }, server)
const batch = async (size: number, server = first): Promise<number[]> => {
  const { body } = await post('/api/credentials/batch-issue', { data: { achievementId: env.achievementId, recipients: Array.from({ length: size }, person) } }, server)
  expect(body.results.filter((result: any) => !result.success)).toEqual([])
  return body.results.map((result: any) => result.data.credential.id)
}
const revoke = (id: number, server = first) => post(`/api/credentials/${id}/revoke`, { reason: 'test' }, server)
const issued = async (server = first): Promise<number> => (await issue(server)).body.credential.id
/** The bit as it is published. */
const bit = (id: number): Promise<boolean> => ipc({ type: 'bit', data: id })
const place = async (id: number) => (await sql(`select l.revocation_list_id as list, c.status_list_index as number, c.revoked from credentials c join credentials_status_list_lnk l on l.credential_id = c.id where c.id = ${id}`))[0]
const places = () => sql('select l.revocation_list_id as list, c.status_list_index as number from credentials c join credentials_status_list_lnk l on l.credential_id = c.id')
const lists = () => sql('select id, next_index from revocation_lists order by id')
async function expectAllDifferent() {
  const used = (await places()).map(({ list, number }) => `${list}#${number}`)
  expect(new Set(used).size).toBe(used.length)
}

describe('numbers in the status list', () => {
  beforeAll(async () => {
    first = await start()
    env = first.info
    second = await start(env.join)
    other = postgres ? second : first
  }, 180_000)
  afterAll(async () => { await Promise.all([stop(second), stop(first)]) }, 25_000)

  test('two processes on the service: one list, no repeated number and no lost revocation', async () => {
    const reserve = (server: Server, times: number) => ipc({ type: 'lists', name: 'reservePlace', data: Array(times).fill([env.profileId]) }, server)
    const taken = (await Promise.all([reserve(first, 60), reserve(second, 60)])).flat()
    const numbers = taken.map(({ statusListIndex }) => statusListIndex).sort((a, b) => a - b)
    expect(numbers).toEqual(Array.from({ length: 120 }, (_, i) => i))
    const [{ id: list }, ...rest] = await lists()
    expect(rest).toEqual([])
    const revokeAll = (server: Server, odd: number) => ipc({ type: 'lists', name: 'revokeCredentialInStatusList', data: numbers.filter(n => n % 4 === odd).map(n => [list, n]) }, server)
    await Promise.all([revokeAll(first, 1), revokeAll(second, 3)])
    const published = await sql(`select encoded_list from revocation_lists where id = ${list}`)
    const bits = await ipc({ type: 'lists', name: 'checkStatusInList', data: numbers.map(n => [{ encodedList: published[0].encoded_list }, n]) })
    expect(bits).toEqual(numbers.map(n => n % 2 === 1))
    if (!postgres) await stop(second)
  }, 60_000)

  test('two servers issuing at once create one list and never repeat a number', async () => {
    // An issuer without a list, but with its signing key: creating the key
    // has a race of its own, which is not what this checks.
    await issued()
    await sql('delete from credentials')
    await sql('delete from revocation_lists')
    const ids = (await Promise.all([batch(10, first), batch(10, other), batch(10, first), batch(10, other)])).flat()
    expect(ids).toHaveLength(40)
    expect(await lists()).toEqual([{ id: expect.anything(), next_index: 40 }])
    await expectAllDifferent()
  }, 120_000)

  test(`a batch of ${BATCH} gets ${BATCH} numbers`, async () => {
    await batch(BATCH)
    expect((await places()).length).toBe(40 + BATCH)
    await expectAllDifferent()
  }, 120_000)

  test('revoking many at once, from two servers, loses none and touches no other', async () => {
    const ids = await batch(20)
    const answers = await Promise.all(ids.filter((_, i) => i % 2).map((id, i) => revoke(id, i % 2 ? other : first)))
    expect(answers.map(answer => answer.status)).toEqual(Array(10).fill(200))
    expect(await Promise.all(ids.map(bit))).toEqual(ids.map((_, i) => i % 2 === 1))
  }, 120_000)

  test('the number of a failed issuance is not used again', async () => {
    const before = await place(await issued())
    const trigger = 'number_fault'
    if (postgres) {
      await sql(`CREATE OR REPLACE FUNCTION ${trigger}() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'fault'; END $$ LANGUAGE plpgsql`)
      await sql(`CREATE TRIGGER ${trigger} BEFORE INSERT ON credentials FOR EACH ROW EXECUTE FUNCTION ${trigger}()`)
    } else await sql(`CREATE TRIGGER ${trigger} BEFORE INSERT ON credentials BEGIN SELECT RAISE(ABORT, 'fault'); END`)
    expect((await issue()).status).toBe(500)
    await sql(`DROP TRIGGER ${trigger}${postgres ? ' ON credentials' : ''}`)
    expect((await place(await issued())).number).toBe(before.number + 2)
  })

  test('a counter that an earlier version left behind skips the numbers in use', async () => {
    const last = await place(await issued())
    await sql(`update revocation_lists set next_index = ${last.number - 1} where id = ${last.list}`)
    expect((await place(await issued())).number).toBe(last.number + 1)
    await expectAllDifferent()
  })

  test('a full list is followed by a new one', async () => {
    const [{ id: list }] = await lists()
    const lastPlace = () => sql(`update revocation_lists set next_index = ${LENGTH - 1} where id = ${list}`)
    await lastPlace()
    // Whoever read the list before it was full must not get a number out of it.
    expect(await ipc({ type: 'lists', name: 'assignNextIndex', data: [[list], [list], [list]] })).toEqual(expect.arrayContaining([LENGTH - 1, null, null]))
    expect((await lists())[0].next_index).toBe(LENGTH)
    await lastPlace()
    const ids = await Promise.all([issued(first), issued(other), issued(first), issued(other)])
    const used = await Promise.all(ids.map(place))
    expect(used.filter(({ list: used }) => used === list).map(({ number }) => number)).toEqual([LENGTH - 1])
    const [full, next, ...rest] = await lists()
    expect([full.next_index, next.next_index, rest]).toEqual([LENGTH, 3, []])
    await expectAllDifferent()
    const last = ids[used.findIndex(({ number }) => number === LENGTH - 1)]
    expect((await revoke(last)).status).toBe(200)
    expect(await Promise.all(ids.map(bit))).toEqual(ids.map(id => id === last))
  }, 30_000)

  describe('credentials that already share a number', () => {
    async function sharing() {
      const [one, twin] = [await issued(), await issued()]
      const { number } = await place(one)
      await sql(`update credentials set status_list_index = ${number} where id = ${twin}`)
      return [one, twin]
    }

    test('revoking one stops before writing anything', async () => {
      const [one, twin] = await sharing()
      const { status, body } = await revoke(one)
      expect([status, body.error.details]).toEqual([400, { sharedStatusListIndex: true }])
      expect(body.error.message).toBe('Not revoked: other non-revoked credentials share its revocation number and would be revoked too. Nothing was changed.')
      expect([Boolean((await place(one)).revoked), await bit(one), Boolean((await place(twin)).revoked)]).toEqual([false, false, false])
    })
    test('revoking one goes on when nobody else would lose a valid credential', async () => {
      const [one, twin] = await sharing()
      await sql(`update credentials set revoked = true where id = ${twin}`)
      expect((await revoke(one)).status).toBe(200)
      expect(await bit(one)).toBe(true)
    })
    test('revoking one goes on when the number is already revoked: there is nothing left to protect', async () => {
      const [one, twin] = await sharing()
      await sql(`update credentials set revoked = true where id = ${twin}`)
      await revoke(one)
      // Neither is marked as revoked, so only the bit can let it through.
      await sql(`update credentials set revoked = false where id in (${one}, ${twin})`)
      expect(await bit(twin)).toBe(true)
      expect((await revoke(one)).status).toBe(200)
      expect([Boolean((await place(one)).revoked), Boolean((await place(twin)).revoked)]).toEqual([true, false])
    })

    test('an expired one also counts: it is not revoked', async () => {
      const [one, twin] = await sharing()
      await sql(`update credentials set expiration_date = ${postgres ? "'2020-01-01'" : 0} where id = ${twin}`)
      expect((await revoke(one)).status).toBe(400)
      expect(await bit(twin)).toBe(false)
    })

    onPostgres('the query in docs counts them', async () => {
      const [one] = await sharing()
      const documented = fs.readFileSync(path.resolve(__dirname, '../../../../../../../docs/numeros-de-revocacion.md'), 'utf8').match(/```sql\n([\s\S]*?)```/)![1]
      const rows = (await sql(documented)).map(row => Object.fromEntries(Object.entries(row).map(([name, value]) => [name, Number(value)])))
      const { list } = await place(one)
      const all = await places()
      const mine = all.filter(row => row.list === list).map(row => row.number)
      const repeated = mine.filter(number => mine.indexOf(number) !== mine.lastIndexOf(number))
      const position = [...new Set(all.map(row => row.list))].sort((a, b) => a - b).indexOf(list)
      expect(rows[position]).toMatchObject({ credenciales: mine.length, numeros_repetidos: new Set(repeated).size, credenciales_afectadas: repeated.length })
      expect(Object.keys(rows[0])).toEqual(['lista', 'credenciales', 'numeros_repetidos', 'credenciales_afectadas', 'mayor_grupo', 'vigentes_con_numero_revocado'])
    })
  })

  describe('two organizations', () => {
    const both = () => [env.organizations.mine, env.organizations.theirs]
    const tokens = () => [env.tokens.issuer, env.tokens.other]
    const batchAs = async (who: number, size: number, server: Server): Promise<any[]> => {
      const { body } = await post('/api/credentials/batch-issue', { data: { achievementId: both()[who].achievementId, recipients: Array.from({ length: size }, person) } }, server, tokens()[who])
      expect(body.results.filter((result: any) => !result.success)).toEqual([])
      return body.results.map((result: any) => ({ id: result.data.credential.id, vc: result.data.openBadge }))
    }
    let a: any[]
    let b: any[]

    test('issuing at once, each uses its own list and signs it with its own DID', async () => {
      // Both start on a new list, so that their numbers are the same ones.
      await batchAs(1, 1, first)
      await sql(`update revocation_lists set next_index = ${LENGTH}`)
      ;[a, b] = await Promise.all([batchAs(0, 20, first), batchAs(1, 20, other)])
      const used = [await Promise.all(a.map(({ id }) => place(id))), await Promise.all(b.map(({ id }) => place(id)))]
      for (const [who, places] of used.entries()) {
        expect(places.map(({ number }) => number).sort((x, y) => x - y)).toEqual(Array.from({ length: 20 }, (_, i) => i))
        const [list, ...rest] = new Set(places.map(({ list }) => list))
        expect(rest).toEqual([])
        const owners = await sql(`select profile_id from revocation_lists_issuer_lnk where revocation_list_id = ${list}`)
        expect(owners).toEqual([{ profile_id: both()[who].profileId }])
        const published: any = await (await fetch(`${first.info.baseUrl}/api/revocation-lists/${list}`)).json()
        expect(published.issuer).toBe(both()[who].did)
        for (const { vc } of [a, b][who]) {
          expect(vc.issuer.id).toBe(both()[who].did)
          expect(vc.credentialStatus.statusListCredential).toMatch(new RegExp(`/api/revocation-lists/${list}$`))
        }
      }
      expect(used[0][0].list).not.toBe(used[1][0].list)
    }, 60_000)
    test('the same number in the other list neither stops a revocation nor is revoked by it', async () => {
      const mine = a[0].id
      const { number } = await place(mine)
      const [theirs] = (await Promise.all(b.map(async ({ id }) => ({ id, ...(await place(id)) })))).filter(row => row.number === number)
      expect((await revoke(mine)).status).toBe(200)
      expect([await bit(mine), await bit(theirs.id), Boolean((await place(theirs.id)).revoked)]).toEqual([true, false, false])
      expect((await revoke(theirs.id)).status).toBe(403)
      expect((await post(`/api/credentials/${theirs.id}/revoke`, {}, other, env.tokens.other)).status).toBe(200)
      expect(await bit(theirs.id)).toBe(true)
    })
  })

  describe('the connection to PostgreSQL is cut', () => {
    async function cutting(statement: string, when: string, act: () => Promise<any>) {
      const before = await ipc({ type: 'cut', data: { statement, when } })
      const answer = await act()
      expect(await ipc({ type: 'cut', data: null })).toBe(before + 1)
      return answer
    }

    onPostgres('after taking a number: it is lost, not repeated', async () => {
      const before = await place(await issued())
      const answer = await cutting('"next_index" = "next_index" + ', 'afterUpdate', () => issue())
      expect([answer.status, answer.body.error.details]).toEqual([400, { credentialCreated: false }])
      expect((await place(await issued())).number).toBe(before.number + 2)
    })
    onPostgres.each(['before', 'atCommit', 'afterCommit'])('while creating a list (%s): no credential is left without one', async when => {
      await sql(`update revocation_lists set next_index = ${LENGTH}`)
      const existing = (await lists()).length
      const answer = await cutting('insert into "public"."revocation_lists"', when, () => issue())
      expect(answer.status).toBe(when === 'afterCommit' ? 200 : 400)
      const id = await issued()
      expect((await lists()).length).toBe(existing + 1)
      expect((await revoke(id)).status).toBe(200)
      expect(await bit(id)).toBe(true)
    })
  })
})
