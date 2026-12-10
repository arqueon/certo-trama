import { describe, expect, it } from 'vitest'
import { agruparPorOrganizacion, buscarSeleccion, claveMultiValida, esMulti, esRutaDesconocida, hostDid, hostsLocales, instanciasDe, organizacionDelEmisor, rutaCatalogoPublico, rutaFicha, seleccion, slugValido } from '../../../shared/organizacion'

describe('multi-organización: utilidades compartidas', () => {
  it('slug con el patrón de la consola', () => {
    expect(slugValido('red-btb')).toBe(true)
    expect(slugValido('escuela-tejido-comun')).toBe(true)
    for (const v of ['', 'Red', 'red-', '-red', 'red.btb', 'a/b', 'x'.repeat(64), undefined, 3]) {
      expect(slugValido(v)).toBe(false)
    }
  })
  it('clave del catálogo por organización', () => {
    expect(claveMultiValida('TEJ-01')).toBe(true)
    expect(claveMultiValida('Clave con acentos, y comas')).toBe(true)
    for (const v of ['', '.', '..', 'a/b', 'a\\b', 'a\nb', 'x'.repeat(769)]) {
      expect(claveMultiValida(v)).toBe(false)
    }
  })
  it('organización del emisor: DID de organización local, didSlug o nada', () => {
    const L = ['potenciacomun.org']
    expect(organizacionDelEmisor('did:web:potenciacomun.org:org:red-btb', L)).toBe('red-btb')
    expect(organizacionDelEmisor({ id: 'did:web:potenciacomun.org:org:escuela-tejido-comun', name: 'Escuela' }, L)).toBe('escuela-tejido-comun')
    expect(organizacionDelEmisor({ id: 7, did: 'did:web:potenciacomun.org:org:red-btb' }, L)).toBe('red-btb')
    expect(organizacionDelEmisor({ id: 'did:web:PotenciaComun.org:org:red-btb#key-1' }, L)).toBe('red-btb')
    expect(organizacionDelEmisor({ id: 7, didSlug: 'red-btb' }, L)).toBe('red-btb')
    // Instancias de un solo emisor (UDGPlus) y plataforma: sin organización.
    expect(organizacionDelEmisor({ id: 'did:web:udgplus.udg.mx' }, L)).toBe('')
    expect(organizacionDelEmisor({ id: 'did:web:potenciacomun.org' }, L)).toBe('')
    expect(organizacionDelEmisor({ id: 'did:web:potenciacomun.org:org:Mal_Slug' }, L)).toBe('')
    expect(organizacionDelEmisor({ id: 'did:web:potenciacomun.org:org:red-btb:extra' }, L)).toBe('')
    expect(organizacionDelEmisor(null, L)).toBe('')
  })
  it('un emisor externo con el mismo slug no es la organización local', () => {
    const L = ['potenciacomun.org']
    expect(organizacionDelEmisor('did:web:externo.example:org:red-btb', L)).toBe('')
    expect(organizacionDelEmisor({ id: 'did:web:externo.example:org:red-btb', name: 'Red BTB' }, L)).toBe('')
    // Ni con un didSlug inventado ni mezclando un DID local con uno externo.
    expect(organizacionDelEmisor({ id: 'did:web:externo.example:org:red-btb', didSlug: 'red-btb' }, L)).toBe('')
    expect(organizacionDelEmisor({ id: 'https://externo.example/emisor', didSlug: 'red-btb' }, L)).toBe('')
    expect(organizacionDelEmisor({ id: 'did:key:z6Mk', didSlug: 'red-btb' }, L)).toBe('')
    expect(organizacionDelEmisor({ id: 'did:web:potenciacomun.org:org:red-btb', did: 'did:web:externo.example:org:red-btb' }, L)).toBe('')
    expect(organizacionDelEmisor({ id: 'did:web:potenciacomun.org:org:red-btb', did: 'did:web:potenciacomun.org:org:otra' }, L)).toBe('')
    // Un subdominio o un host con puerto distinto tampoco es local.
    expect(organizacionDelEmisor('did:web:sub.potenciacomun.org:org:red-btb', L)).toBe('')
    expect(organizacionDelEmisor('did:web:potenciacomun.org%3A8443:org:red-btb', L)).toBe('')
    // Sin hosts configurados no se atribuye organización.
    expect(organizacionDelEmisor('did:web:potenciacomun.org:org:red-btb', [])).toBe('')
  })
  it('hosts locales: ISSUER_DID_WEB_HOST y el host de la URL pública, como el backend', () => {
    expect(hostDid('https://potenciacomun.org/')).toBe('potenciacomun.org')
    expect(hostDid('localhost:8443')).toBe('localhost%3A8443')
    expect(hostDid('https://u:p@x.org')).toBe('')
    expect(hostDid('')).toBe('')
    expect(hostsLocales({ websiteUrl: 'https://PotenciaComun.org', issuerDidHost: '' })).toEqual(['potenciacomun.org'])
    expect(hostsLocales({ websiteUrl: 'https://portal.example', issuerDidHost: 'potenciacomun.org' })).toEqual(['potenciacomun.org', 'portal.example'])
    expect(organizacionDelEmisor('did:web:localhost%3A8443:org:red-btb', hostsLocales({ issuerDidHost: 'localhost:8443' }))).toBe('red-btb')
  })
  it('solo un 404 indica una consola en modo unica', () => {
    expect(esRutaDesconocida({ status: 404 })).toBe(true)
    expect(esRutaDesconocida({ statusCode: 404 })).toBe(true)
    expect(esRutaDesconocida({ response: { status: 404 } })).toBe(true)
    for (const e of [{ status: 503 }, { statusCode: 500 }, new Error('timeout'), new Error('404'), null]) {
      expect(esRutaDesconocida(e)).toBe(false)
    }
  })
  it('unica: selección, ruta de ficha e instancias como antes', () => {
    const catalogo = [{ clave: 'A', nombre: 'Ficha A' }, { clave: 'B', nombre: 'Ficha B' }]
    expect(esMulti(catalogo)).toBe(false)
    expect(seleccion(catalogo[0])).toBe('A')
    expect(buscarSeleccion(catalogo, 'B')).toBe(catalogo[1])
    expect(rutaFicha(catalogo[0]!)).toBe('catalogo-publico/A')
    expect(rutaFicha({ clave: 'con espacio' })).toBe('catalogo-publico/con%20espacio')
    const instancias = [{ clave: 'i1' }, { clave: 'i2' }]
    expect(instanciasDe(instancias, '')).toBe(instancias)
  })
  it('multi: la misma clave en dos organizaciones son fichas distintas', () => {
    const catalogo = [
      { clave: 'TEJ-01', nombre: 'Tejido A', organizacion: 'red-btb' },
      { clave: 'TEJ-01', nombre: 'Tejido B', organizacion: 'escuela-tejido-comun' },
    ]
    expect(esMulti(catalogo)).toBe(true)
    expect(new Set(catalogo.map(seleccion)).size).toBe(2)
    expect(buscarSeleccion(catalogo, seleccion(catalogo[1]))?.nombre).toBe('Tejido B')
    expect(buscarSeleccion(catalogo, '')).toBeUndefined()
    expect(rutaFicha(catalogo[1]!)).toBe('catalogo-publico/escuela-tejido-comun/TEJ-01')
    const instancias = [{ clave: 'i', organizacion: 'red-btb' }, { clave: 'i', organizacion: 'escuela-tejido-comun' }]
    expect(instanciasDe(instancias, 'red-btb')).toEqual([instancias[0]])
  })
  it('agrupa claves por organización y arma rutas del catálogo público', () => {
    const grupos = agruparPorOrganizacion([{ clave: 'A', organizacion: 'red-btb' }, { clave: 'A', organizacion: 'red-btb' }, { clave: 'B' }])
    expect([...grupos]).toEqual([['red-btb', ['A']], ['', ['B']]])
    expect(rutaCatalogoPublico('', '/relacionadas')).toBe('/api/publico/catalogo/relacionadas')
    expect(rutaCatalogoPublico('red-btb', '/oferta/relacionadas')).toBe('/api/publico/organizaciones/red-btb/catalogo/oferta/relacionadas')
    expect(rutaCatalogoPublico('../x', '/rutas')).toBe('/api/publico/catalogo/rutas')
  })
})
