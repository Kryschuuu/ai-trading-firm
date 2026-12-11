import { createHash } from "node:crypto";
import { tokenEquals } from "../lib/tokenCompare";
import { ROLES, type Role } from "./types";

type Env = Record<string, string | undefined>;
type Account = { id: string; role: Role; sha256: string };
export const ACCOUNT_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/;

/** Nur Hashes zufälliger Zugangstokens; keine Passwörter oder Rollen vom Client. */
export function personalAccounts(env: Env): Account[] {
  if (!env.FIRM_USERS) return [];
  try {
    const accounts: unknown = JSON.parse(env.FIRM_USERS);
    if (!Array.isArray(accounts) || !accounts.length) throw new Error();
    const ids = new Set<string>();
    const hashes = new Set([env.FIRM_SESSION_SECRET, env.FIRM_ADMIN_TOKEN, env.FIRM_API_TOKEN, env.FIRM_VIEWER_TOKEN]
      .filter((token): token is string => !!token)
      .map(token => createHash("sha256").update(token.trim()).digest("hex")));
    for (const account of accounts) {
      if (!account || typeof account.id !== "string" || !ACCOUNT_ID.test(account.id) ||
          !ROLES.includes(account.role) || typeof account.sha256 !== "string" ||
          !/^[a-f0-9]{64}$/.test(account.sha256) || ids.has(account.id) || hashes.has(account.sha256)) throw new Error();
      ids.add(account.id);
      hashes.add(account.sha256);
    }
    return accounts;
  } catch {
    throw new Error("FIRM_USERS: ungültige oder mehrdeutige Zugangskonfiguration");
  }
}

export function accountForToken(token: string, env: Env): Account | undefined {
  if (!env.FIRM_USERS || token.length < 32) return undefined;
  const hash = createHash("sha256").update(token).digest("hex");
  return personalAccounts(env).find(account => tokenEquals(hash, account.sha256));
}
