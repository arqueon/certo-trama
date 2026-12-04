/**
 * Perfiles permitidos por usuario.
 *
 * Un usuario de servicio (por ejemplo, el de una consola externa que emite)
 * puede quedar limitado a una lista explícita de perfiles. Un usuario que
 * aparece en la lista solo puede crear logros, emitir, revocar o renovar con
 * esos perfiles, además de cumplir la regla de propiedad de siempre.
 * Los usuarios que no aparecen conservan el comportamiento actual.
 *
 * Configuración, sin marca ni nombres propios del núcleo:
 *   PROFILE_ALLOWLIST='{"servicio-emision":[3,7]}'
 * La clave es el nombre de usuario (o el id numérico del usuario) y el valor,
 * la lista de ids de perfil. Si la variable existe pero no es válida, no se
 * permite ningún perfil a nadie: falla cerrado.
 */

export type ProfileAllowlist = { invalid: boolean; byUser: Map<string, Set<number>> }

let cache: { raw: string | undefined; parsed: ProfileAllowlist } | null = null

export function parseProfileAllowlist(raw: string | undefined): ProfileAllowlist {
  const empty: ProfileAllowlist = { invalid: false, byUser: new Map() }
  if (raw === undefined || raw.trim() === '') return empty
  try {
    const value = JSON.parse(raw)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected an object')
    const byUser = new Map<string, Set<number>>()
    for (const [user, ids] of Object.entries(value)) {
      if (!Array.isArray(ids) || !ids.every(id => Number.isInteger(id) && (id as number) > 0)) {
        throw new Error(`invalid profile list for ${user}`)
      }
      byUser.set(user, new Set(ids as number[]))
    }
    return { invalid: false, byUser }
  } catch {
    return { invalid: true, byUser: new Map() }
  }
}

export function getProfileAllowlist(env: NodeJS.ProcessEnv = process.env): ProfileAllowlist {
  const raw = env.PROFILE_ALLOWLIST
  if (!cache || cache.raw !== raw) cache = { raw, parsed: parseProfileAllowlist(raw) }
  return cache.parsed
}

/**
 * The profiles this user is confined to: undefined when it is not confined,
 * an empty set when the configuration is invalid (nothing is allowed).
 */
export function allowedProfilesFor(
  user: { id: number | string; username?: string } | null | undefined,
  allowlist: ProfileAllowlist = getProfileAllowlist(),
): Set<number> | undefined {
  if (allowlist.invalid) return new Set()
  if (!user) return undefined
  return allowlist.byUser.get(String(user.id)) ?? (user.username ? allowlist.byUser.get(user.username) : undefined)
}
