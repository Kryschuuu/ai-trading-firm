/**
 * RBAC-Kern (Task 10, Phase 1; Sessions seit W1 v1.36.23).
 *
 * Identität kommt aus Token-Headern (`x-admin-token` / `x-firm-token` /
 * `x-viewer-token` / Bearer), aus einer signierten Session-Cookie
 * (`firm_session`, `source="api-session"`, W1) oder, wenn kein Token
 * konfiguriert ist, aus dem lokalen Offen-Betrieb (Single-User, Dienst
 * lauscht auf 127.0.0.1).
 *
 * `live.gate` steht im Katalog, wird aber keiner Rolle gewährt — Live
 * bleibt bis Task 11 `LiveTradingGateError`.
 */

export const ROLES = ["viewer", "operator", "admin"] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  "firm.read",
  "ops.view",
  "broker.status",
  "routing.read",
  "firm.write",
  "firm.kill",
  "firm.config",
  "broker.test",
  // SEC-06: operative Regelpflege ist von Governance-Freigaben getrennt.
  "strategy.rules.write",
  "strategy.rules.activate",
  "strategy.rules.rollback",
  "strategy.rules.archive",
  "broker.credentials",
  "routing.modes.write",
  "live.gate",
] as const;
export const ALL_PERMISSIONS = PERMISSIONS;
export type Permission = (typeof ALL_PERMISSIONS)[number];

export const ACTOR_SOURCES = [
  "local-open",
  "admin-token",
  "api-token",
  "viewer-token",
  "personal-token",
  "api-session",
] as const;
export type ActorSource = (typeof ACTOR_SOURCES)[number];

/**
 * Aufgelöster Akteur. Enthält niemals Token-Werte.
 * `auditId` ist die kurze ID für Control-Plane-/Audit-Felder
 * (`admin` | `operator` | `viewer`) — local-open mappt auf `admin`,
 * damit bestehende Control-Plane-Tests (`actor === "admin"`) halten.
 */
export type Actor = {
  userId?: string;
  role: Role;
  /** Rolle nach Single-Admin-Elevation (Operator ohne FIRM_ADMIN_TOKEN → admin). */
  effectiveRole: Role;
  source: ActorSource;
  elevated: boolean;
  auditId: "admin" | "operator" | "viewer";
  permissions: readonly Permission[];
};

/**
 * ASA-02: Die der Rolle zugrundeliegende, kryptographisch gebundene Identität.
 * `id` ist ein serverseitiger HMAC-Fingerabdruck (nie ein Token/Cookie im
 * Klartext). Zwei getrennte Credentials oder zwei getrennte Browser-Sessions
 * liefern unterschiedliche IDs. `distinct: false` bedeutet: kein
 * unterscheidbarer Principal (local-open) — Vier-Augen-Freigaben sind dort
 * fail-closed abzulehnen. Siehe `src/auth/principal.ts`.
 */
export type Principal = {
  id: string;
  /** false ⇒ local-open, keine echte Zwei-Personen-Freigabe möglich. */
  distinct: boolean;
  role: Role;
  effectiveRole: Role;
  auditId: "admin" | "operator" | "viewer";
  source: ActorSource;
};

/** Refresh-stabile Claims einer signierten Session für den Fingerprint. */
export type SessionPrincipalClaims = {
  credential: string;
  iat: number;
  csrf: string;
  authEpoch: string;
};

export type AuthFailure = {
  ok: false;
  status: 401 | 403;
  error: "UNAUTHORIZED" | "FORBIDDEN";
  hint: string;
};

export type AuthSuccess = {
  ok: true;
  actor: Actor;
  /**
   * ASA-02: Rollen- und identitätsgebundene Sicht auf denselben Auth-Erfolg.
   * Wird von allen Governance-Routen als EINZIGE Quelle für Rolle, Audit-ID
   * und Vier-Augen-Fingerprint verwendet (`auth.principal`).
   */
  principal: Principal;
};

export type AuthResolution = AuthSuccess | AuthFailure;

export type PublicActor = {
  userId?: string;
  role: Role;
  effectiveRole: Role;
  source: ActorSource;
  elevated: boolean;
  permissions: readonly Permission[];
};

export function toPublicActor(actor: Actor): PublicActor {
  return {
    ...(actor.userId ? { userId: actor.userId } : {}),
    role: actor.role,
    effectiveRole: actor.effectiveRole,
    source: actor.source,
    elevated: actor.elevated,
    permissions: actor.permissions,
  };
}
