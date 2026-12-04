import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { clearExternalDocumentCache } from '../external-verification/document-loader'
import { isLocalIssuerDid, resolveLocalDid } from '../external-verification/local-issuer'
import { isLocalDid } from '../issuer-did'
import { fixture } from '../../api/credential/services/__tests__/interop-fixture'
import openBadge from '../../api/credential/services/open-badge'
import verification from '../../api/credential/services/verification'

// Trama specifics (decisión 0005): organizations sign with their own
// did:web:<host>:org:<slug>, so "local" means isLocalDid, not "is the platform DID".
const vector = (name: string) => JSON.parse(readFileSync(join(__dirname, 'fixtures', 'ecdsa-sd-2023', name), 'utf8'))
const HOST = 'issuer.example.test'
const PLATFORM = `did:web:${HOST}`

beforeEach(() => clearExternalDocumentCache())

describe('local issuer DIDs in Trama', () => {
  const strapi: any = { config: { get: () => `https://${HOST}` } }

  test.each([
    PLATFORM, `${PLATFORM}#key-1`, `${PLATFORM}:org:acme`, `${PLATFORM}:org:acme#key-7`,
  ])('%s is local', did => {
    expect(isLocalIssuerDid(strapi, did)).toBe(true)
    expect(isLocalIssuerDid(strapi, did)).toBe(isLocalDid(strapi, did))
  })

  test.each([
    `did:web:${HOST}.evil.example`, `did:web:${HOST}.evil.example:org:acme`, 'did:web:other.example:org:acme',
    'did:web:other.example', 'did:key:zDnaepBuvsQ8cpsWrVKw8fbpGpvPeNSjVPTWoq6cRqaYzBKVP', '', undefined, null, 42,
  ])('%s is not local', did => {
    expect(isLocalIssuerDid(strapi, did)).toBe(false)
  })

  test('an organization DID document is answered from the database, never from the network', async () => {
    const queries: Record<string, any> = {
      'api::profile.profile': { findOne: jest.fn(async () => ({ id: 9 })) },
      'api::issuer-key.issuer-key': { findMany: jest.fn(async () => []) },
    }
    const db = { query: (name: string) => queries[name] }
    const fetcher = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('Network forbidden'))
    try {
      const doc = await resolveLocalDid({ ...strapi, db }, `${PLATFORM}:org:acme#key-1`)
      expect(doc).toMatchObject({ id: `${PLATFORM}:org:acme` })
      expect(queries['api::profile.profile'].findOne).toHaveBeenCalledWith(expect.objectContaining({ where: { didSlug: 'acme' } }))
      expect(await resolveLocalDid({ ...strapi, db }, 'did:web:other.example:org:acme')).toBeNull()
      expect(fetcher).not.toHaveBeenCalled()
    } finally { fetcher.mockRestore() }
  })
})

describe('credentials of a local organization take the local path', () => {
  async function orgCredential() {
    const ctx = await fixture()
    ctx.record.issuer.didSlug = 'acme'
    const query = ctx.strapi.db.query
    ctx.strapi.db.query = (name: string) => name === 'api::profile.profile'
      ? { findOne: async () => ({ id: 3, didSlug: 'acme' }) } : query(name)
    ctx.record.signedCredential = undefined // the fixture already signed with the platform DID
    const vc = await ctx.services['api::credential.open-badge'].serializeCredential(1, true)
    ctx.record.signedCredential = vc
    ctx.record.proof = [vc.proof]
    return { ...ctx, vc }
  }

  test('serializeCredential signs with the organization DID', async () => {
    const { vc } = await orgCredential()
    expect(vc.issuer.id).toBe(`${PLATFORM}:org:acme`)
    expect(isLocalIssuerDid({ config: { get: () => `https://${HOST}` } }, vc.issuer.id)).toBe(true)
  })

  test('validateExternalCredential verifies it locally, without network and without verifier-core', async () => {
    const { vc, service } = await orgCredential()
    const fetcher = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('Network forbidden'))
    try {
      const result = await service.validateExternalCredential(vc)
      expect(result.verified).toBe(true)
      expect(result.proof).toBeUndefined() // verifier-core results carry `proof`; the local path does not
      expect(fetcher).not.toHaveBeenCalled()
    } finally { fetcher.mockRestore() }
  })

  test('a local organization credential cannot be imported as a foreign one', async () => {
    const { vc, service } = await orgCredential()
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(service.importCredential(vc)).rejects.toThrow(/local issuer/)
    } finally { quiet.mockRestore() }
  })
})

describe('credentials of other issuers take the external path', () => {
  const previous = process.env.EXTERNAL_VERIFICATION_ENABLED
  afterEach(() => {
    if (previous === undefined) delete process.env.EXTERNAL_VERIFICATION_ENABLED
    else process.env.EXTERNAL_VERIFICATION_ENABLED = previous
  })

  test('with the instance switch off (default) a foreign credential is not verified and nothing is fetched', async () => {
    delete process.env.EXTERNAL_VERIFICATION_ENABLED
    const strapi: any = { config: { get: () => `https://${HOST}` }, db: { query: () => ({}) } }
    const fetcher = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('Network forbidden'))
    try {
      const result: any = await openBadge({ strapi }).validateExternalCredential(vector('ob3-did-key-derived.json'))
      expect(result).toMatchObject({ verified: false, code: 'external_verification_disabled' })
      expect(fetcher).not.toHaveBeenCalled()
    } finally { fetcher.mockRestore() }
  })

  test('ecdsa-sd-2023 from a foreign did:key is verified by verifier-core', async () => {
    process.env.EXTERNAL_VERIFICATION_ENABLED = 'true'
    const strapi: any = { config: { get: () => `https://${HOST}` }, db: { query: () => ({}) } }
    const result = await openBadge({ strapi }).validateExternalCredential(vector('ob3-did-key-derived.json'))
    expect(result).toMatchObject({ verified: true, proof: 'DataIntegrityProof/ecdsa-sd-2023' })
  })

  test('a foreign did:web ecdsa-sd-2023 credential is not local', () => {
    const credential = vector('ob3-did-web-derived.json')
    expect(isLocalIssuerDid({ config: { get: () => `https://${HOST}` } }, credential.issuer?.id || credential.issuer)).toBe(false)
  })

  test('a foreign credential that borrows our organization DID is not accepted as local through a lookalike host', () => {
    const lookalike = { ...vector('ob3-did-key-derived.json'), issuer: { id: `did:web:${HOST}.evil.example:org:acme` } }
    expect(isLocalIssuerDid({ config: { get: () => `https://${HOST}` } }, lookalike.issuer.id)).toBe(false)
  })
})
