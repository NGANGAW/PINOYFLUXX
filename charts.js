'use strict';

// Pinoyflux Grafana-Grade Environmental Chart Controller (Apache ECharts 6.1.0)
// Pure neutral dark obsidian canvas, crisp data trace, subtle gradient fill,
// achromatic dark Liquid Glass tooltips, and dashed Warning/Critical markLines.

const PinoyCharts = (() => {
  const instances = new Map();
  const observers = new Map();

  function isAvailable() {
    return typeof window !== 'undefined' && Boolean(window.echarts && typeof window.echarts.init === 'function');
  }

  function prefersReducedMotion() {
    return (
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    );
  }

  function getOrCreate(containerId) {
    if (!isAvailable()) return null;
    const el = document.getElementById(containerId);
    if (!el) return null;

    if (instances.has(containerId)) {
      return instances.get(containerId);
    }

    const chart = window.echarts.init(el, null, { renderer: 'canvas' });
    instances.set(containerId, chart);

    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(() => {
        if (el.offsetWidth > 0 && el.offsetHeight > 0) {
          chart.resize();
        }
      });
      ro.observe(el);
      observers.set(containerId, ro);
    }
    return chart;
  }

  function evaluateLevel(value, threshold) {
    if (value === null || value === undefined || !Number.isFinite(value) || !threshold) {
      return { text: 'NOMINAL', color: '#34d399' };
    }
    if (
      (threshold.critical_max !== null && threshold.critical_max !== undefined && value >= threshold.critical_max) ||
      (threshold.critical_min !== null && threshold.critical_min !== undefined && value <= threshold.critical_min)
    ) {
      return { text: 'CRITICAL', color: '#f87171' };
    }
    if (
      (threshold.warning_max !== null && threshold.warning_max !== undefined && value >= threshold.warning_max) ||
      (threshold.warning_min !== null && threshold.warning_min !== undefined && value <= threshold.warning_min)
    ) {
      return { text: 'WARNING', color: '#fbbf24' };
    }
    return { text: 'NOMINAL', color: '#34d399' };
  }

  function render({
    containerId,
    emptyId = null,
    fallbackFrameId = null,
    metricLabel = 'PM2.5',
    unit = 'µg/m³',
    labels = [],
    values = [],
    ceiling = 100,
    threshold = null,
    decimals = 1,
    emptyMessage = 'Waiting for sensor telemetry…',
  }) {
    const chart = getOrCreate(containerId);
    if (!chart) return false;

    if (fallbackFrameId) {
      const frame = document.getElementById(fallbackFrameId);
      if (frame) frame.classList.add('is-echarts-active');
    }

    const labelsBarId =
      containerId === 'overview-echarts'
        ? 'overview-chart-labels'
        : containerId === 'analytics-echarts'
          ? 'analytics-chart-labels'
          : null;
    if (labelsBarId) {
      const bar = document.getElementById(labelsBarId);
      if (bar) bar.classList.add('echarts-owned');
    }

    const validCount = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).length;
    const emptyEl = emptyId ? document.getElementById(emptyId) : null;
    if (emptyEl) {
      emptyEl.textContent = emptyMessage;
      emptyEl.hidden = validCount > 0;
    }

    const markLines = [];
    if (threshold && typeof threshold.warning_max === 'number' && Number.isFinite(threshold.warning_max)) {
      markLines.push({
        yAxis: threshold.warning_max,
        name: 'Warning',
        lineStyle: { color: 'rgba(251, 191, 36, 0.72)', type: [4, 4], width: 1 },
        label: {
          show: true,
          position: 'insideEndTop',
          formatter: `WARN ${threshold.warning_max}`,
          color: '#fbbf24',
          fontFamily: 'IBM Plex Mono, monospace',
          fontSize: 10,
          distance: 4,
        },
      });
    }
    if (threshold && typeof threshold.critical_max === 'number' && Number.isFinite(threshold.critical_max)) {
      markLines.push({
        yAxis: threshold.critical_max,
        name: 'Critical',
        lineStyle: { color: 'rgba(248, 113, 113, 0.78)', type: [4, 4], width: 1 },
        label: {
          show: true,
          position: 'insideEndTop',
          formatter: `CRIT ${threshold.critical_max}`,
          color: '#f87171',
          fontFamily: 'IBM Plex Mono, monospace',
          fontSize: 10,
          distance: 4,
        },
      });
    }

    const reduced = prefersReducedMotion();
    const safeLabels = labels.length ? labels : [''];
    const safeValues = values.length ? values : [null];

    chart.setOption(
      {
        animation: !reduced,
        animationDuration: reduced ? 0 : 380,
        animationDurationUpdate: reduced ? 0 : 280,
        animationEasing: 'cubicOut',
        grid: {
          top: 22,
          right: 18,
          bottom: 28,
          left: 48,
          containLabel: false,
        },
        tooltip: {
          trigger: 'axis',
          confine: true,
          backgroundColor: 'rgba(20, 20, 25, 0.94)',
          borderColor: 'rgba(255, 255, 255, 0.14)',
          borderWidth: 1,
          padding: [9, 12],
          textStyle: {
            color: '#f4f4f6',
            fontFamily: 'Inter, system-ui, sans-serif',
            fontSize: 12,
          },
          axisPointer: {
            type: 'line',
            lineStyle: {
              color: 'rgba(255, 255, 255, 0.25)',
              width: 1,
              type: 'dashed',
            },
          },
          formatter(params) {
            const p = Array.isArray(params) ? params[0] : params;
            if (!p) return '';
            const val = p.value;
            const hasVal = typeof val === 'number' && Number.isFinite(val);
            const lvl = evaluateLevel(val, threshold);
            const valStr = hasVal
              ? `${decimals > 0 && !Number.isInteger(val) ? val.toFixed(decimals) : val} ${unit}`
              : 'Unavailable (--)';
            return (
              `<div style="font-family:'IBM Plex Mono',monospace;font-size:11px;color:#8b8b97;margin-bottom:4px">${p.axisValueLabel || ''}</div>` +
              `<div style="display:flex;align-items:center;justify-content:space-between;gap:14px">` +
              `<span style="font-weight:500;color:#f4f4f6">${metricLabel} <span style="font-family:'IBM Plex Mono',monospace;font-weight:600;color:#ffffff;margin-left:4px">${valStr}</span></span>` +
              (hasVal
                ? `<span style="font-family:'IBM Plex Mono',monospace;font-size:10px;font-weight:600;color:${lvl.color}">${lvl.text}</span>`
                : '') +
              `</div>`
            );
          },
        },
        xAxis: {
          type: 'category',
          boundaryGap: false,
          data: safeLabels,
          axisLine: { lineStyle: { color: 'rgba(255, 255, 255, 0.07)' } },
          axisTick: { show: false },
          axisLabel: {
            color: '#8b8b97',
            fontFamily: 'IBM Plex Mono, monospace',
            fontSize: 10,
            margin: 10,
            hideOverlap: true,
          },
        },
        yAxis: {
          type: 'value',
          min: 0,
          max: ceiling,
          splitNumber: 4,
          axisLine: { show: false },
          axisTick: { show: false },
          splitLine: { lineStyle: { color: 'rgba(255, 255, 255, 0.045)' } },
          axisLabel: {
            color: '#8b8b97',
            fontFamily: 'IBM Plex Mono, monospace',
            fontSize: 10,
          },
        },
        series: [
          {
            name: metricLabel,
            type: 'line',
            smooth: 0.25,
            showSymbol: validCount <= 1,
            symbol: 'circle',
            symbolSize: 6,
            connectNulls: false,
            lineStyle: {
              width: 1.9,
              color: '#93c5fd',
            },
            itemStyle: {
              color: '#f4f4f6',
              borderColor: '#60a5fa',
              borderWidth: 2,
            },
            areaStyle: {
              color: {
                type: 'linear',
                x: 0,
                y: 0,
                x2: 0,
                y2: 1,
                colorStops: [
                  { offset: 0, color: 'rgba(147, 197, 253, 0.16)' },
                  { offset: 1, color: 'rgba(147, 197, 253, 0.0)' },
                ],
              },
            },
            markLine: markLines.length
              ? {
                  symbol: ['none', 'none'],
                  silent: true,
                  animation: false,
                  data: markLines,
                }
              : undefined,
            data: safeValues,
          },
        ],
      },
      true,
    );

    const el = document.getElementById(containerId);
    if (el && el.offsetWidth > 0 && el.offsetHeight > 0) {
      chart.resize();
    }
    return true;
  }

  function resizeAll() {
    instances.forEach((chart, id) => {
      const el = document.getElementById(id);
      if (el && el.offsetWidth > 0 && el.offsetHeight > 0) {
        chart.resize();
      }
    });
  }

  return { isAvailable, render, resizeAll };
})();
