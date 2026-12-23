/* eslint-disable */
// Классический Web Worker: бандлер + резолвер + кеш.
//
// Два режима работы (определяются автоматически):
//   mode = 'sab'   — доступен SharedArrayBuffer (страница отдана с COOP/COEP).
//                    Чтение из сети идёт ЧЕРЕЗ БЛОКИРУЮЩИЙ мост: воркер делает
//                    Atomics.wait и стоит, пока страница не скачает файл и не
//                    положит байты в общую память. Это ровно трюк WebContainer.
//   mode = 'copy'  — SAB нет. Тот же код, но сеть читается асинхронно (await fetch).
//
// В обоих режимах: OPFS-кеш через FileSystemSyncAccessHandle (синхронный ввод-вывод
// внутри воркера, изоляция не нужна) + резолв npm-пакетов через registry-прокси.

importScripts('vendor/esbuild.min.js');

const DATA_OFFSET = 64;
const SAB_BYTES = 16 * 1024 * 1024;

let MODE = 'copy';
let STATIC = false; // статический хостинг (GitHub Pages): нет прокси, пакеты берём с CDN
let SAB = null;
let CTRL = null;
let opfsRoot = null;
let esbuildReady = null;
let ctx = null;

let SOURCES = {}; // "/vfs/app/App.js" -> текст
let VERSIONS = {}; // "react" -> "17.0.2"

const stats = {
  mode: null,
  bridgeCalls: 0,
  networkFetches: 0,
  opfsHits: 0,
  memHits: 0,
  filesLoaded: 0,
  bytesFetched: 0,
};

const memo = new Map(); // vpath -> Uint8Array | null (отрицательный кеш)
const packages = new Map(); // name -> { name, version, json, base }
const manifests = new Map(); // url -> json
const fileSets = new Map(); // pkgKey -> Promise<Set<string> | null> (список файлов с прокси)

const enc = new TextEncoder();
const dec = new TextDecoder();

const log = (msg, data) => self.postMessage({ type: 'log', msg, data });

// ------------------------------------------------------------------ утилиты

function dirname(p) {
  const i = p.lastIndexOf('/');
  return i <= 0 ? '/' : p.slice(0, i);
}

function hasExt(p) {
  const base = p.slice(p.lastIndexOf('/') + 1);
  return /\.[a-z0-9]+$/i.test(base);
}

function splitBare(spec) {
  if (spec.startsWith('@')) {
    const [scope, name, ...rest] = spec.split('/');
    return { name: `${scope}/${name}`, sub: rest.length ? './' + rest.join('/') : '.' };
  }
  const [name, ...rest] = spec.split('/');
  return { name, sub: rest.length ? './' + rest.join('/') : '.' };
}

// ------------------------------------------------------------- OPFS (sync)

async function initFs() {
  opfsRoot = await navigator.storage.getDirectory();
  // маленькая проверка, что sync access handle вообще доступен
  const dir = await opfsRoot.getDirectoryHandle('vfs', { create: true });
  const fh = await dir.getFileHandle('.probe', { create: true });
  const ah = await fh.createSyncAccessHandle();
  ah.write(enc.encode('ok'), { at: 0 });
  ah.close();
}

