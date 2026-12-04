/**
 * Outbound HTTPS for verifying other issuers' credentials.
 *
 * A credential chooses the URLs it makes us fetch (did:web documents, status
 * lists, verification methods), so every remote read goes through here and
 * can only reach a public HTTPS server:
 *
 * - `https:` on port 443 only; no credentials in the URL; no `localhost`,
 *   `*.localhost`, `*.local`, `*.internal` or single-label names.
 * - The name is resolved once, *every* address must be public unicast (no
 *   private, loopback, link-local incl. 169.254.169.254, CGNAT, multicast,
 *   reserved, NAT64/6to4/Teredo, IPv4-mapped private...), and the connection
 *   is pinned to the checked address, so a DNS answer that changes between
 *   check and use (rebinding) is never connected to.
 * - Redirects are followed by hand, at most three, and each hop is checked
 *   the same way before it is requested.
 * - A total deadline, a body size cap, JSON only.
 */
import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpsRequest } from 'node:https'
import ipaddr from 'ipaddr.js'

export type SafeFetchErrorCode = 'blocked_url' | 'blocked_address' | 'dns' | 'http_status'
  | 'too_large' | 'timeout' | 'redirects' | 'not_json' | 'network'

export class SafeFetchError extends Error {
  readonly code: SafeFetchErrorCode
  readonly url: string
  constructor(code: SafeFetchErrorCode, url: string, message: string) {
    super(message)
    this.name = 'SafeFetchError'
    this.code = code
    this.url = url
  }
}

export interface ResolvedAddress { address: string; family: number }
export type LookupAll = (hostname: string) => Promise<ResolvedAddress[]>

export interface SafeFetchOptions {
  accept?: string
  maxBytes?: number
  timeoutMs?: number
  maxRedirects?: number
  /** Injected in tests; defaults to the system resolver. */
  lookup?: LookupAll
  /** Injected in tests; defaults to `node:https` request. */
  request?: typeof httpsRequest
}

export const SAFE_FETCH_DEFAULTS = Object.freeze({ maxBytes: 1024 * 1024, timeoutMs: 8000, maxRedirects: 3 })

const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.lan']

// ipaddr.js calls these IPv6 ranges plain "unicast"; none is a public server.
const IPV6_NOT_PUBLIC = ['64:ff9b:1::/48', '2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20', '5f00::/16']
  .map(range => ipaddr.parseCIDR(range))

/** Only globally routable unicast addresses are acceptable destinations. */
export function isPublicAddress(address: string): boolean {
  try {
    const parsed = ipaddr.process(address)
    if (parsed.range() !== 'unicast') return false
    if (parsed.kind() === 'ipv6') {
      // Global unicast is 2000::/3; this also rules out site-local fec0::/10.
      if (!parsed.match(ipaddr.parseCIDR('2000::/3'))) return false
      if (IPV6_NOT_PUBLIC.some(range => parsed.match(range))) return false
    }
    return true
  } catch {
    return false
  }
}

/** Throws unless `raw` is an https URL a verifier may contact. */
export function assertSafeUrl(raw: string | URL): URL {
  let url: URL
  try {
    url = new URL(String(raw))
  } catch {
    throw new SafeFetchError('blocked_url', String(raw), 'Not a valid URL')
  }
  const fail = (why: string) => { throw new SafeFetchError('blocked_url', url.href, why) }
  if (url.protocol !== 'https:') fail('Only https URLs are fetched')
  if (url.username || url.password) fail('URLs with credentials are not fetched')
  if (url.port && url.port !== '443') fail('Only the default https port is allowed')
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '')
  if (ipaddr.isValid(host)) {
    if (!isPublicAddress(host)) fail('The address is not public')
    return url
  }
  if (!host.includes('.') || host === 'localhost' || BLOCKED_SUFFIXES.some(suffix => host.endsWith(suffix))) {
    fail('The host name is not public')
  }
  return url
}

const systemLookup: LookupAll = async hostname =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map(({ address, family }) => ({ address, family }))

/** Resolve and require every answer to be public, so no answer can be internal. */
export async function resolvePublic(url: URL, lookup: LookupAll = systemLookup, signal?: AbortSignal): Promise<ResolvedAddress> {
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (ipaddr.isValid(host)) return { address: host, family: ipaddr.parse(host).kind() === 'ipv6' ? 6 : 4 }
  let addresses: ResolvedAddress[]
  // The deadline covers DNS too: a slow resolver must not hold the request.
  const aborted = new Promise<never>((_, reject) => {
    if (!signal) return
    const fail = () => reject(new SafeFetchError('timeout', url.href, 'The request timed out'))
    if (signal.aborted) fail(); else signal.addEventListener('abort', fail, { once: true })
  })
  try {
    addresses = await Promise.race([lookup(host), aborted])
  } catch (error) {
    if (error instanceof SafeFetchError) throw error
    throw new SafeFetchError('dns', url.href, 'The host name could not be resolved')
  }
  if (!addresses.length) throw new SafeFetchError('dns', url.href, 'The host name could not be resolved')
  if (addresses.some(({ address }) => !isPublicAddress(address))) {
    throw new SafeFetchError('blocked_address', url.href, 'The host name resolves to a non-public address')
  }
  return addresses[0]
}

