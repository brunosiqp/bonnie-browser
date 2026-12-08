import { COOKIE_PREF_COOKIE, SITE_NAME } from "./constants.js";

export function esc(value: unknown): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface PageOptions {
  title: string;
  body: string;
  /** Path (with query) of the current page, used by the cookie banner fallback form. */
  path: string;
  /** Whether a cookie preference is already stored. */
  hasCookiePreference: boolean;
  /** Signed-in e-mail, if any. */
  sessionEmail?: string;
  /** Extra inline script appended at the end of the body. */
  script?: string;
}

const STYLE = `
body{font-family:system-ui,sans-serif;margin:0;color:#1b1f24;background:#f6f7f9;line-height:1.5}
header.site{background:#1f3a5f;color:#fff;padding:12px 24px;display:flex;gap:16px;align-items:center;flex-wrap:wrap}
header.site a{color:#fff}
main{max-width:860px;margin:24px auto;padding:24px;background:#fff;border:1px solid #d8dde3;border-radius:6px}
label{display:block;margin-top:12px;font-weight:600}
fieldset{margin-top:12px}
fieldset label{font-weight:400;margin-top:4px}
input[type=text],input[type=email],input[type=password],input[type=date],select,textarea{display:block;width:100%;max-width:420px;padding:6px 8px;font:inherit;box-sizing:border-box}
button{margin-top:16px;padding:8px 16px;font:inherit;cursor:pointer}
table{border-collapse:collapse;width:100%}
th,td{border:1px solid #d8dde3;padding:4px 8px;text-align:left}
[role=alert]{color:#a40e26;font-weight:600}
code,pre{background:#eef1f4;padding:2px 4px;border-radius:3px}
pre{padding:8px;overflow:auto}
#cookie-banner{position:fixed;left:0;right:0;bottom:0;background:#fff8d6;border-top:1px solid #c9b458;padding:12px 24px;display:flex;gap:12px;align-items:center;flex-wrap:wrap}
#cookie-banner form{display:flex;gap:8px;margin:0}
#cookie-banner button{margin-top:0}
.captcha-box{display:inline-flex;align-items:center;gap:8px;margin-top:16px;padding:16px 20px;border:1px solid #8a94a0;border-radius:4px;background:#fafbfc;cursor:pointer;font-weight:600}
.captcha-box input:disabled{pointer-events:none}
`;

const BANNER_SCRIPT = `
(function(){
  var banner=document.getElementById('cookie-banner');
  if(!banner)return;
  banner.addEventListener('submit',function(event){
    var submitter=event.submitter;
    var choice=submitter&&submitter.value?submitter.value:'rejected';
    event.preventDefault();
    document.cookie='${COOKIE_PREF_COOKIE}='+choice+'; Path=/; Max-Age=31536000; SameSite=Lax';
    banner.remove();
  });
})();
`;

function cookieBanner(path: string): string {
  return `<div id="cookie-banner" data-testid="cookie-banner" role="region" aria-label="Cookie consent">
  <p id="cookie-banner-text">${esc(SITE_NAME)} uses cookies to remember your preferences.</p>
  <form method="post" action="/cookie-consent" aria-describedby="cookie-banner-text">
    <input type="hidden" name="return" value="${esc(path)}">
    <button type="submit" name="choice" value="accepted" data-testid="cookie-accept">Accept cookies</button>
    <button type="submit" name="choice" value="rejected" data-testid="cookie-reject">Reject cookies</button>
  </form>
</div>`;
}

export function renderPage(options: PageOptions): string {
  const session = options.sessionEmail
    ? `<span data-testid="nav-session">Signed in as ${esc(options.sessionEmail)}</span> <a href="/logout" data-testid="nav-logout">Log out</a>`
    : `<a href="/login" data-testid="nav-login">Log in</a>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(options.title)} - ${esc(SITE_NAME)}</title>
<style>${STYLE}</style>
</head>
<body>
<header class="site" role="banner">
  <strong data-testid="site-name">${esc(SITE_NAME)}</strong>
  <nav aria-label="Primary"><a href="/" data-testid="nav-home">Home</a></nav>
  <span style="margin-left:auto">${session}</span>
</header>
<main id="main" data-testid="main">
<h1 data-testid="page-title">${esc(options.title)}</h1>
${options.body}
</main>
${options.hasCookiePreference ? "" : cookieBanner(options.path)}
<script>${BANNER_SCRIPT}</script>
${options.script ? `<script>${options.script}</script>` : ""}
</body>
</html>`;
}
