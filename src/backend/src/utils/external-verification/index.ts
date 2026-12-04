/**
 * Verification of other issuers' credentials (ADR 0029 / decisión 0012).
 * Small hook surface for the existing services; see local-issuer.ts for the
 * only instance-specific decision.
 */
import { verificationLoader, verifyDataIntegrity } from '../data-integrity'
import { isLocalIssuerDid, resolveLocalDid } from './local-issuer'
import { EXTERNAL_VERIFICATION_DISABLED, EXTERNAL_VERIFICATION_DISABLED_MESSAGE, externalVerificationEnabled } from './switch'
import { verifyExternalCredential, type ExternalVerification } from './verify'

export { EXTERNAL_VERIFICATION_DISABLED, EXTERNAL_VERIFICATION_DISABLED_MESSAGE, externalVerificationEnabled } from './switch'
export { isLocalIssuerDid, resolveLocalDid } from './local-issuer'
export { isExternallyVerifiableProof, isEcdsaSdBaseProof, verifyExternalCredential } from './verify'
export type { ExternalVerification, VerificationCheck } from './verify'
export { safeFetchJson, assertSafeUrl, isPublicAddress, SafeFetchError } from './safe-fetch'

const issuerOf = (document: any) => document?.issuer?.id || document?.issuer

/**
 * verifier-core, with this instance's own DIDs answered locally. With
 * EXTERNAL_VERIFICATION_ENABLED off (the default) nothing runs and nothing is
 * fetched: the answer says so, with a stable `code`, and is never `verified`.
 */
export async function verifyForeignCredential(strapi: any, credential: any): Promise<ExternalVerification> {
  if (!externalVerificationEnabled()) {
    return {
      verified: false,
      proof: null,
      issuer: issuerOf(credential) ?? null,
      checks: [{ check: 'proof', result: 'skipped', message: EXTERNAL_VERIFICATION_DISABLED_MESSAGE }],
      error: EXTERNAL_VERIFICATION_DISABLED_MESSAGE,
      code: EXTERNAL_VERIFICATION_DISABLED,
    }
  }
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
