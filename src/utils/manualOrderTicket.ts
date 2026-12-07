import type { AlpacaOrderInput } from '../hooks/useAlpacaPaper.ts';

export type ManualOrderAssetType = 'STOCK' | 'OPTION';
export type ManualOrderType = 'market' | 'limit' | 'stop' | 'stop_limit';
export type ManualOrderTimeInForce = 'day' | 'gtc';

export interface ManualOrderTicketInput {
  assetType: ManualOrderAssetType;
  symbol: string;
  side: 'buy' | 'sell';
  qty: number | string;
  orderType: ManualOrderType;
  timeInForce: ManualOrderTimeInForce;
  limitPrice?: number | string | null;
  stopPrice?: number | string | null;
  referencePrice?: number | null;
  accountEquity?: number | null;
  nonce?: string;
}

export interface ManualOrderValidationResult {
  ok: boolean;
  error?: string;
  normalizedSymbol: string;
  isOption: boolean;
  optionType: 'CALL' | 'PUT' | null;
  strikePrice: number | null;
  estimatedNotionalUsd: number | null;
  estimatedCollateralUsd: number | null;
  equityRiskPct: number | null;
  payload?: AlpacaOrderInput;
}

const EQUITY_SYMBOL_RE = /^[A-Z][A-Z0-9.-]{0,9}$/;
const OCC_OPTION_RE = /^([A-Z]{1,6})(\d{6})([CP])(\d{8})$/;

export function parseManualOccContract(symbol: string): {
  underlying: string;
  expirationRaw: string;
  optionType: 'CALL' | 'PUT';
  strikePrice: number;
} | null {
  const match = symbol.trim().toUpperCase().match(OCC_OPTION_RE);
  if (!match) return null;
  return {
    underlying: match[1],
    expirationRaw: match[2],
    optionType: match[3] === 'C' ? 'CALL' : 'PUT',
    strikePrice: Number(match[4]) / 1000,
  };
}

export function generateOrderNonce(): string {
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * Determines whether the client should rotate `nonce` (generating a fresh `client_order_id`)
 * after an order submission attempt.
 * - Always rotates on success (`ok: true`) so the next click is a brand-new order.
 * - Rotates on definitive 4xx rejections (400/401/403/404/409/422/423) and intent state conflicts,
 *   because a `REJECTED` client_order_id is terminal on the execution ledger (`REJECTED -> CREATED` is forbidden).
 * - Keeps the same `nonce` ONLY for ambiguous 5xx/network failures (`status === 0 || status >= 500`)
 *   so safe idempotent replay works against uncertain broker outcomes.
 */
export function shouldRotateNonceAfterOrderAttempt(result: {
  ok?: boolean;
  status?: number;
  code?: string;
  error?: string;
}): boolean {
  if (result.ok) return true;
  if (result.code === 'ORDER_INTENT_STATE_CONFLICT') return true;
  const err = String(result.error || '');
  if (/invalid order intent transition|rejected|validation|insufficient|forbidden|blocked|not armed/i.test(err)) {
    return true;
  }
  const status = typeof result.status === 'number' ? result.status : 0;
  if (status >= 400 && status < 500) {
    return true;
  }
  return false;
}

export function buildManualClientOrderId(symbol: string, side: 'buy' | 'sell', nonce?: string): string {
  const cleanSym = symbol.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 18) || 'ORD';
  const rawSuffix = nonce
    ? nonce.replace(/[^A-Za-z0-9_-]/g, '')
    : generateOrderNonce();
  const raw = `manual_${side}_${cleanSym}_${rawSuffix}`;
  return raw.slice(0, 48);
}

