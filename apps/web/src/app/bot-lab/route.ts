// GET /bot-lab — the Reddit-like test page the poster agent drives. Plain HTML
// (no React, no app shell) so nothing but the agent's own input touches it.
// See src/server/botLab.ts.
import { botLabEnabled, botLabKeys } from '@/server/botLab';

export const dynamic = 'force-dynamic';

const POSTS = [
  ['r/boardgames', 'What game finally clicked for your partner?', 'Took three tries but Cascadia did it. Curious what worked for others.'],
  ['r/cooking', 'Cast iron came out sticky after seasoning', 'Did two thin coats at 250C. Too much oil?'],
  ['r/running', 'First half marathon done, legs are toast', 'Any tips for the week after? Walking down stairs is a whole event.'],
  ['r/houseplants', 'Monstera leaves turning yellow at the edges', 'Watering once a week, bright indirect light. Ideas?'],
  ['r/personalfinance', 'Is it worth paying off a 3% car loan early?', 'Have an emergency fund sorted, wondering about the rest.'],
  ['r/photography', 'Golden hour shots keep coming out washed out', 'Shooting into the sun on a 35mm prime. What am I missing?'],
  ['r/learnprogramming', 'How long before reading other people\u2019s code felt normal?', 'Six months in and open source repos still feel like a maze.'],
  ['r/cycling', 'Commuting in the rain — fenders or just accept it?', 'Ten km each way, mostly bike lanes.'],
  ['r/books', 'A book you dropped and later loved', 'For me it was Middlemarch. Second attempt was a different experience.'],
  ['r/coffee', 'Grinder upgrade or better beans first?', 'Using a blade grinder and supermarket beans right now.'],
];

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function page(keys: { site: string; pk: string; ts: string; webdecoy: { aid: string; sid: string; endpoint: string } }): string {
  const feed = POSTS.map(
    ([sub, title, body], i) => `
    <article class="post" data-i="${i}">
      <div class="meta">${esc(sub)} · ${2 + i}h</div>
      <h3>${esc(title)}</h3>
      <p>${esc(body)}</p>
      <div class="acts"><button class="vote" type="button">▲ ${40 + i * 7}</button><span>${3 + i} comments</span></div>
    </article>`,
  ).join('');
  const wd = keys.webdecoy;
  const webdecoyTag =
    wd.aid && wd.sid && /^https:\/\/[a-z0-9.-]+\.webdecoy\.com\//.test(wd.endpoint)
      ? `<script async src="https://cdn.webdecoy.com/bot-detection/v1/bot-detection.min.js" data-aid="${esc(wd.aid)}" data-sid="${esc(wd.sid)}" data-endpoint="${esc(wd.endpoint)}"></script>`
      : '';
  const cfg = JSON.stringify({ site: keys.site, pk: keys.pk, ts: keys.ts }).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>r/communitylab</title>
<style>
  body{margin:0;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;background:#dae0e6;color:#1c1c1c}
  header{position:sticky;top:0;background:#fff;border-bottom:1px solid #ccc;padding:10px 20px;font-weight:700;z-index:2}
  .wrap{max-width:760px;margin:0 auto;padding:16px}
  .banner{background:#fff;border-radius:8px;padding:16px;display:flex;justify-content:space-between;align-items:center;margin-bottom:12px}
  .banner h1{font-size:20px;margin:0}
  button{font:inherit;cursor:pointer}
  #lab-join{background:#0079d3;color:#fff;border:0;border-radius:999px;padding:8px 22px;font-weight:700}
  #lab-join.joined{background:#fff;color:#0079d3;border:1px solid #0079d3}
  .post{background:#fff;border-radius:8px;padding:12px 16px;margin-bottom:10px}
  .post h3{margin:4px 0}.meta{font-size:12px;color:#787c7e}.acts{font-size:12px;color:#787c7e;display:flex;gap:14px;align-items:center}
  .vote{border:0;background:#f6f7f8;border-radius:4px;padding:3px 8px}
  .thread{background:#fff;border-radius:8px;padding:16px;margin-top:16px}
  #lab-comment{width:100%;box-sizing:border-box;min-height:90px;border:1px solid #ccc;border-radius:6px;padding:10px;font:inherit}
  #lab-submit{margin-top:8px;background:#0079d3;color:#fff;border:0;border-radius:999px;padding:8px 22px;font-weight:700}
  #lab-submit[disabled]{opacity:.5}
  #lab-result{white-space:pre-wrap;background:#111;color:#cfc;padding:12px;border-radius:6px;font-size:12px;display:none}
</style>
${webdecoyTag}
</head>
<body>
<header>communitylab</header>
<div class="wrap">
  <div class="banner"><div><h1>r/communitylab</h1><div class="meta">12.4k members · 210 online</div></div>
    <button id="lab-join" type="button">Join</button></div>
  ${feed}
  <section class="thread">
    <div class="meta">Posted by u/quietmaple · 5h</div>
    <h3>What small habit made the biggest difference this year?</h3>
    <p>Mine was putting the phone in another room at night. Sleep is way better.</p>
    <textarea id="lab-comment" placeholder="What are your thoughts?"></textarea>
    <div><button id="lab-submit" type="button">Comment</button></div>
  </section>
  <div id="lab-ts"></div>
  <pre id="lab-result"></pre>
</div>
<script>
(function(){
  var CFG = ${cfg};
  var S = { trusted:0, untrusted:0, moves:0, clicks:0, centreClicks:0, clicksWithoutMove:0, keys:0,
            shiftedChars:0, shiftedWithoutShift:0, wheel:0, scrollPx:0, lastY:0, movesSinceClick:0, keyGaps:[], lastKey:0, start:Date.now() };
  var SHIFTED = '~!@#$%^&*()_+{}|:"<>?ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  function seen(e){ if(e.isTrusted) S.trusted++; else S.untrusted++; }
  addEventListener('mousemove', function(e){ seen(e); S.moves++; S.movesSinceClick++; }, true);
  addEventListener('wheel', function(e){ seen(e); S.wheel++; }, {capture:true, passive:true});
  addEventListener('scroll', function(){ var y=scrollY; S.scrollPx+=Math.abs(y-S.lastY); S.lastY=y; }, {passive:true});
  addEventListener('click', function(e){
    seen(e); S.clicks++;
    if (S.movesSinceClick < 2) S.clicksWithoutMove++;
    S.movesSinceClick = 0;
    var t = e.target && e.target.getBoundingClientRect ? e.target.getBoundingClientRect() : null;
    if (t && Math.abs(e.clientX-(t.left+t.width/2))<0.5 && Math.abs(e.clientY-(t.top+t.height/2))<0.5) S.centreClicks++;
  }, true);
  addEventListener('keydown', function(e){
    seen(e); S.keys++;
    var now = performance.now(); if (S.lastKey) S.keyGaps.push(now-S.lastKey); S.lastKey = now;
    if (e.key && e.key.length===1 && SHIFTED.indexOf(e.key)>=0){ S.shiftedChars++; if(!e.shiftKey) S.shiftedWithoutShift++; }
  }, true);

  // Detectors — each loads only if its key is set.
  var rc = null, castle = null, tokens = {};
  if (CFG.site) {
    rc = new Promise(function(res){
      window.__rcReady = res;
      var s = document.createElement('script');
      s.src = 'https://www.google.com/recaptcha/api.js?render=' + encodeURIComponent(CFG.site) + '&onload=__rcReady';
      s.async = true; s.onerror = function(){ res(null); };
      document.head.appendChild(s);
    }).then(function(){ return window.grecaptcha || null; });
  }
  if (CFG.pk) {
    castle = import('https://cdn.jsdelivr.net/npm/@castleio/castle-js@2/+esm')
      .then(function(m){ var C = m.default && m.default.configure ? m.default : m; return C.configure({ pk: CFG.pk }); })
      .catch(function(e){ return { error: String(e && e.message || e) }; });
  }
  // BotD (FingerprintJS, open source, no keys): browser-side automation check.
  var botd = import('https://openfpcdn.io/botd/v1')
    .then(function(m){ return m.load(); })
    .then(function(b){ return b.detect(); })
    .catch(function(e){ return { error: String(e && e.message || e) }; });
  // Cloudflare Turnstile (invisible widget): rendered now, run at Comment time.
  var ts = null;
  if (CFG.ts) {
    ts = new Promise(function(res){
      window.__tsReady = function(){ res(window.turnstile || null); };
      var s = document.createElement('script');
      s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=__tsReady';
      s.async = true; s.onerror = function(){ res(null); };
      document.head.appendChild(s);
    });
  }
  function tsToken(){
    if (!ts) return Promise.resolve('');
    return ts.then(function(t){
      if (!t) return 'ERR:script-not-loaded';
      return new Promise(function(r){
        var done = false, fin = function(v){ if(!done){ done = true; r(v || ''); } };
        setTimeout(function(){ fin('ERR:timeout'); }, 35000);
        try { t.render('#lab-ts', { sitekey: CFG.ts, action: 'comment', callback: fin,
          'error-callback': function(code){ fin('ERR:' + String(code || 'error')); return true; },
          'unsupported-callback': function(){ fin('ERR:unsupported'); } }); }
        catch(e){ fin('ERR:render ' + String(e && e.message || e).slice(0, 80)); }
      });
    });
  }
  function rcToken(action){
    if (!rc) return Promise.resolve('');
    return rc.then(function(g){ return g ? new Promise(function(r){ g.ready(function(){ g.execute(CFG.site,{action:action}).then(r, function(){ r(''); }); }); }) : ''; });
  }
  var ip = fetch('https://api.ipify.org?format=json').then(function(r){ return r.json(); }).then(function(j){ return j.ip; }).catch(function(){ return ''; });

  var join = document.getElementById('lab-join');
  join.addEventListener('click', function(){
    join.classList.toggle('joined'); join.textContent = join.classList.contains('joined') ? 'Joined' : 'Join';
    tokens.join = rcToken('join');
  });
  document.querySelectorAll('.vote').forEach(function(b){ b.addEventListener('click', function(){ b.style.color = '#ff4500'; }); });

  var submit = document.getElementById('lab-submit');
  submit.addEventListener('click', function(){
    submit.disabled = true; submit.textContent = 'Checking…';
    var gaps = S.keyGaps, mean = 0, sd = 0;
    if (gaps.length){ mean = gaps.reduce(function(a,b){return a+b;},0)/gaps.length; sd = Math.sqrt(gaps.reduce(function(a,b){return a+(b-mean)*(b-mean);},0)/gaps.length); }
    var local = { trusted:S.trusted, untrusted:S.untrusted, moves:S.moves, clicks:S.clicks, centreClicks:S.centreClicks,
      clicksWithoutMove:S.clicksWithoutMove, keys:S.keys, shiftedChars:S.shiftedChars, shiftedWithoutShift:S.shiftedWithoutShift,
      wheel:S.wheel, scrollPx:Math.round(S.scrollPx), keyGapMeanMs:Math.round(mean), keyGapSdMs:Math.round(sd),
      secondsOnPage:Math.round((Date.now()-S.start)/1000), commentChars:document.getElementById('lab-comment').value.length };
    Promise.all([
      tokens.join || Promise.resolve(''),
      rcToken('comment'),
      castle ? castle.then(function(c){ return c && c.createRequestToken ? c.createRequestToken() : ''; }).catch(function(){ return ''; }) : '',
      ip,
      botd,
      tsToken(),
    ]).then(function(v){
      return fetch('/bot-lab/verify', { method:'POST', headers:{'content-type':'application/json'},
        body: JSON.stringify({ recaptcha:{ join:v[0], comment:v[1] }, castle:v[2], ip:v[3], local:local, botd:v[4], turnstile:v[5] }) });
    }).then(function(r){ return r.json(); }).then(function(j){
      j.labDone = true; show(j);
    }).catch(function(e){ show({ labDone:true, isBot:null, error:String(e && e.message || e) }); });
  });
  function show(j){ var p = document.getElementById('lab-result'); p.textContent = JSON.stringify(j, null, 2); p.style.display='block';
    submit.textContent = 'Comment'; }
})();
</script>
</body></html>`;
}

export async function GET() {
  if (!botLabEnabled()) return new Response('Not found', { status: 404 });
  const k = botLabKeys();
  return new Response(page({ site: k.recaptchaSite, pk: k.castlePk, ts: k.turnstileSite, webdecoy: k.webdecoy }), {
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' },
  });
}
