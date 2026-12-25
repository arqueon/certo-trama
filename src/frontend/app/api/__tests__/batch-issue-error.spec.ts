import { beforeEach, describe, expect, it, vi } from 'vitest'
import useApiClient from '../../composables/useApiClient'
import { BatchIssueRequestError } from '../../utils/issuance-results'

vi.mock('#app', async (importOriginal) => {
  const actual = await importOriginal<Record<string, any>>()
  return {
    ...actual,
    useRuntimeConfig: () => ({ public: { apiUrl: 'http://test.local' } }),
  }
})

vi.mock('~/stores/auth', () => ({
  useAuthStore: () => ({ token: 'test-jwt', init: vi.fn() }),
}))

describe('useApiClient.batchIssueBadges error contract (PR #54/#55/#57)', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    fetchMock.mockReset()
    globalThis.fetch = fetchMock as any
  })

  it('preserves HTTP 400 and credentialCreated: false', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      headers: new Headers({ 'content-type': 'application/json; charset=utf-8' }),
      text: async () => JSON.stringify({
        data: null,
        error: {
          status: 400,
          name: 'BadRequestError',
          message: 'Achievement creator not found',
          details: { credentialCreated: false },
        },
      }),
    })

    const client = useApiClient()
    let caught: unknown
    try {
      await client.batchIssueBadges('1', [{ name: 'Ana', email: 'ana@example.test' }])
    }
    catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(BatchIssueRequestError)
    const err = caught as BatchIssueRequestError
    expect(err.httpStatus).toBe(400)
    expect(err.credentialCreated).toBe(false)
    expect(err.serverMessage).toBe('Achievement creator not found')
  })

  it('marks genuine Strapi 401/403/404 JSON responses with isStrapiPreCreationError: true', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 403,
      statusText: 'Forbidden',
      headers: new Headers({ 'content-type': 'application/json; charset=utf-8' }),
      text: async () => JSON.stringify({
        data: null,
        error: {
          status: 403,
          name: 'ForbiddenError',
          message: 'Only the owner of the issuer profile can issue this achievement',
          details: {},
        },
      }),
    })

    const client = useApiClient()
    let caught: unknown
    try {
      await client.batchIssueBadges('1', [{ name: 'Ana', email: 'ana@example.test' }])
    }
    catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(BatchIssueRequestError)
    const err = caught as BatchIssueRequestError
    expect(err.httpStatus).toBe(403)
    expect(err.isStrapiPreCreationError).toBe(true)
  })

  it('marks proxy HTML 401 with isStrapiPreCreationError: false', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
      text: async () => '<html>401 Unauthorized (proxy)</html>',
    })

    const client = useApiClient()
    let caught: unknown
    try {
      await client.batchIssueBadges('1', [{ name: 'Ana', email: 'ana@example.test' }])
    }
    catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(BatchIssueRequestError)
    const err = caught as BatchIssueRequestError
    expect(err.httpStatus).toBe(401)
    expect(err.isStrapiPreCreationError).toBe(false)
  })

  it('preserves HTTP 500 and credentialCreated: true', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({
        data: null,
        error: {
          status: 500,
          name: 'InternalServerError',
          message: 'The credential was created but its issuance did not finish.',
          details: { credentialCreated: true },
        },
      }),
    })

    const client = useApiClient()
    let caught: unknown
    try {
      await client.batchIssueBadges('1', [{ name: 'Ana', email: 'ana@example.test' }])
    }
    catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(BatchIssueRequestError)
    const err = caught as BatchIssueRequestError
    expect(err.httpStatus).toBe(500)
    expect(err.credentialCreated).toBe(true)
    expect(err.isStrapiPreCreationError).toBe(false)
  })

  it('preserves HTTP 500 with absent credentialCreated', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({
        data: null,
        error: {
          status: 500,
          name: 'InternalServerError',
          message: 'The issuance failed and the credential may have been created.',
          details: {},
        },
      }),
    })

    const client = useApiClient()
    let caught: unknown
    try {
      await client.batchIssueBadges('1', [{ name: 'Ana', email: 'ana@example.test' }])
    }
    catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(BatchIssueRequestError)
    const err = caught as BatchIssueRequestError
    expect(err.httpStatus).toBe(500)
    expect(err.credentialCreated).toBeUndefined()
  })

  it('handles non-JSON 502 and 429 responses safely', async () => {
    for (const status of [502, 429]) {
      fetchMock.mockResolvedValueOnce({
        ok: false,
        status,
        statusText: status === 502 ? 'Bad Gateway' : 'Too Many Requests',
        headers: new Headers({ 'content-type': 'text/html' }),
        text: async () => `<html>${status}</html>`,
      })

      const client = useApiClient()
      let caught: unknown
      try {
        await client.batchIssueBadges('1', [{ name: 'Ana', email: 'ana@example.test' }])
      }
      catch (err) {
        caught = err
      }

      expect(caught).toBeInstanceOf(BatchIssueRequestError)
      const err = caught as BatchIssueRequestError
      expect(err.httpStatus).toBe(status)
      expect(err.credentialCreated).toBeUndefined()
      expect(err.isStrapiPreCreationError).toBe(false)
    }
  })

  it('returns parsed results JSON on HTTP 200', async () => {
    const payload = {
      results: [
        { success: true, recipient: 'ana@example.test', data: { notification: { sent: true } } },
      ],
    }
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => payload,
    })

    const client = useApiClient()
    await expect(
      client.batchIssueBadges('1', [{ name: 'Ana', email: 'ana@example.test' }]),
    ).resolves.toEqual(payload)
  })
})
