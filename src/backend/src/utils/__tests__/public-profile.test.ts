import { narrowCreatorPopulate, publicAchievement } from '../public-profile'
import { achievementPublicQueryPolicy, preparePublicQuery } from '../public-query'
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

describe('documents and queries', () => {
  it('shows a document issuer and creator with display fields only', () => {
    const embedded = { id: 'https://e.example.test/i', type: ['Profile'], name: 'Emisor', email: 'importado@example.test', telephone: '1', image: { id: 'https://e.example.test/l.png', type: 'Image', caption: 'x' } }
    const out: any = publicVerification({
      verified: true,
      credential: { issuer: embedded, credentialSubject: { achievement: { name: 'Logro', creator: embedded } } },
      rawCredential: { publicLinkActive: true },
    })
    expect(JSON.stringify(out)).not.toContain('importado@example.test')
    expect(out.credential.issuer).toEqual({ id: embedded.id, type: ['Profile'], name: 'Emisor', image: { id: embedded.image.id, type: 'Image' } })
    expect(out.credential.credentialSubject.achievement.creator.name).toBe('Emisor')
    const listed: any = publicVerification({ credential: { credentialSubject: { achievement: [{ name: 'A', creator: [embedded] }] } }, rawCredential: { publicLinkActive: true } })
    expect(JSON.stringify(listed)).not.toContain('importado@example.test')
    expect(listed.credential.credentialSubject.achievement[0].creator[0].name).toBe('Emisor')
    const subjects: any = publicVerification({ credential: { credentialSubject: [{ achievement: [{ creator: [embedded] }] }] }, rawCredential: { publicLinkActive: true } })
    expect(JSON.stringify(subjects)).not.toContain('importado@example.test')
    const expanded: any = publicVerification({ credential: { credentialSubject: [{ id: 'mailto:sujeto@example.test', achievement: { 'https://purl.imsglobal.org/spec/vc/ob/vocab.html#creator': embedded } }] }, rawCredential: { publicLinkActive: true } })
    expect(JSON.stringify(expanded)).not.toMatch(/importado@|sujeto@/)
    expect(publicVerification({ credential: { issuer: 'did:web:x' }, rawCredential: { publicLinkActive: true } })!.credential.issuer).toBe('did:web:x')
  })

  it('accepts creator filters on public fields only', () => {
    const policy = achievementPublicQueryPolicy()
    expect(preparePublicQuery({ filters: { creator: { id: 3 } } }, policy).ok).toBe(true)
    expect(preparePublicQuery({ filters: { name: 'x' }, populate: { creator: { populate: 'image' } } }, policy).ok).toBe(true)
    expect(preparePublicQuery({ filters: { creator: { email: { $startsWith: 'a' } } } }, policy).ok).toBe(false)
    expect(preparePublicQuery({ filters: { $or: [{ creator: { owner: { email: 'a' } } }] } }, policy).ok).toBe(false)
    expect(preparePublicQuery({ sort: 'creator.email:asc' }, policy).ok).toBe(false)
    expect(preparePublicQuery({ sort: { creator: { email: 'asc' } } }, policy).ok).toBe(false)
    expect(preparePublicQuery({ sort: ['name:asc', 'creator.name:desc'] }, policy).ok).toBe(true)
    expect(preparePublicQuery({ sort: { creator: { name: 'asc' } } }, policy).ok).toBe(true)
    expect(preparePublicQuery({ populate: { creator: { filters: { email: 'a' } } } }, policy).ok).toBe(false)
  })

  it('narrows creator populate options to public fields and image url only', () => {
    expect(narrowCreatorPopulate({ populate: { creator: { fields: ['id'] } } }))
      .toEqual({ populate: { creator: { fields: ['id'] } } })
    expect(narrowCreatorPopulate({ populate: { creator: { fields: ['email', 'telephone'], populate: ['owner', 'publicKey'] } } }))
      .toEqual({ populate: { creator: { fields: ['id'] } } })
    expect(narrowCreatorPopulate({ populate: { creator: { populate: '*' } } }))
      .toEqual({ populate: { creator: { populate: { image: { fields: ['url'] } } } } })
    expect(narrowCreatorPopulate({ populate: { creator: { populate: { image: { populate: 'createdBy' }, owner: true } } } }))
      .toEqual({ populate: { creator: { populate: { image: { fields: ['url'] } } } } })
    expect(narrowCreatorPopulate({ populate: ['image', 'creator.owner', 'creator.image'] }))
      .toEqual({ populate: ['image', 'creator', 'creator.image'] })
    expect(narrowCreatorPopulate({ populate: { creator: 'false', image: true } }))
      .toEqual({ populate: { image: true } })
  })
})
