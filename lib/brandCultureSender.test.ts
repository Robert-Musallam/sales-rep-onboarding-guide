import { test } from "node:test";
import assert from "node:assert/strict";
import { idTokenClaims, inviteBlockedReason, sameUpn, signSender, verifySender } from "./brandCultureSender";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);

test("a signed link verifies, for its own purpose only, until it expires", () => {
  const { token, nonce } = signSender("link", 1000, 5000);
  assert.equal(verifySender(token, "link", 5500), nonce);
  assert.equal(verifySender(token, "state", 5500), null);
  assert.equal(verifySender(token, "link", 6000), null);
});

test("tampered, foreign and malformed values are refused", () => {
  const { token } = signSender("link", 60_000);
  const [, sig] = token.split(".");
  const forged = Buffer.from(JSON.stringify({ p: "link", exp: Date.now() + 1e9, n: "x" })).toString("base64url");
  assert.equal(verifySender(`${forged}.${sig}`, "link"), null);
  process.env.TOKEN_ENCRYPTION_KEY = "cd".repeat(32);
  assert.equal(verifySender(token, "link"), null);
  process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
  for (const bad of [null, undefined, "", "a", "a.b", "a.b.c", `${token}.x`]) assert.equal(verifySender(bad, "link"), null);
});

test("account match ignores case and never matches blanks", () => {
  assert.ok(sameUpn("Someone@Example.com ", "someone@example.com"));
  assert.ok(!sameUpn("a@example.com", "b@example.com"));
  assert.ok(!sameUpn("", ""));
  assert.ok(!sameUpn(null, undefined));
});

test("id_token claims", () => {
  const jwt = `h.${Buffer.from(JSON.stringify({ tid: "t", preferred_username: "u@x" })).toString("base64url")}.s`;
  assert.deepEqual(idTokenClaims(jwt), { tid: "t", preferred_username: "u@x" });
});

test("mode: off and unknown block everyone; test and on never cross", () => {
  for (const m of ["off", null, undefined, true, "ON"]) {
    assert.ok(inviteBlockedReason(m, true));
    assert.ok(inviteBlockedReason(m, false));
  }
  assert.equal(inviteBlockedReason("test", true), null);
  assert.ok(inviteBlockedReason("test", false));
  assert.equal(inviteBlockedReason("on", false), null);
  assert.ok(inviteBlockedReason("on", true));
});
