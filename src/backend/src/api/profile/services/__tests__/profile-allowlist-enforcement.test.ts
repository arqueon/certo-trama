import multiTenancyFactory from '../multi-tenancy'

describe('userOwnsProfile with PROFILE_ALLOWLIST', () => {
  const original = process.env.PROFILE_ALLOWLIST
  let record: jest.Mock
  let profiles: Record<number, any>
  const service = multiTenancyFactory()

  beforeEach(() => {
    record = jest.fn(async () => undefined)
    profiles = { 3: { id: 3, owner: null }, 4: { id: 4, owner: null }, 5: { id: 5, owner: { id: 2 } }, 6: { id: 6, owner: { id: 8 } } }
    ;(global as any).strapi = {
      entityService: {
        findOne: jest.fn(async (uid: string, id: number) =>
          uid === 'plugin::users-permissions.user' ? { id, username: id === 2 ? 'servicio' : 'persona' } : profiles[id] ?? null),
      },
      service: () => ({ record }),
      log: { error: jest.fn() },
    }
  })
  afterEach(() => {
    if (original === undefined) delete process.env.PROFILE_ALLOWLIST
    else process.env.PROFILE_ALLOWLIST = original
  })

  it('without configuration keeps the owner rule and audits nothing', async () => {
    delete process.env.PROFILE_ALLOWLIST
    expect(await service.userOwnsProfile(2, 3)).toBe(true)
    expect(await service.userOwnsProfile(2, 6)).toBe(false)
    expect(record).not.toHaveBeenCalled()
  })

  it('a confined user can use only its listed profiles (and still needs the owner rule)', async () => {
    process.env.PROFILE_ALLOWLIST = '{"servicio":[3,5,6]}'
    expect(await service.userOwnsProfile(2, 3)).toBe(true)
    expect(await service.userOwnsProfile(2, 5)).toBe(true)
    expect(await service.userOwnsProfile(2, 6)).toBe(false) // listed, but owned by someone else
    expect(record).not.toHaveBeenCalled()
  })

  it('refuses an unlisted profile, even an unowned one, and audits it', async () => {
    process.env.PROFILE_ALLOWLIST = '{"servicio":[3]}'
    expect(await service.userOwnsProfile(2, 4)).toBe(false)
    expect(record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'profile.use_denied', entityType: 'profile', entityId: 4, actorId: 2,
      metadata: { reason: 'not-in-allowlist' },
    }))
  })

  it('does not affect users that are not listed', async () => {
    process.env.PROFILE_ALLOWLIST = '{"servicio":[3]}'
    expect(await service.userOwnsProfile(7, 4)).toBe(true)
    expect(record).not.toHaveBeenCalled()
  })

  it('fails closed for everyone when the configuration is invalid', async () => {
    process.env.PROFILE_ALLOWLIST = '{no es json'
    expect(await service.userOwnsProfile(7, 4)).toBe(false)
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ metadata: { reason: 'invalid-allowlist' } }))
  })

  it('still refuses when the audit cannot be written', async () => {
    process.env.PROFILE_ALLOWLIST = '{"servicio":[3]}'
    record.mockRejectedValue(new Error('db down'))
    expect(await service.userOwnsProfile(2, 4)).toBe(false)
  })

  it('refuses when the user cannot be found (name cannot be matched)', async () => {
    process.env.PROFILE_ALLOWLIST = '{"servicio":[3]}'
    ;(global as any).strapi.entityService.findOne.mockImplementation(async (uid: string, id: number) =>
      uid === 'plugin::users-permissions.user' ? null : profiles[id] ?? null)
    expect(await service.userOwnsProfile(2, 3)).toBe(false)
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ metadata: { reason: 'user-not-found' } }))
  })
})
