import { publicAchievement } from '../public-profile'
import { publicVerification } from '../../api/credential/services/holder-access'

const issuer = {
  id: 7, name: 'Emisor de ejemplo', email: 'correo@example.test', telephone: '+00 000',
  url: 'https://emisor.example.test', did: 'did:web:emisor.example.test', profileType: 'Issuer',
  owner: { id: 3, email: 'duenio@example.test', password: 'hash' },
  image: { id: 9, url: '/uploads/logo.png', createdBy: { email: 'admin@example.test' } },
  publicKey: [{ identifier: 'k1', type: 'Ed25519VerificationKey2020', publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: 'pub', d: 'PRIVATE' }, privateKey: 'PRIVATE' }],
}

describe('public projections of the issuer', () => {
  it('shows an achievement creator as a public profile', () => {
    const out: any = publicAchievement({ id: 1, name: 'Logro', creator: issuer })
    expect(out.creator).toEqual({
      id: 7, name: 'Emisor de ejemplo', url: 'https://emisor.example.test',
      did: 'did:web:emisor.example.test', image: { url: '/uploads/logo.png' },
    })
    expect(out.name).toBe('Logro')
  })

  it('leaves an unpopulated creator as it came', () => {
    expect(publicAchievement({ id: 1 } as any)).toEqual({ id: 1 })
    expect(publicAchievement({ id: 1, creator: null } as any)).toEqual({ id: 1, creator: null })
    expect(publicAchievement({ id: 1, creator: 7 } as any)).toEqual({ id: 1, creator: 7 })
  })

  it('verification output carries no email or private key material for the issuer or creator', () => {
    const result = {
      verified: true,
      credential: { issuer: { id: 'x', name: 'Emisor de ejemplo' } },
      rawCredential: { publicLinkActive: true, recipient: { name: 'T', email: 't@example.test' }, issuer, achievement: { name: 'Logro', creator: issuer } },
    }
    const out: any = publicVerification(result)
    const text = JSON.stringify(out)
    for (const secret of ['correo@example.test', 'duenio@example.test', 'PRIVATE', 'hash', 'admin@example.test', 't@example.test', 'telephone']) {
      expect(text).not.toContain(secret)
    }
    expect(out.verified).toBe(true)
    expect(out.rawCredential.issuer.name).toBe('Emisor de ejemplo')
    expect(out.rawCredential.issuer.publicKey[0].publicKeyJwk).toEqual({ kty: 'OKP', crv: 'Ed25519', x: 'pub' })
    expect(out.rawCredential.achievement.creator.name).toBe('Emisor de ejemplo')
  })
})
