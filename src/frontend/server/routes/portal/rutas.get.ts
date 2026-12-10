import { claveMultiValida, esRutaDesconocida, rutaCatalogoPublico, slugValido } from '#shared/organizacion'
import { defineEventHandler, getQuery, setHeader } from 'h3'

// Vista de avance de las rutas apilables (adenda 0026, 14-oct-2026). El cliente
// manda las claves de las fichas de sus credenciales (?pasos=A,B); el portal
// pregunta a la consola, desde el servidor, qué rutas activas las incluyen y
// con qué pasos. Son datos públicos del catálogo: nada de la persona sale del
// portal, y el avance («2 de 3») se calcula en el navegador con sus propias
// credenciales. Ante cualquier falla responde una lista vacía, que no se guarda.
//
// Multi-organización (consola F1, paso 6): con ?organizacion=<slug> (el del
// emisor) se pregunta al catálogo de esa organización, con ?pasos= repetido
// (una clave por parámetro, porque en multi una clave puede llevar comas), y la
// insignia de avance sale de la misma organización. Solo si esa ruta responde
// 404 (consola en modo unica) se vuelve a la ruta histórica; un 503, un
// timeout o un error de red cuentan como falla.
interface Paso { clave: string, nombre: string, url?: string, inscripcion?: string }
interface Ruta { clave: string, nombre: string, url?: string, avance: string, pasos: Paso[], organizacion?: string }
const cache = new Map<string, { hasta: number, data: Ruta[] }>()
const VIGENCIA = 10 * 60 * 1000
const CLAVE = /^[\w.-]{1,64}$/

function origen(url: string) {
  try {
    return new URL(url).origin
  }
  catch {
    return ''
  }
}
function https(url: unknown) {
  if (typeof url !== 'string') {
    return undefined
  }
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && !u.username && !u.password ? u.href : undefined
  }
  catch {
    return undefined
  }
}
const texto = (v: unknown, max = 300) => typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : ''

/** Núcleo de la ruta, sin Nuxt: se prueba con un `traer` simulado. */
export async function rutasDePasos(q: Record<string, unknown>, { publico, interno, traer }: { publico: string, interno: string, traer: (url: string, opciones: { timeout: number }) => Promise<any> }): Promise<{ data: Ruta[], fallo?: true }> {
  if (!interno || !publico) {
    return { data: [] }
  }
  const organizacion = slugValido(q.organizacion) ? q.organizacion : ''
  const crudos = (Array.isArray(q.pasos) ? q.pasos : [q.pasos]).filter((c): c is string => typeof c === 'string')
  // En unica se conserva la forma histórica (?pasos=A,B); en multi cada parámetro es una clave.
  const pedidos = organizacion ? crudos : crudos.flatMap(c => c.split(','))
  const pasos = [...new Set(pedidos.map(c => c.trim()).filter(c => organizacion ? claveMultiValida(c) : CLAVE.test(c)))].sort().slice(0, 20)
  const historicos = pasos.filter(c => CLAVE.test(c))
  if (!pasos.length) {
    return { data: [] }
  }
  const llave = JSON.stringify([organizacion, pasos])
  const guardada = cache.get(llave)
  if (guardada && guardada.hasta > Date.now()) {
    return { data: guardada.data }
  }
  async function consultar(org: string, claves: string[]): Promise<Ruta[]> {
    if (!claves.length) {
      return []
    }
    const valida = (c: string) => org ? claveMultiValida(c) : CLAVE.test(c)
    const consulta = org ? claves.map(c => `pasos=${encodeURIComponent(c)}`).join('&') : `pasos=${encodeURIComponent(claves.join(','))}`
    const r: any = await traer(`${interno}${rutaCatalogoPublico(org, org ? '/rutas/por-pasos' : '/rutas')}?${consulta}`, { timeout: 4000 })
    const max = org ? 768 : 64
    return (Array.isArray(r?.data) ? r.data : []).map((ruta: any) => ({
      clave: texto(ruta.clave, max),
      nombre: texto(ruta.nombre),
      url: https(ruta.url),
      // La insignia de avance la sirve el catálogo público; el cliente añade ?hechos=N.
      avance: valida(texto(ruta.clave, max)) ? `${publico}${rutaCatalogoPublico(org, `/rutas/${encodeURIComponent(ruta.clave)}/avance`)}` : '',
      pasos: (Array.isArray(ruta.pasos) ? ruta.pasos : []).map((p: any) => ({
        clave: texto(p.clave, max),
        nombre: texto(p.nombre),
        url: https(p.url),
        inscripcion: https(p.inscripcion),
      })).filter((p: Paso) => valida(p.clave) && p.nombre),
      ...(org ? { organizacion: org } : {}),
    })).filter((ruta: Ruta) => valida(ruta.clave) && ruta.nombre && ruta.pasos.length >= 2)
  }
  try {
    const data = organizacion
      ? await consultar(organizacion, pasos).catch((error) => {
          if (esRutaDesconocida(error)) {
            return consultar('', historicos)
          }
          throw error
        })
      : await consultar('', pasos)
    cache.set(llave, { hasta: Date.now() + VIGENCIA, data })
    if (cache.size > 500) {
      cache.delete(cache.keys().next().value!)
    }
    return { data }
  }
  catch {
    return { data: [], fallo: true }
  }
}

export default defineEventHandler(async (event): Promise<{ data: Ruta[] }> => {
  const config = useRuntimeConfig()
  const publico = origen(config.public.catalogUrl || '')
  const interno = String(config.catalogApiUrl || '').replace(/\/$/, '') || publico
  const { data, fallo } = await rutasDePasos(getQuery(event), { publico, interno, traer: (url: string, opciones: { timeout: number }): Promise<any> => ($fetch as (u: string, o: object) => Promise<any>)(url, opciones) })
  // Una lista vacía por falla de la consola no se queda cinco minutos en la caché del navegador.
  setHeader(event, 'Cache-Control', fallo ? 'no-store' : 'private, max-age=300')
  return { data }
})
