import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  EXTERNAL_VERIFICATION_DISABLED, EXTERNAL_VERIFICATION_DISABLED_MESSAGE, externalVerificationEnabled,
  verifyForeignCredential, verifySignedDocument,
} from '../external-verification'
import { clearExternalDocumentCache } from '../external-verification/document-loader'
import * as safeFetchModule from '../external-verification/safe-fetch'
import { fixture } from '../../api/credential/services/__tests__/interop-fixture'
import openBadge from '../../api/credential/services/open-badge'
import verification from '../../api/credential/services/verification'

const vector = (name: string) => JSON.parse(readFileSync(join(__dirname, 'fixtures', 'ecdsa-sd-2023', name), 'utf8'))
const previous = process.env.EXTERNAL_VERIFICATION_ENABLED
const setSwitch = (value?: string) => {
  if (value === undefined) delete process.env.EXTERNAL_VERIFICATION_ENABLED
  else process.env.EXTERNAL_VERIFICATION_ENABLED = value
}
afterEach(() => { setSwitch(previous); clearExternalDocumentCache() })

const portal: any = { config: { get: () => 'https://portal.example' }, db: { query: () => ({}) } }
const stored = (vc: any) => ({ id: 7, credentialId: vc.id, name: vc.name, description: vc.description,
  issuanceDate: vc.validFrom, expirationDate: vc.validUntil, revoked: false,
  signedCredential: vc, proof: [vc.proof], issuer: { id: 9 } })

function spies() {
  return [jest.spyOn(global, 'fetch').mockRejectedValue(new Error('Network forbidden')),
    jest.spyOn(safeFetchModule, 'safeFetchJson').mockRejectedValue(new Error('Network forbidden'))]
}

describe('EXTERNAL_VERIFICATION_ENABLED', () => {
  test('is off unless explicitly turned on', () => {
    for (const value of [undefined, '', 'false', '0', 'no', 'off', 'tru', 'enabled']) {
      expect(externalVerificationEnabled({ EXTERNAL_VERIFICATION_ENABLED: value } as any)).toBe(false)
    }
    for (const value of ['true', 'TRUE', ' 1 ', 'yes', 'on']) {
      expect(externalVerificationEnabled({ EXTERNAL_VERIFICATION_ENABLED: value } as any)).toBe(true)
    }
  })
})

