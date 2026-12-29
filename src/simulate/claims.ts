// ============================================
// AccessNexus - Access simulation: who is asking
// ============================================

/** A signed-in user of a simulated (or real, see `accessnexus/testing`) request. */
export interface AccessUser {
  /** `auth.uid()`: a uuid. */
  id: string;
  email?: string;
  /** Global app role (`app_metadata.role`, what `policy.hasRole` reads). */
  appRole?: string;
  /** Extra JWT claims merged into the request's claims. */
  claims?: Record<string, unknown>;
}

/**
 * The JWT claims a request carries for `user` (`null`: an anonymous visitor). What `asUser`
 * sets as `request.jwt.claims`, and what the access simulator reads as `auth.jwt()`.
 */
export function jwtClaims(user: AccessUser | null): Record<string, unknown> {
  return user
    ? {
        sub: user.id,
        role: 'authenticated',
        aud: 'authenticated',
        ...(user.email ? { email: user.email } : {}),
        ...(user.appRole ? { app_metadata: { role: user.appRole } } : {}),
        ...user.claims,
      }
    : { role: 'anon' };
}
