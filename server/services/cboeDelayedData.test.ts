import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchCboeDelayedIndexQuote, type CboeFetch } from './cboeDelayedData.ts';

function response(payload: unknown, ok = true): Awaited<ReturnType<CboeFetch>> {
  return { ok, status: ok ? 200 : 503, json: async () => payload };
}

test('CBOE VIX adapter parses official delayed quote fields and preserves source timestamp', async () => {
  let requestedUrl = '';
  const quote = await fetchCboeDelayedIndexQuote('VIX', {
    now: () => Date.parse('2026-12-03T12:00:00.000Z'),
    fetchImpl: async (url) => {
      requestedUrl = url;
      return response({ data: {
        current_price: 18.42,
        change: 0.31,
        change_percent: 1.71,
        day_high: 18.9,
        day_low: 17.8,
        previous_close: 18.11,
        last_trade_time: '2026-12-03T11:59:00Z',
      } });
    },
  });
  assert.equal(requestedUrl, 'https://cdn.cboe.com/api/global/delayed_quotes/_VIX.json');
  assert.equal(quote?.price, 18.42);
  assert.equal(quote?.changePct, 1.71);
  assert.equal(quote?.previousClose, 18.11);
  assert.equal(quote?.sourceTimestamp, '2026-12-03T11:59:00.000Z');
  assert.equal(quote?.latencyClass, 'CBOE_PUBLIC_DELAYED');
  assert.equal(quote?.executionEligible, false);
});

test('CBOE delayed index adapter computes percent change only with a valid previous close', async () => {
  const quote = await fetchCboeDelayedIndexQuote('SKEW', {
    fetchImpl: async () => response({ data: { price: '125.5', change: '2.5', previous_close: '123' } }),
  });
  assert.equal(quote?.changePct, 2.5 / 123 * 100);
});

test('CBOE delayed index adapter fails closed on unknown schema, missing price and HTTP errors', async () => {
  for (const fetchImpl of [
    async () => response({ result: { price: 20 } }),
    async () => response({ data: { current_price: null } }),
    async () => response({ data: { current_price: 20 } }, false),
  ] as CboeFetch[]) {
    assert.equal(await fetchCboeDelayedIndexQuote('VIX', { fetchImpl }), null);
  }
});

test('CBOE index URL uses an allowlisted symbol, not caller-controlled path data', async () => {
  let url = '';
  await fetchCboeDelayedIndexQuote('VIX9D', {
    fetchImpl: async (requested) => { url = requested; return response({ data: { current_price: 12 } }); },
  });
  assert.equal(url, 'https://cdn.cboe.com/api/global/delayed_quotes/_VIX9D.json');
});
