/**
 * JSON-LD document loader for credentials signed elsewhere.
 *
 * Closed list: JSON-LD contexts come only from the copies bundled in
 * `@digitalcredentials/security-document-loader` (VC 1.1/2.0, Data Integrity,
 * Multikey, DID, Ed25519 2020, Bitstring Status List, Open Badges 3.0.x...).
 * An unknown context is an error, never a download.
 *
 * Remote reads, all through `safeFetchJson` and a small time-bounded cache:
 * - `did:web` documents (and the verification methods inside them);
 * - the status list credentials the credential itself declares, nothing else.
 * `did:key` is computed locally. A DID the instance itself publishes is
 * answered by `resolveLocalDid`, without the network.
 */
import { gunzipSync } from 'node:zlib'
import { didWebDocumentUrl } from '../did-web'
import { safeFetchJson } from './safe-fetch'

export type JsonFetcher = (url: string) => Promise<any>
export type LocalDidResolver = (did: string) => Promise<any | null>

export interface ExternalLoaderOptions {
  /** Status list URLs declared by the credential under verification. */
  remoteDocuments?: Iterable<string>
  fetchJson?: JsonFetcher
  resolveLocalDid?: LocalDidResolver
  /** Test vectors only: extra contexts added to the closed list. */
  extraContexts?: Record<string, any>
}

const CACHE_TTL_MS = 5 * 60 * 1000
const CACHE_MAX_ENTRIES = 256
const CACHE_MAX_BYTES = 8 * 1024 * 1024
/** Remote reads one verification may trigger (DID documents + status lists). */
export const MAX_REMOTE_READS = 6
/** Largest decompressed Bitstring status list accepted (16 Mi entries). */
export const MAX_STATUS_LIST_BYTES = 2 * 1024 * 1024

const cache = new Map<string, { expires: number; bytes: number; value: Promise<any> }>()
let cachedBytes = 0
const evict = (url: string) => {
  const entry = cache.get(url)
  if (!entry) return
  cachedBytes -= entry.bytes
  cache.delete(url)
}

/** Remote documents are cached briefly (bounded by count and size) so one
 * credential cannot make the server repeat a fetch. */
export function cachedFetchJson(fetchJson: JsonFetcher): JsonFetcher {
  return url => {
    const now = Date.now()
    const hit = cache.get(url)
    if (hit && hit.expires > now) return hit.value.then(value => structuredClone(value))
    evict(url)
    const entry = { expires: now + CACHE_TTL_MS, bytes: 0, value: fetchJson(url) }
    cache.set(url, entry)
    // Count entries on admission (pending ones too) and bytes once resolved.
    while (cache.size > CACHE_MAX_ENTRIES) evict(cache.keys().next().value)
    entry.value.then(value => {
      if (cache.get(url) !== entry) return
      try {
        entry.bytes = Buffer.byteLength(JSON.stringify(value ?? null))
      } catch {
        evict(url)
        return
      }
      cachedBytes += entry.bytes
      while (cachedBytes > CACHE_MAX_BYTES && cache.size) evict(cache.keys().next().value)
    }).catch(() => { if (cache.get(url) === entry) evict(url) })
    return entry.value.then(result => structuredClone(result))
  }
}

export function clearExternalDocumentCache() {
  cache.clear()
  cachedBytes = 0
}

/** Remote documents may only use bundled contexts, as plain URLs, wherever a
 * context appears (DID documents repeat it on each verification method). */
function assertClosedContexts(document: any, known: (url: string) => boolean, what: string) {
  const stack: any[] = [document]
  let nodes = 0
  while (stack.length) {
    const value = stack.pop()
    if (++nodes > 20000) throw new Error(`The ${what} is too large`)
    if (!value || typeof value !== 'object') continue
    for (const [key, child] of Object.entries(value)) {
      if (key === '@context') {
        const contexts = [].concat(child ?? [])
        if (contexts.some(context => typeof context !== 'string' || !known(context))) {
          throw new Error(`The ${what} uses a JSON-LD context outside the closed list`)
        }
      } else stack.push(child)
    }
  }
}

/** A status list must say it is the list at that URL, and must not inflate
 * beyond a sane size (the decompression happens later, inside the library). */
export function assertStatusList(url: string, document: any) {
  if (document?.id !== url) throw new Error('The status list does not identify itself as the declared URL')
  const encoded = document?.credentialSubject?.encodedList
  if (typeof encoded !== 'string' || encoded.length > 2 * 1024 * 1024) throw new Error('The status list has no usable encodedList')
  const base64url = encoded.startsWith('u') ? encoded.slice(1) : encoded
  try {
    gunzipSync(Buffer.from(base64url, 'base64url'), { maxOutputLength: MAX_STATUS_LIST_BYTES })
  } catch {
    throw new Error('The status list is not a valid gzip bitstring of acceptable size')
  }
}

const defaultFetchJson: JsonFetcher = async url => (await safeFetchJson(url, {
  accept: 'application/did+ld+json, application/did+json, application/vc+ld+json, application/ld+json, application/json',
})).body

let staticLoaderPromise: Promise<{ load: (url: string) => Promise<any>; urls: string[] }> | undefined

