import test from "node:test";
import assert from "node:assert/strict";
import { smsStatusText, smsPreview, stepTitle } from "./sms-status-text";

test("delivered notice has title and a short preview", () => {
  const t = smsStatusText({ status: "delivered", who: "Pat Lee (OC/IE)", last4: "1234", key: "sms.app_download_ios",
    body: "Hi Pat! Download Teams here https://apps.apple.com/us/app/microsoft-teams/id1113153706?mt=8 and sign in. " + "x".repeat(200) });
  const [a, b, c] = t.split("\n");
  assert.equal(a, ":white_check_mark: SMS delivered · Pat Lee (OC/IE) · ending …1234");
  assert.equal(b, "*Step:* Contract signed: download Teams (iPhone)");
  assert.ok(c.startsWith("> Hi Pat! Download Teams here apps.apple.com and sign in."));
  assert.ok(c.endsWith("…") && c.length <= 125);
});
test("failed notice keeps its status wording", () => {
  const t = smsStatusText({ status: "undelivered", result: "carrier", who: "A B (Utah)", last4: "9", key: "sms.invite", body: "Hello" });
  assert.match(t.split("\n")[0], /^:red_circle: \*SMS NOT delivered\* · A B \(Utah\) · ending …9 · undelivered \(carrier\)/);
  assert.equal(t.split("\n")[2], "> Hello");
});
test("unknown key shows the key; description wins; no body means no quote line", () => {
  assert.equal(stepTitle("sms.new_thing"), "sms.new_thing");
  assert.equal(stepTitle("sms.invite", "From the DB"), "From the DB");
  assert.equal(smsStatusText({ status: "delivered", who: "x", last4: "1", key: "sms.invite" }).split("\n").length, 2);
  assert.equal(smsPreview("short"), "short");
});
