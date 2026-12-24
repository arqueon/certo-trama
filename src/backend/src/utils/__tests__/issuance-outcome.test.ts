import { errors } from '@strapi/utils'
import { IssuanceError, failureReason, issuanceFailure, rejectInvalid } from '../issuance-outcome'
import { SigningNotAllowed } from '../issuer-did'

const HIDDEN = { status: 400, message: 'Failed to issue credential', details: { credentialCreated: false } }

describe('what a rejected issuance explains', () => {
  const thrownBy = (check: () => unknown) => { try { check() } catch (error) { return error } }

  test.each([
    ['invalid input', thrownBy(() => rejectInvalid(() => { throw new Error('a is required') })), 'a is required'],
    ['a value the database layer refuses', new errors.ValidationError('email must be a valid email'), 'email must be a valid email'],
    ['a profile that may not sign', new SigningNotAllowed('not this profile'), 'not this profile'],
  ])('%s says why', (_name, error, message) => {
    expect(issuanceFailure(new IssuanceError(false, error), true)).toEqual({ ...HIDDEN, message })
  })

  // A policy may have to query the database. Its outage is not a refusal,
  // even when the driver throws a plain Error.
  test('a policy that cannot be checked does not', async () => {
    const policy = async () => { throw new Error('Connection terminated unexpectedly') }
    const error = await (async () => policy())().catch(e => e)
    expect(issuanceFailure(new IssuanceError(false, error), true)).toEqual(HIDDEN)
    const wrapped = await (rejectInvalid(policy) as Promise<never>).catch(e => e)
    expect(issuanceFailure(new IssuanceError(false, wrapped), true)).toEqual(HIDDEN)
  })
})

describe('failureReason', () => {
  const reason = (error: any, personal?: unknown[]) => failureReason(error, personal).split('\n')[0]

  test.each([
    ['insert into `profiles` (`name`, `email`) values (\'Ana Ruiz\', \'ana@example.test\') - UNIQUE constraint failed: profiles.email', 'insert into `profiles` - UNIQUE constraint failed: profiles.email'],
    ['update "public"."credentials" set "revoked" = $1 where ("id" = $2) - Connection terminated unexpectedly', 'update "public"."credentials" - Connection terminated unexpectedly'],
    ['select "t0".* from "profiles" as "t0" where "email" = \'ana@example.test\' - no such table: profiles', 'select "t0".* - no such table: profiles'],
    ['name must be a `string` type, but the final value was: `{ "a": "Ana Ruiz" }`.', 'name must be a `string` type, but another type was sent'],
    ['invalid input syntax for type integer: "Ana Ruiz"', 'invalid input syntax for type integer: [value]'],
    ['550 <ana@example.test>: denied on smtp.lan', '550 <[email]>: denied on smtp.lan'],
    ['bad ana%40example.test, ana@', 'bad [email], [email]'],
  ])('%s', (message, expected) => {
    expect(reason(new Error(message))).toBe(expected)
  })
  test('removes the values the caller knows are personal', () => {
    expect(reason(new Error('cannot notify Ana Ruiz'), ['Ana Ruiz', undefined])).toBe('cannot notify [personal data]')
  })
  test('keeps what helps to find the cause', () => {
    const cause = Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })
    const text = failureReason(new IssuanceError(true, cause, 'urn:uuid:1'))
    expect(text).toMatch(/^refused \[ECONNREFUSED\] \(credential urn:uuid:1\)\n\s+at /)
  })
})
