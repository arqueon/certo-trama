import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { assertStatusList, clearExternalDocumentCache, externalDocumentLoader, MAX_REMOTE_READS } from '../external-verification/document-loader'
import { verifyExternalCredential, isEcdsaSdBaseProof } from '../external-verification/verify'
import { issuerDidDocument } from '../issuer-did'
import { fixture } from '../../api/credential/services/__tests__/interop-fixture'
import openBadge from '../../api/credential/services/open-badge'
import verification from '../../api/credential/services/verification'
import * as safeFetchModule from '../external-verification/safe-fetch'

const vector = (name: string) => JSON.parse(readFileSync(join(__dirname, 'fixtures', 'ecdsa-sd-2023', name), 'utf8'))
const W3C_CONTEXTS = { 'https://w3id.org/citizenship/v4rc1': vector('citizenship-v4rc1-context.json') }
const check = (result: any, id: string) => result.checks.find((entry: any) => entry.check === id)
const offline = jest.fn(async (url: string) => { throw new Error(`unexpected fetch ${url}`) })

// These tests cover the verification itself: the instance switch is on.
// external-verification-switch.test.ts covers it off, the default.
const previousSwitch = process.env.EXTERNAL_VERIFICATION_ENABLED
beforeAll(() => { process.env.EXTERNAL_VERIFICATION_ENABLED = 'true' })
afterAll(() => {
  if (previousSwitch === undefined) delete process.env.EXTERNAL_VERIFICATION_ENABLED
  else process.env.EXTERNAL_VERIFICATION_ENABLED = previousSwitch
})
beforeEach(() => { clearExternalDocumentCache(); offline.mockClear() })