function flatName(file) {
  return file.replace(/\//g, '__');
}

// OPFS: имя каталога не может содержать "/" (а "@babel/runtime@1.2.3" содержит).
function fsPkgKey(pkgKey) {
  return pkgKey.replace(/\//g, '__');
}

async function opfsRead(pkgKey, file) {
  try {
    const root = await opfsRoot.getDirectoryHandle('vfs', { create: false });
    const dir = await root.getDirectoryHandle(fsPkgKey(pkgKey), { create: false });
    const fh = await dir.getFileHandle(flatName(file), { create: false });
    const ah = await fh.createSyncAccessHandle();
    const size = ah.getSize();
    const buf = new Uint8Array(size);
    ah.read(buf, { at: 0 });
    ah.close();
    return buf;
  } catch {
    return null;
  }
}

async function opfsWrite(pkgKey, file, bytes) {
  try {
    const root = await opfsRoot.getDirectoryHandle('vfs', { create: true });
    const dir = await root.getDirectoryHandle(fsPkgKey(pkgKey), { create: true });
    const fh = await dir.getFileHandle(flatName(file), { create: true });
    const ah = await fh.createSyncAccessHandle();
    ah.truncate(0);
    ah.write(bytes, { at: 0 });
    ah.flush();
    ah.close();
  } catch (err) {
    log('opfs write failed', { file, error: String(err) });
  }
}

// ------------------------------------------------------- сеть: два режима

function fetchViaBridge(url) {
  // Синхронный запрос: блокируем воркер, страница качает и складывает в SAB.
  stats.bridgeCalls++;
  Atomics.store(CTRL, 0, 0);
  Atomics.store(CTRL, 1, 0);
  Atomics.store(CTRL, 2, 0);
  self.postMessage({ type: 'io', url });
  Atomics.wait(CTRL, 0, 0);
  const status = Atomics.load(CTRL, 2);
  const len = Atomics.load(CTRL, 1);
  if (status !== 200) return null;
  stats.bytesFetched += len;
  return new Uint8Array(SAB, DATA_OFFSET, len).slice();
}

async function fetchDirect(url) {
  stats.networkFetches++;
  const res = await fetch(url);
  if (!res.ok) return null;
  const bytes = new Uint8Array(await res.arrayBuffer());
  stats.bytesFetched += bytes.length;
  return bytes;
}

function fetchBytes(url) {
  return MODE === 'sab' ? fetchViaBridge(url) : fetchDirect(url);
}

// ---------------------------------------------------------- статический CDN
//
// На GitHub Pages нет нашего прокси, зато jsDelivr и unpkg отдают файлы npm
// пофайлово с CORS/CORP и умеют резолвить semver-диапазоны в package.json.
// Это тот же принцип "файл по требованию", только источник — публичный CDN.

const CDN_BASES = ['https://cdn.jsdelivr.net/npm', 'https://unpkg.com'];

function cdnPkgPath(nameOrPkgKey, version, file) {
  // "@scope/name" -> "@scope/name" (не кодируем @ и / в имени пакета)
  const name = nameOrPkgKey
    .split('/')
    .map((s) => encodeURIComponent(s).replace(/^%40/i, '@'))
    .join('/');
  const base = version ? `${name}@${encodeURIComponent(version)}` : name;
  if (!file) return base;
  return `${base}/${file.split('/').map(encodeURIComponent).join('/')}`;
}

async function fetchCdnUrl(url) {
  stats.networkFetches++;
  try {
    const res = await fetch(url);
    if (res.status === 404 || res.status === 400) return { bytes: null, retry: false };
    if (!res.ok) return { bytes: null, retry: true };
    const bytes = new Uint8Array(await res.arrayBuffer());
    stats.bytesFetched += bytes.length;
    return { bytes, retry: false };
  } catch {
    return { bytes: null, retry: true };
  }
}

// jsDelivr — основной источник. На unpkg падаем только при сетевой ошибке
// или 5xx/403/429, но НЕ на 404: unpkg умеет «дорисовывать» .js к
// несуществующим путям, и это ломает probing расширений.
async function fetchCdnPath(relPath) {
  for (let i = 0; i < CDN_BASES.length; i++) {
    const { bytes, retry } = await fetchCdnUrl(`${CDN_BASES[i]}/${relPath}`);
    if (bytes) return bytes;
    if (!retry) return null;
  }
  return null;
}

async function loadManifestFromCdn(name, spec) {
  const key = `${name}@${spec}`;
  if (manifests.has(key)) return manifests.get(key);
  const bytes = await fetchCdnPath(`${cdnPkgPath(name, spec)}/package.json`);
  if (!bytes) throw new Error(`manifest not found: ${name}@${spec} (CDN)`);
  const json = JSON.parse(dec.decode(bytes));
  manifests.set(key, json);
  return json;
}

function fetchCdnFile(pkgKey, file) {
  const at = pkgKey.lastIndexOf('@');
  const name = pkgKey.slice(0, at);
  const version = pkgKey.slice(at + 1);
  return fetchCdnPath(cdnPkgPath(name, version, file));
}

// --------------------------------------------------------- виртуальная ФС

const inflightReads = new Map(); // vpath -> Promise<Uint8Array|null>
const inflightMounts = new Map(); // name -> Promise<pkg>

async function readPkgFile(pkgKey, file) {
  const vpath = `${pkgKey}/${file}`;
  if (memo.has(vpath)) {
    const v = memo.get(vpath);
    if (v) stats.memHits++;
    return v;
  }
  if (inflightReads.has(vpath)) return inflightReads.get(vpath);

  const job = (async () => {
    const cached = await opfsRead(pkgKey, file);
    if (cached) {
      stats.opfsHits++;
      memo.set(vpath, cached);
      return cached;
    }
    const url = `/file/${pkgKey}/${file}`;
    const bytes = STATIC ? await fetchCdnFile(pkgKey, file) : await fetchBytes(url);
    if (bytes) {
      stats.filesLoaded++;
      await opfsWrite(pkgKey, file, bytes);
    }
    memo.set(vpath, bytes);
    return bytes;
  })();

  inflightReads.set(vpath, job);
  try {
    return await job;
  } finally {
    inflightReads.delete(vpath);
  }
}

async function loadPackageJson(url) {
  if (manifests.has(url)) return manifests.get(url);
  const bytes = await fetchBytes(url);
  if (!bytes) throw new Error(`manifest not found: ${url}`);
  const json = JSON.parse(dec.decode(bytes));
  manifests.set(url, json);
  return json;
}

async function mountPackage(name, range) {
  if (packages.has(name)) return packages.get(name);
  if (inflightMounts.has(name)) return inflightMounts.get(name);

  const job = (async () => {
    const spec = VERSIONS[name] || range || 'latest';
    const url = `/registry/${name}@${encodeURIComponent(spec)}`;
    const json = STATIC ? await loadManifestFromCdn(name, spec) : await loadPackageJson(url);
    const pkg = {
      name,
      version: json.version,
      json,
      base: `/vfs/${name}@${json.version}`,
    };
    packages.set(name, pkg);
    log(`mounted ${name}@${json.version}`);
    return pkg;
  })();

  inflightMounts.set(name, job);
  try {
    return await job;
  } finally {
    inflightMounts.delete(name);
  }
}

// Какой пакет владеет этим путём (нужно, чтобы взять диапазон версии из его dependencies).
function packageOf(vpath) {
  for (const pkg of packages.values()) {
    if (vpath === pkg.base || vpath.startsWith(pkg.base + '/')) return pkg;
  }
  return null;
}

function rangeFor(importer, name) {
  if (VERSIONS[name]) return VERSIONS[name];
  const owner = importer ? packageOf(importer) : null;
  if (owner) {
    const pj = owner.json;
    const r =
      (pj.dependencies && pj.dependencies[name]) ||
      (pj.optionalDependencies && pj.optionalDependencies[name]) ||
      (pj.peerDependencies && pj.peerDependencies[name]);
    if (r) return r;
  }
  return null;
}

// -------------------------------------------------------------- резолвер

const CONDITIONS = ['browser', 'import', 'module', 'default'];

function pickCondition(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      const r = pickCondition(item);
      if (r) return r;
    }
    return undefined;
  }
  if (value && typeof value === 'object') {
    for (const cond of CONDITIONS) {
      if (cond in value) {
        const r = pickCondition(value[cond]);
        if (r) return r;
      }
    }
  }
  return undefined;
}

