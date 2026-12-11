/**
 * The live view page. It is a static shell: the session id comes from the path
 * and the token from the query string, so nothing user-controlled is ever
 * interpolated into the markup. Scripts and styles are allowed by nonce only.
 */

const STYLE = `
html,body{margin:0;height:100%;background:#111;color:#ddd;font:13px system-ui,sans-serif;overflow:hidden}
#stage{position:fixed;inset:0;display:flex;align-items:center;justify-content:center}
canvas{max-width:100%;max-height:100%;outline:none;background:#000}
#status{position:fixed;left:8px;bottom:8px;padding:3px 8px;border-radius:4px;background:rgba(0,0,0,.6)}
#status.hidden{display:none}
`;

const SCRIPT = `
(() => {
  'use strict';
  const canvas = document.getElementById('screen');
  const status = document.getElementById('status');
  const context = canvas.getContext('2d');
  const parts = location.pathname.split('/').filter(Boolean);
  const sessionId = parts[1];
  const token = new URLSearchParams(location.search).get('token') || '';
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  const socket = new WebSocket(scheme + '://' + location.host + '/live/' + encodeURIComponent(sessionId) + '/ws?token=' + encodeURIComponent(token));
  socket.binaryType = 'blob';
  let readOnly = true;
  let device = { width: 0, height: 0 };
  let drawing = false;
  let queued = null;

  const say = (text) => { status.textContent = text; status.classList.toggle('hidden', !text); };
  const send = (message) => { if (!readOnly && socket.readyState === 1) socket.send(JSON.stringify(message)); };

  async function draw(blob) {
    if (drawing) { queued = blob; return; }
    drawing = true;
    try {
      const bitmap = await createImageBitmap(blob);
      if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
      }
      context.drawImage(bitmap, 0, 0);
      bitmap.close();
    } catch (error) { /* skip a broken frame */ }
    drawing = false;
    if (queued) { const next = queued; queued = null; draw(next); }
  }

  socket.addEventListener('open', () => say('Connected'));
  socket.addEventListener('close', () => say('Disconnected'));
  socket.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') { say(''); draw(event.data); return; }
    let message;
    try { message = JSON.parse(event.data); } catch (error) { return; }
    if (message.type === 'hello') { readOnly = !!message.readOnly; canvas.tabIndex = readOnly ? -1 : 0; }
    else if (message.type === 'meta') { device = { width: message.deviceWidth, height: message.deviceHeight }; }
  });

  const point = (event) => {
    const rect = canvas.getBoundingClientRect();
    const width = device.width || canvas.width;
    const height = device.height || canvas.height;
    return {
      x: Math.round((event.clientX - rect.left) / rect.width * width),
      y: Math.round((event.clientY - rect.top) / rect.height * height),
    };
  };
  const modifiers = (event) => (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
  const buttons = ['left', 'middle', 'right'];

  canvas.addEventListener('mousemove', (event) => send({ type: 'mouse', action: 'move', ...point(event), modifiers: modifiers(event) }));
  canvas.addEventListener('mousedown', (event) => {
    canvas.focus();
    send({ type: 'mouse', action: 'down', ...point(event), button: buttons[event.button] || 'left', clickCount: event.detail || 1, modifiers: modifiers(event) });
    event.preventDefault();
  });
  canvas.addEventListener('mouseup', (event) => {
    send({ type: 'mouse', action: 'up', ...point(event), button: buttons[event.button] || 'left', clickCount: event.detail || 1, modifiers: modifiers(event) });
    event.preventDefault();
  });
  canvas.addEventListener('contextmenu', (event) => event.preventDefault());
  canvas.addEventListener('wheel', (event) => {
    send({ type: 'wheel', ...point(event), deltaX: event.deltaX, deltaY: event.deltaY, modifiers: modifiers(event) });
    event.preventDefault();
  }, { passive: false });
  const key = (action) => (event) => {
    if (readOnly) return;
    send({ type: 'key', action, key: event.key, code: event.code, keyCode: event.keyCode, modifiers: modifiers(event) });
    event.preventDefault();
  };
  canvas.addEventListener('keydown', key('down'));
  canvas.addEventListener('keyup', key('up'));
  canvas.addEventListener('paste', (event) => {
    const text = event.clipboardData && event.clipboardData.getData('text');
    if (text) send({ type: 'text', text });
    event.preventDefault();
  });
})();
`;

export interface LiveViewPage {
  html: string;
  headers: Record<string, string>;
}

/**
 * Builds the page and its response headers.
 * @param frameAncestors values for the CSP `frame-ancestors` directive: the
 * origins that may embed the page. Only the page's own origin by default.
 */
export function renderLiveViewPage(
  nonce: string,
  host: string,
  frameAncestors: string[] = ["'self'"],
): LiveViewPage {
  // `host` is the already validated Host header; anything unexpected falls back to 'self' only.
  const socketSources = /^[a-z0-9.\-[\]:]+$/i.test(host) ? ` ws://${host} wss://${host}` : '';
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Bonnie live view</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<div id="stage"><canvas id="screen" width="1280" height="720" tabindex="0"></canvas></div>
<div id="status">Connecting…</div>
<script nonce="${nonce}">${SCRIPT}</script>
</body>
</html>
`;
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "img-src blob: data:",
    `connect-src 'self'${socketSources}`,
    "base-uri 'none'",
    "form-action 'none'",
    `frame-ancestors ${frameAncestors.join(' ') || "'none'"}`,
  ].join('; ');
  return {
    html,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': csp,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'cross-origin',
    },
  };
}
