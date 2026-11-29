export interface OptionsTargetDeltaPolicy {
  configuredTargetDelta: number;
  calibratedMaxDelta: number | null;
  effectiveTargetDelta: number;
}

/**
 * The learned OPTION delta is a hard ceiling, never a replacement for the
 * user's configured target and never permission to take more delta risk.
 * Corrupt-but-present memory values fail conservatively to the minimum delta.
 */
export function resolveOptionsTargetDeltaPolicy(
  configuredTargetDelta: unknown,
  calibratedMaxDelta?: unknown,
): OptionsTargetDeltaPolicy {
  const configuredValue = Number(configuredTargetDelta);
  const configured = Number.isFinite(configuredValue)
    ? Math.max(0.08, Math.min(0.16, configuredValue))
    : 0.12;

  let calibrated: number | null = null;
  if (calibratedMaxDelta !== undefined && calibratedMaxDelta !== null) {
    const learnedValue = Number(calibratedMaxDelta);
    calibrated = Number.isFinite(learnedValue)
      ? Math.max(0.08, Math.min(0.16, learnedValue))
      : 0.08;
  }

  return {
    configuredTargetDelta: Number(configured.toFixed(4)),
    calibratedMaxDelta: calibrated === null ? null : Number(calibrated.toFixed(4)),
    effectiveTargetDelta: Number(Math.min(configured, calibrated ?? configured).toFixed(4)),
  };
}


export interface OptionsProfitTakePolicy {
  configuredProfitTakePercent: number;
  calibratedProfitTakePct: number | null;
  effectiveProfitTakePercent: number;
}

/**
 * The Active Memory calibrated profit target is an exit threshold ceiling: it can lock gains
 * earlier than the manual setting, but never delay a risk-reducing exit.
 */
export function resolveOptionsProfitTakePolicy(
  configuredProfitTakePercent: unknown,
  calibratedProfitTakePct?: unknown,
): OptionsProfitTakePolicy {
  const configuredValue = Number(configuredProfitTakePercent);
  const configured = Number.isFinite(configuredValue)
    ? Math.max(10, Math.min(95, configuredValue))
    : 75;

  let calibrated: number | null = null;
  if (calibratedProfitTakePct !== undefined && calibratedProfitTakePct !== null) {
    const learnedValue = Number(calibratedProfitTakePct);
    calibrated = Number.isFinite(learnedValue)
      ? Math.max(10, Math.min(95, learnedValue))
      : 10;
  }

  return {
    configuredProfitTakePercent: Number(configured.toFixed(2)),
    calibratedProfitTakePct: calibrated === null ? null : Number(calibrated.toFixed(2)),
    effectiveProfitTakePercent: Number(Math.min(configured, calibrated ?? configured).toFixed(2)),
  };
}
