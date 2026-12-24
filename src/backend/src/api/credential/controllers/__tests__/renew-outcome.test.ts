import { IssuanceError } from '../../../../utils/issuance-outcome'

jest.mock('@strapi/strapi', () => ({ factories: { createCoreController: (_uid: string, extension: any) => extension } }))
import extension from '../credential'

/** renew() after the service answers: the same contract as issue(). */
function setup(issue: jest.Mock, broken = false) {
  const record = jest.fn(async (_entry: any) => { if (broken) throw new Error('audit down') })
  const publishEvent = jest.fn(async () => { if (broken) throw new Error('bus down') })
  const services: Record<string, any> = {
    'api::credential.credential': { issue },
    'api::profile.multi-tenancy': { userOwnsProfile: async () => true },
    'api::audit-log-entry.audit-log': { record },
    'api::webhook-subscription.dispatch': { publishEvent },
  }
  const strapi: any = {
    log: { error: jest.fn(), debug: jest.fn() },
    service: (name: string) => services[name],
    entityService: { findOne: async (uid: string) => uid.startsWith('api::credential')
      ? { id: 1, credentialId: 'urn:old', issuer: { id: 3 }, achievement: { id: 2 }, recipient: { id: 4 } }
      : { id: 2, creator: { id: 3 } } },
  }
  const answer = (status: number) => (message: string, details: any) => ({ status, message, details })
  const ctx: any = {
    params: { id: 1 }, request: { body: { newExpirationDate: '2099-01-01' } }, state: { user: { id: 7 } },
    badRequest: answer(400), internalServerError: answer(500),
  }
  return { run: () => (extension as any)({ strapi }).renew(ctx), record, log: strapi.log.error }
}

describe('credential.renew outcome', () => {
  const issued = { credential: { credentialId: 'urn:new' } }

  test('stays a success when the event and the audit entry fail', async () => {
    const { run, log } = setup(jest.fn().mockResolvedValue(issued), true)
    expect(await run()).toEqual({ success: true, credential: issued })
    expect(log).toHaveBeenCalledTimes(2)
  })
  test('audits the id of the new credential', async () => {
    const { run, record } = setup(jest.fn().mockResolvedValue(issued))
    await run()
    expect(record.mock.calls[0][0].metadata.newCredentialId).toBe('urn:new')
  })
  test.each([
    [false, 400, { credentialCreated: false }],
    [true, 500, { credentialCreated: true }],
    [undefined, 500, {}],
  ])('credentialCreated %s answers %i', async (created, status, details) => {
    const { run } = setup(jest.fn().mockRejectedValue(new IssuanceError(created, new Error('internal'))))
    const answer = await run()
    expect(answer).toMatchObject({ status })
    expect(answer.details).toEqual(details)
    expect(answer.message).not.toContain('internal')
  })
  test('an unexpected error once the service was called is unknown', async () => {
    const { run } = setup(jest.fn().mockRejectedValue(new Error('internal')))
    expect(await run()).toMatchObject({ status: 500, details: {} })
  })
})
