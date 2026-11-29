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
