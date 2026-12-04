import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { assertSafeUrl, isPublicAddress, safeFetchJson, SafeFetchError } from '../external-verification/safe-fetch'
import { resolveDidWeb } from '../did-web'

const PUBLIC = '93.184.216.34'

type Reply = { status: number; headers?: Record<string, string>; body?: string | Buffer; never?: boolean }

/** A stand-in for https.request: records what was asked and how the socket would be pinned. */
function fakeRequest(replies: Record<string, Reply>) {
  const calls: Array<{ url: string; pinned: string }> = []
  const request = ((url: URL, options: any, onResponse: (response: any) => void) => {
    const req: any = new EventEmitter()
    req.destroy = (error?: Error) => { if (error) req.emit('error', error) }
    req.end = () => {
      // The socket's address comes from the lookup option, not from DNS.
      options.lookup(url.hostname, {}, (_error: unknown, address: string) => {
        calls.push({ url: url.href, pinned: address })
        const reply = replies[url.href]
        if (!reply) return req.emit('error', new Error(`unexpected request ${url.href}`))
        options.signal?.addEventListener('abort', () => req.emit('error', new Error('aborted')))
        if (reply.never) return
        const response: any = new PassThrough()
        response.statusCode = reply.status
        response.headers = reply.headers || {}
        onResponse(response)
        response.end(reply.body ?? '')
      })
    }
    return req
  }) as any
  return { request, calls }
}

const publicDns = jest.fn(async () => [{ address: PUBLIC, family: 4 }])