describe('ecdsa-sd-2023 (selective disclosure) through verifier-core', () => {
  test('a derived Open Badges credential from a did:key issuer verifies without any network', async () => {
    const result = await verifyExternalCredential(vector('ob3-did-key-derived.json'), { fetchJson: offline })
    expect(result).toMatchObject({ verified: true, proof: 'DataIntegrityProof/ecdsa-sd-2023',
      issuer: 'did:key:zDnaepBuvsQ8cpsWrVKw8fbpGpvPeNSjVPTWoq6cRqaYzBKVP' })
    expect(result.checks.map((entry: any) => [entry.check, entry.result])).toEqual([
      ['format', 'success'], ['proof', 'success'], ['issuer', 'success'],
      ['valid_from', 'success'], ['expiration', 'success'], ['not_revoked', 'skipped'],
    ])
    expect(offline).not.toHaveBeenCalled()
  // First test of the file: it pays the cold load of the ecdsa-sd-2023 modules
  // (~1.7 s with an empty Jest cache here, several times that on a slow CI
  // runner), so it needs more than Jest's default 5 s. The others run warm.
  }, 30_000)

  test('a derivation that discloses an optional claim also verifies', async () => {
    const credential = vector('ob3-did-key-disclosed.json')
    expect(credential.credentialSubject.identifier).toHaveLength(1)
    expect((await verifyExternalCredential(credential, { fetchJson: offline })).verified).toBe(true)
  })

  test('a did:web issuer with a P-256 Multikey is resolved through the (injected) safe fetcher', async () => {
    const did = vector('ob3-did-web-did.json')
    const fetchJson = jest.fn(async (url: string) => {
      if (url === 'https://badges.other-issuer.example/.well-known/did.json') return did
      throw new Error(`unexpected fetch ${url}`)
    })
    const result = await verifyExternalCredential(vector('ob3-did-web-derived.json'), { fetchJson })
    expect(result.verified).toBe(true)
    expect(new Set(fetchJson.mock.calls.map(([url]) => url))).toEqual(new Set(['https://badges.other-issuer.example/.well-known/did.json']))
  })

  test('a did:web document that does not authorize the key for assertions is rejected', async () => {
    const did = { ...vector('ob3-did-web-did.json'), assertionMethod: [] }
    const result = await verifyExternalCredential(vector('ob3-did-web-derived.json'), { fetchJson: async () => did })
    expect(result.verified).toBe(false)
    expect(check(result, 'proof').result).toBe('error')
  })

  test('a did:web document for another DID is rejected', async () => {
    const did = { ...vector('ob3-did-web-did.json'), id: 'did:web:attacker.example' }
    const result = await verifyExternalCredential(vector('ob3-did-web-derived.json'), { fetchJson: async () => did })
    expect(result.verified).toBe(false)
  })

  test('base proofs (ours and the W3C vector) are the holder\'s copy and are not accepted', async () => {
    for (const name of ['ob3-did-key-base.json', 'w3c-employ-base.json']) {
      const credential = vector(name)
      expect(isEcdsaSdBaseProof(credential.proof)).toBe(true)
      const result = await verifyExternalCredential(credential, { fetchJson: offline, extraContexts: W3C_CONTEXTS })
      expect(result.verified).toBe(false)
      expect(check(result, 'proof').message).toMatch(/base proof.*derived/)
    }
  })

  test('W3C vc-di-ecdsa derived vector: the signature is valid, but its issuer does not control the key', async () => {
    const credential = vector('w3c-employ-derived.json')
    // The published vector is signed by zDnaepBuvs... while its issuer is
    // zDnaegE6...: cryptographically sound, and still not the issuer's.
    const { DataIntegrityProof } = await import('@digitalcredentials/data-integrity')
    const { createVerifyCryptosuite } = await import('@digitalbazaar/ecdsa-sd-2023-cryptosuite')
    const { default: jsigs } = await import('@digitalcredentials/jsonld-signatures') as any
    const documentLoader = await externalDocumentLoader({ fetchJson: offline, extraContexts: W3C_CONTEXTS })
    const raw = await jsigs.verify(structuredClone(credential), {
      suite: new DataIntegrityProof({ cryptosuite: createVerifyCryptosuite() }),
      purpose: new jsigs.purposes.AssertionProofPurpose(), documentLoader,
    })
    expect(raw.verified).toBe(true)

    const result = await verifyExternalCredential(credential, { fetchJson: offline, extraContexts: W3C_CONTEXTS })
    expect(result.verified).toBe(false)
    expect(check(result, 'issuer')).toMatchObject({ result: 'error', message: expect.stringMatching(/not the controller/) })
  })

  test.each([
    ['a disclosed value is changed', (vc: any) => { vc.credentialSubject.identifier[0].identityHash = 'someone-else@example.test' }],
    ['a disclosed claim is removed', (vc: any) => { delete vc.credentialSubject.identifier }],
    ['an undisclosed claim is added', (vc: any) => { vc.credentialSubject.name = 'Added later' }],
    ['a mandatory claim is changed', (vc: any) => { vc.credentialSubject.achievement.name = 'Another achievement' }],
    ['the issuer is replaced', (vc: any) => { vc.issuer.id = 'did:key:zDnaegE6RR3atJtHKwTRTWHsJ3kNHqFwv7n9YjTgmU7TyfU76' }],
    ['the signature bytes are altered', (vc: any) => {
      const value = vc.proof.proofValue
      vc.proof.proofValue = value.slice(0, 20) + (value[20] === 'A' ? 'B' : 'A') + value.slice(21)
    }],
    ['the validity dates are extended', (vc: any) => { vc.validUntil = '2099-01-01T00:00:00Z' }],
  ])('rejects a derived credential when %s', async (_label, tamper) => {
    const credential = vector('ob3-did-key-disclosed.json')
    tamper(credential)
    const result = await verifyExternalCredential(credential, { fetchJson: offline })
    expect(result.verified).toBe(false)
    expect(result.error).toEqual(expect.any(String))
  })

  test('validity period: not yet valid and expired, with the reason', async () => {
    const early = await verifyExternalCredential(vector('ob3-did-key-derived.json'),
      { fetchJson: offline, now: new Date('2025-06-01T00:00:00Z') })
    expect(early.verified).toBe(false)
    expect(check(early, 'valid_from')).toMatchObject({ result: 'error', message: 'The credential is not valid yet' })
    const late = await verifyExternalCredential(vector('ob3-did-key-derived.json'),
      { fetchJson: offline, now: new Date('2037-01-01T00:00:00Z') })
    expect(late.verified).toBe(false)
    expect(check(late, 'expiration')).toMatchObject({ result: 'error', message: 'The credential has expired' })
  })
})

