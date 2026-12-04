// ESM-only packages without type declarations (verifier-core ships its own).
declare module '@digitalbazaar/ecdsa-multikey' { export const from: any }
declare module '@digitalbazaar/ecdsa-sd-2023-cryptosuite' { export const createVerifyCryptosuite: any }
declare module '@digitalcredentials/data-integrity' { export const DataIntegrityProof: any }
declare module '@digitalcredentials/eddsa-rdfc-2022-cryptosuite' { export const cryptosuite: any }
declare module '@interop/ecdsa-signature/ecdsa-rdfc-2019' { export const ecdsaRdfc2019: any }
// Merges with src/types/data-integrity.d.ts: did:key resolution needs `from` too.
declare module '@digitalbazaar/ed25519-multikey' { export const from: any }
