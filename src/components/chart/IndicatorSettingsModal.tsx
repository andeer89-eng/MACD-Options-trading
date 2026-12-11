import React, { useEffect, useMemo, useState } from 'react';
import { RotateCcw, Search, SlidersHorizontal, X } from 'lucide-react';
import type { PineInputDefinition, PineInputValue } from '../../utils/pineInputSettings';

interface IndicatorSettingsModalProps {
  isOpen: boolean;
  indicatorId: string | null;
  indicatorName: string;
  inputs: PineInputDefinition[];
  values: Record<string, PineInputValue>;
  onChangeValue: (indicatorId: string, varName: string, value: PineInputValue) => void;
  onResetDefaults: (indicatorId: string) => void;
  onClose: () => void;
}

export const IndicatorSettingsModal: React.FC<IndicatorSettingsModalProps> = ({
  isOpen,
  indicatorId,
  indicatorName,
  inputs,
  values,
  onChangeValue,
  onResetDefaults,
  onClose,
}) => {
  const [search, setSearch] = useState('');
  const [filterKind, setFilterKind] = useState<'all' | 'toggles' | 'params'>('all');

  useEffect(() => {
    if (!isOpen) return;
    setSearch('');
    setFilterKind('all');
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  const modifiedCount = useMemo(() => {
    return inputs.reduce((acc, inp) => {
      const cur = Object.prototype.hasOwnProperty.call(values, inp.varName)
        ? values[inp.varName]
        : inp.defaultValue;
      return cur !== inp.defaultValue ? acc + 1 : acc;
    }, 0);
  }, [inputs, values]);

  const groupedInputs = useMemo(() => {
    const q = search.trim().toLowerCase();
    const groups: Array<{ group: string; items: PineInputDefinition[] }> = [];
    const byGroup = new Map<string, PineInputDefinition[]>();

    for (const inp of inputs) {
      if (filterKind === 'toggles' && inp.type !== 'bool') continue;
      if (filterKind === 'params' && inp.type === 'bool') continue;
      if (
        q &&
        !inp.title.toLowerCase().includes(q) &&
        !inp.group.toLowerCase().includes(q) &&
        !inp.varName.toLowerCase().includes(q) &&
        !(inp.tooltip || '').toLowerCase().includes(q)
      ) {
        continue;
      }
      let arr = byGroup.get(inp.group);
      if (!arr) {
        arr = [];
        byGroup.set(inp.group, arr);
        groups.push({ group: inp.group, items: arr });
      }
      arr.push(inp);
    }

    return groups;
  }, [inputs, search, filterKind]);

  if (!isOpen || !indicatorId) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      data-testid="indicator-settings-modal"
      onClick={onClose}
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="bg-zinc-900 border border-zinc-700/80 rounded-2xl w-full max-w-2xl max-h-[86vh] flex flex-col shadow-2xl overflow-hidden"
      >
        {/* Header */}
        <div className="px-4 py-3 border-b border-zinc-800 flex items-center justify-between gap-3 bg-zinc-950/80">
          <div className="flex items-center gap-2.5 min-w-0">
            <SlidersHorizontal className="w-4 h-4 text-sky-400 shrink-0" />
            <div className="min-w-0">
              <h3 className="font-bold text-white text-sm truncate">
                {indicatorName} &mdash; Settings
              </h3>
              <p className="text-[11px] text-zinc-400 font-mono">
                {inputs.length} inputs &bull;{' '}
                <span className={modifiedCount > 0 ? 'text-sky-400 font-semibold' : ''}>
                  {modifiedCount} modified
                </span>
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              data-testid="indicator-settings-reset-btn"
              disabled={modifiedCount === 0}
              onClick={() => onResetDefaults(indicatorId)}
              className="flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold bg-zinc-900 border border-zinc-700 text-zinc-300 hover:text-white hover:border-zinc-500 disabled:opacity-40 disabled:cursor-not-allowed transition"
              title="Reset all inputs to script defaults"
            >
              <RotateCcw className="w-3 h-3" />
              <span>Defaults</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close Indicator Settings"
              className="p-1.5 text-zinc-400 hover:text-white rounded-lg hover:bg-zinc-800 transition"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Search & Quick Filter Bar */}
        <div className="px-4 py-2.5 border-b border-zinc-800 bg-zinc-950/45 flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-2.5" />
            <input
              type="text"
              data-testid="indicator-settings-search"
              placeholder="Search visual toggles or parameters..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full bg-zinc-900 border border-zinc-700/80 rounded-lg pl-8 pr-3 py-1.5 text-xs text-white placeholder-zinc-500 focus:outline-none focus:border-sky-500"
            />
          </div>

          <div className="flex items-center bg-zinc-950 p-0.5 rounded-lg border border-zinc-800 text-[11px] font-mono">
            {(
              [
                ['all', 'All'],
                ['toggles', 'Visual Toggles'],
                ['params', 'Parameters'],
              ] as const
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                onClick={() => setFilterKind(k)}
                className={`px-2 py-1 rounded font-semibold transition ${
                  filterKind === k
                    ? 'bg-sky-500/20 text-sky-300 border border-sky-500/40'
                    : 'text-zinc-400 hover:text-white border border-transparent'
                }`}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>

        {/* Grouped Inputs List */}
        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {groupedInputs.map(({ group, items }) => (
            <section
              key={group}
              className="rounded-xl border border-zinc-800/90 bg-zinc-950/60 overflow-hidden"
            >
              <div className="px-3 py-2 bg-zinc-900/90 border-b border-zinc-800/90 flex items-center justify-between">
                <span className="text-[11px] font-bold uppercase tracking-wider text-sky-300">
                  {group}
                </span>
                <span className="text-[10px] font-mono text-zinc-500">
                  {items.length} option{items.length === 1 ? '' : 's'}
                </span>
              </div>

              <div className="divide-y divide-zinc-800/60">
                {items.map((inp) => {
                  const rawVal = Object.prototype.hasOwnProperty.call(values, inp.varName)
                    ? values[inp.varName]
                    : inp.defaultValue;
                  const isModified = rawVal !== inp.defaultValue;

                  if (inp.type === 'bool') {
                    const checked = Boolean(rawVal);
                    return (
                      <label
                        key={inp.id}
                        data-testid={`setting-row-${inp.varName}`}
                        className="flex items-start justify-between gap-4 px-3 py-2.5 hover:bg-zinc-900/50 cursor-pointer transition"
                      >
                        <div className="space-y-0.5 min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-medium text-zinc-100">
                              {inp.title}
                            </span>
                            {isModified && (
                              <span className="px-1.5 py-[1px] rounded bg-sky-500/20 text-sky-300 border border-sky-500/30 text-[9px] font-mono">
                                modified
                              </span>
                            )}
                          </div>
                          {inp.tooltip && (
                            <p className="text-[11px] text-zinc-500 leading-snug">
                              {inp.tooltip}
                            </p>
                          )}
                        </div>

                        <div className="flex items-center gap-2 shrink-0 pt-0.5">
                          <input
                            type="checkbox"
                            data-testid={`setting-input-${inp.varName}`}
                            checked={checked}
                            onChange={(e) =>
                              onChangeValue(indicatorId, inp.varName, e.target.checked)
                            }
                            className="w-4 h-4 rounded border-zinc-600 bg-zinc-900 accent-emerald-500 cursor-pointer"
                          />
                        </div>
                      </label>
                    );
                  }

                  if (inp.type === 'string') {
                    return (
                      <div
                        key={inp.id}
                        data-testid={`setting-row-${inp.varName}`}
                        className="flex items-center justify-between gap-4 px-3 py-2.5 hover:bg-zinc-900/40 transition"
                      >
                        <div className="space-y-0.5 min-w-0">
                          <span className="text-xs font-medium text-zinc-100 block">
                            {inp.title}
                          </span>
                          {inp.tooltip && (
                            <p className="text-[11px] text-zinc-500 leading-snug">
                              {inp.tooltip}
                            </p>
                          )}
                        </div>
                        {inp.options && inp.options.length > 0 ? (
                          <select
                            data-testid={`setting-input-${inp.varName}`}
                            value={String(rawVal)}
                            onChange={(e) =>
                              onChangeValue(indicatorId, inp.varName, e.target.value)
                            }
                            className="bg-zinc-900 border border-zinc-700 rounded-md px-2 py-1 text-xs text-white font-mono focus:outline-none focus:border-sky-500"
                          >
                            {inp.options.map((opt) => (
                              <option key={opt} value={opt}>
                                {opt}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <input
                            type="text"
                            data-testid={`setting-input-${inp.varName}`}
                            value={String(rawVal)}
                            onChange={(e) =>
                              onChangeValue(indicatorId, inp.varName, e.target.value)
                            }
                            className="w-36 bg-zinc-900 border border-zinc-700 rounded-md px-2 py-1 text-xs text-white font-mono focus:outline-none focus:border-sky-500"
                          />
                        )}
                      </div>
                    );
                  }

                  // Numeric: int / float
                  const numVal = Number(rawVal);
                  const stepVal = inp.step ?? (inp.type === 'int' ? 1 : 0.1);
                  return (
                    <div
                      key={inp.id}
                      data-testid={`setting-row-${inp.varName}`}
                      className="flex items-center justify-between gap-4 px-3 py-2.5 hover:bg-zinc-900/40 transition"
                    >
                      <div className="space-y-0.5 min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-medium text-zinc-100">
                            {inp.title}
                          </span>
                          {isModified && (
                            <span className="px-1.5 py-[1px] rounded bg-sky-500/20 text-sky-300 border border-sky-500/30 text-[9px] font-mono">
                              default {String(inp.defaultValue)}
                            </span>
                          )}
                        </div>
                        {inp.tooltip && (
                          <p className="text-[11px] text-zinc-500 leading-snug">
                            {inp.tooltip}
                          </p>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <input
                          type="number"
                          data-testid={`setting-input-${inp.varName}`}
                          value={Number.isFinite(numVal) ? numVal : ''}
                          min={inp.minval}
                          max={inp.maxval}
                          step={stepVal}
                          onChange={(e) => {
                            const parsed = Number(e.target.value);
                            if (!Number.isFinite(parsed)) return;
                            const bounded =
                              inp.minval !== undefined && parsed < inp.minval
                                ? inp.minval
                                : inp.maxval !== undefined && parsed > inp.maxval
                                  ? inp.maxval
                                  : parsed;
                            onChangeValue(
                              indicatorId,
                              inp.varName,
                              inp.type === 'int' ? Math.round(bounded) : bounded
                            );
                          }}
                          className="w-24 bg-zinc-900 border border-zinc-700 rounded-md px-2 py-1 text-xs text-right text-white font-mono tabular-nums focus:outline-none focus:border-sky-500"
                        />
                        {isModified && (
                          <button
                            type="button"
                            onClick={() =>
                              onChangeValue(indicatorId, inp.varName, inp.defaultValue)
                            }
                            className="p-1 text-zinc-500 hover:text-sky-300 rounded hover:bg-zinc-800 transition"
                            title={`Reset to ${String(inp.defaultValue)}`}
                          >
                            <RotateCcw className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          ))}

          {groupedInputs.length === 0 && (
            <div className="py-10 text-center text-xs text-zinc-500 font-mono">
              No inputs match "{search}"
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-4 py-2.5 border-t border-zinc-800 bg-zinc-950 flex items-center justify-between text-xs">
          <span className="text-[11px] text-zinc-400">
            Changes apply live directly onto the chart.
          </span>
          <button
            type="button"
            data-testid="indicator-settings-done-btn"
            onClick={onClose}
            className="px-4 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg font-bold transition"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