describe('closed document loader', () => {
  test('an unknown JSON-LD context is an error, not a download', async () => {
    const credential = vector('ob3-did-key-derived.json')
    credential['@context'] = [...credential['@context'], 'https://contexts.example.net/extra.jsonld']
    const result = await verifyExternalCredential(credential, { fetchJson: offline })
    expect(result.verified).toBe(false)
    expect(offline).not.toHaveBeenCalled()
  })

  test('only the credential\'s own status lists may be read remotely', async () => {
    const loader = await externalDocumentLoader({ fetchJson: offline, remoteDocuments: ['https://status.example.net/1'] })
    await expect(loader('https://www.w3.org/ns/credentials/v2')).resolves.toMatchObject({ document: expect.any(Object) })
    await expect(loader('https://purl.imsglobal.org/spec/ob/v3p0/context-3.0.3.json')).resolves.toBeDefined()
    await expect(loader('https://169.254.169.254/latest/meta-data/')).rejects.toThrow('closed list')
    await expect(loader('https://status.example.net/1')).rejects.toThrow('unexpected fetch')
    expect(offline.mock.calls.map(([url]) => url)).toEqual(['https://status.example.net/1'])
  })

  test('without an injected fetcher, did:web goes through the SSRF filter', async () => {
    const loader = await externalDocumentLoader()
    await expect(loader('did:web:127.0.0.1')).rejects.toMatchObject({
      message: expect.stringContaining('The address is not public'), cause: { code: 'blocked_url' } })
    await expect(loader('did:web:localhost')).rejects.toMatchObject({
      message: expect.stringContaining('The host name is not public'), cause: { code: 'blocked_url' } })
  })

  test('the instance\'s own DID is answered locally', async () => {
    const own = { id: 'did:web:portal.example', verificationMethod: [], assertionMethod: [] }
    const loader = await externalDocumentLoader({ fetchJson: offline, resolveLocalDid: async did => did === own.id ? own : null })
    expect((await loader('did:web:portal.example')).document).toEqual(own)
    expect(offline).not.toHaveBeenCalled()
  })
})

describe('eddsa-rdfc-2022 and Bitstring status through the external path', () => {
  async function external() {
    const { vc, strapi, services, status } = await fixture()
    const did = await issuerDidDocument(strapi)
    const list = await services['api::revocation-list.revocation-list'].serializeCredential(status)
    const served = new Map<string, any>([['https://issuer.example.test/.well-known/did.json', did], [list.id, list]])
    const fetchJson = jest.fn(async (url: string) => {
      if (!served.has(url)) throw new Error(`unexpected fetch ${url}`)
      return served.get(url)
    })
    return { vc, list, fetchJson, status, services, served, did }
  }

  test('a valid credential reports signature, issuer, dates and revocation', async () => {
    const { vc, fetchJson } = await external()
    const result = await verifyExternalCredential(vc, { fetchJson })
    expect(result).toMatchObject({ verified: true, proof: 'DataIntegrityProof/eddsa-rdfc-2022' })
    expect(check(result, 'not_revoked').result).toBe('success')
  })

  test('a revoked credential is rejected with the reason', async () => {
    const { vc, fetchJson, status, services, served } = await external()
    const { decodeList } = await import('@digitalbazaar/vc-bitstring-status-list')
    const bits = await decodeList({ encodedList: status.encodedList })
    bits.setStatus(0, true)
    status.encodedList = await bits.encode()
    const list = await services['api::revocation-list.revocation-list'].serializeCredential(status)
    served.set(list.id, list)
    const result = await verifyExternalCredential(vc, { fetchJson })
    expect(result.verified).toBe(false)
    expect(check(result, 'not_revoked')).toEqual({ check: 'not_revoked', result: 'error', reason: 'revoked', message: 'The issuer has revoked the credential' })
    expect(check(result, 'proof').result).toBe('success')
  })

  test('a tampered status list or a tampered credential is rejected', async () => {
    const { vc, list, fetchJson, served } = await external()
    served.set(list.id, { ...list, credentialSubject: { ...list.credentialSubject, encodedList: `${list.credentialSubject.encodedList}x` } })
    expect((await verifyExternalCredential(vc, { fetchJson })).verified).toBe(false)
    served.set(list.id, list)
    const changed = { ...structuredClone(vc), name: 'Altered credential' }
    const result = await verifyExternalCredential(changed, { fetchJson })
    expect(result.verified).toBe(false)
    expect(check(result, 'proof').result).toBe('error')
  })
})

