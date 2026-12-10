// Modo multi-organización de la consola (F1, paso 6). Funciones puras que
// comparten el portal del titular (app) y las rutas /portal/* (server).
//
// La consola decide el modo, no Certo: en `multi` sus respuestas traen
// `organizacion` (slug) en cada ficha, instancia y solicitud, y las consultas
// públicas por ficha van acotadas por slug. Sin `organizacion` todo funciona
// como en modo `unica`.

/** Slug público de organización (PATRON_SLUG de la consola, didSlug de Certo). */
export const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
/** Clave de ficha del catálogo histórico (modo unica). */
export const CLAVE_UNICA = /^[\w.-]{1,64}$/

export function slugValido(valor: unknown): valor is string {
  return typeof valor === 'string' && SLUG.test(valor)
}

/** Clave de ficha en el catálogo por organización (clavePublicaValida de la consola). */
export function claveMultiValida(valor: unknown): valor is string {
  return typeof valor === 'string' && valor.length > 0 && valor.length <= 768
    && !['.', '..'].includes(valor) // eslint-disable-next-line no-control-regex -- se rechazan caracteres de control, como la consola
    && !/[/\\\x00-\x1F\x7F]/.test(valor)
}

/**
 * Host de un did:web tal como aparece en el DID (en minúsculas, el puerto como
 * %3A), a partir de un host o de una URL. Cadena vacía si no se entiende.
 */
export function hostDid(valor: unknown): string {
  if (typeof valor !== 'string' || !valor.trim()) {
    return ''
  }
  try {
    const url = new URL(valor.includes('://') ? valor.trim() : `https://${valor.trim()}`)
    return url.username || url.password ? '' : url.host.toLowerCase().replace(/:/g, '%3A')
  }
  catch {
    return ''
  }
}

/**
 * Hosts de did:web de esta instalación, como los calcula el backend
 * (`platformDid`): ISSUER_DID_WEB_HOST, o el host de la URL pública.
 */
export function hostsLocales(publico: { issuerDidHost?: unknown, websiteUrl?: unknown } | undefined | null): string[] {
  return [...new Set([hostDid(publico?.issuerDidHost), hostDid(publico?.websiteUrl)].filter(Boolean))]
}

/**
 * Organización emisora **local** de una credencial: el slug de
 * `did:web:<host>:org:<slug>` (ADR 0005) cuando <host> es de esta instalación,
 * o el `didSlug` del perfil emisor local. Cadena vacía si el emisor no es una
 * organización de esta instalación (instancia de un solo emisor como UDGPlus,
 * la plataforma o cualquier emisor externo, aunque su DID use el mismo slug).
 * Sin hosts locales no se atribuye organización.
 */
export function organizacionDelEmisor(emisor: any, locales: string[]): string {
  const hosts = new Set((locales || []).map(h => String(h).toLowerCase()).filter(Boolean))
  if (!hosts.size) {
    return ''
  }
  let slug = ''
  for (const id of [typeof emisor === 'string' ? emisor : emisor?.id, emisor?.did]) {
    // El id numérico (o ausente) es el de un perfil de esta base de datos.
    if (id === undefined || id === null || typeof id === 'number') {
      continue
    }
    // Cualquier identificador que no sea un did:web de esta instalación hace al emisor externo.
    const partes = typeof id === 'string' ? id.split('#', 1)[0]!.split(':') : []
    if (partes[0] !== 'did' || partes[1] !== 'web' || !hosts.has(String(partes[2]).toLowerCase())) {
      return ''
    }
    if (partes.length === 5 && partes[3] === 'org' && slugValido(partes[4])) {
      if (slug && slug !== partes[4]) {
        return ''
      }
      slug = partes[4]
    }
    else if (partes.length !== 3) {
      return ''
    }
  }
  return slug || (slugValido(emisor?.didSlug) ? emisor.didSlug : '')
}

export interface ConOrganizacion { clave: string, organizacion?: string }

/** El catálogo viene de una consola en modo multi si alguna fila trae organización. */
export function esMulti(filas: ConOrganizacion[] | undefined | null): boolean {
  return Array.isArray(filas) && filas.some(f => slugValido(f?.organizacion))
}

/** Valor estable para un <option>: en multi la clave solo es única dentro de su organización. */
export function seleccion(fila: ConOrganizacion | null | undefined): string {
  if (!fila?.clave) {
    return ''
  }
  return slugValido(fila.organizacion) ? `${fila.organizacion}/${fila.clave}` : fila.clave
}

/** Busca la fila elegida por su valor de selección, sin interpretar la cadena. */
export function buscarSeleccion<T extends ConOrganizacion>(filas: T[], valor: string): T | undefined {
  return valor ? filas.find(f => seleccion(f) === valor) : undefined
}

/** Ruta (relativa a /api/portal-titular/) del detalle de una ficha. */
export function rutaFicha(fila: ConOrganizacion): string {
  const clave = encodeURIComponent(fila.clave)
  return slugValido(fila.organizacion) ? `catalogo-publico/${fila.organizacion}/${clave}` : `catalogo-publico/${clave}`
}

/** Instancias a las que se puede dirigir la solicitud: en multi, solo las de la organización de la ficha. */
export function instanciasDe<T extends ConOrganizacion>(instancias: T[], organizacion?: string): T[] {
  return slugValido(organizacion) ? instancias.filter(i => i.organizacion === organizacion) : instancias
}

/** Agrupa claves por organización ('' = sin organización, modo unica). */
export function agruparPorOrganizacion(filas: ConOrganizacion[]): Map<string, string[]> {
  const grupos = new Map<string, string[]>()
  for (const f of filas) {
    const org = slugValido(f.organizacion) ? f.organizacion : ''
    const lista = grupos.get(org) || []
    if (f.clave && !lista.includes(f.clave)) {
      lista.push(f.clave)
    }
    grupos.set(org, lista)
  }
  return grupos
}

/** Ruta del proxy público de la consola (/api/publico/…), histórica o por organización. */
export function rutaCatalogoPublico(organizacion: string, resto: string): string {
  return `/api/publico${slugValido(organizacion) ? `/organizaciones/${organizacion}` : ''}/catalogo${resto}`
}

/** Estado HTTP de un error de $fetch/ofetch (o de un error simulado con `status`). */
export function estadoDeError(error: any): number | undefined {
  const estado = error?.status ?? error?.statusCode ?? error?.response?.status
  return typeof estado === 'number' ? estado : undefined
}

/**
 * La consola en modo unica no conoce /api/publico/organizaciones/… y lo
 * contesta con 404. Solo ese 404 autoriza volver a la ruta histórica: un 503,
 * un timeout o un error de red no dicen nada del modo y no se disfrazan de
 * «sin resultados».
 */
export function esRutaDesconocida(error: unknown): boolean {
  return estadoDeError(error) === 404
}
