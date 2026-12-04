# Open Badges Implementation

## Spec version

Explicitly **Open Badges 3.0** (IMS Global), layered on **W3C Verifiable
Credentials v2**. Confirmed by the `@context` array used everywhere a credential
is serialized:

```json
[
  "https://www.w3.org/ns/credentials/v2",
  "https://purl.imsglobal.org/spec/ob/v3p0/context-3.0.3.json"
]
```

There is no OBv2 support (no "badge baking" into PNG metadata — see
[strapi-and-credentials.md](./strapi-and-credentials.md#certificates)).

## Where it's implemented

Everything lives in
`src/backend/src/api/credential/services/open-badge.ts`, plus signing helpers
duplicated in `credential.ts` (see below).

### `serializeCredential(credentialId)`

Builds the full OBv3 `VerifiableCredential` / `OpenBadgeCredential` object from
a stored `credential` row:

- `@context`, `id` (= the stored `credentialId`, a `urn:uuid:...` string), `type: ['VerifiableCredential', 'OpenBadgeCredential']`
- `issuer`: for a new issuance, the platform's `did:web` (`utils/issuer-did.ts`,
  host from `ISSUER_DID_WEB_HOST` or the public URL) with the profile's name and
  URL; legacy credentials kept `{ id: '<baseUrl>/api/profiles/<issuerId>/issuer', ... }`
- `validFrom` (new issuances) / `issuanceDate` (legacy)
- `credentialSubject.id` = `mailto:<recipient email>` (if the recipient has an email)
- `credentialSubject.achievement`: `id`, `type: ['Achievement']`, `name`, `description`, `image`, `criteria.narrative`, and `alignments[]` (mapped from the `alignment` component) if present
- `credentialSubject.achievement.evidence[]` if the credential has evidence
- `credentialStatus` (`BitstringStatusListEntry`, `statusPurpose: revocation`)
  if the credential has a slot in an issuer revocation list; the list is a
  signed `BitstringStatusListCredential` at `/api/revocation-lists/<id>` — see
  [strapi-and-credentials.md](./strapi-and-credentials.md#revocation)
- `validUntil` (new issuances) / `expirationDate` (legacy) if set
- `proof`: reuses the credential's stored proof if present; **otherwise signs
  the object on the fly** right here (see "Signing" below) — meaning
  `serializeCredential` can itself produce a new signature at read time, not
  just at issuance time, if the DB row somehow lacks a `proof`.

### `validateExternalCredential(credential)` / `validateCredentialFormat(credential)`

Used when someone submits an OBv3 credential for verification
(`POST /api/credentials/validate`) or import. The format check comes first:
has `id`, `type` including both `VerifiableCredential` and
`OpenBadgeCredential`, `issuer`, `credentialSubject`, and `validFrom` or
`issuanceDate` (valid dates). Then one of three paths, by issuer and proof:

| Credential | Path |
|---|---|
| `DataIntegrityProof` (any supported cryptosuite) or `Ed25519Signature2020` with `proofValue`, issued by **another** issuer | `utils/external-verification` → verifier-core (see [Verification of other issuers' credentials](#verification-of-other-issuers-credentials)) |
| `DataIntegrityProof` from **this instance's** DID | `utils/data-integrity.ts`: `eddsa-rdfc-2022` against the local DID document, local status lists from the database, no network |
| Compact JWS (`proof.jws`) | JWS path: `jose` Ed25519 verification against the declared verification method (local key, HTTPS URL or `did:web`, fetched through the SSRF filter) |

Which DIDs count as local is decided in one function,
`utils/external-verification/local-issuer.ts` (`isLocalIssuerDid`).

### `importCredential(vcData)`

The reverse direction: takes an external OBv3 VC JSON and find-or-creates local
`profile` (issuer, keyed by `did`), `achievement` (keyed by
`achievementId`), `credential`, and `evidence` rows from it. This is the closest
thing in the codebase to an interoperability/import feature.

## Signing

- **New issuances: W3C Data Integrity, `eddsa-rdfc-2022`.**
  `utils/data-integrity.ts`'s `signCredential()` signs with
  `@digitalbazaar/data-integrity` + `@digitalbazaar/eddsa-rdfc-2022-cryptosuite`
  (RDF Dataset Canonicalization, Ed25519), with JSON-LD contexts from an
  offline allowlist. Proof shape:
  `{ type: 'DataIntegrityProof', cryptosuite: 'eddsa-rdfc-2022', created, verificationMethod: '<did:web>#key-<issuerKeyId>', proofPurpose: 'assertionMethod', proofValue }`.
  The issuer is the platform's `did:web`; its DID document
  (`GET /api/issuer/did.json`, served by the frontend at
  `/.well-known/did.json`) lists every active and retired key as a
  `Multikey`, so credentials signed before a rotation still verify.
- **Legacy proofs: compact JWS.** Credentials signed before the switch, and
  CLR envelopes (`generateLegacyProof()`), carry
  `{ type: 'Ed25519Signature2020', created, verificationMethod: '<baseUrl>/api/profiles/<id>/keys/<keyId>', proofPurpose: 'assertionMethod', jws }`
  — a `jose` `SignJWT` (`EdDSA`) over the payload, stored as `proof.jws`. The
  type name is historical: it is not a Linked Data `Ed25519Signature2020`
  proof, and only this JWS path verifies it.
- **Key: per-issuer, generated on first use.** `src/backend/src/api/profile/services/issuer-keys.ts`'s
  `getOrCreateKeyPair(profileId)` is the single place a signing key is
  loaded from — both `credential.ts`'s `generateProof()` and
  `open-badge.ts`'s on-the-fly signing branch in `serializeCredential()`
  call it. On an issuer's first credential, it generates an Ed25519
  keypair (`jose.generateKeyPair('EdDSA', { crv: 'Ed25519' })`), encrypts
  the private key (AES-256-GCM, keyed by `ENCRYPTION_KEY` — see
  `utils/key-encryption.ts`) into a new `issuer-key` row (see
  [backend.md](./backend.md#content-types) — this content type has **no
  REST routes at all**, so it's unreachable except from server-side code),
  and mirrors the public JWK onto `profile.publicKey` so it's discoverable
  the normal Open Badges way. Every issuer now has its own key; the
  previous single-shared-key design is gone.
- **The old single-shared-key env var, `ED25519_PRIVATE_KEY_PKCS8`, is no
  longer read anywhere.** It's left defined (with a comment marking it
  legacy) in `docker-compose.yml` only so old container envs referencing it
  don't error.
- A real dev private/public keypair is still committed to the repo root
  (`ed25519-private.pem`, `ed25519-public.pem`) from the old design — it's
  unused now, just not yet deleted.

## Verification

`src/backend/src/api/credential/services/verification.ts`'s
`verifyCredential()` → `processCredentialResult()` checks, in order:

1. `credential.revoked` boolean.
2. `credential.expirationDate` vs now.
3. `verifyProof(credential)`.

`verifyProof()` performs real cryptographic verification:

- **`DataIntegrityProof`** (the stored `signedCredential`): through
  `verifySignedDocument()` in `utils/external-verification`. For this
  instance's DID, `eddsa-rdfc-2022` against the local DID document, then a
  check that the signing key belongs to the stored issuer profile. For an
  imported credential of another issuer, verifier-core (below). In both cases
  the stored row must match the signed payload (`signedContentCheck`).
- **JWS** (legacy): structural checks (required fields, a valid
  `proofPurpose`, not absurdly old), then `jose.jwtVerify(proof.jws, key)`
  against the issuer's current key and every retired one on the profile. A
  `proofValue`-only legacy proof (no `jws`, no `DataIntegrityProof` type) is
  rejected as non-verifiable — see
  [known-issues-and-dev-notes.md](./known-issues-and-dev-notes.md) item 1.

### Verification of other issuers' credentials

`src/backend/src/utils/external-verification/` (ADR 0029 in UDGPlus,
decisión 0012 in Potencia Común). Server side only, with
`@digitalcredentials/verifier-core` **2.0.0-beta.1** (exact pin; 1.0.0-beta.11
hard-codes a document loader that downloads any context and cannot take
`ecdsa-sd-2023`).

**Instance switch: `EXTERNAL_VERIFICATION_ENABLED`** (backend environment,
**off by default**; `true`, `1`, `yes` or `on` turn it on, anything else,
including a typo, leaves it off; read on every call, restart the backend after
changing it). While it is off, a Data Integrity or `Ed25519Signature2020`
credential of another issuer is not verified and nothing remote is read (no DID
document, JSON-LD context or status list). `POST /api/credentials/validate`,
and the portal verification of a stored imported credential answer with a
normal result, never a 500 and never `verified` (the import refuses with the
same message, HTTP 400):
`{ verified: false, code: 'external_verification_disabled', error: 'Verification of external credentials is disabled on this instance', checks: [{ check: 'proof', result: 'skipped', ... }] }`.
`code` is the stable value to branch on. Credentials of this instance's own DID
(`isLocalIssuerDid`) are verified exactly the same with the switch on or off,
and so are this instance's legacy JWS credentials (issuer under
`<server.url>/api/profiles/`). Any other issuer, whatever its proof, gets the
answer above while the switch is off.

- **Cryptosuites:** `eddsa-rdfc-2022`, `ecdsa-sd-2023`
  (`@digitalbazaar/ecdsa-sd-2023-cryptosuite` 3.4.1), `ecdsa-rdfc-2019`
  (P-256/P-384) and Linked Data `Ed25519Signature2020`.
- **`ecdsa-sd-2023`:** only *derived* proofs (what a holder presents after
  selective disclosure) are verifiable. A *base* proof is the holder's copy;
  it is reported as such, with the instruction to present a derived
  credential. Changing, adding or removing a claim breaks the derived proof.
- **Keys:** `did:key` (Ed25519 `z6Mk`, P-256 `zDna`, P-384 `z82L`) computed
  locally; `did:web` fetched through the SSRF filter. The credential's issuer
  must be the controller of the signing key and list it under
  `assertionMethod`.
- **Strict profile, checked before anything else.** The signature covers the
  RDF graph while the checks read JSON properties, so anything that could let
  the two disagree is refused: `@context` entries that are not URLs of the
  closed list (inline or nested contexts), JSON-LD keywords (`@type`, `@id`…)
  inside the document, more than one proof, and status entries other than
  `BitstringStatusListEntry` with `statusPurpose` `revocation` or `suspension`
  (at most three).
- **Status:** only the `https` status list URLs the credential declares may
  be fetched. The list must identify itself with that URL (`id`), be issued by
  the credential's issuer, and inflate to at most 2 MiB. A declared status
  that cannot be checked fails verification; `not_revoked` errors carry a
  `reason` (`revoked`, `suspended`, `unavailable`, `issuer_mismatch`) and the
  portal calls a credential revoked only for `revoked`.
- **Known limits (deliberate):** status lists delegated to another issuer and
  credentials with several proofs (proof sets) are refused; property names
  must be terms of the closed contexts (no full or compact IRIs as keys).
- **Not fetched at all:** JSON-LD contexts outside the bundled set (an unknown
  context fails verification), JSON schemas and issuer registries named by the
  credential.
- **Result:** `{ verified, proof, issuer, checks, error }`, where `checks` is
  always, in order, `format`, `proof`, `issuer`, `valid_from`, `expiration`,
  `not_revoked`, each `success`, `error`, `warning` or `skipped` with a short
  reason; `error` repeats the first failure. Nothing in it names the instance.

See [security.md](./security.md#outbound-requests-ssrf) for the network rules.

## Endorsements

The `endorsement` content type mirrors the OBv3 Endorsement Credential shape
(`endorser`, `endorsedObject`, `claim`, `proof`) and has a controller `verify`
route (`endorsement-verify.ts`), but no dedicated serialization/signing service
comparable to `open-badge.ts` — it's less built out than `credential`.
