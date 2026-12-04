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
