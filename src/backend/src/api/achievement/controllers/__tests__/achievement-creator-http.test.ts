/**
 * Real-HTTP integration test against a live Strapi 5 instance (SQLite in a
 * temp directory, no mocked responses) verifying that GET /api/achievements
 * and GET /api/achievements/:documentId expose `creator` only when requested
 * and strictly with the public profile whitelist (utils/public-profile.ts).
 */

import { fork, type ChildProcess } from 'node:child_process'
import path from 'node:path'

interface PublicIssuerFixture {
  id: number
  name: string
  url: string
  description: string
  did: string
  didSlug?: string | null
}

interface HarnessReady {
  type: 'ready'
  baseUrl: string
  serviceJwt: string
  issuer: PublicIssuerFixture
  issuer2: PublicIssuerFixture
  achievements: {
    a: { id: number; documentId: string }
    b: { id: number; documentId: string }
    sinCreador: { id: number; documentId: string }
  }
  secrets: string[]
}

const SERVER_SCRIPT = path.resolve(__dirname, 'achievement-creator-http.server.cjs')

let child: ChildProcess | null = null
let env!: HarnessReady
let msgSeq = 0

function ipcQueries(type: 'reset-queries' | 'get-queries'): Promise<string[]> {
  return new Promise((resolve, reject) => {
    if (!child) return reject(new Error('Strapi harness not running'))
    const id = ++msgSeq
    const onMsg = (msg: any) => {
      if (msg?.type === 'queries' && msg.id === id) {
        child?.off('message', onMsg)
        resolve(msg.sql)
      }
    }
    child.on('message', onMsg)
    child.send({ type, id })
  })
}

