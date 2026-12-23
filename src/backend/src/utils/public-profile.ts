/**
 * Public projection of a profile, for the unauthenticated routes.
 *
 * Allowlists only: a field added to the profile schema (or to a key row)
 * stays private until it is named here.
 */

/** Public JWK members. Private ones (d, p, q, dp, dq, qi, k) are never copied. */
const JWK_MEMBERS = ['kty', 'crv', 'x', 'y', 'n', 'e', 'kid', 'alg', 'use', 'key_ops', 'ext']
const KEY_FIELDS = ['identifier', 'type', 'controller', 'expirationDate', 'revoked']
// Public multikey prefixes (Ed25519, X25519, P-256, secp256k1), plus the base64
// SPKI that migrated rows hold in this field. A secret key matches none.
const PUBLIC_MULTIBASE = /^(z6Mk|z6LS|zDn|zQ3s|MCowBQYDK2Vw)[A-Za-z0-9+/=]{40,}$/
// didSlug only exists on instances that give each issuer its own did:web.
const PROFILE_FIELDS = ['id', 'name', 'url', 'description', 'did', 'didSlug']

/** A named member is not enough: a malformed row could nest anything under it. */
function isPlain(value: any): boolean {
  if (Array.isArray(value)) return value.every(item => typeof item === 'string')
  return value === null || value instanceof Date || ['string', 'number', 'boolean'].includes(typeof value)
}

function pick(source: Record<string, any>, names: string[]) {
  return Object.fromEntries(names.filter(name => source[name] !== undefined && isPlain(source[name]))
    .map(name => [name, source[name]]))
}

export function publicJwk(jwk: any): Record<string, any> | undefined {
  if (!jwk || typeof jwk !== 'object') return undefined
  // Migrated rows wrap their keys as { jwk: [...] }; verification.ts still reads that shape.
  return {
    ...pick(jwk, JWK_MEMBERS),
    ...(Array.isArray(jwk.jwk) ? { jwk: jwk.jwk.map((entry: any) => publicJwk(entry)).filter(Boolean) } : {}),
  }
}

function publicKeyMaterial(key: any) {
  const jwk = publicJwk(key.publicKeyJwk)
  return {
    ...(jwk && Object.keys(jwk).length ? { publicKeyJwk: jwk } : {}),
    ...(typeof key.publicKeyMultibase === 'string' && PUBLIC_MULTIBASE.test(key.publicKeyMultibase)
      ? { publicKeyMultibase: key.publicKeyMultibase } : {}),
  }
}

/** A component with only metadata is not evidence that a profile ever signed. */
export function hasPublicKey(profile: any): boolean {
  const hasValue = (jwk: any): boolean => !!(jwk?.x || jwk?.n || jwk?.jwk?.some(hasValue))
  return !!profile.publicKey?.some((key: any) => {
    const material = publicKeyMaterial(key)
    return hasValue(material.publicKeyJwk) || !!material.publicKeyMultibase
  })
}

/** The profile as another object's issuer or creator: public identity, no keys. */
export function publicProfileRef(profile: Record<string, any>) {
  return {
    ...pick(profile, PROFILE_FIELDS),
    image: profile.image?.url ? { url: profile.image.url } : null,
  }
}

export function publicIssuerProfile(profile: Record<string, any>) {
  return {
    ...publicProfileRef(profile),
    publicKey: (profile.publicKey || []).map((key: any) => ({
      ...pick(key, KEY_FIELDS),
      ...publicKeyMaterial(key),
    })),
  }
}

/** Public view of an achievement: its creator is shown as a public profile. */
export function publicAchievement<T extends Record<string, any>>(achievement: T): T {
  if (!achievement || typeof achievement !== 'object' || !('creator' in achievement)) return achievement
  const { creator } = achievement
  return { ...achievement, creator: creator && typeof creator === 'object' ? publicProfileRef(creator) : creator }
}

const VC_PROFILE_FIELDS = ['id', 'type', 'name', 'url', 'description', 'did']

/**
 * A profile inside a credential document, for display only. The signed
 * document stays intact in storage; the public response never carries more
 * than the whitelist (an imported document may embed any profile fields).
 */
export function publicDocumentProfile(profile: any) {
  if (Array.isArray(profile)) return profile.map(publicDocumentProfile)
  if (!profile || typeof profile !== 'object') return profile
  const image = profile.image
  return {
    ...pick(profile, VC_PROFILE_FIELDS),
    ...(typeof image === 'string' ? { image }
      : image && typeof image === 'object' ? { image: pick(image, ['id', 'type', 'url']) } : {}),
  }
}

