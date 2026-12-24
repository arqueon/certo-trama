// @vitest-environment nuxt
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import IssuePage from '@/pages/issue.vue'
import { useAuthStore } from '~/stores/auth'

describe('issue.vue compatibility with legacy Certo without meta', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    const authStore = useAuthStore()
    authStore.user = { id: 1, username: 'emisor', email: 'emisor@example.test' } as any
    authStore.token = 'test-jwt'
    authStore.profile = { id: 7, name: 'Organizacion Trama', email: 'emisor@example.test', profileType: 'Issuer' }
    authStore.isLoading = false
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it('keeps working when an older Certo omits meta on a short creator badge list', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        data: [
          { id: 11, name: 'Insignia Legada Trama', description: 'Lista corta sin meta' },
        ],
      }),
    })
    globalThis.fetch = fetchMock as any

    const wrapper = await mountSuspended(IssuePage)
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/api/achievements/creator/7?')
    expect(wrapper.text()).toContain('Insignia Legada Trama')
    expect(wrapper.text()).not.toContain('missing pagination metadata')
  })

  it('shows an error instead of treating a potentially truncated 25-item list without meta as complete', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        data: Array.from({ length: 25 }, (_, idx) => ({
          id: idx + 1,
          name: `Insignia Cortada ${idx + 1}`,
          description: 'Sin meta',
        })),
      }),
    })
    globalThis.fetch = fetchMock as any

    const wrapper = await mountSuspended(IssuePage)
    await flushPromises()

    expect(wrapper.text()).toContain('missing pagination metadata')
    expect(wrapper.text()).toContain('Try Again')
    expect(wrapper.text()).not.toContain('Insignia Cortada 1')
  })
})