/** The bundled contexts, built once. No protocol handler: nothing is fetched. */
function staticContexts() {
  staticLoaderPromise ??= (async () => {
    const { securityLoader } = await import('@digitalcredentials/security-document-loader')
    const loader = securityLoader({ fetchRemoteContexts: false })
    // Its default DID resolver would fetch did:web itself; DIDs are resolved
    // below instead, so this one only ever refuses.
    loader.setDidResolver({ get: async () => { throw new Error('DID resolution is not done by the context loader') } })
    // Multikey (P-256/P-384/Ed25519 keys in DID documents) is not in that bundle.
    const multikey = await import('@digitalbazaar/multikey-context')
    for (const [url, context] of multikey.contexts) loader.addStatic(url, context)
    const urls = [...((loader as any).documents as Map<string, unknown>).keys()]
    const built = loader.build()
    return { load: async (url: string) => built(url), urls }
  })()
  return staticLoaderPromise
}

/** The context URLs the external verifier accepts (for documentation and tests). */
export async function bundledContextUrls(): Promise<string[]> {
  return (await staticContexts()).urls
}

const contextsBySuite: Record<string, string> = {
  Ed25519VerificationKey2020: 'https://w3id.org/security/suites/ed25519-2020/v1',
  Multikey: 'https://w3id.org/security/multikey/v1',
}

/** The node a DID URL names inside its DID document, in its own context. */
export function didDocumentNode(document: any, id: string) {
  const relations = ['verificationMethod', 'assertionMethod', 'authentication', 'capabilityInvocation',
    'capabilityDelegation', 'keyAgreement']
  for (const relation of relations) {
    const entries = [].concat(document?.[relation] || [])
    const match = entries.find((entry: any) => entry && typeof entry === 'object' && entry.id === id)
    if (match) {
      const context = contextsBySuite[(match as any).type] || document['@context']
      return { '@context': structuredClone(context), ...structuredClone(match) }
    }
  }
  throw new Error(`The DID document has no entry ${id}`)
}

let didKeyDriverPromise: Promise<any> | undefined
function didKeyDriver() {
  didKeyDriverPromise ??= (async () => {
    const didKey = await import('@digitalcredentials/did-method-key')
    const Ed25519Multikey = await import('@digitalbazaar/ed25519-multikey')
    const EcdsaMultikey = await import('@digitalbazaar/ecdsa-multikey')
    const driver = didKey.driver()
    driver.use({ multibaseMultikeyHeader: 'z6Mk', fromMultibase: Ed25519Multikey.from })
    // P-256 (zDna) and P-384 (z82L) keys: ecdsa-sd-2023 / ecdsa-rdfc-2019.
    for (const header of ['zDna', 'z82L']) driver.use({ multibaseMultikeyHeader: header, fromMultibase: EcdsaMultikey.from })
    return driver
  })()
  return didKeyDriverPromise
}

export async function externalDocumentLoader(options: ExternalLoaderOptions = {}) {
  const statics = await staticContexts()
  const cachedFetch = cachedFetchJson(options.fetchJson ?? defaultFetchJson)
  // The budget counts distinct documents: the same list or DID document
  // read again during one verification costs nothing.
  const seen = new Map<string, Promise<any>>()
  const fetchJson: JsonFetcher = url => {
    if (!seen.has(url)) {
      if (seen.size >= MAX_REMOTE_READS) return Promise.reject(new Error('Too many remote documents for one credential'))
      seen.set(url, cachedFetch(url))
    }
    return seen.get(url)!.then(value => structuredClone(value))
  }
  const remote = new Set(options.remoteDocuments || [])
  const extra = new Map(Object.entries(options.extraContexts || {}))
  const bundled = new Set(statics.urls)
  const known = (context: string) => bundled.has(context) || extra.has(context)
  const wrap = (url: string, document: any) => ({ contextUrl: null, documentUrl: url, document })

  return async (url: string) => {
    if (typeof url !== 'string' || url.length > 2048) throw new Error('Invalid document URL')
    if (extra.has(url)) return wrap(url, structuredClone(extra.get(url)))
    if (url.startsWith('did:')) {
      const [did] = url.split('#', 1)
      const local = options.resolveLocalDid ? await options.resolveLocalDid(did) : null
      if (local) {
        if (local.id !== did) throw new Error('Local DID document does not match the DID')
        return wrap(url, url === did ? structuredClone(local) : didDocumentNode(local, url))
      }
      if (url.startsWith('did:key:')) {
        return wrap(url, await (await didKeyDriver()).get({ url }))
      }
      if (url.startsWith('did:web:')) {
        const location = didWebDocumentUrl(did)
        let document
        try {
          document = await fetchJson(location)
        } catch (error) {
          const wrapped: any = new Error(`The DID document of ${did} could not be read from ${location}: ${(error as Error).message}`)
          wrapped.cause = error
          throw wrapped
        }
        if (document?.id !== did) throw new Error(`The DID document does not describe ${did}`)
        assertClosedContexts(document, known, 'DID document')
        return wrap(url, url === did ? document : didDocumentNode(document, url))
      }
      throw new Error(`Unsupported DID method: ${did.split(':').slice(0, 2).join(':')}`)
    }
    try {
      return await statics.load(url)
    } catch {
      // Not a bundled context: only the credential's own status lists may be read.
    }
    if (remote.has(url)) {
      const list = await fetchJson(url)
      assertClosedContexts(list, known, 'status list')
      assertStatusList(url, list)
      return wrap(url, list)
    }
    throw new Error(`Document is not in the closed list of contexts: ${url}`)
  }
}
