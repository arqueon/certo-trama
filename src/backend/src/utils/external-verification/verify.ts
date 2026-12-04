/**
 * Verification of credentials issued by *other* issuers, on the server, with
 * `@digitalcredentials/verifier-core` (exact version in package.json).
 *
 * verifier-core runs the checks (structure, proof, validity period, Bitstring
 * status list); this module only supplies what it must not choose for itself:
 * - the cryptosuites: eddsa-rdfc-2022, ecdsa-sd-2023 (derived proofs),
 *   ecdsa-rdfc-2019 and Ed25519Signature2020;
 * - the document loader (closed list of contexts, SSRF-safe did:web and
 *   status list reads, see document-loader.ts);
 * - an HTTP service that refuses everything, so no schema or registry URL in
 *   the credential is ever fetched.
 * It then folds verifier-core's results into a short, brand-neutral list:
 * what was checked and, for each failure, why.
 */
import { bundledContextUrls, externalDocumentLoader, type ExternalLoaderOptions } from './document-loader'

export type CheckId = 'format' | 'proof' | 'issuer' | 'valid_from' | 'expiration' | 'not_revoked'
export type CheckResult = 'success' | 'error' | 'warning' | 'skipped'
export type StatusReason = 'revoked' | 'suspended' | 'unavailable' | 'issuer_mismatch'
export interface VerificationCheck {
  check: CheckId; result: CheckResult; message?: string
  /** not_revoked errors only: why, in a form a UI can rely on. */
  reason?: StatusReason
}

export interface ExternalVerification {
  verified: boolean
  /** The proof that was checked, e.g. `DataIntegrityProof/ecdsa-sd-2023`. */
  proof: string | null
  issuer: string | null
  checks: VerificationCheck[]
  /** First failure, in one sentence, when not verified. */
  error?: string
  /** Stable machine-readable reason when verification did not run (see switch.ts). */
  code?: string
}

export interface ExternalVerifyOptions extends Omit<ExternalLoaderOptions, 'remoteDocuments'> {
  /** For tests: a fixed clock for validity checks. */
  now?: Date
}

/** Proof types this module verifies. JWS proofs keep their own path. */
export function isExternallyVerifiableProof(proof: any): boolean {
  return proof?.type === 'DataIntegrityProof' || (proof?.type === 'Ed25519Signature2020' && !!proof.proofValue)
}

const firstProof = (credential: any) => (Array.isArray(credential?.proof) ? credential.proof[0] : credential?.proof)
const issuerId = (credential: any): string | null => {
  const issuer = credential?.issuer
  const id = typeof issuer === 'string' ? issuer : issuer?.id
  return typeof id === 'string' ? id : null
}

/** An ecdsa-sd-2023 *base* proof (CBOR header 0xd9 0x5d 0x00) is the holder's
 * copy: the issuer's signature over it can only be checked after the holder
 * derives a disclosure (header 0xd9 0x5d 0x01). */
export function isEcdsaSdBaseProof(proof: any): boolean {
  return proof?.cryptosuite === 'ecdsa-sd-2023' && typeof proof.proofValue === 'string'
    && proof.proofValue.startsWith('u2V0A')
}

let suitesPromise: Promise<any[]> | undefined
function cryptoSuites() {
  suitesPromise ??= (async () => {
    const { DataIntegrityProof } = await import('@digitalcredentials/data-integrity')
    const { cryptosuite: eddsaRdfc2022 } = await import('@digitalcredentials/eddsa-rdfc-2022-cryptosuite')
    const { createVerifyCryptosuite } = await import('@digitalbazaar/ecdsa-sd-2023-cryptosuite')
    const { Ed25519Signature2020 } = await import('@digitalcredentials/ed25519-signature-2020')
    const { ecdsaRdfc2019 } = await import('@interop/ecdsa-signature/ecdsa-rdfc-2019')
    return [
      new DataIntegrityProof({ cryptosuite: eddsaRdfc2022 }),
      new DataIntegrityProof({ cryptosuite: createVerifyCryptosuite() }),
      new DataIntegrityProof({ cryptosuite: ecdsaRdfc2019 }),
      new Ed25519Signature2020(),
    ]
  })()
  return suitesPromise
}

/** Schemas and registries named by a credential are not fetched. */
const refuseHttp = {
  get: async (url: string) => { throw new Error(`Not fetched by this verifier: ${url}`) },
}

function statusListUrls(credential: any): string[] {
  return [].concat(credential?.credentialStatus || [])
    .map((entry: any) => entry?.statusListCredential)
    .filter((url: unknown): url is string => typeof url === 'string')
}

const problemsOf = (result: any): string => (result?.outcome?.problems || [])
  .map((problem: any) => problem.detail || problem.title).filter(Boolean).join(' ')
