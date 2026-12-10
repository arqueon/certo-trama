// Integración del middleware del portal del titular: sesión sellada, firma y
// reenvío a una consola simulada que verifica como portal-seguridad.ts. Cubre
// el 503 del 22-nov (secreto base64 en nas-btb) y las rutas de modo multi.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import middleware from '../portal-titular'
import { COOKIE, seal } from '../../portal-titular/session'

const SESSION_KEY = randomBytes(32).toString('hex')
const actor = { sub: 'titular-1', email: 'titular@example.test', email_verified: true, name: 'Titular' }
const env = { ...process.env }

function setEnv(hmac: string) {
  Object.assign(process.env, {
    PORTAL_TITULAR_ENABLED: 'true', PORTAL_TITULAR_PUBLIC_URL: 'https://certo.example.test/',
    FRONTEND_URL: 'https://certo.example.test/', KEYCLOAK_PUBLIC_URL: 'https://acceso.example.test/realms/trama',
    PORTAL_TITULAR_SESSION_KEY: SESSION_KEY, KEYCLOAK_CLIENT_SECRET: 'cliente', PORTAL_TITULAR_HMAC_SECRET: hmac,
    PORTAL_TITULAR_CONSOLA_URL: 'https://consola.example.test/', PORTAL_TITULAR_IP_SOURCE: 'socket',
  })
}

/** Consola simulada: verifica la firma con la clave como texto UTF-8 y responde lo que se le diga. */
function consola(key: string, responder: (path: string, body: any) => { status: number; data: any }) {
  return jest.fn(async (url: string, init: any) => {
    const h = init.headers
    const target = new URL(url).pathname + new URL(url).search
    const base = JSON.stringify(['1', 'portal-titular', init.method, target, createHash('sha256').update(init.body || '', 'utf8').digest('hex'),
      h['X-UDG-Portal-Timestamp'], h['X-UDG-Portal-Nonce'], h['X-UDG-Portal-Actor'], h['X-UDG-Portal-IP'], h['Idempotency-Key'] || ''])
    if (!/^[a-f0-9]{64}$/.test(h['X-UDG-Portal-Signature'])
      || !timingSafeEqual(Buffer.from(h['X-UDG-Portal-Signature'], 'hex'), createHmac('sha256', key).update(base, 'utf8').digest())) {
      return new Response('{}', { status: 401 })
    }
    const r = responder(target, init.body ? JSON.parse(init.body) : undefined)
    return new Response(JSON.stringify({ data: r.data }), { status: r.status })
  })
}

function contexto(method: string, url: string, body?: object, extra: Record<string, string> = {}) {
  const raw = body ? JSON.stringify(body) : ''
  const headers: Record<string, string> = { origin: 'https://certo.example.test', ...(body ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(raw)) } : {}), ...extra }
  const cookie = seal({ actor, exp: Math.floor(Date.now() / 1000) + 600 }, SESSION_KEY, 'session')
  const ctx: any = {
    method, url, originalUrl: url, path: url.split('?')[0], querystring: url.split('?')[1] || '', query: {},
    status: 404, body: undefined, headers: {} as Record<string, string>,
    get: (name: string) => headers[name.toLowerCase()] || '',
    set(name: string, value: string) { this.headers[name] = value },
    cookies: { get: (name: string) => (name === COOKIE ? cookie : undefined), set: jest.fn() },
    req: Object.assign((async function* () { if (raw) yield Buffer.from(raw) })(), { socket: { remoteAddress: '203.0.113.7' }, destroy: jest.fn() }),
    redirect: jest.fn(),
  }
  return ctx
}
const strapi = { log: { warn: jest.fn() } }
const run = async (ctx: any) => { await middleware({}, { strapi })(ctx, jest.fn()); return ctx }

afterEach(() => { process.env = { ...env }; jest.restoreAllMocks() })