function resolveExports(exportsField, sub) {
  if (exportsField == null) return undefined;
  if (typeof exportsField === 'string' || Array.isArray(exportsField)) {
    return sub === '.' ? pickCondition(exportsField) : undefined;
  }
  const keys = Object.keys(exportsField);
  const isSubpathMap = keys.some((k) => k === '.' || k.startsWith('./'));
  if (!isSubpathMap) return sub === '.' ? pickCondition(exportsField) : undefined;

  if (sub in exportsField) return pickCondition(exportsField[sub]);

  for (const key of keys) {
    if (!key.includes('*')) continue;
    const [pre, post] = key.split('*');
    if (sub.startsWith(pre) && sub.endsWith(post) && sub.length >= pre.length + post.length) {
      const star = sub.slice(pre.length, sub.length - post.length);
      const target = pickCondition(exportsField[key]);
      if (target) return target.replace(/\*/g, star);
    }
  }
  return undefined;
}

function loadFileSet(pkgKey) {
  if (fileSets.has(pkgKey)) return fileSets.get(pkgKey);
  const job = (async () => {
    // /list есть только у серверного прокси; на статическом хостинге — null
    if (STATIC) return null;
    const bytes = await fetchBytes(`/list/${pkgKey}`);
    if (!bytes) return null;
    const arr = JSON.parse(dec.decode(bytes));
    return new Set(arr.map((p) => String(p).replace(/^\/+/, '')));
  })().catch(() => null);
  fileSets.set(pkgKey, job);
  return job;
}

async function fileExists(pkg, file) {
  const pkgKey = `${pkg.name}@${pkg.version}`;
  const set = await loadFileSet(pkgKey);
  if (set) return set.has(file);
  return (await readPkgFile(pkgKey, file)) !== null;
}