/**
 * Applies publicDocumentProfile to every `issuer` and `creator` anywhere in a
 * credential document, whatever shape (lists of subjects, achievements or
 * profiles) an imported document gives it.
 */
export function publicDocument<T>(node: T): T {
  if (Array.isArray(node)) return node.map(publicDocument) as any
  if (!node || typeof node !== 'object') return node
  return Object.fromEntries(Object.entries(node).map(([key, value]) =>
    [key, /(^|[/#:])(issuer|creator)$/.test(key) ? publicDocumentProfile(value) : publicDocument(value)])) as T
}

const CREATOR_FILTERS = ['id', 'documentId', 'name', 'did', 'didSlug']

/**
 * Public achievement queries may filter on the creator, but only by its public
 * fields: a filter on a private one (the email) would answer yes/no about it.
 */
export function creatorQueryIsPublic(query: any): boolean {
  const walkFilters = (node: any): boolean => {
    if (!node || typeof node !== 'object') return true
    return Object.entries(node).every(([key, value]) => {
      if (key === 'creator' && value && typeof value === 'object') {
        return Object.entries(value as object).every(([field, inner]) =>
          field.startsWith('$') ? walkFilters({ creator: inner }) : CREATOR_FILTERS.includes(field))
      }
      return walkFilters(value)
    })
  }
  // populate[creator][filters] filters the relation the same way.
  const populatedCreator = query?.populate?.creator
  const populateFiltersCreator = populatedCreator && typeof populatedCreator === 'object'
    && JSON.stringify(populatedCreator).includes('"filters"')
  const sorts = ([] as any[]).concat(query?.sort ?? []).flatMap(entry => typeof entry === 'string' ? entry.split(',') : [entry])
  const sortsOnPublicFields = sorts.every(entry => {
    if (typeof entry === 'string') {
      const path = entry.trim().split(':')[0].split('.')
      return path[0] !== 'creator' || path.length === 1 || CREATOR_FILTERS.includes(path[1])
    }
    if (entry && typeof entry === 'object' && 'creator' in entry) {
      const creatorSort = (entry as any).creator
      return Boolean(creatorSort && typeof creatorSort === 'object'
        && Object.keys(creatorSort).every(field => CREATOR_FILTERS.includes(field)))
    }
    return true
  })
  return walkFilters(query?.filters) && !populateFiltersCreator && sortsOnPublicFields
}

const PUBLIC_PROFILE_FIELDS = new Set(PROFILE_FIELDS)

function creatorWantsImage(populate: any): boolean {
  if (!populate) return false
  if (populate === '*' || populate === 'image' || populate === true || populate === 'true') return true
  if (Array.isArray(populate)) return populate.some(entry => entry === '*' || entry === 'image')
  if (typeof populate === 'object') return Boolean(populate.image && populate.image !== 'false')
  return false
}

function narrowCreatorOption(option: any): any {
  if (!option || typeof option !== 'object') return true
  const rawFields = Array.isArray(option.fields) ? option.fields
    : typeof option.fields === 'string' ? option.fields.split(',').map((s: string) => s.trim()) : undefined
  const fields = rawFields
    ? rawFields.filter((field: unknown) => typeof field === 'string' && PUBLIC_PROFILE_FIELDS.has(field))
    : undefined
  const narrowed: Record<string, any> = {
    ...(fields ? { fields: fields.length ? fields : ['id'] } : {}),
    ...(creatorWantsImage(option.populate) ? { populate: { image: { fields: ['url'] } } } : {}),
  }
  return Object.keys(narrowed).length ? narrowed : true
}

function narrowCreatorPopulateEntry(entry: unknown): unknown {
  if (typeof entry !== 'string') return entry
  return entry.startsWith('creator.') && entry !== 'creator.image' ? 'creator' : entry
}

/**
 * Keeps any creator populate inside the public profile whitelist before the
 * database query runs: private fields and nested relations (owner, publicKey,
 * etc.) are never queried, and only `image.url` may be joined under `creator`.
 */
export function narrowCreatorPopulate<T extends Record<string, any>>(query: T): T {
  const { populate } = query
  if (!populate) return query
  if (typeof populate === 'string') {
    const narrowed = narrowCreatorPopulateEntry(populate)
    return narrowed === populate ? query : { ...query, populate: narrowed }
  }
  if (Array.isArray(populate)) {
    return { ...query, populate: populate.map(narrowCreatorPopulateEntry) }
  }
  if (typeof populate !== 'object' || !('creator' in populate)) return query
  if (populate.creator === false || populate.creator === 'false') {
    const { creator: _omitted, ...rest } = populate
    return { ...query, populate: rest }
  }
  return {
    ...query,
    populate: {
      ...populate,
      creator: narrowCreatorOption(populate.creator),
    },
  }
}
