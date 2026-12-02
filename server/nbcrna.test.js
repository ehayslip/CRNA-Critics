// Run: node server/nbcrna.test.js
// Covers the direct lookup, the directory-search fallback and the
// Playwright driver against a local mock of the NBCRNA pages.
const assert = require("assert");
const http = require("http");
const { checkApplicant } = require("./nbcrna");
const { searchDirectory } = require("./nbcrna-directory");

// ---- fake NBCRNA data: internal ID ≠ cert # for the two newer CRNAs ----
const PEOPLE = {
  125095: { id: "125095", cert: "125095", name: "Eric B Hayslip", period: "01/01/2023 - 12/31/2026", status: "Re-Certified" },
  1126369: { id: "144366", cert: "144366", name: "Arif Amos Sabir", period: "05/10/2023 - 05/31/2027", status: "Certified" },
  121735: { id: "121735", cert: "121735", name: "Aaron Michael McNutt", period: "02/01/2027 - 01/31/2031", status: "Re-Certified" }, // recertified early
  100001: { id: "100001", cert: "100001", name: "Lapsed Person", period: "01/01/2020 - 12/31/2023", status: "Re-Certified" },
  1128914: { id: "147306", cert: "147306", name: "John R Fratianni", period: "01/22/2024 - 07/31/2028", status: "Certified" },
  144366: { id: "990001", cert: "990001", name: "Somebody Else", period: "01/01/2020 - 12/31/2027", status: "Certified" }, // ID collision
  1134028: { id: "152475", cert: "152475", name: "My Le", period: "01/02/2025 - 01/31/2029", status: "Certified" },
};
// The real directory is a substring search: "My" + "Le" returns every "Amy …"
// with an "L…" surname (66 rows in Dec 2026) and My Le is row ~60.
const AMYS = Array.from({ length: 30 }, (_, i) => ({ custId: String(200000 + i), name: `Amy ${String.fromCharCode(65 + i)} Lewis` }));
for (const a of AMYS) PEOPLE[a.custId] = { id: a.custId, cert: a.custId, name: a.name, period: "01/01/2024 - 12/31/2027", status: "Certified" };
const DIRECTORY = {
  "arif sabir": [{ custId: "1126369", name: "Arif Amos Sabir" }],
  "john fratianni": [{ custId: "1128914", name: "John R Fratianni" }],
  "eric hayslip": [{ custId: "125095", name: "Eric B Hayslip" }],
  "my le": [...AMYS, { custId: "1134028", name: "My Le" }],
};

const fakeLookup = async (num) => {
  const p = PEOPLE[String(num).replace(/^0+/, "")];
  if (!p) return { found: false, reason: `no NBCRNA record for #${num}` };
  const [s, e] = p.period.split(" - ");
  const d = (x) => { const m = x.match(/(\d+)\/(\d+)\/(\d+)/); return new Date(Date.UTC(+m[3], +m[1] - 1, +m[2], 23, 59, 59)); };
  return { found: true, id: p.id, certNumber: p.cert, name: p.name, residence: "", status: p.status, period: p.period, periodStart: d(s), periodEnd: d(e) };
};
const fakeSearch = async (first, last) => DIRECTORY[`${first} ${last}`.toLowerCase()] || [];
const deps = { lookupNbcrna: fakeLookup, searchDirectory: fakeSearch };
const now = new Date("2026-09-23T12:00:00Z");

