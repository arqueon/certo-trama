// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { findBrandFile } from '../../../server/utils/brand-files'

describe('carpeta de marca de la instancia', () => {
  let base = ''
  let dir = ''
  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), 'marca-'))
    dir = join(base, 'marca')
    mkdirSync(join(dir, 'fonts'), { recursive: true })
    writeFileSync(join(dir, 'hoja.css'), ':root{}')
    writeFileSync(join(dir, 'fonts', 'letra.woff2'), 'x')
    writeFileSync(join(dir, '.env.txt'), 'secreto')
    writeFileSync(join(dir, 'pagina.html'), '<script></script>')
    writeFileSync(join(base, 'fuera.css'), 'secreto')
    symlinkSync(join(base, 'fuera.css'), join(dir, 'enlace.css'))
    symlinkSync(join(dir, '.env.txt'), join(dir, 'alias.txt'))
    symlinkSync(join(dir, 'hoja.css'), join(dir, 'alias.css'))
  })
  afterAll(() => rmSync(base, { recursive: true, force: true }))

  it('encuentra los archivos de la carpeta, también en subcarpetas', async () => {
    expect(await findBrandFile(dir, 'hoja.css')).toMatchObject({ type: 'text/css; charset=utf-8', size: 7 })
    expect(await findBrandFile(dir, 'fonts/letra.woff2')).toMatchObject({ type: 'font/woff2' })
  })
  it('sigue los enlaces simbólicos que apuntan a un recurso de la misma carpeta', async () => {
    expect(await findBrandFile(dir, 'alias.css')).toMatchObject({ size: 7 })
  })
  it.each(['../fuera.css', 'fonts/../../fuera.css', 'enlace.css', 'alias.txt', '.env.txt', 'pagina.html', 'fonts', 'no-existe.css', ''])(
    'no entrega «%s»',
    async (name) => {
      expect(await findBrandFile(dir, name)).toBeNull()
    },
  )
  it('sin carpeta configurada no entrega nada', async () => {
    expect(await findBrandFile('', 'hoja.css')).toBeNull()
  })
})
