import React, { useEffect, useRef, useState } from 'react';
import type { IChartApi, ISeriesApi } from 'lightweight-charts';
import type {
  PineExecutionResult,
  PineTableObject,
} from '../utils/pineScriptExecutor';
import {
  createChartCoordBridge,
  createPillCollisionPlacer,
  drawOverlayPill,
  estimateOverlayPillSize,
  filterSignalItemsByDensity,
  getAllPaneBounds,
  getPrimaryPaneBounds,
  syncCanvasToContainer,
  type ChartDensityMode,
  type OverlayRect,
} from '../utils/chartOverlayPrimitives';

interface PineScriptOverlayProps {
  chart: IChartApi | null;
  mainSeries: ISeriesApi<any> | null;
  containerRef: React.RefObject<HTMLDivElement | null>;
  results: PineExecutionResult[];
  subPaneSeriesMap?: Record<string, ISeriesApi<any>>;
  subPaneIndex?: number | null;
  density?: ChartDensityMode;
  showFloatingHud?: boolean;
  reservedRects?: OverlayRect[];
}

function isStripPlot(plot: { name: string; histbase?: number }): boolean {
  return (
    /^\d+(?:D|W|M)\s+strip$/i.test(plot.name.trim()) ||
    (plot.histbase !== undefined && plot.histbase <= -100)
  );
}

function drawPolygonFillSegment(
  ctx: CanvasRenderingContext2D,
  pts: Array<{ x: number; y1: number; y2: number }>,
  fillColor: string
) {
  if (pts.length < 2) return;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y1);
  for (let i = 1; i < pts.length; i++) {
    ctx.lineTo(pts[i].x, pts[i].y1);
  }
  for (let i = pts.length - 1; i >= 0; i--) {
    ctx.lineTo(pts[i].x, pts[i].y2);
  }
  ctx.closePath();
  ctx.fillStyle = fillColor;
  ctx.fill();
  ctx.restore();
}

function getSubPaneRect(
  chart: IChartApi,
  totalWidth: number,
  totalHeight: number,
  primaryPlotWidth: number,
  primaryPaneHeight: number,
  subPaneIndex?: number | null
): { top: number; height: number; width: number } | null {
  const allPanes = getAllPaneBounds(chart, totalWidth, totalHeight);
  const target =
    subPaneIndex !== null && subPaneIndex !== undefined
      ? allPanes.find((p) => p.index === subPaneIndex)
      : allPanes.length > 1
        ? allPanes[allPanes.length - 1]
        : undefined;

  if (target && target.index > 0 && target.height > 20) {
    return { top: target.top, height: target.height, width: target.width };
  }

  const remaining = totalHeight - primaryPaneHeight;
  if (remaining > 60) {
    const estH = Math.max(48, remaining - 28);
    return {
      top: primaryPaneHeight + 2,
      height: estH,
      width: primaryPlotWidth || Math.max(100, totalWidth - 60),
    };
  }
  return null;
}

const CORE_DASHBOARD_ROW_MATCHER =
  /^(trend|st support|st resistance|rsi|volume|st flow|1w \/ 1m flow|last signal|ema 20|ema 50|ema 200|sma 200)$/i;

