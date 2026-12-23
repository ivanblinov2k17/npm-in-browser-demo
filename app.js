/* global SharedArrayBuffer, Atomics, CodeMirror */
const SAB_BYTES = 16 * 1024 * 1024;
const DATA_OFFSET = 64;
const THEME_CSS_URL = 'demo-assets/dx.fluent.blue.light.css';
const PROFILE_KEY = 'prebuild-profile:colorbox';
// server.mjs при отдаче index.html инжектит window.__BACKEND__ = 'server';
// на статическом хостинге (GitHub Pages) этой инъекции нет — работаем через CDN.
// Для задеплоенного server.mjs можно также добавить ?backend=server.
const LOCAL_BACKEND =
  window.__BACKEND__ === 'server' ||
  new URLSearchParams(location.search).get('backend') === 'server';

// Точные версии — как в Site.currentDemo.packages. Диапазон тоже можно.
const VERSIONS = {
  react: '17.0.2',
  'react-dom': '17.0.2',
  devextreme: '26.1.6',
  'devextreme-react': '26.1.6',
  'date-fns': '^4.1.0',
};

// Стартовый профиль (если localStorage пуст) — то, что нужно ColorBox-демо.
const SEED_PROFILE = [
  'react@17.0.2',
  'react-dom@17.0.2',
  'devextreme@26.1.6',
  'devextreme-react@26.1.6',
  'object-assign@4.1.1',
  'scheduler@0.20.2',
  'inferno@8.2.3',
  'inferno-create-element@8.2.3',
  '@babel/runtime@7.29.13',
];

const state = {
  phase: 'boot',
  mode: null,
  backend: null, // 'server' (registry-прокси) | 'static' (GitHub Pages + CDN)
  isolated: false,
  sab: null,
  prebuild: null,
  renderMs: null,
  demoLoadedMs: null,
  inBrowser: null,
  runs: [],
  packages: [],
  error: null,
};
window.__state = state;
const tBoot = performance.now();

const el = {
  badges: document.getElementById('badges'),
  stats: document.getElementById('stats'),
  log: document.getElementById('log'),
  demo: document.getElementById('demo'),
  tabs: document.getElementById('tabs'),
  editor: document.getElementById('editor'),
  run: document.getElementById('run'),
  addDatefns: document.getElementById('add-datefns'),
  reset: document.getElementById('reset'),
};

const docs = {};
let activeFile = 'App.js';
let cm = null;
let styles = '';
let original = {};
let worker = null;
let ctrl = null;
let sab = null;
let requestId = 0;
let buildStart = 0;
let pendingReason = null;
let busy = false;

function log(msg, data) {
  el.log.textContent += (data ? `${msg} ${JSON.stringify(data)}` : msg) + '\n';
  el.log.scrollTop = el.log.scrollHeight;
}

function badge(text, kind) {
  const b = document.createElement('span');
  b.className = 'badge' + (kind ? ' ' + kind : '');
  b.textContent = text;
  el.badges.appendChild(b);
}

function renderBadges() {
  el.badges.innerHTML = '';
  badge(`mode: ${state.mode || '…'}`, state.mode === 'sab' ? 'on' : '');
  if (state.backend) badge(`backend: ${state.backend === 'static' ? 'static CDN' : 'proxy'}`, state.backend === 'server' ? 'on' : 'warn');
  badge(`isolated: ${state.isolated}`, state.isolated ? 'on' : 'off');
  badge(`SAB: ${state.sab || 'undefined'}`, state.sab ? 'on' : 'off');
  if (state.prebuild) {
    badge(state.prebuild.cached ? 'prebuild: cache-hit' : 'prebuild: built', state.prebuild.cached ? 'on' : 'warn');
  }
  if (state.inBrowser) badge('in-browser: ready', 'on');
}

