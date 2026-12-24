import { achievementClaims, subjectClaims, issuerProfile } from '../../../utils/ob3-metadata'
/**
 * Open Badges service
 */

import { didWebDocumentUrl, resolveDidWeb } from '../../../utils/did-web';

const sameOrigin = (a: string, b: string): boolean => {
  try { return new URL(a).origin === new URL(b).origin; } catch { return false; }
};

/** This instance's legacy key URL (`<server.url>/api/profiles/<id>/keys[/<keyId>]`), base path included. */
const localProfileKey = (verificationMethod: string, baseUrl: string) => {
  const base = String(baseUrl).replace(/\/+$/, '');
  if (!verificationMethod.startsWith(`${base}/`)) return null;
  const match = verificationMethod.slice(base.length).match(/^\/api\/profiles\/(\d+)\/keys(?:\/(\d+))?$/);
  return match ? { base, profileId: match[1], keyId: match[2] } : null;
};
import { failureReason } from '../../../utils/issuance-outcome'
import { documentMismatches } from '../../../utils/signed-content'
import { createRecipientIdentity } from '../../../utils/recipient-identity'
import { isLocalDid, issuerDidDocument, profileDid } from '../../../utils/issuer-did'
import { verifyDataIntegrity, verificationLoader, verifyCredentialStatus } from '../../../utils/data-integrity'
import { externalVerificationEnabled, isExternallyVerifiableProof, isLocalIssuerDid, safeFetchJson, verifyForeignCredential } from '../../../utils/external-verification'

/**
 * The document being verified must say what was signed: a valid JWS over a
 * different payload does not vouch for this document.
 */
function documentCheck(payload: any, credential: any): { valid: boolean; message?: string } {
  const mismatches = documentMismatches(payload, credential)
  if (mismatches.length > 0) {
    return { valid: false, message: `Signed content does not match the document: ${mismatches.join(', ')}` }
  }
  return { valid: true }
}

