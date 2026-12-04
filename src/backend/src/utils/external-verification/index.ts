/**
 * Verification of other issuers' credentials (ADR 0029 / decisión 0012).
 * Small hook surface for the existing services; see local-issuer.ts for the
 * only instance-specific decision.
 */
import { verificationLoader, verifyDataIntegrity } from '../data-integrity'
import { isLocalIssuerDid, resolveLocalDid } from './local-issuer'
import { verifyExternalCredential, type ExternalVerification } from './verify'

export { isLocalIssuerDid, resolveLocalDid } from './local-issuer'
export { isExternallyVerifiableProof, isEcdsaSdBaseProof, verifyExternalCredential } from './verify'
export type { ExternalVerification, VerificationCheck } from './verify'
export { safeFetchJson, assertSafeUrl, isPublicAddress, SafeFetchError } from './safe-fetch'

const issuerOf = (document: any) => document?.issuer?.id || document?.issuer

/** verifier-core, with this instance's own DIDs answered locally. */
export function verifyForeignCredential(strapi: any, credential: any): Promise<ExternalVerification> {
  return verifyExternalCredential(credential, { resolveLocalDid: did => resolveLocalDid(strapi, did) })
}

/**
 * The signature of a stored Data Integrity document: local issuers keep the
 * original eddsa-rdfc-2022 check, other issuers go through verifier-core
 * (any supported cryptosuite, including ecdsa-sd-2023 derived proofs).
 */
export async function verifySignedDocument(strapi: any, document: any): Promise<{ valid: boolean; message?: string }> {
  if (isLocalIssuerDid(strapi, issuerOf(document))) {
    return verifyDataIntegrity(document, await verificationLoader(strapi, document))
  }
  const result = await verifyForeignCredential(strapi, document)
  return result.verified ? { valid: true } : { valid: false, message: result.error }
}