function resolveRel(baseDir, target) {
  const base = 'http://p/' + (baseDir ? baseDir.replace(/\/+$/, '') + '/' : '');
  return new URL(target, base).pathname.replace(/^\/+/, '');
}

// Разрешение файла внутри пакета: точное имя → расширения → каталог со своим
// package.json (так устроен devextreme-react: color-box/package.json) → index.js.
async function probe(pkg, target, depth = 0) {
  let clean = target.replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
  if (clean === '.' || clean === './') clean = '';

  if (clean && hasExt(clean) && (await fileExists(pkg, clean))) return clean;
  for (const ext of ['.js', '.mjs', '.cjs', '.json']) {
    if (await fileExists(pkg, clean + ext)) return clean + ext;
  }

  if (depth < 2) {
    const dirPjPath = (clean ? clean + '/' : '') + 'package.json';
    const dirPj = (await fileExists(pkg, dirPjPath))
      ? await readPkgFile(`${pkg.name}@${pkg.version}`, dirPjPath)
      : null;
    if (dirPj) {
      try {
        const pj = JSON.parse(dec.decode(dirPj));
        const sub =
          resolveExports(pj.exports, '.') ||
          (typeof pj.browser === 'string' ? pj.browser : undefined) ||
          pj.module ||
          pj.main;
        if (sub) {
          const found = await probe(pkg, resolveRel(clean, sub), depth + 1);
          if (found) return found;
        }
      } catch (err) {
        /* битый package.json внутри каталога — игнорируем */
      }
    }
  }

  const idx = (clean ? clean + '/' : '') + 'index.js';
  if (await fileExists(pkg, idx)) return idx;
  return null;
}

// Относительный/абсолютный импорт внутри виртуальной ФС: тоже требует probing,
// потому что в npm-пакетах расширения почти никогда не пишут.
async function resolveVirtual(abs) {
  if (abs.startsWith('/vfs/app/')) {
    if (SOURCES[abs]) return abs;
    for (const ext of ['.js', '.jsx']) if (SOURCES[abs + ext]) return abs + ext;
    if (SOURCES[abs + '/index.js']) return abs + '/index.js';
    return null;
  }
  const owner = packageOf(abs);
  if (!owner) return null;
  const rel = abs.slice(owner.base.length + 1);
  const found = await probe(owner, rel);
  return found ? `${owner.base}/${found}` : null;
}

async function resolveBare(spec, importer) {  const { name, sub } = splitBare(spec);
  const pkg = await mountPackage(name, rangeFor(importer, name));
  const pj = pkg.json;

  let target = resolveExports(pj.exports, sub);
  if (!target) {
    if (sub === '.') {
      target = (typeof pj.browser === 'string' ? pj.browser : undefined) || pj.module || pj.main || 'index.js';
    } else {
      target = sub.slice(2);
    }
  }
  if (pj.browser && typeof pj.browser === 'object' && pj.browser[target]) {
    const mapped = pj.browser[target];
    if (mapped === false) return null;
    target = mapped;
  }

  const file = await probe(pkg, target);
  if (!file) throw new Error(`cannot resolve "${spec}" in ${name}@${pkg.version} (tried ${target})`);
  return `${pkg.base}/${file}`;
}

// ----------------------------------------------------------- esbuild glue

function loaderFor(vpath) {
  if (vpath.startsWith('/vfs/app/')) return 'jsx';
  const ext = vpath.slice(vpath.lastIndexOf('.')).toLowerCase();
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return 'js';
  if (ext === '.jsx') return 'jsx';
  if (ext === '.ts') return 'ts';
  if (ext === '.tsx') return 'tsx';
  if (ext === '.json') return 'json';
  if (ext === '.css') return 'css';
  return 'text';
}

async function loadVirtual(vpath) {
  if (vpath.startsWith('/vfs/app/')) {
    const text = SOURCES[vpath];
    if (text == null) throw new Error(`missing source ${vpath}`);
    return { contents: text, loader: loaderFor(vpath) };
  }
  const rest = vpath.slice('/vfs/'.length);
  const slash = rest.indexOf('/');
  const pkgKey = rest.slice(0, slash);
  const file = rest.slice(slash + 1);
  const bytes = await readPkgFile(pkgKey, file);
  if (!bytes) throw new Error(`404 ${vpath}`);
  return { contents: bytes, loader: loaderFor(vpath) };
}