describe('switch off (the default): other issuers\' credentials are not verified and nothing is fetched', () => {
  const disabled = { verified: false, code: EXTERNAL_VERIFICATION_DISABLED, error: EXTERNAL_VERIFICATION_DISABLED_MESSAGE }

  test.each([undefined, 'false'])('verifyForeignCredential answers with the stable code (%s)', async value => {
    setSwitch(value)
    const [net, safe] = spies()
    try {
      const result = await verifyForeignCredential(portal, vector('ob3-did-key-disclosed.json'))
      expect(result).toMatchObject({ ...disabled, proof: null })
      expect(result.checks).toEqual([{ check: 'proof', result: 'skipped', message: EXTERNAL_VERIFICATION_DISABLED_MESSAGE }])
      expect(net).not.toHaveBeenCalled()
      expect(safe).not.toHaveBeenCalled()
    } finally { net.mockRestore(); safe.mockRestore() }
  })

  test('a did:web credential of another issuer makes no remote read', async () => {
    setSwitch(undefined)
    const [net, safe] = spies()
    try {
      const result = await verifyForeignCredential(portal, vector('ob3-did-web-derived.json'))
      expect(result).toMatchObject(disabled)
      expect(net).not.toHaveBeenCalled()
      expect(safe).not.toHaveBeenCalled()
    } finally { net.mockRestore(); safe.mockRestore() }
  })

  test('POST /credentials/validate: a clear answer, not an error and not verified', async () => {
    setSwitch(undefined)
    const [net, safe] = spies()
    try {
      const result: any = await openBadge({ strapi: portal }).validateExternalCredential(vector('ob3-did-key-disclosed.json'))
      expect(result).toMatchObject({ ...disabled, proof: null })
      expect(result.credential).toBeDefined()
      expect(net).not.toHaveBeenCalled()
      expect(safe).not.toHaveBeenCalled()
    } finally { net.mockRestore(); safe.mockRestore() }
  })

  test('POST /credentials/validate: JWS, unsupported or missing proofs of another issuer make no remote read either', async () => {
    setSwitch(undefined)
    const [net, safe] = spies()
    try {
      const base = vector('ob3-did-web-derived.json')
      const proofs = [
        { type: 'Ed25519Signature2020', jws: 'a.b.c', proofPurpose: 'assertionMethod', verificationMethod: `${base.issuer.id || base.issuer}#key-1` },
        { type: 'Ed25519Signature2020', verificationMethod: 'did:web:badges.other-issuer.example#k' },
        undefined,
      ]
      for (const proof of proofs) {
        const result: any = await openBadge({ strapi: portal }).validateExternalCredential({ ...base, proof })
        expect(result).toMatchObject(disabled)
      }
      expect(net).not.toHaveBeenCalled()
      expect(safe).not.toHaveBeenCalled()
    } finally { net.mockRestore(); safe.mockRestore() }
  })

  test('import: refuses with the same reason and stores nothing', async () => {
    setSwitch(undefined)
    const query = jest.fn(() => ({ findOne: async () => null, create: jest.fn() }))
    const strapi: any = { config: { get: () => 'https://portal.example' }, db: { query } }
    const [net, safe] = spies()
    try {
      await expect(openBadge({ strapi }).importCredential(vector('ob3-did-key-disclosed.json')))
        .rejects.toThrow(EXTERNAL_VERIFICATION_DISABLED_MESSAGE)
      expect(net).not.toHaveBeenCalled()
      expect(safe).not.toHaveBeenCalled()
    } finally { net.mockRestore(); safe.mockRestore() }
  })

  test('a stored credential of another issuer: unverified with the code, no network', async () => {
    setSwitch(undefined)
    ;(global as any).strapi = { config: { get: () => 'https://portal.example' },
      service: () => ({ serializeCredential: async () => ({}) }) }
    const [net, safe] = spies()
    try {
      const result: any = await verification.processCredentialResult(stored(vector('ob3-did-key-disclosed.json')) as any)
      expect(result).toMatchObject(disabled)
      expect(result.checks).toEqual([{ check: 'proof', result: 'skipped', message: EXTERNAL_VERIFICATION_DISABLED_MESSAGE }])
      expect(net).not.toHaveBeenCalled()
      expect(safe).not.toHaveBeenCalled()
    } finally { net.mockRestore(); safe.mockRestore() }
  })

  test('verifySignedDocument of another issuer is invalid with the reason', async () => {
    setSwitch(undefined)
    const [net, safe] = spies()
    try {
      expect(await verifySignedDocument(portal, vector('ob3-did-key-disclosed.json')))
        .toEqual({ valid: false, message: EXTERNAL_VERIFICATION_DISABLED_MESSAGE })
      expect(net).not.toHaveBeenCalled()
    } finally { net.mockRestore(); safe.mockRestore() }
  })
})

describe('own credentials verify the same with the switch off or on', () => {
  test.each([undefined, 'true'])('validate and stored verification (%s)', async value => {
    setSwitch(value)
    const { vc, service, record } = await fixture()
    const net = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('Network forbidden'))
    try {
      const result: any = await service.validateExternalCredential(vc)
      expect(result.verified).toBe(true)
      expect(result.proof).toBeUndefined()
      expect(result.code).toBeUndefined()
      expect(net).not.toHaveBeenCalled()
      const own: any = await verification.processCredentialResult(record)
      expect(own.verified).toBe(true)
      expect(own.code).toBeUndefined()
    } finally { net.mockRestore() }
  })
})

describe('switch on: verifier-core runs as before', () => {
  test('a foreign credential is verified', async () => {
    setSwitch('true')
    const result = await verifyForeignCredential(portal, vector('ob3-did-key-disclosed.json'))
    expect(result).toMatchObject({ verified: true, proof: 'DataIntegrityProof/ecdsa-sd-2023' })
    expect(result.code).toBeUndefined()
  })
})
