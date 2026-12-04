// Regenerates the ecdsa-sd-2023 Open Badges fixtures used by the external
// verification tests. Offline: contexts come from the bundled loader only.
//
//   node scripts/qa/ecdsa-sd-fixtures.mjs
//
// The P-256 base key is the published W3C test key material
// (vc-di-ecdsa TestVectors/ecdsa-sd-2023/SDKeyMaterial.json), never a real
// issuer key. The HMAC key and ECDSA signatures are random, so each run writes
// new bytes; the committed files are the reference.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import * as EcdsaMultikey from '@digitalbazaar/ecdsa-multikey'
import { createSignCryptosuite, createDiscloseCryptosuite } from '@digitalbazaar/ecdsa-sd-2023-cryptosuite'
import { DataIntegrityProof } from '@digitalbazaar/data-integrity'
import jsigs from 'jsonld-signatures'
import { securityLoader } from '@digitalcredentials/security-document-loader'

const out = new URL('../../src/utils/__tests__/fixtures/ecdsa-sd-2023/', import.meta.url)
mkdirSync(out, { recursive: true })
const material = JSON.parse(readFileSync(new URL('w3c-sd-key-material.json', out), 'utf8'))
const loader = securityLoader({ fetchRemoteContexts: false }).build()
const documentLoader = async url => {
  if (url.startsWith('did:')) throw new Error(`No DID resolution while signing: ${url}`)
  return loader(url)
}
const { AssertionProofPurpose } = jsigs.purposes

async function issue(issuer, verificationMethodId) {
  const { publicKeyMultibase, secretKeyMultibase } = material.baseKeyPair
  const keyPair = await EcdsaMultikey.from({
    '@context': 'https://w3id.org/security/multikey/v1', type: 'Multikey',
    id: verificationMethodId, controller: issuer, publicKeyMultibase, secretKeyMultibase,
  })
  const credential = {
    '@context': ['https://www.w3.org/ns/credentials/v2',
      'https://purl.imsglobal.org/spec/ob/v3p0/context-3.0.3.json'],
    id: 'urn:uuid:3f7b1a52-6a0e-4f0e-9a2b-5c1d6e7f8a90',
    type: ['VerifiableCredential', 'OpenBadgeCredential'],
    name: 'Selective disclosure example badge',
    issuer: { id: issuer, type: ['Profile'], name: 'Example issuer' },
    validFrom: '2026-01-15T00:00:00Z',
    validUntil: '2036-01-15T00:00:00Z',
    credentialSubject: {
      type: ['AchievementSubject'],
      identifier: [{ type: 'IdentityObject', identityHash: 'learner@example.test',
        identityType: 'emailAddress', hashed: false }],
      achievement: {
        id: 'urn:uuid:7c8d9e0f-1a2b-4c3d-8e4f-5a6b7c8d9e0f',
        type: ['Achievement'], name: 'Example achievement',
        description: 'An achievement used only by automated tests.',
        criteria: { narrative: 'Complete the example task.' },
      },
    },
  }
  const sign = createSignCryptosuite({
    mandatoryPointers: ['/issuer', '/validFrom', '/validUntil', '/name', '/credentialSubject/type',
      '/credentialSubject/achievement'],
  })
  const base = await jsigs.sign(structuredClone(credential), {
    suite: new DataIntegrityProof({ signer: keyPair.signer(), cryptosuite: sign }),
    purpose: new AssertionProofPurpose(), documentLoader,
  })
  const derived = await jsigs.derive(base, {
    suite: new DataIntegrityProof({ cryptosuite: createDiscloseCryptosuite({ selectivePointers: [] }) }),
    purpose: new AssertionProofPurpose(), documentLoader,
  })
  const disclosed = await jsigs.derive(base, {
    suite: new DataIntegrityProof({ cryptosuite: createDiscloseCryptosuite({
      selectivePointers: ['/credentialSubject/identifier'] }) }),
    purpose: new AssertionProofPurpose(), documentLoader,
  })
  return { base, derived, disclosed }
}

const didKey = `did:key:${material.baseKeyPair.publicKeyMultibase}`
const keyVector = await issue(didKey, `${didKey}#${material.baseKeyPair.publicKeyMultibase}`)
const didWeb = 'did:web:badges.other-issuer.example'
const webVector = await issue(didWeb, `${didWeb}#key-p256`)
const write = (name, value) => writeFileSync(new URL(name, out), `${JSON.stringify(value, null, 2)}\n`)
write('ob3-did-key-base.json', keyVector.base)
write('ob3-did-key-derived.json', keyVector.derived)
write('ob3-did-key-disclosed.json', keyVector.disclosed)
write('ob3-did-web-derived.json', webVector.disclosed)
write('ob3-did-web-did.json', {
  '@context': ['https://www.w3.org/ns/did/v1', 'https://w3id.org/security/multikey/v1'],
  id: didWeb,
  verificationMethod: [{ id: `${didWeb}#key-p256`, type: 'Multikey', controller: didWeb,
    publicKeyMultibase: material.baseKeyPair.publicKeyMultibase }],
  assertionMethod: [`${didWeb}#key-p256`],
})
console.log('ecdsa-sd-2023 fixtures written to', out.pathname)