function renderStats() {
  const rows = [];
  if (state.prebuild) {
    rows.push(['пребандл (сервер)', `${state.prebuild.ms} ms${state.prebuild.cached ? ' кеш' : ''}`]);
    rows.push(['пребандл, всего', `${state.prebuild.totalMs} ms`]);
    rows.push(['размер пребандла', `${(state.prebuild.bytes / 1024).toFixed(0)} KB`]);
  }
  if (state.renderMs != null) rows.push(['первый рендер (fetch)', `${Math.round(state.renderMs)} ms`]);
  if (state.demoLoadedMs != null) rows.push(['демо отрисовано', `${state.demoLoadedMs} ms`]);
  if (state.inBrowser) {
    rows.push(['сборка в браузере', `${state.inBrowser.ms} ms`]);
    rows.push(['файлов в графе', state.inBrowser.stats.inputFiles]);
  }
  if (state.runs.length) {
    const last = state.runs[state.runs.length - 1];
    rows.push(['последний Run', `${last.ms} ms`]);
    rows.push(['файлов из сети / OPFS', `${last.stats.filesLoaded} / ${last.stats.opfsHits}`]);
  }
  if (state.packages.length) rows.push(['пакетов', state.packages.length]);
  el.stats.innerHTML = rows.map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`).join('');
}

// ------------------------------------------------------------------ editor

function renderTabs() {
  el.tabs.innerHTML = '';
  for (const name of Object.keys(docs)) {
    const t = document.createElement('button');
    t.className = 'tab' + (name === activeFile ? ' active' : '');
    if (docs[name] !== original[name]) t.classList.add('modified');
    t.textContent = name;
    t.onclick = () => switchFile(name);
    el.tabs.appendChild(t);
  }
}

function switchFile(name) {
  if (cm) docs[activeFile] = cm.getValue();
  activeFile = name;
  if (cm) cm.setValue(docs[name] || '');
  renderTabs();
}

function initEditor() {
  cm = CodeMirror(el.editor, {
    value: docs[activeFile],
    mode: 'javascript',
    lineNumbers: true,
    tabSize: 2,
    indentUnit: 2,
    viewportMargin: Infinity,
  });
  cm.on('change', () => {
    docs[activeFile] = cm.getValue();
    renderTabs();
  });
  renderTabs();
}

// ------------------------------------------------------------------- demo

function setDemo(js) {
  const safe = js.replace(/<\/script/gi, '<\\/script');
  el.demo.srcdoc = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<link rel="stylesheet" href="${THEME_CSS_URL}">
<style>${styles}</style>
</head><body class="dx-viewport"><div class="demo-container"><div id="app"></div></div>
<script>${safe}</script></body></html>`;
}

// --------------------------------------------------------------- prebuild

function toVfs(map) {
  return { '/vfs/app/App.js': map['App.js'], '/vfs/app/index.js': map['index.js'] };
}

// Серверный пребандл ждёт обычные имена файлов (он пишет их в src/).
function toFiles(map) {
  return { 'App.js': map['App.js'], 'index.js': map['index.js'] };
}

function profile() {
  let list = null;
  try {
    list = JSON.parse(localStorage.getItem(PROFILE_KEY) || 'null');
  } catch {
    list = null;
  }
  const arr = Array.isArray(list) && list.length ? list : SEED_PROFILE;
  return arr.map((s) => {
    const i = s.lastIndexOf('@');
    return { name: s.slice(0, i), version: s.slice(i + 1) };
  });
}

function learnProfile(packages) {
  if (!packages || !packages.length) return;
  try {
    localStorage.setItem(PROFILE_KEY, JSON.stringify(packages));
  } catch {
    /* ignore */
  }
}

function requestServerPrebuild(files) {
  if (!LOCAL_BACKEND) return null;
  return fetch('prebuild', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sources: files, packages: profile() }),
  }).then(async (res) => {
    const ct = res.headers.get('content-type') || '';
    if (!res.ok || !ct.includes('javascript')) throw new Error(`prebuild ${res.status}`);
    const js = await res.text();
    return {
      js,
      meta: {
        hash: res.headers.get('X-Prebuild-Hash'),
        cached: res.headers.get('X-Prebuild-Cached') === 'true',
        ms: Number(res.headers.get('X-Prebuild-Ms') || 0),
        totalMs: Number(res.headers.get('X-Prebuild-TotalMs') || 0),
      },
    };
  });
}

