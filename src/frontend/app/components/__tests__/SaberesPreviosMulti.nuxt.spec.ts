// @vitest-environment nuxt
// Página del portal del titular: la ficha se elige por el par organización y
// clave (multi), las instancias se acotan a esa organización y la solicitud
// lleva `organizacion`. En unica nada cambia.
import { mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import SaberesPrevios from '@/pages/saberes-previos.vue'

let pedidos: string[] = []
let presentado: any
function consola(catalogo: any[], instancias: any[]) {
  registerEndpoint('/api/portal-titular/sesion', () => ({ data: { nombre: 'Titular', correo: 't@example.invalid', correoVerificado: true } }))
  registerEndpoint('/api/portal-titular/catalogo-publico', () => ({ data: catalogo }))
  registerEndpoint('/api/portal-titular/instancias', () => ({ data: instancias }))
  registerEndpoint('/api/portal-titular/solicitudes-saberes', {
    method: 'GET',
    handler: () => ({ data: [], meta: { pagina: 1 } }),
  })
  registerEndpoint('/api/portal-titular/solicitudes-saberes', {
    method: 'POST',
    handler: async (event: any) => {
      const { readBody } = await import('h3')
      presentado = (await readBody(event)).data
      return { data: { referencia: 'r-1', estado: 'presentada', createdAt: '2026-12-09T12:00:00Z', descripcionSaberes: 'x', logro: { clave: 'TEJ-01', nombre: 'Tejido' } } }
    },
  })
  for (const f of catalogo) {
    const ruta = f.organizacion ? `/api/portal-titular/catalogo-publico/${f.organizacion}/${f.clave}` : `/api/portal-titular/catalogo-publico/${f.clave}`
    registerEndpoint(ruta, () => {
      pedidos.push(ruta)
      return { data: f }
    })
  }
}
beforeEach(() => {
  pedidos = []
  presentado = undefined
  const config: any = useRuntimeConfig()
  config.public.portalTitularEnabled = 'true'
  config.public.apiUrl = ''
})

async function llenarYEnviar(wrapper: any) {
  for (const [sel, valor] of [['textarea', 'Sé tejer en telar de cintura']]) {
    const campo = wrapper.find(sel)
    if (campo.exists()) {
      await campo.setValue(valor)
    }
  }
  await wrapper.get('form').trigger('submit')
  await vi.waitFor(() => expect(presentado).toBeDefined(), { timeout: 4000 })
}

describe('saberes previos en modo multi', () => {
  const catalogo = [
    { clave: 'TEJ-01', nombre: 'Tejido', organizacion: 'red-btb' },
    { clave: 'TEJ-01', nombre: 'Tejido', organizacion: 'escuela-tejido-comun' },
  ]
  const instancias = [
    { clave: 'inst', nombre: 'Coordinación Red BTB', activa: true, organizacion: 'red-btb' },
    { clave: 'inst-b', nombre: 'Coordinación Escuela', activa: true, organizacion: 'escuela-tejido-comun' },
  ]
  it('distingue la misma clave por organización, acota instancias y envía la organización', async () => {
    consola(catalogo, instancias)
    const wrapper = await mountSuspended(SaberesPrevios)
    await vi.waitFor(() => expect(wrapper.findAll('select option').length).toBeGreaterThan(2), { timeout: 4000 })
    const fichas = wrapper.findAll('select').find(s => s.findAll('option').some(o => o.text().includes('Tejido')))!
    expect(fichas.findAll('option').map(o => o.text()).filter(t => t.includes('Tejido')))
      .toEqual(['Tejido · red-btb', 'Tejido · escuela-tejido-comun'])
    const instanciaSelect = wrapper.findAll('select').find(s => s !== fichas)!
    // Sin ficha elegida no se ofrecen instancias.
    expect(instanciaSelect.findAll('option').filter(o => o.attributes('value'))).toHaveLength(0)
    await fichas.setValue('escuela-tejido-comun/TEJ-01')
    await flushPromises()
    expect(pedidos).toEqual(['/api/portal-titular/catalogo-publico/escuela-tejido-comun/TEJ-01'])
    expect(instanciaSelect.findAll('option').filter(o => o.attributes('value')).map(o => o.text())).toEqual(['Coordinación Escuela'])
    await instanciaSelect.setValue('inst-b')
    await llenarYEnviar(wrapper)
    expect(presentado).toMatchObject({ claveLogro: 'TEJ-01', instancia: 'inst-b', organizacion: 'escuela-tejido-comun' })
  })
})

describe('saberes previos en modo unica', () => {
  it('ficha por clave y solicitud sin organización', async () => {
    consola([{ clave: 'UNI-01', nombre: 'Ficha única' }], [{ clave: 'i1', nombre: 'Instancia', activa: true }])
    const wrapper = await mountSuspended(SaberesPrevios)
    await vi.waitFor(() => expect(wrapper.findAll('select option').length).toBeGreaterThan(2), { timeout: 4000 })
    const fichas = wrapper.findAll('select').find(s => s.findAll('option').some(o => o.text() === 'Ficha única'))!
    const instanciaSelect = wrapper.findAll('select').find(s => s !== fichas)!
    await fichas.setValue('UNI-01')
    await flushPromises()
    expect(pedidos).toEqual(['/api/portal-titular/catalogo-publico/UNI-01'])
    await instanciaSelect.setValue('i1')
    await llenarYEnviar(wrapper)
    expect(presentado).toMatchObject({ claveLogro: 'UNI-01', instancia: 'i1' })
    expect(presentado).not.toHaveProperty('organizacion')
  })
})