export function validateManualOrderTicket(input: ManualOrderTicketInput): ManualOrderValidationResult {
  const normalizedSymbol = String(input.symbol || '').trim().toUpperCase();
  const parsedOption = parseManualOccContract(normalizedSymbol);
  const isOption = input.assetType === 'OPTION' || parsedOption !== null;
  const optionType = parsedOption?.optionType ?? null;
  const strikePrice = parsedOption?.strikePrice ?? null;

  const baseFail = (error: string): ManualOrderValidationResult => ({
    ok: false,
    error,
    normalizedSymbol,
    isOption,
    optionType,
    strikePrice,
    estimatedNotionalUsd: null,
    estimatedCollateralUsd: null,
    equityRiskPct: null,
  });

  if (!normalizedSymbol) {
    return baseFail(
      input.assetType === 'OPTION'
        ? 'Select an OCC option contract from the chain or enter a valid OCC symbol (e.g. SPY261218C00600000).'
        : 'Enter a valid US equity/ETF ticker symbol (e.g. SPY, AAPL, NVDA).',
    );
  }

  if (input.assetType === 'OPTION') {
    if (!parsedOption) {
      return baseFail(`"${normalizedSymbol}" is not a valid OCC option contract symbol (expected e.g. SPY261218P00550000).`);
    }
  } else {
    if (parsedOption) {
      return baseFail('Switch to Option mode to place orders for an OCC option contract.');
    }
    if (!EQUITY_SYMBOL_RE.test(normalizedSymbol)) {
      return baseFail(`"${normalizedSymbol}" is not a valid US equity ticker symbol.`);
    }
  }

  if (input.side !== 'buy' && input.side !== 'sell') {
    return baseFail('Order side must be BUY or SELL.');
  }

  // Matches broker & risk engine policy: naked short calls are blocked while Long Calls/Puts and Short Puts are allowed.
  if (isOption && parsedOption?.optionType === 'CALL' && input.side === 'sell') {
    return baseFail(
      'Short Call SELL orders are blocked on Alpaca Paper until covered-call risk is modeled. You can BUY Calls/Puts or SELL Cash-Secured Puts.',
    );
  }

  const qty = Number(input.qty);
  if (!Number.isFinite(qty) || qty <= 0) {
    return baseFail('Quantity must be greater than 0.');
  }
  if (isOption && !Number.isInteger(qty)) {
    return baseFail('Option orders require a whole integer number of contracts.');
  }

  const orderType = input.orderType;
  if (!['market', 'limit', 'stop', 'stop_limit'].includes(orderType)) {
    return baseFail(`Unsupported order type "${orderType}".`);
  }

  const effectiveTif: ManualOrderTimeInForce = isOption ? 'day' : input.timeInForce;
  if (isOption && input.timeInForce !== 'day') {
    return baseFail('Alpaca Paper option orders require Time-in-Force = DAY.');
  }

  const parsedLimit = input.limitPrice !== null && input.limitPrice !== undefined && input.limitPrice !== ''
    ? Number(input.limitPrice)
    : null;
  const parsedStop = input.stopPrice !== null && input.stopPrice !== undefined && input.stopPrice !== ''
    ? Number(input.stopPrice)
    : null;

  if ((orderType === 'limit' || orderType === 'stop_limit') && (parsedLimit === null || !Number.isFinite(parsedLimit) || parsedLimit <= 0)) {
    return baseFail('Limit and Stop-Limit orders require a positive Limit Price.');
  }
  if ((orderType === 'stop' || orderType === 'stop_limit') && (parsedStop === null || !Number.isFinite(parsedStop) || parsedStop <= 0)) {
    return baseFail('Stop and Stop-Limit orders require a positive Stop Price.');
  }

  const effectivePrice =
    parsedLimit && parsedLimit > 0
      ? parsedLimit
      : parsedStop && parsedStop > 0
      ? parsedStop
      : input.referencePrice && Number.isFinite(input.referencePrice) && input.referencePrice > 0
      ? Number(input.referencePrice)
      : null;

  const estimatedNotionalUsd = effectivePrice !== null
    ? Number((effectivePrice * qty * (isOption ? 100 : 1)).toFixed(2))
    : null;

  const estimatedCollateralUsd = isOption && parsedOption?.optionType === 'PUT' && input.side === 'sell' && strikePrice !== null
    ? Number((strikePrice * 100 * qty).toFixed(2))
    : estimatedNotionalUsd;

  const accountEquity = input.accountEquity && Number.isFinite(input.accountEquity) && input.accountEquity > 0
    ? input.accountEquity
    : null;

  const riskDenominatorUsd = isOption && parsedOption?.optionType === 'PUT' && input.side === 'sell' && estimatedCollateralUsd !== null
    ? Math.max(0, estimatedCollateralUsd - (estimatedNotionalUsd ?? 0))
    : estimatedNotionalUsd;

  const equityRiskPct = accountEquity !== null && riskDenominatorUsd !== null
    ? Number(((riskDenominatorUsd / accountEquity) * 100).toFixed(2))
    : null;

  const payload: AlpacaOrderInput = {
    symbol: normalizedSymbol,
    side: input.side,
    qty,
    type: orderType,
    time_in_force: effectiveTif,
    ...(orderType === 'limit' || orderType === 'stop_limit' ? { limit_price: Number(parsedLimit!.toFixed(2)) } : {}),
    ...(orderType === 'stop' || orderType === 'stop_limit' ? { stop_price: Number(parsedStop!.toFixed(2)) } : {}),
    client_order_id: buildManualClientOrderId(normalizedSymbol, input.side, input.nonce),
  };

  return {
    ok: true,
    normalizedSymbol,
    isOption,
    optionType,
    strikePrice,
    estimatedNotionalUsd,
    estimatedCollateralUsd,
    equityRiskPct,
    payload,
  };
}