describe('portal endpoints use the external path only for other issuers', () => {
  test('validateExternalCredential: ecdsa-sd-2023 from another issuer is verified by verifier-core', async () => {
    const strapi: any = { config: { get: () => 'https://portal.example' }, db: { query: () => ({}) } }
    const service = openBadge({ strapi })
    const result = await service.validateExternalCredential(vector('ob3-did-key-disclosed.json'))
    expect(result).toMatchObject({ verified: true, proof: 'DataIntegrityProof/ecdsa-sd-2023' })
    expect(result.checks.map((entry: any) => entry.check)).toEqual(['format', 'proof', 'issuer', 'valid_from', 'expiration', 'not_revoked'])
    const base = await service.validateExternalCredential(vector('ob3-did-key-base.json'))
    expect(base.verified).toBe(false)
    expect(base.error).toMatch(/base proof/)
  })

  test('validateExternalCredential: the instance\'s own credentials keep the local path (no network)', async () => {
    const { vc, service } = await fixture()
    const fetcher = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('Network forbidden'))
    try {
      const result = await service.validateExternalCredential(vc)
      expect(result.verified).toBe(true)
      expect(result.proof).toBeUndefined()
      expect(fetcher).not.toHaveBeenCalled()
    } finally { fetcher.mockRestore() }
  })

  test('JWS proofs: a verification method on a private or http URL is never requested', async () => {
    const strapi: any = { config: { get: () => 'https://portal.example' }, db: { query: () => ({}) } }
    const service = openBadge({ strapi })
    const fetcher = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('Network forbidden'))
    try {
      for (const verificationMethod of ['http://169.254.169.254/latest/meta-data/iam', 'https://10.0.0.8/keys/1', 'https://localhost/keys/1']) {
        const issuer = `${new URL(verificationMethod).origin}/issuer`
        const result = await service.verifyExternalProof({ issuer, proof: { type: 'Ed25519Signature2020', jws: 'a.b.c', verificationMethod } })
        expect(result.valid).toBe(false)
      }
      expect(fetcher).not.toHaveBeenCalled()
    } finally { fetcher.mockRestore() }
  })
})

describe('strict profile: what is checked is what was signed', () => {
  // Same RDF, different JSON: the signature would still verify, while the
  // JSON-reading checks would miss the status or the expiry.
  test.each([
    ['a status type written as an array', (vc: any) => {
      vc.credentialStatus = { id: 'https://status.example.net/1#3', type: ['BitstringStatusListEntry'],
        statusPurpose: 'revocation', statusListIndex: '3', statusListCredential: 'https://status.example.net/1' }
    }],
    ['an inline context aliasing validUntil', (vc: any) => {
      vc['@context'] = [...vc['@context'], { expires: 'https://www.w3.org/2018/credentials#validUntil' }]
    }],
    ['a JSON-LD keyword inside the document', (vc: any) => { vc.credentialSubject['@type'] = 'AchievementSubject' }],
    ['a nested context', (vc: any) => { vc.credentialSubject['@context'] = { x: 'https://example.net/x' } }],
    ['an unsupported status type', (vc: any) => {
      vc.credentialStatus = { type: 'StatusList2021Entry', statusPurpose: 'revocation', statusListIndex: '1',
        statusListCredential: 'https://status.example.net/1' }
    }],
    ['two proofs', (vc: any) => { vc.proof = [vc.proof, vc.proof] }],
    ['an expanded property IRI', (vc: any) => { vc['https://www.w3.org/2018/credentials#validUntil'] = '2027-01-01T00:00:00Z' }],
    ['a status list that is not https', (vc: any) => {
      vc.credentialStatus = { type: 'BitstringStatusListEntry', statusPurpose: 'revocation', statusListIndex: '1',
        statusListCredential: 'did:web:status.example.net' }
    }],
  ])('refuses %s before verifying', async (_label, change) => {
    const credential = vector('ob3-did-key-disclosed.json')
    change(credential)
    const result = await verifyExternalCredential(credential, { fetchJson: offline })
    expect(result.verified).toBe(false)
    expect(check(result, 'format').result).toBe('error')
    expect(result.checks.map((entry: any) => entry.check)).toEqual(['format', 'proof', 'issuer', 'valid_from', 'expiration', 'not_revoked'])
    expect(offline).not.toHaveBeenCalled()
  })

  test('status lists: identifier must match and decompression is bounded', () => {
    const list = (encodedList: string, id = 'https://status.example.net/1') => ({ id, credentialSubject: { encodedList } })
    const small = `u${gzipSync(Buffer.alloc(16 * 1024)).toString('base64url')}`
    expect(() => assertStatusList('https://status.example.net/1', list(small))).not.toThrow()
    expect(() => assertStatusList('https://status.example.net/1', list(small, 'https://status.example.net/2'))).toThrow('identify')
    expect(() => assertStatusList('https://status.example.net/1', { credentialSubject: { encodedList: small } })).toThrow('identify')
    // ~1 KB on the wire, 64 MiB once inflated.
    const bomb = `u${gzipSync(Buffer.alloc(64 * 1024 * 1024)).toString('base64url')}`
    expect(bomb.length).toBeLessThan(200 * 1024)
    expect(() => assertStatusList('https://status.example.net/1', list(bomb))).toThrow('acceptable size')
  })

  test('one verification can trigger only a bounded number of remote reads', async () => {
    const fetchJson = jest.fn(async (url: string) => ({ id: `did:web:${new URL(url).hostname}` }))
    const loader = await externalDocumentLoader({ fetchJson })
    for (let i = 0; i < MAX_REMOTE_READS; i++) await loader(`did:web:host${i}.example.net`)
    await expect(loader('did:web:one-more.example.net')).rejects.toThrow('Too many remote documents')
    expect(fetchJson).toHaveBeenCalledTimes(MAX_REMOTE_READS)
    // Reading a document again in the same verification is free.
    await expect(loader('did:web:host0.example.net')).resolves.toBeDefined()
    expect(fetchJson).toHaveBeenCalledTimes(MAX_REMOTE_READS)
  })
})

