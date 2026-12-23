import L from 'leaflet';
import '@elfalem/leaflet-curve';

interface StatusRes {
  args: string,
  cpu: string,
  ip: string,
  lport: number,
  rport: number,
  pid: string,
  rss: string,
  time: string,
  more: {
    addr: string,
    city: string,
    country: string,
    isp: string,
    latitude?: number | string,
    longitude?: number | string,
  }
};

interface IpSummary {
  ip: string,
  count: number,
  localPorts: number[],
  durations: number[],
};

/**
 * Server location
 */
const SERVER_LOC: [number, number] = [22.362482, 114.119047];
const ABUSEIPDB_ENDPOINT = 'https://api.abuseipdb.com/api/v2/report';
const ABUSEIPDB_BULK_ENDPOINT = 'https://api.abuseipdb.com/api/v2/bulk-report';
const DEFAULT_ABUSEIPDB_CATEGORIES = '14,18,23';
const MAX_BULK_REPORTS = 9999;

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function summarizeBots(bots: Array<StatusRes>): Array<IpSummary> {
  const summaries = new Map<string, IpSummary>();
  for (const bot of bots) {
    let summary = summaries.get(bot.ip);
    if (!summary) {
      summary = { ip: bot.ip, count: 0, localPorts: [], durations: [] };
      summaries.set(bot.ip, summary);
    }
    summary.count++;
    if (!summary.localPorts.includes(bot.lport)) summary.localPorts.push(bot.lport);
    const duration = Number(bot.time);
    if (Number.isFinite(duration) && duration >= 0) summary.durations.push(Math.floor(duration));
  }
  return [...summaries.values()].sort((a, b) => b.count - a.count || a.ip.localeCompare(b.ip));
}

function formatDuration(seconds: number): string {
  let remaining = Math.max(0, Math.floor(seconds));
  const units: Array<[string, number]> = [
    ['d', 86400],
    ['h', 3600],
    ['m', 60],
    ['s', 1],
  ];
  const parts: string[] = [];
  for (const [label, size] of units) {
    const amount = Math.floor(remaining / size);
    if (amount > 0) parts.push(`${amount}${label}`);
    remaining %= size;
  }
  return parts.join(' ') || '0s';
}

function normalizeCategories(value: string): string | null {
  const tokens = value.split(',').map(item => item.trim()).filter(Boolean);
  if (!tokens.length || tokens.some(id => !/^\d+$/.test(id))) return null;
  const ids = tokens.map(Number);
  if (ids.some(id => !Number.isSafeInteger(id) || id < 1 || id > 23)) return null;
  return [...new Set(ids)].sort((a, b) => a - b).join(',');
}

function makeReportComment(summary: IpSummary): string {
  const connection = summary.count === 1 ? 'connection' : 'connections';
  const port = summary.localPorts.length === 1 ? 'port' : 'ports';
  const ports = [...summary.localPorts].sort((a, b) => a - b).join(', ');
  const durations = [...summary.durations].sort((a, b) => a - b);
  const durationNote = durations.length
    ? `; active for ${formatDuration(durations[0])}${durations[0] === durations[durations.length - 1] ? '' : ` to ${formatDuration(durations[durations.length - 1])}`} at observation`
    : '';
  return `observed ${summary.count} ${connection} to honeypot ${port} ${ports}${durationNote}`;
}

