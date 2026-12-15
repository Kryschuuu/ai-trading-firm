import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { POST as login } from "../src/app/api/auth/login/route";
import { assertAuthConfigured, requirePermission, resolveAuth } from "../src/auth";
import { guardMutation } from "../src/lib/apiAuth";
import { ruleActor } from "../src/lib/ruleActor";

test("Persönliche Logins: Rollen, CSRF, Nutzeridentität und Entzug bestehender Sitzungen", async () => {
  const saved = { ...process.env };
  try {
    for (const key of ["FIRM_ADMIN_TOKEN", "FIRM_API_TOKEN", "FIRM_VIEWER_TOKEN"]) delete process.env[key];
    process.env.AUTH_MODE = "local-open";
    process.env.FIRM_SESSION_SECRET = randomBytes(32).toString("hex");
    const accounts = ["viewer", "operator", "operator", "admin"].map((role, i) => {
      const token = randomBytes(32).toString("hex");
      return { token, entry: { role, id: `person-${i}`, sha256: createHash("sha256").update(token).digest("hex") } };
    });
    const entries = accounts.map(a => a.entry);
    process.env.FIRM_USERS = JSON.stringify(entries);
    const url = "https://localhost/api/auth/login";
    const request = (headers?: HeadersInit) => new Request(url, { headers });
    assert.equal(assertAuthConfigured().mode, "token-required");
    assert.equal(requirePermission(request(), "firm.read")?.status, 401);
    const signIn = async (token: string) => login(new Request(url, { method: "POST",
      body: JSON.stringify({ token, role: "admin", userId: "gefälscht" }) }));
    assert.equal((await signIn("unbekannt")).status, 401);
    const sessions: Request[] = [];
    for (const { token, entry } of accounts) {
      const response = await signIn(token);
      assert.equal(response.status, 200);
      const cookies = response.headers.getSetCookie().map(s => s.split(";")[0]);
      const cookie = cookies.join("; ");
      assert.ok(!cookie.includes(token));
      const csrf = cookies.find(s => s.startsWith("firm_csrf="))!.slice("firm_csrf=".length);
      const session = request({ cookie, "x-csrf-token": csrf });
      sessions.push(session);
      const auth = resolveAuth(session);
      assert.ok(auth.ok);
      assert.equal(auth.actor.effectiveRole, entry.role);
      assert.equal(ruleActor(session), `user:${entry.id}`);
      const header = resolveAuth(request({ authorization: `Bearer ${token}` }));
      assert.ok(header.ok);
      assert.equal(header.principal.id, auth.principal.id);
      assert.equal(guardMutation(request({ cookie }), "strategy.rules.write")?.status, 403);
      assert.equal(guardMutation(session, "strategy.rules.write")?.status, entry.role === "viewer" ? 403 : undefined);
      assert.equal(guardMutation(session, "strategy.rules.activate")?.status, entry.role === "admin" ? undefined : 403);
    }
    assert.notEqual(ruleActor(sessions[1]), ruleActor(sessions[2]));
    process.env.FIRM_USERS = JSON.stringify([entries[0], { ...entries[1], role: "viewer" }, entries[3]]);
    for (const i of [1, 2]) assert.equal(requirePermission(sessions[i], "firm.read")?.status, 401);
    assert.equal(requirePermission(sessions[0], "firm.read"), null);
    process.env.FIRM_USERS = JSON.stringify([entries[0], entries[0]]);
    assert.throws(() => assertAuthConfigured(), /FIRM_USERS/);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});
