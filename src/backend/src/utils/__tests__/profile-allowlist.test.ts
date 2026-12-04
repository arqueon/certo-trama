import { allowedProfilesFor, parseProfileAllowlist } from '../profile-allowlist'

describe('profile allowlist', () => {
  it('does not confine anyone when there is no configuration', () => {
    expect(allowedProfilesFor({ id: 1, username: 'x' }, parseProfileAllowlist(undefined))).toBeUndefined()
    expect(allowedProfilesFor({ id: 1, username: 'x' }, parseProfileAllowlist('  '))).toBeUndefined()
  })

  it('confines a user by username or by id, and leaves the others alone', () => {
    const list = parseProfileAllowlist('{"servicio":[3,7],"9":[1]}')
    expect([...allowedProfilesFor({ id: 2, username: 'servicio' }, list)!]).toEqual([3, 7])
    expect([...allowedProfilesFor({ id: 9, username: 'otro' }, list)!]).toEqual([1])
    expect(allowedProfilesFor({ id: 4, username: 'otra-persona' }, list)).toBeUndefined()
  })

  it.each(['{', '[]', '"x"', '{"s":"3"}', '{"s":[0]}', '{"s":[1.5]}', '{"s":["1"]}', 'null'])(
    'fails closed on invalid configuration %s', raw => {
      const list = parseProfileAllowlist(raw)
      expect(list.invalid).toBe(true)
      expect(allowedProfilesFor({ id: 4, username: 'cualquiera' }, list)!.size).toBe(0)
    })
})
