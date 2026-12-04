jest.mock('@strapi/strapi', () => ({
  factories: { createCoreController: (_uid: string, build: any) => build },
}))

import controllerFactory from '../profile'

const jwk = { kty: 'OKP', crv: 'Ed25519', x: 'public-x', d: 'PRIVATE-d' }

const row = {
  id: 7,
  documentId: 'doc-7',
  name: 'Emisor de ejemplo',
  email: 'correo@example.test',
  telephone: '+00 000',
  url: 'https://emisor.example.test',
  description: 'Emisor ficticio',
  did: 'did:web:emisor.example.test',
  didSlug: 'emisor-ejemplo',
  profileType: 'Issuer',
  createdAt: '2026-01-01T00:00:00Z',
  internalNote: 'campo futuro',
  owner: { id: 3, email: 'duenio@example.test', password: 'hash' },
  issuedCredentials: [{ id: 1 }],
  revocationLists: [{ id: 1 }],
  image: { id: 9, url: '/uploads/logo.png', provider_metadata: { secret: 'x' }, createdBy: { email: 'admin@example.test' } },
  publicKey: [{ id: 11, identifier: 'k1', type: 'Ed25519VerificationKey2020', controller: 'c', publicKeyJwk: jwk, privateKey: 'PRIVATE' }],
}

function setup(profile: any, signingKeys = 0, publicKeyJwk: any = jwk) {
  const strapi: any = {
    entityService: { findOne: jest.fn(async () => profile) },
    config: { get: (_key: string, fallback: string) => fallback },
    db: { query: () => ({ count: async () => signingKeys, findOne: async () => ({ id: 11, publicKeyJwk, status: 'active', privateKeyEncrypted: 'SECRET' }) }) },
  }
  const ctx: any = { params: { id: '7', keyId: '11' }, request: { header: { host: 'h' } }, notFound: jest.fn(() => 'not-found') }
  return { controller: (controllerFactory as any)({ strapi }), ctx }
}

describe('public profile routes', () => {
  it('returns only the allowlisted issuer fields', async () => {
    const { controller, ctx } = setup(row)
    expect(await controller.getIssuer(ctx)).toEqual({
      id: 7,
      name: 'Emisor de ejemplo',
      url: 'https://emisor.example.test',
      description: 'Emisor ficticio',
      did: 'did:web:emisor.example.test',
      didSlug: 'emisor-ejemplo',
      image: { url: '/uploads/logo.png' },
      publicKey: [{
        identifier: 'k1',
        type: 'Ed25519VerificationKey2020',
        controller: 'c',
        publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: 'public-x' },
      }],
    })
  })

  it('omits didSlug where the instance has no such field', async () => {
    const { didSlug, ...plain } = row
    const { controller, ctx } = setup(plain)
    expect(await controller.getIssuer(ctx)).not.toHaveProperty('didSlug')
  })

  it.each([
    ['a missing profile', null],
    ['a holder profile', { ...row, profileType: 'Recipient', publicKey: [] }],
    ['a holder profile with a key component without material', { ...row, profileType: 'Recipient', publicKey: [{ identifier: 'k', type: 't', controller: 'c' }] }],
    ['a holder profile with a JWK that has no key value', { ...row, profileType: 'Recipient', publicKey: [{ publicKeyJwk: { kty: 'OKP' } }] }],
    ['a holder profile with a truncated multibase', { ...row, profileType: 'Recipient', publicKey: [{ publicKeyMultibase: 'z6Mk' }] }],
  ])('answers not found for %s', async (_label, profile) => {
    const { controller, ctx } = setup(profile)
    expect(await controller.getIssuer(ctx)).toBe('not-found')
  })

  it.each([
    ['a mirrored key', row.publicKey, 0],
    ['only an issuer-key row', [], 1],
  ])('keeps a profile with %s resolvable', async (_label, publicKey, signingKeys) => {
    const { controller, ctx } = setup({ ...row, profileType: 'Recipient', publicKey }, signingKeys)
    expect(await controller.getIssuer(ctx)).toHaveProperty('id', 7)
  })

  it('does not give an ownerless holder a signing key', async () => {
    const rotateKeyPair = jest.fn()
    const strapi: any = {
      entityService: { findOne: async () => ({ id: 7, profileType: 'Recipient', owner: null }) },
      service: (uid: string) => uid.endsWith('multi-tenancy') ? { userOwnsProfile: async () => true } : { rotateKeyPair },
    }
    const ctx: any = { state: { user: { id: 3 } }, params: { id: '7' }, request: {}, forbidden: () => 'forbidden' }
    expect(await (controllerFactory as any)({ strapi }).rotateSigningKey(ctx)).toBe('forbidden')
    expect(rotateKeyPair).not.toHaveBeenCalled()
  })

  it('drops values nested under an allowed key member', async () => {
    const { controller, ctx } = setup(row, 0, { kty: 'OKP', x: { d: 'PRIVATE' }, key_ops: [{ d: 'PRIVATE' }] })
    expect((await controller.getPublicKeyById(ctx)).publicKeyJwk).toEqual({ kty: 'OKP' })
  })

  it('keeps the wrapped shape of migrated keys, without private members', async () => {
    const { controller, ctx } = setup(row, 0, { jwk: [jwk], internal: 'SECRET' })
    expect((await controller.getPublicKeyById(ctx)).publicKeyJwk)
      .toEqual({ jwk: [{ kty: 'OKP', crv: 'Ed25519', x: 'public-x' }] })
  })

  it.each([
    [`z6Mk${'a'.repeat(44)}`, true], [`MCowBQYDK2Vw${'A'.repeat(48)}`, true], [`zrv2${'a'.repeat(44)}`, false], [`MC4CAQAwBQYD${'A'.repeat(48)}`, false],
  ])('publishes publicKeyMultibase %s only if it is public', async (publicKeyMultibase, published) => {
    const { controller, ctx } = setup({ ...row, publicKey: [{ identifier: 'k', publicKeyMultibase }] })
    expect((await controller.getIssuer(ctx)).publicKey[0].publicKeyMultibase).toBe(published ? publicKeyMultibase : undefined)
  })

  it.each(['getPublicKeyById', 'getJWKS'])('%s never returns private key members', async handler => {
    const { controller, ctx } = setup(row)
    const body = JSON.stringify(await controller[handler](ctx))
    expect(body).toContain('public-x')
    expect(body).not.toMatch(/PRIVATE|SECRET|correo@/)
  })
})
