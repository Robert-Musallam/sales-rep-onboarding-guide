// Read-only Gusto lookup for a signature notice the watcher could not match by name
// (Robert 2026-12-21: rep 56 is "Robert Peck" in Holding OS but finished Gusto as "Bob Peck").
// The notice only carries "<name> from <company>", so this opens that person in Gusto and reads
// the contact details they gave: Legal name, Personal email, Recovery email, Phone number.
//
// It never edits, saves or clicks anything but the company's "Sign in" button and links.
// Only those four fields leave this script; nothing else on the page is read out.
//
// Input:  one JSON argument {gusto_name, company}
// Output: one JSON line {ok, company, people:[{name, legal_name, emails[], phones[]}], reason?}
// Exit:   0 looked (people may be empty) · 30 unexpected page
const { chromium } = require('playwright-core');

const CDP = process.env.GUSTO_CDP_URL || 'http://127.0.0.1:9336';
const MAX_PROFILES = 5;
const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9@.+\s-]/g, ' ').replace(/\s+/g, ' ').trim();
const t0 = Date.now();
const log = (s) => console.error(`[gusto-lookup ${((Date.now() - t0) / 1000).toFixed(1)}s] ${s}`);
function out(obj, code) { process.stdout.write(JSON.stringify({ ...obj, ms: Date.now() - t0 }) + '\n'); process.exit(code); }
// A stop inside the page work: thrown so the finally below still closes the tab (never leave one behind).
class Stop extends Error { constructor(obj) { super(obj.reason); this.obj = obj; } }

/** Value lines that follow a label on the Personal page ("Personal email\nx@y.com\nEdit"). */
function fieldAfter(lines, label) {
  const i = lines.findIndex((l) => l.toLowerCase() === label.toLowerCase());
  if (i < 0) return null;
  const v = (lines[i + 1] || '').trim();
  return !v || v === '—' || /^no value$/i.test(v) || /^edit$/i.test(v) ? null : v;
}

/** The contact fields of one Personal page's text. Exported for tests. */
function readPersonal(text) {
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const emails = ['Personal email', 'Recovery email'].map((l) => fieldAfter(lines, l)).filter((v) => v && /@/.test(v));
  const phone = fieldAfter(lines, 'Phone number');
  return {
    legal_name: fieldAfter(lines, 'Legal name'),
    emails: [...new Set(emails.map((e) => e.toLowerCase()))],
    phones: phone && /\d{7,}/.test(phone.replace(/\D/g, '')) ? [phone] : [],
  };
}

async function main() {
  const { gusto_name: name, company } = JSON.parse(process.argv[2] || '{}');
  if (!name || !company) out({ ok: false, reason: 'gusto_name and company required' }, 30);
  const browser = await chromium.connectOverCDP(CDP, { timeout: 10000 });
  const page = await browser.contexts()[0].newPage();
  page.setDefaultTimeout(15000);
  let result; let code = 0;
  try {
    // 1. Company switch (same steps as fast-add.js): the row whose text has the company name.
    await page.goto('https://app.gusto.com/u/companies', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => [...document.querySelectorAll('button, a')].some((b) => /^\s*sign in/i.test(b.innerText || '')), null, { timeout: 20000 });
    const clicked = await page.evaluate((target) => {
      const n = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
      const btns = [...document.querySelectorAll('button, a')].filter((b) => /^\s*sign in/i.test(b.innerText || ''));
      for (const b of btns) {
        let row = b;
        while (row.parentElement && [...row.parentElement.querySelectorAll('button, a')].filter((x) => /^\s*sign in/i.test(x.innerText || '')).length === 1) row = row.parentElement;
        if ((row.innerText || '').split('\n').map(n).includes(n(target))) { b.click(); return true; }
      }
      return false;
    }, company);
    if (!clicked) throw new Stop({ ok: false, company, reason: `company row not found: ${company}` });
    await page.waitForURL((u) => !/\/u\/companies/.test(u.toString()), { timeout: 30000 });
    await page.waitForFunction((c) => document.body.innerText.toLowerCase().includes(c.toLowerCase()), company, { timeout: 20000 });
    const slug = new URL(page.url()).pathname.split('/')[1];
    log(`company ${company} (${slug})`);

    // 2. People search (all tabs at once on /people/all) by the full name, then by the last name.
    await page.goto(`https://app.gusto.com/${slug}/payroll_admin/people/all`, { waitUntil: 'domcontentloaded' });
    const search = page.locator('input[placeholder="Search people"]:visible');
    await search.first().waitFor({ timeout: 20000 });
    const want = norm(name);
    const last = want.split(' ').pop();
    const found = new Map(); // href -> list text
    for (const term of [name, last]) {
      await search.first().fill('');
      await search.first().fill(term);
      await page.waitForTimeout(2500);
      const links = await page.locator('main a').evaluateAll((els) => els.map((e) => [e.innerText.trim(), e.getAttribute('href')]));
      for (const [text, href] of links) {
        if (!href || !/\/people\/[0-9a-f-]{36}/.test(href)) continue;
        if (norm(text) === want) found.set(href, text);
      }
      if (found.size) break;
    }
    log(`${found.size} person(s) named "${name}"`);

    // 3. Each match's Personal page: the four contact fields only.
    const people = [];
    for (const [href, text] of [...found].slice(0, MAX_PROFILES)) {
      const id = href.match(/\/people\/([0-9a-f-]{36})/)[1];
      await page.goto(`https://app.gusto.com/${slug}/payroll_admin/people/${id}/personal`, { waitUntil: 'domcontentloaded' });
      await page.getByText('Personal email', { exact: true }).first().waitFor({ timeout: 20000 });
      const body = await page.locator('main').innerText().catch(() => page.locator('body').innerText());
      people.push({ name: text, ...readPersonal(body) });
    }
    result = { ok: true, company, people };
  } catch (e) {
    result = e instanceof Stop ? e.obj : { ok: false, company, reason: String(e && e.message ? e.message : e).split('\n')[0].slice(0, 200) };
    code = 30;
  } finally {
    await page.close().catch(() => {});
  }
  out(result, code);
}

if (require.main === module) main();
module.exports = { readPersonal };
