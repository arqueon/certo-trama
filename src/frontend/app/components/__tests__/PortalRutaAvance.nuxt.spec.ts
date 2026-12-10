// @vitest-environment nuxt
import { mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { hostsLocales } from '#shared/organizacion'
import PortalRutaAvance from '@/components/portal/PortalRutaAvance.vue'

const cred = (clave: string, extra: Record<string, unknown> = {}) => ({ id: clave, name: clave, achievement: { metadata0023: { humanCode: clave } }, ...extra })
const ruta = {
  clave: 'RUTA-1', nombre: 'Ruta en herramientas digitales', url: 'https://catalogo.test/publico/catalogo/RUTA-1',
  avance: 'https://catalogo.test/api/publico/catalogo/rutas/RUTA-1/avance',
  pasos: [
    { clave: 'A', nombre: 'Excel' },
    { clave: 'B', nombre: 'Habilitación' },
    { clave: 'C', nombre: 'Servicio', inscripcion: 'https://microcredenciales.udg.mx/servicio' },
  ],
}

describe('vista de avance de rutas', () => {
  it('muestra «2 de 3», la insignia de avance y el paso que falta con su oferta', async () => {
    let pedidos = ''
    registerEndpoint('/portal/rutas', (event: any) => {
      pedidos = new URL(event.node.req.url, 'http://x').searchParams.get('pasos') || ''
      return { data: [ruta] }
    })
    const wrapper = await mountSuspended(PortalRutaAvance, { props: { credentials: [cred('A'), cred('B'), cred('C', { revoked: true })] } })
    await flushPromises()
    // Solo se preguntan las fichas de credenciales vigentes.
    expect(pedidos.split(',').sort()).toEqual(['A', 'B'])
    const tarjeta = wrapper.get('[data-ruta="RUTA-1"]')
    expect(tarjeta.text()).toContain('2 of 3')
    expect(tarjeta.get('img').attributes('src')).toBe(`${ruta.avance}?hechos=2`)
    const falta = tarjeta.get('a[href="https://microcredenciales.udg.mx/servicio"]')
    expect(falta.attributes('target')).toBe('_blank')
  })
  it('con foco, solo las rutas de esa ficha; una ruta ya recibida se muestra completada', async () => {
    registerEndpoint('/portal/rutas', () => ({ data: [ruta, { ...ruta, clave: 'RUTA-2', nombre: 'Otra', pasos: [{ clave: 'X', nombre: 'X' }, { clave: 'Y', nombre: 'Y' }] }] }))
    const wrapper = await mountSuspended(PortalRutaAvance, { props: { foco: 'A', credentials: [cred('A'), cred('B'), cred('C'), cred('RUTA-1'), cred('X')] } })
    await flushPromises()
    expect(wrapper.findAll('[data-ruta]').map(n => n.attributes('data-ruta'))).toEqual(['RUTA-1'])
    expect(wrapper.text()).toContain('Pathway completed')
  })
  it('no aparece si ninguna ruta incluye sus credenciales', async () => {
    registerEndpoint('/portal/rutas', () => ({ data: [] }))
    const wrapper = await mountSuspended(PortalRutaAvance, { props: { credentials: [cred('A')] } })
    await flushPromises()
    expect(wrapper.find('[data-testid="ruta-avance"]').exists()).toBe(false)
  })
})

describe('vista de avance de rutas en multi-organización', () => {
  // El host local es el de la configuración de la instalación (websiteUrl en las pruebas).
  const host = () => hostsLocales(useRuntimeConfig().public)[0]
  const emisor = (slug: string, h = host()) => ({ issuer: { id: `did:web:${h}:org:${slug}`, name: slug } })
  const respuestaPorOrganizacion = (event: any) => {
    const organizacion = new URL(event.node.req.url, 'http://x').searchParams.get('organizacion') || ''
    return { data: [{ ...ruta, organizacion, nombre: `Ruta de ${organizacion}`, avance: `https://catalogo.test/api/publico/organizaciones/${organizacion}/catalogo/rutas/RUTA-1/avance` }] }
  }
  it('pregunta a cada organización por sus fichas y cuenta el avance por organización', async () => {
    const pedidos: Record<string, string[]> = {}
    registerEndpoint('/portal/rutas', (event: any) => {
      const params = new URL(event.node.req.url, 'http://x').searchParams
      const organizacion = params.get('organizacion') || ''
      pedidos[organizacion] = params.getAll('pasos')
      // Las dos organizaciones tienen una ruta con la misma clave y pasos de igual clave.
      return { data: [{ ...ruta, organizacion, nombre: `Ruta de ${organizacion}`, avance: `https://catalogo.test/api/publico/organizaciones/${organizacion}/catalogo/rutas/RUTA-1/avance` }] }
    })
    const wrapper = await mountSuspended(PortalRutaAvance, { props: { credentials: [
      cred('A', emisor('red-btb')),
      cred('B', emisor('red-btb')),
      cred('A', emisor('escuela-tejido-comun')),
    ] } })
    await flushPromises()
    expect(pedidos['red-btb']?.sort()).toEqual(['A', 'B'])
    expect(pedidos['escuela-tejido-comun']).toEqual(['A'])
    const tarjetas = wrapper.findAll('[data-ruta="RUTA-1"]')
    expect(tarjetas).toHaveLength(2)
    const de = (org: string) => tarjetas.find(t => t.attributes('data-organizacion') === org)!
    expect(de('red-btb').text()).toContain('2 of 3')
    expect(de('escuela-tejido-comun').text()).toContain('1 of 3')
    expect(de('escuela-tejido-comun').get('img').attributes('src'))
      .toBe('https://catalogo.test/api/publico/organizaciones/escuela-tejido-comun/catalogo/rutas/RUTA-1/avance?hechos=1')
  })
  it('con foco, solo las rutas de la organización de la credencial abierta, aunque otra tenga la misma clave', async () => {
    registerEndpoint('/portal/rutas', respuestaPorOrganizacion)
    const credentials = [cred('A', emisor('red-btb')), cred('A', emisor('escuela-tejido-comun'))]
    const deA = await mountSuspended(PortalRutaAvance, { props: { foco: 'A', focoOrganizacion: 'red-btb', credentials } })
    await flushPromises()
    expect(deA.findAll('[data-ruta]').map(n => n.attributes('data-organizacion'))).toEqual(['red-btb'])
    expect(deA.text()).toContain('Ruta de red-btb')
    expect(deA.text()).not.toContain('Ruta de escuela-tejido-comun')
    const deB = await mountSuspended(PortalRutaAvance, { props: { foco: 'A', focoOrganizacion: 'escuela-tejido-comun', credentials } })
    await flushPromises()
    expect(deB.findAll('[data-ruta]').map(n => n.attributes('data-organizacion'))).toEqual(['escuela-tejido-comun'])
  })
  it('una credencial de un emisor externo con el mismo slug no cuenta como avance local', async () => {
    const pedidos: Record<string, string[]> = {}
    registerEndpoint('/portal/rutas', (event: any) => {
      const params = new URL(event.node.req.url, 'http://x').searchParams
      const organizacion = params.get('organizacion') || ''
      pedidos[organizacion] = organizacion ? params.getAll('pasos') : (params.get('pasos') || '').split(',')
      return organizacion ? respuestaPorOrganizacion(event) : { data: [] }
    })
    const wrapper = await mountSuspended(PortalRutaAvance, { props: { credentials: [
      cred('A', emisor('red-btb')),
      cred('B', emisor('red-btb', 'externo.example')),
    ] } })
    await flushPromises()
    expect(pedidos['red-btb']).toEqual(['A'])
    expect(pedidos['']).toEqual(['B'])
    expect(wrapper.get('[data-organizacion="red-btb"]').text()).toContain('1 of 3')
  })
})
