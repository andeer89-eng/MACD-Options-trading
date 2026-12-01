export const SEC_COMPANY_FACTS_SCHEMA_VERSION = '1.0.0' as const;

export type SecFundamentalMetric =
  | 'revenue' | 'grossProfit' | 'operatingIncome' | 'netIncome'
  | 'operatingCashFlow' | 'capitalExpenditures' | 'cashAndCashEquivalents'
  | 'currentDebt' | 'longTermDebt' | 'sharesOutstanding';
export type SecFundamentalPeriodType = 'QUARTER' | 'ANNUAL' | 'INSTANT';

export interface SecFundamentalFact {
  metric: SecFundamentalMetric;
  value: number;
  unit: 'USD' | 'shares';
  periodStart?: string;
  periodEnd: string;
  periodType: SecFundamentalPeriodType;
  filingDate: string;
  acceptedAt?: string;
  form: string;
  accession: string;
  taxonomy: 'us-gaap';
  tag: string;
  frame?: string;
  decimals?: string | number;
  sourceUri: string;
}

export interface SecCompanyFactsReport {
  schemaVersion: typeof SEC_COMPANY_FACTS_SCHEMA_VERSION;
  symbol: string;
  cik: string | null;
  entityName: string;
  asOf: string;
  asOfTimestamp: number;
  retrievedAt: string;
  available: boolean;
  status: 'COMPLETE' | 'PARTIAL' | 'UNAVAILABLE';
  facts: SecFundamentalFact[];
  missingMetrics: SecFundamentalMetric[];
  latestAcceptedAt: string | null;
  notes: string[];
  errorCode?: string;
}

interface MetricDefinition {
  metric: SecFundamentalMetric;
  unit: 'USD' | 'shares';
  kind: 'DURATION' | 'INSTANT';
  tags: string[];
}

const METRIC_DEFINITIONS: MetricDefinition[] = [
  { metric: 'revenue', unit: 'USD', kind: 'DURATION', tags: [
    'RevenueFromContractWithCustomerExcludingAssessedTax', 'Revenues', 'SalesRevenueNet',
  ] },
  { metric: 'grossProfit', unit: 'USD', kind: 'DURATION', tags: ['GrossProfit'] },
  { metric: 'operatingIncome', unit: 'USD', kind: 'DURATION', tags: ['OperatingIncomeLoss'] },
  { metric: 'netIncome', unit: 'USD', kind: 'DURATION', tags: ['NetIncomeLoss'] },
  { metric: 'operatingCashFlow', unit: 'USD', kind: 'DURATION', tags: [
    'NetCashProvidedByUsedInOperatingActivities',
    'NetCashProvidedByUsedInOperatingActivitiesContinuingOperations',
  ] },
  { metric: 'capitalExpenditures', unit: 'USD', kind: 'DURATION', tags: [
    'PaymentsToAcquirePropertyPlantAndEquipment', 'PaymentsToAcquireProductiveAssets',
  ] },
  { metric: 'cashAndCashEquivalents', unit: 'USD', kind: 'INSTANT', tags: [
    'CashAndCashEquivalentsAtCarryingValue',
    'CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents',
  ] },
  { metric: 'currentDebt', unit: 'USD', kind: 'INSTANT', tags: [
    'LongTermDebtCurrent', 'ShortTermBorrowings',
  ] },
  { metric: 'longTermDebt', unit: 'USD', kind: 'INSTANT', tags: [
    'LongTermDebtNoncurrent', 'LongTermDebt', 'LongTermDebtAndFinanceLeaseObligations',
  ] },
  { metric: 'sharesOutstanding', unit: 'shares', kind: 'INSTANT', tags: [
    'EntityCommonStockSharesOutstanding',
  ] },
];

const ALLOWED_FORMS = new Set(['10-K', '10-Q', '10-K/A', '10-Q/A', '20-F', '40-F']);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const SEC_USER_AGENT = 'TrullasTradingScanner/2.0 (trader@trullas-scanner.com)';
const SEC_REQUEST_INTERVAL_MS = 125;

function validIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE.test(value)) return false;
  const parsed = Date.parse(value + 'T00:00:00.000Z');
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

