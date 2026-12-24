import fs from 'node:fs'
import path from 'node:path'
import {
  PUBLIC_DEFAULT_PAGE_SIZE,
  PUBLIC_MAX_PAGE_SIZE,
  PUBLIC_MEDIA_FIELDS,
  achievementPublicQueryPolicy,
  endorsementPublicQueryPolicy,
  evidencePublicQueryPolicy,
  parsePublicPagination,
  preparePublicQuery,
} from '../public-query'
import { PROFILE_FIELDS } from '../public-profile'

const basePolicy = () => achievementPublicQueryPolicy()
const tramaStrapi = {
  contentType: () => ({ attributes: { name: {}, url: {}, description: {}, did: {}, didSlug: {} } }),
}

describe('preparePublicQuery — achievements', () => {
  it('accepts empty query and consumer queries without altering semantics', () => {
    expect(preparePublicQuery({}, basePolicy())).toEqual({ ok: true, query: {} })

    // consola comprobarCreador
    expect(
      preparePublicQuery(
        { filters: { id: { $eq: '5' } }, fields: ['id'], populate: { creator: { fields: ['id'] } } },
        basePolicy(),
      ),
    ).toEqual({
      ok: true,
      query: {
        filters: { id: { $eq: '5' } },
        fields: ['id'],
        populate: { creator: { fields: ['id'] } },
      },
    })

    // consola imagenDeAchievement
    expect(
      preparePublicQuery(
        { filters: { id: { $eq: '5' } }, fields: ['id'], populate: { image: { fields: ['id'] } } },
        basePolicy(),
      ),
    ).toEqual({
      ok: true,
      query: {
        filters: { id: { $eq: '5' } },
        fields: ['id'],
        populate: { image: { fields: ['id'] } },
      },
    })

    // frontend getAvailableBadges + searchBadges + MCP status=published
    const frontend = preparePublicQuery(
      {
        populate: '*',
        filters: { publishedAt: { $notNull: 'true' } },
        _q: 'arquitectura',
        status: 'published',
      },
      basePolicy(),
    )
    expect(frontend.ok).toBe(true)
    expect(frontend.query?.populate).toEqual({
      image: true,
      criteria: true,
      alignment: true,
      skills: true,
      creator: { fields: ['id', 'name', 'url', 'description', 'did'] },
    })
  })

  it('ignores locale, publicationState, and unknown top-level keys without 400 or forwarding (H3)', () => {
    const res = preparePublicQuery(
      {
        locale: 'es',
        publicationState: 'live',
        _: '1734990000',
        unknownParam: 'ignored',
        fields: ['id'],
      },
      basePolicy(),
    )
    expect(res).toEqual({ ok: true, query: { fields: ['id'] } })
  })

  it('keeps validated filters on single-item routes instead of silently discarding them (H3)', () => {
    const singleOk = preparePublicQuery(
      { populate: '*', pagination: { pageSize: '100' }, filters: { name: { $eq: 'zzz' } } },
      basePolicy(),
      { single: true },
    )
    expect(singleOk.ok).toBe(true)
    expect(singleOk.query?.pagination).toBeUndefined()
    expect(singleOk.query?.filters).toEqual({ name: { $eq: 'zzz' } })

    const singleBadFilter = preparePublicQuery(
      { filters: { creator: { email: { $eq: 'a@b.c' } } } },
      basePolicy(),
      { single: true },
    )
    expect(singleBadFilter.ok).toBe(false)
  })

  it('includes didSlug automatically when profile schema declares it (certo-trama)', () => {
    const res = preparePublicQuery({ populate: '*' }, achievementPublicQueryPolicy(tramaStrapi))
    expect(res.ok).toBe(true)
    expect(res.query?.populate.creator.fields).toContain('didSlug')

    expect(
      preparePublicQuery(
        { filters: { creator: { didSlug: { $eq: 'org-a' } } } },
        achievementPublicQueryPolicy(tramaStrapi),
      ).ok,
    ).toBe(true)

    expect(
      preparePublicQuery({ filters: { creator: { didSlug: { $eq: 'org-a' } } } }, basePolicy()).ok,
    ).toBe(false)
  })

  it('rejects populate=deep, polymorphic on, media nesting, array dot-paths, and private relations', () => {
    const blocked: Array<[string, Record<string, any>]> = [
      ['populate=deep', { populate: 'deep' }],
      ['populate=deep,5', { populate: 'deep,5' }],
      ['populate[image][populate][related][populate]=*', { populate: { image: { populate: { related: { populate: '*' } } } } }],
      ['populate[image][populate]=*', { populate: { image: { populate: '*' } } }],
      ['populate[image]=*', { populate: { image: '*' } }],
      ['populate[image][populate][folder]=*', { populate: { image: { populate: { folder: '*' } } } }],
      ['populate[0]=image.related', { populate: ['image.related'] }],
      ['populate=image,image.related', { populate: 'image,image.related' }],
      ['populate[25]=image.related (qs sparse object)', { populate: { '25': 'image.related' } }],
      ['polymorphic on under image.related', { populate: { image: { populate: { related: { on: { 'api::achievement.achievement': { populate: '*' } } } } } } }],
      ['polymorphic on at top level', { populate: { on: { 'api::achievement.achievement': '*' } } }],
      ['polymorphic on under creator', { populate: { creator: { on: { 'api::profile.profile': '*' } } } }],
      ['creator.image.related dot path', { populate: ['creator.image.related'] }],
      ['creator.image nested populate', { populate: { creator: { populate: { image: { populate: { related: '*' } } } } } }],
      ['creator.image wildcard', { populate: { creator: { populate: { image: '*' } } } }],
      ['creator.createdAchievements nested populate', { populate: { creator: { populate: { createdAchievements: { populate: '*' } } } } }],
      ['populate[credentials]=true', { populate: { credentials: 'true' } }],
      ['populate[criteria][populate]=*', { populate: { criteria: { populate: '*' } } }],
      ['populate[image][filters]', { populate: { image: { filters: { id: { $gt: 0 } } } } }],
      ['populate[creator][filters]', { populate: { creator: { filters: { email: { $eq: 'a@b.c' } } } } }],
      ['populate[creator][sort]', { populate: { creator: { sort: 'email:asc' } } }],
      ['populate[image][fields][0]=related', { populate: { image: { fields: ['related'] } } }],
      ['populate[image][fields][0]=folderPath', { populate: { image: { fields: ['folderPath'] } } }],
    ]

    for (const [label, query] of blocked) {
      const res = preparePublicQuery(query, basePolicy())
      expect({ label, ok: res.ok }).toEqual({ label, ok: false })
    }
  })

  it('preserves PR #52 narrowing for direct creator sub-fields and level-2 creator populates', () => {
    expect(
      preparePublicQuery(
        { populate: { creator: { fields: ['email', 'telephone'], populate: ['owner', 'publicKey'] } } },
        basePolicy(),
      ),
    ).toEqual({
      ok: true,
      query: { populate: { creator: { fields: ['id'] } } },
    })

    expect(
      preparePublicQuery({ populate: { creator: { populate: '*' } } }, basePolicy()),
    ).toEqual({
      ok: true,
      query: {
        populate: {
          creator: {
            fields: ['id', 'name', 'url', 'description', 'did'],
            populate: { image: { fields: ['url'] } },
          },
        },
      },
    })

    expect(
      preparePublicQuery({ populate: ['creator.owner', 'creator.publicKey'] }, basePolicy()),
    ).toEqual({
      ok: true,
      query: {
        populate: {
          creator: { fields: ['id', 'name', 'url', 'description', 'did'] },
        },
      },
    })
  })

  it('validates fields, filters (excluding JSON tags), and sort on relations (H5)', () => {
    // Allowed
    expect(preparePublicQuery({ fields: ['id', 'name', 'tags'] }, basePolicy()).ok).toBe(true)
    expect(preparePublicQuery({ filters: { creator: { name: { $containsi: 'org' } } } }, basePolicy()).ok).toBe(true)
    expect(preparePublicQuery({ filters: { $or: [{ id: { $eq: 1 } }, { name: { $eq: 'A' } }] } }, basePolicy()).ok).toBe(true)
    expect(preparePublicQuery({ sort: 'creator.name:asc' }, basePolicy()).ok).toBe(true)
    expect(preparePublicQuery({ sort: { creator: { name: 'desc' } } }, basePolicy()).ok).toBe(true)

    // Blocked (including JSON `tags` filter/sort which would 500 on PostgreSQL)
    expect(preparePublicQuery({ filters: { tags: { $contains: 'pq' } } }, basePolicy()).ok).toBe(false)
    expect(preparePublicQuery({ sort: 'tags:asc' }, basePolicy()).ok).toBe(false)
    expect(preparePublicQuery({ fields: ['metadata0023'] }, basePolicy()).ok).toBe(false)
    expect(preparePublicQuery({ fields: ['credentials'] }, basePolicy()).ok).toBe(false)
    expect(preparePublicQuery({ filters: { image: { related: { id: { $gt: 0 } } } } }, basePolicy()).ok).toBe(false)
    expect(preparePublicQuery({ filters: { image: { name: { $eq: 'x' } } } }, basePolicy()).ok).toBe(false)
    expect(preparePublicQuery({ filters: { creator: { email: { $eq: 'x@y.z' } } } }, basePolicy()).ok).toBe(false)
    expect(preparePublicQuery({ filters: { creator: { owner: { email: { $eq: 'x@y.z' } } } } }, basePolicy()).ok).toBe(false)
    expect(preparePublicQuery({ filters: { credentials: { id: { $gt: 0 } } } }, basePolicy()).ok).toBe(false)
    expect(preparePublicQuery({ sort: 'image.name:asc' }, basePolicy()).ok).toBe(false)
    expect(preparePublicQuery({ sort: { image: { name: 'asc' } } }, basePolicy()).ok).toBe(false)
    expect(preparePublicQuery({ sort: 'creator.email:asc' }, basePolicy()).ok).toBe(false)
    expect(preparePublicQuery({ sort: { creator: { email: 'asc' } } }, basePolicy()).ok).toBe(false)
    expect(preparePublicQuery({ sort: 'creator.image.url:asc' }, basePolicy()).ok).toBe(false)
  })

  it('clamps pageSize and limit to PUBLIC_MAX_PAGE_SIZE and rejects invalid/negative pagination', () => {
    expect(parsePublicPagination({ page: '2', pageSize: '100' })).toEqual({
      ok: true,
      pagination: { page: 2, pageSize: PUBLIC_MAX_PAGE_SIZE },
    })

    expect(parsePublicPagination({ start: '0', limit: '500' })).toEqual({
      ok: true,
      pagination: { start: 0, limit: PUBLIC_MAX_PAGE_SIZE },
    })

    expect(parsePublicPagination({ start: '10' })).toEqual({
      ok: true,
      pagination: { start: 10, limit: PUBLIC_DEFAULT_PAGE_SIZE },
    })

    for (const pagination of [
      { limit: '-1' },
      { limit: '0' },
      { pageSize: '0' },
      { pageSize: '-5' },
      { page: '0' },
      { start: '-1' },
      { pageSize: 'abc' },
      { pageSize: ['10', '100'] },
      { unknown: '1' },
    ]) {
      expect(parsePublicPagination(pagination).ok).toBe(false)
    }
  })
})