function csvQuote(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function makeAbuseIpdbCommand(ip: string, categories: string, comment: string): string {
  const command = [
    `curl --fail-with-body ${shellQuote(ABUSEIPDB_ENDPOINT)}`,
    `  --data-urlencode ${shellQuote(`ip=${ip}`)}`,
    `  --data-urlencode ${shellQuote(`categories=${categories}`)}`,
  ];
  const safeComment = comment.replace(/\s+/g, ' ').trim().slice(0, 1024);
  if (safeComment) command.push(`  --data-urlencode ${shellQuote(`comment=${safeComment}`)}`);
  command.push(
    '  -H "Key: $key"',
    `  -H ${shellQuote('Accept: application/json')}`,
  );
  return [
    '(',
    'set -eu',
    "printf 'AbuseIPDB API key: ' >&2",
    'IFS= read -r -s key',
    "printf '\\n' >&2",
    'test -n "$key" || { printf "API key is required\\n" >&2; exit 1; }',
    command.join(' ' + '\\' + '\n'),
    ')',
  ].join('\n');
}

function makeBatchAbuseIpdbCommand(summaries: Array<IpSummary>, categories: string): string {
  const reportDate = new Date().toISOString();
  const rows = summaries.slice(0, MAX_BULK_REPORTS).map(summary => [
    csvQuote(summary.ip),
    csvQuote(categories),
    csvQuote(reportDate),
    csvQuote(makeReportComment(summary)),
  ].join(','));
  const curl = [
    `curl --fail-with-body ${shellQuote(ABUSEIPDB_BULK_ENDPOINT)}`,
    '  --form "csv=@$csv"',
    '  -H "Key: $key"',
    `  -H ${shellQuote('Accept: application/json')}`,
  ].join(' ' + '\\' + '\n');
  return [
    '(',
    'set -eu',
    "printf 'AbuseIPDB API key: ' >&2",
    'IFS= read -r -s key',
    "printf '\\n' >&2",
    'test -n "$key" || { printf "API key is required\\n" >&2; exit 1; }',
    'csv=$(mktemp "${TMPDIR:-/tmp}/honeypot-abuseipdb.XXXXXX")',
    'trap \'rm -f "$csv"\' EXIT',
    'cat >"$csv" <<\'HONEYPOT_ABUSEIPDB_CSV\'',
    'IP,Categories,ReportDate,Comment',
    ...rows,
    'HONEYPOT_ABUSEIPDB_CSV',
    curl,
    ')',
  ].join('\n') + '\n';
}

export class HoneypotMap {
  #map: L.Map;
  #curveLayer: L.LayerGroup;
  #updateReports: (bots: Array<StatusRes>) => void = () => {};
  #lastBots: Array<StatusRes> = [];

  constructor(containerId: string) {
    // init msp
    this.#map = L.map(containerId, {
      center: SERVER_LOC,
      //worldCopyJump: true,
      zoom: 2,
      maxBounds: L.latLngBounds(
        [-90, SERVER_LOC[1] - 180 - 45],
        [90, SERVER_LOC[1] + 180 + 45]
      ),
      fadeAnimation: true,
    }).setView(SERVER_LOC, 2);

    // tile layer
    L.tileLayer('https://{s}.osmtileproxy.sess.dn42/{z}/{x}/{y}.png', {
      maxZoom: 19,
      minZoom: 2,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors | &copy; SESS.DN42 <a href="https://github.com/SessionHu/honeypot-viewer">Honeypot Viewer</a>',
      detectRetina: true,
      updateWhenIdle: true,
      subdomains: 'abcd',
    }).addTo(this.#map);
    // layer for curve and bot markers
    this.#curveLayer = L.layerGroup().addTo(this.#map);
    document.body.append(this.createReportPanel());
    // server marker
    L.marker(SERVER_LOC, {
      icon: honeyIcon
    }).bindPopup('HoneyPot Central \u{1f36f}').addTo(this.#map);
  }

  /**
   * Draw dashed curve between two points
   */
  private drawCurve(from: [number, number], to: [number, number]) {
    // calc control point
    const midLat = (from[0] + to[0]) / 2;
    const midLng = (from[1] + to[1]) / 2;
    // offset
    const cp: [number, number] = [
      midLat + (to[1] - from[1]) * 0.1,
      midLng - (to[0] - from[0]) * 0.1
    ];
    // draw
    const pathData = ['M', from, 'Q', cp, to];
    const curve = L.curve(pathData as any, {
      color: '#ffc0cb',
      weight: 4,
      opacity: .9,
      fill: false,
      dashArray: '4, 8', // 漂亮的呼吸虚线效果
      animate: { duration: 2000, iterations: Infinity } // 部分版本支持原生动画
    });
    this.#curveLayer.addLayer(curve);
  }

  private createReportPanel(): HTMLElement {
    const panel = document.createElement('section');
    panel.className = 'abuse-report-panel';

    const header = document.createElement('div');
    header.className = 'abuse-report-panel-header';

    const title = document.createElement('h2');
    title.textContent = 'AbuseIPDB batch reports';

    const toggle = document.createElement('button');
    toggle.className = 'abuse-report-panel-toggle';
    toggle.type = 'button';
    toggle.textContent = '▤';
    toggle.setAttribute('aria-label', 'Open AbuseIPDB batch reports');
    toggle.setAttribute('aria-expanded', 'false');
    toggle.setAttribute('aria-controls', 'abuse-report-content');
    toggle.title = 'Open AbuseIPDB batch reports';

    const content = document.createElement('div');
    content.id = 'abuse-report-content';
    content.hidden = true;

    const help = document.createElement('p');
    help.textContent = 'grouped by source IP and sorted by observed connection count';

    const categoriesLabel = document.createElement('label');
    categoriesLabel.textContent = 'categories';
    const categories = document.createElement('input');
    categories.type = 'text';
    categories.value = DEFAULT_ABUSEIPDB_CATEGORIES;
    categories.placeholder = '14,18,23';
    categories.inputMode = 'numeric';
    categories.autocomplete = 'off';
    categoriesLabel.append(categories);

    const hint = document.createElement('small');
    hint.textContent = '14 port scan · 18 brute-force · 23 targeted IoT';

    const list = document.createElement('ol');
    const command = document.createElement('textarea');
    command.readOnly = true;
    command.rows = 8;
    command.spellcheck = false;

    const copy = document.createElement('button');
    copy.type = 'button';
    copy.textContent = 'copy batch command';
    copy.disabled = true;

    const status = document.createElement('span');

    const render = (bots: Array<StatusRes>) => {
      const summaries = summarizeBots(bots);
      const selected = summaries.slice(0, MAX_BULK_REPORTS);
      list.replaceChildren(...selected.map(summary => {
        const item = document.createElement('li');
        item.textContent = `${summary.ip}: ${summary.count} connection${summary.count === 1 ? '' : 's'}`;
        return item;
      }));
      const normalized = normalizeCategories(categories.value);
      command.value = normalized && selected.length
        ? makeBatchAbuseIpdbCommand(selected, normalized)
        : '';
      copy.disabled = !normalized || !selected.length;
      if (!normalized) {
        status.textContent = 'enter one or more category IDs separated by commas';
      } else if (!selected.length) {
        status.textContent = 'no active connections';
      } else if (summaries.length > selected.length) {
        status.textContent = `showing the top ${selected.length} of ${summaries.length} source IPs`;
      } else {
        status.textContent = `${selected.length} source IP${selected.length === 1 ? '' : 's'}`;
      }
    };

    this.#updateReports = render;
    categories.addEventListener('input', () => render(this.#lastBots));
    copy.addEventListener('click', async () => {
      try {
        if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
        await navigator.clipboard.writeText(command.value);
        status.textContent = 'copied';
      } catch (error) {
        console.error(error);
        command.focus();
        command.select();
        status.textContent = 'select and copy the command manually';
      }
    });

    header.append(title, toggle);
    content.append(help, categoriesLabel, hint, list, command, copy, status);
    panel.append(header, content);
    toggle.addEventListener('click', () => {
      const isCollapsed = panel.classList.toggle('is-collapsed');
      content.hidden = isCollapsed;
      toggle.textContent = isCollapsed ? '▤' : '×';
      toggle.setAttribute('aria-expanded', String(!isCollapsed));
      toggle.title = isCollapsed ? 'Open AbuseIPDB batch reports' : 'Hide AbuseIPDB batch reports';
      toggle.setAttribute(
        'aria-label',
        isCollapsed ? 'Open AbuseIPDB batch reports' : 'Hide AbuseIPDB batch reports',
      );
    });
    panel.classList.add('is-collapsed');
    render([]);
    return panel;
  }

  private createPopup(bot: StatusRes): HTMLElement {
    const wrapper = document.createElement('div');
    wrapper.className = 'abuse-report-popup';

    const details = document.createElement('pre');
    details.textContent = JSON.stringify(bot, null, 2);

    const categoriesLabel = document.createElement('label');
    categoriesLabel.textContent = 'AbuseIPDB categories';
    categoriesLabel.htmlFor = `abuse-categories-${bot.pid}`;

    const categories = document.createElement('input');
    categories.id = categoriesLabel.htmlFor;
    categories.type = 'text';
    categories.value = DEFAULT_ABUSEIPDB_CATEGORIES;
    categories.placeholder = '14,18,23';
    categories.inputMode = 'numeric';
    categories.autocomplete = 'off';

    const commentLabel = document.createElement('label');
    commentLabel.textContent = 'comment';
    commentLabel.htmlFor = `abuse-comment-${bot.pid}`;

    const comment = document.createElement('textarea');
    comment.id = commentLabel.htmlFor;
    comment.rows = 3;
    comment.maxLength = 1024;
    const duration = Number(bot.time);
    const durationNote = Number.isFinite(duration) && duration >= 0
      ? `; active for ${formatDuration(duration)} at observation`
      : '';
    comment.value = `observed connection to honeypot port ${bot.lport} from remote port ${bot.rport}${durationNote}`;

    const command = document.createElement('textarea');
    command.readOnly = true;
    command.rows = 8;
    command.spellcheck = false;

    const copy = document.createElement('button');
    copy.type = 'button';
    copy.textContent = 'copy command';

    const status = document.createElement('span');

    const updateCommand = () => {
      const normalized = normalizeCategories(categories.value);
      command.value = normalized ? makeAbuseIpdbCommand(bot.ip, normalized, comment.value) : '';
      copy.disabled = !normalized;
      status.textContent = normalized ? '' : 'enter one or more category IDs separated by commas';
    };

    categories.addEventListener('input', updateCommand);
    comment.addEventListener('input', updateCommand);
    copy.addEventListener('click', async () => {
      try {
        if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
        await navigator.clipboard.writeText(command.value);
        status.textContent = 'copied';
      } catch (error) {
        console.error(error);
        command.focus();
        command.select();
        status.textContent = 'select and copy the command manually';
      }
    });

    updateCommand();
    wrapper.append(details, categoriesLabel, categories, commentLabel, comment, command, copy, status);
    return wrapper;
  }

  /**
   * Draw curve and points
   */
  public renderBots(bots: Array<StatusRes>) {
    this.#lastBots = bots;
    this.#updateReports(bots);
    this.#curveLayer.clearLayers();
    for (const bot of bots) {
      bot.more.longitude = Number(bot.more.longitude);
      bot.more.latitude = Number(bot.more.latitude);
      if (isNaN(bot.more.longitude) || isNaN(bot.more.latitude)) continue;
      // the Earth is not flat
      if (Math.abs(bot.more.longitude - SERVER_LOC[1]) > 180) {
        if (bot.more.longitude > SERVER_LOC[1]) bot.more.longitude -= 360;
        else bot.more.longitude += 360;
      }
      // draw
      L.circleMarker([
        bot.more.latitude, bot.more.longitude
      ], { radius: 3, color: '#ffc0cb' }).bindPopup(this.createPopup(bot)).addTo(this.#curveLayer);
      this.drawCurve(SERVER_LOC, [
        bot.more.latitude, bot.more.longitude
      ]);
    }
  }
}

const honeyIcon = L.divIcon({
  html: '<span style="font-size: 24px; line-height: 1;">&#x1f36f;</span>',
  className: 'honeypot-icon', // clear default styles
  iconSize: [30, 30],
  iconAnchor: [15, 15]
});

// init
const myApp = new HoneypotMap('map');
const REFRESH_INTERVAL_MS = 4 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15 * 1000;
const MAX_RETRY_DELAY_MS = 60 * 1000;
let retryDelayMs = 5 * 1000;

function isStatusRes(value: unknown): value is StatusRes {
  if (typeof value !== 'object' || value === null || !('more' in value)) return false;
  const more = value.more;
  if (typeof more !== 'object' || more === null) return false;
  return (!('latitude' in more) || typeof more.latitude === 'number' || typeof more.latitude === 'string')
    && (!('longitude' in more) || typeof more.longitude === 'number' || typeof more.longitude === 'string');
}

async function refreshStatus() {
  let nextDelayMs = REFRESH_INTERVAL_MS;
  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch('/cgi-bin/status', {
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`Status request failed: HTTP ${response.status}`);
    }
    const bots: unknown = await response.json();
    if (!Array.isArray(bots) || !bots.every(isStatusRes)) {
      throw new Error('Invalid status response: expected an array of bot records');
    }

    myApp.renderBots(bots as Array<StatusRes>);
    retryDelayMs = 5 * 1000;
  } catch (e) {
    console.error(e);
    nextDelayMs = retryDelayMs;
    retryDelayMs = Math.min(retryDelayMs * 2, MAX_RETRY_DELAY_MS);
  } finally {
    window.clearTimeout(timeoutId);
  }
  window.setTimeout(refreshStatus, nextDelayMs);
}

refreshStatus();