describe('SSRF filter for external verification', () => {
  beforeEach(() => publicDns.mockClear())

  test.each([
    'http://issuer.example.com/did.json',
    'https://127.0.0.1/did.json',
    'https://169.254.169.254/latest/meta-data/',
    'https://10.1.2.3/status',
    'https://[::1]/did.json',
    'https://[::ffff:10.0.0.1]/did.json',
    'https://[fd00::1]/did.json',
    'https://[64:ff9b::a00:1]/did.json',
    'https://localhost/did.json',
    'https://app.localhost/did.json',
    'https://metadata.google.internal/computeMetadata',
    'https://printer.local/did.json',
    'https://intranet/did.json',
    'https://issuer.example.com:8443/did.json',
    'https://user:secret@issuer.example.com/did.json',
    'file:///etc/passwd',
  ])('refuses %s before any network access', async url => {
    const { request, calls } = fakeRequest({})
    await expect(safeFetchJson(url, { lookup: publicDns, request })).rejects.toBeInstanceOf(SafeFetchError)
    expect(calls).toHaveLength(0)
  })

  test('accepts public https URLs and public addresses only', () => {
    expect(assertSafeUrl('https://issuer.example.com/.well-known/did.json').hostname).toBe('issuer.example.com')
    expect(isPublicAddress(PUBLIC)).toBe(true)
    expect(isPublicAddress('2001:4860:4860::8888')).toBe(true)
    for (const address of ['10.0.0.1', '172.16.0.1', '192.168.1.1', '100.64.0.1', '169.254.169.254', '0.0.0.0', '::1', 'fe80::1',
      'fec0::1', '64:ff9b:1::a00:1', '2001:db8::1', '2001::1', '2002:a00:1::1', '::ffff:192.168.0.1']) {
      expect(isPublicAddress(address)).toBe(false)
    }
  })

  test('a public name that resolves to a private address is refused', async () => {
    const { request, calls } = fakeRequest({})
    const lookup = jest.fn(async () => [{ address: '10.0.0.5', family: 4 }])
    await expect(safeFetchJson('https://issuer.example.com/did.json', { lookup, request }))
      .rejects.toMatchObject({ code: 'blocked_address' })
    expect(calls).toHaveLength(0)
  })

  test('one private answer among public ones is enough to refuse', async () => {
    const { request, calls } = fakeRequest({})
    const lookup = async () => [{ address: PUBLIC, family: 4 }, { address: '169.254.169.254', family: 4 }]
    await expect(safeFetchJson('https://issuer.example.com/did.json', { lookup, request }))
      .rejects.toMatchObject({ code: 'blocked_address' })
    expect(calls).toHaveLength(0)
  })

  test('DNS rebinding: the connection uses the checked address, not a second answer', async () => {
    const { request, calls } = fakeRequest({
      'https://issuer.example.com/did.json': { status: 200, body: '{"id":"did:web:issuer.example.com"}' },
    })
    // First answer public, any later answer loopback: only the first is ever used.
    const lookup = jest.fn()
      .mockResolvedValueOnce([{ address: PUBLIC, family: 4 }])
      .mockResolvedValue([{ address: '127.0.0.1', family: 4 }])
    const { body } = await safeFetchJson('https://issuer.example.com/did.json', { lookup, request })
    expect(body.id).toBe('did:web:issuer.example.com')
    expect(lookup).toHaveBeenCalledTimes(1)
    expect(calls).toEqual([{ url: 'https://issuer.example.com/did.json', pinned: PUBLIC }])
  })

  test('a redirect to a name that resolves to a private address is refused before it is requested', async () => {
    const { request, calls } = fakeRequest({
      'https://issuer.example.com/did.json': { status: 302, headers: { location: 'https://internal.example.com/admin' } },
    })
    const lookup = jest.fn(async (host: string) => [{ address: host === 'internal.example.com' ? '192.168.1.10' : PUBLIC, family: 4 }])
    await expect(safeFetchJson('https://issuer.example.com/did.json', { lookup, request }))
      .rejects.toMatchObject({ code: 'blocked_address', url: 'https://internal.example.com/admin' })
    expect(calls.map(call => call.url)).toEqual(['https://issuer.example.com/did.json'])
  })

  test('redirects to http, to metadata IPs and endless chains are refused', async () => {
    for (const location of ['http://issuer.example.com/did.json', 'https://169.254.169.254/latest/meta-data/']) {
      const { request, calls } = fakeRequest({ 'https://issuer.example.com/a': { status: 301, headers: { location } } })
      await expect(safeFetchJson('https://issuer.example.com/a', { lookup: publicDns, request }))
        .rejects.toMatchObject({ code: 'blocked_url' })
      expect(calls).toHaveLength(1)
    }
    const loop = fakeRequest({ 'https://issuer.example.com/a': { status: 302, headers: { location: '/a' } } })
    await expect(safeFetchJson('https://issuer.example.com/a', { lookup: publicDns, request: loop.request }))
      .rejects.toMatchObject({ code: 'redirects' })
    expect(loop.calls).toHaveLength(4)
  })

  test('a redirect between public https URLs is followed', async () => {
    const { request } = fakeRequest({
      'https://issuer.example.com/a': { status: 302, headers: { location: 'https://cdn.example.net/b' } },
      'https://cdn.example.net/b': { status: 200, body: '{"ok":true}' },
    })
    expect(await safeFetchJson('https://issuer.example.com/a', { lookup: publicDns, request }))
      .toEqual({ url: 'https://cdn.example.net/b', body: { ok: true } })
  })

  test('a resolver that never answers is cut by the deadline', async () => {
    const { request, calls } = fakeRequest({})
    const lookup = () => new Promise<never>(() => {})
    await expect(safeFetchJson('https://issuer.example.com/did.json', { lookup, request, timeoutMs: 30 }))
      .rejects.toMatchObject({ code: 'timeout' })
    expect(calls).toHaveLength(0)
  })

  test('size, time, status and content limits', async () => {
    const big = fakeRequest({ 'https://issuer.example.com/big': { status: 200, body: Buffer.alloc(2048, 32) } })
    await expect(safeFetchJson('https://issuer.example.com/big', { lookup: publicDns, request: big.request, maxBytes: 1024 }))
      .rejects.toMatchObject({ code: 'too_large' })
    const declared = fakeRequest({ 'https://issuer.example.com/big': { status: 200, headers: { 'content-length': '999999999' } } })
    await expect(safeFetchJson('https://issuer.example.com/big', { lookup: publicDns, request: declared.request }))
      .rejects.toMatchObject({ code: 'too_large' })
    const slow = fakeRequest({ 'https://issuer.example.com/slow': { status: 200, never: true } })
    await expect(safeFetchJson('https://issuer.example.com/slow', { lookup: publicDns, request: slow.request, timeoutMs: 30 }))
      .rejects.toMatchObject({ code: 'timeout' })
    const missing = fakeRequest({ 'https://issuer.example.com/x': { status: 404 } })
    await expect(safeFetchJson('https://issuer.example.com/x', { lookup: publicDns, request: missing.request }))
      .rejects.toMatchObject({ code: 'http_status' })
    const html = fakeRequest({ 'https://issuer.example.com/x': { status: 200, body: '<html>' } })
    await expect(safeFetchJson('https://issuer.example.com/x', { lookup: publicDns, request: html.request }))
      .rejects.toMatchObject({ code: 'not_json' })
  })

  test('did:web resolution without an explicit fetcher goes through the filter', async () => {
    const fetcher = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('global fetch must not be used'))
    try {
      await expect(resolveDidWeb('did:web:127.0.0.1')).rejects.toMatchObject({ code: 'blocked_url' })
      await expect(resolveDidWeb('did:web:localhost%3A1337')).rejects.toMatchObject({ code: 'blocked_url' })
      expect(fetcher).not.toHaveBeenCalled()
    } finally { fetcher.mockRestore() }
  })
})