function safeTimestamp(value: unknown): number | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function dayCount(start: string, end: string): number {
  return Math.round((Date.parse(end + 'T00:00:00.000Z') - Date.parse(start + 'T00:00:00.000Z')) / 86_400_000);
}

function acceptedAtByAccession(submissions: unknown): Map<string, string> {
  const result = new Map<string, string>();
  if (!submissions || typeof submissions !== 'object') return result;
  const recent = (submissions as Record<string, any>).filings?.recent;
  if (!recent || typeof recent !== 'object') return result;
  const accessions = Array.isArray(recent.accessionNumber) ? recent.accessionNumber : [];
  const acceptance = Array.isArray(recent.acceptanceDateTime) ? recent.acceptanceDateTime : [];
  for (let i = 0; i < Math.min(accessions.length, acceptance.length); i++) {
    const accession = typeof accessions[i] === 'string' ? accessions[i].trim() : '';
    const acceptedAt = typeof acceptance[i] === 'string' ? acceptance[i].trim() : '';
    const acceptedMs = safeTimestamp(acceptedAt);
    if (accession && acceptedMs !== null) result.set(accession, new Date(acceptedMs).toISOString());
  }
  return result;
}

function accessionUri(cik: string, accession: string): string {
  return 'https://www.sec.gov/Archives/edgar/data/' + Number(cik) + '/' + accession.replace(/-/g, '') + '/';
}

function unavailableReport(input: {
  symbol: string;
  cik: string | null;
  asOfMs: number;
  retrievedAtMs: number;
  errorCode?: string;
  notes?: string[];
}): SecCompanyFactsReport {
  return {
    schemaVersion: SEC_COMPANY_FACTS_SCHEMA_VERSION,
    symbol: input.symbol.trim().toUpperCase(),
    cik: input.cik,
    entityName: input.symbol.trim().toUpperCase(),
    asOf: new Date(input.asOfMs).toISOString(),
    asOfTimestamp: input.asOfMs,
    retrievedAt: new Date(input.retrievedAtMs).toISOString(),
    available: false,
    status: 'UNAVAILABLE',
    facts: [],
    missingMetrics: METRIC_DEFINITIONS.map((definition) => definition.metric),
    latestAcceptedAt: null,
    notes: input.notes ?? ['No point-in-time standard US-GAAP facts are available for this entity and cutoff.'],
    ...(input.errorCode ? { errorCode: input.errorCode } : {}),
  };
}

/**
 * Selects standard us-gaap facts that were public by the exact as-of cutoff.
 * Same-day facts are included only when the matching submissions record supplies
 * an acceptance timestamp at or before the cutoff. Later filings/restatements
 * are never backfilled into an earlier research snapshot.
 */
