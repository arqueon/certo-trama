// Rutas /portal/oferta-relacionada y /portal/rutas: consulta por organización
// (consola en multi) con vuelta a la ruta histórica (consola en unica).
// @vitest-environment nuxt
import { beforeEach, describe, expect, it } from 'vitest'
import { ofertasRelacionadas } from '../../../server/routes/portal/oferta-relacionada.get'
import { rutasDePasos } from '../../../server/routes/portal/rutas.get'

const PUBLICO = 'https://catalogo.test'
const INTERNO = 'http://consola-interna:3000'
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
    responder = url => url.includes('/organizaciones/') ? new Error('404') : { data: [oferta()] }
    const r = await (await cargar('oferta-relacionada'))('clave=TEJ-02&organizacion=red-btb')
    expect(llamadas).toEqual([
      '/api/publico/organizaciones/red-btb/catalogo/oferta/relacionadas?clave=TEJ-02',
      '/api/publico/catalogo/relacionadas?clave=TEJ-02',
    ])
    expect(r.data).toHaveLength(1)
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
    responder = url => url.includes('/organizaciones/') ? new Error('404') : { data: [ruta()] }
    const r = await (await cargar('rutas'))('organizacion=red-btb&pasos=A&pasos=B')
    expect(llamadas[1]).toBe('/api/publico/catalogo/rutas?pasos=A%2CB')
    expect(r.data[0].avance).toBe(`${PUBLICO}/api/publico/catalogo/rutas/RUTA-1/avance`)
  })
  it('ante cualquier falla, lista vacía', async () => {
    responder = () => new Error('caída')
    expect(await (await cargar('rutas'))('organizacion=red-btb&pasos=A')).toEqual({ data: [] })
  })
})
