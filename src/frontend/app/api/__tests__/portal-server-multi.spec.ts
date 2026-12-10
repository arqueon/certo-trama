// Rutas /portal/oferta-relacionada y /portal/rutas: consulta por organización
// (consola en multi) con vuelta a la ruta histórica (consola en unica).
// @vitest-environment nuxt
import { beforeEach, describe, expect, it } from 'vitest'
import { ofertasRelacionadas } from '../../../server/routes/portal/oferta-relacionada.get'
import { rutasDePasos } from '../../../server/routes/portal/rutas.get'

const PUBLICO = 'https://catalogo.test'
const INTERNO = 'http://consola-interna:3000'
const estado = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status })
let llamadas: string[] = []
let responder: (url: string) => any
async function traer(url: string) {
  llamadas.push(url.slice(INTERNO.length))
  const r = responder(url.slice(INTERNO.length))
  if (r instanceof Error) {
    throw r
  }
  return r
}
// Cada prueba usa claves distintas: las rutas guardan en memoria lo consultado.
async function cargar(ruta: 'oferta-relacionada' | 'rutas') {
  const nucleo = ruta === 'rutas' ? rutasDePasos : ofertasRelacionadas
  return (q: string) => {
    const query: Record<string, unknown> = {}
    for (const [k, v] of new URLSearchParams(q)) {
      const previo = query[k]
      query[k] = previo === undefined ? v : [...(Array.isArray(previo) ? previo : [previo]), v]
    }
    return nucleo(query, { publico: PUBLICO, interno: INTERNO, traer }) as Promise<any>
  }
}
beforeEach(() => {
  llamadas = []
})

const oferta = (extra: object = {}) => ({ clave: 'OF-1', nombre: 'Oferta', inscripcion: 'https://inscripcion.test/of-1', motivo: { tipo: 'habilidad', valor: 'Tejer' }, ...extra })

describe('/portal/oferta-relacionada', () => {
  it('unica: sin organización usa la ruta histórica (sin cambios)', async () => {
    responder = () => ({ data: [oferta({ imagen: '/api/publico/catalogo/OF-1/imagen' })] })
    const r = await (await cargar('oferta-relacionada'))('clave=TEJ-01')
    expect(llamadas).toEqual(['/api/publico/catalogo/relacionadas?clave=TEJ-01'])
    expect(r.data[0].imagen).toBe(`${PUBLICO}/api/publico/catalogo/OF-1/imagen`)
  })
  it('multi: consulta el catálogo de la organización y conserva su imagen', async () => {
    responder = () => ({ data: [oferta({ imagen: '/api/publico/organizaciones/red-btb/catalogo/OF-1/imagen' })] })
    const r = await (await cargar('oferta-relacionada'))('clave=TEJ-01&organizacion=red-btb')
    expect(llamadas).toEqual(['/api/publico/organizaciones/red-btb/catalogo/oferta/relacionadas?clave=TEJ-01'])
    expect(r.data[0].imagen).toBe(`${PUBLICO}/api/publico/organizaciones/red-btb/catalogo/OF-1/imagen`)
  })
  it('con organización pero consola en unica (404): vuelve a la ruta histórica', async () => {
    responder = url => url.includes('/organizaciones/') ? estado(404) : { data: [oferta()] }
    const r = await (await cargar('oferta-relacionada'))('clave=TEJ-02&organizacion=red-btb')
    expect(llamadas).toEqual([
      '/api/publico/organizaciones/red-btb/catalogo/oferta/relacionadas?clave=TEJ-02',
      '/api/publico/catalogo/relacionadas?clave=TEJ-02',
    ])
    expect(r.data).toHaveLength(1)
  })
  it('un 503, un timeout o un error de red no vuelven a la ruta histórica ni se guardan', async () => {
    for (const [i, error] of [estado(503), new Error('timeout'), new TypeError('fetch failed')].entries()) {
      llamadas = []
      responder = url => url.includes('/organizaciones/') ? error : { data: [oferta()] }
      const consulta = await cargar('oferta-relacionada')
      const q = `clave=TEJ-1${i}&organizacion=red-btb`
      expect(await consulta(q)).toEqual({ data: [], fallo: true })
      expect(llamadas).toEqual([`/api/publico/organizaciones/red-btb/catalogo/oferta/relacionadas?clave=TEJ-1${i}`])
      // Repuesta la consola, la misma consulta vuelve a preguntar: la falla no quedó en caché.
      responder = () => ({ data: [oferta()] })
      expect((await consulta(q)).data).toHaveLength(1)
      expect(llamadas).toHaveLength(2)
    }
  })
  it('la caché no confunde clave y nombre con separadores dentro', async () => {
    responder = url => ({ data: [oferta({ nombre: new URL(url, 'http://x').searchParams.get('nombre') })] })
    const consulta = await cargar('oferta-relacionada')
    const a = await consulta(`organizacion=red-btb&clave=${encodeURIComponent('A|B')}&nombre=C`)
    const b = await consulta(`organizacion=red-btb&clave=A&nombre=${encodeURIComponent('B|C')}`)
    expect(llamadas).toHaveLength(2)
    expect(a.data[0].nombre).toBe('C')
    expect(b.data[0].nombre).toBe('B|C')
  })
  it('un slug inválido se ignora y no llega a la URL', async () => {
    responder = () => ({ data: [] })
    await (await cargar('oferta-relacionada'))('clave=TEJ-03&organizacion=..%2Fadmin')
    expect(llamadas).toEqual(['/api/publico/catalogo/relacionadas?clave=TEJ-03'])
  })
  it('las imágenes fuera del catálogo público se descartan', async () => {
    responder = () => ({ data: [oferta({ imagen: '/api/otra-cosa/x' })] })
    const r = await (await cargar('oferta-relacionada'))('clave=TEJ-04&organizacion=red-btb')
    expect(r.data[0]).not.toHaveProperty('imagen')
  })
})

