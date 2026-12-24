/**
 * Real-HTTP integration test against a live Strapi 5 instance (SQLite by
 * default, PostgreSQL when `TEST_DATABASE_CLIENT=postgres`) verifying that
 * public read routes enforce query allowlists, pagination caps, NULL-safe
 * legacy visibility (H1), deterministic multi-page helper routes (H2),
 * benign parameter ignoring / findOne filters (H3), and PG-safe errors (H5).
 */

import { fork, type ChildProcess } from 'node:child_process'
import path from 'node:path'

interface HarnessReady {
  type: 'ready'
  baseUrl: string
  dbClient: string
  tokens: {
    holder: string
    service: string
    apiToken: string
  }
  issuer: {
    id: number
    name: string
    url: string
    description: string
    did: string
    didSlug?: string
  }
  sharedImageId: number
  achievement0: { id: number; documentId: string }
  publicEvidence0: { id: number; documentId: string }
  nullCredEvidence: { id: number; documentId: string }
  privateEvidence: { id: number; documentId: string }
  endorsement0: { id: number; documentId: string }
  nullCredNames: string[]
  secrets: string[]
}

const SERVER_SCRIPT = path.resolve(__dirname, 'public-queries-http.server.cjs')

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
  return {
    status: res.status,
    bytes: Buffer.byteLength(text, 'utf8'),
    text,
    body: text ? JSON.parse(text) : null,
  }
}

function assertNoPrivateData(text: string, allowPrivateEvidence = false) {
  for (const secret of env.secrets) {
    if (allowPrivateEvidence && secret === 'Evidencia Privada PQ') continue
    expect(text).not.toContain(secret)
  }
  expect(text).not.toMatch(/"email"|"telephone"|"owner"|"publicKey"|"privateKey"|"metadata0023"/)
}