export const PineScriptOverlay: React.FC<PineScriptOverlayProps> = ({
  chart,
  mainSeries,
  containerRef,
  results,
  subPaneSeriesMap = {},
  subPaneIndex = null,
  density = 'standard',
  showFloatingHud = true,
  reservedRects = [],
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [expandedTables, setExpandedTables] = useState<Record<string, boolean>>({});
  const [paneBox, setPaneBox] = useState<{
    rightOffset: number;
    paneHeight: number;
    paneBottomOffset: number;
    plotWidth: number;
    subPaneTop: number | null;
    subPaneHeight: number | null;
  }>({
    rightOffset: 68,
    paneHeight: 380,
    paneBottomOffset: 190,
    plotWidth: 740,
    subPaneTop: null,
    subPaneHeight: null,
  });

  const activeResults = results.filter((r) => r.ok);
  const overlayResults = activeResults.filter((r) => r.overlay);
  const subPaneResults = activeResults.filter((r) => !r.overlay);

  const allOverlayTables: Array<{ key: string; table: PineTableObject; title: string }> = [];
  for (const res of overlayResults) {
    res.tables.forEach((tb, idx) => {
      allOverlayTables.push({
        key: `${res.indicatorId}-tbl-${idx}`,
        table: tb,
        title: res.name,
      });
    });
  }

  const allSubPaneTables: Array<{ key: string; table: PineTableObject; title: string }> = [];
  for (const res of subPaneResults) {
    res.tables.forEach((tb, idx) => {
      allSubPaneTables.push({
        key: `${res.indicatorId}-subtbl-${idx}`,
        table: tb,
        title: res.name,
      });
    });
  }

  const hasSubPaneLegendStrip =
    showFloatingHud &&
    allSubPaneTables.some(
      (t) => t.table.cells.length === 1 && (t.table.cells[0]?.length ?? 0) >= 3
    );

  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container || !chart || !mainSeries) {
      return;
    }

    let rafId = 0;

    const renderOverlay = (frameTs: number = performance.now()) => {
      if (!canvasRef.current || !containerRef.current || !chart || !mainSeries) return;

      const synced = syncCanvasToContainer(canvasRef.current, containerRef.current);
      if (!synced) return;
      const { width, height: totalHeight, ctx } = synced;
      const { plotWidth, paneHeight } = getPrimaryPaneBounds(chart, width, totalHeight, 0.62);
      const subPaneRect =
        subPaneResults.length > 0
          ? getSubPaneRect(chart, width, totalHeight, plotWidth, paneHeight, subPaneIndex)
          : null;

      const nextRightOffset = Math.max(58, Math.round(width - plotWidth + 8));
      const nextPaneBottomOffset = Math.max(8, Math.round(totalHeight - paneHeight + 6));
      const nextSubTop = subPaneRect ? subPaneRect.top : null;
      const nextSubHeight = subPaneRect ? subPaneRect.height : null;

      setPaneBox((prev) =>
        prev.rightOffset !== nextRightOffset ||
        prev.paneHeight !== paneHeight ||
        prev.paneBottomOffset !== nextPaneBottomOffset ||
        prev.plotWidth !== plotWidth ||
        prev.subPaneTop !== nextSubTop ||
        prev.subPaneHeight !== nextSubHeight
          ? {
              rightOffset: nextRightOffset,
              paneHeight,
              paneBottomOffset: nextPaneBottomOffset,
              plotWidth,
              subPaneTop: nextSubTop,
              subPaneHeight: nextSubHeight,
            }
          : prev
      );

      if (activeResults.length === 0) return;

      const { timeToX, priceToY } = createChartCoordBridge(chart, mainSeries);

      // Compute shared candle spacing & last anchor coordinate for future bar_index + N projection
      let barWidth = 8;
      let lastBarX: number | null = null;
      let lastBarTimeSec: number | null = null;
      let barStepSec = 86_400;

      for (const r of activeResults) {
        const refPts = r.plots[0]?.points;
        if (refPts && refPts.length >= 2) {
          const tPrev = refPts[refPts.length - 2].time;
          const tLast = refPts[refPts.length - 1].time;
          const x1 = timeToX(tPrev);
          const x2 = timeToX(tLast);
          if (x1 !== null && x2 !== null && Math.abs(x2 - x1) > 0.5) {
            barWidth = Math.max(3, Math.min(28, Math.abs(x2 - x1)));
          }
          if (x2 !== null) lastBarX = x2;
          lastBarTimeSec = r.lastCandleTimeSec ?? tLast;
          barStepSec = r.barStepSec ?? Math.max(60, tLast - tPrev);
          if (lastBarX !== null) break;
        }
      }

      const resolveTimeToX = (
        timeSec: number,
        resLastTimeSec?: number,
        resBarStepSec?: number
      ): number | null => {
        const direct = timeToX(timeSec);
        if (direct !== null) return direct;
        const refLastTime = resLastTimeSec ?? lastBarTimeSec;
        const refStep = resBarStepSec ?? barStepSec;
        if (refLastTime !== null && timeSec > refLastTime && refStep > 0) {
          const anchorX = timeToX(refLastTime) ?? lastBarX;
          if (anchorX !== null) {
            const barsAhead = (timeSec - refLastTime) / refStep;
            return anchorX + barsAhead * barWidth;
          }
        }
        return null;
      };

      // =========================================================================
      // PART A: PRIMARY PANE (PANE 0) OVERLAYS
      // =========================================================================
      if (overlayResults.length > 0) {
        const hudRects: OverlayRect[] = [...reservedRects];
        if (showFloatingHud) {
          const hasTopRightTable = allOverlayTables.some((item) => {
            const isStrip =
              item.table.cells.length === 1 && (item.table.cells[0]?.length ?? 0) >= 3;
            const pos = item.table.position.toLowerCase();
            return !isStrip && !pos.includes('left') && !pos.includes('bottom');
          });
          if (hasTopRightTable && plotWidth > 320) {
            hudRects.push({
              leftX: Math.max(0, plotWidth - 236),
              topY: 4,
              width: 234,
              height: Math.min(240, Math.round(paneHeight * 0.56)),
            });
          }
        }
        const placer = createPillCollisionPlacer({
          plotWidth,
          paneHeight,
          topMargin: 8,
          bottomMargin: 10,
          padding: 4,
          reservedRects: hudRects,
          sharedFrame: { keyObject: chart, frameKey: Math.round(frameTs) },
        });

        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, plotWidth, paneHeight);
        ctx.clip();

        for (const res of overlayResults) {
          // 1. Background Bands (bgcolor)
          if (res.bgBands.length > 0) {
            for (const bg of res.bgBands) {
              const x = timeToX(bg.time);
              if (x === null || x < -barWidth || x > plotWidth + barWidth) continue;
              ctx.fillStyle = bg.color;
              ctx.fillRect(x - barWidth / 2, 0, barWidth, paneHeight);
            }
          }

          // 2. Fill Bands (fill(p1, p2, color))
          for (const fill of res.fills) {
            let segColor = '';
            let segPts: Array<{ x: number; y1: number; y2: number }> = [];
            for (const pt of fill.points) {
              const x = timeToX(pt.time);
              const y1 = priceToY(pt.y1);
              const y2 = priceToY(pt.y2);
              if (x === null || y1 === null || y2 === null) continue;
              if (segPts.length > 0 && pt.color !== segColor) {
                drawPolygonFillSegment(ctx, segPts, segColor);
                segPts = [segPts[segPts.length - 1]];
              }
              segColor = pt.color;
              segPts.push({ x, y1, y2 });
            }
            if (segPts.length >= 2) {
              drawPolygonFillSegment(ctx, segPts, segColor);
            }
          }

          // 3. Special Discontinuous / Point Plots (circles, cross, linebr)
          for (const plot of res.plots) {
            if (plot.style === 'circles' || plot.style === 'cross') {
              for (const pt of plot.points) {
                const x = timeToX(pt.time);
                const y = priceToY(pt.value);
                if (x === null || y === null || x < 0 || x > plotWidth) continue;
                ctx.save();
                const col = pt.color || plot.color;
                if (plot.style === 'circles') {
                  ctx.fillStyle = col;
                  ctx.beginPath();
                  ctx.arc(x, y, Math.max(1.8, plot.lineWidth * 0.9), 0, Math.PI * 2);
                  ctx.fill();
                } else {
                  ctx.strokeStyle = col;
                  ctx.lineWidth = Math.max(1.2, plot.lineWidth * 0.8);
                  const r = 3;
                  ctx.beginPath();
                  ctx.moveTo(x - r, y);
                  ctx.lineTo(x + r, y);
                  ctx.moveTo(x, y - r);
                  ctx.lineTo(x, y + r);
                  ctx.stroke();
                }
                ctx.restore();
              }
            } else if (plot.style === 'linebr') {
              let prev: { x: number; y: number; color: string } | null = null;
              for (const pt of plot.points) {
                const x = timeToX(pt.time);
                const y = priceToY(pt.value);
                if (x === null || y === null) {
                  prev = null;
                  continue;
                }
                const col = pt.color || plot.color;
                if (prev && prev.color === col) {
                  ctx.save();
                  ctx.strokeStyle = col;
                  ctx.lineWidth = plot.lineWidth;
                  ctx.beginPath();
                  ctx.moveTo(prev.x, prev.y);
                  ctx.lineTo(x, y);
                  ctx.stroke();
                  ctx.restore();
                }
                prev = { x, y, color: col };
              }
            }
          }

          // 4. Pine Boxes (box.new)
          for (const bx of res.boxes) {
            const x1Raw = resolveTimeToX(bx.leftTime, res.lastCandleTimeSec, res.barStepSec);
            const x2Raw = resolveTimeToX(bx.rightTime, res.lastCandleTimeSec, res.barStepSec);
            const yTop = priceToY(bx.top);
            const yBot = priceToY(bx.bottom);
            if (yTop === null || yBot === null) continue;

            let leftX = x1Raw ?? 0;
            let rightX = x2Raw ?? plotWidth - 6;
            if (bx.extend === 'right' || bx.extend === 'both') rightX = plotWidth - 4;
            if (bx.extend === 'left' || bx.extend === 'both') leftX = 4;
            if (rightX < leftX) [leftX, rightX] = [rightX, leftX];
            leftX = Math.max(0, leftX);
            rightX = Math.min(plotWidth - 2, rightX);
            if (rightX <= 2 || leftX >= plotWidth) continue;

            const topY = Math.min(yTop, yBot);
            const boxH = Math.max(8, Math.abs(yBot - yTop));

            ctx.save();
            ctx.fillStyle = bx.bgcolor;
            ctx.strokeStyle = bx.borderColor;
            ctx.lineWidth = bx.borderWidth;
            if (bx.borderStyle === 'dashed') ctx.setLineDash([5, 4]);
            else if (bx.borderStyle === 'dotted') ctx.setLineDash([2, 3]);
            ctx.fillRect(leftX, topY, rightX - leftX, boxH);
            ctx.strokeRect(leftX, topY, rightX - leftX, boxH);
            ctx.setLineDash([]);

            if (bx.text) {
              ctx.font = '700 9.5px "JetBrains Mono", ui-monospace, monospace';
              ctx.fillStyle = bx.textColor;
              ctx.textBaseline =
                bx.textValign === 'top' ? 'top' : bx.textValign === 'bottom' ? 'bottom' : 'middle';
              ctx.textAlign = bx.textHalign;
              const tx =
                bx.textHalign === 'left'
                  ? leftX + 6
                  : bx.textHalign === 'right'
                    ? rightX - 6
                    : leftX + (rightX - leftX) / 2;
              const ty =
                bx.textValign === 'top'
                  ? topY + 4
                  : bx.textValign === 'bottom'
                    ? topY + boxH - 4
                    : topY + boxH / 2;
              ctx.fillText(bx.text, tx, ty);
            }
            ctx.restore();
          }

          // 5. Pine Lines (line.new)
          for (const ln of res.lines) {
            const x1 = resolveTimeToX(ln.x1Time, res.lastCandleTimeSec, res.barStepSec);
            const y1 = priceToY(ln.y1);
            const x2 = resolveTimeToX(ln.x2Time, res.lastCandleTimeSec, res.barStepSec);
            const y2 = priceToY(ln.y2);
            if (x1 === null || y1 === null || x2 === null || y2 === null) continue;

            let sx = x1;
            let sy = y1;
            let ex = Math.min(plotWidth - 2, x2);
            let ey = y2;
            const dx = x2 - x1;
            if (Math.abs(dx) > 0.5) {
              const slope = (y2 - y1) / dx;
              if (ln.extend === 'right' || ln.extend === 'both') {
                ex = plotWidth;
                ey = y1 + (ex - x1) * slope;
              }
              if (ln.extend === 'left' || ln.extend === 'both') {
                sx = 0;
                sy = y1 + (sx - x1) * slope;
              }
            }

            ctx.save();
            ctx.strokeStyle = ln.color;
            ctx.lineWidth = ln.width;
            if (ln.style === 'dashed') ctx.setLineDash([5, 4]);
            else if (ln.style === 'dotted') ctx.setLineDash([2, 3]);
            ctx.beginPath();
            ctx.moveTo(sx, sy);
            ctx.lineTo(ex, ey);
            ctx.stroke();
            ctx.restore();
          }

          // 6. Plotshape / Plotchar / Plotarrow Markers (density-aware & collision-free)
          const visibleShapes = filterSignalItemsByDensity(
            res.shapes,
            density,
            (sh, idx) => {
              const labelUpper = `${sh.text || ''} ${sh.char || ''}`.toUpperCase();
              const base = idx / Math.max(1, res.shapes.length);
              if (labelUpper.includes('PRIME') || labelUpper.includes('★')) return 10 + base;
              if (labelUpper.includes('BUY') || labelUpper.includes('UP')) return 8 + base;
              if (labelUpper.includes('WEAK') || labelUpper.includes('FADE')) return 6 + base;
              return 4 + base;
            },
            14
          );
          for (const sh of visibleShapes) {
            const x = timeToX(sh.time);
            const rawY = priceToY(sh.price);
            if (x === null || x < 4 || x > plotWidth - 4) continue;

            const isTop = sh.location === 'Top';
            const isBottom = sh.location === 'Bottom';
            const isBelow = sh.location === 'BelowBar' || isBottom;
            const y = isTop ? 18 : isBottom ? paneHeight - 36 : rawY;
            if (y === null) continue;

            ctx.save();
            ctx.fillStyle = sh.color;
            ctx.strokeStyle = sh.color;
            const iconY = isTop ? 14 : isBottom ? paneHeight - 34 : isBelow ? y + 10 : y - 10;

            if (sh.char) {
              ctx.font = '700 12px "JetBrains Mono", ui-monospace, monospace';
              ctx.textAlign = 'center';
              ctx.textBaseline = 'middle';
              ctx.fillText(sh.char, x, iconY);
            } else if (
              sh.shape.includes('triangle_up') ||
              sh.shape.includes('arrow_up') ||
              sh.shape.includes('label_up')
            ) {
              ctx.beginPath();
              ctx.moveTo(x, iconY - 5);
              ctx.lineTo(x - 4.5, iconY + 4);
              ctx.lineTo(x + 4.5, iconY + 4);
              ctx.closePath();
              ctx.fill();
            } else if (
              sh.shape.includes('triangle_down') ||
              sh.shape.includes('arrow_down') ||
              sh.shape.includes('label_down')
            ) {
              ctx.beginPath();
              ctx.moveTo(x, iconY + 5);
              ctx.lineTo(x - 4.5, iconY - 4);
              ctx.lineTo(x + 4.5, iconY - 4);
              ctx.closePath();
              ctx.fill();
            } else if (sh.shape.includes('square')) {
              ctx.fillRect(x - 3.5, iconY - 3.5, 7, 7);
            } else if (sh.shape.includes('diamond')) {
              ctx.beginPath();
              ctx.moveTo(x, iconY - 4.5);
              ctx.lineTo(x + 4.5, iconY);
              ctx.lineTo(x, iconY + 4.5);
              ctx.lineTo(x - 4.5, iconY);
              ctx.closePath();
              ctx.fill();
            } else if (sh.shape.includes('xcross')) {
              ctx.lineWidth = 1.6;
              ctx.beginPath();
              ctx.moveTo(x - 3.5, iconY - 3.5);
              ctx.lineTo(x + 3.5, iconY + 3.5);
              ctx.moveTo(x + 3.5, iconY - 3.5);
              ctx.lineTo(x - 3.5, iconY + 3.5);
              ctx.stroke();
            } else {
              ctx.beginPath();
              ctx.arc(x, iconY, 3.5, 0, Math.PI * 2);
              ctx.fill();
            }
            ctx.restore();

            if (sh.text) {
              const size = estimateOverlayPillSize(ctx, sh.text, 8.5, 2);
              const placed = placer.tryPlace({
                x,
                y: isBelow ? iconY + 13 : iconY - 13,
                width: size.width,
                height: size.height,
                align: 'center',
                nudgeOffsets: isBelow ? [0, 14, -14, 28] : [0, -14, 14, -28],
              });
              if (placed) {
                drawOverlayPill(
                  ctx,
                  placed.leftX,
                  placed.centerY,
                  sh.text,
                  sh.textColor,
                  sh.color,
                  undefined,
                  'left',
                  8.5,
                  2
                );
              }
            }
          }

          // 7. Pine Strategy Trades
          const visibleTrades = filterSignalItemsByDensity(
            res.strategyTrades,
            density,
            (_tr, idx) => 5 + idx / Math.max(1, res.strategyTrades.length),
            12
          );
          for (const tr of visibleTrades) {
            const x = timeToX(tr.time);
            const y = priceToY(tr.price);
            if (x === null || y === null || x < 4 || x > plotWidth - 4) continue;
            const isLongEntry = tr.kind === 'entry' && tr.direction === 'long';
            const bg =
              tr.kind === 'exit'
                ? '#64748b'
                : isLongEntry
                  ? '#10b981'
                  : '#ef4444';
            const size = estimateOverlayPillSize(ctx, tr.label, 8.5, 2.5);
            const placed = placer.tryPlace({
              x,
              y: isLongEntry ? y + 18 : y - 18,
              width: size.width,
              height: size.height,
              align: 'center',
              nudgeOffsets: [0, -16, 16, -32, 32],
            });
            if (placed) {
              drawOverlayPill(
                ctx,
                placed.leftX,
                placed.centerY,
                tr.label,
                '#ffffff',
                bg,
                undefined,
                'left',
                8.5,
                2.5
              );
            }
          }

          // 8. Pine Labels (label.new) — respects right-edge box tags & label styles
          for (const lb of res.labels) {
            const rawX = resolveTimeToX(lb.time, res.lastCandleTimeSec, res.barStepSec);
            const y = priceToY(lb.y);
            if (rawX === null || y === null) continue;
            const size = estimateOverlayPillSize(ctx, lb.text, 8.5, 2);
            const align: 'left' | 'center' | 'right' = lb.style.includes('label_left')
              ? 'left'
              : lb.style.includes('label_right')
                ? 'right'
                : 'center';
            const x =
              align === 'left'
                ? Math.max(4, Math.min(plotWidth - size.width - 4, rawX))
                : Math.max(4, Math.min(plotWidth - 6, rawX));
            const placed = placer.tryPlace({
              x,
              y,
              width: size.width,
              height: size.height,
              align,
              nudgeOffsets:
                align === 'left' ? [0, -10, 10, -20, 20] : [0, -16, 16, -32, 32],
            });
            if (placed) {
              drawOverlayPill(
                ctx,
                placed.leftX,
                placed.centerY,
                lb.text,
                lb.textColor,
                lb.color,
                undefined,
                'left',
                8.5,
                2
              );
            }
          }
        }

        ctx.restore();
      }

      // =========================================================================
      // PART B: SUB-PANE OVERLAYS FOR COMPANION INDICATORS (e.g. ST Flow)
      // =========================================================================
      if (subPaneResults.length > 0 && subPaneRect) {
        const { top: subTop, height: subHeight, width: subWidth } = subPaneRect;
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, subTop, subWidth, subHeight);
        ctx.clip();

        for (const res of subPaneResults) {
          const anchorSeries = subPaneSeriesMap[res.indicatorId];
          const subPriceToY = (price: number): number | null => {
            if (!anchorSeries) return null;
            try {
              const relY = anchorSeries.priceToCoordinate(price);
              return typeof relY === 'number' && Number.isFinite(relY) ? subTop + relY : null;
            } catch {
              return null;
            }
          };

          // 1. Sub-pane Background Regime Tint
          if (res.bgBands.length > 0) {
            for (const bg of res.bgBands) {
              const x = timeToX(bg.time);
              if (x === null || x < -barWidth || x > subWidth + barWidth) continue;
              ctx.fillStyle = bg.color;
              ctx.fillRect(x - barWidth / 2, subTop, barWidth, subHeight);
            }
          }

          // 2. Top-left Sub-pane Name Caption with crisp pill backdrop (never blurs into bars)
          ctx.save();
          ctx.font = '700 9.5px "JetBrains Mono", ui-monospace, monospace';
          const capText = res.name;
          const capW = Math.ceil(ctx.measureText(capText).width) + 10;
          ctx.fillStyle = 'rgba(9, 9, 11, 0.82)';
          ctx.strokeStyle = 'rgba(63, 63, 70, 0.7)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.roundRect(7, subTop + 4, capW, 16, 4);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = '#e4e4e7';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(capText, 12, subTop + 12);
          ctx.restore();

          // 3. Discrete HTF Strip Rows (1D / 2D / 1W / 1M dot tiles cleanly in bottom strip zone)
          const stripPlots = res.plots.filter(isStripPlot);
          const bottomLegendReserve =
            hasSubPaneLegendStrip && subHeight >= 72 ? 24 : 5;
          const stripZoneH =
            stripPlots.length > 0
              ? Math.min(44, Math.max(28, Math.floor((subHeight - bottomLegendReserve) * 0.34)))
              : 0;
          const stripTop = subTop + subHeight - bottomLegendReserve - stripZoneH;

          if (stripPlots.length > 0) {
            // Subtle divider line separating histogram & strips
            ctx.save();
            ctx.strokeStyle = 'rgba(148, 163, 184, 0.22)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(0, stripTop - 2);
            ctx.lineTo(subWidth, stripTop - 2);
            ctx.stroke();
            ctx.restore();

            const laneH = stripZoneH / stripPlots.length;
            const tileW = Math.max(2.5, Math.min(13, barWidth * 0.68));
            const tileH = Math.max(4.5, Math.min(7, Math.floor(laneH * 0.66)));
            const radius = Math.min(1.5, tileH / 3);

            stripPlots.forEach((sp, rowIdx) => {
              const rowCenterY = stripTop + rowIdx * laneH + laneH / 2;
              const tileTopY = rowCenterY - tileH / 2;

              for (const pt of sp.points) {
                const x = timeToX(pt.time);
                if (x === null || x < -tileW || x > subWidth - 26) continue;
                const rawCol = (pt.color || sp.color || '#6b7280').toLowerCase();
                ctx.fillStyle = rawCol === '#6b7280' ? '#4b5563' : rawCol;
                ctx.beginPath();
                ctx.roundRect(x - tileW / 2, tileTopY, tileW, tileH, radius);
                ctx.fill();
              }

              // Right-edge timeframe label (1D, 2D, 1W, 1M)
              const tfLabel = sp.name.replace(/\s+strip$/i, '').trim() || `TF${rowIdx + 1}`;
              const labelX = Math.min(
                subWidth - 24,
                (lastBarX ?? subWidth - 42) + tileW / 2 + 5
              );
              ctx.save();
              ctx.font = '700 8px "JetBrains Mono", ui-monospace, monospace';
              ctx.fillStyle = '#e4e4e7';
              ctx.textAlign = 'left';
              ctx.textBaseline = 'middle';
              ctx.fillText(tfLabel, Math.max(8, labelX), rowCenterY);
              ctx.restore();
            });
          }

          // 4. Non-strip sub-pane labels (skip redundant 1D/2D/1W/1M strip badges drawn above)
          const subLabelYs: number[] = [];
          for (const lb of res.labels) {
            if (stripPlots.length > 0 && /^(1D|2D|1W|1M)$/i.test(lb.text.trim())) {
              continue;
            }
            const rawX = resolveTimeToX(lb.time, res.lastCandleTimeSec, res.barStepSec);
            const rawY = subPriceToY(lb.y);
            if (rawX === null || rawY === null) continue;
            if (rawY < subTop + 4 || rawY > subTop + subHeight - 4) continue;
            let y = rawY;
            while (subLabelYs.some((prevY) => Math.abs(prevY - y) < 10)) {
              y += 10;
            }
            if (y > subTop + subHeight - 5) continue;
            subLabelYs.push(y);
            const size = estimateOverlayPillSize(ctx, lb.text, 7.5, 1.5);
            const clampedX = Math.max(4, Math.min(subWidth - size.width - 4, rawX));
            drawOverlayPill(
              ctx,
              clampedX,
              y,
              lb.text,
              lb.textColor,
              lb.color,
              undefined,
              'left',
              7.5,
              1.5
            );
          }

          // 5. Sub-pane Shapes (Divergence triangles, Capitulation diamonds, Absorption +)
          // Keep shapes strictly in the histogram region above the 1D/2D/1W/1M strip divider line
          const shapeMinY = subTop + 22;
          const shapeMaxY =
            stripPlots.length > 0
              ? Math.max(shapeMinY + 12, stripTop - 9)
              : Math.max(shapeMinY + 12, subTop + subHeight - bottomLegendReserve - 10);
          for (const sh of res.shapes) {
            const x = timeToX(sh.time);
            if (x === null || x < 4 || x > subWidth - 4) continue;
            const rawPriceY = subPriceToY(sh.price);
            const y =
              sh.location === 'Top'
                ? shapeMinY
                : sh.location === 'Bottom'
                  ? shapeMaxY
                  : rawPriceY !== null
                    ? Math.max(shapeMinY, Math.min(shapeMaxY, rawPriceY))
                    : Math.round((shapeMinY + shapeMaxY) / 2);
            ctx.save();
            ctx.fillStyle = sh.color;
            if (sh.char) {
              ctx.font = '700 11px "JetBrains Mono", ui-monospace, monospace';
              ctx.textAlign = 'center';
              ctx.textBaseline = 'middle';
              ctx.fillText(sh.char, x, y);
            } else if (sh.shape.includes('triangle_up')) {
              ctx.beginPath();
              ctx.moveTo(x, y - 4);
              ctx.lineTo(x - 4, y + 4);
              ctx.lineTo(x + 4, y + 4);
              ctx.closePath();
              ctx.fill();
            } else if (sh.shape.includes('triangle_down')) {
              ctx.beginPath();
              ctx.moveTo(x, y + 4);
              ctx.lineTo(x - 4, y - 4);
              ctx.lineTo(x + 4, y - 4);
              ctx.closePath();
              ctx.fill();
            } else if (sh.shape.includes('diamond')) {
              ctx.beginPath();
              ctx.moveTo(x, y - 4);
              ctx.lineTo(x + 4, y);
              ctx.lineTo(x, y + 4);
              ctx.lineTo(x - 4, y);
              ctx.closePath();
              ctx.fill();
            }
            ctx.restore();
          }
        }

        ctx.restore();
      }
    };

    const scheduleRender = () => {
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame((ts) => renderOverlay(ts));
    };

    scheduleRender();

    const ts = chart.timeScale();
    ts.subscribeVisibleLogicalRangeChange?.(scheduleRender);
    ts.subscribeVisibleTimeRangeChange?.(scheduleRender);

    const ro = new ResizeObserver(scheduleRender);
    ro.observe(container);

    return () => {
      cancelAnimationFrame(rafId);
      try {
        ts.unsubscribeVisibleLogicalRangeChange?.(scheduleRender);
        ts.unsubscribeVisibleTimeRangeChange?.(scheduleRender);
      } catch {
        // ignore
      }
      ro.disconnect();
    };
  }, [
    chart,
    mainSeries,
    containerRef,
    activeResults,
    subPaneSeriesMap,
    subPaneIndex,
    density,
    reservedRects,
    hasSubPaneLegendStrip,
  ]);

  if (activeResults.length === 0) return null;

  const renderTableCard = (
    item: { key: string; table: PineTableObject; title: string },
    scope: 'overlay' | 'subpane'
  ) => {
    const { key, table, title } = item;
    const pos = table.position.toLowerCase();
    const isHorizontalStrip = table.cells.length === 1 && (table.cells[0]?.length ?? 0) >= 3;
    const isTallDashboard = table.cells.length > 10;
    const isExpanded = Boolean(expandedTables[key]);

    // Horizontal Signal Legend Strips (bottom_right / bottom_left)
    if (isHorizontalStrip) {
      if (scope === 'overlay' && paneBox.paneHeight < 220) return null;
      if (scope === 'subpane' && (paneBox.subPaneHeight ?? 0) < 70) return null;

      const stripStyle: React.CSSProperties = {
        right: pos.includes('left') ? undefined : `${paneBox.rightOffset}px`,
        left: pos.includes('left') ? '12px' : undefined,
        maxWidth: `${Math.max(240, paneBox.plotWidth - 20)}px`,
        borderColor: table.borderColor,
        backgroundColor: table.bgcolor,
      };
      if (scope === 'overlay') {
        stripStyle.bottom = `${paneBox.paneBottomOffset + 4}px`;
      } else if (paneBox.subPaneTop !== null && paneBox.subPaneHeight !== null) {
        stripStyle.top = `${paneBox.subPaneTop + paneBox.subPaneHeight - 20}px`;
      } else {
        return null;
      }

      return (
        <div
          key={key}
          data-testid="pinescript-legend-strip"
          style={stripStyle}
          className={`absolute z-20 pointer-events-none rounded border shadow-lg backdrop-blur-sm flex items-center overflow-x-auto no-scrollbar font-mono ${
            scope === 'subpane'
              ? 'px-1 py-[1px] gap-x-1 text-[8px]'
              : 'px-1.5 py-[2px] gap-x-1.5 text-[8.5px]'
          }`}
        >
          {table.cells[0].map((cell, cIdx) => (
            <span
              key={cIdx}
              style={{
                color: cell.textColor,
                backgroundColor: cell.bgcolor,
              }}
              className="px-1 rounded whitespace-nowrap font-semibold shrink-0"
            >
              {cell.text}
            </span>
          ))}
        </div>
      );
    }

    // Standard / Dashboard Table Cards
    const stylePos: React.CSSProperties = {
      borderColor: table.borderColor,
      backgroundColor: table.bgcolor,
    };

    if (pos.includes('left')) {
      stylePos.left = '12px';
    } else {
      stylePos.right = `${paneBox.rightOffset}px`;
    }

    if (scope === 'subpane') {
      if (paneBox.subPaneTop === null || (paneBox.subPaneHeight ?? 0) < 54) return null;
      stylePos.top = `${paneBox.subPaneTop + 4}px`;
      stylePos.maxHeight = `${Math.max(46, (paneBox.subPaneHeight ?? 90) - 24)}px`;
    } else {
      if (pos.includes('bottom')) {
        stylePos.bottom = `${paneBox.paneBottomOffset}px`;
      } else if (pos.includes('middle')) {
        stylePos.top = `${Math.max(40, Math.round(paneBox.paneHeight * 0.38))}px`;
      } else {
        stylePos.top = '8px';
      }
      stylePos.maxHeight = `${Math.max(120, paneBox.paneHeight - 36)}px`;
    }

    const coreRows = isTallDashboard
      ? table.cells.filter((row, idx) => {
          if (idx === 0) return true;
          const label = (row[0]?.text || '').trim();
          return CORE_DASHBOARD_ROW_MATCHER.test(label);
        })
      : table.cells;
    const visibleRows =
      isTallDashboard && !isExpanded && coreRows.length >= 4 ? coreRows : table.cells;
    const hiddenRowCount = Math.max(0, table.cells.length - visibleRows.length);
    const hasEmbeddedHeader = (table.cells[0]?.length ?? 0) >= 2 && Boolean(table.cells[0]?.[0]?.text);

    return (
      <div
        key={key}
        data-testid="pinescript-table-card"
        style={stylePos}
        className={`absolute z-20 rounded border shadow-xl font-mono overflow-y-auto backdrop-blur-sm ${
          isTallDashboard
            ? 'pointer-events-auto max-w-[218px] text-[8.5px]'
            : 'pointer-events-none max-w-[235px] text-[8.5px]'
        }`}
      >
        {!hasEmbeddedHeader && (
          <div className="sticky top-0 px-1.5 py-[1px] text-[8.5px] font-bold text-zinc-200 bg-black/85 border-b border-white/10 flex items-center justify-between gap-2">
            <span className="truncate">{title}</span>
          </div>
        )}
        <table className="w-full border-collapse">
          <tbody>
            {visibleRows.map((row, rIdx) => (
              <tr key={rIdx} className="border-t border-white/10 first:border-t-0">
                {row.map((cell, cIdx) => {
                  const isToggleAnchorCell =
                    isTallDashboard && rIdx === 0 && cIdx === row.length - 1;
                  return (
                    <td
                      key={cIdx}
                      style={{
                        color: cell.textColor,
                        backgroundColor: cell.bgcolor,
                        textAlign: cell.textHalign,
                      }}
                      className="px-1.5 py-[1px] whitespace-nowrap leading-[1.25] font-semibold"
                    >
                      {isToggleAnchorCell ? (
                        <span className="inline-flex items-center justify-end gap-1.5 w-full">
                          <span>{cell.text}</span>
                          <button
                            type="button"
                            data-testid="pinescript-table-expand-btn"
                            onClick={() =>
                              setExpandedTables((prev) => ({
                                ...prev,
                                [key]: !prev[key],
                              }))
                            }
                            className="pointer-events-auto px-1 rounded bg-white/10 hover:bg-white/25 text-[8px] text-sky-300 font-bold shrink-0"
                            title={
                              isExpanded
                                ? 'Show Core Gabz metrics'
                                : `Expand all ${table.cells.length} metrics`
                            }
                          >
                            {isExpanded ? 'Core' : `+${hiddenRowCount}`}
                          </button>
                        </span>
                      ) : (
                        cell.text
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  };

  return (
    <>
      <canvas
        ref={canvasRef}
        data-testid="pinescript-universal-canvas"
        className="absolute inset-0 w-full h-full pointer-events-none z-10"
      />

      {showFloatingHud && allOverlayTables.map((item) => renderTableCard(item, 'overlay'))}
      {showFloatingHud && allSubPaneTables.map((item) => renderTableCard(item, 'subpane'))}
    </>
  );
};

