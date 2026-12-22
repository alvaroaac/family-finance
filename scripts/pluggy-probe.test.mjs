import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import {
  compareWithOfx,
  createClient,
  parseOfx,
  summarize,
} from "./pluggy-probe.mjs";

const tx = (id, date, amount, extra = {}) => ({
  id,
  date: `${date}T03:00:00.000Z`,
  amount,
  type: "DEBIT",
  status: "POSTED",
  currencyCode: "BRL",
  ...extra,
});
const ofxRow = (date, amount, type = "DEBIT") =>
  `<STMTTRN><TRNTYPE>${type}</TRNTYPE><DTPOSTED>${date}000000[-3:BRT]</DTPOSTED><TRNAMT>${amount}</TRNAMT></STMTTRN>`;
const ofxFile = (rows) =>
  `<CREDITCARDMSGSRSV1><DTSTART>20260801000000</DTSTART><DTEND>20260901000000</DTEND>${rows}`;

async function withServer(handler, run) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url, "http://localhost");
    requests.push({ url, method: req.method, headers: req.headers, body });
    const [status, json] = handler(url);
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(json));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  try {
    await run(`http://127.0.0.1:${server.address().port}`, requests);
  } finally {
    server.close();
  }
}

test("authenticates and follows the transaction cursor", () =>
  withServer(
    (url) => {
      if (url.pathname === "/auth") return [200, { apiKey: "synthetic-key" }];
      return url.searchParams.get("after")
        ? [200, { results: [tx("b", "2026-08-02", 2)], next: null }]
        : [
            200,
            {
              results: [tx("a", "2026-08-01", 1)],
              next: "/v2/transactions?after=YWJj%3D",
            },
          ];
    },
    async (baseUrl, requests) => {
      const client = await createClient({
        clientId: "id",
        clientSecret: "secret",
        baseUrl,
      });
      const rows = await client.transactions("acc", "2026-08-01");
      assert.deepEqual(
        rows.map((row) => row.id),
        ["a", "b"],
      );
      assert.equal(JSON.parse(requests[0].body).clientSecret, "secret");
      assert.equal(requests[1].headers["x-api-key"], "synthetic-key");
      assert.equal(requests[2].url.searchParams.get("after"), "YWJj=");
      assert.equal(requests[2].url.searchParams.get("dateFrom"), "2026-08-01");
    },
  ));

test("API errors do not expose credentials", () =>
  withServer(
    () => [401, { codeDescription: "UNAUTHORIZED", message: "secret" }],
    async (baseUrl) => {
      await assert.rejects(
        createClient({ clientId: "id", clientSecret: "secret", baseUrl }),
        { message: "Pluggy /auth: HTTP 401 UNAUTHORIZED" },
      );
    },
  ));

test("summarizes signs and installment coverage", () => {
  const summary = summarize([
    tx("a", "2026-08-03", 10, {
      creditCardMetadata: { totalInstallments: 3, installmentNumber: 1 },
    }),
    tx("b", "2026-08-01", -5, { type: "CREDIT", status: "PENDING" }),
  ]);
  assert.equal(summary.first, "2026-08-01");
  assert.equal(summary.debitPositive, 1);
  assert.equal(summary.creditNegative, 1);
  assert.equal(summary.withInstallment, 1);
  assert.equal(summary.pending, 1);
});

test("matches OFX rows one to one and reports the rest", () => {
  const ofx = parseOfx(
    ofxFile(
      ofxRow("20260810", "-25.50") +
        ofxRow("20260810", "-25.50") +
        ofxRow("20260812", "-7.00") +
        ofxRow("20260815", "-99.00"),
    ),
  );
  assert.deepEqual(
    compareWithOfx(
      [
        tx("a", "2026-08-10", 25.5),
        tx("b", "2026-08-11", 25.5),
        tx("c", "2026-08-12", 7, { type: "CREDIT" }),
        tx("d", "2026-10-01", 1),
        tx("e", "2026-08-15", 20, { amountInAccountCurrency: 99 }),
      ],
      ofx,
    ),
    { ofxRows: 4, sameDay: 2, within5Days: 1, onlyInOfx: 1, onlyInPluggy: 1 },
  );
});

test("rejects a file that is not a card statement", () => {
  assert.throws(() => parseOfx("<OFX></OFX>"), /card statement/);
});
