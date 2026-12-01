import { describe, expect, it } from 'vitest'
import { customerHref, customerListHref, filterParams, readBack, readCustomerFilters } from './customer-list'

describe('volver a la lista de clientes', () => {
  it('conserva página, búsqueda, filtros, orden y tamaño', () => {
    const f = readCustomerFilters({ q: 'María & Co', tab: 'activos', zone: 'z1', plan: 'p1', router: 'r1', invoices: 'con', promise: 'sin', sort: 'name', dir: 'desc', per: '25' })
    const list = filterParams(f, { page: 32 }).toString()
    const href = customerHref('c1', list, 'servicios')
    const got = new URL(href, 'http://x').searchParams
    expect(got.get('tab')).toBe('servicios')
    expect(customerListHref(got.get('back'))).toBe(`/dashboard/customers?${list}`)
  })
  it('la primera página sin filtros también se recuerda', () => {
    expect(customerHref('c1', '')).toBe('/dashboard/customers/c1?back=')
    expect(customerHref('c1', null)).toBe('/dashboard/customers/c1')
    expect(customerListHref('')).toBe('/dashboard/customers')
  })
  it('nunca sale de la lista ni acepta parámetros ajenos', () => {
    for (const bad of ['https://malo.com', '//malo.com', '/otra?page=2', 'page=-3', 'page=abc', 'page=2.5', 'tab=inventado']) expect(customerListHref(bad)).toBe('/dashboard/customers')
    expect(readBack('page=2&x=1&redirect=//malo.com')).toBe('page=2')
    expect(readBack(['page=4', 'page=9'])).toBe('page=4')
  })
})