describe('preparePublicQuery — evidences and endorsements', () => {
  it('enforces evidence allowlist (image only, no credential, no image.related)', () => {
    expect(preparePublicQuery({ populate: '*' }, evidencePublicQueryPolicy())).toEqual({
      ok: true,
      query: { populate: { image: true } },
    })
    expect(
      preparePublicQuery({ populate: { image: { populate: { related: { populate: '*' } } } } }, evidencePublicQueryPolicy()).ok,
    ).toBe(false)
    expect(preparePublicQuery({ populate: { credential: 'true' } }, evidencePublicQueryPolicy()).ok).toBe(false)
    expect(preparePublicQuery({ filters: { credential: { id: { $gt: 0 } } } }, evidencePublicQueryPolicy()).ok).toBe(false)
    expect(preparePublicQuery({ sort: 'image.name:asc' }, evidencePublicQueryPolicy()).ok).toBe(false)
  })

  it('enforces endorsement allowlist (proof + public endorser only, JSON fields excluded from filters)', () => {
    expect(preparePublicQuery({ populate: '*' }, endorsementPublicQueryPolicy())).toEqual({
      ok: true,
      query: {
        populate: {
          proof: true,
          endorser: { fields: ['id', 'name', 'url', 'description', 'did'] },
        },
      },
    })
    expect(preparePublicQuery({ filters: { type: { $contains: 'Endorsement' } } }, endorsementPublicQueryPolicy()).ok).toBe(false)
    expect(preparePublicQuery({ filters: { claim: { $contains: 'x' } } }, endorsementPublicQueryPolicy()).ok).toBe(false)
    expect(
      preparePublicQuery(
        { populate: { endorser: { populate: { image: { populate: { related: { populate: '*' } } } } } } },
        endorsementPublicQueryPolicy(),
      ).ok,
    ).toBe(false)
    expect(
      preparePublicQuery(
        { populate: { endorser: { populate: { createdAchievements: { populate: '*' } } } } },
        endorsementPublicQueryPolicy(),
      ).ok,
    ).toBe(false)
    expect(preparePublicQuery({ filters: { endorser: { email: { $contains: '@' } } } }, endorsementPublicQueryPolicy()).ok).toBe(false)
    expect(preparePublicQuery({ sort: 'endorser.email:asc' }, endorsementPublicQueryPolicy()).ok).toBe(false)
  })
})