function makeOptions() {
  return {
    entryPoints: ['/vfs/app/index.js'],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: ['es2020'],
    jsx: 'transform',
    jsxFactory: 'React.createElement',
    jsxFragment: 'React.Fragment',
    mainFields: ['browser', 'module', 'main'],
    conditions: ['browser', 'import', 'default'],
    resolveExtensions: ['.js', '.mjs', '.json'],
    define: {
      'process.env.NODE_ENV': '"production"',
      global: 'globalThis',
    },
    logLevel: 'silent',
    metafile: true,
    plugins: [
      {
        name: 'vfs',
        setup(build) {
          build.onResolve({ filter: /.*/ }, async (args) => {
            if (args.kind === 'entry-point') return { path: args.path, namespace: 'vfs' };
            if (args.path.startsWith('.') || args.path.startsWith('/')) {
              if (!args.importer) throw new Error(`relative import without importer: ${args.path}`);
              const abs = new URL(args.path, 'http://vfs' + args.importer).pathname;
              const resolved = await resolveVirtual(abs);
              if (!resolved) throw new Error(`cannot resolve "${args.path}" from ${args.importer}`);
              return { path: resolved, namespace: 'vfs' };
            }
            const resolved = await resolveBare(args.path, args.importer);
            if (!resolved) return { path: args.path, namespace: 'vfs-empty' };
            return { path: resolved, namespace: 'vfs' };
          });
          build.onLoad({ filter: /.*/, namespace: 'vfs-empty' }, () => ({ contents: 'export default {}', loader: 'js' }));
          build.onLoad({ filter: /.*/, namespace: 'vfs' }, async (args) => loadVirtual(args.path));
        },
      },
    ],
  };
}

// ------------------------------------------------------------------ сборка

async function ensureEsbuild() {
  if (!esbuildReady) {
    esbuildReady = self.esbuild
      .initialize({ wasmURL: new URL('vendor/esbuild.wasm', self.location.href).href, worker: false })
      .then(() => log('esbuild initialized', { version: self.esbuild.version }));
  }
  return esbuildReady;
}

async function build(requestId, sources) {
  if (sources) SOURCES = sources;
  await ensureEsbuild();

  // счётчики на один прогон (в UI интереснее дельта, чем накопленное)
  stats.bridgeCalls = 0;
  stats.networkFetches = 0;
  stats.opfsHits = 0;
  stats.memHits = 0;
  stats.filesLoaded = 0;
  stats.bytesFetched = 0;

  const t0 = performance.now();

  if (!ctx) ctx = await self.esbuild.context(makeOptions());
  const result = await ctx.rebuild();

  const tBuild = performance.now() - t0;
  const js = result.outputFiles.find((f) => f.path.endsWith('.js')) || result.outputFiles[0];
  const text = js.text;
  const inputs = Object.keys(result.metafile ? result.metafile.inputs : {}).length;

  const payloadStats = {
    ...stats,
    mode: MODE,
    buildMs: Math.round(tBuild),
    inputFiles: inputs,
    bundleBytes: text.length,
    packages: [...packages.values()].map((p) => `${p.name}@${p.version}`),
  };

  if (MODE === 'sab') {
    const bytes = enc.encode(text);
    if (bytes.length + DATA_OFFSET > SAB_BYTES) throw new Error('bundle too big for SAB arena');
    new Uint8Array(SAB, DATA_OFFSET, bytes.length).set(bytes);
    self.postMessage({ type: 'result', requestId, mode: 'sab', length: bytes.length, stats: payloadStats });
  } else {
    self.postMessage({ type: 'result', requestId, mode: 'copy', text, stats: payloadStats });
  }
}

// ------------------------------------------------------------ сообщения

self.onmessage = async (e) => {
  const msg = e.data;
  try {
    if (msg.type === 'init') {
      MODE = msg.mode;
      STATIC = !!msg.static;
      SAB = msg.sab || null;
      CTRL = SAB ? new Int32Array(SAB, 0, 4) : null;
      SOURCES = msg.sources || {};
      VERSIONS = msg.versions || {};
      stats.mode = MODE;
      await initFs();
      self.postMessage({ type: 'ready', mode: MODE, static: STATIC, isolated: self.crossOriginIsolated, sab: typeof SharedArrayBuffer });
      return;
    }
    if (msg.type === 'build') {
      await build(msg.requestId, msg.sources);
      return;
    }
    if (msg.type === 'reset-context') {
      if (ctx) await ctx.dispose();
      ctx = null;
      memo.clear();
      self.postMessage({ type: 'reset-done' });
      return;
    }
  } catch (err) {
    self.postMessage({ type: 'error', message: String(err && err.stack ? err.stack : err) });
  }
};