interface HopResult { status: number; location?: string; body?: Buffer }

function requestOnce(url: URL, pinned: ResolvedAddress, options: Required<Pick<SafeFetchOptions, 'accept' | 'maxBytes'>>
  & { request: typeof httpsRequest; signal: AbortSignal }): Promise<HopResult> {
  return new Promise((resolve, reject) => {
    const req = options.request(url, {
      method: 'GET',
      agent: false,
      headers: { Accept: options.accept, 'Accept-Encoding': 'identity' },
      // Connect to the address that was checked, never to a fresh answer.
      lookup: ((_host: string, opts: any, callback: any) => opts?.all
        ? callback(null, [pinned]) : callback(null, pinned.address, pinned.family)) as any,
      signal: options.signal,
    }, response => {
      const status = response.statusCode || 0
      // Bodies that are not read are not drained either: close the socket.
      if (status >= 300 && status < 400) {
        response.destroy()
        resolve({ status, location: response.headers.location })
        return
      }
      if (status !== 200) {
        response.destroy()
        resolve({ status })
        return
      }
      const declared = Number(response.headers['content-length'])
      if (Number.isFinite(declared) && declared > options.maxBytes) {
        req.destroy()
        reject(new SafeFetchError('too_large', url.href, 'The response is too large'))
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      response.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > options.maxBytes) {
          req.destroy()
          reject(new SafeFetchError('too_large', url.href, 'The response is too large'))
        } else chunks.push(chunk)
      })
      response.on('error', error => reject(error))
      response.on('end', () => resolve({ status, body: Buffer.concat(chunks) }))
    })
    req.on('error', error => reject(error))
    req.end()
  })
}

// Outbound verification requests in flight, process-wide.
const MAX_CONCURRENT = 8
const MAX_WAITING = 64
let inFlight = 0
const waiting: Array<() => void> = []
async function withSlot<T>(url: string, signal: AbortSignal, task: () => Promise<T>): Promise<T> {
  if (inFlight >= MAX_CONCURRENT) {
    if (waiting.length >= MAX_WAITING) throw new SafeFetchError('network', url, 'Too many verification requests in progress')
    await new Promise<void>((resolve, reject) => {
      const ready = () => { signal.removeEventListener('abort', give_up); resolve() }
      const give_up = () => {
        const index = waiting.indexOf(ready)
        if (index >= 0) waiting.splice(index, 1)
        reject(new SafeFetchError('timeout', url, 'The request timed out'))
      }
      waiting.push(ready)
      signal.addEventListener('abort', give_up, { once: true })
    })
  }
  inFlight++
  try {
    return await task()
  } finally {
    inFlight--
    waiting.shift()?.()
  }
}

/** GET a JSON document from a public HTTPS server. Returns the parsed body and the final URL.
 * The deadline starts now: time waiting for a free slot counts too. */
export async function safeFetchJson(raw: string, options: SafeFetchOptions = {}): Promise<{ url: string; body: any }> {
  assertSafeUrl(raw)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? SAFE_FETCH_DEFAULTS.timeoutMs)
  try {
    return await withSlot(raw, controller.signal, () => fetchJsonNow(raw, options, controller))
  } finally {
    clearTimeout(timer)
  }
}

async function fetchJsonNow(raw: string, options: SafeFetchOptions, controller: AbortController): Promise<{ url: string; body: any }> {
  const maxBytes = options.maxBytes ?? SAFE_FETCH_DEFAULTS.maxBytes
  const maxRedirects = options.maxRedirects ?? SAFE_FETCH_DEFAULTS.maxRedirects
  const accept = options.accept ?? 'application/json, application/ld+json'
  const request = options.request ?? httpsRequest
  let url = assertSafeUrl(raw)
  for (let hop = 0; ; hop++) {
    const pinned = await resolvePublic(url, options.lookup, controller.signal)
    let result: HopResult
    try {
      result = await requestOnce(url, pinned, { accept, maxBytes, request, signal: controller.signal })
    } catch (error) {
      if (error instanceof SafeFetchError) throw error
      if (controller.signal.aborted) throw new SafeFetchError('timeout', url.href, 'The request timed out')
      throw new SafeFetchError('network', url.href, 'The server could not be reached')
    }
    if (result.location !== undefined) {
      if (hop >= maxRedirects) throw new SafeFetchError('redirects', url.href, 'Too many redirects')
      // Every hop meets the same rules as the first one.
      url = assertSafeUrl(new URL(result.location, url))
      continue
    }
    if (result.status !== 200) {
      throw new SafeFetchError('http_status', url.href, `The server answered HTTP ${result.status}`)
    }
    try {
      return { url: url.href, body: JSON.parse(result.body!.toString('utf8')) }
    } catch {
      throw new SafeFetchError('not_json', url.href, 'The response is not JSON')
    }
  }
}
