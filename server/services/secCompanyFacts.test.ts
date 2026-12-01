import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSecCompanyFactsFetcher,
  normalizeSecCompanyFacts,
  SEC_FUNDAMENTAL_METRICS,
} from './secCompanyFacts.ts';

const cik = '0000320193';
const asOfMs = Date.parse('2026-03-15T17:00:00.000Z');
const retrievedAtMs = Date.parse('2026-03-15T17:01:00.000Z');

function buildPayload() {
  const priorAccession = '0000320193-26-000101';
  const sameDayBefore = '0000320193-26-000102';
  const sameDayAfter = '0000320193-26-000103';
  const futureAccession = '0000320193-26-000104';
  return {
    companyFacts: {
      cik: 320193,
      entityName: 'Apple Inc.',
      facts: {
        'us-gaap': {
          RevenueFromContractWithCustomerExcludingAssessedTax: {
            label: 'Revenue from Contract with Customer',
            units: {
              USD: [
                {
                  val: 100000000000,
                  start: '2025-01-01',
                  end: '2025-12-31',
                  filed: '2026-02-01',
                  form: '10-K',
                  accn: priorAccession,
                  fy: 2025,
                  fp: 'FY',
                },
                {
                  val: 26000000000,
                  start: '2025-12-01',
                  end: '2026-02-28',
                  filed: '2026-03-15',
                  form: '10-Q',
                  accn: sameDayBefore,
                },
                {
                  val: 27000000000,
                  start: '2025-12-01',
                  end: '2026-02-28',
                  filed: '2026-03-15',
                  form: '10-Q',
                  accn: sameDayAfter,
                },
                {
                  val: 28000000000,
                  start: '2026-01-01',
                  end: '2026-03-31',
                  filed: '2026-03-16',
                  form: '10-Q',
                  accn: futureAccession,
                },
                {
                  val: 90000000000,
                  start: '2025-01-01',
                  end: '2025-09-30',
                  filed: '2025-11-01',
                  form: '10-Q',
                  accn: priorAccession,
                },
              ],
            },
          },
          CashAndCashEquivalentsAtCarryingValue: {
            label: 'Cash and Cash Equivalents',
            units: {
              USD: [
                {
                  val: 65000000000,
                  end: '2025-12-31',
                  filed: '2026-02-01',
                  form: '10-K',
                  accn: priorAccession,
                },
              ],
            },
          },
          EntityCommonStockSharesOutstanding: {
            label: 'Entity Common Stock Shares Outstanding',
            units: {
              shares: [
                {
                  val: 15000000000,
                  end: '2025-12-31',
                  filed: '2026-02-01',
                  form: '10-K',
                  accn: priorAccession,
                },
              ],
            },
          },
        },
        'custom-taxonomy': {
          Revenue: { units: { USD: [{ val: 999, start: '2025-01-01', end: '2025-12-31', filed: '2026-02-01', form: '10-K', accn: priorAccession }] } },
        },
      },
    },
    submissions: {
      filings: {
        recent: {
          accessionNumber: [priorAccession, sameDayBefore, sameDayAfter, futureAccession],
          acceptanceDateTime: [
            '2026-02-01T10:00:00.000Z',
            '2026-03-15T16:30:00.000Z',
            '2026-03-15T18:00:00.000Z',
            '2026-03-16T13:00:00.000Z',
          ],
        },
      },
    },
  };
}

test('normalizes numeric standard us-gaap facts with accession-level point-in-time cutoffs', () => {
  const payload = buildPayload();
  const report = normalizeSecCompanyFacts({
    symbol: 'AAPL',
    cik,
    asOfMs,
    retrievedAtMs,
    companyFacts: payload.companyFacts,
    submissions: payload.submissions,
  });

  assert.equal(report.available, true);
  assert.equal(report.status, 'PARTIAL');
  assert.equal(report.symbol, 'AAPL');
  assert.equal(report.entityName, 'Apple Inc.');
  assert.equal(report.asOfTimestamp, asOfMs);
  assert.equal(report.facts.length, 3);

  const revenue = report.facts.find((fact) => fact.metric === 'revenue');
  assert.equal(revenue?.value, 26000000000);
  assert.equal(revenue?.accession, '0000320193-26-000102');
  assert.equal(revenue?.acceptedAt, '2026-03-15T16:30:00.000Z');
  assert.equal(revenue?.periodType, 'QUARTER');

  const cash = report.facts.find((fact) => fact.metric === 'cashAndCashEquivalents');
  assert.equal(cash?.value, 65000000000);
  assert.equal(cash?.periodType, 'INSTANT');

  const shares = report.facts.find((fact) => fact.metric === 'sharesOutstanding');
  assert.equal(shares?.unit, 'shares');
  assert.equal(shares?.value, 15000000000);

  assert.equal(report.facts.some((fact) => fact.accession === '0000320193-26-000103'), false);
  assert.equal(report.facts.some((fact) => fact.accession === '0000320193-26-000104'), false);
  assert.equal(report.facts.some((fact) => fact.value === 90000000000), false);
  assert.equal(report.facts.some((fact) => fact.taxonomy !== 'us-gaap'), false);
  assert.ok(report.missingMetrics.includes('grossProfit'));
  assert.ok(report.notes.some((note) => note.includes('Same-day filings')));
});

