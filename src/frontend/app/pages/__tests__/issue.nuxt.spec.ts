// @vitest-environment nuxt
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import IssuePage from '@/pages/issue.vue'
import { useAuthStore } from '@/stores/auth'

function makeJsonResponse(body: unknown, status = 200, statusText = 'OK', contentType = 'application/json; charset=utf-8') {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    headers: new Headers({ 'content-type': contentType }),
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  }
}

describe('pages/issue.vue — batch issuance outcomes', () => {
  const fetchMock = vi.fn()
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    fetchMock.mockReset()
    globalThis.fetch = fetchMock as any
    const authStore = useAuthStore()
    authStore.token = 'test-jwt'
    authStore.user = {
      id: 1,
      username: 'issuer_test',
      email: 'issuer@example.test',
    }
    authStore.profile = {
      id: 7,
      name: 'Test Issuer',
      email: 'issuer@example.test',
      profileType: 'Issuer',
    }
    authStore.isLoading = false
    const { setLocale } = useI18n()
    setLocale('en')
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  function setupTemplatesAndBatch(batchHandler: () => Promise<any> | any) {
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes('/api/achievements')) {
        return makeJsonResponse({
          data: [
            {
              id: 101,
              name: 'Demo Badge',
              description: 'Fictional test badge',
              image: null,
              creator: { data: { attributes: { name: 'Test Issuer' } } },
            },
          ],
          meta: { pagination: { page: 1, pageSize: 50, pageCount: 1, total: 1 } },
        })
      }
      if (String(url).includes('/api/credentials/batch-issue')) {
        return await batchHandler()
      }
      return makeJsonResponse({}, 404, 'Not Found')
    })
  }

  async function selectTemplateAndFillRecipient(
    wrapper: Awaited<ReturnType<typeof mountSuspended>>,
    name = 'Ana Test',
    email = 'ana@example.test',
  ) {
    await flushPromises()
    const templateCard = wrapper.findAll('h3').find(h => h.text().includes('Demo Badge'))
    expect(templateCard).toBeDefined()
    await templateCard!.trigger('click')
    await wrapper.find('input[placeholder="Recipient name"]').setValue(name)
    await wrapper.find('input[placeholder="Email address"]').setValue(email)
  }

  it('keeps results visible after issuing, clears recipient inputs, disables resubmission, and moves focus to summary', async () => {
    setupTemplatesAndBatch(() => makeJsonResponse({
      results: [
        {
          success: true,
          recipient: 'ana@example.test',
          data: {
            credential: { credentialId: 'urn:uuid:1' },
            notification: { sent: true },
          },
        },
      ],
    }))

    const wrapper = await mountSuspended(IssuePage, { attachTo: document.body })
    try {
      await selectTemplateAndFillRecipient(wrapper)

      const submitBtn = wrapper.find('button[type="submit"]')
      expect(submitBtn.attributes('disabled')).toBeUndefined()

      await wrapper.find('form').trigger('submit.prevent')
      await flushPromises()

      const summary = wrapper.find('[data-testid="batch-summary"]')
      expect(summary.exists()).toBe(true)
      expect(summary.attributes('data-tone')).toBe('success')
      // Focus moves to outcome banner instead of dropping to BODY
      expect(document.activeElement).toBe(summary.element)

      const rows = wrapper.findAll('[data-testid="batch-result-row"]')
      expect(rows).toHaveLength(1)
      expect(rows[0]!.attributes('data-status')).toBe('issued')
      expect(rows[0]!.text()).toContain('Ana Test')
      expect(rows[0]!.text()).toContain('ana@example.test')
      expect(rows[0]!.text()).toContain('Issued')

      // Recipient inputs are cleared and submit button is disabled to prevent duplicate batch send
      expect((wrapper.find('input[placeholder="Recipient name"]').element as HTMLInputElement).value).toBe('')
      expect((wrapper.find('input[placeholder="Email address"]').element as HTMLInputElement).value).toBe('')
      expect(wrapper.find('button[type="submit"]').attributes('disabled')).toBeDefined()

      // All-issued batch renders NO action buttons or group guidance
      expect(wrapper.find('[data-testid="load-not-issued"]').exists()).toBe(false)
      expect(wrapper.find('[data-testid="copy-check-list"]').exists()).toBe(false)
      expect(wrapper.find('[data-testid="results-group-guidance"]').exists()).toBe(false)
    }
    finally {
      wrapper.unmount()
    }
  })

  it('prevents double submission while in flight (disables button and guards handleIssue against duplicate submits)', async () => {
    let resolveBatch!: (value: any) => void
    let batchCalls = 0
    setupTemplatesAndBatch(() => {
      batchCalls += 1
      return new Promise((resolve) => {
        resolveBatch = resolve
      })
    })

    const wrapper = await mountSuspended(IssuePage)
    await selectTemplateAndFillRecipient(wrapper, 'Doble Prueba', 'doble@example.test')

    // First submit starts request
    await wrapper.find('form').trigger('submit.prevent')
    // Submit button MUST be disabled while in flight (kills canSubmit without !isLoading mutation)
    expect(wrapper.find('button[type="submit"]').attributes('disabled')).toBeDefined()

    // Second programmatic submit while still loading must be ignored by handleIssue guard
    await wrapper.find('form').trigger('submit.prevent')
    await wrapper.find('form').trigger('submit.prevent')
    expect(batchCalls).toBe(1)

    resolveBatch(makeJsonResponse({
      results: [
        { success: true, recipient: 'doble@example.test', data: { notification: { sent: true } } },
      ],
    }))
    await flushPromises()

    expect(batchCalls).toBe(1)
    expect(wrapper.findAll('[data-testid="batch-result-row"]')).toHaveLength(1)
  })

  it('distinguishes issued without email (warning, not green) and tells user not to re-issue', async () => {
    setupTemplatesAndBatch(() => makeJsonResponse({
      results: [
        {
          success: true,
          recipient: 'luis@example.test',
          data: {
            credential: { credentialId: 'urn:uuid:2' },
            notification: { sent: false, error: 'Failed to send notification email' },
          },
        },
      ],
    }))

    const wrapper = await mountSuspended(IssuePage)
    await selectTemplateAndFillRecipient(wrapper, 'Luis Test', 'luis@example.test')
    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    const summary = wrapper.find('[data-testid="batch-summary"]')
    expect(summary.exists()).toBe(true)
    expect(summary.attributes('data-tone')).toBe('warning')
    expect(summary.text()).toMatch(/do not issue/i)

    const row = wrapper.find('[data-testid="batch-result-row"]')
    expect(row.attributes('data-status')).toBe('issued_no_email')
    expect(row.find('.i-heroicons-exclamation-triangle').exists()).toBe(true)
    expect(row.find('[data-testid="row-status-badge"]').text()).toContain('Issued (email not sent)')
    expect(row.find('[data-testid="row-detail"]').text()).toMatch(/do not issue it again/i)
  })

  it('shows not_issued with translated reason when credentialCreated is false and allows loading not-issued into form', async () => {
    setupTemplatesAndBatch(() => makeJsonResponse({
      results: [
        {
          success: false,
          recipient: 'marta@example.test',
          error: 'email must be a valid email',
          credentialCreated: false,
        },
      ],
    }))

    const wrapper = await mountSuspended(IssuePage)
    await selectTemplateAndFillRecipient(wrapper, 'Marta Test', 'marta@example.test')
    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    const summary = wrapper.find('[data-testid="batch-summary"]')
    expect(summary.attributes('data-tone')).toBe('error')

    const row = wrapper.find('[data-testid="batch-result-row"]')
    expect(row.attributes('data-status')).toBe('not_issued')
    expect(row.find('.i-heroicons-x-circle').exists()).toBe(true)
    expect(row.find('[data-testid="row-status-badge"]').text()).toContain('Not issued')
    expect(row.find('[data-testid="row-detail"]').text()).toContain('Invalid email address.')

    // Clicking "Load not issued into form" restores the confirmed not_issued recipient
    const loadBtn = wrapper.find('[data-testid="load-not-issued"]')
    expect(loadBtn.exists()).toBe(true)
    await loadBtn.trigger('click')
    expect((wrapper.find('input[placeholder="Recipient name"]').element as HTMLInputElement).value).toBe('Marta Test')
    expect((wrapper.find('input[placeholder="Email address"]').element as HTMLInputElement).value).toBe('marta@example.test')
  })

  it('renders a mixed batch with all four states distinguished by icon, badge text, and details', async () => {
    setupTemplatesAndBatch(() => makeJsonResponse({
      results: [
        {
          success: true,
          recipient: 'ana@example.test',
          data: { notification: { sent: true } },
        },
        {
          success: true,
          recipient: 'luis@example.test',
          data: { notification: { sent: false, error: 'Failed to send notification email' } },
        },
        {
          success: false,
          recipient: 'marta@example.test',
          error: 'Expiration date is invalid',
          credentialCreated: false,
        },
        {
          success: false,
          recipient: 'carlos@example.test',
          error: 'The credential was created but its issuance did not finish.',
          credentialCreated: true,
        },
        {
          success: false,
          recipient: 'sofia@example.test',
          error: 'The issuance failed and the credential may have been created.',
        },
      ],
    }))

    const wrapper = await mountSuspended(IssuePage)
    await selectTemplateAndFillRecipient(wrapper)
    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    const summary = wrapper.find('[data-testid="batch-summary"]')
    expect(summary.attributes('data-tone')).toBe('caution')
    expect(summary.attributes('role')).toBe('alert')
    expect(summary.text()).not.toMatch(/\bfailed\b/i)

    const countsText = wrapper.find('[data-testid="batch-summary-counts"]').text()
    expect(countsText).toContain('1 issued')
    expect(countsText).toContain('1 issued without email')
    expect(countsText).toContain('1 not issued')
    expect(countsText).toContain('2 to check before retrying')

    const rows = wrapper.findAll('[data-testid="batch-result-row"]')
    expect(rows).toHaveLength(5)
    expect(rows.map(r => r.attributes('data-status'))).toEqual([
      'issued',
      'issued_no_email',
      'not_issued',
      'check_before_retry',
      'check_before_retry',
    ])

    expect(rows[0]!.find('.i-heroicons-check-circle').exists()).toBe(true)
    expect(rows[1]!.find('.i-heroicons-exclamation-triangle').exists()).toBe(true)
    expect(rows[2]!.find('.i-heroicons-x-circle').exists()).toBe(true)
    expect(rows[3]!.find('.i-heroicons-question-mark-circle').exists()).toBe(true)
    expect(rows[4]!.find('.i-heroicons-question-mark-circle').exists()).toBe(true)

    expect(rows[3]!.text()).not.toMatch(/\bfailed\b/i)
    expect(rows[3]!.find('[data-testid="row-detail"]').text()).toMatch(/created, but issuance did not finish/i)
    expect(rows[4]!.text()).not.toMatch(/\bfailed\b/i)
    expect(rows[4]!.find('[data-testid="row-detail"]').text()).toMatch(/Could not confirm whether the credential was created/i)

    // Clicking "Load not issued into form" loads ONLY the 1 not_issued row into editable inputs (never issued/issued_no_email/check_before_retry) and does NOT auto-submit
    const callsBeforeLoad = fetchMock.mock.calls.length
    await wrapper.find('[data-testid="load-not-issued"]').trigger('click')
    const editableRows = wrapper.findAll('[data-testid="manual-recipient-row"]')
    expect(editableRows).toHaveLength(1)
    expect((editableRows[0]!.find('input[placeholder="Email address"]').element as HTMLInputElement).value).toBe('marta@example.test')
    expect(fetchMock.mock.calls.length).toBe(callsBeforeLoad)

    // Group guidance explains what to do with both groups
    const guidanceText = wrapper.find('[data-testid="results-group-guidance"]').text()
    expect(guidanceText).toMatch(/Not issued:/i)
    expect(guidanceText).toMatch(/To check:/i)

    // Copy check list copies plain text (one per line with status) for ONLY the 2 check_before_retry rows
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })
    await wrapper.find('[data-testid="copy-check-list"]').trigger('click')
    await flushPromises()
    expect(writeText).toHaveBeenCalledTimes(1)
    const copied = writeText.mock.calls[0]![0] as string
    expect(copied).toContain('Check before retrying (reference list')
    expect(copied).toContain('- [Check before retrying] carlos@example.test')
    expect(copied).toContain('- [Check before retrying] sofia@example.test')
    expect(copied).not.toContain('ana@example.test')
    expect(copied).not.toContain('luis@example.test')
    expect(copied).not.toContain('marta@example.test')
  })

  it('loads ONLY not_issued rows (never issued) as editable inputs when multiple not_issued rows exist in a mixed batch', async () => {
    setupTemplatesAndBatch(() => makeJsonResponse({
      results: [
        { success: true, recipient: 'issued1@example.test', data: { notification: { sent: true } } },
        { success: true, recipient: 'issued2@example.test', data: { notification: { sent: false } } },
        { success: false, recipient: 'bad1@example.test', error: 'Invalid email', credentialCreated: false },
        { success: false, recipient: 'bad2@example.test', error: 'Invalid email', credentialCreated: false },
      ],
    }))

    const wrapper = await mountSuspended(IssuePage)
    await selectTemplateAndFillRecipient(wrapper)
    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    // No check-list button when no check_before_retry rows exist
    expect(wrapper.find('[data-testid="copy-check-list"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="load-not-issued"]').exists()).toBe(true)

    await wrapper.find('[data-testid="load-not-issued"]').trigger('click')
    const editableRows = wrapper.findAll('[data-testid="manual-recipient-row"]')
    expect(editableRows).toHaveLength(2)
    const loadedEmails = editableRows.map(r => (r.find('input[placeholder="Email address"]').element as HTMLInputElement).value)
    expect(loadedEmails).toEqual(['bad1@example.test', 'bad2@example.test'])
  })

  it('main CSV importer accepts extra estado column and leading apostrophes verbatim, ignores name-without-email, and rejects copied check list text', async () => {
    setupTemplatesAndBatch(() => makeJsonResponse({ results: [] }))
    const wrapper = await mountSuspended(IssuePage)
    await flushPromises()

    async function uploadTextFile(content: string) {
      const input = wrapper.find('#csv-upload').element as HTMLInputElement
      const file = new File([content], 'test.csv', { type: 'text/csv' })
      Object.defineProperty(input, 'files', { value: [file], configurable: true })
      await wrapper.find('#csv-upload').trigger('change')
      await new Promise(resolve => setTimeout(resolve, 30))
      await flushPromises()
    }

    // 1. Standard CSV with extra "estado" column, leading apostrophe, and a name-without-email row
    await uploadTextFile([
      'name,email,estado',
      '\'@maria Apóstrofo,maria@example.test,activo',
      'Nombre Sin Correo,',
    ].join('\n'))
    expect(wrapper.text()).toContain('1 recipients loaded from CSV')
    const listText = wrapper.find('ul.max-h-32').text()
    expect(listText).toContain('\'@maria Apóstrofo <maria@example.test>')
    expect(listText).not.toContain('Nombre Sin Correo')

    // Clear CSV and try importing the plain-text check list -> rejected by main importer!
    await wrapper.findAll('button').find(b => b.text().trim() === 'Clear')!.trigger('click')
    await flushPromises()

    const copiedCheckList = [
      'Check before retrying (reference list — do not import as a batch)',
      '- [Check before retrying] Rosa Offline <rosa@example.test>',
      '- [Check before retrying] Diego Offline <diego@example.test>',
    ].join('\n')
    await uploadTextFile(copiedCheckList)
    expect(wrapper.text()).toContain('CSV file is empty or invalid')
    expect(wrapper.text()).not.toContain('recipients loaded from CSV')
  })

  it.each([
    ['500 with credentialCreated: true', () => makeJsonResponse({ data: null, error: { status: 500, name: 'InternalServerError', message: 'Created unfinished', details: { credentialCreated: true } } }, 500, 'Internal Server Error'), /created, but issuance did not finish/i],
    ['500 with credentialCreated absent', () => makeJsonResponse({ data: null, error: { status: 500, name: 'InternalServerError', message: 'Unknown outcome', details: {} } }, 500, 'Internal Server Error'), /not known whether credentials were created/i],
    ['proxy 502 HTML', () => makeJsonResponse('<html>502 Bad Gateway</html>', 502, 'Bad Gateway', 'text/html'), /not known whether credentials were created/i],
    ['proxy 429', () => makeJsonResponse('Too Many Requests', 429, 'Too Many Requests', 'text/plain'), /not known whether credentials were created/i],
    ['proxy HTML 401', () => makeJsonResponse('<html>401 Unauthorized</html>', 401, 'Unauthorized', 'text/html'), /not known whether credentials were created/i],
    ['offline / network error', () => Promise.reject(new TypeError('Failed to fetch')), /not known whether credentials were created/i],
  ])('lists attempted recipients as check_before_retry and copies CSV on %s without arming 1-click resend', async (_label, handler, expectedPattern) => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    setupTemplatesAndBatch(handler)

    const wrapper = await mountSuspended(IssuePage, { attachTo: document.body })
    try {
      await selectTemplateAndFillRecipient(wrapper, 'Persona Incierta', 'incierta@example.test')
      await wrapper.find('form').trigger('submit.prevent')
      await flushPromises()

      const outcome = wrapper.find('[data-testid="request-outcome"]')
      expect(outcome.exists()).toBe(true)
      expect(outcome.attributes('data-status')).toBe('check_before_retry')
      expect(outcome.text()).not.toMatch(/\bfailed\b/i)
      expect(outcome.text()).toMatch(expectedPattern)
      expect(document.activeElement).toBe(outcome.element)

      // No duplicate batch-summary banner when requestOutcome is shown
      expect(wrapper.find('[data-testid="batch-summary"]').exists()).toBe(false)

      // Attempted recipient IS listed as check_before_retry so nothing is lost (B1)
      const rows = wrapper.findAll('[data-testid="batch-result-row"]')
      expect(rows).toHaveLength(1)
      expect(rows[0]!.attributes('data-status')).toBe('check_before_retry')
      expect(rows[0]!.text()).toContain('Persona Incierta')
      expect(rows[0]!.text()).toContain('incierta@example.test')

      // Form inputs cleared & submit disabled (cannot resend with 1 click)
      expect((wrapper.find('input[placeholder="Email address"]').element as HTMLInputElement).value).toBe('')
      expect(wrapper.find('button[type="submit"]').attributes('disabled')).toBeDefined()
      expect(wrapper.find('[data-testid="load-not-issued"]').exists()).toBe(false)

      // Copy check list produces plain text (one per line with status), not a CSV batch
      await wrapper.find('[data-testid="copy-check-list"]').trigger('click')
      await flushPromises()
      expect(writeText).toHaveBeenCalledTimes(1)
      const copied = writeText.mock.calls[0]![0] as string
      expect(copied).toContain('Check before retrying (reference list')
      expect(copied).toContain('- [Check before retrying] Persona Incierta <incierta@example.test>')
    }
    finally {
      wrapper.unmount()
    }
  })

  it('handles verified Strapi 401 as not_issued with sign-in link and keeps inputs', async () => {
    setupTemplatesAndBatch(() => makeJsonResponse({
      data: null,
      error: {
        status: 401,
        name: 'UnauthorizedError',
        message: 'Missing or invalid credentials',
        details: {},
      },
    }, 401, 'Unauthorized'))

    const wrapper = await mountSuspended(IssuePage)
    await selectTemplateAndFillRecipient(wrapper, 'Ana Test', 'ana@example.test')
    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    const outcome = wrapper.find('[data-testid="request-outcome"]')
    expect(outcome.exists()).toBe(true)
    expect(outcome.attributes('data-status')).toBe('not_issued')
    expect(outcome.text()).toContain('Session expired')
    expect(wrapper.find('[data-testid="request-outcome-login"]').exists()).toBe(true)
    expect((wrapper.find('input[placeholder="Email address"]').element as HTMLInputElement).value).toBe('ana@example.test')
  })

  it('handles top-level 400 with credentialCreated: false as not_issued and keeps inputs for correction', async () => {
    setupTemplatesAndBatch(() => makeJsonResponse({
      data: null,
      error: {
        status: 400,
        name: 'BadRequestError',
        message: 'Achievement creator not found',
        details: { credentialCreated: false },
      },
    }, 400, 'Bad Request'))

    const wrapper = await mountSuspended(IssuePage)
    await selectTemplateAndFillRecipient(wrapper, 'Ana Test', 'ana@example.test')
    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    const outcome = wrapper.find('[data-testid="request-outcome"]')
    expect(outcome.exists()).toBe(true)
    expect(outcome.attributes('data-status')).toBe('not_issued')
    expect(outcome.text()).toContain('No credentials were issued')
    expect(outcome.text()).toContain('Issuer profile for this badge was not found.')
    expect((wrapper.find('input[placeholder="Email address"]').element as HTMLInputElement).value).toBe('ana@example.test')
  })

  it('treats malformed 200 payload (no results array) as check_before_retry and lists attempted recipients', async () => {
    setupTemplatesAndBatch(() => makeJsonResponse({ ok: true }, 200))

    const wrapper = await mountSuspended(IssuePage)
    await selectTemplateAndFillRecipient(wrapper, 'Ana Test', 'ana@example.test')
    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    expect(wrapper.find('[data-testid="batch-summary"]').exists()).toBe(false)
    const outcome = wrapper.find('[data-testid="request-outcome"]')
    expect(outcome.exists()).toBe(true)
    expect(outcome.attributes('data-status')).toBe('check_before_retry')
    expect(outcome.text()).not.toMatch(/\bfailed\b/i)

    const rows = wrapper.findAll('[data-testid="batch-result-row"]')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.attributes('data-status')).toBe('check_before_retry')
    expect(rows[0]!.text()).toContain('ana@example.test')
  })

  it('renders Spanish plurals and translated server reasons through useI18n()', async () => {
    const { setLocale } = useI18n()
    setLocale('es')

    setupTemplatesAndBatch(() => makeJsonResponse({
      results: [
        {
          success: true,
          recipient: 'ana@example.test',
          data: { notification: { sent: true } },
        },
        {
          success: true,
          recipient: 'luis@example.test',
          data: { notification: { sent: false, error: 'Failed to send notification email' } },
        },
        {
          success: false,
          recipient: 'marta@example.test',
          error: 'email must be a valid email',
          credentialCreated: false,
        },
        {
          success: false,
          recipient: 'carlos@example.test',
          credentialCreated: true,
        },
      ],
    }))

    const wrapper = await mountSuspended(IssuePage)
    await selectTemplateAndFillRecipient(wrapper)
    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    const summary = wrapper.find('[data-testid="batch-summary"]')
    expect(summary.text()).toContain('Comprueba los resultados antes de volver a emitir')
    expect(summary.text()).not.toMatch(/\bfall[oó]\b/i)

    // Singular forms in Spanish!
    const countsText = wrapper.find('[data-testid="batch-summary-counts"]').text()
    expect(countsText).toContain('1 emitida')
    expect(countsText).not.toContain('1 emitidas')
    expect(countsText).toContain('1 emitida sin correo')
    expect(countsText).toContain('1 no emitida')
    expect(countsText).toContain('1 por comprobar antes de repetir')

    const rows = wrapper.findAll('[data-testid="batch-result-row"]')
    expect(rows[1]!.text()).toContain('Emitida (sin correo)')
    expect(rows[1]!.text()).toMatch(/no hay que volver a emitirla/i)
    expect(rows[2]!.find('[data-testid="row-detail"]').text()).toContain('El correo electrónico no es válido.')
    expect(rows[3]!.text()).toContain('Comprobar antes de repetir')
    expect(rows[3]!.text()).not.toMatch(/\bfall[oó]\b/i)
  })
})