export default ({ strapi }) => ({
  /**
   * Validate an external Open Badge 3.0 credential
   */
  async validateExternalCredential(credential) {
    try {
      // Check if the credential has a valid format
      const validFormat = this.validateCredentialFormat(credential);
      if (!validFormat.valid) {
        return {
          verified: false,
          error: validFormat.error
        };
      }
      
      // Check if the issuer is known
      const issuerIdentifier = credential.issuer.id || credential.issuer;

      // Data Integrity and Ed25519Signature2020 credentials of other issuers:
      // verifier-core, with the SSRF-safe loader (utils/external-verification).
      // Local credentials and JWS proofs keep the checks below.
      const firstProof = Array.isArray(credential.proof) ? credential.proof[0] : credential.proof;
      // With the instance switch off, nothing of another issuer reaches the
      // network, whatever its proof (or lack of one): only this instance's own
      // DID and its legacy profile URLs keep the checks below.
      const ownBase = String(strapi.config.get('server.url') || 'http://localhost:1337').replace(/\/+$/, '');
      const own = isLocalIssuerDid(strapi, issuerIdentifier)
        || (typeof issuerIdentifier === 'string' && issuerIdentifier.startsWith(`${ownBase}/api/profiles/`));
      if (!own && !externalVerificationEnabled()) {
        const disabled = await verifyForeignCredential(strapi, credential);
        return {
          verified: false,
          proof: disabled.proof,
          checks: disabled.checks,
          error: disabled.error,
          code: disabled.code,
          credential: this.credentialSummary(credential),
        };
      }
      if (isExternallyVerifiableProof(firstProof) && !isLocalIssuerDid(strapi, issuerIdentifier)) {
        const external = await verifyForeignCredential(strapi, credential);
        return {
          verified: external.verified,
          proof: external.proof,
          checks: external.checks,
          ...(external.error ? { error: external.error } : {}),
          ...(external.code ? { code: external.code } : {}),
          credential: this.credentialSummary(credential),
        };
      }

      let issuerVerified = false;
      
      // If the issuer is a string, it should be a URL or DID
      if (typeof issuerIdentifier === 'string') {
        if (issuerIdentifier.startsWith('did:')) {
          const didDocument = await this.resolveDid(issuerIdentifier);
          const documentId = (didDocument as { id?: string } | null)?.id?.split('#', 1)[0];
          issuerVerified = !!didDocument && (!documentId || documentId === issuerIdentifier.split('#', 1)[0]);
        } 
        // For URLs, we can check if it's a known issuer in our system
        else if (issuerIdentifier.startsWith('http')) {
          const knownIssuer = await this.findIssuerByUrl(issuerIdentifier);
          issuerVerified = !!knownIssuer;
        }
      }
      
      // Real cryptographic proof verification for externally-submitted
      // credentials. Resolves the issuer's verification method (URL or DID),
      // fetches the public key, and verifies the proof's JWS signature.
      const proofResult = await this.verifyExternalProof(credential);
      const isDataIntegrity = (Array.isArray(credential.proof) ? credential.proof[0] : credential.proof)?.type === 'DataIntegrityProof';
      const statusResult = isDataIntegrity && proofResult.valid
        ? await verifyCredentialStatus(strapi, credential) : { valid: true };
      
      // Check expiration
      const now = new Date();
      let expired = false;
      if (credential.validUntil || credential.expirationDate) {
        expired = new Date(credential.validUntil || credential.expirationDate) < now;
      }
      const notYetValid = new Date(credential.validFrom || credential.issuanceDate) > now;
      
      return {
        verified: issuerVerified && proofResult.valid && statusResult.valid && !expired && !notYetValid,
        checks: [
          { check: 'format', result: validFormat.valid ? 'success' : 'error', message: validFormat.error },
          { check: 'issuer', result: issuerVerified ? 'success' : 'warning', message: issuerVerified ? null : 'Issuer not verified' },
          { check: 'proof', result: proofResult.valid ? 'success' : 'error', message: proofResult.message || null },
          ...(isDataIntegrity ? [{ check: 'not_revoked', result: statusResult.valid ? 'success' : 'error', message: statusResult.message || null }] : []),
          { check: 'valid_from', result: notYetValid ? 'error' : 'success' },
          { check: 'expiration', result: !expired ? 'success' : 'error', message: expired ? 'Credential has expired' : null }
        ],
        credential: this.credentialSummary(credential)
      };
    } catch (error) {
      console.error('Error validating external credential:', error);
      return {
        verified: false,
        error: `Error validating credential: ${error.message}`
      };
    }
  },
  
  /** What the verifier shows of a submitted credential. */
  credentialSummary(credential) {
    return {
      id: credential.id,
      type: credential.type,
      name: credential.name || 'Unnamed credential',
      description: credential.description || '',
      issuer: typeof credential.issuer === 'string' ? { id: credential.issuer } : credential.issuer,
      credentialSubject: credential.credentialSubject,
      issuanceDate: credential.validFrom || credential.issuanceDate,
      validFrom: credential.validFrom || credential.issuanceDate,
      expirationDate: credential.validUntil || credential.expirationDate,
      validUntil: credential.validUntil || credential.expirationDate
    };
  },

  /**
   * Validate the format of a credential
   */
  validateCredentialFormat(credential) {
    // Check required fields
    if (!credential.id) {
      return { valid: false, error: 'Missing credential id' };
    }
    
    if (!credential.type) {
      return { valid: false, error: 'Missing credential type' };
    }
    
    // Check that the type includes required values
    const types = Array.isArray(credential.type) ? credential.type : [credential.type];
    if (!types.includes('VerifiableCredential')) {
      return { valid: false, error: 'Credential must include VerifiableCredential type' };
    }
    
    if (!types.includes('OpenBadgeCredential')) {
      return { valid: false, error: 'Credential must include OpenBadgeCredential type' };
    }
    
    if (!credential.issuer) {
      return { valid: false, error: 'Missing credential issuer' };
    }
    
    if (!credential.credentialSubject) {
      return { valid: false, error: 'Missing credential subject' };
    }
    
    if (!credential.validFrom && !credential.issuanceDate) {
      return { valid: false, error: 'Missing issuance date' };
    }
    for (const field of ['validFrom', 'validUntil', 'issuanceDate', 'expirationDate']) {
      if (credential[field] && !Number.isFinite(Date.parse(credential[field]))) {
        return { valid: false, error: `Invalid ${field}` };
      }
    }
    
    // Validate issuer format
    if (typeof credential.issuer === 'object' && !credential.issuer.id) {
      return { valid: false, error: 'Issuer must have an id' };
    }
    
    return { valid: true };
  },
  
  /**
   * Verify an external credential's cryptographic proof.
   *
   * Resolves the verification method from the proof (a URL or DID),
   * fetches the issuer's public key, and verifies the JWS signature.
   * Returns { valid: boolean, message?: string }.
   */
  async verifyExternalProof(credential) {
    try {
      // A credential must have a proof to be cryptographically verifiable
      const proof = credential.proof;
      if (!proof) {
        return { valid: false, message: 'Credential has no proof to verify' };
      }

      // Support both single proof objects and arrays
      const proofObj = Array.isArray(proof) ? proof[0] : proof;
      if (!proofObj) {
        return { valid: false, message: 'Credential has no proof to verify' };
      }

      if (proofObj.type === 'DataIntegrityProof') {
        return await verifyDataIntegrity(credential, await verificationLoader(strapi, credential));
      }

      // The JWS signature is what we cryptographically verify. Some
      // credentials use proofValue (e.g. a base64-encoded signature for
      // Ed25519Signature2018) — for those we'd need type-specific verification.
      const jws = proofObj.jws;
      if (!jws) {
        // Try proofValue as a JWS-compatible compact serialization
        if (proofObj.proofValue) {
          return { valid: false, message: 'proofValue-only proofs are not supported for external verification yet' };
        }
        return { valid: false, message: 'Proof is missing jws' };
      }

      // Validate proofPurpose
      if (proofObj.proofPurpose && proofObj.proofPurpose !== 'assertionMethod') {
        return { valid: false, message: `Unsupported proof purpose: ${proofObj.proofPurpose}` };
      }

      // Resolve the verification method to find the issuer's public key.
      // The verificationMethod is usually a URL pointing to the issuer's key,
      // e.g. https://issuer.example.com/api/profiles/1/keys or a DID URL
      // like did:web:issuer.example.com#key-1.
      const verificationMethod = proofObj.verificationMethod;
      if (!verificationMethod) {
        return { valid: false, message: 'Proof is missing verificationMethod' };
      }

      // The key must be the claimed issuer's: a valid JWS made with anyone
      // else's key says nothing about this issuer.
      const baseUrl = strapi.config.get('server.url') || 'http://localhost:1337';
      if (!this.jwsMethodBelongsToIssuer(credential, String(verificationMethod), baseUrl)) {
        return { valid: false, message: 'The verification method does not belong to the credential issuer' };
      }

      // 1. If the verificationMethod points at our own issuer (via URL),
      //    look up the key from our local issuer-keys service.
      const localKey = localProfileKey(String(verificationMethod), baseUrl);
      if (localKey) {
        const profileId = parseInt(localKey.profileId, 10);
        const keyId = localKey.keyId;
        if (keyId && strapi.db) {
          const record = await strapi.db.query('api::issuer-key.issuer-key').findOne({
            where: { id: keyId, profile: profileId }, select: ['publicKeyJwk'],
          });
          if (record) {
            const { jwtVerify, importJWK } = await import('jose');
            const { payload } = await jwtVerify(jws, await importJWK(record.publicKeyJwk, 'EdDSA'));
            return documentCheck(payload, credential);
          }
        }
        const issuerKeys = strapi.service('api::profile.issuer-keys');
        const publicKey = await issuerKeys.getPublicKey(profileId);
        if (publicKey) {
          const { jwtVerify } = await import('jose');
          try {
            const { payload } = await jwtVerify(jws, publicKey);
            return documentCheck(payload, credential);
          } catch (verifyError) {
            return { valid: false, message: `Signature verification failed: ${verifyError.message}` };
          }
        }
      }

      // 2. If the verificationMethod is a remote HTTPS URL, fetch the key
      //    document from the issuer and extract a public key JWK to verify.
      //    The URL is the credential's choice: only public HTTPS servers.
      if (String(verificationMethod).startsWith('https://') ||
          String(verificationMethod).startsWith('http://')) {
        try {
          // No redirects: the key must be served at the issuer's own origin.
          const { body: keyDocument } = await safeFetchJson(String(verificationMethod), {
            accept: 'application/json, application/ld+json', maxRedirects: 0,
          });
          const candidates = await this.extractPublicKeysFromDocument(keyDocument);
          if (candidates.length === 0) {
            return { valid: false, message: 'No public keys found in verification method document' };
          }
          const { jwtVerify } = await import('jose');
          for (const key of candidates) {
            try {
              const { payload } = await jwtVerify(jws, key);
              return documentCheck(payload, credential);
            } catch {
              // Try the next candidate key.
            }
          }
          return { valid: false, message: 'Signature could not be verified with any key from the issuer' };
        } catch (fetchError) {
          return { valid: false, message: `Error fetching verification method: ${fetchError.message}` };
        }
      }

      // 3. DID support: did:web URLs can be resolved to a DID document,
      //    which lists public keys under verificationMethod.
      if (String(verificationMethod).startsWith('did:')) {
        const didUrl = String(verificationMethod);
        const didDocument = await this.resolveDid(didUrl);
        if (!didDocument) {
          return { valid: false, message: 'Failed to resolve DID' };
        }
        const candidates = await this.extractPublicKeysFromDocument(didDocument, didUrl);
        if (candidates.length === 0) {
          return { valid: false, message: 'No public keys found in DID document' };
        }
        const { jwtVerify } = await import('jose');
        for (const key of candidates) {
          try {
            const { payload } = await jwtVerify(jws, key);
            return documentCheck(payload, credential);
          } catch {
            // Try the next candidate key.
          }
        }
        return { valid: false, message: 'Signature could not be verified with any key from the DID document' };
      }

      return { valid: false, message: `Unsupported verification method: ${verificationMethod}` };
    } catch (error) {
      console.error('Error verifying external proof:', error);
      return { valid: false, message: `Error verifying proof: ${error.message}` };
    }
  },

  /**
   * Legacy JWS proofs name their key by URL or DID URL. Accept it only when
   * it is under the issuer's own identifier: the same DID, the same HTTPS
   * origin (or the did:web host), or, for this instance's legacy profile
   * keys, the profile that the issuer URL names.
   */
  jwsMethodBelongsToIssuer(credential, verificationMethod: string, baseUrl: string): boolean {
    const issuer = credential?.issuer?.id || credential?.issuer;
    if (typeof issuer !== 'string' || !verificationMethod) return false;
    const local = localProfileKey(verificationMethod, baseUrl);
    if (local) return issuer === `${local.base}/api/profiles/${local.profileId}/issuer`;
    if (verificationMethod.startsWith('did:')) {
      return verificationMethod.split('#', 1)[0] === issuer.split('#', 1)[0];
    }
    if (issuer.startsWith('did:web:')) {
      try { return sameOrigin(verificationMethod, didWebDocumentUrl(issuer)); } catch { return false; }
    }
    return sameOrigin(verificationMethod, issuer);
  },

  /**
   * Extract public key candidates from a verification method document or
   * DID document. Returns an array of CryptoKey objects ready for jwtVerify.
   * Handles: { publicKeyJwk }, { "publicKeyMultibase" } (base64 Ed25519),
   * nested verificationMethod arrays, and jwks-style key sets.
   */
  async extractPublicKeysFromDocument(doc, verificationMethod?: string) {
    const candidates = [];
    const { importJWK, importSPKI } = await import('jose');

    // Normalize into a single array of key objects.
    const keyCandidates = [];
    if (doc.publicKeyJwk) {
      keyCandidates.push(doc.publicKeyJwk);
    }
    if (Array.isArray(doc.verificationMethod)) {
      const methods = verificationMethod
        ? doc.verificationMethod.filter(vm => vm.id === verificationMethod)
        : doc.verificationMethod;
      for (const vm of methods) {
        if (vm.publicKeyJwk) keyCandidates.push(vm.publicKeyJwk);
        if (Array.isArray(vm.publicKeyJwk?.jwk)) {
          keyCandidates.push(...vm.publicKeyJwk.jwk);
        }
        if (vm.publicKeyMultibase) keyCandidates.push({ multibase: vm.publicKeyMultibase });
      }
    } else if (doc.verificationMethod?.publicKeyJwk) {
      keyCandidates.push(doc.verificationMethod.publicKeyJwk);
    }
    if (Array.isArray(doc.publicKey)) {
      for (const pk of doc.publicKey) {
        if (pk.publicKeyJwk) keyCandidates.push(pk.publicKeyJwk);
        if (Array.isArray(pk.publicKeyJwk?.jwk)) {
          keyCandidates.push(...pk.publicKeyJwk.jwk);
        }
        if (pk.publicKeyMultibase) keyCandidates.push({ multibase: pk.publicKeyMultibase });
      }
    }
    // JWKS-style: { keys: [...] }
    if (Array.isArray(doc.keys)) {
      keyCandidates.push(...doc.keys);
    }
    // Our own issuer-keys publicKeyJwk shape: { kty, crv, x }
    if (doc.kty && doc.crv && doc.x) {
      keyCandidates.push(doc);
    }

    for (const key of keyCandidates) {
      try {
        if (key.kty && key.crv && key.x) {
          const cryptoKey = await importJWK(key, 'EdDSA');
          if (cryptoKey) candidates.push(cryptoKey);
        } else if (key.multibase) {
          // Base64-encoded raw Ed25519 public key; we can only verify with it
          // if it's DER/PEM wrapped SPKI, but try anyway.
          const base64 = key.multibase.startsWith('z')
            ? Buffer.from(key.multibase.slice(1), 'base64').toString('base64')
            : key.multibase;
          const pem = `-----BEGIN PUBLIC KEY-----\n${(base64.match(/.{1,64}/g) || [base64]).join('\n')}\n-----END PUBLIC KEY-----\n`;
          const cryptoKey = await importSPKI(pem, 'EdDSA');
          if (cryptoKey) candidates.push(cryptoKey);
        }
      } catch {
        // Skip malformed keys.
      }
    }

    return candidates;
  },

  /**
   * Resolve a DID (did:web or did:key) to its DID document.
   * did:web: <did:web:example.com:path> → https://example.com/path/did.json
   * did:key: single public key, no HTTP fetch needed.
   */
  async resolveDid(didUrl) {
    try {
      if (didUrl.startsWith('did:web:')) {
        if (isLocalDid(strapi, didUrl)) return await issuerDidDocument(strapi, didUrl);
        return await resolveDidWeb(didUrl);
      }

      // did:key resolution — a single Ed25519 key in the multibase format.
      // did:key:z6Mk... maps directly to a public key.
      if (didUrl.startsWith('did:key:')) {
        const multibase = didUrl.slice('did:key:'.length);
        const base64 = Buffer.from(multibase.slice(1), 'base64').toString('base64');
        const pem = `-----BEGIN PUBLIC KEY-----\n${(base64.match(/.{1,64}/g) || [base64]).join('\n')}\n-----END PUBLIC KEY-----\n`;
        const { importSPKI } = await import('jose');
        const cryptoKey = await importSPKI(pem, 'EdDSA').catch(() => null);
        // Return a document-shaped object so extractPublicKeysFromDocument
        // can handle it uniformly.
        return cryptoKey ? { verificationMethod: [{ publicKeyJwk: null, publicKeyMultibase: multibase }] } : null;
      }

      return null;
    } catch (error) {
      console.error('Error resolving DID:', error);
      return null;
    }
  },

  /**
   * Find an issuer by URL
   */
  async findIssuerByUrl(url) {
    try {
      // Extract the numeric ID from the URL (e.g., /api/profiles/123)
      const match = url.match(/\/api\/profiles\/(\d+)/)
      if (!match) {
        console.error(`No numeric profile ID found in URL: ${url}`)
        return null
      }
      const id = parseInt(match[1], 10)
      if (isNaN(id)) {
        console.error(`Invalid profile ID extracted from URL: ${url}`)
        return null
      }
      const issuer = await strapi.db.query('api::profile.profile').findOne({
        where: { id },
        status: 'published'
      })
      return issuer
    } catch (error) {
      console.error('Error finding issuer by URL:', error)
      return null
    }
  },

  /**
   * Serialize a credential to Open Badges 3.0 Verifiable Credential format
   */
  async serializeCredential(credentialId, newIssuance = false) {
    try {
      // Fetch the credential with all its relations
      const credential = await strapi.entityService.findOne('api::credential.credential', credentialId, {
        status: 'published',
        populate: [
          'achievement', 
          'achievement.creator',
          'achievement.image', 
          'achievement.criteria',
          'achievement.alignment',
          'achievement.skills',
          'issuer', 
          'issuer.image',
          'recipient',
          'evidence',
          'proof',
          'statusList'
        ],
      })
      
      if (!credential) {
        throw new Error('Credential not found')
      }
      if (credential.signedCredential) return JSON.parse(JSON.stringify(credential.signedCredential))
      if (!credential.achievement.creator) {
        throw new Error('Credential is missing an associated achievement creator')
      }
      if (!credential.issuer) {
        throw new Error('Credential is missing an associated issuer')
      }
      
      // Base URL for this application
      const baseUrl = strapi.config.get('server.url') || 'http://localhost:1337'
      const fresh = newIssuance
      // Each organization signs with its own DID (decision 0005); profiles without
      // one keep the platform DID.
      const signingDid = fresh ? profileDid(strapi, credential.issuer) : undefined
      if (!fresh && !credential.proof?.length) {
        throw new Error('Credential has no saved signed document or proof; reissue it explicitly')
      }
      
      // Build the Open Badge Verifiable Credential
      let obCredential: any = {
        '@context': [
          'https://www.w3.org/ns/credentials/v2',
          'https://purl.imsglobal.org/spec/ob/v3p0/context-3.0.3.json',
        ],
        id: credential.credentialId,
        type: ['VerifiableCredential', 'OpenBadgeCredential'],
        issuer: {
          id: fresh ? signingDid : `${baseUrl}/api/profiles/${credential.issuer.id}/issuer`,
          type: ['Profile'],
          name: credential.issuer.name,
          url: credential.issuer.url
        },
        ...(!fresh ? { issuanceDate: credential.issuanceDate } : {}),
        validFrom: credential.issuanceDate,
        name: credential.name || credential.achievement.name,
        description: credential.description || credential.achievement.description,
        credentialSubject: {
          ...(fresh
            ? { identifier: [createRecipientIdentity(credential.recipient?.email)] }
            : { id: credential.recipient?.email ? `mailto:${credential.recipient.email}` : undefined }),
          type: ['AchievementSubject'],
          // Only emitted when set, so a credential without it serializes byte
          // for byte as it always did. awardedDate is when the learning was
          // achieved (OB 3.0 AchievementSubject.awardedDate); issuanceDate
          // above is when this document was signed. They differ whenever
          // something earned earlier is recognised later.
          ...(credential.awardedDate ? { awardedDate: credential.awardedDate } : {}),
          // Per-criterion results, only when present. resultDescription is
          // the rubric snapshot stored with this credential (see
          // utils/ob3-results), not a live field of the achievement.
          ...(Array.isArray(credential.result) && credential.result.length > 0
            ? { result: credential.result }
            : {}),
          achievement: {
            id: `${baseUrl}/api/achievements/${credential.achievement.id}`,
            type: ['Achievement'],
            // What kind of achievement this is (OB 3.0 achievementType:
            // MicroCredential, Course, Diploma, CertificateOfCompletion...).
            // Stored on the achievement but never serialized before, so a
            // course and a micro-credential looked identical to a verifier.
            // Omitted when it is the generic default, so existing
            // credentials keep serializing as they did.
            ...(credential.achievement.achievementType && credential.achievement.achievementType !== 'Achievement'
              ? { achievementType: credential.achievement.achievementType }
              : {}),
            name: credential.achievement.name,
            description: credential.achievement.description,
            image: credential.achievement.image ? {
              id: credential.achievement.image.url.startsWith('http')
                ? credential.achievement.image.url
                : `${baseUrl}${credential.achievement.image.url}`,
              type: 'Image'
            } : undefined,
            criteria: credential.achievement.criteria
              ? { narrative: credential.achievement.criteria.narrative,
                  ...(fresh && credential.achievement.criteria.url ? { id: credential.achievement.criteria.url } : {}) }
              : (fresh ? {} : { narrative: 'Criteria not specified' }),
            ...(credential.achievement.alignment && credential.achievement.alignment.length > 0
              ? { [fresh ? 'alignment' : 'alignments']: credential.achievement.alignment.map(align => ({
                  ...(fresh ? { type: 'Alignment' } : {}),
                  targetName: align.targetName,
                  targetUrl: align.targetUrl,
                  targetDescription: align.targetDescription,
                  targetFramework: align.targetFramework,
                  targetCode: align.targetCode
                })) }
              : {}),
            ...(Array.isArray(credential.resultDescription) && credential.resultDescription.length > 0
              ? { resultDescription: credential.resultDescription }
              : {})
          }
        }
      }
      
      if (fresh) {
        obCredential.issuer = issuerProfile(strapi, signingDid!, credential.issuer)
        const subject = obCredential.credentialSubject
        Object.assign(subject, subjectClaims(credential.subjectMetadata0023))
        if (subject.name) subject.identifier.push({ type: 'IdentityObject', identityType: 'name', hashed: false, identityHash: subject.name })
        Object.assign(subject.achievement, achievementClaims(credential.achievementMetadata0023,
          subject.achievement.id, subject.achievement.criteria))
      }

      // Add evidence if available
      if (credential.evidence && credential.evidence.length > 0) {
        const evidenceTarget = fresh ? obCredential : obCredential.credentialSubject.achievement
        evidenceTarget.evidence = credential.evidence.map(ev => ({
          // OB 3.0: el id de la evidencia es la URL donde se consulta (p. ej. la
          // credencial de un paso de ruta); sin ella, el registro de evidencia.
          id: ev.url || `${baseUrl}/api/evidences/${ev.id}`,
          type: ['Evidence'],
          name: ev.name,
          description: ev.description,
          narrative: ev.narrative,
          genre: ev.genre,
          audience: ev.audience
        }))
      }
      
      // Add credentialStatus (Bitstring Status List, the W3C Recommendation
      // that superseded StatusList2021) if this credential has a slot in an
      // issuer status list. statusListCredential must be a dereferenceable
      // URL, not the list's internal urn:uuid -- GET on it (revocation-list
      // controller's findOne override) serves the actual
      // BitstringStatusListCredential document.
      if (credential.statusList && credential.statusListIndex != null) {
        const statusListCredentialUrl = `${baseUrl}/api/revocation-lists/${credential.statusList.id}`
        obCredential.credentialStatus = {
          id: `${statusListCredentialUrl}#${credential.statusListIndex}`,
          type: 'BitstringStatusListEntry',
          statusPurpose: credential.statusList.statusPurpose || 'revocation',
          statusListIndex: String(credential.statusListIndex),
          statusListCredential: statusListCredentialUrl
        }
      }

      // Add expiration date if available
      if (credential.expirationDate) {
        obCredential[fresh ? 'validUntil' : 'expirationDate'] = credential.expirationDate
      }

      // Strapi represents absent optional text fields as null. JSON-LD drops
      // nulls, but OB3's JSON schema rejects them (e.g. evidence.narrative).
      // Omit them before signing AND exporting, only for new documents.
      if (fresh) obCredential = JSON.parse(JSON.stringify(obCredential, (_key, value) => value === null ? undefined : value))
      
      // Add proof if available (use only the first proof object if array)
      if (!fresh && credential.proof && credential.proof.length > 0) {
        const p = credential.proof[0]
        obCredential.proof = {
          type: p.type,
          created: p.created,
          verificationMethod: p.verificationMethod,
          proofPurpose: p.proofPurpose,
          ...(p.jws ? { jws: p.jws } : { cryptosuite: p.cryptosuite, proofValue: p.proofValue })
        }
      }
      
      // Data Integrity for new issuances; existing documents are never re-signed.
      if (!obCredential.proof) {
        // Remove undefined/null url from issuer
        if (!obCredential.issuer.url) delete obCredential.issuer.url
        // Prepare payload for signing (full credential minus proof)
        const credentialPayload = { ...obCredential }
        delete credentialPayload.proof
        obCredential.proof = await strapi.service('api::credential.credential')
          .generateProof(credential.issuer.id, credentialPayload)
      } else {
        // Remove undefined/null url from issuer
        if (!obCredential.issuer.url) delete obCredential.issuer.url
      }
      
      return JSON.parse(JSON.stringify(obCredential))
    } catch (error) {
      console.error(`Error serializing credential: ${failureReason(error)}`)
      throw error
    }
  },
  
  /**
   * Import a credential from an Open Badges 3.0 Verifiable Credential format
   */
  async importCredential(vcData) {
    try {
      if (isLocalIssuerDid(strapi, vcData.issuer?.id || vcData.issuer)) {
        throw new Error('Credentials from a local issuer cannot be imported');
      }
      // Validate that this is an Open Badge Credential
      if (!vcData.type || !vcData.type.includes('OpenBadgeCredential')) {
        throw new Error('Not a valid Open Badge Credential')
      }
      
      // Check if the credential already exists
      const existingCredential = await strapi.db.query('api::credential.credential').findOne({
        where: { credentialId: vcData.id }
      })
      
      if (existingCredential) {
        throw new Error('Credential already exists')
      }

      // Imported credentials are someone else's claims: check the signature
      // before storing anything, or a forged document would sit in the
      // database looking like any other credential.
      const validation = await this.validateExternalCredential(vcData)
      if (!validation.verified) {
        const { code, error } = validation as { code?: string; error?: string }
        if (code) throw new Error(error || code)
        const failed = (validation.checks || []).filter((c) => c.result !== 'success').map((c) => c.check)
        throw new Error(`Credential failed verification (${failed.join(', ') || 'unknown'})`)
      }
      
      // Find or create the issuer profile
      let issuerId
      const issuerData = vcData.issuer
      
      if (issuerData) {
        const existingIssuer = await strapi.db.query('api::profile.profile').findOne({
          where: { did: issuerData.id }
        })
        
        if (existingIssuer) {
          // A profile with signing keys issues here: its credentials are
          // issued through this instance, never imported. Accepting one
          // would let an import pose as a local issuance.
          const localKeys = await strapi.db.query('api::issuer-key.issuer-key').count({
            where: { profile: existingIssuer.id },
          })
          if (localKeys > 0) {
            throw new Error('Credentials from a local issuer cannot be imported')
          }
          issuerId = existingIssuer.id
        } else {
          // Create a new issuer profile
          const newIssuer = await strapi.entityService.create('api::profile.profile', {
            data: {
              name: issuerData.name,
              url: issuerData.url,
              did: issuerData.id,
              profileType: 'Issuer',
              description: issuerData.description,
              publishedAt: new Date()
            }
          })
          issuerId = newIssuer.id
        }
      }
      
      // Find or create the achievement
      let achievementId
      const achievementData = vcData.credentialSubject?.achievement
      
      if (achievementData) {
        // Only reuse an achievement of this same (external) issuer: matching
        // on achievementId alone could hang the import on a local achievement.
        const existingAchievement = await strapi.db.query('api::achievement.achievement').findOne({
          where: { achievementId: achievementData.id, creator: issuerId ?? null }
        })
        
        if (existingAchievement) {
          achievementId = existingAchievement.id
        } else {
          // Create a new achievement
          const newAchievement = await strapi.entityService.create('api::achievement.achievement', {
            data: {
              name: achievementData.name,
              description: achievementData.description,
              achievementId: achievementData.id,
              achievementType: achievementData.type?.[0] || 'Achievement',
              creator: issuerId,
              publishedAt: new Date()
            }
          })
          achievementId = newAchievement.id
          
          // Create criteria if available
          if (achievementData.criteria) {
            await strapi.db.query('components_badge_criteria').create({
              data: {
                narrative: achievementData.criteria.narrative,
                url: achievementData.criteria.id
              }
            })
          }
        }
      }
      
      // Find or create the recipient profile
      let recipientId
      const recipientData = vcData.credentialSubject
      
      if (recipientData && recipientData.id) {
        const existingRecipient = await strapi.db.query('api::profile.profile').findOne({
          where: { did: recipientData.id }
        })
        
        if (existingRecipient) {
          recipientId = existingRecipient.id
        } else {
          // Create a new recipient profile
          const newRecipient = await strapi.entityService.create('api::profile.profile', {
            data: {
              name: recipientData.name || 'Unknown Recipient',
              did: recipientData.id,
              profileType: 'Recipient',
              publishedAt: new Date()
            }
          })
          recipientId = newRecipient.id
        }
      }

      // Create the credential
      const credentialData = {
        signedCredential: vcData,
        credentialId: vcData.id,
        type: vcData.type,
        name: vcData.name,
        description: vcData.description,
        issuanceDate: new Date(vcData.validFrom || vcData.issuanceDate),
        validFrom: new Date(vcData.validFrom || vcData.issuanceDate),
        expirationDate: vcData.validUntil || vcData.expirationDate ? new Date(vcData.validUntil || vcData.expirationDate) : null,
        proof: Array.isArray(vcData.proof) ? vcData.proof : [vcData.proof],
        ...(vcData.credentialSubject.awardedDate ? { awardedDate: new Date(vcData.credentialSubject.awardedDate) } : {}),
        ...(vcData.credentialSubject.result ? { result: vcData.credentialSubject.result } : {}),
        ...(vcData.credentialSubject.achievement?.resultDescription
          ? { resultDescription: vcData.credentialSubject.achievement.resultDescription } : {}),
        achievement: achievementId,
        issuer: issuerId,
        recipient: recipientId,
        revoked: false,
        publishedAt: new Date()
      }
      
      const credential = await strapi.entityService.create('api::credential.credential', {
        data: credentialData
      })
      
      // Add evidence if available
      if (vcData.credentialSubject?.achievement?.evidence) {
        for (const ev of vcData.credentialSubject.achievement.evidence) {
          await strapi.entityService.create('api::evidence.evidence', {
            data: {
              name: ev.name,
              description: ev.description,
              narrative: ev.narrative,
              genre: ev.genre,
              audience: ev.audience,
              url: ev.id,
              credential: credential.id,
              publishedAt: new Date()
            }
          })
        }
      }
      
      // Return the imported credential
      return credential
    } catch (error) {
      console.error('Error importing credential:', error)
      throw error
    }
  }
})
