// /marca/* sale de la carpeta de marca de la instancia (NUXT_BRAND_DIR). Los
// iconos, site.webmanifest y og-default.png salen de ella si los trae; si no,
// de los neutros del núcleo (server/assets/marca-neutra). Van por aquí y no por
// public/ porque Nitro fija los archivos públicos al compilar.
import { readFile } from 'node:fs/promises'
import { brandContentType, findBrandFile, ROOT_BRAND_FILES } from '../utils/brand-files'

export default defineEventHandler(async (event) => {
  if (event.method !== 'GET' && event.method !== 'HEAD') {
    return
  }
  const path = getRequestURL(event).pathname
  const isRoot = ROOT_BRAND_FILES.includes(path.slice(1))
  if (!isRoot && !path.startsWith('/marca/')) {
    return
  }
  let name = path.slice(isRoot ? 1 : '/marca/'.length)
  try {
    // findBrandFile valida el nombre ya decodificado.
    name = decodeURIComponent(name)
  }
  catch {
    throw createError({ statusCode: 404, statusMessage: 'Not Found' })
  }
  const dir = String(useRuntimeConfig(event).brandDir || '')
  const file = await findBrandFile(dir, name)

  if (!file && !isRoot) {
    throw createError({ statusCode: 404, statusMessage: 'Not Found' })
  }

  setResponseHeader(event, 'X-Content-Type-Options', 'nosniff')
  setResponseHeader(event, 'Content-Type', file?.type || brandContentType(name))
  // Un SVG abierto directamente es un documento en el origen del portal: sin
  // guiones ni acceso a ese origen. En <img> no cambia nada.
  if (name.toLowerCase().endsWith('.svg')) {
    setResponseHeader(event, 'Content-Security-Policy', 'default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; font-src data:; sandbox')
  }
  // Se revalida siempre: la carpeta puede cambiar sin recompilar ni reiniciar.
  setResponseHeader(event, 'Cache-Control', 'public, max-age=0, must-revalidate')

  if (!file) {
    return await useStorage('assets:server').getItemRaw(`marca-neutra:${name}`)
  }

  const etag = `W/"${file.size.toString(16)}-${file.modified.getTime().toString(16)}"`
  setResponseHeader(event, 'ETag', etag)
  setResponseHeader(event, 'Last-Modified', file.modified.toUTCString())
  const known = (getRequestHeader(event, 'if-none-match') || '').split(',').map(value => value.trim())
  if (known.includes(etag) || known.includes('*')) {
    setResponseStatus(event, 304)
    return ''
  }
  return await readFile(file.path)
})
