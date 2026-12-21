import test from "node:test";
import assert from "node:assert/strict";
import { emailKey, phoneKey, matchByContact, beforeContractSigned, type ContactRep } from "./signer-match";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { readPersonal } = require("../gusto-agent/gusto-lookup.js");

const reps: ContactRep[] = [
  { id: 56, first_name: "Robert", last_name: "Peck", status: "contract_sent", personal_email: "Bob.Example@Mail.test", phone_e164: "+17275550100" },
  { id: 57, first_name: "Ana", last_name: "Diaz", status: "contract_sent", personal_email: "ana@mail.test", phone_e164: "+16025550111" },
  { id: 58, first_name: "Old", last_name: "Rep", status: "inactive", personal_email: "old@mail.test", phone_e164: "+16025550122" },
];

test("email compares without case or spaces", () => {
  assert.equal(emailKey("  Bob.Example@Mail.TEST "), "bob.example@mail.test");
});
test("phone compares by the last 10 digits", () => {
  assert.equal(phoneKey("+1 (727) 555-0100"), "7275550100");
  assert.equal(phoneKey("727.555.0100"), "7275550100");
  assert.equal(phoneKey("+17275550100"), "7275550100");
  assert.equal(phoneKey("555-0100"), "", "too short to trust");
});
test("Bob Peck in Gusto is rep 56 by email", () => {
  const r = matchByContact(reps, [{ name: "Bob Peck", emails: ["bob.example@mail.test"], phones: [] }]);
  assert.equal(r.rep?.id, 56);
  assert.match(r.note, /email/);
});
test("phone alone is enough, and both are reported", () => {
  assert.equal(matchByContact(reps, [{ phones: ["+1 727-555-0100"] }]).rep?.id, 56);
  assert.match(matchByContact(reps, [{ emails: ["bob.example@mail.test"], phones: ["7275550100"] }]).note, /email \+ phone/);
});
test("email of one rep and phone of another is ambiguous", () => {
  const r = matchByContact(reps, [{ emails: ["ana@mail.test"], phones: ["7275550100"] }]);
  assert.equal(r.rep, null);
  assert.match(r.note, /ambiguous/);
});
test("inactive reps never match", () => {
  assert.equal(matchByContact(reps, [{ emails: ["old@mail.test"] }]).rep, null);
});
test("nobody found in Gusto", () => {
  assert.match(matchByContact(reps, []).note, /nobody/);
});
test("contract_sent is before Contract Signed, active is not", () => {
  assert.equal(beforeContractSigned("contract_sent"), true);
  assert.equal(beforeContractSigned("active"), false);
});
test("reads only the contact fields of Gusto's Personal page", () => {
  const page = [
    "Bob Peck", "Contractor", "Personal information", "Edit", "Preferred first name", "Bob",
    "Legal name", "Robert Peck", "SSN", "XXX-XX-0000", "Personal email", "Bob.Example@mail.test", "Edit",
    "Recovery email", "—", "Phone number", "+1 727-555-0100", "Address", "Edit",
  ].join("\n");
  assert.deepEqual(readPersonal(page), { legal_name: "Robert Peck", emails: ["bob.example@mail.test"], phones: ["+1 727-555-0100"] });
});
