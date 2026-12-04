// Carpeta de marca de la instancia (NUXT_BRAND_DIR). El núcleo no lleva la marca
// de ninguna institución: logotipos, hoja de estilo, fuentes e iconos se montan
// fuera y se sirven en tiempo de ejecución, sin recompilar.
import { realpath, stat } from 'node:fs/promises'
import { extname, relative as relativePath, resolve, sep } from 'node:path'

/** Rutas de la raíz que la carpeta de marca puede sustituir; sin ella, las neutras. */
export const ROOT_BRAND_FILES = [
  'favicon.ico',
  'favicon-16x16.png',
  'favicon-32x32.png',
  'apple-touch-icon.png',
  'android-chrome-192x192.png',
  'android-chrome-512x512.png',
  'site.webmanifest',
  'og-default.png',
]

// Solo recursos estáticos de presentación: ni HTML ni JavaScript.
const TYPES: Record<string, string> = {
  '.avif': 'image/avif',
  '.css': 'text/css; charset=utf-8',
  '.ico': 'image/vnd.microsoft.icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

export function brandContentType(name: string): string {
  return TYPES[extname(name).toLowerCase()] || ''
}

// Cada tramo empieza por letra, cifra o «_»: fuera «..» y los archivos ocultos.
function isPublicName(path: string): boolean {
  return path.split('/').every(part => /^\w[\w.-]*$/.test(part))
}

/**
 * Archivo de la carpeta de marca, o null. `relative` llega de la URL: no admite
 * «..», archivos ocultos ni enlaces simbólicos que salgan de la carpeta.
 */
export async function findBrandFile(dir: string, relative: string) {
  const type = brandContentType(relative)
  if (!dir || !type || !isPublicName(relative)) {
    return null
  }
  try {
    const root = await realpath(resolve(dir))
    const path = await realpath(resolve(root, relative))
    // El destino de un enlace simbólico cumple las mismas reglas que su nombre.
    const target = relativePath(root, path).split(sep).join('/')
    if (!path.startsWith(root.endsWith(sep) ? root : root + sep) || !brandContentType(target) || !isPublicName(target)) {
      return null
    }
    const info = await stat(path)
    return info.isFile() ? { path, type, size: info.size, modified: info.mtime } : null
  }
  catch {
    return null
  }
}