const typesOf = (result: any): string[] => (result?.outcome?.problems || []).map((problem: any) => String(problem.type))

function fold(credential: any, core: any): VerificationCheck[] {
  const byId = new Map<string, any>((core.results || []).map((result: any) => [result.id, result]))
  const status = (id: string) => byId.get(id)?.outcome?.status as string | undefined
  const checks: VerificationCheck[] = []

  const structural = [...byId.values()].filter(result => String(result.id).startsWith('cryptographic.core.'))
  const badStructure = structural.find(result => result.outcome?.status === 'failure')
  checks.push(badStructure
    ? { check: 'format', result: 'error', message: problemsOf(badStructure) || 'The credential is not a well-formed Verifiable Credential' }
    : { check: 'format', result: 'success' })

  const signature = byId.get('cryptographic.proof.signature')
  const signatureMessage = problemsOf(signature)
  const issuerMismatch = /issuer must match the verification method controller/i.test(signatureMessage)
  if (status('cryptographic.proof.signature') === 'success') {
    checks.push({ check: 'proof', result: 'success' })
    checks.push({ check: 'issuer', result: 'success', message: `The signing key belongs to ${issuerId(credential)}` })
  } else if (issuerMismatch) {
    checks.push({ check: 'proof', result: 'error', message: 'The signature was made with a key the issuer does not control' })
    checks.push({ check: 'issuer', result: 'error', message: 'The credential issuer is not the controller of the signing key' })
  } else {
    const message = isEcdsaSdBaseProof(firstProof(credential))
      ? 'This is an ecdsa-sd-2023 base proof, which only its holder can use: present a derived (selectively disclosed) credential instead'
      : signatureMessage || (badStructure ? 'Not checked: the credential is malformed' : 'The signature is not valid')
    checks.push({ check: 'proof', result: 'error', message })
    checks.push({ check: 'issuer', result: 'skipped', message: 'Not checked without a valid signature' })
  }

  const validity = byId.get('cryptographic.proof.validity-period')
  const validityTypes = typesOf(validity)
  const expired = validityTypes.some(type => type.endsWith('#CREDENTIAL_EXPIRED'))
  const notYet = validityTypes.some(type => type.endsWith('#CREDENTIAL_NOT_YET_VALID'))
  const validityRan = ['success', 'failure'].includes(validity?.outcome?.status)
  checks.push(!validityRan ? { check: 'valid_from', result: 'skipped' }
    : notYet ? { check: 'valid_from', result: 'error', message: 'The credential is not valid yet' }
      : { check: 'valid_from', result: 'success' })
  checks.push(!validityRan ? { check: 'expiration', result: 'skipped' }
    : expired ? { check: 'expiration', result: 'error', message: 'The credential has expired' }
      : { check: 'expiration', result: 'success' })

  const revocation = byId.get('cryptographic.status.bitstring')
  if (revocation?.outcome?.status === 'success') {
    const listIssuer = byId.get('cryptographic.status.list-issuer')
    // A list signed by someone else could clear a revoked bit: not accepted.
    checks.push(listIssuer?.outcome?.status === 'failure'
      ? { check: 'not_revoked', result: 'error', reason: 'issuer_mismatch', message: 'The status list is not issued by the credential issuer' }
      : { check: 'not_revoked', result: 'success' })
  } else if (revocation?.outcome?.status === 'failure') {
    const types = typesOf(revocation)
    if (types.some(type => type.endsWith('#CREDENTIAL_REVOKED'))) {
      checks.push({ check: 'not_revoked', result: 'error', reason: 'revoked', message: 'The issuer has revoked the credential' })
    } else if (types.some(type => type.endsWith('#CREDENTIAL_SUSPENDED'))) {
      checks.push({ check: 'not_revoked', result: 'error', reason: 'suspended', message: 'The issuer has suspended the credential' })
    } else {
      checks.push({ check: 'not_revoked', result: 'error', reason: 'unavailable',
        message: `The status list could not be checked: ${problemsOf(revocation) || 'unknown error'}` })
    }
  } else if (credential?.credentialStatus === undefined) {
    checks.push({ check: 'not_revoked', result: 'skipped', message: 'The credential declares no revocation list' })
  } else if (status('cryptographic.proof.signature') === 'success') {
    // A declared status must give a definite answer.
    checks.push({ check: 'not_revoked', result: 'error', reason: 'unavailable', message: 'The declared status could not be checked' })
  } else {
    checks.push({ check: 'not_revoked', result: 'skipped', message: 'Not checked without a valid signature' })
  }
  return checks
}

export const MAX_STATUS_ENTRIES = 3
const CHECK_ORDER: CheckId[] = ['format', 'proof', 'issuer', 'valid_from', 'expiration', 'not_revoked']