describe('schema parity with public query allowlists (H4, R6)', () => {
  // Bidirectional parity + privacy check:
  // 1) Every schema attribute must be explicitly allowed OR excluded (catches new fields).
  // 2) Every non-system field in the allowlist/excluded lists must still exist in the
  //    schema (catches deleted/renamed fields).
  // 3) No field allowed in the public policy may have `private: true` in the schema
  //    (catches fields flipped to private).
  const srcRoot = path.resolve(__dirname, '../..')
  const SYSTEM_FIELDS = new Set(['id', 'documentId', 'createdAt', 'updatedAt', 'publishedAt'])
  const readSchemaAttrs = (relPath: string): Record<string, any> =>
    JSON.parse(fs.readFileSync(path.join(srcRoot, relPath), 'utf8')).attributes || {}

  function assertModelParity(
    model: string,
    attrs: Record<string, any>,
    publicFields: readonly string[],
    excludedFields: readonly string[],
    optionalPublic: readonly string[] = [],
  ) {
    const schemaNames = Object.keys(attrs)
    const optionalSet = new Set(optionalPublic)
    const publicSet = new Set(publicFields)
    const excludedSet = new Set(excludedFields)
    const accounted = new Set([...publicFields, ...excludedFields])

    // Forward: every schema attribute is classified
    for (const attr of schemaNames) {
      expect({ model, attr, accounted: accounted.has(attr) }).toEqual({
        model,
        attr,
        accounted: true,
      })
    }

    // Reverse: every listed field (except Strapi system fields and optional instance fields) exists in schema
    for (const field of [...publicFields, ...excludedFields]) {
      if (SYSTEM_FIELDS.has(field) || optionalSet.has(field)) continue
      expect({ model, field, existsInSchema: Object.prototype.hasOwnProperty.call(attrs, field) }).toEqual({
        model,
        field,
        existsInSchema: true,
      })
    }

    // Privacy: no public field is marked `private: true` in schema, and public/excluded never overlap
    for (const field of publicFields) {
      expect({ model, field, inExcluded: excludedSet.has(field) }).toEqual({
        model,
        field,
        inExcluded: false,
      })
      if (Object.prototype.hasOwnProperty.call(attrs, field)) {
        expect({ model, field, isPrivate: Boolean(attrs[field]?.private) }).toEqual({
          model,
          field,
          isPrivate: false,
        })
      }
    }

    // Every excluded field that is absent from schema would have failed above; ensure publicSet isn't empty
    expect(publicSet.size).toBeGreaterThan(0)
  }

  it('enforces bidirectional parity and non-private checks on achievement, evidence, endorsement, and badge components', () => {
    const achPolicy = achievementPublicQueryPolicy()
    assertModelParity(
      'achievement',
      readSchemaAttrs('api/achievement/content-types/achievement/schema.json'),
      [...achPolicy.scalarFields, ...Object.keys(achPolicy.populate)],
      ['credentials', 'metadata0023'],
    )

    const evPolicy = evidencePublicQueryPolicy()
    assertModelParity(
      'evidence',
      readSchemaAttrs('api/evidence/content-types/evidence/schema.json'),
      [...evPolicy.scalarFields, ...Object.keys(evPolicy.populate)],
      ['credential'],
    )

    const endPolicy = endorsementPublicQueryPolicy()
    assertModelParity(
      'endorsement',
      readSchemaAttrs('api/endorsement/content-types/endorsement/schema.json'),
      [...endPolicy.scalarFields, ...Object.keys(endPolicy.populate)],
      [],
    )

    // Badge components (bidirectional + non-private)
    assertModelParity('badge.criteria', readSchemaAttrs('components/badge/criteria.json'), achPolicy.populate.criteria.fields, [])
    assertModelParity('badge.alignment', readSchemaAttrs('components/badge/alignment.json'), achPolicy.populate.alignment.fields, [])
    assertModelParity('badge.skill', readSchemaAttrs('components/badge/skill.json'), achPolicy.populate.skills.fields, [])
    assertModelParity('badge.proof', readSchemaAttrs('components/badge/proof.json'), endPolicy.populate.proof.fields, [])
  })

  it('enforces bidirectional parity and non-private checks on profile and plugin::upload.file', () => {
    const profileExcluded = [
      'email',
      'telephone',
      'image', // exposed selectively via creator/endorser.populate.image.url
      'publicKey',
      'profileType',
      'owner',
      'createdAchievements',
      'issuedCredentials',
      'receivedCredentials',
      'revocationLists',
    ]
    // `didSlug` exists on certo-trama and is optional on base certo.
    assertModelParity(
      'profile',
      readSchemaAttrs('api/profile/content-types/profile/schema.json'),
      PROFILE_FIELDS,
      profileExcluded,
      ['didSlug'],
    )

    const uploadFile = require(path.resolve(srcRoot, '../node_modules/@strapi/upload/dist/server/content-types/file.js'))
    assertModelParity(
      'plugin::upload.file',
      uploadFile.schema.attributes,
      PUBLIC_MEDIA_FIELDS,
      ['related', 'folder', 'folderPath'],
    )
  })
})
