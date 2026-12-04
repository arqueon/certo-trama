/**
 * Public projection of a profile, for the unauthenticated routes.
 *
 * Allowlists only: a field added to the profile schema (or to a key row)
 * stays private until it is named here.
 */

/** Public JWK members. Private ones (d, p, q, dp, dq, qi, k) are never copied. */
const JWK_MEMBERS = ['kty', 'crv', 'x', 'y', 'n', 'e', 'kid', 'alg', 'use', 'key_ops', 'ext']
const KEY_FIELDS = ['identifier', 'type', 'controller', 'publicKeyMultibase', 'expirationDate', 'revoked']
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

export function publicIssuerProfile(profile: Record<string, any>) {
  return {
    ...pick(profile, PROFILE_FIELDS),
    image: profile.image?.url ? { url: profile.image.url } : null,
    publicKey: (profile.publicKey || []).map((key: any) => ({
      ...pick(key, KEY_FIELDS),
      publicKeyJwk: publicJwk(key.publicKeyJwk),
    })),
  }
}
