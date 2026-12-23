/**
 * Real-HTTP integration test against a live Strapi 5 instance (SQLite in a
 * temp directory, no mocked responses) verifying that GET /api/achievements
 * and GET /api/achievements/:documentId expose `creator` only when requested
 * and strictly with the public profile whitelist (utils/public-profile.ts).
 */

import { fork, type ChildProcess } from 'node:child_process'
import path from 'node:path'

interface HarnessReady {
  type: 'ready'
  baseUrl: string
  serviceJwt: string
  issuer: { id: number; name: string; url: string; description: string; did: string }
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

function ipcCount(type: 'reset-query-count' | 'get-query-count'): Promise<number> {
  return new Promise((resolve, reject) => {
    if (!child) return reject(new Error('Strapi harness not running'))
    const id = ++msgSeq
    const onMsg = (msg: any) => {
      if (msg?.type === 'query-count' && msg.id === id) {
        child?.off('message', onMsg)
        resolve(msg.count)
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

function assertNoPrivateData(text: string) {
  for (const secret of env.secrets) {
    expect(text).not.toContain(secret)
  }
  expect(text).not.toMatch(/"email"|"telephone"|"owner"|"publicKey"|"privateKey"|"credentials"|"metadata0023"|"createdBy"/)
}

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

  it('returns creator id without session for the exact consola comprobarCreador query', async () => {
    const q = `/api/achievements?filters[id][$eq]=${env.achievements.a.id}&fields[0]=id&populate[creator][fields][0]=id`
    const res = await getJson(q)
    expect(res.status).toBe(200)
    expect(res.body.data).toHaveLength(1)
    expect(res.body.data[0].id).toBe(env.achievements.a.id)
    expect(res.body.data[0].creator).toEqual({ id: env.issuer.id, image: null })
    assertNoPrivateData(res.text)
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

  it('returns public creator on findOne (anon and service JWT), including image URL when requested', async () => {
    const anon = await getJson(`/api/achievements/${env.achievements.a.documentId}?populate[creator][fields][0]=id`)
    expect(anon.status).toBe(200)
    expect(anon.body.data.creator).toEqual({ id: env.issuer.id, image: null })
    assertNoPrivateData(anon.text)

    const withJwtAndImage = await getJson(
      `/api/achievements/${env.achievements.a.documentId}?populate[creator][populate]=image`,
      env.serviceJwt,
    )
    expect(withJwtAndImage.status).toBe(200)
    expect(withJwtAndImage.body.data.creator).toEqual({
      id: env.issuer.id,
      name: env.issuer.name,
      url: env.issuer.url,
      description: env.issuer.description,
      did: env.issuer.did,
      image: { url: '/uploads/logo-emisor.png' },
    })
    assertNoPrivateData(withJwtAndImage.text)

    const missing = await getJson('/api/achievements/nonexistent-document-id?populate=creator')
    expect(missing.status).toBe(404)
  })

  it('returns public creator (and null when absent) with populate=* without leaking private data or other relations', async () => {
    const list = await getJson('/api/achievements?populate=*')
    expect(list.status).toBe(200)
    assertNoPrivateData(list.text)

    const rowA = list.body.data.find((r: any) => r.id === env.achievements.a.id)
    const rowB = list.body.data.find((r: any) => r.id === env.achievements.b.id)
    const rowNoCreator = list.body.data.find((r: any) => r.id === env.achievements.sinCreador.id)

    expect(rowA.creator).toEqual({
      id: env.issuer.id,
      name: env.issuer.name,
      url: env.issuer.url,
      description: env.issuer.description,
      did: env.issuer.did,
      image: null,
    })
    expect(rowB.creator).toEqual(rowA.creator)
    expect(rowNoCreator.creator).toBeNull()

    const one = await getJson(`/api/achievements/${env.achievements.a.documentId}?populate=*`, env.serviceJwt)
    expect(one.status).toBe(200)
    expect(one.body.data.creator).toEqual(rowA.creator)
    assertNoPrivateData(one.text)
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

  it('loads creators in batch when listing multiple achievements (no per-row queries)', async () => {
    await ipcCount('reset-query-count')
    const res = await getJson('/api/achievements?populate=creator')
    const profileQueries = await ipcCount('get-query-count')

    expect(res.status).toBe(200)
    expect(res.body.data.length).toBeGreaterThanOrEqual(3)
    expect(res.body.data.find((r: any) => r.id === env.achievements.a.id)?.creator?.id).toBe(env.issuer.id)
    expect(res.body.data.find((r: any) => r.id === env.achievements.b.id)?.creator?.id).toBe(env.issuer.id)
    expect(res.body.data.find((r: any) => r.id === env.achievements.sinCreador.id)?.creator).toBeNull()
    assertNoPrivateData(res.text)
    // Strapi fetches the relation in one batched query rather than once per row.
    expect(profileQueries).toBeLessThanOrEqual(2)
  })
})