describe('secreto del portal en base64 (antes: 503 en cada petición)', () => {
  it.each([
    ['base64 de 64 caracteres', randomBytes(48).toString('base64')],
    ['base64url', randomBytes(48).toString('base64url')],
    ['hex (sin cambio)', randomBytes(32).toString('hex')],
  ])('%s: el catálogo responde 200 y la consola acepta la firma', async (_n, key) => {
    setEnv(key)
    const send = consola(key, () => ({ status: 200, data: [{ clave: 'TEJ-01', nombre: 'Tejido' }] }))
    jest.spyOn(globalThis, 'fetch').mockImplementation(send as any)
    const ctx = await run(contexto('GET', '/api/portal-titular/catalogo-publico'))
    expect(ctx.status).toBe(200)
    expect(ctx.body).toEqual({ data: [{ clave: 'TEJ-01', nombre: 'Tejido' }] })
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('un secreto inválido sigue dando 503 sin llamar a la consola', async () => {
    setEnv('no-es-un-secreto')
    const send = jest.fn()
    jest.spyOn(globalThis, 'fetch').mockImplementation(send as any)
    const ctx = await run(contexto('GET', '/api/portal-titular/catalogo-publico'))
    expect(ctx.status).toBe(503)
    expect(send).not.toHaveBeenCalled()
  })
})

describe('portal del titular en modo multi', () => {
  const key = randomBytes(48).toString('base64')

  it('la ficha se pide con el par organización y clave', async () => {
    setEnv(key)
    const send = consola(key, path => path === '/api/portal-titular/catalogo-publico/escuela-tejido-comun/TEJ-01'
      ? { status: 200, data: { clave: 'TEJ-01', nombre: 'Tejido B', organizacion: 'escuela-tejido-comun' } }
      : { status: 404, data: null })
    jest.spyOn(globalThis, 'fetch').mockImplementation(send as any)
    const ctx = await run(contexto('GET', '/api/portal-titular/catalogo-publico/escuela-tejido-comun/TEJ-01'))
    expect(ctx.status).toBe(200)
    expect(ctx.body.data.organizacion).toBe('escuela-tejido-comun')
  })

  it('las instancias conservan su organización', async () => {
    setEnv(key)
    jest.spyOn(globalThis, 'fetch').mockImplementation(consola(key, () => ({ status: 200, data: [
      { clave: 'i', nombre: 'A', activa: true, organizacion: 'red-btb' },
      { clave: 'i', nombre: 'B', activa: true, organizacion: 'escuela-tejido-comun' },
    ] })) as any)
    const ctx = await run(contexto('GET', '/api/portal-titular/instancias'))
    expect(ctx.body.data.map((i: any) => i.organizacion)).toEqual(['red-btb', 'escuela-tejido-comun'])
  })

  it('presentar reenvía data.organizacion firmada', async () => {
    setEnv(key)
    let recibido: any
    jest.spyOn(globalThis, 'fetch').mockImplementation(consola(key, (_p, body) => {
      recibido = body
      return { status: 201, data: { referencia: 'r-1', organizacion: body.data.organizacion, logro: { clave: 'TEJ-01', nombre: 'Tejido' } } }
    }) as any)
    const data = { nombreCompleto: 'Titular', claveLogro: 'TEJ-01', instancia: 'i', descripcionSaberes: 'Sé tejer', organizacion: 'red-btb' }
    const ctx = await run(contexto('POST', '/api/portal-titular/solicitudes-saberes', { data }, { 'idempotency-key': 'clave-idempotencia-0001' }))
    expect(ctx.status).toBe(201)
    expect(recibido).toEqual({ data })
    expect(ctx.body.data).toMatchObject({ referencia: 'r-1', organizacion: 'red-btb' })
  })

  it('un slug inválido no sale hacia la consola', async () => {
    setEnv(key)
    const send = jest.fn()
    jest.spyOn(globalThis, 'fetch').mockImplementation(send as any)
    const ctx = await run(contexto('GET', '/api/portal-titular/catalogo-publico/Red_BTB/TEJ-01'))
    expect(ctx.status).toBe(403)
    expect(send).not.toHaveBeenCalled()
  })
})

describe('portal del titular en modo unica (sin cambios)', () => {
  it('la ficha por clave sola y presentar sin organización', async () => {
    const key = randomBytes(32).toString('hex')
    setEnv(key)
    const vistos: string[] = []
    jest.spyOn(globalThis, 'fetch').mockImplementation(consola(key, (path, body) => {
      vistos.push(path)
      if (body) {
        expect(body.data).not.toHaveProperty('organizacion')
        return { status: 201, data: { referencia: 'r', logro: { clave: 'TEJ-01', nombre: 'Tejido' } } }
      }
      return { status: 200, data: { clave: 'TEJ-01', nombre: 'Tejido' } }
    }) as any)
    expect((await run(contexto('GET', '/api/portal-titular/catalogo-publico/TEJ-01'))).status).toBe(200)
    const data = { nombreCompleto: 'Titular', claveLogro: 'TEJ-01', instancia: 'i', descripcionSaberes: 'Sé tejer' }
    const ctx = await run(contexto('POST', '/api/portal-titular/solicitudes-saberes', { data }, { 'idempotency-key': 'clave-idempotencia-0002' }))
    expect(ctx.status).toBe(201)
    expect(ctx.body.data).not.toHaveProperty('organizacion')
    expect(vistos).toEqual(['/api/portal-titular/catalogo-publico/TEJ-01', '/api/portal-titular/solicitudes-saberes'])
  })
})
