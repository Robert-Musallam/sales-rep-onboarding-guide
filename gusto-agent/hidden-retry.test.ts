import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isHiddenStop, claimRetry, RETRY_WINDOW_H } from "./hidden-retry";

test("preflight not_started is a hidden stop", () => {
  assert.equal(isHiddenStop({ outcome: "not_started", reason: "browser_window_hidden" }), true);
});
test("the 2026-12-19 mid-run stop counts", () => {
  assert.equal(isHiddenStop({ outcome: "stopped", reason: "browser_page_hidden_clicks_time_out", inviteSent: false }), true);
});
test("a hidden stop after the invite went out is never retried", () => {
  assert.equal(isHiddenStop({ outcome: "stopped", reason: "browser_page_hidden_clicks_time_out", inviteSent: true }), false);
});
test("other stops are not retried", () => {
  assert.equal(isHiddenStop({ outcome: "stopped", reason: "already_in_gusto:Onboarding" }), false);
  assert.equal(isHiddenStop({ outcome: "stopped", reason: "permissions_changed: unknown=[x]" }), false);
  assert.equal(isHiddenStop({ outcome: "created" }), false);
});
test("one retry per rep and agent inside the window", () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "hr-")), "m.json");
  const t0 = new Date("2026-12-21T12:00:00Z");
  assert.equal(claimRetry("gusto", 56, t0, file), true);
  assert.equal(claimRetry("gusto", 56, new Date(t0.getTime() + 60_000), file), false);
  assert.equal(claimRetry("hcp", 56, t0, file), true, "other agent has its own retry");
  assert.equal(claimRetry("gusto", 57, t0, file), true, "other rep has its own retry");
  assert.equal(claimRetry("gusto", 56, new Date(t0.getTime() + RETRY_WINDOW_H * 3600_000 + 1), file), true, "window over");
});
