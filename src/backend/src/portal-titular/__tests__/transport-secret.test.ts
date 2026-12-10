import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { proxy, sign, validHmacSecret, type PortalRequest } from '../transport'
import { PortalError } from '../session'

// Secreto del 22-nov en nas-btb: 64 caracteres base64 (no hex). Daba 503 en cada petición.
const BASE64_64 = randomBytes(48).toString('base64')
const BASE64URL = randomBytes(48).toString('base64url')
const HEX = randomBytes(32).toString('hex')
const actor = { sub: 'titular-1', email: 'titular@example.test', email_verified: true, name: 'Titular' }
const request = (over: Partial<PortalRequest> = {}): PortalRequest => ({
  method: 'GET', target: '/api/portal-titular/catalogo-publico', action: 'catalogo', body: '', actor, ip: '203.0.113.7', ...over,
})

/** Lo que hace la consola (portal-seguridad.ts): la clave como texto UTF-8, firma hex. */
function consolaVerifica(headers: Record<string, string>, key: string, method: string, target: string, body = '') {
  const base = JSON.stringify(['1', 'portal-titular', method, target, createHash('sha256').update(body, 'utf8').digest('hex'),
    headers['X-UDG-Portal-Timestamp'], headers['X-UDG-Portal-Nonce'], headers['X-UDG-Portal-Actor'], headers['X-UDG-Portal-IP'],
    headers['Idempotency-Key'] || ''])
  const expected = createHmac('sha256', key).update(base, 'utf8').digest()
  return timingSafeEqual(Buffer.from(headers['X-UDG-Portal-Signature'], 'hex'), expected)
}

describe('validHmacSecret', () => {
  it('acepta 64 hex minúsculos (contrato v1)', () => expect(validHmacSecret(HEX)).toBe(true))
  it('acepta base64 de 64 caracteres (el secreto de nas-btb)', () => {
    expect(BASE64_64).toHaveLength(64)
    expect(validHmacSecret(BASE64_64)).toBe(true)
  })
  it('acepta base64url y base64 con relleno', () => {
    expect(validHmacSecret(BASE64URL)).toBe(true)
    expect(validHmacSecret(randomBytes(32).toString('base64'))).toBe(true) // 44 caracteres, con «=»
  })
  it.each([
    ['vacío', ''],
    ['no es texto', undefined],
    ['menos de 32 bytes', randomBytes(31).toString('base64url')],
    ['hex corto', HEX.slice(0, 62)],
    ['con espacios', ` ${BASE64_64}`],
    ['con salto de línea', `${BASE64_64}\n`],
    ['alfabetos mezclados', `${BASE64_64.slice(0, 60)}+/-_`],
    ['relleno en un largo imposible', `${BASE64URL.slice(0, 62)}=`],
    ['hex en mayúsculas', HEX.toUpperCase()],
    ['relleno sobrante', `${randomBytes(32).toString('base64')}==`],
    ['caracteres fuera de base64', `${BASE64_64.slice(0, 63)}!`],
    ['demasiado largo', 'A'.repeat(300)],
  ])('rechaza %s', (_n, value) => expect(validHmacSecret(value)).toBe(false))
})

describe('proxy con secreto base64', () => {
  const env = { ...process.env }
  beforeEach(() => {
    process.env.PORTAL_TITULAR_CONSOLA_URL = 'https://consola.example.test/'
    delete process.env.PORTAL_TITULAR_CONSOLA_HTTP_INTERNO
  })
  afterAll(() => { process.env = env })

  it.each([['base64', BASE64_64], ['base64url', BASE64URL], ['hex', HEX]])('firma con %s y la consola la verifica', async (_n, key) => {
    process.env.PORTAL_TITULAR_HMAC_SECRET = key
    const send = jest.fn(async (_url: any, _init: any) => new Response(JSON.stringify({ data: [] }), { status: 200 }))
    const result = await proxy(request(), send as any)
    expect(result).toEqual({ status: 200, body: { data: [] } })
    const [url, init] = send.mock.calls[0]
    expect(url).toBe('https://consola.example.test/api/portal-titular/catalogo-publico')
    expect(consolaVerifica(init.headers, key, 'GET', '/api/portal-titular/catalogo-publico')).toBe(true)
  })

  it('la clave se usa como texto: no se decodifica el base64', () => {
    const headers = sign(request(), BASE64_64, '1', 'n')
    const decoded = Buffer.from(BASE64_64, 'base64')
    const base = JSON.stringify(['1', 'portal-titular', 'GET', '/api/portal-titular/catalogo-publico',
      createHash('sha256').update('').digest('hex'), '1', 'n', headers['X-UDG-Portal-Actor'], '203.0.113.7', ''])
    expect(headers['X-UDG-Portal-Signature']).toBe(createHmac('sha256', BASE64_64).update(base).digest('hex'))
    expect(headers['X-UDG-Portal-Signature']).not.toBe(createHmac('sha256', decoded).update(base).digest('hex'))
  })

  it('sigue en 503, sin llamar a la consola, con un secreto inválido', async () => {
    process.env.PORTAL_TITULAR_HMAC_SECRET = 'corto'
    const send = jest.fn()
    await expect(proxy(request(), send as any)).rejects.toMatchObject({ status: 503 })
    expect(send).not.toHaveBeenCalled()
  })

  it('reenvía la ficha por organización (multi) a la ruta de la consola con el slug', async () => {
    process.env.PORTAL_TITULAR_HMAC_SECRET = BASE64_64
    const target = '/api/portal-titular/catalogo-publico/red-btb/TEJ-01'
    const send = jest.fn(async () => new Response(JSON.stringify({ data: { clave: 'TEJ-01', organizacion: 'red-btb' } }), { status: 200 }))
    const result = await proxy(request({ target, action: 'ficha' }), send as any)
    expect(result.body).toEqual({ data: { clave: 'TEJ-01', organizacion: 'red-btb' } })
    const [url, init] = (send.mock.calls[0] as any[])
    expect(url).toBe(`https://consola.example.test${target}`)
    expect(consolaVerifica(init.headers, BASE64_64, 'GET', target)).toBe(true)
  })

  it('firma el cuerpo con la organización al presentar en multi', async () => {
    process.env.PORTAL_TITULAR_HMAC_SECRET = BASE64_64
    const body = JSON.stringify({ data: { nombreCompleto: 'T', claveLogro: 'TEJ-01', instancia: 'inst', descripcionSaberes: 'x', organizacion: 'red-btb' } })
    const send = jest.fn(async () => new Response(JSON.stringify({ data: { referencia: 'r', organizacion: 'red-btb', logro: { clave: 'TEJ-01' } } }), { status: 201 }))
    const result = await proxy(request({ method: 'POST', target: '/api/portal-titular/solicitudes-saberes', action: 'presentar', body,
      idempotencyKey: 'abcdefghijklmnop' }), send as any)
    expect(result.status).toBe(201)
    expect(result.body.data).toMatchObject({ referencia: 'r', organizacion: 'red-btb' })
    const [, init] = (send.mock.calls[0] as any[])
    expect(init.body).toBe(body)
    expect(consolaVerifica(init.headers, BASE64_64, 'POST', '/api/portal-titular/solicitudes-saberes', body)).toBe(true)
  })

  it('un error de ruta no es PortalError 503', async () => {
    process.env.PORTAL_TITULAR_HMAC_SECRET = BASE64_64
    await expect(proxy(request({ target: '/api/portal-titular/catalogo-publico/A/b/c', action: 'ficha' }), jest.fn() as any))
      .rejects.toEqual(expect.any(PortalError))
  })
})
