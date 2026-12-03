import type { OrderIntentSource } from './orderIntent.ts';

export type OrderSubmissionBlockCode = 'KILL_SWITCH';

export type OrderSubmissionGateDecision =
  | { allowed: true }
  | { allowed: false; code: OrderSubmissionBlockCode; reason: string };

/**
 * Server-side trading halt for every order source.
 *
 * The kill switch used to gate only the autonomous bot route, so a manual order
 * submitted through the shared route still reached the broker with the switch on.
 * This gate sits in front of every submission (manual, stock bot, option bot).
 *
 * Orders that reduce existing exposure are always allowed: halting a losing
 * position must never prevent the one action that lowers the risk, whether the
 * reduction is a partial sell, a closing buy, or a protective exit.
 */
export function evaluateOrderSubmissionGate(input: {
  source: OrderIntentSource;
  globalKillSwitch: boolean;
  ownerKillSwitch: boolean;
  /** True when the order only reduces an existing position. */
  isRiskReducing?: boolean;
}): OrderSubmissionGateDecision {
  if (input.isRiskReducing) return { allowed: true };
  if (!input.globalKillSwitch && !input.ownerKillSwitch) return { allowed: true };
  const scope = input.globalKillSwitch ? 'server' : 'account';
  return {
    allowed: false,
    code: 'KILL_SWITCH',
    reason:
      `Trading is halted by the ${scope} kill switch; the ${input.source} order was blocked. ` +
      'Position close and order cancel endpoints remain available.',
  };
}
