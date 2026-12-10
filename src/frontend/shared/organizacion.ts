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
 * Organización emisora de una credencial: el slug de `did:web:<host>:org:<slug>`
 * (ADR 0005) o el `didSlug` del perfil emisor. Cadena vacía si el emisor no es
 * una organización (instancia de un solo emisor, como UDGPlus).
 */
export function organizacionDelEmisor(emisor: any): string {
  const ids = [typeof emisor === 'string' ? emisor : emisor?.id, emisor?.did]
  for (const id of ids) {
    if (typeof id !== 'string' || !id.startsWith('did:web:')) {
      continue
    }
    const partes = id.split(':')
    const slug = partes.length === 5 && partes[3] === 'org' ? partes[4] : ''
    if (slugValido(slug)) {
      return slug
    }
  }
  return slugValido(emisor?.didSlug) ? emisor.didSlug : ''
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
