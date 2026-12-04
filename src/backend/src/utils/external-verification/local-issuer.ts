/**
 * The one place that decides whether a DID belongs to this instance.
 *
 * Credentials from a local DID keep the original verification path
 * (`utils/data-integrity.ts`: local DID document, local status lists, key
 * ownership by profile). Every other credential goes to verifier-core through
 * `verify.ts`.
 *
 * certo-trama: a DID is local when `isLocalDid` says so: the platform did:web
 * and every organization DID under it (`did:web:<host>:org:<slug>`, decisión
 * 0005). It is never compared with the platform DID alone, or organization
 * credentials would take the foreign path. Everything else in this directory
 * is identical to certo.
 */
import { isLocalDid, issuerDidDocument } from '../issuer-did'

const bareDid = (did: unknown) => (typeof did === 'string' ? did.split('#', 1)[0] : '')

export function isLocalIssuerDid(strapi: any, did: unknown): boolean {
  return !!bareDid(did) && isLocalDid(strapi, bareDid(did))
}

/** The DID document this instance publishes for `did`, or null for any other DID. */
export async function resolveLocalDid(strapi: any, did: string): Promise<any | null> {
  return isLocalIssuerDid(strapi, did) ? issuerDidDocument(strapi, bareDid(did)) : null
}