/** The six checks, always in the same order; the ones not reached are skipped. */
function complete(checks: VerificationCheck[]): VerificationCheck[] {
  return CHECK_ORDER.map(id => checks.find(check => check.check === id)
    || { check: id, result: 'skipped', message: 'Not checked' })
}

/**
 * The signature covers the RDF graph, while the checks read JSON properties.
 * Anything that lets the two diverge (inline or nested contexts, keyword
 * aliases, `@`-keys, status entries the checker would skip) is refused, so
 * what is checked is what was signed.
 */
export function strictProfileProblem(credential: any, knownContext: (url: string) => boolean): string | null {
  const contexts = [].concat(credential['@context'] ?? [])
  if (!contexts.length || contexts.some(context => typeof context !== 'string')) {
    return 'Only JSON-LD contexts given as URLs are supported'
  }
  const unknown = contexts.find(context => !knownContext(context))
  if (unknown) return `The JSON-LD context ${unknown} is not in the closed list`
  const stack: Array<{ value: any; root: boolean }> = [{ value: credential, root: true }]
  let nodes = 0
  while (stack.length) {
    const { value, root } = stack.pop()!
    if (++nodes > 20000) return 'The credential is too large'
    if (Array.isArray(value)) { for (const item of value) stack.push({ value: item, root: false }); continue }
    if (!value || typeof value !== 'object') continue
    for (const [key, child] of Object.entries(value)) {
      if (key.startsWith('@') && !(root && key === '@context')) return `JSON-LD keyword ${key} is not supported`
      // Full or compact IRIs as keys would name a property the JSON checks do not read.
      if (/[:/]/.test(key)) return `Property ${key} must be a term of the credential's contexts`
      if (!(root && key === '@context')) stack.push({ value: child, root: false })
    }
  }
  if (Array.isArray(credential.proof) && credential.proof.length !== 1) return 'Exactly one proof is supported'
  if (credential.credentialStatus !== undefined) {
    const entries = [].concat(credential.credentialStatus)
    if (!entries.length || entries.length > MAX_STATUS_ENTRIES) return 'Unsupported number of status entries'
    for (const entry of entries as any[]) {
      if (entry?.type !== 'BitstringStatusListEntry' || !['revocation', 'suspension'].includes(entry.statusPurpose)
        || typeof entry.statusListCredential !== 'string' || !entry.statusListCredential.startsWith('https://')
        || typeof entry.statusListIndex !== 'string'
        || !/^(0|[1-9]\d{0,9})$/.test(entry.statusListIndex)) {
        return 'Only BitstringStatusListEntry (revocation or suspension) status entries are supported'
      }
    }
  }
  return null
}

/** Verify a credential signed by another issuer. Never throws for a bad credential. */
export async function verifyExternalCredential(credential: any, options: ExternalVerifyOptions = {}): Promise<ExternalVerification> {
  const proof = firstProof(credential)
  const base = {
    proof: proof ? [proof.type, proof.cryptosuite].filter(Boolean).join('/') : null,
    issuer: issuerId(credential),
  }
  try {
    if (!credential || typeof credential !== 'object' || Array.isArray(credential)) {
      throw new Error('The credential must be a JSON object')
    }
    const bundled = new Set(await bundledContextUrls())
    const extra = options.extraContexts || {}
    const problem = strictProfileProblem(credential, url => bundled.has(url) || url in extra)
    if (problem) {
      const message = `Unsupported credential: ${problem}`
      return { ...base, verified: false, checks: complete([{ check: 'format', result: 'error', message }]), error: message }
    }
    const { createVerifier, DataIntegrityCryptoService, FakeTimeService } = await import('@digitalcredentials/verifier-core')
    const documentLoader = await externalDocumentLoader({ ...options, remoteDocuments: statusListUrls(credential) })
    const verifier = createVerifier({
      documentLoader,
      httpGetService: refuseHttp,
      cryptoServices: [DataIntegrityCryptoService({ suites: await cryptoSuites() })],
      ...(options.now ? { timeService: FakeTimeService({ baseDateMs: options.now.getTime() }) } : {}),
    } as any)
    const result = await verifier.verifyCredential({ credential })
    const checks = fold(credential, result)
    const verified = result.verified === true && checks.every(check => check.result !== 'error')
    const failure = checks.find(check => check.result === 'error')
    return { ...base, verified, checks, ...(verified ? {} : { error: failure?.message || 'The credential could not be verified' }) }
  } catch (error) {
    const message = `The credential could not be verified: ${(error as Error)?.message || 'unknown error'}`
    return { ...base, verified: false, checks: complete([{ check: 'format', result: 'success' }, { check: 'proof', result: 'error', message }]), error: message }
  }
}
