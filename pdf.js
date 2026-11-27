'use strict';

// Zero-dependency standards-compliant PDF 1.4 report generator for Pinoyflux.
// Produces clean, paginated multi-page PDF reports with Pinoyflux branding,
// statistical summaries, readable tables, and explicit hardware vs simulated labels.

const PAGE_W = 612; // US Letter / standard portrait width in pt
const PAGE_H = 792;
const MARGIN = 40;
const CONTENT_W = PAGE_W - MARGIN * 2;

function pdfSafeText(input) {
  return String(input ?? '')
    .replace(/µ/g, 'u')
    .replace(/³/g, '3')
    .replace(/°/g, ' deg ')
    .replace(/–|—/g, '-')
    .replace(/[^\x20-\x7E]/g, '?')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function truncate(str, maxChars) {
  const s = String(str ?? '');
  if (s.length <= maxChars) return s;
  return s.slice(0, Math.max(1, maxChars - 2)) + '..';
}

function formatDuration(sec) {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return '--';
  const total = Math.max(0, Math.round(sec));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${String(h).padStart(2, '0')}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
}

function buildPdfDocument({
  title,
  subtitle,
  sourceLabel,
  isSimulated,
  generatedAt,
  dateRange,
  summaryItems = [],
  columns = [],
  rows = [],
  footerNote = '',
}) {
  const pages = [];
  let cmds = [];
  let y = PAGE_H - MARGIN;

  function drawHeader(pageNum) {
    cmds = [];
    // Header dark slate band
    cmds.push(`0.043 0.063 0.086 rg ${MARGIN} ${PAGE_H - 96} ${CONTENT_W} 56 re f`);
    // Cyan accent rule (#22d3ee)
    cmds.push(`0.133 0.827 0.933 rg ${MARGIN} ${PAGE_H - 98} ${CONTENT_W} 2 re f`);

    // Brand & Title
    cmds.push(`0.94 0.96 0.98 rg BT /F2 15 Tf ${MARGIN + 12} ${PAGE_H - 64} Td (${pdfSafeText('PINOYFLUX')}) Tj ET`);
    cmds.push(`0.58 0.64 0.72 rg BT /F1 8.5 Tf ${MARGIN + 115} ${PAGE_H - 64} Td (${pdfSafeText('Environmental Monitoring & Extractor Control System')}) Tj ET`);
    cmds.push(`0.89 0.91 0.94 rg BT /F2 11 Tf ${MARGIN + 12} ${PAGE_H - 84} Td (${pdfSafeText(title)}) Tj ET`);
    cmds.push(`0.64 0.71 0.78 rg BT /F1 8 Tf ${PAGE_W - MARGIN - 165} ${PAGE_H - 84} Td (${pdfSafeText('Generated: ' + generatedAt.slice(0, 19).replace('T', ' ') + ' UTC')}) Tj ET`);

    // Source classification banner
    const bannerRgb = isSimulated ? '0.96 0.88 0.78' : '0.86 0.95 0.90';
    const textRgb = isSimulated ? '0.58 0.22 0.02' : '0.06 0.38 0.20';
    cmds.push(`${bannerRgb} rg ${MARGIN} ${PAGE_H - 120} ${CONTENT_W} 18 re f`);
    cmds.push(`${textRgb} rg BT /F2 8.5 Tf ${MARGIN + 8} ${PAGE_H - 114} Td (${pdfSafeText('DATA CLASSIFICATION: ' + sourceLabel)}) Tj ET`);

    // Meta line
    cmds.push(`0.22 0.26 0.32 rg BT /F1 8.5 Tf ${MARGIN} ${PAGE_H - 136} Td (${pdfSafeText(subtitle + '  |  Range: ' + dateRange)}) Tj ET`);
    y = PAGE_H - 154;

    if (pageNum === 1 && summaryItems.length > 0) {
      drawSummaryBox(summaryItems);
    }
    drawTableHeader();
  }

  function drawSummaryBox(items) {
    const boxH = 18 + Math.ceil(items.length / 2) * 14;
    cmds.push(`0.95 0.97 0.99 rg ${MARGIN} ${y - boxH} ${CONTENT_W} ${boxH} re f`);
    cmds.push(`0.78 0.84 0.90 RG 0.5 w ${MARGIN} ${y - boxH} ${CONTENT_W} ${boxH} re S`);
    cmds.push(`0.10 0.16 0.24 rg BT /F2 9 Tf ${MARGIN + 8} ${y - 13} Td (SUMMARY STATISTICS) Tj ET`);
    let rowY = y - 27;
    for (let i = 0; i < items.length; i++) {
      const colX = i % 2 === 0 ? MARGIN + 8 : MARGIN + CONTENT_W / 2 + 4;
      const item = items[i];
      const line = `${item.label}: ${item.value}`;
      cmds.push(`0.18 0.22 0.28 rg BT /F1 8.5 Tf ${colX} ${rowY} Td (${pdfSafeText(truncate(line, 52))}) Tj ET`);
      if (i % 2 === 1) rowY -= 14;
    }
    y -= boxH + 14;
  }

  function drawTableHeader() {
    cmds.push(`0.10 0.16 0.24 rg ${MARGIN} ${y - 18} ${CONTENT_W} 18 re f`);
    let x = MARGIN + 4;
    for (const col of columns) {
      cmds.push(`1 1 1 rg BT /F2 7.5 Tf ${x} ${y - 12} Td (${pdfSafeText(truncate(col.header, col.maxChars))}) Tj ET`);
      x += col.width;
    }
    y -= 20;
  }

  function finalizePage(pageNum, totalPages) {
    cmds.push(`0.75 0.80 0.85 RG 0.5 w ${MARGIN} 42 m ${PAGE_W - MARGIN} 42 l S`);
    cmds.push(`0.35 0.40 0.48 rg BT /F1 7.5 Tf ${MARGIN} 28 Td (${pdfSafeText(truncate(footerNote || 'Pinoyflux Environmental Air-Quality Monitoring & Extractor Control System', 88))}) Tj ET`);
    cmds.push(`0.35 0.40 0.48 rg BT /F2 7.5 Tf ${PAGE_W - MARGIN - 54} 28 Td (Page ${pageNum} of ${totalPages}) Tj ET`);
  }

  // Paginate rows
  const pageStreams = [];
  drawHeader(1);

  if (rows.length === 0) {
    cmds.push(`0.35 0.40 0.48 rg BT /F1 9.5 Tf ${MARGIN + 8} ${y - 16} Td (No database records matched the selected filters.) Tj ET`);
    pageStreams.push(cmds);
  } else {
    let rowIndex = 0;
    for (const row of rows) {
      if (y < 68) {
        pageStreams.push(cmds);
        drawHeader(pageStreams.length + 1);
      }
      if (rowIndex % 2 === 1) {
        cmds.push(`0.96 0.97 0.99 rg ${MARGIN} ${y - 14} ${CONTENT_W} 14 re f`);
      }
      let x = MARGIN + 4;
      for (const col of columns) {
        const val = row[col.key] ?? '--';
        cmds.push(`0.12 0.16 0.22 rg BT /F3 7 Tf ${x} ${y - 10} Td (${pdfSafeText(truncate(val, col.maxChars))}) Tj ET`);
        x += col.width;
      }
      cmds.push(`0.88 0.91 0.94 RG 0.3 w ${MARGIN} ${y - 14} m ${PAGE_W - MARGIN} ${y - 14} l S`);
      y -= 14;
      rowIndex++;
    }
    pageStreams.push(cmds);
  }

  const totalPages = pageStreams.length;
  for (let i = 0; i < totalPages; i++) {
    cmds = pageStreams[i];
    finalizePage(i + 1, totalPages);
    pages.push(cmds.join('\n'));
  }

  return assemblePdf(pages);
}

function assemblePdf(pageContentStrings) {
  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length; // 1-based object number
  };

  // Reserve 1: Catalog, 2: Pages, 3: F1 Helvetica, 4: F2 Helvetica-Bold, 5: F3 Courier
  addObj(''); // 1 placeholder
  addObj(''); // 2 placeholder
  addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>');

  const pageIds = [];
  for (const content of pageContentStrings) {
    const buf = Buffer.from(content, 'latin1');
    const contentId = addObj(`<< /Length ${buf.length} >>\nstream\n${content}\nendstream`);
    const pageId = addObj(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    pageIds.push(pageId);
  }

  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;

  let out = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n`;
  out += '0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i++) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

function generateSensorPdf({ readings, summary, source, from, to, generatedAt }) {
  const hasSim = readings.some((r) => r.source === 'test') || source === 'test';
  const sourceLabel =
    source === 'hardware' && !hasSim
      ? 'GENUINE HARDWARE RECORDS'
      : source === 'test'
        ? 'SIMULATED / TEST DATA ONLY (NOT GENUINE HARDWARE EVIDENCE)'
        : hasSim
          ? 'MIXED SOURCES (CONTAINS SIMULATED / TEST RECORDS)'
          : 'GENUINE HARDWARE RECORDS';

  const summaryItems = [
    { label: 'Total Records', value: String(readings.length) },
    { label: 'PM2.5 Avg / Max (ug/m3)', value: `${summary.pm25.avg ?? '--'} / ${summary.pm25.max ?? '--'} (min ${summary.pm25.min ?? '--'})` },
    { label: 'TVOC Avg / Max (ppb)', value: `${summary.tvoc.avg ?? '--'} / ${summary.tvoc.max ?? '--'} (min ${summary.tvoc.min ?? '--'})` },
    { label: 'Temperature Avg (deg C)', value: `${summary.temperature.avg ?? '--'} (range ${summary.temperature.min ?? '--'} to ${summary.temperature.max ?? '--'})` },
    { label: 'Humidity Avg (% RH)', value: `${summary.humidity.avg ?? '--'} (range ${summary.humidity.min ?? '--'} to ${summary.humidity.max ?? '--'})` },
    { label: 'Source Filter', value: source || 'all' },
  ];

  const columns = [
    { key: 'time', header: 'Timestamp (UTC)', width: 118, maxChars: 20 },
    { key: 'source', header: 'Source', width: 54, maxChars: 9 },
    { key: 'kind', header: 'Kind', width: 52, maxChars: 9 },
    { key: 'pm25', header: 'PM2.5', width: 52, maxChars: 8 },
    { key: 'tvoc', header: 'TVOC', width: 58, maxChars: 9 },
    { key: 'temp', header: 'Temp', width: 50, maxChars: 8 },
    { key: 'hum', header: 'Hum', width: 48, maxChars: 8 },
    { key: 'fan', header: 'Fan', width: 48, maxChars: 8 },
    { key: 'mode', header: 'Mode', width: 52, maxChars: 9 },
  ];

  const rows = readings.map((r) => ({
    time: r.capturedAt.slice(0, 19).replace('T', ' '),
    source: r.source === 'test' ? 'SIM/TEST' : 'HARDWARE',
    kind: r.recordKind || 'live',
    pm25: r.pm25 !== null ? `${r.pm25}` : '--',
    tvoc: r.gas && r.gas.value !== null ? `${r.gas.value}` : '--',
    temp: r.temperature !== null ? `${r.temperature}` : '--',
    hum: r.humidity !== null ? `${r.humidity}` : '--',
    fan: r.fan ? r.fan.mode : '--',
    mode: r.systemMode || 'AUTO',
  }));

  return buildPdfDocument({
    title: 'Sensor Data Log Report',
    subtitle: 'Units: PM2.5 (ug/m3), TVOC (ppb), Temp (deg C), Humidity (% RH)',
    sourceLabel,
    isSimulated: hasSim,
    generatedAt,
    dateRange: `${from || 'Start'} to ${to || 'Latest'}`,
    summaryItems,
    columns,
    rows,
  });
}

function generateSleepPdf({ sessions, source, from, to, generatedAt }) {
  const hasSim = sessions.some((s) => s.source === 'test') || source === 'test';
  const completed = sessions.filter((s) => s.status === 'completed');
  const totalSec = completed.reduce((acc, s) => acc + (s.duration_seconds || 0), 0);

  const summaryItems = [
    { label: 'Total Sleep Records', value: String(sessions.length) },
    { label: 'Completed Cycles', value: String(completed.length) },
    { label: 'Total Sleep Duration', value: formatDuration(totalSec) },
    { label: 'Source Filter', value: source || 'all' },
  ];

  const columns = [
    { key: 'start', header: 'Sleep Start (UTC)', width: 118, maxChars: 20 },
    { key: 'wake', header: 'Wake Time (UTC)', width: 118, maxChars: 20 },
    { key: 'duration', header: 'Duration', width: 76, maxChars: 13 },
    { key: 'status', header: 'Status', width: 74, maxChars: 12 },
    { key: 'source', header: 'Source', width: 58, maxChars: 9 },
    { key: 'lastPm', header: 'Last PM/TVOC', width: 88, maxChars: 15 },
  ];

  const rows = sessions.map((s) => ({
    start: s.sleep_started_at ? s.sleep_started_at.slice(0, 19).replace('T', ' ') : '--',
    wake: s.wake_at ? s.wake_at.slice(0, 19).replace('T', ' ') : '--',
    duration: formatDuration(s.duration_seconds),
    status: s.status,
    source: s.source === 'test' ? 'SIM/TEST' : 'HARDWARE',
    lastPm: `${s.last_known_pm25 ?? '--'} / ${s.last_known_gas ?? '--'}`,
  }));

  return buildPdfDocument({
    title: 'Sleep & Wake History Report',
    subtitle: 'Low-Power Sleep & Interrupt Wake Session History',
    sourceLabel: hasSim
      ? 'CONTAINS SIMULATED / TEST SLEEP SESSIONS (NOT PHYSICAL HARDWARE DATA)'
      : 'GENUINE HARDWARE SLEEP SESSIONS',
    isSimulated: hasSim,
    generatedAt,
    dateRange: `${from || 'Start'} to ${to || 'Latest'}`,
    summaryItems,
    columns,
    rows,
  });
}

function generateTestingPdf({ sessions, progress, source, generatedAt }) {
  const hasSim = sessions.some((s) => s.source === 'test') || source === 'test';
  const summaryItems = [
    { label: 'Validation Target', value: `${progress.targetHours} hours (3-min / 180s interval)` },
    { label: 'Genuine Hardware Hours', value: `${progress.genuineHardwareHours} h (${progress.percentComplete}%)` },
    { label: 'Remaining Hardware Hours', value: `${progress.remainingHardwareHours} h` },
    { label: 'Simulated Dev Hours (Excluded)', value: `${progress.simulatedHours} h` },
  ];

  const columns = [
    { key: 'title', header: 'Session Title', width: 122, maxChars: 21 },
    { key: 'source', header: 'Source', width: 54, maxChars: 9 },
    { key: 'start', header: 'Start (UTC)', width: 102, maxChars: 17 },
    { key: 'end', header: 'End (UTC)', width: 102, maxChars: 17 },
    { key: 'duration', header: 'Duration', width: 68, maxChars: 11 },
    { key: 'logs', header: 'Logs (Act/Exp)', width: 84, maxChars: 14 },
  ];

  const rows = sessions.map((s) => ({
    title: s.title,
    source: s.source === 'test' ? 'SIM/TEST' : 'HARDWARE',
    start: s.started_at ? s.started_at.slice(0, 16).replace('T', ' ') : '--',
    end: s.ended_at ? s.ended_at.slice(0, 16).replace('T', ' ') : 'ACTIVE',
    duration: formatDuration(s.duration_seconds),
    logs: `${s.actual_logs}/${s.expected_logs} (-${s.missing_intervals})`,
  }));

  return buildPdfDocument({
    title: 'System Performance & Validation Report',
    subtitle: 'Testing Session Duration & 3-Minute Logging Interval Audit',
    sourceLabel: hasSim
      ? 'INCLUDES SIMULATED SESSIONS (ONLY GENUINE HARDWARE COUNTS TOWARD VALIDATION)'
      : 'GENUINE HARDWARE TESTING SESSIONS',
    isSimulated: hasSim,
    generatedAt,
    dateRange: 'All Recorded Sessions',
    summaryItems,
    columns,
    rows,
  });
}

module.exports = {
  buildPdfDocument,
  generateSensorPdf,
  generateSleepPdf,
  generateTestingPdf,
  formatDuration,
};
