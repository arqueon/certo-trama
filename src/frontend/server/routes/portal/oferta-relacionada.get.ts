import { CLAVE_UNICA, claveMultiValida, esRutaDesconocida, rutaCatalogoPublico, slugValido } from '#shared/organizacion'
import { defineEventHandler, getQuery, setHeader } from 'h3'

// «Para seguir aprendiendo» (ideas de POK, VoBo del 13-oct-2026): el
// portal pide a la consola, desde el servidor, hasta 3 ofertas institucionales
// relacionadas con la ficha de una credencial. Del lado del servidor no hace
// falta CORS y la VM puede usar la red interna (NUXT_CATALOG_API_URL). Ante
// cualquier falla responde una lista vacía: el bloque simplemente no aparece
// (y esa respuesta no se guarda, ni aquí ni en cachés HTTP).
// Va en /portal y no en /api: en el borde, /api/* es del backend de Certo.
//
// Multi-organización (consola F1, paso 6): con ?organizacion=<slug> (la del
// emisor de la credencial) se consulta el catálogo de esa organización. Solo si
// esa ruta responde 404 (consola en modo unica) se vuelve a la ruta histórica;
// un 503, un timeout o un error de red cuentan como falla.
interface Oferta { clave: string | null, nombre: string | null, tipo: string | null, horas: number | null, modalidad: string | null, inscripcion: string, imagen?: string, motivo: { tipo: string, valor: string } }
const cache = new Map<string, { hasta: number, data: Oferta[] }>()
const VIGENCIA = 10 * 60 * 1000
// Imagen del catálogo histórico o del de una organización (/api/publico/organizaciones/<slug>/catalogo/…).
const IMAGEN = /^\/api\/publico\/(?:organizaciones\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\/)?catalogo\//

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
    return ''
  }
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && !u.username && !u.password ? u.href : ''
  }
  catch {
    return ''
  }
}
const texto = (v: unknown, max = 300) => typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null

/** Núcleo de la ruta, sin Nuxt: se prueba con un `traer` simulado. */
export async function ofertasRelacionadas(q: Record<string, unknown>, { publico, interno, traer }: { publico: string, interno: string, traer: (url: string, opciones: { timeout: number }) => Promise<any> }): Promise<{ data: Oferta[], fallo?: true }> {
  if (!interno || !publico) {
    return { data: [] }
  }
  const organizacion = slugValido(q.organizacion) ? q.organizacion : ''
  const clave = typeof q.clave === 'string' && CLAVE_UNICA.test(q.clave) ? q.clave : ''
  const claveOrganizacion = organizacion && claveMultiValida(q.clave) ? q.clave : ''
  const nombre = typeof q.nombre === 'string' && q.nombre.trim() && q.nombre.length <= 300 ? q.nombre.trim() : ''
  if (!clave && !claveOrganizacion && !nombre) {
    return { data: [] }
  }
  // JSON y no un separador: «A|B»+«C» y «A»+«B|C» son consultas distintas.
  const llave = JSON.stringify([organizacion, claveOrganizacion || clave, nombre])
  const guardada = cache.get(llave)
  if (guardada && guardada.hasta > Date.now()) {
    return { data: guardada.data }
  }
  async function consultar(org: string, conClave: string): Promise<Oferta[]> {
    const consulta = new URLSearchParams({ ...(conClave ? { clave: conClave } : {}), ...(nombre ? { nombre } : {}) })
    if (!consulta.toString()) {
      return []
    }
    const r: any = await traer(`${interno}${rutaCatalogoPublico(org, org ? '/oferta/relacionadas' : '/relacionadas')}?${consulta}`, { timeout: 4000 })
    return (Array.isArray(r?.data) ? r.data : []).slice(0, 3).map((o: any) => ({
      clave: texto(o.clave, org ? 768 : 64),
      nombre: texto(o.nombre),
      tipo: texto(o.tipo, 80),
      horas: Number.isFinite(Number(o.horas)) && Number(o.horas) > 0 ? Number(o.horas) : null,
      modalidad: texto(o.modalidad, 80),
      inscripcion: https(o.inscripcion),
      // La imagen la sirve el catálogo público: se devuelve con su origen público, no el interno.
      ...(typeof o.imagen === 'string' && IMAGEN.test(o.imagen) ? { imagen: `${publico}${o.imagen}` } : {}),
      motivo: { tipo: texto(o.motivo?.tipo, 20) || '', valor: texto(o.motivo?.valor, 120) || '' },
    })).filter((o: Oferta) => o.clave && o.nombre && o.inscripcion)
  }
  try {
    const data = organizacion
      ? await consultar(organizacion, claveOrganizacion).catch((error) => {
          if (esRutaDesconocida(error)) {
            return consultar('', clave)
          }
          throw error
        })
      : await consultar('', clave)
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

export default defineEventHandler(async (event): Promise<{ data: Oferta[] }> => {
  const config = useRuntimeConfig()
  const publico = origen(config.public.catalogUrl || '')
  const interno = String(config.catalogApiUrl || '').replace(/\/$/, '') || publico
  const { data, fallo } = await ofertasRelacionadas(getQuery(event), { publico, interno, traer: (url: string, opciones: { timeout: number }): Promise<any> => ($fetch as (u: string, o: object) => Promise<any>)(url, opciones) })
  // Una lista vacía por falla de la consola no se queda cinco minutos en cachés.
  setHeader(event, 'Cache-Control', fallo ? 'no-store' : 'public, max-age=300')
  return { data }
})