describe('legacy JWS: the key must be the issuer\'s', () => {
  test.each([
    ['an HTTPS key on another origin', 'https://issuer.example.com/issuer', 'https://keys.attacker.example/k'],
    ['a DID key of another DID', 'did:web:issuer.example.com', 'did:web:attacker.example#key-1'],
    ['a local profile key claimed by an outside issuer', 'https://issuer.example.com/issuer', 'https://portal.example/api/profiles/1/keys/2'],
    ['another local profile\'s key', 'https://portal.example/api/profiles/2/issuer', 'https://portal.example/api/profiles/1/keys/2'],
  ])('rejects %s without fetching it', async (_label, issuer, verificationMethod) => {
    const strapi: any = { config: { get: () => 'https://portal.example' }, db: { query: () => ({ findOne: jest.fn() }) } }
    const service = openBadge({ strapi })
    const fetcher = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('Network forbidden'))
    try {
      const result = await service.verifyExternalProof({ issuer, proof: { type: 'Ed25519Signature2020', jws: 'a.b.c', verificationMethod } })
      expect(result).toEqual({ valid: false, message: 'The verification method does not belong to the credential issuer' })
      expect(fetcher).not.toHaveBeenCalled()
    } finally { fetcher.mockRestore() }
  })
})

describe('stored (imported) credentials of other issuers', () => {
  function stored(vc: any) {
    return { id: 7, credentialId: vc.id, name: vc.name, description: vc.description,
      issuanceDate: vc.validFrom, expirationDate: vc.validUntil, revoked: false,
      signedCredential: vc, proof: [vc.proof], issuer: { id: 9 } }
  }
  beforeEach(() => {
    ;(global as any).strapi = { config: { get: () => 'https://portal.example' },
      service: () => ({ serializeCredential: async () => ({}) }) }
  })

  test('are verified once by verifier-core and keep its checks', async () => {
    const result = await verification.processCredentialResult(stored(vector('ob3-did-key-disclosed.json')) as any)
    expect(result.verified).toBe(true)
    expect(result.checks.map((entry: any) => entry.check)).toEqual(['format', 'proof', 'issuer', 'valid_from', 'expiration', 'not_revoked'])
  })

  test('a stored status-bearing credential: one read of each remote document, status reported', async () => {
    const { record, strapi: issuing, services, status } = await fixture()
    const did = await issuerDidDocument(issuing)
    const list = await services['api::revocation-list.revocation-list'].serializeCredential(status)
    ;(global as any).strapi = { config: { get: () => 'https://portal.example' },
      service: () => ({ serializeCredential: async () => ({}) }) }
    record.statusList = null
    record.statusListIndex = null
    const read = jest.spyOn(safeFetchModule, 'safeFetchJson').mockImplementation(async (url: string) =>
      ({ url, body: url.endsWith('/.well-known/did.json') ? did : list }))
    try {
      const result = await verification.processCredentialResult(record)
      expect(result.verified).toBe(true)
      expect(check(result, 'not_revoked').result).toBe('success')
      expect(read.mock.calls.map(([url]) => url).sort()).toEqual([
        'https://issuer.example.test/.well-known/did.json', list.id].sort())
    } finally { read.mockRestore() }
  })

  test('a stored row that no longer matches the signed document fails', async () => {
    const record: any = stored(vector('ob3-did-key-disclosed.json'))
    record.name = 'Edited after import'
    const result = await verification.processCredentialResult(record)
    expect(result.verified).toBe(false)
    expect(check(result, 'proof').message).toMatch(/does not match/)
  })
})