const ruta = (clave = 'RUTA-1') => ({ clave, nombre: 'Ruta', pasos: [{ clave: 'A', nombre: 'A' }, { clave: 'B', nombre: 'B' }] })
describe('/portal/rutas', () => {
  it('unica: ?pasos=A,B a la ruta histórica', async () => {
    responder = () => ({ data: [ruta()] })
    const r = await (await cargar('rutas'))('pasos=B,A')
    expect(llamadas).toEqual(['/api/publico/catalogo/rutas?pasos=A%2CB'])
    expect(r.data[0].avance).toBe(`${PUBLICO}/api/publico/catalogo/rutas/RUTA-1/avance`)
    expect(r.data[0]).not.toHaveProperty('organizacion')
  })
  it('multi: pasos repetidos al catálogo de la organización, avance de la misma organización', async () => {
    responder = () => ({ data: [ruta()] })
    const r = await (await cargar('rutas'))('organizacion=escuela-tejido-comun&pasos=B&pasos=A%2C1')
    expect(llamadas).toEqual(['/api/publico/organizaciones/escuela-tejido-comun/catalogo/rutas/por-pasos?pasos=A%2C1&pasos=B'])
    expect(r.data[0]).toMatchObject({ organizacion: 'escuela-tejido-comun', avance: `${PUBLICO}/api/publico/organizaciones/escuela-tejido-comun/catalogo/rutas/RUTA-1/avance` })
  })
  it('con organización pero consola en unica: vuelve a la ruta histórica con las claves históricas', async () => {
    responder = url => url.includes('/organizaciones/') ? estado(404) : { data: [ruta()] }
    const r = await (await cargar('rutas'))('organizacion=red-btb&pasos=A&pasos=B')
    expect(llamadas[1]).toBe('/api/publico/catalogo/rutas?pasos=A%2CB')
    expect(r.data[0].avance).toBe(`${PUBLICO}/api/publico/catalogo/rutas/RUTA-1/avance`)
  })
  it('ante cualquier falla, lista vacía marcada como falla (no se guarda)', async () => {
    responder = () => new Error('caída')
    expect(await (await cargar('rutas'))('organizacion=red-btb&pasos=A')).toEqual({ data: [], fallo: true })
  })
  it('con organización y consola caída (503): no vuelve a la ruta histórica', async () => {
    responder = url => url.includes('/organizaciones/') ? estado(503) : { data: [ruta()] }
    const consulta = await cargar('rutas')
    expect(await consulta('organizacion=red-btb&pasos=Q1&pasos=Q2')).toEqual({ data: [], fallo: true })
    expect(llamadas).toEqual(['/api/publico/organizaciones/red-btb/catalogo/rutas/por-pasos?pasos=Q1&pasos=Q2'])
    responder = () => ({ data: [ruta()] })
    expect((await consulta('organizacion=red-btb&pasos=Q1&pasos=Q2')).data).toHaveLength(1)
  })
  it('404 sin claves históricas: lista vacía legítima, sin marcarse como falla', async () => {
    responder = url => url.includes('/organizaciones/') ? estado(404) : { data: [ruta()] }
    expect(await (await cargar('rutas'))(`organizacion=red-btb&pasos=${encodeURIComponent('Clave con espacio')}`)).toEqual({ data: [] })
    expect(llamadas).toHaveLength(1)
  })
})
