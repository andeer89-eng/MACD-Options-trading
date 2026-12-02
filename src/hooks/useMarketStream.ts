import { useEffect, useState } from 'react';
import { createMarketStreamController } from '../utils/marketStream';

export interface MarketPulsePayload {
  type: 'connected' | 'pulse';
  serverTimeUtc: string;
  uptimeSeconds: number;
  usedRequests: number;
  cachedSymbolsCount: number;
  consecutiveSuccessfulScans: number;
  lastScanTimestampIso: string | null;
  status: 'OPTIMAL' | 'DEGRADED';
}

export function useMarketStream(enabled: boolean = true) {
  const [connected, setConnected] = useState(false);
  const [lastPulse, setLastPulse] = useState<MarketPulsePayload | null>(null);

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') {
      return;
    }

    // Reads the stream with `fetch` so a 429/503 is visible and `Retry-After` is honoured;
    // `EventSource` hides both and retries every ~3s, which burns the /api/stream budget.
    const controller = createMarketStreamController({
      url: '/api/stream',
      onMessage: (event) => {
        try {
          const parsed = JSON.parse(event.data) as MarketPulsePayload;
          setLastPulse(parsed);
          window.dispatchEvent(new CustomEvent('market-stream-pulse', { detail: parsed }));
        } catch {
          // Ignore malformed frame
        }
      },
      onConnectedChange: setConnected,
    });

    return () => {
      controller.dispose();
      setConnected(false);
    };
  }, [enabled]);

  return { connected, lastPulse };
}