export function normalizeSecCompanyFacts(input: {
  symbol: string;
  cik: string;
  asOfMs: number;
  retrievedAtMs: number;
  companyFacts: unknown;
  submissions: unknown;
}): SecCompanyFactsReport {
  const symbol = input.symbol.trim().toUpperCase();
  const cik = input.cik.replace(/\D/g, '').padStart(10, '0');
  if (!/^[A-Z][A-Z0-9.\-]{0,9}$/.test(symbol) || !/^\d{10}$/.test(cik) ||
      !Number.isFinite(input.asOfMs) || !Number.isFinite(input.retrievedAtMs) || input.asOfMs <= 0) {
    throw new Error('SEC_COMPANY_FACTS_INVALID_REQUEST');
  }
  const payload = input.companyFacts && typeof input.companyFacts === 'object'
    ? input.companyFacts as Record<string, any>
    : null;
  const usGaap = payload?.facts?.['us-gaap'];
  if (!usGaap || typeof usGaap !== 'object' || Array.isArray(usGaap)) {
    return unavailableReport({
      symbol, cik, asOfMs: input.asOfMs, retrievedAtMs: input.retrievedAtMs,
      errorCode: 'SEC_US_GAAP_FACTS_UNAVAILABLE',
      notes: ['The SEC Company Facts response did not contain standard us-gaap concepts. Custom taxonomies are intentionally excluded.'],
    });
  }

  const asOfDate = new Date(input.asOfMs).toISOString().slice(0, 10);
  const acceptedMap = acceptedAtByAccession(input.submissions);
  const facts: SecFundamentalFact[] = [];
  const missingMetrics: SecFundamentalMetric[] = [];

  for (const definition of METRIC_DEFINITIONS) {
    const candidates: SecFundamentalFact[] = [];
    for (const tag of definition.tags) {
      const concept = usGaap[tag];
      const unitRows = concept?.units?.[definition.unit];
      if (!Array.isArray(unitRows)) continue;

      for (const raw of unitRows) {
        if (!raw || typeof raw !== 'object') continue;
        const row = raw as Record<string, unknown>;
        const value = typeof row.val === 'number' && Number.isFinite(row.val) ? row.val : NaN;
        const form = typeof row.form === 'string' ? row.form.trim() : '';
        const filingDate = typeof row.filed === 'string' ? row.filed : '';
        const periodEnd = typeof row.end === 'string' ? row.end : '';
        const accession = typeof row.accn === 'string' ? row.accn.trim() : '';
        if (!Number.isFinite(value) || !validIsoDate(filingDate) || !validIsoDate(periodEnd) ||
            !accession || !ALLOWED_FORMS.has(form)) continue;
        if (filingDate > asOfDate) continue;

        const acceptedAt = acceptedMap.get(accession);
        const acceptedMs = acceptedAt ? Date.parse(acceptedAt) : null;
        if (acceptedMs !== null && acceptedMs > input.asOfMs) continue;
        if (filingDate === asOfDate && (acceptedMs === null || acceptedMs > input.asOfMs)) continue;

        let periodType: SecFundamentalPeriodType;
        let periodStart: string | undefined;
        if (definition.kind === 'INSTANT') {
          if (typeof row.start === 'string') continue;
          periodType = 'INSTANT';
        } else {
          const start = typeof row.start === 'string' ? row.start : '';
          if (!validIsoDate(start)) continue;
          const days = dayCount(start, periodEnd);
          if (days >= 70 && days <= 105) periodType = 'QUARTER';
          else if (days >= 330 && days <= 400) periodType = 'ANNUAL';
          else continue;
          periodStart = start;
        }

        candidates.push({
          metric: definition.metric,
          value,
          unit: definition.unit,
          ...(periodStart ? { periodStart } : {}),
          periodEnd,
          periodType,
          filingDate,
          ...(acceptedAt ? { acceptedAt } : {}),
          form,
          accession,
          taxonomy: 'us-gaap',
          tag,
          ...(typeof row.frame === 'string' ? { frame: row.frame } : {}),
          ...(typeof row.decimals === 'string' || typeof row.decimals === 'number' ? { decimals: row.decimals } : {}),
          sourceUri: accessionUri(cik, accession),
        });
      }
    }

    candidates.sort((a, b) => {
      const aAccepted = a.acceptedAt ? Date.parse(a.acceptedAt) : Date.parse(a.filingDate + 'T23:59:59.999Z');
      const bAccepted = b.acceptedAt ? Date.parse(b.acceptedAt) : Date.parse(b.filingDate + 'T23:59:59.999Z');
      return bAccepted - aAccepted || b.periodEnd.localeCompare(a.periodEnd) ||
        definition.tags.indexOf(a.tag) - definition.tags.indexOf(b.tag);
    });
    const selected = candidates[0];
    if (selected) facts.push(selected);
    else missingMetrics.push(definition.metric);
  }

  const acceptedTimes = facts.map((fact) => fact.acceptedAt).filter((value): value is string => Boolean(value));
  const latestAcceptedAt = acceptedTimes.length ? acceptedTimes.sort().at(-1) ?? null : null;
  const entityName = typeof payload.entityName === 'string' && payload.entityName.trim()
    ? payload.entityName.trim()
    : symbol;
  const available = facts.length > 0;
  return {
    schemaVersion: SEC_COMPANY_FACTS_SCHEMA_VERSION,
    symbol,
    cik,
    entityName,
    asOf: new Date(input.asOfMs).toISOString(),
    asOfTimestamp: input.asOfMs,
    retrievedAt: new Date(input.retrievedAtMs).toISOString(),
    available,
    status: !available ? 'UNAVAILABLE' : missingMetrics.length === 0 ? 'COMPLETE' : 'PARTIAL',
    facts,
    missingMetrics,
    latestAcceptedAt,
    notes: [
      'Only standard us-gaap concepts are included; company-specific custom taxonomies are excluded for cross-company comparability.',
      'Duration facts are limited to standalone quarterly (70–105 day) or annual (330–400 day) periods; year-to-date facts are excluded.',
      'Same-day filings require an accession-matched SEC acceptance timestamp at or before the as-of cutoff.',
      'Later filings and amendments are excluded even when they restate an earlier reporting period.',
    ],
  };
}

export interface SecCompanyFactsFetcherOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  cacheTtlMs?: number;
  maxCacheEntries?: number;
}

export function createSecCompanyFactsFetcher(options: SecCompanyFactsFetcherOptions = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const cacheTtlMs = options.cacheTtlMs ?? 300_000;
  const maxCacheEntries = Math.max(1, Math.min(200, options.maxCacheEntries ?? 100));
  const cache = new Map<string, { fetchedAt: number; companyFacts: unknown; submissions: unknown }>();
  let requestQueue: Promise<void> = Promise.resolve();
  let lastRequestStartedAt = 0;

  async function secJson(url: string): Promise<unknown> {
    const run = requestQueue.then(async () => {
      const waitMs = Math.max(0, lastRequestStartedAt + SEC_REQUEST_INTERVAL_MS - Date.now());
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
      lastRequestStartedAt = Date.now();
      const response = await fetchImpl(url, {
        headers: { 'User-Agent': SEC_USER_AGENT, Accept: 'application/json' },
        signal: AbortSignal.timeout(8_000),
      });
      if (!response.ok) throw new Error('SEC_UPSTREAM_HTTP_' + response.status);
      return response.json() as Promise<unknown>;
    });
    requestQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  return async function fetchCompanyFacts(input: {
    symbol: string;
    cik: string | null;
    asOfMs: number;
  }): Promise<SecCompanyFactsReport> {
    const symbol = input.symbol.trim().toUpperCase();
    const asOfMs = Number.isFinite(input.asOfMs) && input.asOfMs > 0 ? input.asOfMs : now();
    const cik = typeof input.cik === 'string' ? input.cik.replace(/\D/g, '').padStart(10, '0') : null;
    const retrievedAtMs = now();
    if (!cik || !/^\d{10}$/.test(cik)) {
      return unavailableReport({
        symbol, cik: null, asOfMs, retrievedAtMs,
        errorCode: 'SEC_CIK_NOT_MAPPED',
        notes: ['No SEC CIK mapping is available for this symbol.'],
      });
    }

    try {
      let raw = cache.get(cik);
      if (!raw || retrievedAtMs - raw.fetchedAt > cacheTtlMs) {
        const [companyFacts, submissions] = await Promise.all([
          secJson('https://data.sec.gov/api/xbrl/companyfacts/CIK' + cik + '.json'),
          secJson('https://data.sec.gov/submissions/CIK' + cik + '.json'),
        ]);
        raw = { fetchedAt: now(), companyFacts, submissions };
        cache.delete(cik);
        cache.set(cik, raw);
        while (cache.size > maxCacheEntries) cache.delete(cache.keys().next().value as string);
      }
      return normalizeSecCompanyFacts({
        symbol, cik, asOfMs, retrievedAtMs: raw.fetchedAt,
        companyFacts: raw.companyFacts,
        submissions: raw.submissions,
      });
    } catch (error) {
      return unavailableReport({
        symbol, cik, asOfMs, retrievedAtMs,
        errorCode: error instanceof Error ? error.message.replace(/[^A-Z0-9_]/gi, '_').slice(0, 80) : 'SEC_UPSTREAM_UNAVAILABLE',
        notes: ['SEC Company Facts could not be retrieved. No numeric fundamentals were inferred or substituted.'],
      });
    }
  };
}

export const SEC_FUNDAMENTAL_METRICS = METRIC_DEFINITIONS.map((definition) => definition.metric);
