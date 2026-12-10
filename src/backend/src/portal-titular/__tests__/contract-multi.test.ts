import { bodyFor, project, route } from '../contract'
import { logPath } from '../../middlewares/portal-titular'

const status = (fn: () => unknown) => { try { fn(); return 0 } catch (e: any) { return e.status } }

describe('route: catálogo del portal en unica y multi', () => {
  it.each([
    '/api/portal-titular/catalogo-publico/TEJ-01',
    '/api/portal-titular/catalogo-publico/clave%20con%20espacio',
  ])('unica: %s es ficha', target => expect(route('GET', target)).toBe('ficha'))

  it.each([
    '/api/portal-titular/catalogo-publico/red-btb/TEJ-01',
    '/api/portal-titular/catalogo-publico/escuela-tejido-comun/TEJ-01',
    '/api/portal-titular/catalogo-publico/a/x',
  ])('multi: %s es ficha', target => expect(route('GET', target)).toBe('ficha'))

  it.each([
    ['slug con mayúsculas', '/api/portal-titular/catalogo-publico/Red-BTB/TEJ-01'],
    ['slug que termina en guion', '/api/portal-titular/catalogo-publico/red-/TEJ-01'],
    ['slug con punto', '/api/portal-titular/catalogo-publico/red.btb/TEJ-01'],
    ['slug codificado', '/api/portal-titular/catalogo-publico/red%2Dbtb/TEJ-01'],
    ['tres segmentos', '/api/portal-titular/catalogo-publico/red-btb/TEJ/01'],
    ['clave vacía', '/api/portal-titular/catalogo-publico/red-btb/'],
    ['slug vacío', '/api/portal-titular/catalogo-publico//TEJ-01'],
    ['clave «..»', '/api/portal-titular/catalogo-publico/red-btb/..'],
    ['barra codificada', '/api/portal-titular/catalogo-publico/red-btb/a%2Fb'],
    ['clave sin codificar', '/api/portal-titular/catalogo-publico/red-btb/a b'],
    ['clave vacía en unica', '/api/portal-titular/catalogo-publico/'],
    ['consulta', '/api/portal-titular/catalogo-publico/red-btb/TEJ-01?x=1'],
    ['método POST', 'POST'],
  ])('rechaza %s con 403', (_n, target) => {
    expect(status(() => target === 'POST'
      ? route('POST', '/api/portal-titular/catalogo-publico/red-btb/TEJ-01') : route('GET', target))).toBe(403)
  })

  it('las demás rutas no cambian', () => {
    expect(route('GET', '/api/portal-titular/catalogo-publico')).toBe('catalogo')
    expect(route('GET', '/api/portal-titular/instancias')).toBe('instancias')
    expect(route('GET', '/api/portal-titular/solicitudes-saberes?pagina=2')).toBe('listar')
    expect(route('POST', '/api/portal-titular/solicitudes-saberes')).toBe('presentar')
  })
})

describe('bodyFor presentar', () => {
  const base = { nombreCompleto: 'Titular', claveLogro: 'TEJ-01', instancia: 'inst-1', descripcionSaberes: 'Sé tejer' }
  it('unica: sin organización, el cuerpo no la lleva', () => {
    expect(JSON.parse(bodyFor('presentar', { data: base }))).toEqual({ data: base })
  })
  it('multi: lleva la organización de la instancia', () => {
    expect(JSON.parse(bodyFor('presentar', { data: { ...base, organizacion: 'red-btb' } })).data.organizacion).toBe('red-btb')
  })
  it.each(['', 'Red-BTB', 'red btb', 'a/b', '-x'])('rechaza la organización %p con 400', organizacion => {
    expect(status(() => bodyFor('presentar', { data: { ...base, organizacion } }))).toBe(400)
  })
  it('las transiciones no admiten organización', () => {
    expect(status(() => bodyFor('subsanar', { data: { descripcionSaberes: 'x', organizacion: 'red-btb' } }))).toBe(400)
  })
})

describe('project: conserva la organización que manda la consola en multi', () => {
  it('instancias', () => {
    expect(project('instancias', { data: [
      { clave: 'i1', nombre: 'Uno', activa: true, organizacion: 'red-btb', id: 9 },
      { clave: 'i2', nombre: 'Dos', activa: true },
    ] })).toEqual({ data: [
      { clave: 'i1', nombre: 'Uno', activa: true, organizacion: 'red-btb' },
      { clave: 'i2', nombre: 'Dos', activa: true },
    ] })
  })
  it('solicitudes', () => {
    const out = project('listar', { data: [{ referencia: 'r', organizacion: 'escuela-tejido-comun', solicitanteSub: 'oculto', logro: { clave: 'k', nombre: 'n', id: 3 } }], meta: { pagina: 1 } })
    expect(out.data[0]).toEqual({ referencia: 'r', organizacion: 'escuela-tejido-comun', logro: { clave: 'k', nombre: 'n' } })
  })
  it('unica: sin organización no aparece', () => {
    expect(project('consultar', { data: { referencia: 'r', logro: {} } }).data).not.toHaveProperty('organizacion')
  })
})

describe('logPath no registra slugs ni claves', () => {
  it('unica', () => expect(logPath('/api/portal-titular/catalogo-publico/TEJ-01')).toBe('/api/portal-titular/catalogo-publico/:clave'))
  it('multi', () => expect(logPath('/api/portal-titular/catalogo-publico/red-btb/TEJ-01')).toBe('/api/portal-titular/catalogo-publico/:organizacion/:clave'))
})