async function getJson(urlPath: string, token?: string) {
  const res = await fetch(`${env.baseUrl}${urlPath}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  })
  const text = await res.text()
  return { status: res.status, text, body: text ? JSON.parse(text) : null }
}

function expectedCreator(issuer: PublicIssuerFixture, image: { url: string } | null = null) {
  return {
    id: issuer.id,
    name: issuer.name,
    url: issuer.url,
    description: issuer.description,
    did: issuer.did,
    ...('didSlug' in issuer ? { didSlug: issuer.didSlug } : {}),
    image,
  }
}

function assertNoPrivateData(text: string) {
  for (const secret of env.secrets) {
    expect(text).not.toContain(secret)
  }
  expect(text).not.toMatch(/"email"|"telephone"|"owner"|"publicKey"|"privateKey"|"credentials"|"metadata0023"|"createdBy"/)
}

// Tables that a nested creator populate (owner, publicKey, revocationLists,
// image.createdBy, etc.) would touch if narrowCreatorPopulate were bypassed.
const DISALLOWED_CREATOR_TABLES = /up_users|profiles_owner_lnk|public_key|profiles_cmps|revocation_lists|admin_users/

describe('GET /api/achievements public creator over real Strapi HTTP', () => {
  beforeAll(async () => {
    env = await new Promise<HarnessReady>((resolve, reject) => {
      const stderrChunks: string[] = []
      child = fork(SERVER_SCRIPT, [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
      child.stderr?.on('data', (chunk) => stderrChunks.push(chunk.toString()))
      child.on('message', (msg: any) => {
        if (msg?.type === 'ready') resolve(msg as HarnessReady)
        else if (msg?.type === 'error') reject(new Error(msg.message))
      })
      child.once('exit', (code) => {
        if (!env) reject(new Error(`Strapi test server exited (${code}): ${stderrChunks.join('')}`))
      })
    })
  }, 120_000)

  afterAll(async () => {
    if (!child) return
    const proc = child
    child = null
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        proc.kill('SIGKILL')
        resolve()
      }, 10_000)
      proc.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
      if (proc.connected) proc.send('shutdown')
      else proc.kill('SIGTERM')
    })
  }, 15_000)

  it('returns each achievement own creator id without session for the exact consola comprobarCreador query', async () => {
    const resA = await getJson(
      `/api/achievements?filters[id][$eq]=${env.achievements.a.id}&fields[0]=id&populate[creator][fields][0]=id`,
    )
    expect(resA.status).toBe(200)
    expect(resA.body.data).toHaveLength(1)
    expect(resA.body.data[0].id).toBe(env.achievements.a.id)
    expect(resA.body.data[0].creator).toEqual({ id: env.issuer.id, image: null })
    assertNoPrivateData(resA.text)

    const resB = await getJson(
      `/api/achievements?filters[id][$eq]=${env.achievements.b.id}&fields[0]=id&populate[creator][fields][0]=id`,
    )
    expect(resB.status).toBe(200)
    expect(resB.body.data).toHaveLength(1)
    expect(resB.body.data[0].id).toBe(env.achievements.b.id)
    expect(resB.body.data[0].creator).toEqual({ id: env.issuer2.id, image: null })
    expect(resB.body.data[0].creator.id).not.toBe(env.issuer.id)
    assertNoPrivateData(resB.text)
  })

  it('returns creator id with the service role JWT for the exact consola comprobarCreador query', async () => {
    const q = `/api/achievements?filters[id][$eq]=${env.achievements.a.id}&fields[0]=id&populate[creator][fields][0]=id`
    const res = await getJson(q, env.serviceJwt)
    expect(res.status).toBe(200)
    expect(res.body.data).toHaveLength(1)
    expect(res.body.data[0].id).toBe(env.achievements.a.id)
    expect(res.body.data[0].creator).toEqual({ id: env.issuer.id, image: null })
    assertNoPrivateData(res.text)
  })

  it('returns public creator on findOne (anon and service JWT), distinguishing organizations and including image URL when requested', async () => {
    const anonA = await getJson(`/api/achievements/${env.achievements.a.documentId}?populate[creator][fields][0]=id`)
    expect(anonA.status).toBe(200)
    expect(anonA.body.data.creator).toEqual({ id: env.issuer.id, image: null })
    assertNoPrivateData(anonA.text)

    const anonB = await getJson(`/api/achievements/${env.achievements.b.documentId}?populate[creator][fields][0]=id`)
    expect(anonB.status).toBe(200)
    expect(anonB.body.data.creator).toEqual({ id: env.issuer2.id, image: null })
    assertNoPrivateData(anonB.text)

    const withJwtAndImage = await getJson(
      `/api/achievements/${env.achievements.a.documentId}?populate[creator][populate]=image`,
      env.serviceJwt,
    )
    expect(withJwtAndImage.status).toBe(200)
    expect(withJwtAndImage.body.data.creator).toEqual(expectedCreator(env.issuer, { url: '/uploads/logo-emisor.png' }))
    assertNoPrivateData(withJwtAndImage.text)

    const missing = await getJson('/api/achievements/nonexistent-document-id?populate=creator')
    expect(missing.status).toBe(404)
  })

  it('returns each row own public creator (and null when absent) with populate=* without leaking private data or other relations', async () => {
    const list = await getJson('/api/achievements?populate=*')
    expect(list.status).toBe(200)
    assertNoPrivateData(list.text)

    const rowA = list.body.data.find((r: any) => r.id === env.achievements.a.id)
    const rowB = list.body.data.find((r: any) => r.id === env.achievements.b.id)
    const rowNoCreator = list.body.data.find((r: any) => r.id === env.achievements.sinCreador.id)

    expect(rowA.creator).toEqual(expectedCreator(env.issuer))
    expect(rowB.creator).toEqual(expectedCreator(env.issuer2))
    expect(rowB.creator.id).not.toBe(rowA.creator.id)
    expect(rowNoCreator.creator).toBeNull()

    const oneA = await getJson(`/api/achievements/${env.achievements.a.documentId}?populate=*`, env.serviceJwt)
    expect(oneA.status).toBe(200)
    expect(oneA.body.data.creator).toEqual(rowA.creator)
    assertNoPrivateData(oneA.text)

    const oneB = await getJson(`/api/achievements/${env.achievements.b.documentId}?populate=*`, env.serviceJwt)
    expect(oneB.status).toBe(200)
    expect(oneB.body.data.creator).toEqual(rowB.creator)
    assertNoPrivateData(oneB.text)
  })

  it('never leaks private creator fields (email, telephone, owner, keys) even when explicitly requested', async () => {
    const queries = [
      `/api/achievements?filters[id][$eq]=${env.achievements.a.id}&populate[creator][fields][0]=email&populate[creator][fields][1]=telephone&populate[creator][populate][0]=owner&populate[creator][populate][1]=publicKey`,
      `/api/achievements?filters[id][$eq]=${env.achievements.a.id}&populate[creator][populate]=*`,
      `/api/achievements/${env.achievements.a.documentId}?populate[creator][fields][0]=email&populate[creator][populate][0]=owner&populate[creator][populate][1]=publicKey`,
      `/api/achievements/${env.achievements.a.documentId}?populate[0]=creator.owner&populate[1]=creator.publicKey`,
    ]

    for (const q of queries) {
      const anon = await getJson(q)
      expect(anon.status).toBe(200)
      assertNoPrivateData(anon.text)

      const withJwt = await getJson(q, env.serviceJwt)
      expect(withJwt.status).toBe(200)
      assertNoPrivateData(withJwt.text)
    }

    // Private relations on achievement (credentials) stay rejected and never leak.
    for (const token of [undefined, env.serviceJwt]) {
      const creds = await getJson(
        `/api/achievements?filters[id][$eq]=${env.achievements.a.id}&populate[credentials]=true`,
        token,
      )
      expect(creds.status).toBe(400)
      expect(creds.body.data).toBeNull()
      for (const secret of env.secrets) expect(creds.text).not.toContain(secret)
    }
  })

  it('narrows nested creator populates before querying the DB in both find and findOne', async () => {
    const cases = [
      {
        label: 'find with populate[creator][populate]=*',
        url: '/api/achievements?populate[creator][populate]=*',
      },
      {
        label: 'find with populate[creator][populate]=owner,publicKey',
        url: '/api/achievements?populate[creator][populate][0]=owner&populate[creator][populate][1]=publicKey',
      },
      {
        label: 'findOne with populate[creator][populate]=*',
        url: `/api/achievements/${env.achievements.a.documentId}?populate[creator][populate]=*`,
      },
      {
        label: 'findOne with populate[creator][populate]=owner,publicKey',
        url: `/api/achievements/${env.achievements.a.documentId}?populate[creator][populate][0]=owner&populate[creator][populate][1]=publicKey`,
      },
    ]

    for (const { url } of cases) {
      await ipcQueries('reset-queries')
      const res = await getJson(url)
      const sqls = await ipcQueries('get-queries')

      expect(res.status).toBe(200)
      assertNoPrivateData(res.text)
      expect(sqls.filter((sql) => DISALLOWED_CREATOR_TABLES.test(sql))).toEqual([])
    }
  })

  it('refuses filtering or sorting by private creator fields (anon and service JWT)', async () => {
    const blocked = [
      '/api/achievements?filters[creator][email][$eq]=correo-emisor-privado@example.test',
      '/api/achievements?filters[creator][owner][email][$eq]=duenio-privado@example.test',
      '/api/achievements?populate[creator][filters][email][$eq]=correo-emisor-privado@example.test',
      '/api/achievements?sort=creator.email:asc',
      '/api/achievements?sort[creator][email]=asc',
    ]

    for (const q of blocked) {
      expect((await getJson(q)).status).toBe(400)
      expect((await getJson(q, env.serviceJwt)).status).toBe(400)
    }
  })

  it('omits creator when the query does not ask for it', async () => {
    const listNoPop = await getJson(`/api/achievements?filters[id][$eq]=${env.achievements.a.id}`)
    expect(listNoPop.status).toBe(200)
    expect('creator' in listNoPop.body.data[0]).toBe(false)

    const listImageOnly = await getJson(
      `/api/achievements?filters[id][$eq]=${env.achievements.a.id}&fields[0]=id&populate[image][fields][0]=id`,
      env.serviceJwt,
    )
    expect(listImageOnly.status).toBe(200)
    expect('creator' in listImageOnly.body.data[0]).toBe(false)
    expect(listImageOnly.body.data[0].image?.id).toBeGreaterThan(0)

    const oneNoPop = await getJson(`/api/achievements/${env.achievements.a.documentId}`)
    expect(oneNoPop.status).toBe(200)
    expect('creator' in oneNoPop.body.data).toBe(false)

    const explicitFalse = await getJson(
      `/api/achievements?filters[id][$eq]=${env.achievements.a.id}&populate[creator]=false`,
    )
    expect(explicitFalse.status).toBe(200)
    expect('creator' in explicitFalse.body.data[0]).toBe(false)
  })

  it('loads distinct creators in batch when listing multiple achievements (no per-row queries)', async () => {
    await ipcQueries('reset-queries')
    const res = await getJson('/api/achievements?populate=creator')
    const sqls = await ipcQueries('get-queries')
    const profileQueries = sqls.filter((sql) => sql.includes('profiles')).length

    expect(res.status).toBe(200)
    expect(res.body.data.length).toBeGreaterThanOrEqual(3)
    expect(res.body.data.find((r: any) => r.id === env.achievements.a.id)?.creator?.id).toBe(env.issuer.id)
    expect(res.body.data.find((r: any) => r.id === env.achievements.b.id)?.creator?.id).toBe(env.issuer2.id)
    expect(res.body.data.find((r: any) => r.id === env.achievements.sinCreador.id)?.creator).toBeNull()
    assertNoPrivateData(res.text)
    // Strapi fetches the relation in one batched query rather than once per row.
    expect(profileQueries).toBeLessThanOrEqual(2)
  })
})