async function renderPrebuilt(files) {
  const t0 = performance.now();
  let js = null;
  let meta = null;
  let source = 'static';
  state.backend = LOCAL_BACKEND ? 'server' : 'static';

  // На серверном бэкенде параллельно просим /prebuild, чтобы прогреть .cache
  // (на холодном Render это может занять десятки секунд — не блокируем первый кадр).
  const serverJob = requestServerPrebuild(files);
  if (serverJob) {
    serverJob.then(
      (r) => log(`prebuild warm: сервер ${r.meta.ms} ms, ${r.meta.cached ? 'кеш' : 'сборка'}, всего ${r.meta.totalMs} ms`),
      () => {}
    );
  }

  // 1) быстрый путь: готовый статический бандл для стартовых исходников
  try {
    const res = await fetch('prebuild/colorbox.js');
    if (!res.ok) throw new Error(`static prebuild ${res.status}`);
    js = await res.text();
    meta = { hash: 'static-colorbox', cached: true, ms: 0, totalMs: 0 };
  } catch (errStatic) {
    // 2) статического бандла нет — ждём серверный /prebuild
    if (!serverJob) {
      log(`prebuild failed: ${errStatic}`);
      renderBadges();
      return;
    }
    try {
      const r = await serverJob;
      js = r.js;
      meta = r.meta;
      source = 'server';
    } catch (err) {
      log(`prebuild failed: ${errStatic} / ${err}`);
      renderBadges();
      return;
    }
  }

  setDemo(js);
  state.renderMs = performance.now() - t0;
  state.prebuild = {
    hash: meta.hash,
    cached: meta.cached,
    ms: meta.ms,
    totalMs: meta.totalMs || Math.round(state.renderMs),
    bytes: js.length,
  };
  const note =
    source === 'server'
      ? `сервер ${state.prebuild.ms} ms, ${state.prebuild.cached ? 'кеш' : 'сборка'}`
      : state.backend === 'server'
        ? 'статический бандл, сервер прогрет в фоне'
        : 'статический бандл';
  log(`prebuild: ${Math.round(state.renderMs)} ms (${note})`);
  renderBadges();
  renderStats();
}

// ----------------------------------------------------------------- worker

function startWorker() {
  worker = new Worker('worker.js');

  worker.onmessage = async (e) => {
    const msg = e.data;

    if (msg.type === 'log') return;

    if (msg.type === 'io') {
      try {
        const res = await fetch(msg.url);
        const buf = await res.arrayBuffer();
        const len = Math.min(buf.byteLength, SAB_BYTES - DATA_OFFSET);
        new Uint8Array(sab, DATA_OFFSET, len).set(new Uint8Array(buf, 0, len));
        Atomics.store(ctrl, 1, len);
        Atomics.store(ctrl, 2, res.status);
      } catch {
        Atomics.store(ctrl, 1, 0);
        Atomics.store(ctrl, 2, 500);
      }
      Atomics.store(ctrl, 0, 1);
      Atomics.notify(ctrl, 0, 1);
      return;
    }

    if (msg.type === 'ready') {
      log(`worker ready · mode=${msg.mode}`);
      startBuild('warm');
      return;
    }

    if (msg.type === 'result') {
      const ms = Math.round(performance.now() - buildStart);
      const text =
        msg.mode === 'sab'
          ? new TextDecoder().decode(new Uint8Array(sab, DATA_OFFSET, msg.length).slice())
          : msg.text;

      state.packages = msg.stats.packages;

      if (pendingReason === 'warm') {
        state.inBrowser = { ms, stats: msg.stats };
        state.phase = 'warm';
        log(`in-browser build: ${ms} ms · ${msg.stats.inputFiles} inputs · ${(msg.stats.bundleBytes / 1024).toFixed(0)} KB`);
        learnProfile(msg.stats.packages);
        // если пребандл не пришёл — показываем результат из браузера
        if (!state.prebuild) setDemo(text);
      } else {
        state.runs.push({ id: msg.requestId, ms, stats: msg.stats });
        log(`run #${msg.requestId}: ${ms} ms · ${msg.stats.inputFiles} inputs · из сети ${msg.stats.filesLoaded}, из OPFS ${msg.stats.opfsHits}`);
        setDemo(text);
      }

      busy = false;
      setBusyUi(false);
      renderBadges();
      renderStats();
      return;
    }

    if (msg.type === 'error') {
      state.error = msg.message;
      state.phase = 'error';
      busy = false;
      setBusyUi(false);
      log('ERROR ' + msg.message);
      return;
    }
  };

  worker.postMessage({ type: 'init', mode: state.mode, static: state.backend === 'static', sab, sources: toVfs(docs), versions: VERSIONS });
}