test('excludes same-day facts when acceptance timestamp is missing or after the cutoff', () => {
  const payload = buildPayload();
  const modified = structuredClone(payload.companyFacts) as any;
  modified.facts['us-gaap'].RevenueFromContractWithCustomerExcludingAssessedTax.units.USD = [
    {
      val: 26000000000,
      start: '2025-12-01',
      end: '2026-02-28',
      filed: '2026-03-15',
      form: '10-Q',
      accn: '0000320193-26-000102',
    },
  ];
  const noAcceptance = normalizeSecCompanyFacts({
    symbol: 'AAPL', cik, asOfMs, retrievedAtMs,
    companyFacts: modified,
    submissions: { filings: { recent: { accessionNumber: [], acceptanceDateTime: [] } } },
  });
  assert.equal(noAcceptance.facts.some((fact) => fact.metric === 'revenue'), false);
  assert.ok(noAcceptance.missingMetrics.includes('revenue'));

  const afterCutoff = normalizeSecCompanyFacts({
    symbol: 'AAPL', cik, asOfMs, retrievedAtMs,
    companyFacts: modified,
    submissions: {
      filings: {
        recent: {
          accessionNumber: ['0000320193-26-000102'],
          acceptanceDateTime: ['2026-03-15T18:00:00.000Z'],
        },
      },
    },
  });
  assert.equal(afterCutoff.facts.some((fact) => fact.metric === 'revenue'), false);
  assert.ok(afterCutoff.missingMetrics.includes('revenue'));
});

test('returns unavailable instead of substituting custom taxonomy or non-standard period facts', () => {
  const report = normalizeSecCompanyFacts({
    symbol: 'AAPL',
    cik,
    asOfMs,
    retrievedAtMs,
    companyFacts: {
      entityName: 'Apple Inc.',
      facts: {
        'custom-taxonomy': {
          Revenue: {
            units: {
              USD: [{
                val: 999,
                start: '2025-01-01',
                end: '2025-12-31',
                filed: '2026-02-01',
                form: '10-K',
                accn: '0000320193-26-000101',
              }],
            },
          },
        },
        'us-gaap': {
          RevenueFromContractWithCustomerExcludingAssessedTax: {
            units: {
              USD: [{
                val: 90000000000,
                start: '2025-01-01',
                end: '2025-09-30',
                filed: '2025-11-01',
                form: '10-Q',
                accn: '0000320193-26-000101',
              }],
            },
          },
        },
      },
    },
    submissions: {
      filings: {
        recent: {
          accessionNumber: ['0000320193-26-000101'],
          acceptanceDateTime: ['2025-11-01T10:00:00.000Z'],
        },
      },
    },
  });

  assert.equal(report.status, 'UNAVAILABLE');
  assert.equal(report.facts.length, 0);
  assert.deepEqual(report.missingMetrics, [...SEC_FUNDAMENTAL_METRICS]);
});

test('SEC fetcher sends a descriptive User-Agent and reuses cached companyfacts/submissions', async () => {
  const payload = buildPayload();
  const calls: string[] = [];
  const userAgents: string[] = [];
  const fetcher = createSecCompanyFactsFetcher({
    now: () => retrievedAtMs,
    fetchImpl: async (request, init) => {
      const url = String(request);
      calls.push(url);
      userAgents.push(new Headers(init?.headers).get('User-Agent') ?? '');
      const body = url.includes('/companyfacts/')
        ? payload.companyFacts
        : payload.submissions;
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });

  const first = await fetcher({ symbol: 'AAPL', cik, asOfMs });
  const second = await fetcher({ symbol: 'AAPL', cik, asOfMs: asOfMs - 1000 });

  assert.equal(first.available, true);
  assert.equal(second.available, true);
  assert.equal(calls.length, 2);
  assert.ok(calls.some((url) => url.includes('/api/xbrl/companyfacts/CIK0000320193.json')));
  assert.ok(calls.some((url) => url.includes('/submissions/CIK0000320193.json')));
  assert.ok(userAgents.every((agent) => agent.includes('TrullasTradingScanner/2.0')));
});

test('SEC fetcher handles unmapped CIK and upstream failures without inventing facts', async () => {
  let calls = 0;
  const fetcher = createSecCompanyFactsFetcher({
    now: () => retrievedAtMs,
    fetchImpl: async () => {
      calls++;
      return new Response('unavailable', { status: 503 });
    },
  });

  const unmapped = await fetcher({ symbol: 'ZZZZ', cik: null, asOfMs });
  assert.equal(unmapped.status, 'UNAVAILABLE');
  assert.equal(unmapped.errorCode, 'SEC_CIK_NOT_MAPPED');
  assert.equal(calls, 0);

  const unavailable = await fetcher({ symbol: 'AAPL', cik, asOfMs });
  assert.equal(unavailable.status, 'UNAVAILABLE');
  assert.equal(unavailable.errorCode, 'SEC_UPSTREAM_HTTP_503');
  assert.equal(unavailable.facts.length, 0);
  assert.equal(calls, 1);
});