(async () => {
  // Older CRNA: direct hit, no directory search needed
  let r = await checkApplicant({ name: "Eric Hayslip", nbcrna_number: "125095" }, now, { ...deps, searchDirectory: async () => { throw new Error("should not search"); } });
  assert.strictEqual(r.verified, true, r.reason);

  // Recertified early: current period starts in the future → still verified
  r = await checkApplicant({ name: "Aaron McNutt", nbcrna_number: "121735" }, now, deps);
  assert.strictEqual(r.verified, true, r.reason);

  // Period already ended → not verified
  r = await checkApplicant({ name: "Lapsed Person", nbcrna_number: "100001" }, now, deps);
  assert.strictEqual(r.verified, false);
  assert.match(r.reason, /has expired/);

  // Newer CRNA, "No data found" on the direct URL → found by name
  r = await checkApplicant({ name: "John Fratianni", nbcrna_number: "147306" }, now, deps);
  assert.strictEqual(r.verified, true, r.reason);
  assert.match(r.reason, /directory search/);
  assert.strictEqual(r.record.certNumber, "147306");

  // Newer CRNA whose cert # collides with someone else's internal ID → still found by name
  r = await checkApplicant({ name: "Arif Sabir", nbcrna_number: "144366" }, now, deps);
  assert.strictEqual(r.verified, true, r.reason);
  assert.strictEqual(r.record.name, "Arif Amos Sabir");

  // Right name, wrong number → not verified, and the email says what NBCRNA has
  r = await checkApplicant({ name: "Arif Sabir", nbcrna_number: "111111" }, now, deps);
  assert.strictEqual(r.verified, false);
  assert.match(r.reason, /Arif Amos Sabir \(#144366\)/);

  // Right number, wrong name → not verified
  r = await checkApplicant({ name: "Jane Doe", nbcrna_number: "147306" }, now, deps);
  assert.strictEqual(r.verified, false);
  assert.match(r.reason, /nobody named "jane doe"/);

  // Short name buried under 30 substring matches → her own row is opened first
  let opened = [];
  r = await checkApplicant({ name: "My Le", nbcrna_number: "152475" }, now, { ...deps, lookupNbcrna: async (n) => { opened.push(String(n)); return fakeLookup(n); } });
  assert.strictEqual(r.verified, true, r.reason);
  assert.strictEqual(r.record.name, "My Le");
  assert.deepStrictEqual(opened, ["152475", "1134028"], "should open only the direct URL and the name-matching row");

  // Short name, wrong number → the email names her, not the 30 Amys
  r = await checkApplicant({ name: "My Le", nbcrna_number: "999999" }, now, deps);
  assert.strictEqual(r.verified, false);
  assert.match(r.reason, /the directory has My Le \(#152475\) — number doesn't match$/);

  // Only partial matches, nobody actually named that → no_record with a hint
  r = await checkApplicant({ name: "Mya Lea", nbcrna_number: "999999" }, now, { ...deps, searchDirectory: async () => AMYS });
  assert.strictEqual(r.kind, "no_record");
  assert.match(r.reason, /30 partial name matches/);

  // Fallback switched off → old behaviour
  process.env.NBCRNA_DIRECTORY = "off";
  r = await checkApplicant({ name: "John Fratianni", nbcrna_number: "147306" }, now, deps);
  assert.strictEqual(r.verified, false);
  assert.match(r.reason, /no NBCRNA record for #147306/);
  delete process.env.NBCRNA_DIRECTORY;

  // Directory search throws → checkApplicant throws (caller treats it as "couldn't reach")
  await assert.rejects(checkApplicant({ name: "John Fratianni", nbcrna_number: "147306" }, now, { ...deps, searchDirectory: async () => { throw new Error("boom"); } }));

  // ---- Playwright driver against a mock of the directory page ----
  const page = `<html><body>
    <input id="P17800_FIRSTNAME"><input id="P17800_LASTNAME"><button id="aaCRTSubmitBtn">Submit</button>
    <div id="out"></div>
    <script>
      document.getElementById('aaCRTSubmitBtn').onclick = () => setTimeout(() => {
        const f = document.getElementById('P17800_FIRSTNAME').value, l = document.getElementById('P17800_LASTNAME').value;
        const row = (id, n, d, s) => '<tr><td><a href="f?p=500:17820::::RP,17820:P17820_CUST_ID:' + id + '">View</a></td><td>' + n + '</td><td>' + d + '</td><td>' + s + '</td></tr>';
        // Like APEX: 25 rows per page plus paginate links carrying {min:N}.
        const PAGES = [
          Array.from({ length: 25 }, (_, i) => row(300000 + i, 'Amy ' + i + ' Lewis', '01/01/2010', 'TX')),
          Array.from({ length: 25 }, (_, i) => row(300025 + i, 'Amy ' + (25 + i) + ' Lewis', '01/01/2010', 'TX')),
          [row(300050, 'Amy Zed Lewis', '01/01/2010', 'TX'), row(1134028, 'My Le', '01/02/2025', 'WA')],
        ];
        window.show = (p) => {
          const pag = PAGES.map((_, i) => i === p ? '' : '<a href="javascript:apex.widget.report.paginate(\\'x\\', \\'y\\', {min:' + (i * 25 + 1) + ',max:25,fetched:25});" onclick="setTimeout(() => show(' + i + '), 200); return false;">' + (i + 1) + '</a>').join(' ');
          document.getElementById('out').innerHTML = '<table>' + PAGES[p].join('') + '</table>' + pag;
        };
        if (f === 'john' && l === 'fratianni') document.getElementById('out').innerHTML = '<table>' + row(1128914, 'John R Fratianni', '01/22/2024', 'CA') + '</table>';
        else if (f === 'my' && l === 'le') show(0);
        else document.getElementById('out').innerHTML = '<p>No data found</p>';
      }, 300);
    </script></body></html>`;
  const srv = http.createServer((req, res) => { res.setHeader("content-type", "text/html"); res.end(page); });
  await new Promise((ok) => srv.listen(0, ok));
  const url = `http://127.0.0.1:${srv.address().port}/`;
  const launch = process.env.PW_EXECUTABLE ? { executablePath: process.env.PW_EXECUTABLE } : undefined;
  try {
    let hits = await searchDirectory("john", "fratianni", { url, launch, timeoutMs: 20000 });
    assert.deepStrictEqual(hits, [{ custId: "1128914", name: "John R Fratianni", initiallyCertified: "01/22/2024", state: "CA" }]);
    hits = await searchDirectory("jane", "doe", { url, launch, timeoutMs: 20000 });
    assert.deepStrictEqual(hits, []);
    // Three pages of results → all 52 rows, My Le last
    hits = await searchDirectory("my", "le", { url, launch, timeoutMs: 20000 });
    assert.strictEqual(hits.length, 52, `expected 52 rows across 3 pages, got ${hits.length}`);
    assert.deepStrictEqual(hits[51], { custId: "1134028", name: "My Le", initiallyCertified: "01/02/2025", state: "WA" });
    assert.strictEqual(new Set(hits.map((h) => h.custId)).size, 52, "no page read twice");
  } finally {
    srv.close();
  }
  console.log("all nbcrna tests passed");
})().catch((e) => { console.error(e); process.exit(1); });
