import test from "node:test";
import assert from "node:assert/strict";
import { judgeClaudeStatus, isClaudeLoginError } from "./claude-login";

const now = new Date("2026-12-12T12:00:00Z");
test("logged in with plenty of time is ok", () => {
  assert.equal(judgeClaudeStatus({ loggedIn: true, loginExpiresAt: "2027-01-09T06:23:03Z" }, now).state, "ok");
});
test("logged in without an expiry is ok", () => {
  assert.equal(judgeClaudeStatus({ loggedIn: true }, now).state, "ok");
});
test("under 3 days left warns with the date", () => {
  const r = judgeClaudeStatus({ loggedIn: true, loginExpiresAt: "2026-12-14T00:00:00Z" }, now);
  assert.equal(r.state, "soon");
  assert.equal((r as { expiresAt: string }).expiresAt, "2026-12-14T00:00:00.000Z");
});
test("logged out and past expiry are out", () => {
  assert.equal(judgeClaudeStatus({ loggedIn: false, authMethod: "none" }, now).state, "out");
  assert.equal(judgeClaudeStatus({ loggedIn: true, loginExpiresAt: "2026-12-12T11:00:00Z" }, now).state, "out");
  assert.equal(judgeClaudeStatus(null, now).state, "out");
});
test("recognises the real CLI error text", () => {
  assert.ok(isClaudeLoginError("Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again"));
  assert.ok(!isClaudeLoginError("Gusto page did not load"));
});
