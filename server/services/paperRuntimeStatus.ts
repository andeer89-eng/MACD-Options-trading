export interface PaperRuntimeInput {
  brokerConfigured: boolean;
  brokerVerified: boolean;
  brokerMode: string;
  paperEndpoint: string;
  paperViolation: boolean;
  executionMasterEnabled: boolean;
  globalKillSwitchEnabled: boolean;
  ownerControl: {
    stockBotEnabled: boolean;
    optionBotEnabled: boolean;
    killSwitchEnabled: boolean;
    version: number;
  } | null;
}

export interface PaperRuntimeStatus {
  mode: 'PAPER';
  paperOnly: boolean;
  brokerConfigured: boolean;
  brokerVerified: boolean;
  executionMasterEnabled: boolean;
  globalKillSwitchEnabled: boolean;
  ownerControlAvailable: boolean;
  ownerStockBotArmed: boolean;
  ownerOptionBotArmed: boolean;
  ownerKillSwitchEnabled: boolean;
  stockOrderRoutingEnabled: boolean;
  optionOrderRoutingEnabled: boolean;
  status: 'PAPER_UNCONFIGURED' | 'PAPER_BROKER_UNVERIFIED' | 'PAPER_SAFETY_BLOCKED' | 'PAPER_MASTER_DISABLED' | 'PAPER_BOTS_DISARMED' | 'PAPER_READY';
  cycleScheduler: 'BROWSER_AUTOPILOT_REQUIRES_RESUME';
}

const REQUIRED_PAPER_ENDPOINT = 'https://paper-api.alpaca.markets';

export function evaluatePaperRuntimeStatus(input: PaperRuntimeInput): PaperRuntimeStatus {
  const paperOnly = input.brokerMode === 'PAPER' &&
    input.paperEndpoint.replace(/\/+$/, '') === REQUIRED_PAPER_ENDPOINT &&
    input.paperViolation === false;
  const owner = input.ownerControl;
  const ownerControlAvailable = Boolean(owner) && Number.isSafeInteger(owner?.version) &&
    Number(owner?.version) >= 0;
  const ownerStockBotArmed = ownerControlAvailable && owner?.stockBotEnabled === true;
  const ownerOptionBotArmed = ownerControlAvailable && owner?.optionBotEnabled === true;
  const ownerKillSwitchEnabled = owner?.killSwitchEnabled === true;
  const globalBlocked = input.globalKillSwitchEnabled;
  const sharedOrderGate = input.brokerConfigured && input.brokerVerified && paperOnly &&
    input.executionMasterEnabled && !globalBlocked &&
    ownerControlAvailable && !ownerKillSwitchEnabled;

  const stockOrderRoutingEnabled = sharedOrderGate && ownerStockBotArmed;
  const optionOrderRoutingEnabled = sharedOrderGate && ownerOptionBotArmed;

  const status: PaperRuntimeStatus['status'] = !paperOnly
    ? 'PAPER_SAFETY_BLOCKED'
    : !input.brokerConfigured
      ? 'PAPER_UNCONFIGURED'
      : !input.brokerVerified
        ? 'PAPER_BROKER_UNVERIFIED'
        : globalBlocked || ownerKillSwitchEnabled
        ? 'PAPER_SAFETY_BLOCKED'
        : !input.executionMasterEnabled
          ? 'PAPER_MASTER_DISABLED'
          : !stockOrderRoutingEnabled && !optionOrderRoutingEnabled
            ? 'PAPER_BOTS_DISARMED'
            : 'PAPER_READY';

  return {
    mode: 'PAPER',
    paperOnly,
    brokerConfigured: input.brokerConfigured,
    brokerVerified: input.brokerVerified,
    executionMasterEnabled: input.executionMasterEnabled,
    globalKillSwitchEnabled: globalBlocked,
    ownerControlAvailable,
    ownerStockBotArmed,
    ownerOptionBotArmed,
    ownerKillSwitchEnabled,
    stockOrderRoutingEnabled,
    optionOrderRoutingEnabled,
    status,
    cycleScheduler: 'BROWSER_AUTOPILOT_REQUIRES_RESUME',
  };
}
