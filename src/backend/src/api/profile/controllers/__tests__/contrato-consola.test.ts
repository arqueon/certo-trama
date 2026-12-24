/**
 * Contrato que usa una consola externa de emisión (consola-credenciales, paso 5 de F1).
 * Si alguien cambia estas respuestas, la consola deja de comprobar el perfil
 * y el creador del logro antes de emitir: que el cambio se note aquí.
 */
jest.mock('@strapi/strapi', () => ({
  factories: { createCoreController: (_uid: string, build: any) => build },
}))

import controllerFactory from '../profile'
import { publicAchievement } from '../../../../utils/public-profile'
import { achievementPublicQueryPolicy, preparePublicQuery } from '../../../../utils/public-query'

const perfil = {
  id: 7, name: 'Organización A', email: 'correo@example.test', url: 'https://a.example.test',
  did: 'did:web:host.example.test:org:org-a', didSlug: 'org-a', profileType: 'Issuer',
  owner: { id: 3, email: 'duenio@example.test' }, publicKey: [],
}

describe('contrato con la consola: GET /api/profiles/:id/issuer', () => {
  it('devuelve didSlug como cadena y nunca el correo', async () => {
    const strapi: any = {
      entityService: { findOne: jest.fn(async () => perfil) },
      db: { query: () => ({ count: async () => 1 }) },
    }
    const ctx: any = { params: { id: '7' }, notFound: jest.fn() }
    const out: any = await (controllerFactory as any)({ strapi }).getIssuer(ctx)
    expect(out.id).toBe(7)
    expect(out.didSlug).toBe('org-a')
    expect(JSON.stringify(out)).not.toMatch(/correo@example|duenio@example|"email"/)
  })
})

describe('contrato con la consola: populate[creator] en los logros', () => {
  // Lo que Strapi entiende de
  // /api/achievements?filters[id][$eq]=5&fields[0]=id&populate[creator][fields][0]=id
  const query = { filters: { id: { $eq: '5' } }, fields: ['id'], populate: { creator: { fields: ['id'] } } }

  it('la consulta de la consola es aceptada con sesión de servicio', () => {
    expect(preparePublicQuery(query, achievementPublicQueryPolicy()).ok).toBe(true)
  })

  it('el creador llega con su id numérico, y sin correo ni propietario', () => {
    const fila = { id: 5, creator: { id: 7, email: 'correo@example.test', owner: { id: 3 } } }
    const out: any = publicAchievement(fila)
    expect(out.id).toBe(5)
    expect(out.creator.id).toBe(7)
    expect(JSON.stringify(out)).not.toMatch(/correo@example|owner/)
  })

  it('el creador con didSlug conserva ese campo', () => {
    expect((publicAchievement({ id: 5, creator: perfil }) as any).creator.didSlug).toBe('org-a')
  })
})

describe('contrato con la consola: DID por organización (decisión 0005)', () => {
  // La consola espera did:web:<host>:org:<didSlug> en el issuer firmado.
  const { profileDid, isLocalDid } = jest.requireActual('../../../../utils/issuer-did')
  const strapi: any = { config: { get: () => 'https://host.example.test' } }

  it('el didSlug del perfil determina la DID del issuer y es una DID local', () => {
    const previous = process.env.ISSUER_DID_WEB_HOST
    process.env.ISSUER_DID_WEB_HOST = 'host.example.test'
    try {
      expect(profileDid(strapi, { didSlug: perfil.didSlug })).toBe('did:web:host.example.test:org:org-a')
      expect(isLocalDid(strapi, 'did:web:host.example.test:org:org-a#key-1')).toBe(true)
      expect(profileDid(strapi, { didSlug: null })).toBe('did:web:host.example.test')
    } finally {
      if (previous === undefined) delete process.env.ISSUER_DID_WEB_HOST
      else process.env.ISSUER_DID_WEB_HOST = previous
    }
  })
})
