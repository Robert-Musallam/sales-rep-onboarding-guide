import { test } from "node:test";
import assert from "node:assert/strict";
import { doneNoticeRow, noticeSince, startNoticeRow, startNoticeVars } from "./onboardingStartNotice";

test("empty, missing or unreadable cutoff means off", () => {
  for (const v of ["", "  ", null, undefined, true, "on"]) assert.equal(noticeSince(v), null);
  assert.equal(noticeSince("2027-01-01T00:00:00Z"), Date.UTC(2027, 0, 1));
});

test("one row per rep, ever", () => {
  assert.equal(startNoticeRow(7).dedupe_key, startNoticeRow(7).dedupe_key);
  assert.notEqual(startNoticeRow(7).dedupe_key, startNoticeRow(8).dedupe_key);
  assert.equal(doneNoticeRow(7).dedupe_key, doneNoticeRow(7).dedupe_key);
  assert.notEqual(doneNoticeRow(7).dedupe_key, startNoticeRow(7).dedupe_key);
});

test("values are escaped, dates do not shift, blanks say so", () => {
  const v = startNoticeVars(
    { first_name: "<b>A", last_name: "O&B", manager_name: null, expected_start: "2027-01-05", territory: { name: "Las Vegas" } }, "Pat");
  assert.equal(v.rep_name, "&lt;b&gt;A O&amp;B");
  assert.equal(v.expected_start, "Jan 5, 2027");
  assert.equal(v.manager_name, "not given");
  assert.equal(startNoticeVars({ first_name: "A", last_name: "B", manager_name: "M", expected_start: null }, "Pat").expected_start, "not given");
});
