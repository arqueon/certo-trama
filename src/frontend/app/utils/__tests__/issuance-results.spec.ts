import { describe, expect, it } from 'vitest'
import de from '../../locales/de.json'
import en from '../../locales/en.json'
import es from '../../locales/es.json'
import fr from '../../locales/fr.json'
import itLocale from '../../locales/it.json'
import pt from '../../locales/pt.json'
import {
  BatchIssueRequestError,
  buildUncertainRows,
  classifyBatchRequestError,
  classifyBatchRow,
  extractNotIssuedRecipients,
  formatCheckBeforeRetryText,
  hasSubmittableRecipients,
  parseBatchIssueErrorPayload,
  summarizeBatchResults,
  translateServerReasonKey,
} from '../issuance-results'

describe('issuance-results classification & contract (PR #54/#55/#57)', () => {
  describe('classifyBatchRow', () => {
    it('classifies a fully issued row with notification sent', () => {
      const row = classifyBatchRow({
        success: true,
        recipient: 'ana@example.test',
        data: {
          credential: { credentialId: 'urn:uuid:1' },
          notification: { sent: true },
        },
      })
      expect(row).toEqual({
        recipient: 'ana@example.test',
        status: 'issued',
      })
    })

    it('classifies a successful row when notification is omitted as issued', () => {
      const row = classifyBatchRow({
        success: true,
        recipient: 'ana@example.test',
        data: {},
      })
      expect(row.status).toBe('issued')
    })

    it('classifies a row where credential was issued but email failed as issued_no_email', () => {
      const row = classifyBatchRow({
        success: true,
        recipient: 'luis@example.test',
        data: {
          credential: { credentialId: 'urn:uuid:2' },
          notification: { sent: false, error: 'Failed to send notification email' },
        },
      })
      expect(row).toEqual({
        recipient: 'luis@example.test',
        status: 'issued_no_email',
      })
    })

    it('classifies a failure with credentialCreated: false as not_issued', () => {
      const row = classifyBatchRow({
        success: false,
        recipient: 'marta@example.test',
        error: '  Recipient email is invalid  ',
        credentialCreated: false,
      })
      expect(row).toEqual({
        recipient: 'marta@example.test',
        status: 'not_issued',
        credentialCreated: false,
        errorReason: 'Recipient email is invalid',
      })
    })

    it('classifies a failure with credentialCreated: true as check_before_retry', () => {
      const row = classifyBatchRow({
        success: false,
        recipient: 'carlos@example.test',
        error: 'The credential was created but its issuance did not finish.',
        credentialCreated: true,
      })
      expect(row).toEqual({
        recipient: 'carlos@example.test',
        status: 'check_before_retry',
        credentialCreated: true,
      })
    })

    it('classifies a failure with absent credentialCreated as check_before_retry', () => {
      const row = classifyBatchRow({
        success: false,
        recipient: 'sofia@example.test',
        error: 'The issuance failed and the credential may have been created.',
      })
      expect(row).toEqual({
        recipient: 'sofia@example.test',
        status: 'check_before_retry',
        credentialCreated: undefined,
      })
    })

    it('classifies rows missing success (undefined or null) as check_before_retry, never issued', () => {
      expect(classifyBatchRow({ recipient: 'omitted@example.test' }).status).toBe('check_before_retry')
      expect(classifyBatchRow({ success: null, recipient: 'null@example.test' }).status).toBe('check_before_retry')
    })

    it('preserves snapshot metadata (name, organization, expirationDate) and fallback email', () => {
      const row = classifyBatchRow(
        { success: false, credentialCreated: false, error: 'email must be a valid email' },
        {
          name: 'Marta Prueba',
          email: 'fallback@example.test',
          organization: 'Org Demo',
          expirationDate: '2028-12-31',
        },
      )
      expect(row).toEqual({
        recipient: 'fallback@example.test',
        recipientName: 'Marta Prueba',
        organization: 'Org Demo',
        expirationDate: '2028-12-31',
        status: 'not_issued',
        credentialCreated: false,
        errorReason: 'email must be a valid email',
      })
    })
  })

  describe('buildUncertainRows, extractNotIssuedRecipients & plain-text check list', () => {
    const mixedBatch = [
      {
        recipient: 'issued@example.test',
        recipientName: 'Ana Emitida',
        organization: 'Org Emitida',
        expirationDate: '2028-01-01',
        status: 'issued' as const,
      },
      {
        recipient: 'noemail@example.test',
        recipientName: 'Luis Sin Correo',
        organization: 'Org Sin Correo',
        status: 'issued_no_email' as const,
      },
      {
        recipient: 'marta@example.test',
        recipientName: 'Pérez, Marta "Nani"',
        organization: 'Univ Ñandú',
        expirationDate: '2028-12-31',
        status: 'not_issued' as const,
        credentialCreated: false,
        errorReason: 'email must be a valid email',
      },
      {
        recipient: 'maria@example.test',
        recipientName: '\'@maria Apóstrofo',
        organization: '+Cultura',
        status: 'not_issued' as const,
        credentialCreated: false,
      },
      {
        recipient: 'carlos@example.test',
        recipientName: 'Carlos, name,email',
        organization: 'Org Incierta',
        expirationDate: '2028-06-15',
        status: 'check_before_retry' as const,
        credentialCreated: true,
      },
    ]

    it('builds check_before_retry rows preserving all recipient fields verbatim', () => {
      const rows = buildUncertainRows([
        {
          name: 'Pérez, Ana "Nani"',
          email: 'ana@example.test',
          organization: 'Org "A"',
          expirationDate: '2028-01-15',
        },
        {
          name: '\'@luis',
          email: 'luis@example.test',
        },
      ], true)

      expect(rows).toEqual([
        {
          recipient: 'ana@example.test',
          recipientName: 'Pérez, Ana "Nani"',
          organization: 'Org "A"',
          expirationDate: '2028-01-15',
          status: 'check_before_retry',
          credentialCreated: true,
        },
        {
          recipient: 'luis@example.test',
          recipientName: '\'@luis',
          status: 'check_before_retry',
          credentialCreated: true,
        },
      ])
    })

    it('extractNotIssuedRecipients returns ONLY not_issued rows with verbatim names (commas, quotes, accents, leading apostrophe)', () => {
      const extracted = extractNotIssuedRecipients(mixedBatch)
      expect(extracted).toEqual([
        {
          name: 'Pérez, Marta "Nani"',
          email: 'marta@example.test',
          organization: 'Univ Ñandú',
          expirationDate: '2028-12-31',
        },
        {
          name: '\'@maria Apóstrofo',
          email: 'maria@example.test',
          organization: '+Cultura',
          expirationDate: '',
        },
      ])
    })

    it('formatCheckBeforeRetryText outputs plain text (one line per person with status) for ONLY check_before_retry rows and is rejected by main CSV importer', () => {
      const text = formatCheckBeforeRetryText(mixedBatch, {
        headerLine: 'Check before retrying (reference list — do not import as a batch)',
        statusLabel: 'Check before retrying',
      })
      const lines = text.split('\n')
      expect(lines).toHaveLength(2)
      expect(lines[0]).toBe('Check before retrying (reference list — do not import as a batch)')
      expect(lines[1]).toBe('- [Check before retrying] Carlos, name,email <carlos@example.test>')
      expect(text).not.toContain('issued@example.test')
      expect(text).not.toContain('noemail@example.test')
      expect(text).not.toContain('marta@example.test')
      expect(text).not.toContain('maria@example.test')

      // Returns empty string when there are no check_before_retry rows
      expect(formatCheckBeforeRetryText(mixedBatch.filter(r => r.status !== 'check_before_retry'), {
        headerLine: 'Header',
        statusLabel: 'Check before retrying',
      })).toBe('')

      // Exact main CSV importer header check: nameIdx and emailIdx are both -1
      const headerCols = lines[0]!.split(',').map(h => h.trim().toLowerCase())
      expect(headerCols.indexOf('name')).toBe(-1)
      expect(headerCols.indexOf('email')).toBe(-1)
    })
  })

  describe('summarizeBatchResults', () => {
    it('returns null for an empty batch', () => {
      expect(summarizeBatchResults([])).toBeNull()
    })

    it('returns success tone only when every row is issued with email', () => {
      const summary = summarizeBatchResults([
        { recipient: 'a@example.test', status: 'issued' },
        { recipient: 'b@example.test', status: 'issued' },
      ])
      expect(summary).toMatchObject({
        total: 2,
        issued: 2,
        issuedNoEmail: 0,
        notIssued: 0,
        checkBeforeRetry: 0,
        tone: 'success',
        titleKey: 'issue.results.summary.allIssuedTitle',
      })
    })

    it('never uses success tone when any row is issued_no_email', () => {
      const summary = summarizeBatchResults([
        { recipient: 'a@example.test', status: 'issued' },
        { recipient: 'b@example.test', status: 'issued_no_email' },
      ])
      expect(summary).toMatchObject({
        total: 2,
        issued: 1,
        issuedNoEmail: 1,
        tone: 'warning',
        titleKey: 'issue.results.summary.issuedNoEmailTitle',
      })
    })

    it('returns error tone when every row is confirmed not_issued', () => {
      const summary = summarizeBatchResults([
        { recipient: 'a@example.test', status: 'not_issued', credentialCreated: false },
      ])
      expect(summary).toMatchObject({
        total: 1,
        notIssued: 1,
        tone: 'error',
        titleKey: 'issue.results.summary.allNotIssuedTitle',
      })
    })

    it('uses partial warning with email notice when issued_no_email and not_issued mix', () => {
      const summary = summarizeBatchResults([
        { recipient: 'a@example.test', status: 'issued_no_email' },
        { recipient: 'b@example.test', status: 'not_issued', credentialCreated: false },
      ])
      expect(summary).toMatchObject({
        total: 2,
        issuedNoEmail: 1,
        notIssued: 1,
        tone: 'warning',
        titleKey: 'issue.results.summary.partialTitle',
        descriptionKey: 'issue.results.summary.partialWithEmailWarningBody',
      })
    })

    it('uses partialBody without email notice when only issued and not_issued mix', () => {
      const summary = summarizeBatchResults([
        { recipient: 'a@example.test', status: 'issued' },
        { recipient: 'b@example.test', status: 'not_issued', credentialCreated: false },
      ])
      expect(summary).toMatchObject({
        tone: 'warning',
        descriptionKey: 'issue.results.summary.partialBody',
      })
    })

    it('prioritizes caution tone in a mixed batch containing all four outcomes', () => {
      const summary = summarizeBatchResults([
        { recipient: 'a@example.test', status: 'issued' },
        { recipient: 'b@example.test', status: 'issued_no_email' },
        { recipient: 'c@example.test', status: 'not_issued', credentialCreated: false },
        { recipient: 'd@example.test', status: 'check_before_retry', credentialCreated: true },
        { recipient: 'e@example.test', status: 'check_before_retry' },
      ])
      expect(summary).toEqual({
        total: 5,
        issued: 1,
        issuedNoEmail: 1,
        notIssued: 1,
        checkBeforeRetry: 2,
        tone: 'caution',
        titleKey: 'issue.results.summary.checkBeforeRetryTitle',
        descriptionKey: 'issue.results.summary.checkBeforeRetryBody',
      })
    })
  })

  describe('parseBatchIssueErrorPayload', () => {
    it('extracts Strapi error.details.credentialCreated and message', () => {
      const parsed = parseBatchIssueErrorPayload(JSON.stringify({
        data: null,
        error: {
          status: 500,
          name: 'InternalServerError',
          message: 'The credential was created but its issuance did not finish.',
          details: { credentialCreated: true },
        },
      }), { httpStatus: 500, contentType: 'application/json; charset=utf-8' })
      expect(parsed).toEqual({
        credentialCreated: true,
        serverMessage: 'The credential was created but its issuance did not finish.',
        isStrapiPreCreationError: false,
      })
    })

    it.each([
      [401, 'UnauthorizedError', 'Missing or invalid credentials'],
      [403, 'ForbiddenError', 'Only the owner of the issuer profile can issue this achievement'],
      [404, 'NotFoundError', 'Achievement not found'],
    ])('recognizes genuine Strapi %i (%s) JSON error envelope', (httpStatus, name, message) => {
      const parsed = parseBatchIssueErrorPayload(JSON.stringify({
        data: null,
        error: { status: httpStatus, name, message, details: {} },
      }), { httpStatus, contentType: 'application/json; charset=utf-8' })
      expect(parsed.isStrapiPreCreationError).toBe(true)
      expect(parsed.serverMessage).toBe(message)
    })

    it('rejects proxy/non-Strapi 401/403/404 payloads (HTML, plain text, generic JSON, mismatched status/name)', () => {
      // HTML proxy 401
      expect(parseBatchIssueErrorPayload('<html>401 Unauthorized</html>', {
        httpStatus: 401,
        contentType: 'text/html',
      }).isStrapiPreCreationError).toBe(false)

      // Generic JSON 403 from proxy/WAF
      expect(parseBatchIssueErrorPayload(JSON.stringify({ error: 'Forbidden' }), {
        httpStatus: 403,
        contentType: 'application/json',
      }).isStrapiPreCreationError).toBe(false)

      // Mismatched error.status even when error.name matches httpStatus (kills status equality mutation)
      expect(parseBatchIssueErrorPayload(JSON.stringify({
        data: null,
        error: { status: 403, name: 'UnauthorizedError', message: 'Status mismatch', details: {} },
      }), { httpStatus: 401, contentType: 'application/json' }).isStrapiPreCreationError).toBe(false)

      expect(parseBatchIssueErrorPayload(JSON.stringify({
        data: null,
        error: { name: 'ForbiddenError', message: 'Missing status', details: {} },
      }), { httpStatus: 403, contentType: 'application/json' }).isStrapiPreCreationError).toBe(false)

      // Missing or non-object error.details (kills details plain-object mutation)
      for (const badDetails of [undefined, null, [], 'details']) {
        const errPayload: Record<string, unknown> = {
          status: 401,
          name: 'UnauthorizedError',
          message: 'Bad details',
        }
        if (badDetails !== undefined) {
          errPayload.details = badDetails
        }
        expect(parseBatchIssueErrorPayload(JSON.stringify({
          data: null,
          error: errPayload,
        }), { httpStatus: 401, contentType: 'application/json' }).isStrapiPreCreationError).toBe(false)
      }

      // Mismatched name
      expect(parseBatchIssueErrorPayload(JSON.stringify({
        data: null,
        error: { status: 404, name: 'UnauthorizedError', message: 'Mismatch', details: {} },
      }), { httpStatus: 404, contentType: 'application/json' }).isStrapiPreCreationError).toBe(false)

      // Non-JSON content-type even with JSON text
      expect(parseBatchIssueErrorPayload(JSON.stringify({
        data: null,
        error: { status: 401, name: 'UnauthorizedError', message: 'Bad', details: {} },
      }), { httpStatus: 401, contentType: 'text/plain' }).isStrapiPreCreationError).toBe(false)

      // Missing data: null
      expect(parseBatchIssueErrorPayload(JSON.stringify({
        error: { status: 403, name: 'ForbiddenError', message: 'Forbidden', details: {} },
      }), { httpStatus: 403, contentType: 'application/json' }).isStrapiPreCreationError).toBe(false)
    })

    it('ignores non-boolean credentialCreated values', () => {
      const parsed = parseBatchIssueErrorPayload(JSON.stringify({
        error: { details: { credentialCreated: 'false' }, message: 'Bad' },
      }))
      expect(parsed).toEqual({
        credentialCreated: undefined,
        serverMessage: 'Bad',
        isStrapiPreCreationError: false,
      })
    })

    it('returns safe default on non-JSON proxy error responses', () => {
      expect(parseBatchIssueErrorPayload('<html>502 Bad Gateway</html>')).toEqual({
        isStrapiPreCreationError: false,
      })
      expect(parseBatchIssueErrorPayload('')).toEqual({
        isStrapiPreCreationError: false,
      })
    })
  })

  describe('classifyBatchRequestError', () => {
    it('marks HTTP 400 with credentialCreated: false as not_issued and keeps inputs', () => {
      const err = new BatchIssueRequestError('400', {
        httpStatus: 400,
        credentialCreated: false,
        serverMessage: 'Missing or invalid recipients array',
      })
      expect(classifyBatchRequestError(err)).toEqual({
        status: 'not_issued',
        credentialCreated: false,
        shouldClearInputs: false,
        titleKey: 'issue.results.requestError.notIssuedTitle',
        descriptionKey: 'issue.results.requestError.notIssuedBody',
        detail: 'Missing or invalid recipients array',
      })
    })

    it('marks HTTP 400 without credentialCreated: false as check_before_retry and clears inputs', () => {
      const err = new BatchIssueRequestError('400', {
        httpStatus: 400,
        credentialCreated: undefined,
        serverMessage: 'Ambiguous bad request',
      })
      const classified = classifyBatchRequestError(err)
      expect(classified.status).toBe('check_before_retry')
      expect(classified.shouldClearInputs).toBe(true)
    })

    it('marks verified Strapi 401 as not_issued with requiresLogin and sessionExpired copy', () => {
      const err = new BatchIssueRequestError('401', {
        httpStatus: 401,
        serverMessage: 'Missing or invalid credentials',
        isStrapiPreCreationError: true,
      })
      expect(classifyBatchRequestError(err)).toEqual({
        status: 'not_issued',
        credentialCreated: false,
        shouldClearInputs: false,
        requiresLogin: true,
        titleKey: 'issue.results.requestError.sessionExpiredTitle',
        descriptionKey: 'issue.results.requestError.sessionExpiredBody',
        detail: 'Missing or invalid credentials',
      })
    })

    it.each([403, 404])('marks verified Strapi %i as not_issued (decided before creation)', (httpStatus) => {
      const err = new BatchIssueRequestError(`${httpStatus}`, {
        httpStatus,
        serverMessage: 'Rejected before creation',
        isStrapiPreCreationError: true,
      })
      const classified = classifyBatchRequestError(err)
      expect(classified.status).toBe('not_issued')
      expect(classified.shouldClearInputs).toBe(false)
      expect(classified.detail).toBe('Rejected before creation')
    })

    it.each([401, 403, 404])('marks unverified/proxy %i as check_before_retry and clears inputs', (httpStatus) => {
      const err = new BatchIssueRequestError(`${httpStatus}`, {
        httpStatus,
        isStrapiPreCreationError: false,
      })
      const classified = classifyBatchRequestError(err)
      expect(classified.status).toBe('check_before_retry')
      expect(classified.shouldClearInputs).toBe(true)
    })

    it.each([429, 502, 504])('marks proxy/gateway HTTP %i as check_before_retry and clears inputs', (httpStatus) => {
      const err = new BatchIssueRequestError(`${httpStatus}`, {
        httpStatus,
        isStrapiPreCreationError: false,
      })
      const classified = classifyBatchRequestError(err)
      expect(classified.status).toBe('check_before_retry')
      expect(classified.shouldClearInputs).toBe(true)
    })

    it('marks HTTP 500 even with credentialCreated: false as check_before_retry (only 400 qualifies)', () => {
      const err = new BatchIssueRequestError('500', {
        httpStatus: 500,
        credentialCreated: false,
      })
      const classified = classifyBatchRequestError(err)
      expect(classified.status).toBe('check_before_retry')
      expect(classified.shouldClearInputs).toBe(true)
    })

    it('marks HTTP 500 with credentialCreated: true as check_before_retry (unfinished) and clears inputs', () => {
      const err = new BatchIssueRequestError('500', {
        httpStatus: 500,
        credentialCreated: true,
        serverMessage: 'The credential was created but its issuance did not finish.',
      })
      expect(classifyBatchRequestError(err)).toEqual({
        status: 'check_before_retry',
        credentialCreated: true,
        shouldClearInputs: true,
        titleKey: 'issue.results.requestError.createdUnfinishedTitle',
        descriptionKey: 'issue.results.requestError.createdUnfinishedBody',
      })
    })

    it('marks HTTP 500 without credentialCreated as check_before_retry (unknown) and clears inputs', () => {
      const err = new BatchIssueRequestError('500', {
        httpStatus: 500,
        credentialCreated: undefined,
      })
      expect(classifyBatchRequestError(err)).toEqual({
        status: 'check_before_retry',
        credentialCreated: undefined,
        shouldClearInputs: true,
        titleKey: 'issue.results.requestError.unknownTitle',
        descriptionKey: 'issue.results.requestError.unknownBody',
      })
    })

    it('marks network errors / offline / timeouts as check_before_retry and clears inputs', () => {
      const classified = classifyBatchRequestError(new TypeError('Failed to fetch'))
      expect(classified).toEqual({
        status: 'check_before_retry',
        credentialCreated: undefined,
        shouldClearInputs: true,
        titleKey: 'issue.results.requestError.unknownTitle',
        descriptionKey: 'issue.results.requestError.unknownBody',
      })
    })
  })

  describe('hasSubmittableRecipients', () => {
    it('returns false when recipients are empty or blank', () => {
      expect(hasSubmittableRecipients([])).toBe(false)
      expect(hasSubmittableRecipients([{ name: '', email: '' }])).toBe(false)
      expect(hasSubmittableRecipients([{ name: '   ', email: '  ' }])).toBe(false)
    })

    it('returns true when at least one recipient has name or email even if another row is blank', () => {
      expect(hasSubmittableRecipients([{ name: '', email: 'ana@example.test' }])).toBe(true)
      expect(hasSubmittableRecipients([{ name: 'Ana', email: '' }])).toBe(true)
      expect(hasSubmittableRecipients([
        { name: 'Ana', email: 'ana@example.test' },
        { name: '', email: '' },
      ])).toBe(true)
    })
  })

  describe('translateServerReasonKey', () => {
    it('maps known backend validation and auth reasons to i18n keys', () => {
      expect(translateServerReasonKey('email must be a valid email')).toBe('issue.results.serverReasons.invalidEmail')
      expect(translateServerReasonKey('Recipient email is invalid')).toBe('issue.results.serverReasons.invalidEmail')
      expect(translateServerReasonKey('Missing or invalid credentials')).toBe('issue.results.serverReasons.unauthorized')
      expect(translateServerReasonKey('Only the owner of the issuer profile can issue this achievement')).toBe('issue.results.serverReasons.forbidden')
      expect(translateServerReasonKey('Achievement not found')).toBe('issue.results.serverReasons.achievementNotFound')
      expect(translateServerReasonKey('Something custom from backend')).toBeNull()
    })
  })

  describe('locale parity & copy guarantees', () => {
    const allLocales: Record<string, Record<string, any>> = {
      en,
      es,
      fr,
      it: itLocale,
      de,
      pt,
    }

    function collectLeafKeys(obj: Record<string, any>, prefix = ''): string[] {
      const keys: string[] = []
      for (const [k, v] of Object.entries(obj)) {
        const path = prefix ? `${prefix}.${k}` : k
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          keys.push(...collectLeafKeys(v, path))
        }
        else {
          keys.push(path)
        }
      }
      return keys.sort()
    }

    it('defines every issue.results key across all 6 locales', () => {
      const expectedKeys = collectLeafKeys(en.issue.results)
      expect(expectedKeys.length).toBeGreaterThanOrEqual(40)
      for (const [code, messages] of Object.entries(allLocales)) {
        const keys = collectLeafKeys(messages.issue.results)
        expect(keys, `locale ${code}`).toEqual(expectedKeys)
      }
    })

    it('uses proper singular vs plural forms in es, pt, it, fr', () => {
      expect(es.issue.results.counts.issuedOne).toBe('{count} emitida')
      expect(es.issue.results.counts.issuedOther).toBe('{count} emitidas')
      expect(es.issue.results.counts.notIssuedOne).toBe('{count} no emitida')
      expect(es.issue.results.counts.notIssuedOther).toBe('{count} no emitidas')
      expect(pt.issue.results.counts.issuedOne).toBe('{count} emitida')
      expect(pt.issue.results.counts.issuedOther).toBe('{count} emitidas')
      expect(itLocale.issue.results.counts.issuedOne).toBe('{count} emessa')
      expect(itLocale.issue.results.counts.issuedOther).toBe('{count} emesse')
      expect(fr.issue.results.counts.issuedOne).toBe('{count} justificatif émis')
      expect(fr.issue.results.counts.issuedOther).toBe('{count} justificatifs émis')
    })

    it('explicitly warns not to re-issue when email fails (en & es)', () => {
      expect(en.issue.results.detail.issuedNoEmail).toMatch(/do not issue it again/i)
      expect(en.issue.results.summary.issuedNoEmailBody).toMatch(/do not issue/i)
      expect(es.issue.results.detail.issuedNoEmail).toMatch(/no hay que volver a emitirla/i)
      expect(es.issue.results.summary.issuedNoEmailBody).toMatch(/no hay que volver a emitir/i)
    })

    it('never says failed/falló for check_before_retry texts (en & es)', () => {
      const checkTexts = [
        en.issue.results.status.checkBeforeRetry,
        en.issue.results.detail.checkCreatedUnfinished,
        en.issue.results.detail.checkUnknown,
        en.issue.results.summary.checkBeforeRetryTitle,
        en.issue.results.summary.checkBeforeRetryBody,
        en.issue.results.requestError.createdUnfinishedTitle,
        en.issue.results.requestError.createdUnfinishedBody,
        en.issue.results.requestError.unknownTitle,
        en.issue.results.requestError.unknownBody,
        en.issue.results.guidance.checkBeforeRetry,
        en.issue.results.checkListHeader,
        es.issue.results.status.checkBeforeRetry,
        es.issue.results.detail.checkCreatedUnfinished,
        es.issue.results.detail.checkUnknown,
        es.issue.results.summary.checkBeforeRetryTitle,
        es.issue.results.summary.checkBeforeRetryBody,
        es.issue.results.requestError.createdUnfinishedTitle,
        es.issue.results.requestError.createdUnfinishedBody,
        es.issue.results.requestError.unknownTitle,
        es.issue.results.requestError.unknownBody,
        es.issue.results.guidance.checkBeforeRetry,
        es.issue.results.checkListHeader,
      ]
      for (const text of checkTexts) {
        expect(text).not.toMatch(/\bfailed\b|\bfall[oó]\b/i)
        expect(text).toMatch(/check|verify|comprob|compru[eé]b|verifica/i)
      }
    })
  })
})