function startBuild(reason) {
  if (busy) return;
  if (!worker) return;
  busy = true;
  setBusyUi(true);
  pendingReason = reason;
  buildStart = performance.now();
  requestId += 1;
  worker.postMessage({ type: 'build', requestId, sources: toVfs(docs) });
}

function setBusyUi(isBusy) {
  for (const b of [el.run, el.addDatefns, el.reset]) b.disabled = isBusy;
}

// ------------------------------------------------------------- источники

async function loadSources() {
  const [app, index, css] = await Promise.all([
    fetch('sources/App.js').then((r) => r.text()),
    fetch('sources/index.js').then((r) => r.text()),
    fetch('sources/styles.css').then((r) => r.text()),
  ]);
  docs['App.js'] = app;
  docs['index.js'] = index;
  styles = css;
  original = { 'App.js': app, 'index.js': index };
}

const DATE_FNS_INDEX = `import React from 'react';
import ReactDOM from 'react-dom';
import { format } from 'date-fns';
import App from './App.js';

// Пакет date-fns не входил в профиль сборки, поэтому он должен
// приехать с registry в момент Run.
const day = format(new Date(2026, 0, 15), 'dd.MM.yyyy');

ReactDOM.render(
  <div>
    <App />
    <div className="dx-fieldset" style={{ marginTop: 24 }}>
      <div className="dx-fieldset-header">Пакет date-fns, скачанный при редактировании</div>
      <div className="dx-field">{day}</div>
    </div>
  </div>,
  document.getElementById('app')
);
`;

// ------------------------------------------------------------------- main

async function main() {
  await loadSources();
  initEditor();

  state.isolated = window.crossOriginIsolated === true;
  state.sab = typeof SharedArrayBuffer;
  const wantCopy = new URLSearchParams(location.search).get('mode') === 'copy';
  state.mode = !wantCopy && state.isolated && state.sab === 'function' ? 'sab' : 'copy';
  if (state.mode === 'sab') {
    sab = new SharedArrayBuffer(SAB_BYTES);
    ctrl = new Int32Array(sab, 0, 4);
  }
  renderBadges();

  el.demo.onload = () => {
    if (state.demoLoadedMs == null) {
      state.demoLoadedMs = Math.round(performance.now() - tBoot);
      renderStats();
    }
  };

  el.run.onclick = () => startBuild('run');
  el.addDatefns.onclick = () => {
    docs['index.js'] = DATE_FNS_INDEX;
    switchFile('index.js');
    startBuild('run');
  };
  el.reset.onclick = () => {
    docs['App.js'] = original['App.js'];
    docs['index.js'] = original['index.js'];
    switchFile(activeFile);
    startBuild('run');
  };

  // 1) быстрый путь: готовый бандл с сервера
  try {
    await renderPrebuilt(toFiles(docs));
  } catch (err) {
    log('prebuild failed: ' + err);
  }

  // 2) фоновый «настоящий» путь: тот же граф собирается в браузере
  startWorker();

  window.__clearOpfs = async () => {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry('vfs', { recursive: true }).catch(() => {});
    log('OPFS cleared, reload the page');
  };
}

main().catch((err) => {
  state.error = String(err);
  log('FATAL ' + err);
});