describe('Public read query allowlists and pagination caps over real Strapi HTTP', () => {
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

  it('rejects nested image.related amplification variants on achievements (find, findOne, and /api/v1) with 0 DB queries', async () => {
    const attacks = [
      '/api/achievements?populate[image][populate][related][populate]=*&pagination[pageSize]=100',
      '/api/achievements?populate[image][populate][related][populate]=*&pagination[limit]=100',
      `/api/achievements/${env.achievement0.documentId}?populate[image][populate][related][populate]=*`,
      '/api/achievements?populate[0]=image.related&pagination[pageSize]=100',
      '/api/achievements?populate=image.related',
      '/api/achievements?populate[25]=image.related',
      '/api/achievements?populate[image][populate][related][on][api::achievement.achievement][populate]=*&pagination[pageSize]=100',
      '/api/achievements?populate=deep&pagination[pageSize]=100',
      '/api/achievements?populate[image][populate]=*',
      '/api/achievements?populate[image]=*',
      '/api/achievements?populate[image][populate][folder]=*',
      '/api/achievements?populate[creator][populate][image][populate][related][populate]=*',
      '/api/achievements?populate[0]=creator.image.related',
      '/api/achievements?populate[creator][populate][createdAchievements][populate]=*',
      '/api/v1/achievements?populate[image][populate][related][populate]=*&pagination[pageSize]=100',
    ]

    for (const url of attacks) {
      await ipcQueries('reset-queries')
      const res = await getJson(url)
      const sqls = await ipcQueries('get-queries')

      expect({ url, status: res.status }).toEqual({ url, status: 400 })
      expect(res.bytes).toBeLessThan(1024)
      expect(sqls).toEqual([])
      assertNoPrivateData(res.text)
    }
  })

  it('rejects disallowed fields, filters (including JSON tags), and sort across achievements, evidences, and endorsements (H5)', async () => {
    const blocked = [
      '/api/achievements?fields[0]=metadata0023',
      '/api/achievements?populate[image][fields][0]=related',
      '/api/achievements?populate[image][fields][0]=folderPath',
      '/api/achievements?filters[tags][$contains]=pq',
      '/api/achievements?filters[image][related][id][$gt]=0',
      '/api/achievements?filters[image][name][$eq]=insignia-compartida.png',
      '/api/achievements?sort=image.name:asc',
      '/api/achievements?sort[image][name]=asc',
      '/api/achievements?sort=creator.image.url:asc',
      '/api/achievements?pagination[limit]=-1',
      '/api/achievements?pagination[pageSize]=0',
      '/api/achievements?pagination[pageSize]=10&pagination[pageSize]=100',
      '/api/evidences?populate[image][populate][related][populate]=*&pagination[pageSize]=100',
      `/api/evidences/${env.publicEvidence0.documentId}?populate[image][populate][related][populate]=*`,
      '/api/evidences?populate[0]=image.related',
      '/api/evidences?filters[credential][id][$gt]=0',
      '/api/evidences?sort=image.name:asc',
      '/api/evidences?pagination[limit]=-1',
      '/api/endorsements?populate[endorser][populate][image][populate][related][populate]=*&pagination[pageSize]=100',
      '/api/endorsements?populate[endorser][populate][createdAchievements][populate]=*&pagination[pageSize]=100',
      `/api/endorsements/${env.endorsement0.documentId}?populate[endorser][populate][image][populate][related][populate]=*`,
      '/api/endorsements?filters[endorser][email][$contains]=emisor',
      '/api/endorsements?filters[type][$contains]=Endorsement',
      '/api/endorsements?sort=endorser.email:asc',
      '/api/endorsements?sort[endorser][email]=asc',
      '/api/endorsements?pagination[limit]=-1',
    ]

    for (const url of blocked) {
      await ipcQueries('reset-queries')
      const res = await getJson(url)
      const sqls = await ipcQueries('get-queries')

      expect({ url, status: res.status }).toEqual({ url, status: 400 })
      expect(sqls.some((s) => s.includes('files_related_mph') || s.includes('achievements') || s.includes('evidences') || s.includes('endorsements'))).toBe(false)
      assertNoPrivateData(res.text)
    }
  })

  it('ignores locale, publicationState, and unknown top-level params and applies filters on findOne (H3)', async () => {
    for (const url of [
      '/api/achievements?locale=es',
      '/api/achievements?publicationState=live',
      '/api/achievements?_=1734990000&unknownParam=abc',
      '/api/evidences?locale=es&foo=bar',
      '/api/endorsements?locale=es&publicationState=live&_=123',
    ]) {
      const res = await getJson(url)
      expect({ url, status: res.status }).toEqual({ url, status: 200 })
      assertNoPrivateData(res.text)
    }

    // Validated filters on findOne are honored (non-matching filter returns 404, not 200)
    const achMismatch = await getJson(`/api/achievements/${env.achievement0.documentId}?filters[name][$eq]=zzz`)
    expect(achMismatch.status).toBe(404)

    const evMismatch = await getJson(`/api/evidences/${env.publicEvidence0.documentId}?filters[name][$eq]=zzz`)
    expect(evMismatch.status).toBe(404)

    const endMismatch = await getJson(`/api/endorsements/${env.endorsement0.documentId}?filters[name][$eq]=zzz`)
    expect(endMismatch.status).toBe(404)
  })

  it('clamps pagination[pageSize] and pagination[limit] to 50 on all public collections', async () => {
    for (const route of ['/api/achievements', '/api/evidences', '/api/endorsements']) {
      const byPageSize = await getJson(`${route}?populate=*&pagination[pageSize]=100`)
      expect(byPageSize.status).toBe(200)
      expect(byPageSize.body.data).toHaveLength(50)
      expect(byPageSize.body.meta.pagination.pageSize).toBe(50)
      assertNoPrivateData(byPageSize.text)

      const byLimit = await getJson(`${route}?populate=*&pagination[limit]=100`)
      expect(byLimit.status).toBe(200)
      expect(byLimit.body.data).toHaveLength(50)
      expect(byLimit.body.meta.pagination.limit).toBe(50)
      assertNoPrivateData(byLimit.text)
    }
  })

  it('keeps consumer queries working identically for anonymous, holder JWT, service JWT, and API token callers', async () => {
    const identities: Array<[string, string | undefined]> = [
      ['anon', undefined],
      ['holder', env.tokens.holder],
      ['service', env.tokens.service],
      ['apiToken', env.tokens.apiToken],
    ]

    for (const [who, token] of identities) {
      const star = await getJson('/api/achievements?populate=*', token)
      expect({ who, status: star.status }).toEqual({ who, status: 200 })
      expect(star.body.data).toHaveLength(25)
      expect(star.body.data[0].image?.url).toBe('/uploads/insignia-compartida.png')
      expect(star.body.data[0].image?.related).toBeUndefined()
      expect(star.body.data[0].criteria?.narrative).toBeTruthy()
      expect(star.body.data[0].creator).toEqual({ ...env.issuer, image: null })
      assertNoPrivateData(star.text)

      const one = await getJson(`/api/achievements/${env.achievement0.documentId}?populate=*`, token)
      expect(one.status).toBe(200)
      expect(one.body.data.id).toBe(env.achievement0.id)
      expect(one.body.data.image?.url).toBe('/uploads/insignia-compartida.png')
      expect(one.body.data.creator).toEqual({ ...env.issuer, image: null })
      assertNoPrivateData(one.text)

      const creador = await getJson(
        `/api/achievements?filters[id][$eq]=${env.achievement0.id}&fields[0]=id&populate[creator][fields][0]=id`,
        token,
      )
      expect(creador.status).toBe(200)
      expect(creador.body.data[0].creator).toEqual({ id: env.issuer.id, image: null })

      const img = await getJson(
        `/api/achievements?filters[id][$eq]=${env.achievement0.id}&fields[0]=id&populate[image][fields][0]=id`,
        token,
      )
      expect(img.status).toBe(200)
      expect(img.body.data[0].image?.id).toBe(env.sharedImageId)

      const avail = await getJson('/api/achievements?populate=*&filters[publishedAt][$notNull]=true', token)
      expect(avail.status).toBe(200)
      expect(avail.body.data.length).toBe(25)

      const search = await getJson('/api/achievements?_q=Logro&populate=*', token)
      expect(search.status).toBe(200)
      expect(search.body.data.length).toBeGreaterThan(0)

      const sdkPage = await getJson('/api/achievements?pagination[page]=2&pagination[pageSize]=10', token)
      expect(sdkPage.status).toBe(200)
      expect(sdkPage.body.data).toHaveLength(10)
      expect(sdkPage.body.meta.pagination.page).toBe(2)

      const ev = await getJson('/api/evidences?populate=*', token)
      expect({ who, status: ev.status }).toEqual({ who, status: 200 })
      expect(ev.body.data).toHaveLength(25)
      expect(ev.body.data[0].image?.url).toBe('/uploads/insignia-compartida.png')
      expect(ev.body.data[0].image?.related).toBeUndefined()
      assertNoPrivateData(ev.text, who === 'holder')

      const end = await getJson('/api/endorsements?populate=*', token)
      expect({ who, status: end.status }).toEqual({ who, status: 200 })
      expect(end.body.data).toHaveLength(25)
      expect(end.body.data[0].endorser).toEqual({ ...env.issuer, image: null })
      assertNoPrivateData(end.text)

      const endOne = await getJson(`/api/endorsements/${env.endorsement0.documentId}?populate[endorser][populate]=*`, token)
      expect(endOne.status).toBe(200)
      expect(endOne.body.data.endorser).toEqual({
        ...env.issuer,
        image: { url: '/uploads/insignia-compartida.png' },
      })
      assertNoPrivateData(endOne.text)
    }
  })

  it('treats NULL privacy flags as public in /achievements/:id/credentials and /evidences (H1)', async () => {
    // Evidence linked to a legacy credential with NULL publicLinkActive/publicRecipientName is public
    const nullEv = await getJson(`/api/evidences/${env.nullCredEvidence.documentId}?populate=*`)
    expect(nullEv.status).toBe(200)
    expect(nullEv.body.data.name).toBe('Evidencia Credencial NULL PQ')
    assertNoPrivateData(nullEv.text)

    // Private evidence (`publicLinkActive: false`) stays hidden from anonymous, visible to owner
    const anonPrivate = await getJson(`/api/evidences/${env.privateEvidence.documentId}?populate=*`)
    expect(anonPrivate.status).toBe(404)

    const ownerPrivate = await getJson(`/api/evidences/${env.privateEvidence.documentId}?populate=*`, env.tokens.holder)
    expect(ownerPrivate.status).toBe(200)
    expect(ownerPrivate.body.data.name).toBe('Evidencia Privada PQ')
    expect(ownerPrivate.body.data.image?.related).toBeUndefined()

    // Non-numeric or out-of-range (int32 overflow) ids on helper routes return clean 400, never 500 (H5, R5)
    for (const badUrl of [
      '/api/achievements/creator/not-a-number',
      `/api/achievements/${env.achievement0.documentId}/credentials`,
      '/api/achievements/creator/99999999999999999999',
      '/api/achievements/99999999999999999999/credentials',
      '/api/achievements/creator/2147483648',
      '/api/achievements/2147483648/credentials',
    ]) {
      const bad = await getJson(badUrl)
      expect({ badUrl, status: bad.status }).toEqual({ badUrl, status: 400 })
      expect(bad.text).not.toMatch(/22P02|22003|pg_strtoint|sqlite|syntax error/i)
    }
  })

  it('paginates /achievements/creator/:id (205 achievements) and /achievements/:id/credentials (63 public credentials incl. NULL) with deterministic order (H1, H2)', async () => {
    // 205 achievements across 5 pages (50+50+50+50+5), ordered by id:asc
    const seenAchIds: number[] = []
    let page = 1
    let pageCount = 1
    while (page <= pageCount) {
      const res = await getJson(
        `/api/achievements/creator/${env.issuer.id}?populate=*&pagination[page]=${page}&pagination[pageSize]=100`,
      )
      expect(res.status).toBe(200)
      expect(res.body.meta.pagination.page).toBe(page)
      expect(res.body.meta.pagination.pageSize).toBe(50)
      expect(res.body.meta.pagination.pageCount).toBe(5)
      expect(res.body.meta.pagination.total).toBe(205)
      assertNoPrivateData(res.text)
      seenAchIds.push(...res.body.data.map((a: any) => a.id))
      pageCount = res.body.meta.pagination.pageCount
      page += 1
    }
    expect(seenAchIds).toHaveLength(205)
    expect(new Set(seenAchIds).size).toBe(205)
    for (let i = 1; i < seenAchIds.length; i++) {
      expect(seenAchIds[i]).toBeGreaterThan(seenAchIds[i - 1])
    }

    // Paginating /api/achievements with sort=id:asc (as ApiClient.getAvailableBadges does)
    // yields all 205 achievements in strict id:asc order with zero duplicates or gaps (R1)
    const seenListIds: number[] = []
    for (let p = 1; p <= 5; p++) {
      const res = await getJson(
        `/api/achievements?populate=*&filters[publishedAt][$notNull]=true&sort=id:asc&pagination[page]=${p}&pagination[pageSize]=50`,
      )
      expect(res.status).toBe(200)
      expect(res.body.meta.pagination.total).toBe(205)
      seenListIds.push(...res.body.data.map((a: any) => a.id))
    }
    expect(seenListIds).toHaveLength(205)
    expect(new Set(seenListIds).size).toBe(205)
    for (let i = 1; i < seenListIds.length; i++) {
      expect(seenListIds[i]).toBeGreaterThan(seenListIds[i - 1])
    }

    // 63 public credentials (including both NULL rows, excluding the `false` row) across 2 pages (50+13)
    const seenCredIds: number[] = []
    const seenCredNames: string[] = []
    for (const p of [1, 2]) {
      const res = await getJson(
        `/api/achievements/${env.achievement0.id}/credentials?pagination[page]=${p}&pagination[pageSize]=100`,
      )
      expect(res.status).toBe(200)
      expect(res.body.meta.pagination.page).toBe(p)
      expect(res.body.meta.pagination.pageSize).toBe(50)
      expect(res.body.meta.pagination.pageCount).toBe(2)
      expect(res.body.meta.pagination.total).toBe(63)
      assertNoPrivateData(res.text)
      for (const c of res.body.data.credentials) {
        seenCredIds.push(c.id)
        seenCredNames.push(c.name)
      }
    }
    expect(seenCredIds).toHaveLength(63)
    expect(new Set(seenCredIds).size).toBe(63)
    for (let i = 1; i < seenCredIds.length; i++) {
      expect(seenCredIds[i]).toBeGreaterThan(seenCredIds[i - 1])
    }
    // Both legacy NULL credentials are present; the private `false` credential is excluded
    for (const nullName of env.nullCredNames) {
      expect(seenCredNames).toContain(nullName)
    }
    expect(seenCredNames).not.toContain('Credencial Privada PQ')
  })

  it('preserves Trama didSlug across public routes, populate, issuer profile, and org DID document', async () => {
    expect(env.issuer.didSlug).toBe('org-pq')

    const explicitDidSlug = await getJson(
      '/api/achievements?populate[creator][fields][0]=id&populate[creator][fields][1]=didSlug&pagination[pageSize]=5',
    )
    expect(explicitDidSlug.status).toBe(200)
    expect(explicitDidSlug.body.data.length).toBeGreaterThan(0)
    expect(explicitDidSlug.body.data[0].creator).toEqual({ id: env.issuer.id, didSlug: 'org-pq', image: null })
    assertNoPrivateData(explicitDidSlug.text)

    const endByDidSlug = await getJson('/api/endorsements?filters[endorser][didSlug][$eq]=org-pq&populate=*')
    expect(endByDidSlug.status).toBe(200)
    expect(endByDidSlug.body.data.length).toBeGreaterThan(0)
    expect(endByDidSlug.body.data[0].endorser?.didSlug).toBe('org-pq')
    assertNoPrivateData(endByDidSlug.text)

    const byCreator = await getJson(`/api/achievements/creator/${env.issuer.id}?pagination[page]=1&pagination[pageSize]=5`)
    expect(byCreator.status).toBe(200)
    expect(byCreator.body.data[0].creator?.didSlug).toBe('org-pq')
    assertNoPrivateData(byCreator.text)

    const withCreds = await getJson(`/api/achievements/${env.achievement0.id}/credentials?pagination[page]=1&pagination[pageSize]=5`)
    expect(withCreds.status).toBe(200)
    expect(withCreds.body.data.creator?.didSlug).toBe('org-pq')
    assertNoPrivateData(withCreds.text)

    const issuerProfile = await getJson(`/api/profiles/${env.issuer.id}/issuer`)
    expect(issuerProfile.status).toBe(200)
    expect(issuerProfile.body.didSlug).toBe('org-pq')
    expect(issuerProfile.text).not.toContain('SECRET_D_PQ')
    expect(issuerProfile.text).not.toContain('emisor-privado-pq@example.test')
    expect(issuerProfile.text).not.toMatch(/"email"|"telephone"|"owner"|"privateKey"/)

    const orgDidDoc = await getJson('/api/issuer/org/org-pq/did.json?populate[image][populate][related]=*')
    expect(orgDidDoc.status).toBe(200)
    expect(orgDidDoc.body.id).toContain(':org:org-pq')
    assertNoPrivateData(orgDidDoc.text)
  })
})
