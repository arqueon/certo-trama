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

function pick(source: Record<string, any>, names: string[]) {
  return Object.fromEntries(names.filter(name => source[name] !== undefined).map(name => [name, source[name]]))
}

export function publicJwk(jwk: any): Record<string, any> | undefined {
  return jwk && typeof jwk === 'object' ? pick(jwk, JWK_MEMBERS) : undefined
}

/**
 * Holder profiles are created with a person's name and email. Only a profile
 * that issues is public: a holder that never held a signing key is not.
 */
export function isPublicIssuer(profile: any): boolean {
  return !!profile && (profile.profileType !== 'Recipient' || !!profile.publicKey?.length)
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
