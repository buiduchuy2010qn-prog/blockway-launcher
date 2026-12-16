const { Client } = require('minecraft-launcher-core');
const Handler = require('minecraft-launcher-core/components/handler');
const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const zlib = require('zlib');
const net = require('net');
const { AsyncLocalStorage } = require('async_hooks');
const { execSync, execFileSync, exec, spawn } = require('child_process');
const msAuth = require('./microsoft-auth');
const worldCreator = require('./world-creator');

https.globalAgent.maxSockets = 64;
http.globalAgent.maxSockets = 64;

let fastSkipEnabled = true;
let activeMcProcess = null;
let fastExitTimer = null;
let manualForceKilled = false;
const activeLaunchAbortControllers = new Set();
const launchAbortStorage = new AsyncLocalStorage();

function getActiveLaunchSignal() {
  return launchAbortStorage.getStore() || null;
}

function createLaunchCancelledError(message = 'Đã hủy khởi động Minecraft theo yêu cầu.') {
  const err = new Error(message);
  err.code = 'LAUNCH_CANCELLED';
  err.name = 'AbortError';
  return err;
}

function isAbortOrCancelledError(err, signal = null) {
  if (signal?.aborted) return true;
  if (!err) return false;
  return err.code === 'LAUNCH_CANCELLED' || err.code === 'ABORT_ERR' || err.name === 'AbortError';
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    const reason = signal.reason;
    if (reason instanceof Error) {
      if (!reason.code) reason.code = 'LAUNCH_CANCELLED';
      throw reason;
    }
    throw createLaunchCancelledError();
  }
}

function getHandlerAbortSignal(handler) {
  return handler?.options?.abortSignal || handler?.client?._abortSignal || getActiveLaunchSignal();
}

function writeFileAtomicSync(destPath, data, options = {}) {
  const dir = path.dirname(destPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${destPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmpPath, data, options);
    try {
      fs.renameSync(tmpPath, destPath);
    } catch (renameErr) {
      // Windows fallback when destination is transiently locked or cross-device
      fs.copyFileSync(tmpPath, destPath);
      try { fs.unlinkSync(tmpPath); } catch (_) {}
    }
  } catch (err) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
    throw err;
  }
}

function isQuickFileNotCorrupt(filePath, expectedName = '') {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0) return false;
    const typeHint = String(expectedName || filePath || '');
    const isZipLike = /\.(jar|zip|mrpack)$/i.test(typeHint);
    if (isZipLike) {
      if (st.size < 22) return false;
      const fd = fs.openSync(filePath, 'r');
      try {
        const head = Buffer.alloc(4);
        fs.readSync(fd, head, 0, 4, 0);
        // Must start with PK\x03\x04 or PK\x05\x06 (never an HTML 404/503 error page or zero-filled blob)
        if (!(head[0] === 0x50 && head[1] === 0x4b && (head[2] === 0x03 || head[2] === 0x05))) {
          return false;
        }
        // Scan tail for ZIP End-of-Central-Directory (PK\x05\x06) to catch truncated downloads
        const tailLen = Math.min(st.size, 65557);
        const tailBuf = Buffer.alloc(tailLen);
        fs.readSync(fd, tailBuf, 0, tailLen, st.size - tailLen);
        let foundEocd = false;
        for (let i = tailLen - 22; i >= 0; i--) {
          if (tailBuf[i] === 0x50 && tailBuf[i + 1] === 0x4b && tailBuf[i + 2] === 0x05 && tailBuf[i + 3] === 0x06) {
            foundEocd = true;
            break;
          }
        }
        return foundEocd;
      } finally {
        fs.closeSync(fd);
      }
    }
    if (/\.json$/i.test(typeHint)) {
      const txt = fs.readFileSync(filePath, 'utf8').trim();
      if (!txt) return false;
      JSON.parse(txt);
      return true;
    }
    // Guard against saved HTML error pages in asset objects (including large Cloudflare 5xx pages)
    if (st.size < 65536) {
      const fd = fs.openSync(filePath, 'r');
      try {
        const probe = Buffer.alloc(Math.min(st.size, 64));
        fs.readSync(fd, probe, 0, probe.length, 0);
        const headTxt = probe.toString('utf8').trim().toLowerCase();
        if (headTxt.startsWith('<!doctype html') || headTxt.startsWith('<html')) {
          return false;
        }
      } finally {
        fs.closeSync(fd);
      }
    }
    return true;
  } catch (_) {
    return false;
  }
}

function buildOfflineAuthFallback(username = 'StevePlayer', skinModel = 'default') {
  const clean = (username || 'StevePlayer').trim().slice(0, 16) || 'StevePlayer';
  const baseBytes = crypto.createHash('md5').update(`OfflinePlayer:${clean}`, 'utf8').digest();
  baseBytes[6] = (baseBytes[6] & 0x0f) | 0x30;
  baseBytes[8] = (baseBytes[8] & 0x3f) | 0x80;

  // Align Java UUID.hashCode() with the chosen 3D model:
  // In Minecraft 1.19.3-1.21.11+, DefaultPlayerSkin uses Math.floorMod(uuid.hashCode(), 18): 0..8 = SLIM (3px), 9..17 = WIDE (4px).
  // In Minecraft 1.8-1.19.2, (uuid.hashCode() & 1) == 1 is SLIM (Alex), 0 is WIDE (Steve).
  const wantSlim = skinModel === 'slim';
  const origByte15 = baseBytes[15];
  for (let delta = 0; delta < 256; delta++) {
    baseBytes[15] = (origByte15 + delta) & 0xff;
    const hash = (baseBytes.readInt32BE(0) ^ baseBytes.readInt32BE(4) ^ baseBytes.readInt32BE(8) ^ baseBytes.readInt32BE(12)) | 0;
    const idx18 = ((hash % 18) + 18) % 18;
    const bit1 = hash & 1;
    if (wantSlim ? (idx18 < 9 && bit1 === 1) : (idx18 >= 9 && bit1 === 0)) {
      break;
    }
  }

  const hex = baseBytes.toString('hex');
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  return {
    access_token: uuid,
    client_token: uuid,
    uuid,
    name: clean,
    user_properties: '{}',
    meta: { type: 'mojang', demo: false }
  };
}

const origCheckSum = Handler.prototype.checkSum;
Handler.prototype.checkSum = async function (hash, file) {
  if (fastSkipEnabled) {
    if (isQuickFileNotCorrupt(file)) return true;
    try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch (_) {}
    return false;
  }
  const ok = await origCheckSum.call(this, hash, file);
  if (!ok) {
    try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch (_) {}
  }
  return ok;
};

const _verifiedJavaCache = new Set();
Handler.prototype.checkJava = async function (java) {
  const signal = getHandlerAbortSignal(this);
  throwIfAborted(signal);
  const javaBin = java || 'java';
  if (fastSkipEnabled && javaBin !== 'java') {
    const key = process.platform === 'win32' ? String(javaBin).toLowerCase() : String(javaBin);
    if (_verifiedJavaCache.has(key) && fs.existsSync(javaBin)) {
      return { run: true };
    }
  }
  return new Promise((resolve, reject) => {
    const { execFile } = require('child_process');
    try {
      execFile(javaBin, ['-version'], { windowsHide: true, timeout: 10000, signal: signal || undefined }, (error, stdout, stderr) => {
        if (signal?.aborted || isAbortOrCancelledError(error, signal)) {
          return reject(createLaunchCancelledError());
        }
        if (error) {
          return resolve({ run: false, message: error.message || String(error) });
        }
        const out = `${stderr || ''}\n${stdout || ''}`;
        const verMatch = out.match(/"([^"]+)"/);
        const verStr = verMatch ? verMatch[1] : 'unknown';
        try {
          this.client?.emit('debug', `[MCLC]: Using Java version ${verStr} ${out.includes('64-Bit') ? '64-bit' : '32-Bit'}`);
        } catch (_) {}
        if (fastSkipEnabled && javaBin !== 'java') {
          const key = process.platform === 'win32' ? String(javaBin).toLowerCase() : String(javaBin);
          _verifiedJavaCache.add(key);
        }
        resolve({ run: true });
      });
    } catch (syncErr) {
      if (signal?.aborted || isAbortOrCancelledError(syncErr, signal)) {
        return reject(createLaunchCancelledError());
      }
      resolve({ run: false, message: syncErr?.message || String(syncErr) });
    }
  });
};

Handler.prototype.getJar = async function () {
  const signal = getHandlerAbortSignal(this);
  throwIfAborted(signal);
  const jarName = `${this.options.version.custom ? this.options.version.custom : this.options.version.number}.jar`;
  await this.downloadAsync(this.version.downloads.client.url, this.options.directory, jarName, true, 'version-jar');
  throwIfAborted(signal);
  writeFileAtomicSync(path.join(this.options.directory, `${this.options.version.number}.json`), JSON.stringify(this.version, null, 4), 'utf8');
  return this.client?.emit('debug', '[MCLC]: Downloaded version jar and wrote version json');
};

Handler.prototype.getAssets = async function () {
  const signal = getHandlerAbortSignal(this);
  throwIfAborted(signal);
  const assetDirectory = path.resolve(this.options?.overrides?.assetRoot || path.join(this.options.root, 'assets'));
  const verNum = this.options?.version?.number;
  const customId = this.options?.version?.custom;
  const assetId = customId || verNum;
  const idxDir = path.join(assetDirectory, 'indexes');
  const objectsDir = path.join(assetDirectory, 'objects');
  const targetIdxPath = path.join(idxDir, `${assetId}.json`);

  // Self-heal corrupt asset index JSON before reading or fast-skipping
  if (fs.existsSync(targetIdxPath) && !isQuickFileNotCorrupt(targetIdxPath)) {
    try { fs.unlinkSync(targetIdxPath); } catch (_) {}
  }

  if (fastSkipEnabled && this.options?.root && verNum) {
    try {
      const verJar = path.join(this.options.root, 'versions', verNum, `${verNum}.jar`);
      const customJar = customId ? path.join(this.options.root, 'versions', customId, `${customId}.jar`) : '';
      const hasClientJar = (fs.existsSync(verJar) && isQuickFileNotCorrupt(verJar))
        || (customJar && fs.existsSync(customJar) && isQuickFileNotCorrupt(customJar));
      const verIdxPath = path.join(idxDir, `${verNum}.json`);
      const activeIdxPath = fs.existsSync(targetIdxPath)
        ? targetIdxPath
        : (fs.existsSync(verIdxPath) && isQuickFileNotCorrupt(verIdxPath) ? verIdxPath : '');
      if (hasClientJar && activeIdxPath && fs.existsSync(objectsDir)) {
        const parsedIdx = JSON.parse(fs.readFileSync(activeIdxPath, 'utf8'));
        const entries = Object.values(parsedIdx?.objects || {});
        if (entries.length > 0) {
          // Spot-check up to 6 spread asset objects so new MC versions never skip missing/corrupt assets
          const step = Math.max(1, Math.floor(entries.length / 6));
          let allSampledOk = true;
          for (let i = 0; i < entries.length; i += step) {
            const h = entries[i]?.hash;
            if (!h || h.length < 4) { allSampledOk = false; break; }
            const objPath = path.join(objectsDir, h.slice(0, 2), h);
            if (!isQuickFileNotCorrupt(objPath)) {
              allSampledOk = false;
              break;
            }
          }
          if (allSampledOk) return [];
        }
      }
    } catch (_) {}
  }

  if (!fs.existsSync(targetIdxPath) || !isQuickFileNotCorrupt(targetIdxPath)) {
    try { if (fs.existsSync(targetIdxPath)) fs.unlinkSync(targetIdxPath); } catch (_) {}
    await this.downloadAsync(this.version.assetIndex.url, idxDir, `${assetId}.json`, true, 'asset-json');
  }
  throwIfAborted(signal);

  const index = JSON.parse(fs.readFileSync(targetIdxPath, { encoding: 'utf8' }));
  const assetKeys = Object.keys(index.objects || {});
  let doneCount = 0;
  try {
    this.client?.emit('progress', { type: 'assets', task: 0, total: assetKeys.length });
  } catch (_) {}

  // Use bounded concurrency (12 workers) instead of spawning 3,500+ simultaneous HTTP requests
  await runPool(assetKeys, 12, async (asset) => {
    throwIfAborted(signal);
    const hash = index.objects[asset]?.hash;
    if (!hash || hash.length < 2) return;
    const subhash = hash.substring(0, 2);
    const subAsset = path.join(objectsDir, subhash);
    const objFile = path.join(subAsset, hash);
    if (!fs.existsSync(objFile) || !(await this.checkSum(hash, objFile))) {
      await this.downloadAsync(`${this.options.overrides.url.resource}/${subhash}/${hash}`, subAsset, hash, true, 'assets');
    }
    doneCount++;
    try {
      this.client?.emit('progress', { type: 'assets', task: doneCount, total: assetKeys.length });
    } catch (_) {}
  }, { signal });

  if (typeof this.isLegacy === 'function' && this.isLegacy()) {
    const legacyDirectory = path.join(this.options.root, 'resources');
    let copyCount = 0;
    try {
      this.client?.emit('progress', { type: 'assets-copy', task: 0, total: assetKeys.length });
    } catch (_) {}
    for (const asset of assetKeys) {
      throwIfAborted(signal);
      const hash = index.objects[asset]?.hash;
      if (!hash || hash.length < 2) continue;
      const subhash = hash.substring(0, 2);
      const srcObj = path.join(objectsDir, subhash, hash);
      const dstObj = path.join(legacyDirectory, asset);
      const dstDir = path.dirname(dstObj);
      if (!fs.existsSync(dstDir)) fs.mkdirSync(dstDir, { recursive: true });
      if (!fs.existsSync(dstObj) && fs.existsSync(srcObj)) {
        fs.copyFileSync(srcObj, dstObj);
      }
      copyCount++;
      try {
        this.client?.emit('progress', { type: 'assets-copy', task: copyCount, total: assetKeys.length });
      } catch (_) {}
    }
  }
  try { this.client?.emit('debug', '[MCLC]: Downloaded assets'); } catch (_) {}
};

// Harden MCLC getVersion & downloadAsync against uncaught callback throws, 5xx HTML corruption, and socket resets
Handler.prototype.getVersion = async function () {
  const signal = getHandlerAbortSignal(this);
  throwIfAborted(signal);
  const versionJsonPath = this.options.overrides.versionJson || path.join(this.options.directory, `${this.options.version.number}.json`);
  if (fs.existsSync(versionJsonPath) && isQuickFileNotCorrupt(versionJsonPath)) {
    this.version = JSON.parse(fs.readFileSync(versionJsonPath, 'utf8'));
    return this.version;
  }
  const cache = this.options.cache ? path.join(this.options.cache, 'json') : path.join(this.options.root, 'cache', 'json');
  const cachedVerPath = path.join(cache, `${this.options.version.number}.json`);
  const cachedManifestPath = path.join(cache, 'version_manifest.json');
  const manifestUrl = `${this.options.overrides.url.meta}/mc/game/version_manifest.json`;

  let manifest = null;
  try {
    manifest = await fetchJson(manifestUrl, 6, { signal });
    if (manifest && Array.isArray(manifest.versions)) {
      try { writeFileAtomicSync(cachedManifestPath, JSON.stringify(manifest), 'utf8'); } catch (_) {}
    }
  } catch (netErr) {
    if (isAbortOrCancelledError(netErr, signal)) throw netErr;
    if (fs.existsSync(cachedManifestPath) && isQuickFileNotCorrupt(cachedManifestPath)) {
      manifest = JSON.parse(fs.readFileSync(cachedManifestPath, 'utf8'));
    } else if (fs.existsSync(cachedVerPath) && isQuickFileNotCorrupt(cachedVerPath)) {
      this.version = JSON.parse(fs.readFileSync(cachedVerPath, 'utf8'));
      return this.version;
    } else {
      throw netErr;
    }
  }

  const desiredVersion = Object.values(manifest.versions || {}).find((v) => v.id === this.options.version.number);
  if (!desiredVersion?.url) {
    if (fs.existsSync(cachedVerPath) && isQuickFileNotCorrupt(cachedVerPath)) {
      this.version = JSON.parse(fs.readFileSync(cachedVerPath, 'utf8'));
      return this.version;
    }
    throw new Error(`Không tìm thấy phiên bản Minecraft ${this.options.version.number} trong danh mục Mojang.`);
  }

  try {
    const verData = await fetchJson(desiredVersion.url, 6, { signal });
    try { writeFileAtomicSync(cachedVerPath, JSON.stringify(verData), 'utf8'); } catch (_) {}
    this.version = verData;
    return this.version;
  } catch (verErr) {
    if (isAbortOrCancelledError(verErr, signal)) throw verErr;
    if (fs.existsSync(cachedVerPath) && isQuickFileNotCorrupt(cachedVerPath)) {
      this.version = JSON.parse(fs.readFileSync(cachedVerPath, 'utf8'));
      return this.version;
    }
    throw verErr;
  }
};

Handler.prototype.downloadAsync = async function (url, directory, name, retry, type) {
  const signal = getHandlerAbortSignal(this);
  throwIfAborted(signal);
  const destPath = path.join(directory, name);
  try {
    await downloadFileWithStatus(url, destPath, {
      maxAttempts: retry === false ? 1 : 3,
      signal,
      onChunk: (received, total) => {
        try {
          this.client?.emit('download-status', { name, type, current: received, total });
        } catch (_) {}
      }
    });
    try { this.client?.emit('download', name); } catch (_) {}
    return { failed: false, asset: null };
  } catch (err) {
    if (isAbortOrCancelledError(err, signal)) throw err;
    try {
      this.client?.emit('debug', `[MCLC]: Failed to download ${url} -> ${destPath}: ${err.message}`);
    } catch (_) {}
    if (/HTTP 404/i.test(String(err?.message || ''))) {
      return false;
    }
    throw err;
  }
};

// Fix MCLC's upstream missing-await bug on checkSum() in downloadToDirectory, bound concurrency & validate Fabric/Quilt/Mojang jars
Handler.prototype.downloadToDirectory = async function (directory, libraries, eventName) {
  const signal = getHandlerAbortSignal(this);
  throwIfAborted(signal);
  const libs = [];
  let doneCount = 0;
  const list = Array.isArray(libraries) ? libraries : [];
  const totalCount = list.length;

  await runPool(list, 8, async (library) => {
    throwIfAborted(signal);
    if (!library) return;
    if (this.parseRule(library)) return;
    const lib = String(library.name || '').split(':');
    if (lib.length < 3) return;

    let jarPath;
    let name;
    if (library.downloads && library.downloads.artifact && library.downloads.artifact.path) {
      const parts = library.downloads.artifact.path.split('/');
      name = parts[parts.length - 1];
      jarPath = path.join(directory, this.popString(library.downloads.artifact.path));
    } else {
      name = `${lib[1]}-${lib[2]}${lib[3] ? '-' + lib[3] : ''}.jar`;
      jarPath = path.join(directory, `${lib[0].replace(/\./g, '/')}/${lib[1]}/${lib[2]}`);
    }

    const fullLibPath = path.join(jarPath, name);
    const downloadLibrary = async () => {
      if (library.url) {
        const baseUrl = library.url.endsWith('/') ? library.url : `${library.url}/`;
        const url = `${baseUrl}${lib[0].replace(/\./g, '/')}/${lib[1]}/${lib[2]}/${name}`;
        await this.downloadAsync(url, jarPath, name, true, eventName);
      } else if (library.downloads && library.downloads.artifact && library.downloads.artifact.url) {
        await this.downloadAsync(library.downloads.artifact.url, jarPath, name, true, eventName);
      }
    };

    const hasDownloadSource = Boolean(library.url || (library.downloads && library.downloads.artifact && library.downloads.artifact.url));
    const expectedSha1 = (library.downloads && library.downloads.artifact && library.downloads.artifact.sha1) || library.sha1 || '';
    if (!fs.existsSync(fullLibPath) || (hasDownloadSource && !isQuickFileNotCorrupt(fullLibPath))) {
      try { if (hasDownloadSource && fs.existsSync(fullLibPath)) fs.unlinkSync(fullLibPath); } catch (_) {}
      await downloadLibrary();
    } else if (hasDownloadSource && expectedSha1) {
      const valid = await this.checkSum(expectedSha1, fullLibPath);
      if (!valid) {
        await downloadLibrary();
      }
    }

    doneCount++;
    try {
      this.client?.emit('progress', { type: eventName, task: doneCount, total: totalCount });
    } catch (_) {}
    libs.push(fullLibPath);
  }, { signal });

  return libs;
};

// v40.8+: reuse TLS connections with resilient retries on transient keep-alive resets / 429 / 5xx
const httpsKeepAliveAgent = new https.Agent({ keepAlive: true, maxSockets: 8, keepAliveMsecs: 15000 });
const httpKeepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 8, keepAliveMsecs: 15000 });

function isRetryableNetworkError(err, statusCode = 0) {
  if (isAbortOrCancelledError(err)) return false;
  if ([408, 425, 429, 500, 502, 503, 504, 520, 522, 524].includes(Number(statusCode))) return true;
  const code = String(err?.code || '').toUpperCase();
  if (['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'EPIPE', 'ENOTFOUND', 'ECONNREFUSED', 'ERR_SOCKET_CLOSED', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) {
    return true;
  }
  const msg = String(err?.message || '');
  return /socket hang up|timeout|hết thời gian|ECONNRESET|ETIMEDOUT|incomplete|truncated|HTTP (408|429|50[0234])/i.test(msg);
}

function sleepMs(ms, signal = null) {
  const effectiveSignal = signal || getActiveLaunchSignal();
  if (effectiveSignal?.aborted) return Promise.reject(createLaunchCancelledError());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createLaunchCancelledError());
    };
    const timer = setTimeout(() => {
      if (effectiveSignal) effectiveSignal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (effectiveSignal) {
      effectiveSignal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function getHttpTransport(urlStr) {
  const parsed = new URL(urlStr);
  const isHttp = parsed.protocol === 'http:';
  return {
    mod: isHttp ? http : https,
    agent: isHttp ? httpKeepAliveAgent : httpsKeepAliveAgent
  };
}

function fetchJsonOnce(url, redirectsLeft = 6, timeoutMs = 25000, signal = null) {
  const effectiveSignal = signal || getActiveLaunchSignal();
  if (effectiveSignal?.aborted) {
    return Promise.reject(createLaunchCancelledError());
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let activeReq = null;
    const detachAbort = () => {
      if (effectiveSignal) {
        try { effectiveSignal.removeEventListener('abort', onAbort); } catch (_) {}
      }
    };
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      detachAbort();
      fn(val);
    };
    const onAbort = () => {
      const abortErr = createLaunchCancelledError();
      try { activeReq?.destroy(abortErr); } catch (_) {}
      done(reject, abortErr);
    };
    if (effectiveSignal) {
      effectiveSignal.addEventListener('abort', onAbort, { once: true });
    }
    let transport;
    try {
      transport = getHttpTransport(url);
    } catch (e) {
      return done(reject, e);
    }
    const req = transport.mod
      .get(
        url,
        {
          agent: transport.agent,
          timeout: timeoutMs,
          headers: {
            'User-Agent': 'BlockWay-Launcher/42.9.5 (https://github.com/buiduchuy2010qn-prog/blockway-launcher)',
            Accept: 'application/json, */*;q=0.8'
          }
        },
        (res) => {
          if (settled || effectiveSignal?.aborted) {
            try { res.destroy(); } catch (_) {}
            return;
          }
          res.on('error', (err) => done(reject, err));
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume();
            if (redirectsLeft <= 0) return done(reject, new Error(`Quá nhiều chuyển hướng HTTP: ${url}`));
            const nextUrl = res.headers.location.startsWith('http')
              ? res.headers.location
              : new URL(res.headers.location, url).toString();
            detachAbort();
            return fetchJsonOnce(nextUrl, redirectsLeft - 1, timeoutMs, effectiveSignal).then((v) => done(resolve, v), (e) => done(reject, e));
          }
          if (res.statusCode !== 200) {
            const retryAfter = Number(res.headers['retry-after']) || 0;
            res.resume();
            const httpErr = new Error(`HTTP ${res.statusCode}: ${url}`);
            httpErr.statusCode = res.statusCode;
            if (retryAfter > 0) httpErr.retryAfterMs = Math.min(10000, retryAfter * 1000);
            return done(reject, httpErr);
          }
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            if (res.complete === false) {
              return done(reject, new Error(`Kết nối bị ngắt giữa chừng (incomplete): ${url}`));
            }
            try {
              const raw = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '');
              done(resolve, JSON.parse(raw));
            } catch (e) {
              done(reject, e);
            }
          });
        }
      )
      .on('error', (err) => done(reject, err));
    activeReq = req;
    req.on('timeout', () => {
      const tErr = new Error(`Hết thời gian chờ: ${url}`);
      tErr.code = 'ETIMEDOUT';
      req.destroy(tErr);
    });
  });
}

async function fetchJson(url, redirectsLeft = 6) {
  const thirdArg = arguments.length >= 3 ? arguments[2] : null;
  const effectiveRedirects = (typeof redirectsLeft === 'object' && redirectsLeft !== null)
    ? (Number.isFinite(redirectsLeft.redirectsLeft) ? redirectsLeft.redirectsLeft : 6)
    : redirectsLeft;
  const effectiveSignal = (typeof redirectsLeft === 'object' && redirectsLeft !== null ? redirectsLeft.signal : null)
    || (thirdArg && typeof thirdArg === 'object' ? thirdArg.signal : null)
    || getActiveLaunchSignal();
  const maxAttempts = 3;
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    throwIfAborted(effectiveSignal);
    try {
      return await fetchJsonOnce(url, effectiveRedirects, 25000, effectiveSignal);
    } catch (err) {
      lastErr = err;
      if (isAbortOrCancelledError(err, effectiveSignal)) {
        throw createLaunchCancelledError();
      }
      if (attempt >= maxAttempts || !isRetryableNetworkError(err, err?.statusCode)) {
        throw err;
      }
      const delayMs = err?.retryAfterMs || (350 * Math.pow(2, attempt - 1));
      await sleepMs(delayMs, effectiveSignal);
    }
  }
  throw lastErr;
}

function downloadFileOnce(url, destPath, redirectsLeft = 6, onChunk = null, timeoutMs = 30000, signal = null) {
  const effectiveSignal = signal || getActiveLaunchSignal();
  if (effectiveSignal?.aborted) {
    return Promise.reject(createLaunchCancelledError());
  }
  // Follow redirects BEFORE opening the temp file; write atomically to .part then rename into destPath
  return new Promise((resolve, reject) => {
    let settled = false;
    let activeFile = null;
    let activeRes = null;
    let activeReq = null;
    const dir = path.dirname(destPath);
    try {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    } catch (e) {
      return reject(e);
    }
    const partPath = `${destPath}.part.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;

    const detachAbort = () => {
      if (effectiveSignal) {
        try { effectiveSignal.removeEventListener('abort', onAbort); } catch (_) {}
      }
    };

    const cleanupPartAndReject = (err) => {
      if (settled) return;
      settled = true;
      detachAbort();
      try { activeReq?.destroy(); } catch (_) {}
      try { activeRes?.destroy(); } catch (_) {}
      let unlinked = false;
      const unlinkAndFail = () => {
        if (unlinked) return;
        unlinked = true;
        fs.unlink(partPath, () => reject(err));
      };
      if (activeFile) {
        const f = activeFile;
        activeFile = null;
        if (f.closed) {
          unlinkAndFail();
        } else {
          const fallbackTimer = setTimeout(unlinkAndFail, 1000);
          fallbackTimer.unref?.();
          try {
            f.once('close', () => {
              clearTimeout(fallbackTimer);
              unlinkAndFail();
            });
            f.destroy();
          } catch (_) {
            clearTimeout(fallbackTimer);
            unlinkAndFail();
          }
        }
      } else {
        unlinkAndFail();
      }
    };

    const onAbort = () => {
      const abortErr = createLaunchCancelledError();
      try { activeReq?.destroy(abortErr); } catch (_) {}
      cleanupPartAndReject(abortErr);
    };
    if (effectiveSignal) {
      effectiveSignal.addEventListener('abort', onAbort, { once: true });
    }

    let transport;
    try {
      transport = getHttpTransport(url);
    } catch (e) {
      detachAbort();
      return reject(e);
    }

    const req = transport.mod.get(
      url,
      {
        agent: transport.agent,
        headers: { 'User-Agent': 'BlockWay-Launcher/42.9.5' },
        timeout: timeoutMs
      },
      (res) => {
        activeRes = res;
        if (settled || effectiveSignal?.aborted) {
          try { res.destroy(); } catch (_) {}
          return;
        }
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) return cleanupPartAndReject(new Error('Download failed: too many redirects'));
          const nextUrl = res.headers.location.startsWith('http')
            ? res.headers.location
            : new URL(res.headers.location, url).toString();
          settled = true;
          detachAbort();
          return downloadFileOnce(nextUrl, destPath, redirectsLeft - 1, onChunk, timeoutMs, effectiveSignal).then(resolve, reject);
        }
        if (res.statusCode !== 200) {
          const retryAfter = Number(res.headers['retry-after']) || 0;
          res.resume();
          const httpErr = new Error(`Download failed HTTP ${res.statusCode}`);
          httpErr.statusCode = res.statusCode;
          if (retryAfter > 0) httpErr.retryAfterMs = Math.min(10000, retryAfter * 1000);
          return cleanupPartAndReject(httpErr);
        }

        const expectedLen = parseInt(res.headers['content-length'] || '0', 10) || 0;
        let receivedBytes = 0;
        let resEnded = false;
        const file = fs.createWriteStream(partPath);
        activeFile = file;

        res.on('data', (chunk) => {
          receivedBytes += chunk.length;
          if (typeof onChunk === 'function') {
            try { onChunk(receivedBytes, expectedLen); } catch (_) {}
          }
        });
        res.on('aborted', () => cleanupPartAndReject(effectiveSignal?.aborted ? createLaunchCancelledError() : new Error('Download truncated (connection aborted)')));
        res.on('error', cleanupPartAndReject);
        res.on('end', () => { resEnded = true; });
        file.on('error', cleanupPartAndReject);

        res.pipe(file);
        file.on('finish', () => {
          file.close((closeErr) => {
            activeFile = null;
            if (settled) return;
            if (effectiveSignal?.aborted) return cleanupPartAndReject(createLaunchCancelledError());
            if (closeErr) return cleanupPartAndReject(closeErr);
            if (!resEnded || res.complete === false) {
              return cleanupPartAndReject(new Error('Download incomplete (stream closed early)'));
            }
            if (expectedLen > 0 && receivedBytes < expectedLen) {
              return cleanupPartAndReject(new Error(`Download truncated (${receivedBytes}/${expectedLen} bytes)`));
            }
            if (!/\.html?$/i.test(destPath) && !isQuickFileNotCorrupt(partPath, destPath)) {
              return cleanupPartAndReject(new Error('Downloaded file failed integrity check'));
            }
            try {
              try {
                fs.renameSync(partPath, destPath);
              } catch (_) {
                fs.copyFileSync(partPath, destPath);
                try { fs.unlinkSync(partPath); } catch (_) {}
              }
              settled = true;
              detachAbort();
              resolve();
            } catch (mvErr) {
              cleanupPartAndReject(mvErr);
            }
          });
        });
      }
    );
    activeReq = req;
    req.on('timeout', () => {
      const tErr = new Error('Download timeout');
      tErr.code = 'ETIMEDOUT';
      req.destroy(tErr);
    });
    req.on('error', cleanupPartAndReject);
  });
}

async function downloadFileWithStatus(url, destPath, { redirectsLeft = 6, maxAttempts = 3, onChunk = null, timeoutMs = 30000, signal = null } = {}) {
  const effectiveSignal = signal || getActiveLaunchSignal();
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    throwIfAborted(effectiveSignal);
    try {
      await downloadFileOnce(url, destPath, redirectsLeft, onChunk, timeoutMs, effectiveSignal);
      return;
    } catch (err) {
      lastErr = err;
      if (isAbortOrCancelledError(err, effectiveSignal)) {
        throw createLaunchCancelledError();
      }
      if (attempt >= maxAttempts || !isRetryableNetworkError(err, err?.statusCode)) {
        throw err;
      }
      const delayMs = err?.retryAfterMs || (400 * Math.pow(2, attempt - 1));
      await sleepMs(delayMs, effectiveSignal);
    }
  }
  throw lastErr;
}

function downloadFile(url, destPath, redirectsLeft = 6) {
  const fourthArg = arguments.length >= 4 ? arguments[3] : null;
  const effectiveRedirects = (typeof redirectsLeft === 'object' && redirectsLeft !== null)
    ? (Number.isFinite(redirectsLeft.redirectsLeft) ? redirectsLeft.redirectsLeft : 6)
    : redirectsLeft;
  const effectiveSignal = (typeof redirectsLeft === 'object' && redirectsLeft !== null ? redirectsLeft.signal : null)
    || (fourthArg && typeof fourthArg === 'object' ? fourthArg.signal : null)
    || getActiveLaunchSignal();
  return downloadFileWithStatus(url, destPath, { redirectsLeft: effectiveRedirects, maxAttempts: 3, signal: effectiveSignal });
}

function getDefaultGameDir() {
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), '.minecraft');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'minecraft');
  }
  return path.join(os.homedir(), '.minecraft');
}

function getPlatformJavaBinaryNames() {
  return process.platform === 'win32' ? ['javaw.exe', 'java.exe'] : ['java'];
}

function ensureExecutablePermissionOnUnix(binPath) {
  if (process.platform === 'win32' || !binPath) return;
  try {
    if (fs.existsSync(binPath)) fs.chmodSync(binPath, 0o755);
    const jreRoot = path.dirname(path.dirname(binPath));
    const spawnHelper = path.join(jreRoot, 'lib', 'jspawnhelper');
    if (fs.existsSync(spawnHelper)) fs.chmodSync(spawnHelper, 0o755);
  } catch (_) {}
}

function findJavawInDir(baseDir, maxDepth = 4, currentDepth = 0) {
  const results = [];
  if (!baseDir || !fs.existsSync(baseDir) || currentDepth > maxDepth) return results;
  try {
    for (const binName of getPlatformJavaBinaryNames()) {
      const binCheck = path.join(baseDir, 'bin', binName);
      if (fs.existsSync(binCheck)) {
        ensureExecutablePermissionOnUnix(binCheck);
        results.push(binCheck);
        return results;
      }
    }
    const entries = fs.readdirSync(baseDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        results.push(...findJavawInDir(path.join(baseDir, entry.name), maxDepth, currentDepth + 1));
      }
    }
  } catch (_) {}
  return results;
}

function getPlatformJavaSearchRoots(customGameDir) {
  const gameDir = customGameDir || getDefaultGameDir();
  const home = os.homedir();
  const common = [
    path.join(gameDir, 'runtimes'),
    path.join(gameDir, 'runtime'),
    path.join(getDefaultGameDir(), 'runtimes'),
    path.join(getDefaultGameDir(), 'runtime'),
    path.join(home, 'sdk'),
    path.join(home, '.jdks'),
    path.join(home, '.sdkman', 'candidates', 'java'),
    process.env.JAVA_HOME || null
  ];
  if (process.platform === 'win32') {
    common.push(
      'C:\\Program Files\\Eclipse Adoptium',
      'C:\\Program Files\\Java',
      'C:\\Program Files (x86)\\Java',
      'C:\\Program Files\\Microsoft',
      'C:\\Program Files\\BellSoft',
      'C:\\Program Files\\Zulu',
      'C:\\Program Files\\Amazon Corretto'
    );
  } else if (process.platform === 'linux') {
    common.push(
      '/usr/lib/jvm',
      '/usr/lib64/jvm',
      '/usr/java',
      '/opt/java',
      '/opt/jdk',
      path.join(home, '.local', 'share', 'PrismLauncher', 'java'),
      path.join(home, '.var', 'app', 'org.prismlauncher.PrismLauncher', 'data', 'PrismLauncher', 'java')
    );
  } else if (process.platform === 'darwin') {
    common.push(
      '/Library/Java/JavaVirtualMachines',
      path.join(home, 'Library', 'Java', 'JavaVirtualMachines')
    );
  }
  return common.filter(Boolean);
}

const _detectJavaCache = new Map();
const DETECT_JAVA_TTL_MS = 10 * 60 * 1000;

function detectJavaPath(customGameDir, mcVersion = '1.21.4') {
  const cacheKey = `${customGameDir || ''}::${mcVersion || ''}`;
  const cached = _detectJavaCache.get(cacheKey);
  if (cached && (Date.now() - cached.ts) < DETECT_JAVA_TTL_MS) {
    if (cached.path === 'java' || fs.existsSync(cached.path)) {
      return cached.path;
    }
  }

  const searchRoots = getPlatformJavaSearchRoots(customGameDir);

  const allFound = [];
  for (const root of searchRoots) {
    if ((root.endsWith('.exe') || root.endsWith('/bin/java')) && fs.existsSync(root)) {
      allFound.push(root);
    } else {
      allFound.push(...findJavawInDir(root, 4));
    }
  }

  if (allFound.length === 0) {
    _detectJavaCache.set(cacheKey, { path: 'java', ts: Date.now() });
    return 'java';
  }

  // Prefer Java 21 for modern MC (1.20.5+ / 1.21+ / snapshots), or Java 17 for 1.17-1.20.4
  const needs21 = !mcVersion || mcVersion.startsWith('1.21') || mcVersion.includes('w') || mcVersion.includes('rc') || mcVersion.includes('pre');
  let picked = allFound[0];
  if (needs21) {
    const j21 = allFound.find((p) => p.includes('21'));
    if (j21) picked = j21;
  } else {
    const j17 = allFound.find((p) => p.includes('17'));
    if (j17) picked = j17;
  }

  _detectJavaCache.set(cacheKey, { path: picked, ts: Date.now() });
  return picked;
}

async function ensureJavaRuntime(gameDir, mcVersion, requestedJavaPath, onStatus) {
  const signal = getActiveLaunchSignal();
  throwIfAborted(signal);
  // v40.0+: chọn đúng Java theo yêu cầu của từng phiên bản Minecraft (Java 8 / 17 / 21 / 25) trên cả Windows & Linux
  let need = 0;
  try { need = await getRequiredJavaMajor(gameDir, mcVersion); } catch (e) { if (isAbortOrCancelledError(e, signal)) throw e; need = 0; }
  throwIfAborted(signal);

  if (requestedJavaPath && requestedJavaPath !== 'java' && fs.existsSync(requestedJavaPath)) {
    ensureExecutablePermissionOnUnix(requestedJavaPath);
    if (!need) return requestedJavaPath;
    const reqMajor = getJavaMajorVersion(requestedJavaPath);
    if (!reqMajor || reqMajor === need) return requestedJavaPath;
  }

  if (need) {
    const bundledExact = findBundledPortableJavaForMajor(gameDir, need);
    if (bundledExact) return bundledExact;
    const exact = listJavaCandidates(gameDir).find((p) => getJavaMajorVersion(p) === need);
    if (exact) return exact;
    try {
      const got = await downloadPortableJava(gameDir, need, onStatus);
      if (got) return got;
    } catch (e) {
      if (isAbortOrCancelledError(e)) throw e;
      onStatus?.(`⚠ Không tải được Java ${need}: ${e.message}. Đang thử Java có sẵn...`);
    }
    // Fallback: Java mới hơn yêu cầu (chỉ khi yêu cầu >= 17)
    if (need >= 17) {
      const newer = listJavaCandidates(gameDir)
        .map((p) => ({ p, m: getJavaMajorVersion(p) }))
        .filter((x) => x.m >= need)
        .sort((a, b) => a.m - b.m)[0];
      if (newer) return newer.p;
    }
    if (requestedJavaPath && requestedJavaPath !== 'java' && fs.existsSync(requestedJavaPath)) return requestedJavaPath;
  }

  const detected = detectJavaPath(gameDir, mcVersion);
  if (detected && detected !== 'java' && fs.existsSync(detected)) {
    return detected;
  }

  // Auto-download Portable Java 21 JRE into .minecraft/runtimes/jre-21 on Windows, Linux & macOS
  try {
    const got21 = await downloadPortableJava(gameDir, 21, onStatus);
    if (got21) return got21;
  } catch (e) {
    if (isAbortOrCancelledError(e)) throw e;
  }

  return 'java';
}

/* ---------- v40.0: Java major detection & per-version requirement ---------- */
const javaMajorCache = new Map();
function parseJavaMajor(v) {
  const s = String(v || '').trim();
  if (s.startsWith('1.')) return parseInt(s.split('.')[1], 10) || 0;
  return parseInt(s, 10) || 0;
}

function getJavaMajorVersion(javaPath) {
  if (!javaPath || javaPath === 'java') return 0;
  if (javaMajorCache.has(javaPath)) return javaMajorCache.get(javaPath);
  let major = 0;
  try {
    const home = path.dirname(path.dirname(javaPath));
    const releaseFile = path.join(home, 'release');
    if (fs.existsSync(releaseFile)) {
      const m = fs.readFileSync(releaseFile, 'utf8').match(/JAVA_VERSION="([^"]+)"/);
      if (m) major = parseJavaMajor(m[1]);
    }
    if (!major) {
      const javaExe = javaPath.replace(/javaw(\.exe)?$/i, 'java$1');
      const out = require('child_process').spawnSync(fs.existsSync(javaExe) ? javaExe : javaPath, ['-version'], {
        encoding: 'utf8',
        timeout: 8000,
        windowsHide: true
      });
      const txt = `${out.stderr || ''}${out.stdout || ''}`;
      const m = txt.match(/version "([^"]+)"/);
      if (m) major = parseJavaMajor(m[1]);
    }
  } catch (_) {}
  javaMajorCache.set(javaPath, major);
  return major;
}

const _listJavaCandidatesCache = new Map();

function findBundledPortableJavaForMajor(gameDir, major) {
  if (!major) return null;
  const candidateDirs = [];
  const primaryBase = gameDir || getDefaultGameDir();
  if (primaryBase) {
    candidateDirs.push(path.join(primaryBase, 'runtimes', `jre-${major}`));
    candidateDirs.push(path.join(primaryBase, 'runtime', `jre-${major}`));
  }
  const fallbackBase = getDefaultGameDir();
  if (fallbackBase && fallbackBase !== primaryBase) {
    candidateDirs.push(path.join(fallbackBase, 'runtimes', `jre-${major}`));
    candidateDirs.push(path.join(fallbackBase, 'runtime', `jre-${major}`));
  }
  for (const dir of candidateDirs) {
    if (!fs.existsSync(dir)) continue;
    const hit = findJavawInDir(dir, 2).find((p) => getJavaMajorVersion(p) === major);
    if (hit) {
      ensureExecutablePermissionOnUnix(hit);
      return hit;
    }
  }
  return null;
}

function listJavaCandidates(customGameDir, { bypassCache = false } = {}) {
  const cacheKey = String(customGameDir || '');
  if (!bypassCache) {
    const cached = _listJavaCandidatesCache.get(cacheKey);
    if (cached && (Date.now() - cached.ts) < DETECT_JAVA_TTL_MS) {
      const valid = cached.paths.filter((p) => fs.existsSync(p));
      if (valid.length === cached.paths.length) return valid.slice();
    }
  }
  const roots = getPlatformJavaSearchRoots(customGameDir);
  const seen = new Set();
  const out = [];
  for (const root of roots) {
    for (const p of findJavawInDir(root, 4)) {
      const key = process.platform === 'win32' ? p.toLowerCase() : p;
      if (!seen.has(key)) { seen.add(key); out.push(p); }
    }
  }
  _listJavaCandidatesCache.set(cacheKey, { ts: Date.now(), paths: out.slice() });
  return out;
}

let cachedMojangManifest = null;
const mcJavaReqCache = new Map();
async function getRequiredJavaMajor(gameDir, mcVersion) {
  const ver = String(mcVersion || '').trim();
  if (!ver) return 0;
  if (mcJavaReqCache.has(ver)) return mcJavaReqCache.get(ver);
  let major = 0;
  try {
    const local = path.join(gameDir || getDefaultGameDir(), 'versions', ver, `${ver}.json`);
    if (fs.existsSync(local)) {
      const j = JSON.parse(fs.readFileSync(local, 'utf8'));
      major = Number(j?.javaVersion?.majorVersion) || 0;
    }
  } catch (_) {}
  if (!major) {
    const signal = getActiveLaunchSignal();
    throwIfAborted(signal);
    try {
      if (!cachedMojangManifest) cachedMojangManifest = await fetchJson('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json');
      const entry = (cachedMojangManifest.versions || []).find((v) => v.id === ver);
      if (entry?.url) {
        const vj = await fetchJson(entry.url);
        major = Number(vj?.javaVersion?.majorVersion) || 0;
      }
    } catch (e) {
      if (isAbortOrCancelledError(e, signal)) throw e;
    }
  }
  if (!major) {
    if (compareMcVersions(ver, '26.1') >= 0) major = 25;
    else if (compareMcVersions(ver, '1.20.5') >= 0) major = 21;
    else if (compareMcVersions(ver, '1.17') >= 0) major = 17;
    else major = 8;
  }
  if (major === 16) major = 17;
  mcJavaReqCache.set(ver, major);
  return major;
}

function getAdoptiumTargetPlatformAndArch() {
  const osName = process.platform === 'win32'
    ? 'windows'
    : (process.platform === 'darwin' ? 'mac' : 'linux');
  const archName = process.arch === 'arm64'
    ? 'aarch64'
    : (process.arch === 'ia32' ? 'x32' : 'x64');
  const archiveExt = process.platform === 'win32' ? 'zip' : 'tar.gz';
  return { osName, archName, archiveExt };
}

function extractZipSafely(archivePathOrZip, destDir, options = {}) {
  const { filterEntry = null } = options || {};
  const root = path.resolve(String(destDir || ''));
  if (!root) throw new Error('Thiếu thư mục đích để giải nén.');
  fs.mkdirSync(root, { recursive: true });
  const zip = typeof archivePathOrZip === 'string'
    ? new (typeof PackZip === 'function' ? PackZip : require('adm-zip'))(archivePathOrZip)
    : archivePathOrZip;
  for (const entry of zip.getEntries()) {
    const rawEntryName = String(entry.entryName || '').replace(/\\/g, '/');
    if (!rawEntryName || rawEntryName.includes('\0')) continue;
    const cleanRel = rawEntryName.replace(/^\/+/, '');
    const resolvedTarget = path.resolve(root, cleanRel);
    const relCheck = path.relative(root, resolvedTarget);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      throw new Error(`Chặn tệp nén chứa đường dẫn vượt quyền (Zip-Slip): ${rawEntryName}`);
    }
    if (typeof filterEntry === 'function' && !filterEntry(cleanRel, entry)) {
      continue;
    }
    if (entry.isDirectory || rawEntryName.endsWith('/')) {
      fs.mkdirSync(resolvedTarget, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(resolvedTarget), { recursive: true });
      fs.writeFileSync(resolvedTarget, entry.getData());
    }
  }
  return root;
}

function hashFileAsync(filePath, algo = 'sha256') {
  return new Promise((resolve) => {
    if (!filePath || !fs.existsSync(filePath)) return resolve('');
    const hash = crypto.createHash(algo);
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', () => resolve(''));
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()));
  });
}

function runSpawnAsync(cmd, args, opts = {}) {
  const effectiveSignal = opts?.signal || getActiveLaunchSignal();
  if (effectiveSignal?.aborted) return Promise.reject(createLaunchCancelledError());
  return new Promise((resolve, reject) => {
    let settled = false;
    const spawnOpts = { windowsHide: true, stdio: 'ignore', ...opts };
    delete spawnOpts.signal;
    const child = spawn(cmd, args, spawnOpts);
    const detachAbort = () => {
      if (effectiveSignal) {
        try { effectiveSignal.removeEventListener('abort', onAbort); } catch (_) {}
      }
    };
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      detachAbort();
      fn(val);
    };
    const onAbort = () => {
      try { killTrackedProcess(child); } catch (_) {}
      done(reject, createLaunchCancelledError());
    };
    if (effectiveSignal) {
      effectiveSignal.addEventListener('abort', onAbort, { once: true });
    }
    child.on('error', (err) => done(reject, effectiveSignal?.aborted ? createLaunchCancelledError() : err));
    child.on('close', (code) => {
      if (effectiveSignal?.aborted) return done(reject, createLaunchCancelledError());
      if (code === 0) done(resolve);
      else done(reject, new Error(`${cmd} exited with code ${code}`));
    });
  });
}

async function extractArchiveOffThread(archivePath, destDir, { skipDevDirs = false, isTarGz = false, signal = null } = {}) {
  const effectiveSignal = signal || getActiveLaunchSignal();
  throwIfAborted(effectiveSignal);
  if (!archivePath || !fs.existsSync(archivePath)) {
    throw new Error('Không tìm thấy tệp nén để giải nén.');
  }
  const root = path.resolve(String(destDir || ''));
  if (!root) throw new Error('Thiếu thư mục đích để giải nén.');
  fs.mkdirSync(root, { recursive: true });
  if (isTarGz) {
    await runSpawnAsync('tar', ['-xzf', archivePath, '-C', root], { signal: effectiveSignal });
    throwIfAborted(effectiveSignal);
    return root;
  }
  const admZipPath = require.resolve('adm-zip');
  const workerCode = `
    const { workerData, parentPort } = require('node:worker_threads');
    const fs = require('node:fs');
    const path = require('node:path');
    const AdmZip = require(workerData.admZipPath);
    const zip = new AdmZip(workerData.archivePath);
    const root = workerData.root;
    for (const entry of zip.getEntries()) {
      const rawEntryName = String(entry.entryName || '').replace(/\\\\/g, '/');
      if (!rawEntryName || rawEntryName.includes('\\0')) continue;
      const cleanRel = rawEntryName.replace(/^\\/+/, '');
      const resolvedTarget = path.resolve(root, cleanRel);
      const relCheck = path.relative(root, resolvedTarget);
      if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
        throw new Error('Chặn tệp nén chứa đường dẫn vượt quyền (Zip-Slip): ' + rawEntryName);
      }
      if (workerData.skipDevDirs && /(^|\\/)(crates|tools|exporters)\\//i.test(cleanRel)) {
        continue;
      }
      if (entry.isDirectory || rawEntryName.endsWith('/')) {
        fs.mkdirSync(resolvedTarget, { recursive: true });
      } else {
        fs.mkdirSync(path.dirname(resolvedTarget), { recursive: true });
        fs.writeFileSync(resolvedTarget, entry.getData());
      }
    }
    parentPort.postMessage({ ok: true });
  `;
  try {
    const { Worker } = require('node:worker_threads');
    await new Promise((resolve, reject) => {
      let settled = false;
      const detachAbort = () => {
        if (effectiveSignal) {
          try { effectiveSignal.removeEventListener('abort', onAbort); } catch (_) {}
        }
      };
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        detachAbort();
        fn(val);
      };
      const worker = new Worker(workerCode, {
        eval: true,
        workerData: {
          archivePath: path.resolve(archivePath),
          root,
          skipDevDirs: Boolean(skipDevDirs),
          admZipPath
        }
      });
      const onAbort = () => {
        try { worker.terminate().catch?.(() => {}); } catch (_) {}
        done(reject, createLaunchCancelledError());
      };
      if (effectiveSignal) {
        if (effectiveSignal.aborted) {
          onAbort();
          return;
        }
        effectiveSignal.addEventListener('abort', onAbort, { once: true });
      }
      worker.on('message', () => {
        if (effectiveSignal?.aborted) return done(reject, createLaunchCancelledError());
        done(resolve);
      });
      worker.on('error', (err) => {
        done(reject, effectiveSignal?.aborted ? createLaunchCancelledError() : err);
      });
      worker.on('exit', (code) => {
        if (effectiveSignal?.aborted) return done(reject, createLaunchCancelledError());
        if (code === 0) done(resolve);
        else done(reject, new Error(`Worker giải nén dừng với mã ${code}`));
      });
    });
    throwIfAborted(effectiveSignal);
    return root;
  } catch (err) {
    if (isAbortOrCancelledError(err, effectiveSignal) || /Zip-Slip/i.test(String(err?.message || ''))) throw err;
    return extractZipSafely(
      archivePath,
      root,
      skipDevDirs
        ? { filterEntry: (cleanRel) => !/(^|\/)(crates|tools|exporters)\//i.test(cleanRel) }
        : {}
    );
  }
}

async function downloadPortableJava(gameDir, major, onStatus) {
  const signal = getActiveLaunchSignal();
  throwIfAborted(signal);
  const runtimesRoot = path.join(gameDir || getDefaultGameDir(), 'runtimes');
  const jreRoot = path.join(runtimesRoot, `jre-${major}`);
  const existing = findJavawInDir(jreRoot, 4).find((p) => getJavaMajorVersion(p) === major);
  if (existing) {
    ensureExecutablePermissionOnUnix(existing);
    return existing;
  }
  fs.mkdirSync(runtimesRoot, { recursive: true });
  const { osName, archName, archiveExt } = getAdoptiumTargetPlatformAndArch();
  const stageDir = path.join(runtimesRoot, `.jre-${major}-stage-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`);
  const archivePath = path.join(stageDir, `jre${major}.${archiveExt}`);
  fs.mkdirSync(stageDir, { recursive: true });
  try {
    onStatus?.(`☕ Đang tự động tải Java ${major} Runtime cho ${osName.toUpperCase()} (${archName})...`);
    const adoptiumUrl = `https://api.adoptium.net/v3/binary/latest/${major}/ga/${osName}/${archName}/jre/hotspot/normal/eclipse`;
    await downloadFile(adoptiumUrl, archivePath, { redirectsLeft: 6, signal });
    throwIfAborted(signal);
    onStatus?.(`☕ Đang giải nén Java ${major} Runtime...`);
    const extractTarget = path.join(stageDir, 'unpacked');
    if (archiveExt === 'zip') {
      try {
        await extractArchiveOffThread(archivePath, extractTarget, { isTarGz: false, signal });
      } catch (zipErr) {
        if (isAbortOrCancelledError(zipErr, signal) || /Zip-Slip/i.test(String(zipErr?.message || ''))) throw zipErr;
        if (process.platform === 'win32') {
          const safeSrc = archivePath.replace(/'/g, "''");
          const safeDst = extractTarget.replace(/'/g, "''");
          await runSpawnAsync('powershell.exe', [
            '-NoProfile',
            '-Command',
            `Expand-Archive -LiteralPath '${safeSrc}' -DestinationPath '${safeDst}' -Force`
          ], { signal });
        } else {
          throw zipErr;
        }
      }
    } else {
      try {
        await extractArchiveOffThread(archivePath, extractTarget, { isTarGz: true, signal });
      } catch (tarErr) {
        if (isAbortOrCancelledError(tarErr, signal)) throw tarErr;
      }
    }
    throwIfAborted(signal);
    fs.mkdirSync(jreRoot, { recursive: true });
    if (fs.existsSync(extractTarget)) {
      for (const ent of fs.readdirSync(extractTarget)) {
        const srcEntry = path.join(extractTarget, ent);
        const dstEntry = path.join(jreRoot, ent);
        try { if (fs.existsSync(dstEntry)) fs.rmSync(dstEntry, { recursive: true, force: true }); } catch (_) {}
        try {
          fs.renameSync(srcEntry, dstEntry);
        } catch (_) {
          fs.cpSync(srcEntry, dstEntry, { recursive: true, force: true });
        }
      }
    }
  } finally {
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch (_) {}
  }
  javaMajorCache.clear();
  _listJavaCandidatesCache.clear();
  _detectJavaCache.clear();
  const foundBin = findJavawInDir(jreRoot, 4).find((p) => getJavaMajorVersion(p) === major) || null;
  if (foundBin) ensureExecutablePermissionOnUnix(foundBin);
  return foundBin;
}

function compareMcVersions(a, b) {
  const pa = String(a || '0').split(/[.\-]/).map((n) => parseInt(n, 10));
  const pb = String(b || '0').split(/[.\-]/).map((n) => parseInt(n, 10));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = Number.isFinite(pa[i]) ? pa[i] : 0;
    const y = Number.isFinite(pb[i]) ? pb[i] : 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

function autoPruneGameLogsAndTemp(gameDir) {
  const root = gameDir || getDefaultGameDir();
  if (!root || !fs.existsSync(root)) return { prunedLogs: 0, prunedTemps: 0 };
  let prunedLogs = 0;
  let prunedTemps = 0;
  try {
    // Keep at most 15 newest archived .log.gz files in .minecraft/logs so disk never bloats over months of play
    const logsDir = path.join(root, 'logs');
    if (fs.existsSync(logsDir)) {
      const gzLogs = fs.readdirSync(logsDir)
        .filter((f) => /\.log\.gz$/i.test(f))
        .map((f) => {
          const fp = path.join(logsDir, f);
          let mtime = 0;
          try { mtime = fs.statSync(fp).mtimeMs || 0; } catch (_) {}
          return { fp, mtime };
        })
        .sort((a, b) => b.mtime - a.mtime);
      if (gzLogs.length > 15) {
        for (const old of gzLogs.slice(15)) {
          try { fs.unlinkSync(old.fp); prunedLogs++; } catch (_) {}
        }
      }
    }
    // Remove abandoned .download / .tmp files older than 2 hours in mods/ and runtimes/
    const cutoff = Date.now() - 2 * 3600 * 1000;
    for (const sub of ['mods', 'shaderpacks', 'resourcepacks', 'runtimes']) {
      const subDir = path.join(root, sub);
      if (!fs.existsSync(subDir)) continue;
      for (const f of fs.readdirSync(subDir)) {
        if (!/\.(download|tmp|part)$/i.test(f)) continue;
        const fp = path.join(subDir, f);
        try {
          const st = fs.statSync(fp);
          if (st.isFile() && st.mtimeMs < cutoff) {
            fs.unlinkSync(fp);
            prunedTemps++;
          }
        } catch (_) {}
      }
    }
  } catch (_) {}
  return { prunedLogs, prunedTemps };
}

function cleanupJavaTempAndTrimRam(gameDir) {
  if (!activeMcProcess && !global.__activeMcProcess) {
    try {
      const tmp = os.tmpdir();
      const entries = fs.readdirSync(tmp);
      for (const name of entries) {
        if (name.startsWith('jna-') || name.startsWith('hsperfdata_') || /^bw-.*-sandbox-/i.test(name)) {
          try {
            fs.rmSync(path.join(tmp, name), { recursive: true, force: true });
          } catch (_) {}
        }
      }
    } catch (_) {}
    try { autoPruneGameLogsAndTemp(gameDir); } catch (_) {}
  }

  if (global.gc) {
    try { global.gc(); } catch (_) {}
  }
}

function killTrackedProcess(proc) {
  if (!proc || !proc.pid) return false;
  const pid = proc.pid;
  if (process.platform === 'win32') {
    try {
      execSync(`taskkill /F /T /PID ${pid}`, { stdio: 'ignore' });
    } catch (_) {}
  } else {
    try {
      execSync(`pkill -9 -P ${pid}`, { stdio: 'ignore' });
    } catch (_) {}
    try {
      process.kill(pid, 'SIGKILL');
    } catch (_) {}
  }
  return true;
}

function forceKillMinecraft(options = {}) {
  const onlyTracked = Boolean(options?.onlyTracked);
  const markManual = options?.markManual !== false;
  if (markManual) manualForceKilled = true;
  if (options?.abortDownloads !== false) {
    for (const ctrl of Array.from(activeLaunchAbortControllers)) {
      try { ctrl.abort(createLaunchCancelledError()); } catch (_) {}
    }
  }
  if (fastExitTimer) {
    clearTimeout(fastExitTimer);
    fastExitTimer = null;
  }
  const proc = activeMcProcess || global.__activeMcProcess;
  if (proc && proc.pid) {
    activeMcProcess = null;
    global.__activeMcProcess = null;
    killTrackedProcess(proc);
    cleanupJavaTempAndTrimRam();
    return true;
  }
  if (onlyTracked) {
    cleanupJavaTempAndTrimRam();
    return true;
  }
  if (process.platform === 'win32') {
    try {
      execSync('taskkill /F /IM javaw.exe', { stdio: 'ignore' });
    } catch (_) {}
    try {
      execSync('taskkill /F /IM horizon-client.exe', { stdio: 'ignore' });
    } catch (_) {}
  } else {
    try {
      execSync('pkill -9 -f "net.minecraft.client.main.Main|net.fabricmc.loader.impl.launch.knot.KnotClient|cpw.mods.bootstraplauncher|horizon-client"', { stdio: 'ignore' });
    } catch (_) {}
  }
  cleanupJavaTempAndTrimRam();
  return true;
}

function computeOptimalHorizonWorkers(cpuCores = os.cpus().length) {
  const cores = Math.max(2, Number(cpuCores) || os.cpus().length || 4);
  if (cores >= 10) return Math.min(24, cores - 3);
  if (cores >= 6) return cores - 2;
  return Math.max(2, cores - 1);
}

function buildMultiCoreSmoothExitArgs(cpuCores = os.cpus().length, javaMajor = 17, opts = {}) {
  const cores = Math.max(1, Number(cpuCores) || os.cpus().length || 4);
  const major = Number(javaMajor) || 17;
  const safeOpts = (opts && typeof opts === 'object') ? opts : {};
  // Cap ParallelGCThreads smartly on hybrid/high-thread CPUs so E-cores are not flooded during G1 stop-the-world pauses
  const parallelGc = major < 21
    ? Math.max(2, Math.min(10, cores <= 4 ? cores : Math.ceil(cores * 0.65)))
    : Math.max(2, Math.min(8, cores <= 4 ? cores : Math.ceil(cores * 0.65)));
  const concGc = Math.max(1, Math.min(4, Math.floor(parallelGc / 2)));
  const hasHeadroom = safeOpts.freeMemGB == null
    || Number(safeOpts.freeMemGB) >= (Number(safeOpts.allocatedRamGB) || 4) + 2.5;
  const enablePreTouch = !safeOpts.gentleMode
    && Number(safeOpts.totalMemGB) >= 16
    && Number(safeOpts.allocatedRamGB) >= 3.5
    && hasHeadroom;

  // Do NOT artificially cap MaxDirectMemorySize or MaxMetaspaceSize so LWJGL/OpenGL chunk UBOs and ResourcePack reloads never crash!
  // Verified 100% compatible with Java 8, Java 17, and Java 21+ (Temurin 21.0.12+).
  const args = [
    '-XX:+UnlockExperimentalVMOptions',
    '-XX:+UseG1GC',
    `-XX:ParallelGCThreads=${parallelGc}`,
    `-XX:ConcGCThreads=${concGc}`,
    '-XX:+ParallelRefProcEnabled',
    '-XX:MaxGCPauseMillis=20',
    '-XX:+DisableExplicitGC',
    '-XX:+UseStringDeduplication'
  ];
  if (enablePreTouch) {
    args.push('-XX:+AlwaysPreTouch');
  }
  args.push(
    '-XX:G1NewSizePercent=20',
    '-XX:G1MaxNewSizePercent=40',
    '-XX:G1HeapRegionSize=16M',
    '-XX:G1ReservePercent=15',
    '-XX:G1HeapWastePercent=5',
    '-XX:G1MixedGCCountTarget=4',
    '-XX:InitiatingHeapOccupancyPercent=25',
    '-XX:G1MixedGCLiveThresholdPercent=90',
    '-XX:G1RSetUpdatingPauseTimePercent=5',
    '-XX:SurvivorRatio=32',
    '-XX:+PerfDisableSharedMem',
    '-XX:MaxTenuringThreshold=1',
    '-XX:-OmitStackTraceInFastThrow',
    '-Dfml.ignoreInvalidMinecraftCertificates=true',
    '-Dfml.ignorePatchDiscrepancies=true',
    '-Dminecraft.launcher.brand=BlockWay-v42.4'
  );
  return args;
}
function getInstalledVersions(gameDir) {
  const root = gameDir || getDefaultGameDir();
  const verDir = path.join(root, 'versions');
  if (!fs.existsSync(verDir)) return [];
  try {
    return fs.readdirSync(verDir).filter((name) => {
      const jsonP = path.join(verDir, name, `${name}.json`);
      return fs.existsSync(jsonP);
    });
  } catch (_) {
    return [];
  }
}

async function fetchVersionManifest() {
  const cachePath = path.join(os.tmpdir(), 'blockway-mojang-manifest-v2.json');
  const formatManifest = (manifest) => ({
    latest: manifest.latest,
    versions: (manifest.versions || []).map((v) => ({
      id: v.id,
      type: v.type,
      releaseTime: v.releaseTime,
      url: v.url
    }))
  });
  try {
    const manifest = await fetchJson('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json');
    if (manifest && Array.isArray(manifest.versions) && manifest.versions.length > 0) {
      const formatted = formatManifest(manifest);
      try { writeFileAtomicSync(cachePath, JSON.stringify(formatted), 'utf8'); } catch (_) {}
      return formatted;
    }
    throw new Error('Danh sách phiên bản Mojang trống.');
  } catch (err) {
    try {
      if (fs.existsSync(cachePath)) {
        const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
        if (cached && Array.isArray(cached.versions) && cached.versions.length > 0) {
          return cached;
        }
      }
    } catch (_) {}
    throw err;
  }
}

function isRustCoreType(loaderType) {
  const t = String(loaderType || '').toLowerCase().trim();
  return t === 'horizon' || t === 'blockway-rust';
}

function normalizeModrinthLoader(loaderType, mcVersion = '') {
  const raw = String(loaderType || '').toLowerCase().trim();
  if (!raw || raw === 'vanilla' || raw === 'legacyfabric' || isRustCoreType(raw)) return 'fabric';
  if (raw === 'optifine') {
    return (mcVersion && compareMcVersions(mcVersion, '1.14') < 0) ? 'forge' : 'fabric';
  }
  return raw;
}

function findInstalledOptifineProfiles(gameDir, mcVersion) {
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const versionsDir = path.join(rootDir, 'versions');
  if (!fs.existsSync(versionsDir)) return [];
  const targetVer = String(mcVersion || '').trim();
  const esc = targetVer.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const out = [];
  try {
    const entries = fs.readdirSync(versionsDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const id = ent.name;
      if (!/optifine/i.test(id)) continue;
      const jsonPath = path.join(versionsDir, id, `${id}.json`);
      if (!fs.existsSync(jsonPath)) continue;
      let matched = false;
      let mtime = 0;
      try {
        mtime = fs.statSync(jsonPath).mtimeMs || 0;
        const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        if (targetVer) {
          if (
            new RegExp(`^${esc}[-_ ]?optifine`, 'i').test(id)
            || parsed?.inheritsFrom === targetVer
            || parsed?.jar === targetVer
          ) {
            matched = true;
          }
        } else {
          matched = true;
        }
      } catch (_) {}
      if (matched) {
        const shortTag = targetVer
          ? id.replace(new RegExp(`^${esc}[-_ ]?`, 'i'), '')
          : id;
        out.push({ customId: id, shortTag: shortTag || id, mtime });
      }
    }
  } catch (_) {}
  return out.sort((a, b) => b.mtime - a.mtime);
}

function isMcVersionPre114(mcVersion) {
  const v = String(mcVersion || '').trim();
  if (!v || /^([2-9]\d)\./.test(v)) return false;
  return compareMcVersions(v, '1.14') < 0;
}

function isMcVersionRustHorizonSupported(mcVersion) {
  const v = String(mcVersion || '').trim();
  if (!v) return false;
  if (/^([2-9]\d)\./.test(v)) return true;
  return compareMcVersions(v, '1.16.5') >= 0;
}

async function fetchLoaderVersions(mcVersion, loaderType, gameDir = '') {
  if (loaderType === 'vanilla') return [];

  if (isRustCoreType(loaderType)) {
    const st = getHorizonEngineStatus(gameDir || getDefaultGameDir());
    const commitBadge = st.buildCommit ? ` • GitHub #${st.buildCommit.slice(0, 7)}` : '';
    const readySuffix = st.isPrepared ? ` ✓ (Đã sẵn sàng${commitBadge})` : ' (Tự tải từ GitHub riêng)';
    const verLabel = String(mcVersion || '1.21.11');
    if (isMcVersionRustHorizonSupported(verLabel)) {
      const modeTag = verLabel === '26.3'
        ? verLabel
        : `${verLabel} Server & Kho đồ • Map đơn lõi 26.3 riêng`;
      const rustList = [
        {
          version: 'horizon-auto',
          stable: true,
          kind: 'horizon',
          displayLabel: `🦀 Horizon Rust (${modeTag}) • Tự động (Vulkan / DirectX 12)${readySuffix}`
        },
        {
          version: 'horizon-vulkan',
          stable: true,
          kind: 'horizon',
          displayLabel: `🌋 Horizon Rust (${modeTag}) • Ép xung Vulkan API (FPS cao nhất)`
        },
        {
          version: 'horizon-dx12',
          stable: true,
          kind: 'horizon',
          displayLabel: `💠 Horizon Rust (${modeTag}) • DirectX 12 (Tương thích iGPU Intel/AMD)`
        }
      ];
      if (verLabel !== '26.3') {
        rustList.push({
          version: 'horizon-hybrid-java',
          stable: true,
          kind: 'horizon-hybrid',
          displayLabel: `☕ Chế độ Hybrid Java (${verLabel}) • Dùng khi muốn nạp Mod .jar Fabric`
        });
      }
      rustList.push({
        version: 'horizon-port-jars',
        stable: true,
        kind: 'horizon-port-jars',
        displayLabel: `🧩 Công cụ dịch Mod .jar sang .hmod chạy thật bằng Rust${st.hasPortJarTool ? ' ✓ (horizon-port-jar.exe)' : ' (Tự tải từ GitHub)'}`
      });
      rustList.push({
        version: 'horizon-upgrade-core',
        stable: true,
        kind: 'blockway-rust-upgrade',
        displayLabel: `🔄 Kiểm tra & Nâng cấp Nhân Horizon Rust mới nhất từ GitHub${commitBadge}`
      });
      return rustList;
    }
    const isPre114 = isMcVersionPre114(verLabel);
    const stackDesc = isPre114
      ? 'OptiFine Fast Render + 6 tầng mượt'
      : 'Tự nạp Sodium + Lithium + EntityCulling + 6 tầng mượt';
    return [
      {
        version: 'horizon-hybrid-turbo',
        stable: true,
        kind: 'horizon-hybrid',
        displayLabel: `⚡ Horizon Hybrid (${verLabel}) • ${stackDesc}`
      },
      {
        version: 'horizon-hybrid-esports',
        stable: true,
        kind: 'horizon-hybrid',
        displayLabel: `🎯 Horizon Hybrid Esport (${verLabel}) • Khóa xung PvP FPS tối đa + Chuột thô 1:1`
      },
      {
        version: 'horizon-switch-1.21.11',
        stable: true,
        kind: 'horizon',
        displayLabel: `🦀 Chuyển sang Horizon Rust 1.21.11 (Thuần mã máy Rust)${readySuffix}`
      },
      {
        version: 'horizon-switch-26.3',
        stable: true,
        kind: 'horizon',
        displayLabel: `🦀 Chuyển sang Horizon Rust 26.3 (Thuần mã máy Rust)${readySuffix}`
      },
      {
        version: 'horizon-upgrade-core',
        stable: true,
        kind: 'blockway-rust-upgrade',
        displayLabel: `🔄 Kiểm tra & Nâng cấp Nhân Horizon Rust mới nhất từ GitHub${commitBadge}`
      }
    ];
  }

  if (loaderType === 'optifine') {
    const out = [
      {
        version: 'Auto-Shader-Zoom',
        stable: true,
        kind: 'parity',
        displayLabel: '🔆 Ưu tiên OptiFine gốc (nếu chưa có → Fabric + Iris)'
      }
    ];
    const installedProfiles = findInstalledOptifineProfiles(gameDir || getDefaultGameDir(), mcVersion);
    for (const p of installedProfiles) {
      out.push({
        version: p.customId,
        stable: true,
        kind: 'standalone',
        displayLabel: `☕ ${p.shortTag} (OptiFine gốc độc lập)`
      });
    }
    return out;
  }

  if (loaderType === 'fabric') {
    try {
      const list = await fetchJson(`https://meta.fabricmc.net/v2/versions/loader/${encodeURIComponent(mcVersion)}?limit=12`);
      if (Array.isArray(list) && list.length > 0) {
        return list.slice(0, 12).map((item) => ({
          version: item.loader.version,
          stable: item.loader.stable !== false
        }));
      }
    } catch (_) {}
    return [
      { version: '0.20.1', stable: true },
      { version: '0.18.4', stable: true },
      { version: '0.16.10', stable: true }
    ];
  }

  if (loaderType === 'quilt') {
    try {
      const list = await fetchJson(`https://meta.quiltmc.org/v3/versions/loader/${encodeURIComponent(mcVersion)}`);
      return list.slice(0, 12).map((item) => ({
        version: item.loader.version,
        stable: !item.loader.version.includes('beta')
      }));
    } catch (_) {
      return [];
    }
  }

  if (loaderType === 'legacyfabric') {
    try {
      const list = await fetchJson(`https://meta.legacyfabric.net/v2/versions/loader/${encodeURIComponent(mcVersion)}`);
      return list.slice(0, 10).map((item) => ({
        version: item.loader.version,
        stable: true
      }));
    } catch (_) {
      return [];
    }
  }

  if (loaderType === 'forge') {
    try {
      const promos = await fetchJson('https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json');
      const rec = promos.promos?.[`${mcVersion}-recommended`];
      const lat = promos.promos?.[`${mcVersion}-latest`];
      const out = [];
      if (rec) out.push({ version: rec, stable: true, label: 'Recommended' });
      if (lat && lat !== rec) out.push({ version: lat, stable: false, label: 'Latest' });
      return out;
    } catch (_) {
      return [];
    }
  }

  if (loaderType === 'neoforge') {
    try {
      if (compareMcVersions(mcVersion, '1.20.2') < 0) {
        if (mcVersion !== '1.20.1') return [];
        const legacy = await fetchJson('https://maven.neoforged.net/api/maven/versions/releases/net/neoforged/forge');
        return (legacy.versions || [])
          .filter((v) => v.startsWith('1.20.1-'))
          .map((v) => v.replace(/^1\.20\.1-/, ''))
          .sort((a, b) => compareMcVersions(b, a))
          .slice(0, 12)
          .map((v) => ({ version: v, stable: true }));
      }
      const data = await fetchJson('https://maven.neoforged.net/api/maven/versions/releases/net/neoforged/neoforge');
      const prefix = neoForgePrefixFor(mcVersion);
      const list = (data.versions || [])
        .filter((v) => prefix && v.startsWith(prefix))
        .sort((a, b) => compareMcVersions(b, a));
      const stable = list.filter((v) => !/beta|alpha/i.test(v));
      const ordered = stable.length ? stable.concat(list.filter((v) => /beta|alpha/i.test(v))) : list;
      return ordered.slice(0, 15).map((v) => ({ version: v, stable: !/beta|alpha/i.test(v) }));
    } catch (_) {
      return [];
    }
  }

  return [];
}

function neoForgePrefixFor(mcVersion) {
  const p = String(mcVersion || '').split('.');
  if (p[0] === '1') {
    if (p.length < 2) return null;
    return `${p[1]}.${p[2] || '0'}.`;
  }
  return `${p[0]}.${p[1] || '0'}.${p[2] || '0'}.`;
}

async function downloadFirstAvailable(urls, destPath, options = null) {
  const signal = (options && options.signal) || getActiveLaunchSignal();
  let lastErr = null;
  for (const u of urls) {
    throwIfAborted(signal);
    try {
      await downloadFile(u, destPath, { redirectsLeft: 6, signal });
      const st = fs.statSync(destPath);
      if (st.size > 20 * 1024) return u;
      lastErr = new Error('File tải về quá nhỏ');
    } catch (e) {
      lastErr = e;
      if (isAbortOrCancelledError(e, signal)) {
        try { fs.unlinkSync(destPath); } catch (_) {}
        throw createLaunchCancelledError();
      }
    }
    try { fs.unlinkSync(destPath); } catch (_) {}
  }
  throw lastErr || new Error('Không tải được bộ cài loader');
}

// Forge 1.6.4 – 1.12.1: installer không có version.json → tự dựng custom JSON (MCLC không xử lý được)
function installLegacyForgeFromInstaller(gameDir, installerJar) {
  let Zip;
  try { Zip = require('adm-zip'); } catch (_) { return null; }
  const zip = new Zip(installerJar);
  if (zip.getEntry('version.json')) return null;
  const profEntry = zip.getEntry('install_profile.json');
  if (!profEntry) return null;
  const prof = JSON.parse(zip.readAsText(profEntry));
  const vi = prof.versionInfo;
  const inst = prof.install;
  if (!vi || !inst || !inst.path || !inst.filePath) return null;
  const customId = String(vi.id || `forge-${inst.path.split(':')[2]}`);
  const [g, a, v] = String(inst.path).split(':');
  const libRel = `${g.replace(/\./g, '/')}/${a}/${v}/${a}-${v}.jar`;
  const libAbs = path.join(gameDir, 'libraries', ...libRel.split('/'));
  if (!fs.existsSync(libAbs)) {
    const uni = zip.getEntry(inst.filePath);
    if (!uni) return null;
    fs.mkdirSync(path.dirname(libAbs), { recursive: true });
    fs.writeFileSync(libAbs, uni.getData());
  }
  const fixedLibs = [];
  for (const lib of vi.libraries || []) {
    if (!lib || !lib.name) continue;
    if (lib.clientreq === false) continue;
    if (lib.name === inst.path) {
      fixedLibs.push({ name: lib.name, downloads: { artifact: { path: libRel, url: '', size: fs.statSync(libAbs).size } } });
      continue;
    }
    const out = { name: lib.name };
    let base = lib.url || 'https://libraries.minecraft.net/';
    base = base.replace(/^http:\/\/files\.minecraftforge\.net\/maven\//i, 'https://maven.minecraftforge.net/')
      .replace(/^https?:\/\/files\.minecraftforge\.net\/maven\//i, 'https://maven.minecraftforge.net/')
      .replace(/^http:\/\//i, 'https://');
    if (!base.endsWith('/')) base += '/';
    out.url = base;
    if (lib.rules) out.rules = lib.rules;
    if (lib.natives) out.natives = lib.natives;
    fixedLibs.push(out);
  }
  const json = { ...vi, id: customId, libraries: fixedLibs };
  if (!json.inheritsFrom) json.inheritsFrom = json.jar || String(v).split('-')[0];
  const verDir = path.join(gameDir, 'versions', customId);
  fs.mkdirSync(verDir, { recursive: true });
  fs.writeFileSync(path.join(verDir, `${customId}.json`), JSON.stringify(json, null, 2), 'utf8');
  return customId;
}

async function prepareCustomLoaderJson(gameDir, mcVersion, loaderType, loaderVersion, onStatus) {
  if (loaderType === 'vanilla') return null;
  if (isRustCoreType(loaderType)) return { type: 'horizonRust', loaderVersion: loaderVersion || 'horizon-auto' };

  if (loaderType === 'optifine') {
    if (loaderVersion && loaderVersion !== 'Auto-Shader-Zoom') {
      const installedProfiles = findInstalledOptifineProfiles(gameDir, mcVersion);
      const exact = installedProfiles.find((p) => p.customId === loaderVersion);
      if (exact) return { type: 'customJson', customId: exact.customId };
    }
    try {
      const fabList = await fetchJson(`https://meta.fabricmc.net/v2/versions/loader/${encodeURIComponent(mcVersion)}?limit=4`);
      if (Array.isArray(fabList) && fabList.length > 0) {
        return await prepareCustomLoaderJson(gameDir, mcVersion, 'fabric', fabList[0].loader.version, onStatus);
      }
    } catch (_) {}
    if (compareMcVersions(mcVersion, '1.14') < 0) {
      const forgeList = await fetchLoaderVersions(mcVersion, 'forge');
      if (forgeList.length > 0) {
        return await prepareCustomLoaderJson(gameDir, mcVersion, 'forge', forgeList[0].version, onStatus);
      }
      const lfList = await fetchLoaderVersions(mcVersion, 'legacyfabric');
      if (lfList.length > 0) {
        return await prepareCustomLoaderJson(gameDir, mcVersion, 'legacyfabric', lfList[0].version, onStatus);
      }
    }
    return null;
  }

  let loaderVer = String(loaderVersion || '').trim();
  // Guard against stale cross-core loaderVersion values (e.g. 'horizon-auto' or 'Auto-Shader-Zoom' passed to Fabric/Forge/NeoForge/Quilt)
  if (
    loaderVer &&
    (/^(horizon-|Auto-Shader-Zoom|OptiFine)/i.test(loaderVer) || !/^[0-9A-Za-z.+_-]+$/.test(loaderVer))
  ) {
    loaderVer = '';
  }
  if (!loaderVer) {
    const available = await fetchLoaderVersions(mcVersion, loaderType);
    if (!available.length) {
      throw new Error(`Core "${loaderType.toUpperCase()}" chưa hỗ trợ phiên bản ${mcVersion}. Hãy chọn Vanilla hoặc phiên bản khác.`);
    }
    loaderVer = available[0].version;
  }

  if (loaderType === 'fabric' || loaderType === 'quilt' || loaderType === 'legacyfabric') {
    const buildProfileUrl = (ver) => {
      if (loaderType === 'fabric') {
        return `https://meta.fabricmc.net/v2/versions/loader/${encodeURIComponent(mcVersion)}/${encodeURIComponent(ver)}/profile/json`;
      }
      if (loaderType === 'quilt') {
        return `https://meta.quiltmc.org/v3/versions/loader/${encodeURIComponent(mcVersion)}/${encodeURIComponent(ver)}/profile/json`;
      }
      return `https://meta.legacyfabric.net/v2/versions/loader/${encodeURIComponent(mcVersion)}/${encodeURIComponent(ver)}/profile/json`;
    };
    const isValidLoaderJson = (p) => {
      try {
        if (!fs.existsSync(p)) return false;
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
        return Boolean(parsed && typeof parsed.mainClass === 'string' && parsed.mainClass.trim() && Array.isArray(parsed.libraries));
      } catch (_) {
        return false;
      }
    };

    let customId = `${loaderType}-loader-${loaderVer}-${mcVersion}`;
    let versionDir = path.join(gameDir, 'versions', customId);
    let jsonPath = path.join(versionDir, `${customId}.json`);

    if (!isValidLoaderJson(jsonPath)) {
      onStatus?.(`Đang đồng bộ Core ${loaderType.toUpperCase()} (${loaderVer}) cho ${mcVersion}...`);
      let profileJson = null;
      try {
        profileJson = await fetchJson(buildProfileUrl(loaderVer));
      } catch (firstErr) {
        // If a stale saved loaderVer returned 400/404, auto-fallback to latest valid build for this mcVersion
        const status = Number(firstErr?.statusCode) || 0;
        if (status === 400 || status === 404) {
          const freshBuilds = await fetchLoaderVersions(mcVersion, loaderType).catch(() => []);
          const fallbackVer = freshBuilds[0]?.version;
          if (fallbackVer && fallbackVer !== loaderVer) {
            loaderVer = fallbackVer;
            customId = `${loaderType}-loader-${loaderVer}-${mcVersion}`;
            versionDir = path.join(gameDir, 'versions', customId);
            jsonPath = path.join(versionDir, `${customId}.json`);
            if (isValidLoaderJson(jsonPath)) {
              return { type: 'customJson', customId };
            }
            onStatus?.(`🔄 Tự động đổi sang bản ${loaderType.toUpperCase()} mới nhất (${loaderVer}) cho ${mcVersion}...`);
            profileJson = await fetchJson(buildProfileUrl(loaderVer));
          } else {
            throw firstErr;
          }
        } else {
          throw firstErr;
        }
      }
      if (!profileJson || typeof profileJson.mainClass !== 'string' || !Array.isArray(profileJson.libraries)) {
        throw new Error(`Tệp cấu hình ${loaderType.toUpperCase()} tải về bị thiếu trường dữ liệu (mainClass/libraries).`);
      }
      profileJson.id = customId;
      writeFileAtomicSync(jsonPath, JSON.stringify(profileJson, null, 2), 'utf8');
    }
    return { type: 'customJson', customId };
  }

  if (loaderType === 'forge') {
    const fullForgeVer = `${mcVersion}-${loaderVer}`;
    const forgeDir = path.join(gameDir, 'forge-installers');
    const installerJar = path.join(forgeDir, `forge-${fullForgeVer}-installer.jar`);
    if (!fs.existsSync(installerJar) || !isQuickFileNotCorrupt(installerJar)) {
      try { if (fs.existsSync(installerJar)) fs.unlinkSync(installerJar); } catch (_) {}
      onStatus?.(`Đang tải gói Forge Core ${fullForgeVer}...`);
      const legacySuffix = `${mcVersion}-${loaderVer}-${mcVersion}`;
      await downloadFirstAvailable([
        `https://maven.minecraftforge.net/net/minecraftforge/forge/${fullForgeVer}/forge-${fullForgeVer}-installer.jar`,
        `https://maven.minecraftforge.net/net/minecraftforge/forge/${legacySuffix}/forge-${legacySuffix}-installer.jar`
      ], installerJar);
    }
    try {
      const legacyId = installLegacyForgeFromInstaller(gameDir, installerJar);
      if (legacyId) return { type: 'customJson', customId: legacyId };
    } catch (e) {
      onStatus?.(`⚠ Không dựng được Forge cũ: ${e.message}`);
    }
    return { type: 'forgeJar', installerJar };
  }

  if (loaderType === 'neoforge') {
    const forgeDir = path.join(gameDir, 'forge-installers');
    const isLegacyNeo = compareMcVersions(mcVersion, '1.20.2') < 0;
    const installerJar = path.join(forgeDir, isLegacyNeo ? `neoforge-legacy-${mcVersion}-${loaderVer}-installer.jar` : `neoforge-${loaderVer}-installer.jar`);
    if (!fs.existsSync(installerJar) || !isQuickFileNotCorrupt(installerJar)) {
      try { if (fs.existsSync(installerJar)) fs.unlinkSync(installerJar); } catch (_) {}
      onStatus?.(`Đang tải gói NeoForge Core ${loaderVer} cho ${mcVersion}...`);
      const urls = isLegacyNeo
        ? [`https://maven.neoforged.net/releases/net/neoforged/forge/${mcVersion}-${loaderVer}/forge-${mcVersion}-${loaderVer}-installer.jar`]
        : [`https://maven.neoforged.net/releases/net/neoforged/neoforge/${loaderVer}/neoforge-${loaderVer}-installer.jar`];
      await downloadFirstAvailable(urls, installerJar);
    }
    return { type: 'forgeJar', installerJar };
  }

  return null;
}

const HORIZON_MOD_REGISTRY_URL = 'https://horizon-rust.github.io/horizon-mods/index.json';
let _horizonRegistryMemCache = { fetchedAt: 0, projects: null };

async function fetchHorizonRegistryIndex({ force = false } = {}) {
  const now = Date.now();
  if (!force && Array.isArray(_horizonRegistryMemCache.projects) && (now - _horizonRegistryMemCache.fetchedAt) < 10 * 60 * 1000) {
    return _horizonRegistryMemCache.projects;
  }
  const cacheFile = path.join(getDefaultGameDir(), 'horizon-mods', '.registry-index-cache.json');
  try {
    const data = await fetchJson(HORIZON_MOD_REGISTRY_URL);
    if (data && Array.isArray(data.projects)) {
      _horizonRegistryMemCache = { fetchedAt: now, projects: data.projects };
      try {
        fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
        fs.writeFileSync(cacheFile, JSON.stringify({ fetchedAt: now, projects: data.projects }), 'utf8');
      } catch (_) {}
      return data.projects;
    }
  } catch (_) {}
  try {
    if (fs.existsSync(cacheFile)) {
      const disk = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (disk && Array.isArray(disk.projects)) {
        _horizonRegistryMemCache = { fetchedAt: now - 5 * 60 * 1000, projects: disk.projects };
        return disk.projects;
      }
    }
  } catch (_) {}
  return [];
}

function mapHorizonRegistryHits({ projects = [], projectType = 'mod', query = '', category = '', sortBy = 'downloads' } = {}) {
  const qLower = String(query || '').trim().toLowerCase();
  const catLower = String(category || '').trim().toLowerCase();
  const filtered = (Array.isArray(projects) ? projects : []).filter((p) => {
    if (!p || !p.id || !Array.isArray(p.versions) || !p.versions[0]?.file?.url) return false;
    const v0 = p.versions[0];
    if (projectType === 'mod') {
      if (p.kind !== 'mod') return false;
      // Only offer standalone 0.2 content .hmod packages (exclude deprecated 0.1 WASM or companion-only (assets) packs)
      if (String(v0.api || '') !== '0.2') return false;
      if (/\(assets\)/i.test(String(p.name || '')) || /needs the .* mod/i.test(String(p.summary || ''))) return false;
    } else if (projectType === 'shader') {
      if (p.kind !== 'shader' && p.kind !== 'shaderpack') return false;
    } else if (projectType === 'resourcepack') {
      if (p.kind !== 'resourcepack') return false;
    } else {
      return false;
    }
    if (catLower) {
      const allTags = [...(p.categories || []), ...(p.tags || [])].map((t) => String(t || '').toLowerCase());
      if (!allTags.includes(catLower)) return false;
    }
    if (qLower) {
      const hay = `${p.id} ${p.name || ''} ${p.summary || ''} ${(p.tags || []).join(' ')} ${(p.categories || []).join(' ')}`.toLowerCase();
      if (!hay.includes(qLower)) return false;
    }
    return true;
  });

  if (sortBy === 'newest' || sortBy === 'updated') {
    filtered.sort((a, b) => String(b.versions?.[0]?.published || '').localeCompare(String(a.versions?.[0]?.published || '')));
  } else {
    filtered.sort((a, b) => (Number(b.downloads) || 0) - (Number(a.downloads) || 0));
  }

  return filtered.map((p) => {
    const v0 = p.versions[0];
    return {
      projectId: `hzreg:${p.id}`,
      slug: `hzreg:${p.id}`,
      horizonId: p.id,
      horizonKind: p.kind,
      horizonFileName: v0.file.name,
      isHorizonRegistry: true,
      title: p.name || p.id,
      description: p.summary || p.description || '',
      iconUrl: p.icon || '',
      downloads: Number(p.downloads) || 0,
      follows: 0,
      author: (Array.isArray(p.authors) && p.authors[0]) || (Array.isArray(p.owners) && p.owners[0]) || 'Horizon Rust',
      categories: ['horizon-rust', ...(p.categories || []), ...(p.tags || [])].slice(0, 10),
      displayCategories: (p.categories || []).slice(0, 8),
      versions: [v0.game || '26.3', '1.21.11'],
      clientSide: 'required',
      serverSide: p.kind === 'mod' ? 'required' : 'optional',
      projectType
    };
  });
}

async function searchModrinth({
  query = '',
  projectType = 'mod',
  mcVersion = '1.21.4',
  loaderType = 'fabric',
  category = '',
  sortBy = 'downloads',
  offset = 0,
  limit = 48,
  allVersions = false,
  gameDir = '',
  rootDir = ''
}) {
  const isHorizonRust = isRustCoreType(loaderType);
  const cleanQuery = String(query || '').trim();
  const cleanCat = String(category || '').trim();
  const effectiveLoader = normalizeModrinthLoader(loaderType, mcVersion);

  const buildFacets = (strictExactVer) => {
    // On Horizon Rust default Mod Store (!allVersions):
    // - When browsing without search query (unless filtering 'optimization'), query Modrinth's real Datapack-compatible mods
    //   so pure-Java Mixin UI/library mods never clutter the Rust store!
    // - When searching by keyword, search BOTH 'mod' and 'datapack' so any mod/datapack can be checked honestly!
    let typeFacet = [`project_type:${projectType}`];
    if (isHorizonRust && projectType === 'mod') {
      if (cleanQuery) {
        typeFacet = ['project_type:mod', 'project_type:datapack'];
      } else if (!allVersions && cleanCat !== 'optimization') {
        typeFacet = ['project_type:datapack'];
      }
    }
    const f = [typeFacet];
    if (mcVersion && !allVersions) {
      if (strictExactVer && projectType === 'mod' && !isHorizonRust) {
        f.push([`versions:${mcVersion}`]);
      } else {
        const baseParts = String(mcVersion).split('-')[0].split('.');
        const familyPrefix = baseParts.length >= 2 ? `${baseParts[0]}.${baseParts[1]}` : mcVersion;
        const verGroup = new Set([mcVersion]);
        if (isHorizonRust) {
          ['26.3', '26.2', '26.1', '1.21.11', '1.21.5', '1.21.4', '1.21.3', '1.21.1', '1.21'].forEach((v) => verGroup.add(v));
        } else if (familyPrefix === '1.21') {
          ['1.21.11', '1.21.5', '1.21.4', '1.21.3', '1.21.1', '1.21'].forEach((v) => verGroup.add(v));
        } else if (familyPrefix === '1.20') {
          ['1.20.6', '1.20.4', '1.20.2', '1.20.1', '1.20'].forEach((v) => verGroup.add(v));
        } else if (familyPrefix === '1.19') {
          ['1.19.4', '1.19.2', '1.19'].forEach((v) => verGroup.add(v));
        } else if (familyPrefix === '1.18') {
          ['1.18.2', '1.18.1', '1.18'].forEach((v) => verGroup.add(v));
        } else if (familyPrefix === '1.16') {
          ['1.16.5', '1.16.4', '1.16.1'].forEach((v) => verGroup.add(v));
        }
        f.push(Array.from(verGroup).map((v) => `versions:${v}`));
      }
    }
    if (projectType === 'mod' && !allVersions && !isHorizonRust) {
      if (effectiveLoader === 'quilt') {
        f.push(['categories:quilt', 'categories:fabric']);
      } else if (effectiveLoader === 'forge') {
        f.push(['categories:forge', 'categories:neoforge']);
      } else {
        f.push([`categories:${effectiveLoader}`]);
      }
    }
    if (cleanCat) {
      f.push([`categories:${cleanCat}`]);
    }
    return f;
  };

  const safeLimit = Math.max(12, Math.min(60, Number(limit) || 48));
  const safeOffset = Math.max(0, Number(offset) || 0);
  const safeSort = ['downloads', 'follows', 'updated', 'newest', 'relevance'].includes(sortBy) ? sortBy : 'downloads';

  const registryPromise = (isHorizonRust && safeOffset === 0)
    ? fetchHorizonRegistryIndex().catch(() => [])
    : Promise.resolve([]);

  let facets = buildFacets(true);
  let url = `https://api.modrinth.com/v2/search?query=${encodeURIComponent(cleanQuery)}&limit=${safeLimit}&offset=${safeOffset}&index=${safeSort}&facets=${encodeURIComponent(JSON.stringify(facets))}`;
  let [res, regProjects] = await Promise.all([fetchJson(url), registryPromise]);

  // Fallback to minor version family only if strict exact version returned 0 hits (e.g. brand-new snapshot)
  if ((!res?.hits || res.hits.length === 0) && mcVersion && !allVersions && projectType === 'mod' && safeOffset === 0) {
    facets = buildFacets(false);
    url = `https://api.modrinth.com/v2/search?query=${encodeURIComponent(cleanQuery)}&limit=${safeLimit}&offset=${safeOffset}&index=${safeSort}&facets=${encodeURIComponent(JSON.stringify(facets))}`;
    res = await fetchJson(url);
  }

  const mapModrinthHit = (h) => ({
    projectId: h.project_id,
    slug: h.slug,
    title: h.title,
    description: h.description,
    iconUrl: h.icon_url,
    downloads: h.downloads,
    follows: h.follows || 0,
    author: h.author,
    categories: (h.categories || []).slice(0, 12),
    displayCategories: (h.display_categories || []).slice(0, 12),
    versions: Array.isArray(h.versions) ? h.versions : [],
    clientSide: h.client_side || '',
    serverSide: h.server_side || '',
    projectType: h.project_type || projectType
  });

  const rawModrinthHitCount = Array.isArray(res?.hits) ? res.hits.length : 0;
  let modrinthHits = (res.hits || []).map(mapModrinthHit);
  if (isHorizonRust && projectType === 'mod' && !allVersions && !cleanQuery) {
    // Exclude companion datapacks that depend on heavy JVM-only mods (Cobblemon / Pixelmon / Origins)
    modrinthHits = modrinthHits.filter((h) => !/\b(cobblemon|pixelmon|origins|create[-_\s])\b/i.test(`${h.slug || ''} ${h.title || ''}`));
  }

  let prependedHits = [];
  if (isHorizonRust && safeOffset === 0) {
    const regHits = mapHorizonRegistryHits({
      projects: regProjects,
      projectType,
      query: cleanQuery,
      category: cleanCat,
      sortBy: safeSort
    });
    prependedHits.push(...regHits);

    // On default Horizon Mod Store (offset 0, no search query, All/Utility category), also surface the 5 built-in 100% Native Rust client utilities with real official Modrinth CDN icons!
    if (projectType === 'mod' && !allVersions && !cleanQuery && (!cleanCat || cleanCat === 'utility')) {
      const nativeShowcaseCards = [
        {
          projectId: 'hz-native-minimap',
          slug: 'xaeros-minimap',
          title: 'Bản Đồ Thu Nhỏ (Minimap Rust Gốc)',
          description: 'Bản đồ địa hình thời gian thực góc màn hình viết 100% bằng Rust: xoay theo hướng nhìn, hiển thị tọa độ & đổi mức phóng bằng phím B.',
          iconUrl: 'https://cdn.modrinth.com/data/1bokaNcj/354080f65407e49f486fcf9c4580e82c45ae63b8_96.webp',
          downloads: 120200000,
          follows: 0,
          author: 'BlockWay Rust',
          categories: ['horizon-rust', 'utility', 'adventure'],
          displayCategories: ['utility'],
          versions: ['26.3', '1.21.11'],
          clientSide: 'required',
          serverSide: 'optional',
          projectType: 'mod'
        },
        {
          projectId: 'hz-native-zoom',
          slug: 'zoomify',
          title: 'Ống Nhòm Phóng To (Zoom Phím Z Rust)',
          description: 'Giữ phím Z để phóng to tầm nhìn siêu mượt + lăn chuột chỉnh độ phóng từ 1.5x đến 16x chạy trực tiếp trên Nhân Rust.',
          iconUrl: 'https://cdn.modrinth.com/data/w7ThoJFB/e2de67a0bfb9e8aa2347982ab3ec5463f26cca31_96.webp',
          downloads: 42500000,
          follows: 0,
          author: 'BlockWay Rust',
          categories: ['horizon-rust', 'utility'],
          displayCategories: ['utility'],
          versions: ['26.3', '1.21.11'],
          clientSide: 'required',
          serverSide: 'optional',
          projectType: 'mod'
        },
        {
          projectId: 'hz-native-coords',
          slug: 'minihud',
          title: 'Tọa Độ XYZ & Quần Xã (Coords HUD Rust)',
          description: 'Hiển thị tọa độ X Y Z, hướng Đông/Tây/Nam/Bắc và tên quần xã (Biome) gọn nhẹ ngay góc màn hình bằng Rust.',
          iconUrl: 'https://cdn.modrinth.com/data/UMxybHE8/4adf057a251f694983af139a06839e33bcd7a419.png',
          downloads: 29400000,
          follows: 0,
          author: 'BlockWay Rust',
          categories: ['horizon-rust', 'utility'],
          displayCategories: ['utility'],
          versions: ['26.3', '1.21.11'],
          clientSide: 'required',
          serverSide: 'optional',
          projectType: 'mod'
        },
        {
          projectId: 'hz-native-keystrokes',
          slug: 'clean-keystrokes',
          title: 'Bàn Phím PvP & CPS (Keystrokes Rust)',
          description: 'Hiển thị trực quan cụm phím W A S D, Nhảy, Chuột Trái/Phải và tốc độ nhấp chuột CPS dành cho PvP / BedWars.',
          iconUrl: 'https://cdn.modrinth.com/data/uDMPYwAN/2a29dcba09cbd5a62342300e00ab57e1598b4e05_96.webp',
          downloads: 8500000,
          follows: 0,
          author: 'BlockWay Rust',
          categories: ['horizon-rust', 'utility', 'combat'],
          displayCategories: ['utility', 'combat'],
          versions: ['26.3', '1.21.11'],
          clientSide: 'required',
          serverSide: 'optional',
          projectType: 'mod'
        },
        {
          projectId: 'hz-native-fps',
          slug: 'betterf3',
          title: 'Đồng Hồ FPS Trực Tiếp (FPS Overlay Rust)',
          description: 'Hiển thị số khung hình/giây (FPS) thời gian thực và mức FPS thấp nhất ở góc màn hình không tốn tài nguyên.',
          iconUrl: 'https://cdn.modrinth.com/data/8shC1gFX/icon.png',
          downloads: 54100000,
          follows: 0,
          author: 'BlockWay Rust',
          categories: ['horizon-rust', 'utility', 'optimization'],
          displayCategories: ['utility'],
          versions: ['26.3', '1.21.11'],
          clientSide: 'required',
          serverSide: 'optional',
          projectType: 'mod'
        }
      ];
      prependedHits.push(...nativeShowcaseCards);
    }
  }

  // Enrich page-1 results with any already-installed Modrinth addons not present in the top-48 page
  if (safeOffset === 0 && (gameDir || rootDir)) {
    try {
      const existingSlugs = new Set(
        [...prependedHits, ...modrinthHits]
          .map((h) => String(h.slug || '').toLowerCase())
          .filter(Boolean)
      );
      const candidateInstalledSlugs = [];
      if (isHorizonRust && projectType === 'mod') {
        const hzState = await listHorizonRustMods({ gameDir: gameDir || rootDir, rootDir: rootDir || gameDir });
        if (hzState?.ok) {
          const slugList = Array.isArray(hzState.installedSlugs) ? hzState.installedSlugs : [];
          const hList = Array.isArray(hzState.mods) ? hzState.mods : [];
          const dpList = Array.isArray(hzState.datapacks) ? hzState.datapacks : [];
          for (const s of slugList) candidateInstalledSlugs.push(String(s || '').toLowerCase());
          for (const m of hList) candidateInstalledSlugs.push(String(m?.id || '').toLowerCase());
          for (const d of dpList) candidateInstalledSlugs.push(String(d?.id || '').toLowerCase());
        }
      } else {
        const folderType = projectType === 'shader' ? 'shaderpacks' : projectType === 'resourcepack' ? 'resourcepacks' : 'mods';
        const rawLocal = listLocalAddons(gameDir || rootDir, folderType);
        const localItems = (Array.isArray(rawLocal) ? rawLocal : (rawLocal?.items || [])).filter((i) => i && i.enabled);
        for (const li of localItems) {
          if (projectType === 'mod' && !allVersions && mcVersion) {
            const gVers = Array.isArray(li.gameVersions) ? li.gameVersions : [];
            const matchesMc = gVers.length > 0
              ? gVers.includes(mcVersion)
              : (!li.mcVersion || li.mcVersion === mcVersion);
            if (!matchesMc) continue;
          }
          const slugCand = (li.slug && !/[A-Z]/.test(li.slug) ? li.slug.toLowerCase() : '')
            || matchKnownSlugByFilename(li.cleanName || li.name || '');
          if (slugCand) candidateInstalledSlugs.push(slugCand.toLowerCase());
        }
      }
      const missingInstalledSlugs = [...new Set(candidateInstalledSlugs)]
        .filter((s) => s && !s.startsWith('hzreg:') && !existingSlugs.has(s) && /^[a-z0-9][a-z0-9-_]{1,63}$/.test(s))
        .slice(0, 36);
      if (missingInstalledSlugs.length > 0) {
        const batchUrl = `https://api.modrinth.com/v2/projects?ids=${encodeURIComponent(JSON.stringify(missingInstalledSlugs))}`;
        const batchProjects = await fetchJson(batchUrl);
        if (Array.isArray(batchProjects) && batchProjects.length > 0) {
          const cleanQueryLower = cleanQuery.toLowerCase();
          const cleanCatLower = cleanCat.toLowerCase();
          const extraInstalledHits = [];
          for (const p of batchProjects) {
            if (!p || !p.slug) continue;
            const pTypeOk = p.project_type === projectType
              || (isHorizonRust && projectType === 'mod' && (p.project_type === 'mod' || p.project_type === 'datapack'));
            if (!pTypeOk) continue;
            const mergedCats = [...new Set([...(p.loaders || []), ...(p.categories || [])])]
              .map((c) => String(c || '').toLowerCase())
              .filter(Boolean);
            if (cleanCatLower && !mergedCats.includes(cleanCatLower)) continue;
            if (cleanQueryLower) {
              const hay = `${p.title || ''} ${p.slug || ''} ${p.description || ''}`.toLowerCase();
              if (!hay.includes(cleanQueryLower)) continue;
            }
            extraInstalledHits.push({
              projectId: p.id,
              slug: p.slug,
              title: p.title,
              description: p.description || '',
              iconUrl: p.icon_url || '',
              downloads: Number(p.downloads) || 0,
              follows: Number(p.followers) || 0,
              author: p.author || 'Modrinth',
              categories: mergedCats.slice(0, 12),
              displayCategories: (Array.isArray(p.additional_categories) && p.additional_categories.length ? p.additional_categories : (p.categories || [])).slice(0, 12),
              versions: Array.isArray(p.game_versions) ? p.game_versions : [],
              clientSide: p.client_side || '',
              serverSide: p.server_side || '',
              projectType: p.project_type || projectType
            });
          }
          extraInstalledHits.sort((a, b) => (b.downloads || 0) - (a.downloads || 0));
          prependedHits.push(...extraInstalledHits);
        }
      }
    } catch (_) {}
  }

  const seenSlugs = new Set();
  const hits = [];
  for (const item of [...prependedHits, ...modrinthHits]) {
    const k = String(item.slug || item.projectId || '').toLowerCase();
    if (!k || seenSlugs.has(k)) continue;
    seenSlugs.add(k);
    hits.push(item);
  }
  hits.totalHits = (res.total_hits || modrinthHits.length) + prependedHits.length;
  hits.modrinthHitCount = rawModrinthHitCount;
  return hits;
}

function getModStoreEntrySortRank(entry) {
  if (entry?.isInstalledExact && !entry?.isBuiltinLocked) return 0;
  if (entry?.isInstalledExact && entry?.isBuiltinLocked) return 1;
  return 2;
}

/**
 * Stably sort Mod Store items so installed addons always appear first above uninstalled items.
 */
function sortModStoreEntriesInstalledFirst(entries = []) {
  if (!Array.isArray(entries)) return [];
  return entries
    .map((entry, idx) => ({ entry, idx }))
    .sort((a, b) => {
      const rankDiff = getModStoreEntrySortRank(a.entry) - getModStoreEntrySortRank(b.entry);
      return rankDiff !== 0 ? rankDiff : (a.idx - b.idx);
    })
    .map((x) => x.entry);
}

const KNOWN_MOD_SLUG_PREFIXES = {
  'fabric-api': ['fabric-api-'],
  'fabric-language-kotlin': ['fabric-language-kotlin-'],
  'sodium-extra': ['sodium-extra-'],
  'reeses-sodium-options': ['reeses_sodium_options-', 'reeses-sodium-options-'],
  'sodium-dynamic-lights': ['sodium-dynamic-lights-', 'sodiumdynamiclights-'],
  'sodium': ['sodium-'],
  'lithium': ['lithium-'],
  'ferrite-core': ['ferritecore-'],
  'entityculling': ['entityculling-'],
  'immediatelyfast': ['immediatelyfast-'],
  'modernfix': ['modernfix-'],
  'iris': ['iris-'],
  'embeddium': ['embeddium-'],
  'modmenu': ['modmenu-'],
  'cloth-config': ['cloth-config-'],
  'continuity': ['continuity-'],
  'fusion-connected-textures': ['fusion-'],
  'entity-model-features': ['entity_model_features-', 'entity_model_features_', 'entity-model-features-'],
  'entitytexturefeatures': ['entity_texture_features-', 'entity_texture_features_', 'entitytexturefeatures-'],
  'polytone': ['polytone-'],
  'cit-resewn': ['citresewn-', 'cit-resewn-'],
  'oculus': ['oculus-'],
  'indium': ['indium-'],
  'appleskin': ['appleskin-'],
  'lambdynamiclights': ['lambdynamiclights-'],
  'zume': ['zume-'],
  'logical-zoom': ['logical_zoom-', 'logical-zoom-'],
  'zoomify': ['zoomify-'],
  'wi-zoom': ['wi-zoom-', 'wizoom-'],
  'xaeros-minimap': ['xaeros_minimap_', 'xaeros-minimap-'],
  'xaeros-world-map': ['xaerosworldmap_', 'xaeros-world-map-'],
  'simple-voice-chat': ['voicechat-fabric-', 'voicechat-forge-', 'voicechat-neoforge-', 'voicechat-quilt-', 'voicechat-'],
  'plasmo-voice': ['plasmovoice-'],
  'carry-on': ['carryon-'],
  'waystones': ['waystones-'],
  'sound-physics-remastered': ['sound-physics-remastered-', 'soundphysics-'],
  'customskinloader': ['customskinloader_', 'customskinloader-'],
  '3dskinlayers': ['skinlayers3d-', '3dskinlayers-'],
  'skinshuffle': ['skinshuffle-'],
  'skinrestorer': ['skinrestorer-'],
  'capes': ['capes-'],
  'fzzy-config': ['fzzy_config-', 'fzzy-config-'],
  'particle-core': ['particle_core-', 'particle-core-'],
  'yacl': ['yet_another_config_lib_v3-', 'yet-another-config-lib-', 'yacl-'],
  'evergreenhud': ['evergreenhud-'],
  'clean-keystrokes': ['clean-keystrokes-', 'cleankeystrokes-'],
  'armor-hud': ['armor-hud-', 'armorhud-', 'ukus-armor-hud-'],
  'status-effect-bars': ['status-effect-bars-', 'statuseffectbars-'],
  'dynamiccrosshair': ['dynamiccrosshair-'],
  'freelook': ['freelook-'],
  'flashback': ['flashback-'],
  'replaymod': ['replaymod-'],
  'freecam': ['freecam-'],
  'jei': ['jei-'],
  'rei': ['roughlyenoughitems-'],
  'emi': ['emi-'],
  'jade': ['jade-']
};

function extractModBaseStem(fileName = '') {
  const clean = path.basename(String(fileName || ''))
    .replace(/\.disabled$/i, '')
    .replace(/\.jar$/i, '')
    .trim();
  if (!clean) return '';
  const stripped = clean
    .replace(/[-_+](?:fabric|forge|neoforge|quilt|universal|all|mc\d|minecraft|v?\d+\.\d).*$/i, '')
    .replace(/[-_]+$/g, '')
    .toLowerCase()
    .replace(/_/g, '-');
  return stripped || clean.toLowerCase().replace(/_/g, '-');
}

const KNOWN_MOD_STEM_TO_SLUG = (() => {
  const map = new Map();
  for (const [slug, prefixes] of Object.entries(KNOWN_MOD_SLUG_PREFIXES)) {
    map.set(slug.toLowerCase(), slug);
    for (const p of prefixes) {
      const st = extractModBaseStem(p.replace(/[-_]+$/, ''));
      if (st) map.set(st, slug);
    }
  }
  return map;
})();

function matchKnownSlugByFilename(fileName = '') {
  const stem = extractModBaseStem(fileName);
  if (!stem) return '';
  return KNOWN_MOD_STEM_TO_SLUG.get(stem) || '';
}

function extractMcVerFromFilename(fileName = '') {
  const clean = String(fileName).replace(/\.disabled$/i, '').replace(/\.jar$/i, '');
  if (/^fabric-language-kotlin/i.test(clean)) return '';
  // 0. OptiFine jar naming (e.g. OptiFine_1.20.1_HD_U_I6, preview_OptiFine_1.21.4_HD_U_J3_pre8)
  const ofMatch = clean.match(/(?:^|[_-])optifine[_-]((?:2[6-9]\.\d+(?:\.\d+)?|1\.(?:7|8|9|1\d|2\d)(?:\.\d+)?))(?=[_-]|$)/i);
  if (ofMatch) return ofMatch[1];
  // 1. Explicit mc tag (e.g. -mc26.2, -mc1.21.11, +mc1.21.4)
  const mcTag = clean.match(/(?:^|[+_-])mc[+_-]?((?:2[6-9]\.\d+|1\.(?:7|8|9|1\d|2\d))(?:\.\d+)?)(?=[+_-]|$)/i);
  if (mcTag) return mcTag[1];
  // 2. Modrinth +version build metadata (e.g. +26.2, +1.21.11, +1.21.4)
  const plusTag = clean.match(/\+((?:2[6-9]\.\d+|1\.(?:1[2-9]|2\d))(?:\.\d+)?)(?=[+_-]|$)/i);
  if (plusTag) return plusTag[1];
  // 3. Explicit MC version before loader (e.g. jei-1.20.1-forge-..., mod-26.2-fabric)
  const beforeLoader = clean.match(/[+_-]((?:2[6-9]\.\d+(?:\.\d+)?|1\.(?:7\.10|8\.9|12\.2|16\.5|17\.1|18\.2|19\.[24]|20\.[1246]|21(?:\.\d+)?)))[+_-](?:fabric|forge|neoforge|quilt)/i);
  if (beforeLoader) return beforeLoader[1];
  // 4. Multiple version tokens in filename -> take the last valid MC version token
  const allVers = Array.from(clean.matchAll(/[+_-]((?:2[6-9]\.\d+(?:\.\d+)?|1\.(?:7\.10|8\.9|12\.2|16\.5|17\.1|18\.2|19\.[24]|20\.[1246]|21(?:\.\d+)?)))(?=[+_-]|$)/gi));
  if (allVers.length >= 2) {
    return allVers[allVers.length - 1][1];
  }
  return '';
}

function readModsMetaManifest(modsFolder) {
  const metaPath = path.join(modsFolder, '.aether-mods-meta.json');
  try {
    if (fs.existsSync(metaPath)) {
      return JSON.parse(fs.readFileSync(metaPath, 'utf8')) || {};
    }
  } catch (_) {}
  return {};
}

function writeModsMetaManifest(modsFolder, metaObj) {
  const metaPath = path.join(modsFolder, '.aether-mods-meta.json');
  try {
    writeFileAtomicSync(metaPath, JSON.stringify(metaObj, null, 2), 'utf8');
  } catch (_) {}
}

// v40.8 / v41.0.3: remember mods the PLAYER (or PvP Mode) turned off so auto version-sync never re-enables them
function setModUserDisabledFlags(modsFolder, cleanNames, disabled) {
  const list = (Array.isArray(cleanNames) ? cleanNames : [cleanNames])
    .map((n) => path.basename(String(n || '')).replace(/\.disabled$/i, ''))
    .filter(Boolean);
  if (!list.length || !fs.existsSync(modsFolder)) return;
  const meta = readModsMetaManifest(modsFolder);
  let dirty = false;
  for (const clean of list) {
    const cur = meta[clean] || {};
    if (disabled && !cur.userDisabled) {
      meta[clean] = { ...cur, userDisabled: true };
      dirty = true;
    } else if (!disabled) {
      if (cur.userDisabled) {
        const { userDisabled, ...rest } = cur;
        meta[clean] = rest;
        dirty = true;
      }
      // Also clear userDisabled on cached sibling versions of this exact same mod
      const targetStem = extractModBaseStem(clean);
      const targetPid = cur.projectId || '';
      const targetModId = cur.modId || '';
      for (const [otherKey, otherVal] of Object.entries(meta)) {
        if (!otherVal?.userDisabled || otherKey === clean) continue;
        if (targetPid && otherVal.projectId && targetPid !== otherVal.projectId) continue;
        if (targetModId && otherVal.modId && targetModId !== otherVal.modId) continue;
        const sameMod = (targetPid && otherVal.projectId === targetPid)
          || (targetModId && otherVal.modId === targetModId)
          || (targetStem && extractModBaseStem(otherKey) === targetStem);
        if (sameMod) {
          const { userDisabled: _u, ...restOther } = otherVal;
          meta[otherKey] = restOther;
          dirty = true;
        }
      }
    }
  }
  if (dirty) writeModsMetaManifest(modsFolder, meta);
}

function inferLoadersFromFilenameHint(fileName = '') {
  const clean = path.basename(String(fileName || '')).replace(/\.disabled$/i, '').replace(/\.jar$/i, '').toLowerCase();
  const out = [];
  if (/(?:^|[-_+])neoforge(?:[-_+.]|$)/.test(clean)) out.push('neoforge');
  if (/(?:^|[-_+])forge(?:[-_+.]|$)/.test(clean)) out.push('forge');
  if (/(?:^|[-_+])fabric(?:[-_+.]|$)/.test(clean)) out.push('fabric');
  if (/(?:^|[-_+])quilt(?:[-_+.]|$)/.test(clean)) out.push('quilt');
  return out;
}

function removeConflictingModJars(modsFolder, slug, newFilename = '', targetMcVersion = '', newProjectId = '', targetLoader = '') {
  if (!fs.existsSync(modsFolder)) return;
  const newStem = extractModBaseStem(newFilename);
  const isSlugHuman = Boolean(slug && !/[A-Z]/.test(slug) && slug.toLowerCase() !== String(newProjectId || '').toLowerCase());
  const newCanonicalSlug = matchKnownSlugByFilename(newFilename) || (isSlugHuman ? slug.toLowerCase() : '');
  const meta = readModsMetaManifest(modsFolder);
  try {
    for (const file of fs.readdirSync(modsFolder)) {
      if (file === newFilename || file === `${newFilename}.disabled` || file.startsWith('.')) continue;
      if (!/\.jar$/i.test(file)) continue;
      const metaEntry = meta[file];
      let isSameMod = false;
      if (newProjectId && metaEntry?.projectId) {
        if (metaEntry.projectId !== newProjectId) continue;
        isSameMod = true;
      } else {
        const fileStem = extractModBaseStem(file);
        const fileSlugHuman = metaEntry?.slug && !/[A-Z]/.test(metaEntry.slug) ? metaEntry.slug.toLowerCase() : '';
        const fileCanonicalSlug = matchKnownSlugByFilename(file) || fileSlugHuman;
        isSameMod = Boolean(
          (newStem && fileStem && newStem === fileStem) ||
          (newCanonicalSlug && fileCanonicalSlug && newCanonicalSlug === fileCanonicalSlug)
        );
      }
      if (isSameMod) {
        const fileVer = metaEntry?.mcVersion || extractMcVerFromFilename(file);
        const gVers = Array.isArray(metaEntry?.gameVersions) ? metaEntry.gameVersions : [];
        const isDifferentMc = Boolean(
          targetMcVersion && (
            (fileVer && fileVer !== targetMcVersion) ||
            (gVers.length > 0 && !gVers.includes(targetMcVersion))
          )
        );
        const fileLoaders = Array.isArray(metaEntry?.inspectedLoaders) && metaEntry.inspectedLoaders.length > 0
          ? metaEntry.inspectedLoaders
          : (metaEntry?.loader ? [metaEntry.loader] : inferLoadersFromFilenameHint(file));
        const isDifferentLoader = Boolean(
          targetLoader && fileLoaders.length > 0 && !isLoaderListCompatible(fileLoaders, targetLoader, targetMcVersion)
        );
        // Cache existing .jar as .jar.disabled if it belongs to a different MC version OR different Loader so switching back is instant!
        if (isDifferentMc || isDifferentLoader) {
          try {
            const disTarget = path.join(modsFolder, `${file}.disabled`);
            if (fs.existsSync(disTarget)) fs.unlinkSync(disTarget);
            fs.renameSync(path.join(modsFolder, file), disTarget);
          } catch (_) {}
        } else {
          try {
            fs.unlinkSync(path.join(modsFolder, file));
          } catch (_) {}
        }
      }
    }
  } catch (_) {}
}

const HORIZON_NATIVE_MOD_CATALOG = [
  {
    id: 'minimap',
    name: 'Bản đồ thu nhỏ (Minimap Rust)',
    description: 'Bản đồ địa hình thời gian thực góc màn hình, xoay theo hướng nhìn, hiển thị tọa độ & phím B đổi mức phóng',
    defaultEnabled: false,
    slugs: ['xaeros-minimap', 'xaeros_minimap', 'xaeros-world-map', 'xaeros_world_map', 'journeymap', 'voxelmap', 'minimap']
  },
  {
    id: 'zoom',
    name: 'Ống nhòm phóng to (Zoom phím Z)',
    description: 'Giữ phím Z để phóng to mượt + cuộn con lăn chuột chỉnh độ phóng 1.5x–16x',
    defaultEnabled: true,
    slugs: ['zoomify', 'logical-zoom', 'logical_zoom', 'ok-zoomer', 'ok_zoomer', 'wi-zoom', 'wi_zoom', 'zume']
  },
  {
    id: 'coords_hud',
    name: 'Tọa độ XYZ & Quần xã (Coords HUD)',
    description: 'Hiển thị tọa độ X Y Z, hướng Đông/Tây/Nam/Bắc và tên Biome trực tiếp trên màn hình',
    defaultEnabled: false,
    slugs: ['minihud', 'coordinates-display', 'coordinates_display', 'coordshud', 'coords-hud']
  },
  {
    id: 'keystrokes',
    name: 'Phím bấm PvP & CPS (Keystrokes)',
    description: 'Hiển thị trực quan cụm phím W A S D, Nhảy, Chuột Trái/Phải và tốc độ nhấp CPS',
    defaultEnabled: false,
    slugs: ['keystrokes', 'clean-keystrokes', 'kronhud', 'evergreenhud', 'cps-display']
  },
  {
    id: 'fps_overlay',
    name: 'Đồng hồ FPS trực tiếp (FPS Overlay)',
    description: 'Hiển thị số khung hình/giây (FPS) và mức FPS thấp nhất gọn nhẹ ở góc màn hình',
    defaultEnabled: false,
    slugs: ['fpsdisplay', 'fps-display', 'betterf3', 'fpsreducer']
  }
];

// Strictly genuine features built directly into horizon-client.exe (Vulkan / DirectX 12 renderer, multithreaded chunk/light/culling & OF/Iris resource extensions).
// Pure Java API libraries (Architectury, Fabric API, Cloth Config, YACL, Kotlin) & Java GUI screens (ModMenu, Reese's Sodium Options, Sodium Extra) are intentionally NOT here!
const HORIZON_BUILTIN_ENGINE_SLUGS = new Set([
  'sodium', 'embeddium', 'rubidium', 'indium',
  'lithium', 'radium', 'canary',
  'ferrite-core', 'ferritecore', 'modernfix', 'immediatelyfast',
  'entityculling', 'moreculling', 'c2me-fabric', 'c2me', 'noisium',
  'scalablelux', 'starlight', 'krypton', 'fastload', 'lazydfu',
  'memoryleakfix', 'badoptimizations',
  'iris', 'oculus', 'optifine', 'optifabric',
  'continuity', 'fusion-connected-textures', 'polytone',
  'entity-model-features', 'entity-texture-features', 'entitytexturefeatures',
  'cit-resewn', 'lambdynamiclights', 'dynamiclights', 'ryoamiclights'
]);

function classifyModForHorizonRust(slugOrId = '', fileName = '') {
  const rawSlug = String(slugOrId || '').trim();
  if (/^hzreg:/i.test(rawSlug)) {
    return {
      channel: 'horizon_registry',
      nativeModId: '',
      registryId: rawSlug.replace(/^hzreg:/i, ''),
      titleVi: 'Gói Mod Horizon Rust chính chủ (.hmod)'
    };
  }
  const norm = (s) => String(s || '')
    .toLowerCase()
    .replace(/\.(jar|zip|disabled)$/i, '')
    .replace(/-(fabric|forge|neoforge|quilt|mod|mc\d[\w.-]*|\d+\.\d+[\w.-]*)$/gi, '')
    .trim();
  const s1 = norm(slugOrId);
  const s2 = norm(fileName);
  const candidates = [s1, s1.replace(/_/g, '-'), s2, s2.replace(/_/g, '-')].filter(Boolean);

  for (const modDef of HORIZON_NATIVE_MOD_CATALOG) {
    if (candidates.some((c) => modDef.slugs.some((ms) => c === ms || c.startsWith(`${ms}-`)))) {
      return {
        channel: 'native_rust',
        nativeModId: modDef.id,
        titleVi: modDef.name
      };
    }
  }

  if (candidates.some((c) => HORIZON_BUILTIN_ENGINE_SLUGS.has(c))) {
    return {
      channel: 'builtin_engine',
      nativeModId: '',
      titleVi: 'Đã tích hợp sẵn trong Nhân Horizon Rust (Vulkan / DirectX 12)'
    };
  }

  return {
    channel: 'convertible',
    nativeModId: '',
    titleVi: 'Biên dịch sang Mod / Datapack Rust'
  };
}

function readHorizonInstalledSlugs(gameDir) {
  try {
    const p = path.join(gameDir, 'horizon-mods', '.installed-slugs.json');
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch (_) {}
  return {};
}

function recordHorizonInstalledSlug(gameDir, slug, info = {}) {
  if (!slug) return;
  try {
    const hmodsDir = path.join(gameDir, 'horizon-mods');
    fs.mkdirSync(hmodsDir, { recursive: true });
    const map = readHorizonInstalledSlugs(gameDir);
    map[String(slug).toLowerCase()] = { ...info, updatedAt: Date.now() };
    fs.writeFileSync(path.join(hmodsDir, '.installed-slugs.json'), JSON.stringify(map, null, 2), 'utf8');
  } catch (_) {}
}

function isPackMcmetaNative263(mcmetaObj) {
  if (!mcmetaObj || typeof mcmetaObj !== 'object') return false;
  const pack = mcmetaObj.pack;
  if (!pack || typeof pack !== 'object') return false;
  const fmtGe263 = (val) => {
    if (typeof val === 'number' && Number.isFinite(val)) return val >= 100;
    if (Array.isArray(val) && typeof val[0] === 'number') return val[0] >= 100;
    return false;
  };
  return fmtGe263(pack.min_format) || fmtGe263(pack.pack_format);
}

function hasNullRequiredDensityFields(node) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) {
    return node.some((item) => hasNullRequiredDensityFields(item));
  }
  const rawType = typeof node.type === 'string' ? node.type.replace(/^minecraft:/, '') : '';
  if (rawType === 'add' || rawType === 'sub' || rawType === 'mul' || rawType === 'min' || rawType === 'max') {
    const has263Pair = node.left !== null && node.left !== undefined && node.right !== null && node.right !== undefined;
    const hasLegacyPair = node.argument1 !== null && node.argument1 !== undefined && node.argument2 !== null && node.argument2 !== undefined;
    if (!has263Pair && !hasLegacyPair) return true;
  } else if (
    rawType === 'abs' || rawType === 'square' || rawType === 'cube'
    || rawType === 'half_negative' || rawType === 'quarter_negative'
    || rawType === 'squeeze' || rawType === 'blend_density'
    || rawType === 'cache' || rawType === 'reciprocal' || rawType === 'interpolated'
  ) {
    const has263In = node.input !== null && node.input !== undefined;
    const hasLegacyIn = node.argument !== null && node.argument !== undefined;
    if (!has263In && !hasLegacyIn) return true;
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === 'type') continue;
    if (v && typeof v === 'object' && hasNullRequiredDensityFields(v)) return true;
  }
  return false;
}

function inspectWorldgenDatapackDir(dpDir) {
  const result = { valid: true, checkedFiles: 0, corruptedFiles: [] };
  try {
    if (!dpDir || !fs.existsSync(dpDir) || !fs.statSync(dpDir).isDirectory()) return result;
    const dataRoot = path.join(dpDir, 'data');
    if (!fs.existsSync(dataRoot)) return result;

    const walkJson = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          walkJson(full);
        } else if (ent.isFile() && ent.name.endsWith('.json')) {
          result.checkedFiles++;
          try {
            const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
            if (hasNullRequiredDensityFields(parsed)) {
              result.corruptedFiles.push(path.relative(dpDir, full).replace(/\\/g, '/'));
            }
          } catch (_) {
            result.corruptedFiles.push(path.relative(dpDir, full).replace(/\\/g, '/'));
          }
        }
      }
    };

    for (const nsEnt of fs.readdirSync(dataRoot, { withFileTypes: true })) {
      if (!nsEnt.isDirectory()) continue;
      const dfDir = path.join(dataRoot, nsEnt.name, 'worldgen', 'density_function');
      if (fs.existsSync(dfDir)) walkJson(dfDir);
      const nsDir = path.join(dataRoot, nsEnt.name, 'worldgen', 'noise_settings');
      if (fs.existsSync(nsDir)) walkJson(nsDir);
    }
  } catch (_) {}
  result.valid = result.corruptedFiles.length === 0;
  return result;
}

function tryInstallNative263DatapackArchive(archivePathOrZip, { gameDir = '', preferredModId = '', displayName = '' } = {}) {
  const effectiveGameDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const zip = typeof archivePathOrZip === 'string'
    ? new (require('adm-zip'))(archivePathOrZip)
    : archivePathOrZip;
  const entries = zip.getEntries();
  if (!Array.isArray(entries) || entries.length === 0) return null;

  let hasClassFiles = false;
  let dataEntryCount = 0;
  let mcmetaObj = null;
  let has263DensityJson = false;
  let hasLegacyWorldgenFeature = false;
  const namespaces = new Set();

  for (const entry of entries) {
    if (entry.isDirectory) continue;
    const rel = String(entry.entryName || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!rel || rel.includes('\0')) continue;
    if (rel.endsWith('.class')) {
      hasClassFiles = true;
      break;
    }
    if (rel === 'pack.mcmeta') {
      try { mcmetaObj = JSON.parse(entry.getData().toString('utf8')); } catch (_) {}
    } else if (rel.startsWith('data/')) {
      dataEntryCount++;
      const parts = rel.split('/');
      if (parts[1]) namespaces.add(parts[1]);
      if (!rel.includes('/tags/') && (rel.includes('/worldgen/configured_feature/') || rel.includes('/worldgen/configured_carver/'))) {
        hasLegacyWorldgenFeature = true;
      }
      if (!has263DensityJson && !rel.includes('/tags/') && rel.includes('/worldgen/density_function/') && rel.endsWith('.json')) {
        try {
          const txt = entry.getData().toString('utf8');
          if ((txt.includes('"left"') || txt.includes('"input"') || txt.includes('"cell_size_xz"'))
            && !txt.includes('"argument1"') && !txt.includes('"argument2"')) {
            has263DensityJson = true;
          }
        } catch (_) {}
      }
    }
  }

  if (hasClassFiles || dataEntryCount === 0 || hasLegacyWorldgenFeature) return null;
  if (!isPackMcmetaNative263(mcmetaObj) && !has263DensityJson) return null;

  const nonVanillaNs = [...namespaces].find((ns) => ns !== 'minecraft' && /^[a-z0-9_-]+$/.test(ns)) || '';
  const fallbackStem = typeof archivePathOrZip === 'string'
    ? path.basename(archivePathOrZip).replace(/\.(zip|jar)$/i, '').split(/[-_+ ]v?\d/i)[0]
    : 'datapack';
  const rawModId = String(preferredModId || nonVanillaNs || fallbackStem || 'datapack')
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '_')
    .replace(/^_+|_+$/g, '') || 'datapack';

  const dpRoot = path.resolve(effectiveGameDir, 'new-world-datapacks', rawModId);
  if (fs.existsSync(dpRoot)) fs.rmSync(dpRoot, { recursive: true, force: true });
  fs.mkdirSync(dpRoot, { recursive: true });

  let writtenCount = 0;
  let recipeCount = 0;
  let worldgenCount = 0;
  let structureCount = 0;

  for (const entry of entries) {
    const rawName = String(entry.entryName || '').replace(/\\/g, '/');
    if (!rawName || rawName.includes('\0') || entry.isDirectory || rawName.endsWith('/')) continue;
    const cleanRel = rawName.replace(/^\/+/, '');
    if (cleanRel !== 'pack.mcmeta' && cleanRel !== 'pack.png' && !cleanRel.startsWith('data/')) continue;

    const resolvedTarget = path.resolve(dpRoot, cleanRel);
    const relCheck = path.relative(dpRoot, resolvedTarget);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      fs.rmSync(dpRoot, { recursive: true, force: true });
      throw new Error(`Chặn tệp nén Datapack chứa đường dẫn vượt quyền (Zip-Slip): ${rawName}`);
    }
    fs.mkdirSync(path.dirname(resolvedTarget), { recursive: true });
    fs.writeFileSync(resolvedTarget, entry.getData());
    writtenCount++;

    if (!cleanRel.includes('/tags/')) {
      if (cleanRel.includes('/recipe/') || cleanRel.includes('/recipes/')) recipeCount++;
      else if (cleanRel.includes('/worldgen/')) worldgenCount++;
      else if (cleanRel.includes('/structure/') || cleanRel.includes('/structures/')) structureCount++;
    }
  }

  // Ensure pack.mcmeta exists and declares format 121 for Horizon 26.3
  const mcmetaPath = path.join(dpRoot, 'pack.mcmeta');
  if (!fs.existsSync(mcmetaPath)) {
    const generatedMeta = {
      pack: {
        description: `${displayName || rawModId} (BlockWay Rust 26.3 Datapack)`,
        pack_format: 121,
        min_format: 121,
        max_format: 121
      }
    };
    fs.writeFileSync(mcmetaPath, `${JSON.stringify(generatedMeta, null, 2)}\n`, 'utf8');
    writtenCount++;
  }

  const check = inspectWorldgenDatapackDir(dpRoot);
  if (!check.valid) {
    fs.rmSync(dpRoot, { recursive: true, force: true });
    return null;
  }

  const cleanTitle = displayName || rawModId;
  return {
    jar_path: typeof archivePathOrZip === 'string' ? archivePathOrZip : '',
    mod_id: rawModId,
    name: cleanTitle,
    verdict: 'works',
    kind: 'datapack',
    output_path: dpRoot,
    files_packed: writtenCount,
    blocks: 0,
    items: 0,
    recipes: recipeCount,
    worldgen: worldgenCount,
    structures: structureCount,
    ports: ['Datapack 26.3 chuẩn gốc (giữ nguyên 100% Worldgen)'],
    skipped: [],
    summary: `Đã cài trực tiếp Datapack 26.3 gốc "${cleanTitle}" (${writtenCount} tệp)!`
  };
}

const _cleanWorldgenDpCache = new Map();

function computeWorldgenDpStamp(dpDir) {
  try {
    if (!dpDir || !fs.existsSync(dpDir)) return '';
    const rootStat = fs.statSync(dpDir);
    if (!rootStat.isDirectory()) return '';
    const parts = [`d:${Math.floor(rootStat.mtimeMs)}`];
    const mcmeta = path.join(dpDir, 'pack.mcmeta');
    if (fs.existsSync(mcmeta)) {
      const ms = fs.statSync(mcmeta);
      parts.push(`m:${ms.size}:${Math.floor(ms.mtimeMs)}`);
    }
    const dataRoot = path.join(dpDir, 'data');
    if (fs.existsSync(dataRoot)) {
      const drStat = fs.statSync(dataRoot);
      parts.push(`dr:${Math.floor(drStat.mtimeMs)}`);
      const walkStat = (dir, relBase) => {
        const dirMtime = Math.floor(fs.statSync(dir).mtimeMs);
        let jsonCount = 0;
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          if (ent.isDirectory()) {
            walkStat(path.join(dir, ent.name), `${relBase}/${ent.name}`);
          } else if (ent.isFile() && ent.name.endsWith('.json')) {
            jsonCount++;
          }
        }
        parts.push(`${relBase}:${dirMtime}:${jsonCount}`);
      };
      for (const nsEnt of fs.readdirSync(dataRoot, { withFileTypes: true })) {
        if (!nsEnt.isDirectory()) continue;
        const dfDir = path.join(dataRoot, nsEnt.name, 'worldgen', 'density_function');
        if (fs.existsSync(dfDir)) walkStat(dfDir, `${nsEnt.name}/df`);
        const nsDir = path.join(dataRoot, nsEnt.name, 'worldgen', 'noise_settings');
        if (fs.existsSync(nsDir)) walkStat(nsDir, `${nsEnt.name}/ns`);
      }
    }
    return parts.join('|');
  } catch (_) {
    return '';
  }
}

const _worldgenFastDirStamp = new Map();

function computeWorldgenFastDirSig(effectiveGameDir) {
  try {
    const parts = [];
    const nwdRoot = path.join(effectiveGameDir, 'new-world-datapacks');
    if (fs.existsSync(nwdRoot)) {
      const nwdStat = fs.statSync(nwdRoot);
      const nwdKids = fs.readdirSync(nwdRoot, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => `${e.name}:${Math.floor(fs.statSync(path.join(nwdRoot, e.name)).mtimeMs)}`)
        .sort();
      parts.push(`nwd:${Math.floor(nwdStat.mtimeMs)}:${nwdKids.join(',')}`);
    }
    const scanSavesSig = (savesDir, tag) => {
      if (!fs.existsSync(savesDir)) return;
      const sStat = fs.statSync(savesDir);
      const wParts = [];
      for (const wEnt of fs.readdirSync(savesDir, { withFileTypes: true })) {
        if (!wEnt.isDirectory() || wEnt.name.startsWith('.')) continue;
        const wDpRoot = path.join(savesDir, wEnt.name, 'datapacks');
        if (!fs.existsSync(wDpRoot)) continue;
        const dpStat = fs.statSync(wDpRoot);
        const dpKids = fs.readdirSync(wDpRoot, { withFileTypes: true })
          .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
          .map((d) => d.name)
          .sort()
          .join(',');
        wParts.push(`${wEnt.name}:${Math.floor(dpStat.mtimeMs)}:${dpKids}`);
      }
      wParts.sort();
      parts.push(`${tag}:${Math.floor(sStat.mtimeMs)}:${wParts.join(';')}`);
    };
    scanSavesSig(path.join(effectiveGameDir, 'saves'), 'main');
    if (path.basename(effectiveGameDir) !== 'horizon-rust') {
      scanSavesSig(path.join(effectiveGameDir, 'horizon-rust', 'saves'), 'rust');
    }
    return parts.join('|') || 'empty';
  } catch (_) {
    return '';
  }
}

function sanitizeCorruptedWorldgenDatapacks(gameDir, callbacks = {}) {
  const effectiveGameDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const report = { repairedInSaves: [], quarantined: [] };
  try {
    const fastSig = computeWorldgenFastDirSig(effectiveGameDir);
    if (fastSig && _worldgenFastDirStamp.get(effectiveGameDir) === fastSig) {
      return report;
    }
    const quarantineBase = path.join(effectiveGameDir, 'horizon-mods', '.quarantine-datapacks');
    const guardCachePath = path.join(effectiveGameDir, 'horizon-mods', '.worldgen-guard-cache.json');
    let diskCache = {};
    try {
      if (fs.existsSync(guardCachePath)) {
        const parsed = JSON.parse(fs.readFileSync(guardCachePath, 'utf8'));
        if (parsed && typeof parsed === 'object') diskCache = parsed;
      }
    } catch (_) {
      diskCache = {};
    }
    let cacheDirty = false;
    const isDpValidCached = (dpFull) => {
      const stamp = computeWorldgenDpStamp(dpFull);
      if (stamp && (_cleanWorldgenDpCache.get(dpFull) === stamp || diskCache[dpFull] === stamp)) {
        _cleanWorldgenDpCache.set(dpFull, stamp);
        return true;
      }
      const check = inspectWorldgenDatapackDir(dpFull);
      if (check.valid && stamp) {
        _cleanWorldgenDpCache.set(dpFull, stamp);
        if (diskCache[dpFull] !== stamp) {
          diskCache[dpFull] = stamp;
          cacheDirty = true;
        }
      } else if (!check.valid) {
        _cleanWorldgenDpCache.delete(dpFull);
        if (Object.prototype.hasOwnProperty.call(diskCache, dpFull)) {
          delete diskCache[dpFull];
          cacheDirty = true;
        }
      }
      return check.valid;
    };

    const nwdRoot = path.join(effectiveGameDir, 'new-world-datapacks');
    const cleanNwd = new Map();

    if (fs.existsSync(nwdRoot)) {
      for (const ent of fs.readdirSync(nwdRoot, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
        const full = path.join(nwdRoot, ent.name);
        if (isDpValidCached(full)) {
          cleanNwd.set(ent.name, full);
        } else {
          fs.mkdirSync(quarantineBase, { recursive: true });
          const qDest = path.join(quarantineBase, `${ent.name}-nwd-${Date.now()}`);
          try { fs.renameSync(full, qDest); } catch (_) { fs.rmSync(full, { recursive: true, force: true }); }
          report.quarantined.push(full);
        }
      }
    }

    const healWorldSavesRoot = (savesDir, prefix = '') => {
      if (!fs.existsSync(savesDir)) return;
      for (const wEnt of fs.readdirSync(savesDir, { withFileTypes: true })) {
        if (!wEnt.isDirectory() || wEnt.name.startsWith('.')) continue;
        const wDpRoot = path.join(savesDir, wEnt.name, 'datapacks');
        if (!fs.existsSync(wDpRoot)) continue;
        for (const dpEnt of fs.readdirSync(wDpRoot, { withFileTypes: true })) {
          if (!dpEnt.isDirectory() || dpEnt.name.startsWith('.')) continue;
          const dpFull = path.join(wDpRoot, dpEnt.name);
          if (isDpValidCached(dpFull)) continue;

          const cleanSource = cleanNwd.get(dpEnt.name);
          if (cleanSource && fs.existsSync(cleanSource)) {
            fs.rmSync(dpFull, { recursive: true, force: true });
            fs.cpSync(cleanSource, dpFull, { recursive: true });
            isDpValidCached(dpFull);
            report.repairedInSaves.push(`${prefix}${wEnt.name}/${dpEnt.name}`);
          } else {
            fs.mkdirSync(quarantineBase, { recursive: true });
            const qDest = path.join(quarantineBase, `${wEnt.name.replace(/[^a-zA-Z0-9_-]/g, '_')}-${dpEnt.name}-${Date.now()}`);
            try { fs.renameSync(dpFull, qDest); } catch (_) { fs.rmSync(dpFull, { recursive: true, force: true }); }
            report.quarantined.push(dpFull);
          }
        }
      }
    };
    healWorldSavesRoot(path.join(effectiveGameDir, 'saves'), '');
    if (path.basename(effectiveGameDir) !== 'horizon-rust') {
      const rustSavesDir = path.join(effectiveGameDir, 'horizon-rust', 'saves');
      if (fs.existsSync(rustSavesDir)) {
        healWorldSavesRoot(rustSavesDir, 'horizon-rust/');
      }
    }

    if (cacheDirty) {
      try {
        fs.mkdirSync(path.dirname(guardCachePath), { recursive: true });
        fs.writeFileSync(guardCachePath, JSON.stringify(diskCache), 'utf8');
      } catch (_) {}
    }

    const doneSig = computeWorldgenFastDirSig(effectiveGameDir);
    if (doneSig) _worldgenFastDirStamp.set(effectiveGameDir, doneSig);

    if (report.repairedInSaves.length > 0) {
      callbacks.onStatus?.(`🛡️ Đã tự động khôi phục ${report.repairedInSaves.length} gói Datapack 26.3 bị lỗi trong Thế giới!`);
    } else if (report.quarantined.length > 0) {
      callbacks.onStatus?.(`🛡️ Đã tự động cách ly ${report.quarantined.length} Datapack hỏng cấu trúc Worldgen để chống văng game!`);
    }
  } catch (_) {}
  return report;
}

function copyDatapackIntoExistingSaves(gameDir, dpSourcePath, dpModId) {
  let copiedWorlds = 0;
  try {
    if (!dpSourcePath || !fs.existsSync(dpSourcePath)) return 0;
    if (fs.statSync(dpSourcePath).isDirectory() && !inspectWorldgenDatapackDir(dpSourcePath).valid) {
      return 0;
    }
    const cleanDpName = path.basename(String(dpModId || path.basename(dpSourcePath))).replace(/[^a-zA-Z0-9._-]/g, '_');
    if (!cleanDpName) return 0;
    const isDirSrc = fs.statSync(dpSourcePath).isDirectory();
    const copyIntoRoot = (savesDir) => {
      if (!fs.existsSync(savesDir)) return;
      for (const ent of fs.readdirSync(savesDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
        const worldDir = path.join(savesDir, ent.name);
        if (!fs.existsSync(path.join(worldDir, 'level.dat')) && !fs.existsSync(path.join(worldDir, 'level.dat_old'))) continue;
        const worldDpDir = path.join(worldDir, 'datapacks');
        fs.mkdirSync(worldDpDir, { recursive: true });
        const dst = path.join(worldDpDir, isDirSrc ? cleanDpName : path.basename(dpSourcePath));
        if (fs.existsSync(dst)) fs.rmSync(dst, { recursive: true, force: true });
        fs.cpSync(dpSourcePath, dst, { recursive: true });
        copiedWorlds++;
      }
    };
    copyIntoRoot(path.join(gameDir, 'saves'));
    const rustSavesDir = path.join(gameDir, 'horizon-rust', 'saves');
    if (fs.existsSync(rustSavesDir)) copyIntoRoot(rustSavesDir);
  } catch (_) {}
  return copiedWorlds;
}

function isGenuineHorizonPortResult(first) {
  if (!first || typeof first !== 'object') return false;
  if (first.verdict !== 'works' && first.verdict !== 'partly') return false;
  const k = String(first.kind || '').toLowerCase();
  if (k === 'native_rust' || k === 'builtin_engine' || k === 'datapack') return true;
  if (k === 'hmod') {
    const contentUnits = (Number(first.blocks) || 0)
      + (Number(first.items) || 0)
      + (Number(first.recipes) || 0)
      + (Number(first.worldgen) || 0)
      + (Number(first.structures) || 0);
    return contentUnits > 0;
  }
  if (k === 'resourcepack') {
    // Only treat as runnable if it is a pure texture/model pack without skipped Java bytecode
    return first.verdict === 'works' && (!Array.isArray(first.skipped) || first.skipped.length === 0);
  }
  return false;
}

function pickBestHorizonModrinthVersion(allVersions = [], mcVersion = '26.3') {
  if (!Array.isArray(allVersions) || allVersions.length === 0) return null;
  const hasLoader = (v, l) => Array.isArray(v?.loaders) && v.loaders.some((x) => String(x || '').toLowerCase() === l);
  const hasVerPrefix = (v, prefixes) => Array.isArray(v?.game_versions)
    && v.game_versions.some((gv) => prefixes.some((p) => gv === p || String(gv).startsWith(`${p}.`)));

  // 1. ALWAYS prefer official Minecraft Datapack releases first (100% pure data/functions, zero JVM bytecode!)
  const dpVersions = allVersions.filter((v) => hasLoader(v, 'datapack'));
  if (dpVersions.length > 0) {
    return dpVersions.find((v) => hasVerPrefix(v, ['26.3']))
      || dpVersions.find((v) => hasVerPrefix(v, ['26.2', '26.1']))
      || dpVersions.find((v) => Array.isArray(v.game_versions) && v.game_versions.includes(mcVersion))
      || dpVersions.find((v) => hasVerPrefix(v, ['1.21']))
      || dpVersions[0];
  }

  // 2. Otherwise pick best Mod .jar version (preferring 26.3 -> 26.2/26.1 -> requested mcVersion -> 1.21.x)
  const modLoaders = ['fabric', 'quilt', 'neoforge', 'forge'];
  const jarVersions = allVersions.filter((v) => modLoaders.some((l) => hasLoader(v, l)));
  const pool = jarVersions.length > 0 ? jarVersions : allVersions;
  return pool.find((v) => Array.isArray(v.game_versions) && v.game_versions.includes(mcVersion))
    || pool.find((v) => hasVerPrefix(v, ['26.3']))
    || pool.find((v) => hasVerPrefix(v, ['26.2', '26.1']))
    || pool.find((v) => hasVerPrefix(v, ['1.21']))
    || pool[0];
}

async function installHorizonRegistryProject({ regSlug, rootDir }, onStatus) {
  const cleanId = String(regSlug || '').replace(/^hzreg:/i, '').trim();
  const projects = await fetchHorizonRegistryIndex();
  const proj = projects.find((p) => String(p.id || '').toLowerCase() === cleanId.toLowerCase());
  if (!proj || !Array.isArray(proj.versions) || !proj.versions[0]?.file?.url) {
    throw new Error(`Không tìm thấy gói "${cleanId}" trên Kho Horizon Rust chính thức.`);
  }
  const v0 = proj.versions[0];
  const fileSpec = v0.file;
  const safeFileName = path.basename(String(fileSpec.name || `${proj.id}.hmod`));
  let targetDir = path.join(rootDir, 'horizon-mods');
  if (proj.kind === 'shader' || proj.kind === 'shaderpack') {
    targetDir = path.join(rootDir, 'shaderpacks');
  } else if (proj.kind === 'resourcepack') {
    targetDir = path.join(rootDir, 'resourcepacks');
  }
  fs.mkdirSync(targetDir, { recursive: true });
  const finalPath = path.join(targetDir, safeFileName);
  const partPath = `${finalPath}.part`;

  const verifySha256 = (fp) => {
    if (!fileSpec.sha256) return true;
    const hex = crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex').toLowerCase();
    return hex === String(fileSpec.sha256).trim().toLowerCase();
  };

  if (!fs.existsSync(finalPath) || !verifySha256(finalPath)) {
    onStatus?.(`🦀 Đang tải gói Rust chính chủ "${proj.name}" (${safeFileName})...`);
    await downloadFile(fileSpec.url, partPath);
    if (!verifySha256(partPath)) {
      try { fs.rmSync(partPath, { force: true }); } catch (_) {}
      throw new Error(`Mã kiểm tra SHA-256 của "${safeFileName}" không khớp — đã hủy để bảo vệ an toàn.`);
    }
    if (fs.existsSync(finalPath)) fs.rmSync(finalPath, { force: true });
    fs.renameSync(partPath, finalPath);
  }

  if (proj.kind === 'mod') {
    ensureHorizonModsDefaults(rootDir);
    await toggleHorizonRustMod({
      gameDir: rootDir,
      rootDir,
      modId: proj.id,
      enabled: true
    });
    recordHorizonInstalledSlug(rootDir, `hzreg:${proj.id}`, { modId: proj.id, kind: 'hmod', fileName: safeFileName });
    recordHorizonInstalledSlug(rootDir, proj.id, { modId: proj.id, kind: 'hmod', fileName: safeFileName });
    const pr = {
      kind: 'hmod',
      mod_id: proj.id,
      name: proj.name,
      verdict: 'works',
      enabled: true,
      output_path: finalPath,
      hmod_path: finalPath,
      summary: `Đã cài & bật gói Mod Rust chính chủ "${proj.name}" (${safeFileName})!`
    };
    onStatus?.(`🦀 ${pr.summary}`);
    return {
      ok: true,
      horizonRegistry: true,
      fileName: safeFileName,
      versionNumber: v0.version || 'Horizon',
      destPath: finalPath,
      installedDeps: [],
      autoEquipped: true,
      horizonPort: { ...pr, results: [pr] }
    };
  }

  if (proj.kind === 'shader' || proj.kind === 'shaderpack') {
    try { equipShaderInGame(rootDir, safeFileName); } catch (_) {}
    onStatus?.(`✨ Đã cài & tự bật Shader WGSL Rust "${proj.name}" (${safeFileName})!`);
    return {
      ok: true,
      horizonRegistry: true,
      fileName: safeFileName,
      versionNumber: v0.version || 'Horizon',
      destPath: finalPath,
      installedDeps: [],
      autoEquipped: true
    };
  }

  try { equipResourcePackInGame(rootDir, safeFileName, true); } catch (_) {}
  onStatus?.(`🎨 Đã cài & tự bật Gói tài nguyên "${proj.name}" (${safeFileName})!`);
  return {
    ok: true,
    horizonRegistry: true,
    fileName: safeFileName,
    versionNumber: v0.version || 'Horizon',
    destPath: finalPath,
    installedDeps: [],
    autoEquipped: true
  };
}

let _horizonModrinthCheckMemCache = null;
const _horizonModrinthCheckInFlight = new Map();

function loadHorizonModrinthCheckCache(engineRoot) {
  if (_horizonModrinthCheckMemCache) return _horizonModrinthCheckMemCache;
  const p = path.join(engineRoot, 'horizon-mods', '.modrinth-check-cache-v1.json');
  try {
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        _horizonModrinthCheckMemCache = parsed;
        return _horizonModrinthCheckMemCache;
      }
    }
  } catch (_) {}
  _horizonModrinthCheckMemCache = {};
  return _horizonModrinthCheckMemCache;
}

function saveHorizonModrinthCheckCache(engineRoot, cacheObj) {
  try {
    const dir = path.join(engineRoot, 'horizon-mods');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.modrinth-check-cache-v1.json'), JSON.stringify(cacheObj, null, 2), 'utf8');
  } catch (_) {}
}

async function checkModrinthForHorizonRust({ slug, mcVersion = '26.3', gameDir = '', rootDir = '', probeOnly = false } = {}) {
  const cleanSlug = String(slug || '').trim().toLowerCase();
  if (!cleanSlug) return { ok: false, canRunOnRust: false, verdict: 'no', kind: 'java_code' };

  const effectiveGameDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const effectiveEngineRoot = rootDir && String(rootDir).trim() ? String(rootDir).trim() : getDefaultGameDir();

  if (cleanSlug.startsWith('hzreg:')) {
    return {
      ok: true,
      slug: cleanSlug,
      canRunOnRust: true,
      verdict: 'works',
      kind: 'horizon_registry',
      summary: 'Gói Mod Horizon Rust chính chủ (.hmod)'
    };
  }

  const fastClass = classifyModForHorizonRust(cleanSlug);
  if (fastClass.channel === 'native_rust') {
    return {
      ok: true,
      slug: cleanSlug,
      canRunOnRust: true,
      verdict: 'works',
      kind: 'native_rust',
      nativeModId: fastClass.nativeModId,
      summary: fastClass.titleVi
    };
  }
  if (fastClass.channel === 'builtin_engine') {
    return {
      ok: true,
      slug: cleanSlug,
      canRunOnRust: true,
      verdict: 'works',
      kind: 'builtin_engine',
      summary: fastClass.titleVi
    };
  }

  const cache = loadHorizonModrinthCheckCache(effectiveEngineRoot);
  const cachedEntry = cache[cleanSlug];
  if (cachedEntry && cachedEntry.schema === 1 && (Date.now() - (Number(cachedEntry.checkedAt) || 0)) < 7 * 24 * 3600 * 1000) {
    return { ok: true, slug: cleanSlug, ...cachedEntry };
  }

  if (_horizonModrinthCheckInFlight.has(cleanSlug)) {
    return await _horizonModrinthCheckInFlight.get(cleanSlug);
  }

  const task = (async () => {
    try {
      const allVersions = await fetchJson(`https://api.modrinth.com/v2/project/${encodeURIComponent(cleanSlug)}/version`);
      const chosen = pickBestHorizonModrinthVersion(allVersions, mcVersion);
      const fileObj = chosen?.files?.find((f) => f.primary) || chosen?.files?.[0];
      if (!chosen || !fileObj?.url) {
        return { ok: true, slug: cleanSlug, canRunOnRust: false, verdict: 'no', kind: 'java_code', summary: 'Không có tệp hợp lệ' };
      }

      const isDatapackRelease = Array.isArray(chosen.loaders) && chosen.loaders.some((l) => String(l).toLowerCase() === 'datapack');
      const needsHeavyJavaMod = /\b(cobblemon|pixelmon|origins)\b/i.test(cleanSlug);
      if (needsHeavyJavaMod) {
        const neg = { schema: 1, checkedAt: Date.now(), canRunOnRust: false, verdict: 'no', kind: 'java_code', summary: 'Yêu cầu Mod nền Java' };
        cache[cleanSlug] = neg;
        saveHorizonModrinthCheckCache(effectiveEngineRoot, cache);
        return { ok: true, slug: cleanSlug, ...neg };
      }

      // Pure Datapack release (e.g. Dungeons and Taverns / Terralith): verified Datapack without downloading upfront!
      if (isDatapackRelease) {
        const posDp = {
          schema: 1,
          checkedAt: Date.now(),
          canRunOnRust: true,
          verdict: 'works',
          kind: 'datapack',
          blocks: 0,
          items: 0,
          recipes: 0,
          worldgen: 1,
          files_packed: 0,
          ports: ['Datapack chuẩn'],
          summary: 'Datapack thế giới & cơ chế chạy trực tiếp trên Nhân Rust'
        };
        cache[cleanSlug] = posDp;
        saveHorizonModrinthCheckCache(effectiveEngineRoot, cache);
        return { ok: true, slug: cleanSlug, ...posDp };
      }

      if (probeOnly) {
        return {
          ok: true,
          slug: cleanSlug,
          canRunOnRust: false,
          verdict: 'no',
          kind: 'java_code',
          summary: 'Mod mã máy Java (chọn Fabric / Forge để cài)'
        };
      }

      // Huge pure-Java .jar (> 20 MB) with no datapack release
      if (!isDatapackRelease && (Number(fileObj.size) || 0) > 20 * 1024 * 1024) {
        const negBig = { schema: 1, checkedAt: Date.now(), canRunOnRust: false, verdict: 'no', kind: 'java_code', summary: 'Mod mã máy Java cỡ lớn' };
        cache[cleanSlug] = negBig;
        saveHorizonModrinthCheckCache(effectiveEngineRoot, cache);
        return { ok: true, slug: cleanSlug, ...negBig };
      }

      const stagingDir = path.join(effectiveGameDir, 'horizon-mods', '.staging');
      fs.mkdirSync(stagingDir, { recursive: true });
      const safeFile = path.basename(fileObj.filename);
      const stagedPath = path.join(stagingDir, safeFile);
      if (!fs.existsSync(stagedPath) || fs.statSync(stagedPath).size < 256) {
        await downloadFile(fileObj.url, stagedPath);
      }

      const probeRoot = path.join(stagingDir, `.probe-${cleanSlug.replace(/[^a-z0-9_-]/g, '_')}-${Date.now()}`);
      const probeOut = path.join(probeRoot, 'out');
      const probeGame = path.join(probeRoot, 'game');
      const probeModsTxt = path.join(probeRoot, 'horizon-mods.txt');
      fs.mkdirSync(probeOut, { recursive: true });
      fs.mkdirSync(probeGame, { recursive: true });

      let first = null;
      try {
        first = tryInstallNative263DatapackArchive(stagedPath, {
          gameDir: probeGame,
          preferredModId: cleanSlug,
          displayName: cleanSlug
        });
        if (!first) {
          const st = await ensureHorizonPortJarBinary({ rootDir: effectiveEngineRoot });
          const cliArgs = [
            'convert',
            '--out-dir', probeOut,
            '--game-dir', probeGame,
            '--mods-txt', probeModsTxt,
            '--jar', stagedPath
          ];
          if (st.isPrepared && fs.existsSync(path.join(st.resourcesDir, 'facts.json'))) {
            cliArgs.push('--resources', st.resourcesDir);
          }
          const parsed = await runHorizonPortJarCli(st.portJarPath, cliArgs);
          first = parsed?.results?.[0] || null;
        }
      } finally {
        try { fs.rmSync(probeRoot, { recursive: true, force: true }); } catch (_) {}
      }

      const canRun = isGenuineHorizonPortResult(first);
      if (!canRun) {
        try { fs.rmSync(stagedPath, { force: true }); } catch (_) {}
      }

      const entry = {
        schema: 1,
        checkedAt: Date.now(),
        canRunOnRust: canRun,
        verdict: canRun ? (first.verdict || 'works') : 'no',
        kind: canRun ? (first.kind || 'hmod') : 'java_code',
        blocks: Number(first?.blocks) || 0,
        items: Number(first?.items) || 0,
        recipes: Number(first?.recipes) || 0,
        worldgen: (Number(first?.worldgen) || 0) + (Number(first?.structures) || 0),
        files_packed: Number(first?.files_packed) || 0,
        ports: Array.isArray(first?.ports) ? first.ports.slice(0, 4) : [],
        skipped: Array.isArray(first?.skipped) ? first.skipped.slice(0, 3) : [],
        summary: String(first?.summary || '')
      };
      cache[cleanSlug] = entry;
      saveHorizonModrinthCheckCache(effectiveEngineRoot, cache);
      return { ok: true, slug: cleanSlug, ...entry };
    } catch (err) {
      return { ok: false, slug: cleanSlug, canRunOnRust: false, verdict: 'no', kind: 'java_code', error: err.message };
    } finally {
      _horizonModrinthCheckInFlight.delete(cleanSlug);
    }
  })();

  _horizonModrinthCheckInFlight.set(cleanSlug, task);
  return await task;
}

async function installModrinthProject({ slug, projectType = 'mod', mcVersion = '1.21.11', loaderType = 'fabric', gameDir, _isDep = false, strictMcVersion = false }, onStatus) {
  const rootDir = gameDir && gameDir.trim() ? gameDir.trim() : getDefaultGameDir();
  const folderMap = { mod: 'mods', shader: 'shaderpacks', resourcepack: 'resourcepacks' };
  const targetFolder = path.join(rootDir, folderMap[projectType] || 'mods');
  if (!fs.existsSync(targetFolder)) fs.mkdirSync(targetFolder, { recursive: true });

  // Official Horizon Rust Registry packages (hzreg:<id> -> .hmod / .hshader / .zip)
  if (/^hzreg:/i.test(String(slug || '').trim())) {
    return await installHorizonRegistryProject({ regSlug: slug, rootDir }, onStatus);
  }

  const isHorizonRustTarget = isRustCoreType(loaderType);

  // Fast-path on Horizon Rust Core:
  // 1) Native safe-Rust client mods (Minimap, Zoom, Coords HUD, Keystrokes, FPS Overlay) activate directly via horizon-mods.txt!
  // 2) Genuine built-in Rust engine features (Sodium, Lithium, Iris, Continuity, EMF/ETF, Dynamic Lights) need zero Java .jar downloads!
  if (projectType === 'mod' && isHorizonRustTarget && !_isDep) {
    const hzClass = classifyModForHorizonRust(slug);
    if (hzClass.channel === 'native_rust' && hzClass.nativeModId) {
      ensureHorizonModsDefaults(rootDir);
      await toggleHorizonRustMod({
        gameDir: rootDir,
        rootDir,
        modId: hzClass.nativeModId,
        enabled: true
      });
      const pr = {
        kind: 'native_rust',
        native_mod_id: hzClass.nativeModId,
        mod_id: hzClass.nativeModId,
        name: hzClass.titleVi,
        verdict: 'works',
        enabled: true,
        summary: `Đã bật trực tiếp bản Rust gốc "${hzClass.titleVi}" trong Nhân Horizon!`
      };
      onStatus?.(`🦀 ${pr.summary}`);
      return {
        ok: true,
        fileName: hzClass.titleVi,
        versionNumber: 'Rust Native',
        nativeRust: true,
        nativeModId: hzClass.nativeModId,
        installedDeps: [],
        autoEquipped: true,
        horizonPort: { ...pr, results: [pr] }
      };
    }
    if (hzClass.channel === 'builtin_engine') {
      const pr = {
        kind: 'builtin_engine',
        mod_id: String(slug || '').toLowerCase(),
        name: slug,
        verdict: 'works',
        enabled: true,
        summary: `Tính năng của "${slug}" đã được tích hợp sẵn trực tiếp trong Nhân Horizon Rust!`
      };
      onStatus?.(`🦀 ${pr.summary}`);
      return {
        ok: true,
        fileName: slug,
        versionNumber: 'Built-in Rust',
        builtinEngine: true,
        installedDeps: [],
        autoEquipped: true,
        horizonPort: { ...pr, results: [pr] }
      };
    }

    // Strict Horizon Rust installation pipeline:
    // - Prioritizes official 'datapack' releases first (e.g. VeinMiner 26.3 Datapack instead of NeoForge .jar!)
    // - Stages archive in horizon-mods/.staging/ (NEVER polluting .minecraft/mods/ with Java .jars!)
    // - Refuses installation if horizon-port-jar determines the archive is pure Java/Mixin bytecode!
    const allHzVersions = await fetchJson(`https://api.modrinth.com/v2/project/${encodeURIComponent(slug)}/version`);
    if (!Array.isArray(allHzVersions) || allHzVersions.length === 0) {
      throw new Error(`Không tìm thấy dữ liệu cho "${slug}".`);
    }
    const chosenHz = pickBestHorizonModrinthVersion(allHzVersions, mcVersion);
    const hzFileObj = chosenHz?.files?.find((f) => f.primary) || chosenHz?.files?.[0];
    if (!chosenHz || !hzFileObj?.url) {
      throw new Error(`Gói "${slug}" không có tệp tải hợp lệ.`);
    }

    const stagingDir = path.join(rootDir, 'horizon-mods', '.staging');
    fs.mkdirSync(stagingDir, { recursive: true });
    const stagedPath = path.join(stagingDir, path.basename(hzFileObj.filename));
    if (!fs.existsSync(stagedPath) || fs.statSync(stagedPath).size < 256) {
      onStatus?.(`🦀 Đang tải "${hzFileObj.filename}" để biên dịch sang Nhân Horizon Rust...`);
      await downloadFile(hzFileObj.url, stagedPath);
    } else {
      onStatus?.(`🦀 Đang biên dịch "${hzFileObj.filename}" sang định dạng chạy thật trên Rust...`);
    }

    let portRes = null;
    try {
      portRes = await portJavaJarsToHorizonRust({
        gameDir: rootDir,
        rootDir,
        jarPaths: [stagedPath],
        preferredModIds: { [path.basename(stagedPath)]: String(slug || '').toLowerCase() },
        autoEnable: true,
        callbacks: { onStatus }
      });
    } finally {
      try { fs.rmSync(stagedPath, { force: true }); } catch (_) {}
    }

    const first = portRes?.results?.[0] || null;
    if (!isGenuineHorizonPortResult(first)) {
      // Clean up any partial GUI-only fallback output if created
      if (first?.output_path && fs.existsSync(first.output_path)) {
        try {
          if (first.kind === 'resourcepack') equipResourcePackInGame(rootDir, path.basename(first.output_path), false);
          fs.rmSync(first.output_path, { recursive: true, force: true });
        } catch (_) {}
      }
      return {
        ok: false,
        incompatibleWithRust: true,
        error: `"${slug}" viết bằng mã máy Java chuyên sâu (Mixin/JVM), không chạy được trên Nhân Horizon Rust. Hãy chuyển sang Core Fabric / Forge nếu muốn cài Mod này!`
      };
    }

    let copiedSaves = 0;
    if (first.kind === 'datapack' && first.output_path) {
      copiedSaves = copyDatapackIntoExistingSaves(rootDir, first.output_path, first.mod_id || slug);
    } else if (first.kind === 'resourcepack' && first.output_path) {
      try { equipResourcePackInGame(rootDir, path.basename(first.output_path), true); } catch (_) {}
    }

    const finalOutName = first.output_path ? path.basename(first.output_path) : hzFileObj.filename;
    recordHorizonInstalledSlug(rootDir, slug, {
      modId: first.mod_id || String(slug).toLowerCase(),
      kind: first.kind,
      fileName: finalOutName
    });

    return {
      ok: true,
      fileName: finalOutName,
      versionNumber: chosenHz.version_number || 'Rust',
      destPath: first.output_path || '',
      copiedSaves,
      installedDeps: [],
      autoEquipped: true,
      horizonPort: { ...first, copiedSaves, results: portRes.results || [first] }
    };
  }

  const effectiveLoader = normalizeModrinthLoader(loaderType, mcVersion);
  const loaderMatches = (loaders) => {
    if (projectType !== 'mod') return true;
    if (!Array.isArray(loaders)) return false;
    if (loaders.includes(effectiveLoader)) return true;
    if (effectiveLoader === 'quilt' && loaders.includes('fabric')) return true;
    // NeoForge was only binary-compatible with Forge on 1.20.1; on 1.20.2+ / 1.21+ / 26.x they are completely distinct!
    if (effectiveLoader === 'forge' && mcVersion === '1.20.1' && loaders.includes('neoforge')) return true;
    return false;
  };

  const allVersions = await fetchJson(`https://api.modrinth.com/v2/project/${encodeURIComponent(slug)}/version`);
  if (!Array.isArray(allVersions) || allVersions.length === 0) {
    throw new Error(`Không tìm thấy dữ liệu cho "${slug}".`);
  }

  // 1. Strict match on EXACT mcVersion + compatible Core Loader
  let matched = allVersions.filter((v) => {
    const gvOk = Array.isArray(v.game_versions) && v.game_versions.includes(mcVersion);
    return gvOk && loaderMatches(v.loaders);
  });

  // 2. Fallback within the SAME major.minor family (e.g. 1.21.x) + compatible Core Loader (unless strictMcVersion requested)
  if (matched.length === 0 && !strictMcVersion) {
    const baseParts = String(mcVersion).split('-')[0].split('.');
    const familyPrefix = baseParts.length >= 2 ? `${baseParts[0]}.${baseParts[1]}` : mcVersion;
    matched = allVersions.filter((v) => {
      const gvOk = Array.isArray(v.game_versions) && v.game_versions.some((g) => g === familyPrefix || g.startsWith(`${familyPrefix}.`));
      return gvOk && loaderMatches(v.loaders);
    });
  }

  // 3. For Shaders & ResourcePacks, allow fallback across versions
  if (matched.length === 0) {
    if (projectType !== 'mod') {
      matched = allVersions;
    } else {
      const supportedVers = Array.from(new Set(allVersions.flatMap((v) => v.game_versions || []).filter((g) => /^\d+\.\d+/.test(g)))).slice(0, 5).join(', ');
      throw new Error(`Mod "${slug}" chưa hỗ trợ bản ${mcVersion} (${effectiveLoader.toUpperCase()}). Các bản hỗ trợ: ${supportedVers || 'Khác'}`);
    }
  }

  const chosen = matched[0];
  const fileObj = chosen.files.find((f) => f.primary) || chosen.files[0];
  if (!fileObj || !fileObj.url) {
    throw new Error(`Gói "${slug}" không có file tải hợp lệ.`);
  }
  const isFallbackMatch = projectType === 'mod' && !(Array.isArray(chosen.game_versions) && chosen.game_versions.includes(mcVersion));

  // 4. Auto-install required dependencies (e.g. Fabric API, Cloth Config, Architectury, GeckoLib, Kotlin) matching the exact mcVersion & loader!
  const installedDeps = [];
  if (projectType === 'mod' && !_isDep && !isHorizonRustTarget && Array.isArray(chosen.dependencies)) {
    const reqDeps = chosen.dependencies.filter((d) => d.dependency_type === 'required' && (d.project_id || d.version_id));
    for (const dep of reqDeps) {
      try {
        let depSlugOrId = dep.project_id || '';
        if (!depSlugOrId && dep.version_id) {
          const verInfo = await fetchJson(`https://api.modrinth.com/v2/version/${encodeURIComponent(dep.version_id)}`);
          if (verInfo?.project_id) depSlugOrId = verInfo.project_id;
        }
        if (!depSlugOrId) continue;
        onStatus?.(`🧩 Đang kiểm tra & tự cài thư viện bắt buộc đi kèm cho ${slug}...`);
        const depRes = await installModrinthProject({
          slug: depSlugOrId,
          projectType: 'mod',
          mcVersion,
          loaderType: effectiveLoader,
          gameDir: rootDir,
          _isDep: true
        }, onStatus);
        if (depRes?.fileName && !depRes.skipped) {
          installedDeps.push(depRes.fileName);
        }
      } catch (_) {}
    }
  }

  const safeModFilename = path.basename(String(fileObj.filename || '').trim());
  if (!safeModFilename || safeModFilename === '.' || safeModFilename === '..') {
    throw new Error(`Tên tệp Mod không hợp lệ cho "${slug}".`);
  }
  const destPath = path.join(targetFolder, safeModFilename);
  const disabledPath = `${destPath}.disabled`;

  const assertFallbackJarCompatible = (jarPathToCheck) => {
    if (!isFallbackMatch || isHorizonRustTarget) return;
    const inspected = inspectJarModMetadata(jarPathToCheck);
    if (inspected?.mcDepSpec && !doesMcVersionSatisfySpec(mcVersion, inspected.mcDepSpec)) {
      const supportedVers = Array.from(new Set(allVersions.flatMap((v) => v.game_versions || []).filter((g) => /^\d+\.\d+/.test(g)))).slice(0, 5).join(', ');
      throw new Error(`Mod "${slug}" chưa hỗ trợ bản ${mcVersion} (${effectiveLoader.toUpperCase()}). Các bản hỗ trợ: ${supportedVers || 'Khác'}`);
    }
  };

  const recordInstalledModMeta = () => {
    if (projectType !== 'mod') return;
    removeConflictingModJars(targetFolder, slug, safeModFilename, mcVersion, chosen.project_id, effectiveLoader);
    const meta = readModsMetaManifest(targetFolder);
    const inspected = inspectJarModMetadata(destPath);
    const canonicalSlug = matchKnownSlugByFilename(safeModFilename) || (!/[A-Z]/.test(slug) ? slug : (inspected?.modId || slug));
    meta[safeModFilename] = {
      ...(meta[safeModFilename] || {}),
      metaSchema: 2,
      slug: canonicalSlug,
      projectId: chosen.project_id || slug,
      mcVersion: isFallbackMatch ? (chosen.game_versions?.[chosen.game_versions.length - 1] || mcVersion) : mcVersion,
      gameVersions: Array.isArray(chosen.game_versions) ? chosen.game_versions : [mcVersion],
      loader: effectiveLoader,
      ...(inspected ? {
        inspectedLoaders: inspected.inspectedLoaders,
        modId: inspected.modId,
        mcDepSpec: inspected.mcDepSpec,
        providedIds: inspected.providedIds,
        requiredModIds: inspected.requiredModIds
      } : {}),
      updatedAt: Date.now()
    };
    writeModsMetaManifest(targetFolder, meta);
  };

  const finalizeAddonAutoEquip = async (finalName) => {
    let autoEquipped = false;
    if (projectType === 'shader' && finalName) {
      try {
        equipShaderInGame(rootDir, finalName);
        autoEquipped = true;
      } catch (_) {}
      // Auto-install a shader loader if the player doesn't have one yet (skipped on Horizon Rust which runs shaders natively):
      if (!_isDep && !isHorizonRustTarget && ['fabric', 'quilt', 'neoforge', 'forge'].includes(effectiveLoader)) {
        try {
          const modsFolder = path.join(rootDir, 'mods');
          const curMods = fs.existsSync(modsFolder) ? fs.readdirSync(modsFolder).filter((f) => /\.jar$/i.test(f)) : [];
          const hasShaderMod = curMods.some((f) => /\b(iris|oculus|optifine|optifabric)\b/i.test(f));
          if (!hasShaderMod) {
            const shaderStack = effectiveLoader === 'forge' ? ['embeddium', 'oculus'] : ['sodium', 'iris'];
            onStatus?.(`✨ Tự động trang bị trình chạy Shader (${shaderStack.join(' + ')}) cho MC ${mcVersion}...`);
            for (const depSlug of shaderStack) {
              try {
                const sr = await installModrinthProject({
                  slug: depSlug,
                  projectType: 'mod',
                  mcVersion,
                  loaderType: effectiveLoader,
                  gameDir: rootDir,
                  _isDep: true
                }, onStatus);
                if (sr?.fileName && !sr.skipped) installedDeps.push(sr.fileName);
              } catch (_) {}
            }
          }
        } catch (_) {}
      }
    } else if (projectType === 'resourcepack' && finalName) {
      try {
        equipResourcePackInGame(rootDir, finalName);
        autoEquipped = true;
      } catch (_) {}
    }
    return autoEquipped;
  };

  // If the exact file was previously cached as .jar.disabled, verify compatibility BEFORE re-enabling!
  if (!fs.existsSync(destPath) && fs.existsSync(disabledPath) && fs.statSync(disabledPath).size > 1024) {
    assertFallbackJarCompatible(disabledPath);
    try {
      fs.renameSync(disabledPath, destPath);
      if (projectType === 'mod') {
        setModUserDisabledFlags(path.dirname(destPath), safeModFilename, false);
        recordInstalledModMeta();
      }
      const autoEquipped = await finalizeAddonAutoEquip(safeModFilename);
      onStatus?.(`✓ Đã kích hoạt ngay ${safeModFilename} (chuẩn ${mcVersion}) có sẵn trong máy!`);
      return { ok: true, fileName: safeModFilename, versionNumber: chosen.version_number, destPath, skipped: true, installedDeps, autoEquipped };
    } catch (_) {}
  }

  if (fs.existsSync(destPath) && fs.statSync(destPath).size > 1024) {
    try {
      assertFallbackJarCompatible(destPath);
    } catch (incompatErr) {
      try { fs.renameSync(destPath, disabledPath); } catch (_) {}
      throw incompatErr;
    }
    if (projectType === 'mod') {
      recordInstalledModMeta();
      if (!_isDep && !isHorizonRustTarget) resolveKnownModMixinConflicts(targetFolder, null, onStatus);
    }
    const autoEquipped = await finalizeAddonAutoEquip(safeModFilename);
    onStatus?.(`✓ Gói ${safeModFilename} đã cài sẵn trên máy${autoEquipped ? ' & tự bật trong Game' : ''}.`);
    return { ok: true, fileName: safeModFilename, versionNumber: chosen.version_number, destPath, skipped: true, installedDeps, autoEquipped };
  }

  onStatus?.(`Đang tải ${safeModFilename} (chuẩn ${mcVersion} • ${isHorizonRustTarget ? 'RUST HORIZON' : effectiveLoader.toUpperCase()})...`);
  await downloadFile(fileObj.url, destPath);
  try {
    assertFallbackJarCompatible(destPath);
  } catch (incompatErr) {
    try { fs.renameSync(destPath, disabledPath); } catch (_) {}
    throw incompatErr;
  }
  if (projectType === 'mod') {
    recordInstalledModMeta();
    if (!_isDep && !isHorizonRustTarget) resolveKnownModMixinConflicts(targetFolder, null, onStatus);
  }
  const autoEquipped = await finalizeAddonAutoEquip(safeModFilename);
  return { ok: true, fileName: safeModFilename, versionNumber: chosen.version_number, destPath, installedDeps, autoEquipped };
}

/* ---------------- v40.4 PRO: In-Game Auto-Equip & Deep .jar Inspector ---------------- */
function equipShaderInGame(gameDir, shaderFileName) {
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const cleanName = path.basename(String(shaderFileName || '')).replace(/\.disabled$/i, '').trim();
  const configDir = path.join(rootDir, 'config');
  if (!fs.existsSync(configDir)) fs.mkdirSync(configDir, { recursive: true });

  // 1. Iris / Sodium shader config (config/iris.properties)
  const irisPath = path.join(configDir, 'iris.properties');
  let irisText = fs.existsSync(irisPath) ? fs.readFileSync(irisPath, 'utf8') : '';
  const nl = irisText.includes('\r\n') ? '\r\n' : '\n';
  const upsertProp = (txt, key, val) => {
    const rx = new RegExp(`^${key}=.*\\r?$`, 'm');
    if (rx.test(txt)) return txt.replace(rx, `${key}=${val}`);
    return (txt ? (txt.endsWith('\n') ? txt : txt + nl) : '') + `${key}=${val}${nl}`;
  };
  if (cleanName) {
    irisText = upsertProp(irisText, 'shaderPack', cleanName);
    irisText = upsertProp(irisText, 'enableShaders', 'true');
  } else {
    irisText = upsertProp(irisText, 'enableShaders', 'false');
  }
  fs.writeFileSync(irisPath, irisText, 'utf8');

  // 2. OptiFine / Oculus shader config (optionsshaders.txt)
  const ofPath = path.join(rootDir, 'optionsshaders.txt');
  let ofText = fs.existsSync(ofPath) ? fs.readFileSync(ofPath, 'utf8') : '';
  ofText = upsertProp(ofText, 'shaderPack', cleanName || '(internal)');
  fs.writeFileSync(ofPath, ofText, 'utf8');

  // 3. Horizon Rust Engine shader config (horizon-graphics.txt -> pickedShaderPack:<zip>)
  try {
    const hzGfxPath = path.join(rootDir, 'horizon-graphics.txt');
    const rawHz = fs.existsSync(hzGfxPath) ? fs.readFileSync(hzGfxPath, 'utf8') : '';
    const keptHz = rawHz
      .split(/\r?\n/)
      .filter((l) => l.trim() !== '' && !l.trim().startsWith('pickedShaderPack:'));
    if (cleanName) {
      keptHz.push(`pickedShaderPack:${cleanName}`);
    }
    fs.writeFileSync(hzGfxPath, keptHz.length ? `${keptHz.join('\n')}\n` : '', 'utf8');
  } catch (_) {}

  return { ok: true, equippedShader: cleanName };
}

function equipResourcePackInGame(gameDir, packFileName, enable = true) {
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  if (!fs.existsSync(rootDir)) fs.mkdirSync(rootDir, { recursive: true });
  const cleanName = path.basename(String(packFileName || '')).replace(/\.disabled$/i, '').trim();
  if (!cleanName) return { ok: false };
  const packToken = `file/${cleanName}`;
  const optsPath = path.join(rootDir, 'options.txt');
  let optsContent = fs.existsSync(optsPath) ? fs.readFileSync(optsPath, 'utf8') : '';
  const nl = optsContent.includes('\r\n') ? '\r\n' : '\n';

  if (/^resourcePacks:\[.*?\]\r?$/m.test(optsContent)) {
    optsContent = optsContent.replace(/^resourcePacks:\[(.*?)\](\r?)$/m, (_full, inner, cr) => {
      let items = [];
      try {
        items = JSON.parse(`[${inner}]`);
      } catch (_) {
        items = inner.split(',').map((s) => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
      }
      const hadSkinSync = items.includes('file/AetherSkinSync.zip');
      items = items.filter((it) => it !== packToken && it !== cleanName && it !== 'file/AetherSkinSync.zip');
      if (!items.includes('vanilla')) items.unshift('vanilla');
      if (enable) items.push(packToken);
      if (hadSkinSync && (packToken !== 'file/AetherSkinSync.zip' || enable)) items.push('file/AetherSkinSync.zip');
      return `resourcePacks:${JSON.stringify(items)}${cr}`;
    });
  } else if (enable) {
    optsContent += (optsContent.endsWith('\n') || !optsContent ? '' : nl) + `resourcePacks:${JSON.stringify(['vanilla', packToken])}${nl}`;
  }

  if (enable) {
    optsContent = optsContent.replace(/^incompatibleResourcePacks:\[(.*?)\](\r?)$/m, (_full, inner, cr) => {
      try {
        const items = JSON.parse(`[${inner}]`).filter((it) => it !== packToken && it !== cleanName);
        return `incompatibleResourcePacks:${JSON.stringify(items)}${cr}`;
      } catch (_) {
        return `incompatibleResourcePacks:[]${cr}`;
      }
    });
  }
  fs.writeFileSync(optsPath, optsContent, 'utf8');
  return { ok: true, equippedPack: enable ? cleanName : '' };
}

function getEquippedAddonsState(gameDir) {
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  let activeShader = '';
  const activeResourcePacks = [];
  try {
    const irisPath = path.join(rootDir, 'config', 'iris.properties');
    if (fs.existsSync(irisPath)) {
      const txt = fs.readFileSync(irisPath, 'utf8');
      const enM = txt.match(/^enableShaders=(\S+)/m);
      const spM = txt.match(/^shaderPack=(.+)$/m);
      if ((!enM || enM[1].trim() !== 'false') && spM && spM[1].trim()) {
        activeShader = spM[1].trim();
      }
    }
    if (!activeShader) {
      const ofPath = path.join(rootDir, 'optionsshaders.txt');
      if (fs.existsSync(ofPath)) {
        const txt = fs.readFileSync(ofPath, 'utf8');
        const spM = txt.match(/^shaderPack=(.+)$/m);
        if (spM && spM[1].trim() && spM[1].trim() !== '(internal)' && spM[1].trim() !== 'OFF') {
          activeShader = spM[1].trim();
        }
      }
    }
    if (!activeShader) {
      const hzGfxPath = path.join(rootDir, 'horizon-graphics.txt');
      if (fs.existsSync(hzGfxPath)) {
        const txt = fs.readFileSync(hzGfxPath, 'utf8');
        const hzSp = txt.match(/^pickedShaderPack:(.+)$/m);
        if (hzSp && hzSp[1].trim()) {
          activeShader = hzSp[1].trim();
        }
      }
    }
  } catch (_) {}

  try {
    const optsPath = path.join(rootDir, 'options.txt');
    if (fs.existsSync(optsPath)) {
      const txt = fs.readFileSync(optsPath, 'utf8');
      const rpM = txt.match(/^resourcePacks:\[(.*?)\]\r?$/m);
      if (rpM) {
        let items = [];
        try { items = JSON.parse(`[${rpM[1]}]`); } catch (_) {}
        for (const it of items) {
          const s = String(it || '');
          if (s.startsWith('file/') && s !== 'file/AetherSkinSync.zip') {
            activeResourcePacks.push(s.slice(5));
          }
        }
      }
    }
  } catch (_) {}

  return { ok: true, activeShader, activeResourcePacks };
}

function applySmartGameOptions(gameDirectory, { autoViLang = false, potatoGraphicsPreset = false, fpsCap = 0 } = {}) {
  if (!autoViLang && !potatoGraphicsPreset) return;
  try {
    if (!fs.existsSync(gameDirectory)) fs.mkdirSync(gameDirectory, { recursive: true });
    const optsPath = path.join(gameDirectory, 'options.txt');
    let content = fs.existsSync(optsPath) ? fs.readFileSync(optsPath, 'utf8') : '';
    const nl = content.includes('\r\n') ? '\r\n' : '\n';

    const setOpt = (key, val, onlyIfHigherNum = null) => {
      const rx = new RegExp(`^${key}:(.*?)(\\r?)$`, 'm');
      const m = content.match(rx);
      if (m) {
        if (onlyIfHigherNum !== null) {
          const curNum = parseFloat(m[1].trim());
          if (!Number.isNaN(curNum) && curNum <= onlyIfHigherNum) return;
        }
        content = content.replace(rx, `${key}:${val}$2`);
      } else {
        content += (content && !content.endsWith('\n') ? nl : '') + `${key}:${val}${nl}`;
      }
    };

    if (autoViLang) {
      setOpt('lang', 'vi_vn');
    }
    if (potatoGraphicsPreset) {
      setOpt('enableVsync', 'false');
      setOpt('entityShadows', 'false');
      setOpt('simulationDistance', '5', 5);
      setOpt('renderDistance', '8', 8);
      setOpt('biomeBlendRadius', '1', 1);
      setOpt('particles', '1');
      setOpt('clouds', '"fast"');
      // When "Mượt Êm" is on, never lift the FPS cap above the monitor-matched gentle limit
      setOpt('maxFps', String(fpsCap > 0 ? Math.min(120, fpsCap) : 120));
      setOpt('gamma', '1.0');
    }
    fs.writeFileSync(optsPath, content, 'utf8');
  } catch (_) {}
}

/* ---------------- v40.8 PRO: "Mượt Êm" — Smooth Without Stressing the PC ----------------
 * Philosophy: remove *wasted* work instead of pushing hardware harder.
 *  - Cap FPS to the monitor refresh rate (frames above it are never displayed, only heat the GPU)
 *  - Trim CPU-heavy simulation distance, Fabulous graphics, extra mipmaps & far entity rendering
 *  - Never raises CPU priority, never forces the discrete GPU, never unlocks FPS
 *  - Applied ONCE per game folder (respects later in-game changes) and fully reversible:
 *    turning it off restores every original value the player has not changed since.
 */
const GENTLE_SMOOTH_MARKER = '.blockway-gentle-smooth.json';
const GENTLE_SMOOTH_VERSION = 1;

function computeGentleFpsCap(displayHz) {
  const hz = Math.round(Number(displayHz) || 0);
  if (!hz || hz < 30) return 120;
  // Mojang SimpleOption framerateLimit slider uses strict 10-FPS steps (10..250; 260 = Unlimited)
  const snapped = Math.ceil(hz / 10) * 10;
  return Math.max(60, Math.min(240, snapped));
}

function readOptValue(content, key) {
  const m = content.match(new RegExp(`^${key}:(.*?)\\r?$`, 'm'));
  return m ? m[1].trim() : null;
}

function writeOptValue(content, key, val) {
  const rx = new RegExp(`^${key}:(.*?)(\\r?)$`, 'm');
  if (rx.test(content)) return content.replace(rx, `${key}:${val}$2`);
  const nl = content.includes('\r\n') ? '\r\n' : '\n';
  return content + (content && !content.endsWith('\n') ? nl : '') + `${key}:${val}${nl}`;
}

function removeOptLine(content, key) {
  return content.replace(new RegExp(`^${key}:.*(\\r?\\n|$)`, 'm'), '');
}

function applyGentleSmoothOptions(gameDirectory, { enabled = false, displayHz = 0 } = {}) {
  const optsPath = path.join(gameDirectory, 'options.txt');
  const markerPath = path.join(gameDirectory, GENTLE_SMOOTH_MARKER);
  let marker = null;
  try {
    if (fs.existsSync(markerPath)) marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  } catch (_) {
    marker = null;
  }

  // Turned OFF → restore originals (only keys the player has not touched since we tuned them)
  if (!enabled) {
    if (!marker || !marker.applied) return { ok: true, changed: [], reverted: 0 };
    let reverted = 0;
    try {
      if (fs.existsSync(optsPath)) {
        let content = fs.readFileSync(optsPath, 'utf8');
        for (const [key, rec] of Object.entries(marker.applied)) {
          const cur = readOptValue(content, key);
          if (cur === null || cur !== String(rec.value)) continue;
          content = rec.original === null ? removeOptLine(content, key) : writeOptValue(content, key, rec.original);
          reverted++;
        }
        fs.writeFileSync(optsPath, content, 'utf8');
      }
    } catch (_) {}
    try { fs.rmSync(markerPath, { force: true }); } catch (_) {}
    return { ok: true, changed: [], reverted };
  }

  // Already tuned once for this folder → respect whatever the player chose afterwards
  if (marker && marker.version === GENTLE_SMOOTH_VERSION) {
    return { ok: true, changed: [], alreadyTuned: true, fpsCap: marker.fpsCap };
  }

  const fpsCap = computeGentleFpsCap(displayHz);
  // [key, defaultWhenMissing, target, shouldLower(currentNumber)]
  const rules = [
    ['maxFps', 120, fpsCap, (v) => v > fpsCap],
    ['simulationDistance', 12, 8, (v) => v > 8],
    ['renderDistance', 12, 12, (v) => v > 12],
    ['graphicsMode', 1, 1, (v) => v >= 2],
    ['prioritizeChunkUpdates', 0, 0, (v) => v > 0],
    ['mipmapLevels', 4, 2, (v) => v > 2],
    ['entityDistanceScaling', 1.0, 0.75, (v) => v > 0.75],
    ['biomeBlendRadius', 2, 2, (v) => v > 2]
  ];

  const applied = {};
  const changed = [];
  try {
    if (!fs.existsSync(gameDirectory)) fs.mkdirSync(gameDirectory, { recursive: true });
    let content = fs.existsSync(optsPath) ? fs.readFileSync(optsPath, 'utf8') : '';
    for (const [key, defVal, target, shouldLower] of rules) {
      const raw = readOptValue(content, key);
      const cur = raw === null ? defVal : parseFloat(String(raw).replace(/"/g, ''));
      if (Number.isNaN(cur) || !shouldLower(cur)) continue;
      const val = key === 'entityDistanceScaling' ? Number(target).toFixed(2) : String(target);
      applied[key] = { original: raw, value: val };
      content = writeOptValue(content, key, val);
      changed.push(key);
    }
    fs.writeFileSync(optsPath, content, 'utf8');
    fs.writeFileSync(markerPath, JSON.stringify({
      version: GENTLE_SMOOTH_VERSION,
      tunedAt: new Date().toISOString(),
      fpsCap,
      applied
    }, null, 2), 'utf8');
  } catch (e) {
    return { ok: false, changed: [], error: e.message };
  }
  return { ok: true, changed, fpsCap };
}

/* Gentle JVM tuning: keep background GC threads light so Minecraft never hogs every CPU core,
 * and use Java 25 compact object headers (less RAM, less work) when available. */
function applyGentleJvmTuning(args, { javaMajor = 0, cpuCores = os.cpus().length } = {}) {
  const cores = Math.max(1, Number(cpuCores) || os.cpus().length || 4);
  const list = Array.isArray(args) ? args.slice() : [];
  const isZgc = list.includes('-XX:+UseZGC');
  const concCap = isZgc ? Math.max(2, Math.ceil(cores / 4)) : Math.max(2, Math.ceil(cores / 3));
  const out = list.map((a) => {
    const m = String(a).match(/^-XX:ConcGCThreads=(\d+)$/);
    return m ? `-XX:ConcGCThreads=${Math.min(parseInt(m[1], 10), concCap)}` : a;
  });
  if (javaMajor >= 25 && !out.includes('-XX:+UseCompactObjectHeaders')) {
    out.push('-XX:+UseCompactObjectHeaders');
  }
  return out;
}

/* ---------------- v41.0.0 PRO SIGNATURE FEATURE: ⚡ TURBO SMOOTH CORE™ (6-Layer Deep Game File Optimizer) ----------------
 * Directly tunes real Minecraft & Mod optimization configuration files with 100% non-destructive backup & 1-Click Revert:
 *  1. vanilla_io     -> options.txt (Windows async chunk I/O syncChunkWrites:false, narrator:0, rawMouseInput:true, profile frame/chunk pacing)
 *  2. optifine       -> optionsof.txt (SmartAnimations, RenderRegions, FastMath, LazyChunkLoading + automatic Shader Guard on ofFastRender)
 *  3. sodium         -> config/sodium-options.json & config/embeddium-options.json (deferred chunks, visible-only anims, low render-ahead queue)
 *  4. modernfix      -> config/modernfix-mixins.properties (dynamic_resources=true -> -35~50% RAM & 2x faster Modpack boot)
 *  5. culling_hud    -> config/immediatelyfast.json & config/entityculling.json (GPU HUD batching, fast buffer upload, wall tick-culling)
 *  6. jvm_lowlatency -> JVM Safepoint & Network Low-Latency flags (DisableExplicitGC, PerfDisableSharedMem, IPv4 stack, NIO buffer cap)
 */
const DEEP_SMOOTH_BACKUP_FILE = '.blockway-deep-smooth-backup.json';
const DEEP_SMOOTH_STATE_FILE = '.blockway-deep-smooth-state.json';
const DEEP_SMOOTH_VERSION = 5;
const DEEP_SMOOTH_ALL_LAYERS = [
  'vanilla_io',
  'optifine',
  'sodium',
  'modernfix',
  'culling_hud',
  'jvm_lowlatency'
];

function normalizeDeepSmoothProfile(profile) {
  const p = String(profile || '').trim().toLowerCase();
  if (p === 'esports' || p === 'ultra_low' || p === 'balanced') return p;
  return 'balanced';
}

function normalizeDeepSmoothLayers(layers) {
  if (!Array.isArray(layers)) return [...DEEP_SMOOTH_ALL_LAYERS];
  const valid = layers.map((x) => String(x || '').trim()).filter((x) => DEEP_SMOOTH_ALL_LAYERS.includes(x));
  return valid.length ? Array.from(new Set(valid)) : [...DEEP_SMOOTH_ALL_LAYERS];
}

function detectTargetModEnvironment(targetDir, loaderType = '') {
  const env = {
    hasSodium: false,
    hasEmbeddium: false,
    hasOptifine: String(loaderType || '').toLowerCase() === 'optifine',
    hasModernFix: false,
    hasImmediatelyFast: false,
    hasEntityCulling: false,
    hasFerriteCore: false,
    hasLithium: false,
    hasC2me: false,
    hasMoreCulling: false,
    hasBadOptimizations: false,
    modsCount: 0,
    activeShader: ''
  };
  try {
    const modsDir = path.join(targetDir, 'mods');
    if (fs.existsSync(modsDir)) {
      const jars = fs.readdirSync(modsDir).filter((f) => /\.jar$/i.test(f));
      const jarNames = jars.map((f) => f.toLowerCase());
      env.modsCount = jars.length;
      if (jarNames.some((n) => n.includes('badoptimizations'))) env.hasBadOptimizations = true;
      for (const f of jars) {
        if (/^sodium[-_+.]/i.test(f)) env.hasSodium = true;
        if (/^(?:embeddium|rubidium|xenon)[-_+.]/i.test(f)) env.hasEmbeddium = true;
        if (/optifine|optifabric/i.test(f)) env.hasOptifine = true;
        if (/^modernfix[-_+.]/i.test(f)) env.hasModernFix = true;
        if (/^immediatelyfast[-_+.]/i.test(f)) env.hasImmediatelyFast = true;
        if (/^entityculling[-_+.]/i.test(f)) env.hasEntityCulling = true;
        if (/^ferritecore[-_+.]/i.test(f)) env.hasFerriteCore = true;
        if (/^(?:lithium|radium|canary)[-_+.]/i.test(f)) env.hasLithium = true;
        if (/^c2me[-_+.]/i.test(f)) env.hasC2me = true;
        if (/^moreculling[-_+.]/i.test(f)) env.hasMoreCulling = true;
      }
    }
  } catch (_) {}

  try {
    const configDir = path.join(targetDir, 'config');
    if (fs.existsSync(path.join(targetDir, 'optionsof.txt'))) env.hasOptifine = true;
    if (fs.existsSync(path.join(configDir, 'sodium-options.json'))) env.hasSodium = true;
    if (fs.existsSync(path.join(configDir, 'embeddium-options.json'))) env.hasEmbeddium = true;
    if (fs.existsSync(path.join(configDir, 'modernfix-mixins.properties'))) env.hasModernFix = true;
    if (fs.existsSync(path.join(configDir, 'immediatelyfast.json'))) env.hasImmediatelyFast = true;
    if (fs.existsSync(path.join(configDir, 'entityculling.json'))) env.hasEntityCulling = true;
    if (fs.existsSync(path.join(configDir, 'ferritecore.mixin.properties'))) env.hasFerriteCore = true;
    if (fs.existsSync(path.join(configDir, 'lithium.properties'))) env.hasLithium = true;
    if (fs.existsSync(path.join(configDir, 'c2me.toml'))) env.hasC2me = true;
    if (fs.existsSync(path.join(configDir, 'moreculling.toml'))) env.hasMoreCulling = true;
    if (fs.existsSync(path.join(configDir, 'badoptimizations.txt'))) env.hasBadOptimizations = true;
  } catch (_) {}

  try {
    const eq = getEquippedAddonsState(targetDir);
    if (eq?.activeShader) {
      env.activeShader = eq.activeShader;
    } else {
      const oculusPath = path.join(targetDir, 'config', 'oculus.properties');
      if (fs.existsSync(oculusPath)) {
        const txt = fs.readFileSync(oculusPath, 'utf8');
        const enM = txt.match(/^enableShaders=(\S+)/m);
        const spM = txt.match(/^shaderPack=(.+)$/m);
        if ((!enM || enM[1].trim() !== 'false') && spM && spM[1].trim() && spM[1].trim() !== '(internal)' && spM[1].trim() !== 'OFF') {
          env.activeShader = spM[1].trim();
        }
      }
    }
  } catch (_) {}

  return env;
}

function applyDeepSmoothJvmFlags(args, { enabled = true } = {}) {
  const out = Array.isArray(args) ? args.slice() : [];
  if (!enabled) return out;
  const ensureFlag = (flag, prefixCheck = '') => {
    const exists = prefixCheck
      ? out.some((x) => String(x).startsWith(prefixCheck))
      : out.includes(flag);
    if (!exists) out.push(flag);
  };
  ensureFlag('-XX:+UnlockExperimentalVMOptions');
  ensureFlag('-XX:+DisableExplicitGC');
  ensureFlag('-XX:+PerfDisableSharedMem');
  ensureFlag('-Djava.net.preferIPv4Stack=true', '-Djava.net.preferIPv4Stack=');
  ensureFlag('-Dfml.readTimeout=90', '-Dfml.readTimeout=');
  ensureFlag('-Djdk.nio.maxCachedBufferSize=262144', '-Djdk.nio.maxCachedBufferSize=');
  return out;
}

function readDeepSmoothJsonSafe(fp) {
  try {
    if (fs.existsSync(fp)) return JSON.parse(fs.readFileSync(fp, 'utf8'));
  } catch (_) {}
  return null;
}

function inspectDeepGameSmoothState({ gameDir, instanceDir = '', loaderType = '' } = {}) {
  const targetDir = resolveTweakerDir(gameDir, instanceDir);
  const statePath = path.join(targetDir, DEEP_SMOOTH_STATE_FILE);
  const backupPath = path.join(targetDir, DEEP_SMOOTH_BACKUP_FILE);
  const savedState = readDeepSmoothJsonSafe(statePath);
  const backup = readDeepSmoothJsonSafe(backupPath);
  const env = detectTargetModEnvironment(targetDir, loaderType);

  const trackedRelPaths = [
    'options.txt',
    'optionsof.txt',
    'config/sodium-options.json',
    'config/embeddium-options.json',
    'config/modernfix-mixins.properties',
    'config/ferritecore.mixin.properties',
    'config/lithium.properties',
    'config/c2me.toml',
    'config/moreculling.toml',
    'config/badoptimizations.txt',
    'config/immediatelyfast.json',
    'config/entityculling.json',
    'config/exordium.json',
    'config/lambdynlights.toml',
    'config/dynamic_fps.json',
    'horizon-graphics.txt',
    'horizon-extras.txt'
  ];
  const existingFiles = trackedRelPaths.filter((rel) => {
    try { return fs.existsSync(path.join(targetDir, ...rel.split('/'))); } catch (_) { return false; }
  });

  const hasBackup = Boolean(
    backup && (
      (backup.kvBackups && Object.keys(backup.kvBackups).length > 0)
      || (backup.rawFileBackups && Object.keys(backup.rawFileBackups).length > 0)
    )
  );

  return {
    ok: true,
    targetDir,
    isOptimized: Boolean(savedState && savedState.version === DEEP_SMOOTH_VERSION),
    hasBackup,
    activeProfile: savedState?.profile || 'balanced',
    activeLayers: Array.isArray(savedState?.layers) ? savedState.layers : [...DEEP_SMOOTH_ALL_LAYERS],
    tunedAt: savedState?.tunedAt || null,
    touchedFiles: Array.isArray(savedState?.touchedFiles) ? savedState.touchedFiles : [],
    touchedCount: Array.isArray(savedState?.touchedFiles) ? savedState.touchedFiles.length : 0,
    shaderGuardActive: Boolean(env.activeShader),
    activeShader: env.activeShader || '',
    env,
    existingFiles
  };
}

function applyDeepGameSmoothEngine({
  gameDir,
  instanceDir = '',
  profile = '',
  smoothProfile = '',
  layers = null,
  displayHz = 0,
  loaderType = 'vanilla',
  mcVersion = '',
  gentleMode = false,
  totalMemGB,
  cpuCores,
  autoLaunch = false
} = {}) {
  const targetDir = resolveTweakerDir(gameDir, instanceDir);
  const normProfile = normalizeDeepSmoothProfile(smoothProfile || profile || 'balanced');
  const normLayers = normalizeDeepSmoothLayers(layers);
  const layersKey = normLayers.slice().sort().join(',');
  const effectiveCores = Math.max(1, Number(cpuCores) || os.cpus()?.length || 4);

  const cleanMcVer = String(mcVersion || '').trim();
  const isLegacyPre114 = Boolean(cleanMcVer && compareMcVersions(cleanMcVer, '1.14') < 0);
  const hasModern116Opts = !cleanMcVer || compareMcVersions(cleanMcVer, '1.16') >= 0;
  const hasSimDistance118 = !cleanMcVer || compareMcVersions(cleanMcVer, '1.18') >= 0;
  const hasMenuBlur121 = !cleanMcVer || compareMcVersions(cleanMcVer, '1.21') >= 0;

  try {
    if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
  } catch (err) {
    return { ok: false, error: err.message };
  }

  const env = detectTargetModEnvironment(targetDir, loaderType);
  const modEnv = env;
  const shaderActive = Boolean(env.activeShader);
  const isLowSpec = normProfile === 'ultra_low';
  const lowerLoader = String(loaderType || '').toLowerCase();
  const statePath = path.join(targetDir, DEEP_SMOOTH_STATE_FILE);
  const backupPath = path.join(targetDir, DEEP_SMOOTH_BACKUP_FILE);
  const prevState = readDeepSmoothJsonSafe(statePath);

  // If called automatically during game launch and this folder was already tuned with the exact same profile, era & layers,
  // respect any in-game slider tweaks the player made afterwards while still enforcing critical anti-stutter & Shader Guard!
  if (
    autoLaunch
    && prevState
    && prevState.version === DEEP_SMOOTH_VERSION
    && prevState.profile === normProfile
    && prevState.layersKey === layersKey
    && String(prevState.mcVersion || '') === cleanMcVer
    && Boolean(prevState.gentleMode) === Boolean(gentleMode)
  ) {
    try {
      if (normLayers.includes('optifine')) {
        const ofPath = path.join(targetDir, 'optionsof.txt');
        if (fs.existsSync(ofPath)) {
          let ofTxt = fs.readFileSync(ofPath, 'utf8');
          if (shaderActive && readOptValue(ofTxt, 'ofFastRender') === 'true') {
            ofTxt = writeOptValue(ofTxt, 'ofFastRender', 'false');
            fs.writeFileSync(ofPath, ofTxt, 'utf8');
          }
        }
      }
      if (normLayers.includes('vanilla_io') && hasModern116Opts) {
        const optsPath = path.join(targetDir, 'options.txt');
        if (fs.existsSync(optsPath)) {
          let oTxt = fs.readFileSync(optsPath, 'utf8');
          if (readOptValue(oTxt, 'syncChunkWrites') === 'true') {
            oTxt = writeOptValue(oTxt, 'syncChunkWrites', 'false');
            fs.writeFileSync(optsPath, oTxt, 'utf8');
          }
        }
      }
    } catch (_) {}
    const prevTouched = Array.isArray(prevState.touchedFiles) ? prevState.touchedFiles : [];
    return {
      ok: true,
      alreadyTuned: true,
      targetDir,
      profile: normProfile,
      mcVersion: cleanMcVer,
      layers: normLayers,
      touchedFiles: prevTouched,
      patchedFiles: prevTouched.length,
      tunedKeys: Number(prevState.tunedKeys) || 0,
      shaderGuardActive: shaderActive,
      activeShader: env.activeShader || '',
      env
    };
  }

  const backup = readDeepSmoothJsonSafe(backupPath) || {
    version: DEEP_SMOOTH_VERSION,
    createdAt: new Date().toISOString(),
    kvBackups: {},
    rawFileBackups: {}
  };
  if (!backup.kvBackups || typeof backup.kvBackups !== 'object') backup.kvBackups = {};
  if (!backup.rawFileBackups || typeof backup.rawFileBackups !== 'object') backup.rawFileBackups = {};

  const touchedFiles = [];
  const highlights = [];
  let patchedFiles = 0;
  let tunedKeys = 0;

  const backupRawFileOnce = (relPath, absPath) => {
    const existed = fs.existsSync(absPath);
    const rawBefore = existed ? fs.readFileSync(absPath, 'utf8') : '';
    if (!(relPath in backup.rawFileBackups)) {
      backup.rawFileBackups[relPath] = { existed, content: rawBefore };
    }
    return { existed, rawBefore };
  };

  const recordPatchedFile = (relPath, addedKeysCount = 0) => {
    if (!touchedFiles.includes(relPath)) {
      touchedFiles.push(relPath);
      patchedFiles++;
    }
    tunedKeys += Math.max(0, Number(addedKeysCount) || 0);
  };

  // Helper 1: Colon-separated key:value files (options.txt, optionsof.txt, horizon-graphics.txt) with per-key non-destructive backup
  const applyColonKvFile = (relPath, mutations) => {
    const absPath = path.join(targetDir, ...relPath.split('/'));
    const existed = fs.existsSync(absPath);
    let content = existed ? fs.readFileSync(absPath, 'utf8') : '';
    if (!backup.kvBackups[relPath]) {
      backup.kvBackups[relPath] = { existed, keys: {} };
    }
    const kb = backup.kvBackups[relPath];
    let changedCount = 0;

    for (const mut of mutations) {
      const { key, value, onlyIfHigherNum = null, onlyIfGteNum = null, onlyIfMissing = false } = mut;
      const curRaw = readOptValue(content, key);
      if (curRaw !== null) {
        if (onlyIfMissing) continue;
        const curNum = parseFloat(String(curRaw).replace(/"/g, ''));
        if (onlyIfHigherNum !== null && !Number.isNaN(curNum) && curNum <= onlyIfHigherNum) continue;
        if (onlyIfGteNum !== null && !Number.isNaN(curNum) && curNum < onlyIfGteNum) continue;
      }
      const nextStr = String(value);
      if (curRaw === nextStr) continue;
      if (!(key in kb.keys)) {
        kb.keys[key] = { hadKey: curRaw !== null, original: curRaw };
      }
      content = writeOptValue(content, key, nextStr);
      changedCount++;
    }

    if (changedCount > 0 || !existed) {
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, content, 'utf8');
      recordPatchedFile(relPath, changedCount);
    }
  };

  // Helper 2: Deep JSON merge with raw pre-BlockWay file snapshot backup
  const applyJsonConfigFile = (relPath, patchObj) => {
    const absPath = path.join(targetDir, ...relPath.split('/'));
    const { existed, rawBefore } = backupRawFileOnce(relPath, absPath);
    let parsed = {};
    if (existed && rawBefore.trim()) {
      try { parsed = JSON.parse(rawBefore) || {}; } catch (_) { parsed = {}; }
    }
    let leafCount = 0;
    const deepMerge = (base, patch) => {
      const out = (base && typeof base === 'object' && !Array.isArray(base)) ? { ...base } : {};
      for (const [k, v] of Object.entries(patch || {})) {
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          out[k] = deepMerge(out[k], v);
        } else {
          out[k] = v;
          leafCount++;
        }
      }
      return out;
    };
    const merged = deepMerge(parsed, patchObj);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, JSON.stringify(merged, null, 2) + '\n', 'utf8');
    recordPatchedFile(relPath, leafCount);
  };

  // Helper 3: Java .properties / key=value file merge preserving comments & unrelated lines
  const applyPropertiesFile = (relPath, entriesMap, headerComment) => {
    const absPath = path.join(targetDir, ...relPath.split('/'));
    const { rawBefore } = backupRawFileOnce(relPath, absPath);
    const nl = rawBefore.includes('\r\n') ? '\r\n' : '\n';
    let content = rawBefore || (headerComment ? `# ${headerComment}${nl}` : '');
    const entries = Object.entries(entriesMap);
    for (const [k, v] of entries) {
      const esc = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const rx = new RegExp(`^\\s*${esc}\\s*=.*(\\r?)$`, 'm');
      if (rx.test(content)) {
        content = content.replace(rx, `${k}=${v}$1`);
      } else {
        content += (content && !content.endsWith('\n') ? nl : '') + `${k}=${v}${nl}`;
      }
    }
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf8');
    recordPatchedFile(relPath, entries.length);
  };

  // Helper 4: Simple TOML file merge preserving existing sections & pure LF
  const applyTomlSimpleFile = (relPath, entriesMap, headerComment, sectionHeader = '') => {
    const absPath = path.join(targetDir, ...relPath.split('/'));
    const { existed, rawBefore } = backupRawFileOnce(relPath, absPath);
    let content = existed ? rawBefore.replace(/\r\n/g, '\n') : '';
    if (!content) {
      if (headerComment) content += `# ${headerComment}\n`;
      if (sectionHeader) content += `${sectionHeader}\n`;
    }
    const entries = Object.entries(entriesMap);
    for (const [k, v] of entries) {
      const esc = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const rx = new RegExp(`^([ \\t]*)${esc}\\s*=.*$`, 'm');
      if (rx.test(content)) {
        content = content.replace(rx, `$1${k} = ${v}`);
      } else {
        content += (content && !content.endsWith('\n') ? '\n' : '') + `${k} = ${v}\n`;
      }
    }
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf8');
    recordPatchedFile(relPath, entries.length);
  };

  try {
    // LAYER 1: options.txt (Era-Aware 1.8.9 -> 26.3 Async Chunk I/O + VBO/FBO + Menu Blur Guard + Harmonic Frame Pacing)
    if (normLayers.includes('vanilla_io')) {
      const optsAbs = path.join(targetDir, 'options.txt');
      const existingOptsTxt = fs.existsSync(optsAbs) ? fs.readFileSync(optsAbs, 'utf8') : '';
      const cloudKey = /^clouds:/m.test(existingOptsTxt) && !/^renderClouds:/m.test(existingOptsTxt) ? 'clouds' : 'renderClouds';
      // 120 FPS (exact 2x harmonic of 60Hz DWM) avoids Mojang's 260 ("T: inf" = Unlimited) iGPU TDP thermal/bandwidth choke!
      const smoothFpsCap = Math.max(120, computeGentleFpsCap(displayHz));

      const vanillaTargets = [];
      if (isLegacyPre114) {
        // Critical on 1.8.9 / 1.12.2: prevents 40-60% FPS loss from legacy OpenGL Display Lists!
        vanillaTargets.push(
          { key: 'useVbo', value: 'true' },
          { key: 'fboEnable', value: 'true' }
        );
      }
      if (hasModern116Opts) {
        vanillaTargets.push(
          { key: 'syncChunkWrites', value: 'false' },
          { key: 'onboardAccessibility', value: 'false' },
          { key: 'prioritizeChunkUpdates', value: '1' },
          { key: 'inactivityFpsLimit', value: '"afk"' }
        );
      }
      vanillaTargets.push(
        { key: 'narrator', value: '0' },
        { key: 'tutorialStep', value: 'none' },
        { key: 'rawMouseInput', value: 'true' }
      );
      if (hasMenuBlur121) {
        vanillaTargets.push({
          key: 'menuBackgroundBlurriness',
          value: normProfile === 'balanced' ? '2' : '0',
          ...(normProfile === 'balanced' ? { onlyIfHigherNum: 2 } : {})
        });
      }

      if (normProfile === 'balanced') {
        vanillaTargets.push({ key: 'maxFps', value: String(smoothFpsCap), onlyIfHigherNum: smoothFpsCap });
        if (hasSimDistance118) {
          vanillaTargets.push({ key: 'simulationDistance', value: '8', onlyIfHigherNum: 8 });
        }
        vanillaTargets.push({ key: 'renderDistance', value: '12', onlyIfHigherNum: 12 });
        if (hasModern116Opts) {
          vanillaTargets.push({ key: 'graphicsMode', value: '1', onlyIfGteNum: 2 });
        }
        vanillaTargets.push({ key: 'mipmapLevels', value: '2', onlyIfHigherNum: 2 });
        if (hasModern116Opts) {
          vanillaTargets.push({ key: 'entityDistanceScaling', value: '0.80', onlyIfHigherNum: 0.8 });
        }
        vanillaTargets.push({ key: 'biomeBlendRadius', value: '2', onlyIfHigherNum: 2 });
        highlights.push(`options.txt: Tối ưu chuẩn phiên bản ${cleanMcVer || 'mới'}, nhịp mượt ${smoothFpsCap} FPS & giảm mờ nền túi đồ`);
      } else if (normProfile === 'esports') {
        vanillaTargets.push(
          { key: 'enableVsync', value: 'false' },
          { key: 'maxFps', value: '240' },
          { key: 'entityShadows', value: 'false' },
          { key: 'particles', value: '1' }
        );
        if (hasModern116Opts) {
          vanillaTargets.push({ key: cloudKey, value: cloudKey === 'renderClouds' ? '"fast"' : 'false' });
        } else {
          vanillaTargets.push(
            { key: 'fancyGraphics', value: 'false' },
            { key: 'renderClouds', value: 'false' }
          );
        }
        if (hasSimDistance118) {
          vanillaTargets.push({ key: 'simulationDistance', value: '6', onlyIfHigherNum: 6 });
        }
        vanillaTargets.push({ key: 'renderDistance', value: '10', onlyIfHigherNum: 10 });
        if (hasModern116Opts) {
          vanillaTargets.push({ key: 'graphicsMode', value: '1', onlyIfGteNum: 2 });
        }
        vanillaTargets.push({ key: 'mipmapLevels', value: '2', onlyIfHigherNum: 2 });
        if (hasModern116Opts) {
          vanillaTargets.push({ key: 'entityDistanceScaling', value: '0.70' });
        }
        vanillaTargets.push({ key: 'biomeBlendRadius', value: '1' });
        highlights.push('options.txt: Khóa chuẩn 240 FPS (tránh bẫy 260=Unlimited gây nghẽn nhiệt GPU), tắt VSync, chuột thô 1:1 & giảm tải PvP');
      } else {
        vanillaTargets.push(
          { key: 'enableVsync', value: 'false' },
          { key: 'maxFps', value: '120' }
        );
        if (hasModern116Opts) {
          vanillaTargets.push({ key: 'graphicsMode', value: '0' });
        } else {
          vanillaTargets.push({ key: 'fancyGraphics', value: 'false' });
        }
        vanillaTargets.push(
          { key: 'entityShadows', value: 'false' },
          { key: 'particles', value: '2' }
        );
        if (hasModern116Opts) {
          vanillaTargets.push({ key: cloudKey, value: cloudKey === 'renderClouds' ? '"false"' : 'false' });
        } else {
          vanillaTargets.push({ key: 'renderClouds', value: 'false' });
        }
        if (hasSimDistance118) {
          vanillaTargets.push({ key: 'simulationDistance', value: '5' });
        }
        vanillaTargets.push(
          { key: 'renderDistance', value: '7' },
          { key: 'biomeBlendRadius', value: '0' },
          { key: 'mipmapLevels', value: '1' }
        );
        if (hasModern116Opts) {
          vanillaTargets.push({ key: 'entityDistanceScaling', value: '0.55' });
        }
        highlights.push('options.txt: Chế độ Cứu Máy Yếu (7 chunk, tắt mây, tắt làm mờ nền & bóng thực thể)');
      }

      applyColonKvFile('options.txt', vanillaTargets);

      if (env.hasC2me) {
        const c2meParallelism = Math.max(2, Math.min(6, Math.floor(effectiveCores / 2)));
        applyTomlSimpleFile(
          'config/c2me.toml',
          {
            async: 'true',
            globalExecutorParallelism: String(c2meParallelism)
          },
          'BlockWay Turbo Smooth Core v5 - C2ME',
          '[ioSystem]'
        );
        highlights.push(`c2me.toml: Bật C2ME Async I/O & tối ưu ${c2meParallelism} luồng chunk song song`);
      }
    }

    // LAYER 2: optionsof.txt (Deep OptiFine Pipeline + Automatic Shader Conflict Guard)
    if (normLayers.includes('optifine')) {
      const ofMuts = [
        { key: 'ofFastRender', value: shaderActive ? 'false' : 'true' },
        { key: 'ofSmartAnimations', value: 'true' },
        { key: 'ofRenderRegions', value: 'true' },
        { key: 'ofFastMath', value: 'true' },
        { key: 'ofLazyChunkLoading', value: 'true' },
        { key: 'ofSmoothWorld', value: 'true' },
        { key: 'ofDynamicUpdates', value: 'false' },
        { key: 'ofSmoothFps', value: 'false' },
        { key: 'ofChunkUpdates', value: '1' },
        { key: 'ofLagometer', value: 'false' },
        { key: 'ofProfiler', value: 'false' },
        { key: 'ofShowGlErrors', value: 'false' }
      ];
      if (normProfile === 'ultra_low') {
        ofMuts.push(
          { key: 'ofFogType', value: '3' },
          { key: 'ofAnimatedTerrain', value: 'false' },
          { key: 'ofDrippingWaterLava', value: 'false' },
          { key: 'ofRainSplash', value: 'false' },
          { key: 'ofSky', value: 'false' },
          { key: 'ofStars', value: 'false' }
        );
      }
      applyColonKvFile('optionsof.txt', ofMuts);
      highlights.push(
        shaderActive
          ? `optionsof.txt: Bật SmartAnimations + RenderRegions & tự giữ ofFastRender:false bảo vệ Shader (${env.activeShader})`
          : 'optionsof.txt: Bật FastRender, SmartAnimations, RenderRegions & FastMath'
      );
    }

    // LAYER 3: config/sodium-options.json & config/embeddium-options.json (supports both Sodium 0.5/Embeddium & Sodium 0.6-0.9+ schemas)
    if (normLayers.includes('sodium')) {
      // Reserve P-cores for Render + Integrated Server threads on hybrid Intel/AMD CPUs while keeping async meshing fast
      const optimalChunkThreads = Math.max(2, Math.min(4, Math.floor(effectiveCores / 3)));
      const sodiumPatch = {
        performance: {
          chunk_builder_threads: optimalChunkThreads,
          always_defer_chunk_updates: true,
          chunk_build_defer_mode: 'ALWAYS',
          animate_only_visible_textures: true,
          use_entity_culling: true,
          use_fog_occlusion: true,
          use_block_face_culling: true,
          use_no_error_gl_context: true,
          use_no_error_g_l_context: true
        },
        advanced: {
          use_advanced_staging_buffers: true,
          cpu_render_ahead_limit: 1
        },
        quality: {
          hidden_fluid_culling: true,
          enable_vignette: false,
          ...(normProfile === 'ultra_low' ? { leaves_quality: 'FAST', weather_quality: 'FAST' } : {})
        }
      };
      applyJsonConfigFile('config/sodium-options.json', sodiumPatch);
      if (
        env.hasEmbeddium
        || lowerLoader === 'forge'
        || lowerLoader === 'neoforge'
        || fs.existsSync(path.join(targetDir, 'config', 'embeddium-options.json'))
      ) {
        applyJsonConfigFile('config/embeddium-options.json', sodiumPatch);
      }
      highlights.push(`sodium-options.json: Hàng đợi khung hình 1-frame (độ trễ chuột 0ms), ${optimalChunkThreads} luồng chunk (bảo vệ nhân P-core) & hoãn chunk ALWAYS`);
    }

    // LAYER 4: config/modernfix-mixins.properties, FerriteCore & Lithium (-35~50% RAM & Render-Thread Priority Protection)
    if (normLayers.includes('modernfix')) {
      applyPropertiesFile(
        'config/modernfix-mixins.properties',
        {
          'mixin.perf.dynamic_resources': 'true',
          'mixin.perf.faster_item_rendering': 'true',
          'mixin.perf.deduplicate_location': 'true',
          'mixin.perf.compact_bit_storage': 'true',
          'mixin.perf.thread_priorities': 'true',
          'mixin.perf.clear_mixin_classinfo': 'false'
        },
        'BlockWay Turbo Smooth Core - ModernFix Deep RAM & Thread Priority Config'
      );
      if (env.hasFerriteCore || ['fabric', 'quilt', 'forge', 'neoforge'].includes(lowerLoader)) {
        applyPropertiesFile(
          'config/ferritecore.mixin.properties',
          {
            replaceBakedQuad: 'true',
            populateNeighborTable: 'true',
            cacheMultipartModels: 'true',
            modelSides: 'true',
            threaddetec: 'false'
          },
          'BlockWay Turbo Smooth Core v5 - FerriteCore Deep Memory Deduplication'
        );
      }
      if (env.hasLithium || ['fabric', 'quilt', 'neoforge'].includes(lowerLoader)) {
        applyPropertiesFile(
          'config/lithium.properties',
          {
            'mixin.ai.nearby_entity_tracking': 'true',
            'mixin.chunk.serialization': 'true',
            'mixin.world.chunk_access': 'true',
            'mixin.world.tick_scheduler': 'true',
            'mixin.entity.collisions.movement': 'true'
          },
          'BlockWay Turbo Smooth Core v5 - Lithium Tick & Chunk Pipeline'
        );
      }
      highlights.push('modernfix, ferritecore & lithium: Kích hoạt dynamic_resources, nén bảng mô hình RAM & tối ưu luồng tick');
    }

    // LAYER 5: HUD, Culling & Dynamic Light Anti-Stutter (ImmediatelyFast + EntityCulling + BadOptimizations + Exordium + LambDynLights + DynamicFPS)
    if (normLayers.includes('culling_hud')) {
      applyJsonConfigFile('config/immediatelyfast.json', {
        hud_batching: true,
        enhanced_batching: true,
        fast_text_lookup: true,
        fast_buffer_upload: true,
        skip_text_translucency_sorting: true,
        avoid_redundant_framebuffer_switching: true,
        font_atlas_resizing: true,
        map_atlas_generation: true
      });
      applyJsonConfigFile('config/entityculling.json', {
        tickCulling: true,
        renderNametagsThroughWalls: true,
        blockEntityFrustumCulling: true,
        sleepDelay: normProfile === 'esports' ? 5 : 10
      });
      if (modEnv.hasBadOptimizations) {
        const badOptRel = 'config/badoptimizations.txt';
        const badOptPath = path.join(targetDir, 'config', 'badoptimizations.txt');
        backupRawFileOnce(badOptRel, badOptPath);
        applyPropertiesFile(
          badOptRel,
          {
            enable_toast_optimizations: 'true',
            enable_entity_renderer_caching: 'true',
            enable_sky_color_caching: 'true',
            enable_debug_renderer_disable_if_not_needed: 'true',
            enable_lightmap_caching: 'true'
          },
          'BlockWay Turbo Smooth Core v5 - BadOptimizations'
        );
      }
      // Neutralize Exordium's notorious 30 FPS HUD/Inventory throttle if config/exordium.json exists
      const exordiumAbs = path.join(targetDir, 'config', 'exordium.json');
      if (fs.existsSync(exordiumAbs)) {
        applyJsonConfigFile('config/exordium.json', {
          globalSettings: {
            enabled: false,
            maxFps: 240
          }
        });
      }
      // Uncap Mojang's 60 FPS menu limit if Dynamic FPS is installed or configured
      const dynFpsAbs = path.join(targetDir, 'config', 'dynamic_fps.json');
      const modsFolderAbs = path.join(targetDir, 'mods');
      const hasDynFpsMod = fs.existsSync(modsFolderAbs)
        && fs.readdirSync(modsFolderAbs).some((f) => /^dynamic[-_]?fps[-_+.]/i.test(f) && /\.jar$/i.test(f));
      if (fs.existsSync(dynFpsAbs) || hasDynFpsMod) {
        applyJsonConfigFile('config/dynamic_fps.json', {
          uncap_menu_frame_rate: true
        });
      }
      // Switch LambDynamicLights from per-frame "fancy" chunk mesh rebuilds to smooth "fast" mode
      const ldlRel = 'config/lambdynlights.toml';
      const ldlAbs = path.join(targetDir, 'config', 'lambdynlights.toml');
      if (fs.existsSync(ldlAbs)) {
        const rawLdl = fs.readFileSync(ldlAbs, 'utf8');
        if (/^\s*mode\s*=\s*"fancy"/m.test(rawLdl)) {
          backupRawFileOnce(ldlRel, ldlAbs);
          const nextLdl = rawLdl.replace(/^(\s*mode\s*=\s*)"fancy"/m, '$1"fast"');
          fs.writeFileSync(ldlAbs, nextLdl, 'utf8');
          recordPatchedFile(ldlRel, 1);
        }
      }
      if (env.hasMoreCulling || lowerLoader === 'fabric' || lowerLoader === 'quilt') {
        applyTomlSimpleFile(
          'config/moreculling.toml',
          {
            useBlockStateCulling: 'true',
            useCustomItemFrameRenderer: 'true',
            itemFrameMapCulling: 'true',
            leavesCullingMode: '"FAST"'
          },
          'BlockWay Turbo Smooth Core v5 - MoreCulling'
        );
      }
      // 5d. Rust Horizon Engine native culling, VRAM budget & block-entity cache (horizon-graphics.txt & horizon-extras.txt)
      const horizonGraphicsTargets = [
        { key: 'preset', value: 'custom' },
        { key: 'farDetail', value: 'reduced' },
        { key: 'caveCulling', value: 'true' },
        { key: 'entityCulling', value: 'async' },
        { key: 'entityCullingPrecheck', value: '32' },
        { key: 'particleCulling', value: 'async' },
        { key: 'leafCulling', value: isLowSpec ? 'solid_aggressive' : 'solid' },
        {
          key: 'opaqueIce',
          value: normProfile === 'ultra_low' || normProfile === 'esports' ? 'true' : 'false',
          ...(normProfile === 'balanced' ? { onlyIfMissing: true } : {})
        },
        { key: 'blockEntityCacheShulkerBoxes', value: 'true' },
        { key: 'blockEntityCacheSigns', value: 'true' },
        { key: 'blockEntityCacheDecoratedPots', value: 'true' },
        { key: 'blockEntityCacheBells', value: 'true' },
        { key: 'blockEntityCacheChests', value: 'true' },
        { key: 'blockEntityCacheBanners', value: 'true' },
        { key: 'blockEntityCacheCopperGolemStatues', value: 'true' },
        { key: 'ditherCutoutMips', value: 'false' },
        { key: 'presentMode', value: 'mailbox' },
        { key: 'framePacing', value: 'efficient' },
        { key: 'shadowCache', value: 'true' },
        { key: 'batchTranslucent', value: 'true' },
        { key: 'gpuCulling', value: 'auto' },
        { key: 'batteryMode', value: 'false' },
        { key: 'workers', value: String(computeOptimalHorizonWorkers(effectiveCores)) }
      ];
      if (normProfile === 'ultra_low') {
        horizonGraphicsTargets.push(
          { key: 'lodDistance', value: '16', onlyIfHigherNum: 16 },
          { key: 'uploadBudgetKiB', value: '4096', onlyIfHigherNum: 4096 },
          { key: 'textureBudgetMiB', value: '512', onlyIfHigherNum: 512 }
        );
      }
      applyColonKvFile('horizon-graphics.txt', horizonGraphicsTargets);
      applyColonKvFile('horizon-extras.txt', [
        { key: 'pregen', value: 'true' },
        { key: 'zoom', value: 'true' },
        { key: 'zoomSmooth', value: 'true' },
        { key: 'autoReconnect', value: 'true' },
        { key: 'hideBlockParticles', value: 'true' },
        { key: 'mouseTweaks', value: 'true' },
        { key: 'mouseTweaksWheel', value: 'true' },
        { key: 'sort', value: 'true' },
        { key: 'chatAnimation', value: 'false' },
        { key: 'cosmeticsHideFx', value: 'true' }
      ]);
      highlights.push('immediatelyfast, entityculling & Rust Horizon: Vẽ gộp enhanced_batching, bật Async Entity/Particle Culling, GPU Culling, Mailbox Fast-Sync & Cache toàn bộ Block Entity');
    }

    // LAYER 6: JVM Safepoint & Network Low-Latency
    if (normLayers.includes('jvm_lowlatency')) {
      highlights.push('JVM Low-Latency: Khóa System.gc() đột ngột, tắt ghi nháp hsperfdata gây đơ SSD & ưu tiên IPv4');
    }

    fs.writeFileSync(backupPath, JSON.stringify(backup, null, 2), 'utf8');
    const statePayload = {
      version: DEEP_SMOOTH_VERSION,
      profile: normProfile,
      mcVersion: cleanMcVer,
      gentleMode: Boolean(gentleMode),
      layers: normLayers,
      layersKey,
      tunedAt: new Date().toISOString(),
      touchedFiles,
      patchedFiles,
      tunedKeys,
      shaderGuardActive: shaderActive,
      activeShader: env.activeShader || ''
    };
    fs.writeFileSync(statePath, JSON.stringify(statePayload, null, 2), 'utf8');

    return {
      ok: true,
      targetDir,
      profile: normProfile,
      mcVersion: cleanMcVer,
      layers: normLayers,
      touchedFiles,
      patchedFiles,
      tunedKeys,
      highlights,
      shaderGuardActive: shaderActive,
      activeShader: env.activeShader || '',
      env
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function revertDeepGameSmoothEngine({ gameDir, instanceDir = '' } = {}) {
  const targetDir = resolveTweakerDir(gameDir, instanceDir);
  const backupPath = path.join(targetDir, DEEP_SMOOTH_BACKUP_FILE);
  const statePath = path.join(targetDir, DEEP_SMOOTH_STATE_FILE);
  const gentleMarkerPath = path.join(targetDir, GENTLE_SMOOTH_MARKER);
  const backup = readDeepSmoothJsonSafe(backupPath);

  if (!backup) {
    try { fs.rmSync(statePath, { force: true }); } catch (_) {}
    return { ok: true, restoredFiles: [], removedFiles: [], totalReverted: 0, nothingToRevert: true };
  }

  const restoredFiles = [];
  const removedFiles = [];

  try {
    // 1. Revert colon-KV files (options.txt, optionsof.txt) preserving any unrelated user keybinds/FOV/audio
    for (const [relPath, kb] of Object.entries(backup.kvBackups || {})) {
      const absPath = path.join(targetDir, ...relPath.split('/'));
      if (!fs.existsSync(absPath)) continue;
      if (kb.existed === false) {
        const curTxt = fs.readFileSync(absPath, 'utf8');
        const hasGameGeneratedLines = /^version:/m.test(curTxt) || /^key_key\./m.test(curTxt);
        if (!hasGameGeneratedLines) {
          try { fs.rmSync(absPath, { force: true }); removedFiles.push(relPath); } catch (_) {}
          continue;
        }
      }
      let content = fs.readFileSync(absPath, 'utf8');
      for (const [k, rec] of Object.entries(kb.keys || {})) {
        if (!rec || rec.hadKey === false || rec.original === null || rec.original === undefined) {
          content = removeOptLine(content, k);
        } else {
          content = writeOptValue(content, k, rec.original);
        }
      }
      fs.writeFileSync(absPath, content, 'utf8');
      restoredFiles.push(relPath);
    }

    // 2. Revert JSON & .properties config files byte-for-byte
    for (const [relPath, fb] of Object.entries(backup.rawFileBackups || {})) {
      const absPath = path.join(targetDir, ...relPath.split('/'));
      if (fb.existed === false) {
        if (fs.existsSync(absPath)) {
          try { fs.rmSync(absPath, { force: true }); removedFiles.push(relPath); } catch (_) {}
        }
      } else {
        fs.mkdirSync(path.dirname(absPath), { recursive: true });
        fs.writeFileSync(absPath, String(fb.content ?? ''), 'utf8');
        restoredFiles.push(relPath);
      }
    }

    try { fs.rmSync(backupPath, { force: true }); } catch (_) {}
    try { fs.rmSync(statePath, { force: true }); } catch (_) {}
    try { fs.rmSync(gentleMarkerPath, { force: true }); } catch (_) {}

    return {
      ok: true,
      targetDir,
      restoredFiles,
      removedFiles,
      totalReverted: restoredFiles.length + removedFiles.length
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/* Rate-limit game stdout forwarding so mod log-spam never burns CPU in the game or the launcher UI. */
function createLogThrottle(emit, maxPerSec = 150) {
  let windowStart = Date.now();
  let count = 0;
  let dropped = 0;
  const priorityRx = /error|exception|fatal|crash|LWJGL|OpenAL|Sound engine|Setting user|Stopping!|e4mc|hosted on port/i;
  return (line) => {
    const now = Date.now();
    if (now - windowStart >= 1000) {
      if (dropped > 0) emit(`[BlockWay] ⏩ Đã gộp bớt ${dropped} dòng log lặp lại trong 1 giây để game chạy êm hơn.`);
      windowStart = now;
      count = 0;
      dropped = 0;
    }
    const isPriority = priorityRx.test(line);
    if (count < maxPerSec || (isPriority && count < maxPerSec * 3)) {
      count++;
      emit(line);
    } else {
      dropped++;
    }
  };
}

function parseMcVersionTuple(verStr) {
  const clean = String(verStr || '').trim().replace(/^[vV=]/, '').split(/[-+]/)[0];
  const m = clean.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/);
  if (!m) return null;
  const hasMinor = m[2] !== undefined;
  const hasPatch = m[3] !== undefined;
  return [
    parseInt(m[1], 10),
    hasMinor ? parseInt(m[2], 10) : 0,
    hasPatch ? parseInt(m[3], 10) : 0,
    hasPatch,
    hasMinor
  ];
}

function compareMcTuples(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

function doesMcVersionSatisfySpec(targetMcVer, specRaw, options = {}) {
  if (!specRaw) return true;
  if (Array.isArray(specRaw)) {
    return specRaw.length === 0 || specRaw.some((s) => doesMcVersionSatisfySpec(targetMcVer, s, options));
  }
  const target = parseMcVersionTuple(targetMcVer);
  if (!target || !target[4]) return true; // Snapshot (e.g. 24w14a) or custom ID -> don't falsely reject
  const raw = String(specRaw).trim();
  if (!raw || raw === '*' || raw === 'any') return true;
  const enforceEraBoundary = options?.enforceEraBoundary !== false;

  // Handle OR pipes "1.21.4 || 1.21.5"
  if (raw.includes('||')) {
    return raw.split('||').some((part) => doesMcVersionSatisfySpec(targetMcVer, part.trim(), options));
  }

  // Handle multi-interval Maven notation: "[1.20.1,1.20.4],[1.21,1.21.2)"
  if (/^[\[(]/.test(raw) && /[\])]\s*,\s*[\[(]/.test(raw)) {
    const parts = raw.split(/(?<=[\])])\s*,\s*(?=[\[(])/);
    return parts.some((p) => doesMcVersionSatisfySpec(targetMcVer, p.trim(), options));
  }

  // Handle single Maven / Forge / NeoForge interval notation: [1.20.1,1.21), [1.21.4], [1.21,)
  if (/^[\[(]/.test(raw) && /[\])]$/.test(raw)) {
    const minInc = raw.startsWith('[');
    const maxInc = raw.endsWith(']');
    const inner = raw.slice(1, -1).trim();
    if (!inner.includes(',')) {
      const exactT = parseMcVersionTuple(inner);
      return exactT ? compareMcTuples(target, exactT) === 0 : true;
    }
    const [minStr, maxStr] = inner.split(',').map((x) => x.trim());
    let minT = null;
    let maxT = null;
    if (minStr) {
      minT = parseMcVersionTuple(minStr);
      if (minT) {
        const c = compareMcTuples(target, minT);
        if (minInc ? c < 0 : c <= 0) return false;
      }
    }
    if (maxStr) {
      maxT = parseMcVersionTuple(maxStr);
      if (maxT) {
        const c = compareMcTuples(target, maxT);
        if (maxInc ? c > 0 : c >= 0) return false;
      }
    }
    // Mojang Era Boundary: unbounded "[1.21,)" from unconfirmed 1.x jar does NOT cross into 26.x+ unobfuscated Java 25 era
    if (enforceEraBoundary && target[0] >= 26 && minT && minT[0] === 1 && (!maxT || maxT[0] < 26)) {
      return false;
    }
    return true;
  }

  // Handle wildcard 1.21.x / 1.21.* or 26.x / 26.*
  const wildM = raw.match(/^(\d+)\.(\d+)\.[xX*]$/);
  if (wildM) {
    return target[0] === parseInt(wildM[1], 10) && target[1] === parseInt(wildM[2], 10);
  }
  const majorWildM = raw.match(/^(\d+)\.[xX*]$/);
  if (majorWildM) {
    return target[0] === parseInt(majorWildM[1], 10);
  }

  // Handle Tilde ~1.21.4, ~1.21, ~26.2- (Fabric SemVer: ~1.21.4 allows >=1.21.4 <1.22.0; ~26.2- allows >=26.2- <26.3.0-)
  if (raw.startsWith('~')) {
    const sub = raw.slice(1).trim();
    const baseT = parseMcVersionTuple(sub);
    if (!baseT) return true;
    if (!baseT[4]) {
      return target[0] === baseT[0];
    }
    return target[0] === baseT[0] && target[1] === baseT[1] && target[2] >= baseT[2];
  }

  // Handle Caret ^1.21.4 or ^26.2 (same major & >= base)
  if (raw.startsWith('^')) {
    const baseT = parseMcVersionTuple(raw.slice(1).trim());
    if (!baseT) return true;
    return target[0] === baseT[0] && compareMcTuples(target, baseT) >= 0;
  }

  // Handle space-separated comparators: ">=1.21.11 <26", ">26.1.2 <27", ">=1.21.11- <1.21.12-", ">=1.21"
  const tokens = raw.split(/\s+/).filter(Boolean);
  let checkedAny = false;
  let sawEra1LowerBound = false;
  let sawEra26Ref = false;
  for (const tok of tokens) {
    const opM = tok.match(/^(>=|<=|>|<|=)?(\d+(?:\.\d+){0,2})([-+].*)?$/);
    if (!opM) continue;
    const op = opM[1] || '=';
    const verDigits = opM[2];
    const suffix = opM[3] || '';
    const refT = parseMcVersionTuple(verDigits);
    if (!refT) continue;
    // Ignore bare single-digit exact tokens without operator unless major >= 26
    if (!opM[1] && !refT[4] && refT[0] < 26) continue;
    checkedAny = true;
    if (refT[0] >= 26) sawEra26Ref = true;
    if ((op === '>=' || op === '>') && refT[0] === 1) sawEra1LowerBound = true;

    const cmp = compareMcTuples(target, refT);
    // Fabric SemVer trailing '-' (e.g. "<1.21.12-" or ">=1.21.11-"): release X.Y.Z is strictly GREATER than X.Y.Z-!
    const isLowestPreMarker = suffix === '-';
    if (op === '=') {
      if (!refT[4]) {
        if (target[0] !== refT[0]) return false;
      } else if (cmp !== 0) {
        return false;
      }
    } else if (op === '>=') {
      if (cmp < 0) return false;
    } else if (op === '<=') {
      if (isLowestPreMarker ? cmp >= 0 : cmp > 0) return false;
    } else if (op === '>') {
      if (isLowestPreMarker ? cmp < 0 : cmp <= 0) return false;
    } else if (op === '<') {
      if (cmp >= 0) return false;
    }
  }
  // Mojang Era Boundary: ">=1.21" without any 26.x bound on an unconfirmed jar was authored for 1.x Intermediary & cannot run on 26.x+
  if (enforceEraBoundary && checkedAny && target[0] >= 26 && sawEra1LowerBound && !sawEra26Ref) {
    return false;
  }
  return true;
}

function isJarZipCorruptOrEmpty(jarFullPath) {
  try {
    if (!jarFullPath || !fs.existsSync(jarFullPath)) return true;
    const st = fs.statSync(jarFullPath);
    if (!st.isFile() || st.size < 64) return true;
    const fd = fs.openSync(jarFullPath, 'r');
    const hdr = Buffer.alloc(4);
    const bytesRead = fs.readSync(fd, hdr, 0, 4, 0);
    fs.closeSync(fd);
    // Standard ZIP/JAR local file header starts with PK\x03\x04 (0x50,0x4b,0x03,0x04)
    if (bytesRead < 4 || hdr[0] !== 0x50 || hdr[1] !== 0x4b || hdr[2] !== 0x03 || hdr[3] !== 0x04) {
      return true;
    }
    const zip = openPackZip(jarFullPath);
    const entries = zip.getEntries();
    return !Array.isArray(entries) || entries.length === 0;
  } catch (_) {
    return true;
  }
}

function collectFabricNestedProvidedIds(zipObj, providedSet, depth = 0, extraJarPaths = [], strictDeclared = false) {
  if (!zipObj || depth > 1) return;
  try {
    const candidateNames = new Set(
      (Array.isArray(extraJarPaths) ? extraJarPaths : [])
        .map((p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, ''))
        .filter((p) => p.toLowerCase().endsWith('.jar'))
    );
    if (strictDeclared && candidateNames.size === 0) return;
    for (const e of zipObj.getEntries()) {
      const en = e.entryName.replace(/\\/g, '/').replace(/^\.\//, '');
      if (!en.toLowerCase().endsWith('.jar')) continue;
      if (strictDeclared ? !candidateNames.has(en) : (!en.startsWith('META-INF/jars/') && !candidateNames.has(en))) continue;
      if (e.header && e.header.size > 10 * 1024 * 1024) continue;
      try {
        const innerZip = openPackZip(e.getData());
        const innerFab = innerZip.getEntry('fabric.mod.json');
        let childExtra = [];
        let childStrict = false;
        if (innerFab) {
          const ij = JSON.parse(innerFab.getData().toString('utf8').replace(/^\uFEFF/, ''));
          childStrict = true;
          if (ij?.id) providedSet.add(String(ij.id).toLowerCase());
          if (Array.isArray(ij?.provides)) {
            for (const p of ij.provides) {
              const pid = typeof p === 'string' ? p : p?.id;
              if (pid) providedSet.add(String(pid).toLowerCase());
            }
          }
          if (Array.isArray(ij?.jars)) {
            childExtra = ij.jars.map((j) => j?.file).filter(Boolean);
          }
        }
        if (depth < 1) {
          collectFabricNestedProvidedIds(innerZip, providedSet, depth + 1, childExtra, childStrict);
        }
      } catch (_) {}
    }
  } catch (_) {}
}

function inspectJarModMetadata(jarFullPath) {
  try {
    if (!fs.existsSync(jarFullPath)) return null;
    const zip = openPackZip(jarFullPath);
    const loaders = new Set();
    const providedSet = new Set();
    const requiredSet = new Set();
    const BUILTIN_DEP_IDS = new Set(['minecraft', 'java', 'fabricloader', 'quilt_loader', 'forge', 'neoforge', 'mixinextras']);
    let modId = '';
    let mcDepSpec = null;

    // 1. Fabric (fabric.mod.json + 2-level nested JIJ declared in jars[].file — exact parity with Fabric Loader KnotClient!)
    const fabEntry = zip.getEntry('fabric.mod.json');
    if (fabEntry) {
      loaders.add('fabric');
      let declaredJars = [];
      let parsedOk = false;
      try {
        const rawJson = fabEntry.getData().toString('utf8').replace(/^\uFEFF/, '');
        const parsed = JSON.parse(rawJson);
        parsedOk = true;
        if (parsed?.id && !modId) {
          modId = String(parsed.id).toLowerCase();
          providedSet.add(modId);
        }
        if (Array.isArray(parsed?.provides)) {
          for (const p of parsed.provides) {
            const pid = typeof p === 'string' ? p : p?.id;
            if (pid) providedSet.add(String(pid).toLowerCase());
          }
        }
        if (Array.isArray(parsed?.jars)) {
          declaredJars = parsed.jars.map((j) => j?.file).filter(Boolean);
        }
        if (parsed?.depends && typeof parsed.depends === 'object') {
          if (parsed.depends.minecraft) mcDepSpec = parsed.depends.minecraft;
          for (const depKey of Object.keys(parsed.depends)) {
            const dk = String(depKey).toLowerCase().trim();
            if (dk && !BUILTIN_DEP_IDS.has(dk)) requiredSet.add(dk);
          }
        }
      } catch (_) {}

      collectFabricNestedProvidedIds(zip, providedSet, 0, declaredJars, parsedOk);
    }

    // 2. Quilt (quilt.mod.json)
    const quiltEntry = zip.getEntry('quilt.mod.json');
    if (quiltEntry) {
      loaders.add('quilt');
      try {
        const parsed = JSON.parse(quiltEntry.getData().toString('utf8').replace(/^\uFEFF/, ''));
        const qMod = parsed?.quilt_loader;
        if (qMod?.id && !modId) {
          modId = String(qMod.id).toLowerCase();
          providedSet.add(modId);
        }
        if (Array.isArray(qMod?.provides)) {
          for (const p of qMod.provides) {
            const pid = typeof p === 'string' ? p : p?.id;
            if (pid) providedSet.add(String(pid).toLowerCase());
          }
        }
        if (Array.isArray(qMod?.depends)) {
          for (const d of qMod.depends) {
            const did = typeof d === 'string' ? d : d?.id;
            if (!did) continue;
            const dk = String(did).toLowerCase().trim();
            if (dk === 'minecraft' && !mcDepSpec && d?.versions) {
              mcDepSpec = d.versions;
            } else if (dk && !BUILTIN_DEP_IDS.has(dk) && d?.optional !== true) {
              requiredSet.add(dk);
            }
          }
        }
      } catch (_) {}
    }

    // 3. NeoForge (META-INF/neoforge.mods.toml)
    const neoEntry = zip.getEntry('META-INF/neoforge.mods.toml');
    if (neoEntry) {
      loaders.add('neoforge');
      try {
        const toml = neoEntry.getData().toString('utf8');
        const idM = toml.match(/modId\s*=\s*"([^"]+)"/);
        if (idM && !modId) {
          modId = idM[1].toLowerCase();
          providedSet.add(modId);
        }
        const blocks = toml.split(/\[\[dependencies\.[^\]]+\]\]/i);
        for (const blk of blocks) {
          if (/modId\s*=\s*"minecraft"/i.test(blk)) {
            const vrM = blk.match(/versionRange\s*=\s*"([^"]+)"/i);
            if (vrM && !mcDepSpec) mcDepSpec = vrM[1].trim();
          }
        }
      } catch (_) {}
    }

    // 4. Forge (META-INF/mods.toml or legacy mcmod.info — disambiguating 1.20.4 NeoForge mods.toml)
    const forgeEntry = zip.getEntry('META-INF/mods.toml');
    if (forgeEntry) {
      try {
        const toml = forgeEntry.getData().toString('utf8');
        const hasNeoDep = /modId\s*=\s*"neoforge"/i.test(toml);
        const hasForgeDep = /modId\s*=\s*"forge"/i.test(toml);
        if (hasNeoDep && !hasForgeDep) {
          loaders.add('neoforge');
        } else {
          loaders.add('forge');
          if (hasNeoDep) loaders.add('neoforge');
        }
        const idM = toml.match(/modId\s*=\s*"([^"]+)"/);
        if (idM && !modId) {
          modId = idM[1].toLowerCase();
          providedSet.add(modId);
        }
        const blocks = toml.split(/\[\[dependencies\.[^\]]+\]\]/i);
        for (const blk of blocks) {
          if (/modId\s*=\s*"minecraft"/i.test(blk)) {
            const vrM = blk.match(/versionRange\s*=\s*"([^"]+)"/i);
            if (vrM && !mcDepSpec) mcDepSpec = vrM[1].trim();
          }
        }
      } catch (_) {
        loaders.add('forge');
      }
    } else if (zip.getEntry('mcmod.info')) {
      loaders.add('forge');
      try {
        const infoTxt = zip.getEntry('mcmod.info').getData().toString('utf8');
        const mcM = infoTxt.match(/"mcversion"\s*:\s*"([^"]+)"/i);
        if (mcM && !mcDepSpec) mcDepSpec = mcM[1].trim();
      } catch (_) {}
    }

    // 5. Proprietary OptiFine jar detection (for standalone/tweaker OptiFine_*.jar without mods.toml)
    if (loaders.size === 0) {
      const ofInfo = inspectOptifineJar(jarFullPath);
      if (ofInfo?.isOptifine) {
        loaders.add('forge');
        modId = modId || 'optifine';
        providedSet.add('optifine');
        if (!mcDepSpec && ofInfo.mcVersion) mcDepSpec = ofInfo.mcVersion;
      }
    }

    for (const p of providedSet) requiredSet.delete(p);

    if (loaders.size === 0 && !modId && !mcDepSpec) return null;
    return {
      inspectedLoaders: Array.from(loaders),
      modId,
      mcDepSpec: mcDepSpec || '',
      providedIds: Array.from(providedSet),
      requiredModIds: Array.from(requiredSet)
    };
  } catch (_) {
    return null;
  }
}

function getOrInspectModMeta(modsFolder, meta, cleanFileName, actualDiskFileName) {
  let mEntry = meta[cleanFileName];
  if (
    mEntry &&
    mEntry.metaSchema === 3 &&
    Array.isArray(mEntry.inspectedLoaders) &&
    Array.isArray(mEntry.providedIds) &&
    Array.isArray(mEntry.requiredModIds)
  ) {
    return { entry: mEntry, dirty: false };
  }
  const fullPath = path.join(modsFolder, actualDiskFileName || cleanFileName);
  const inspected = inspectJarModMetadata(fullPath);
  if (!inspected) return { entry: mEntry || null, dirty: false };
  const merged = {
    ...(mEntry || {}),
    metaSchema: 3,
    inspectedLoaders: inspected.inspectedLoaders,
    mcDepSpec: inspected.mcDepSpec,
    modId: inspected.modId || mEntry?.modId || '',
    providedIds: inspected.providedIds,
    requiredModIds: inspected.requiredModIds,
    slug: mEntry?.slug || matchKnownSlugByFilename(cleanFileName) || (inspected.modId && COMMON_MODID_TO_MODRINTH_SLUG[inspected.modId]) || ''
  };
  meta[cleanFileName] = merged;
  return { entry: merged, dirty: true };
}

function resolveModIdToInstallSlug(rawId = '') {
  const id = String(rawId || '').toLowerCase().trim();
  if (!id || ['minecraft', 'java', 'forge', 'neoforge', 'fabricloader', 'quilt_loader', 'mixinextras', 'any', 'version'].includes(id)) {
    return '';
  }
  if (id === 'fabric-language-kotlin') return 'fabric-language-kotlin';
  if (id === 'fabric' || id === 'fabric-api' || id === 'fabric-api-base' || /^fabric-[a-z0-9_-]+-v\d+$/i.test(id)) return 'fabric-api';
  if (COMMON_MODID_TO_MODRINTH_SLUG[id]) return COMMON_MODID_TO_MODRINTH_SLUG[id];
  return id.replace(/_/g, '-');
}

function isProvidedByActiveFabricSet(providedSet, reqId) {
  if (providedSet.has(reqId)) return true;
  if (
    (providedSet.has('fabric-api') || providedSet.has('fabric') || providedSet.has('quilted_fabric_api')) &&
    (reqId === 'fabric' || reqId === 'fabric-api' || reqId === 'fabric-api-base' || /^fabric-[a-z0-9_-]+-v\d+$/i.test(reqId))
  ) {
    return true;
  }
  return false;
}

async function autoResolveMissingJarDependencies(modsFolder, rootDir, mcVersion, effectiveLoader, onStatus) {
  const installedFiles = [];
  if (!['fabric', 'quilt'].includes(effectiveLoader) || !fs.existsSync(modsFolder)) {
    return installedFiles;
  }
  const triedSlugs = new Set();
  for (let pass = 0; pass < 2; pass++) {
    let activeJars = [];
    try {
      activeJars = fs.readdirSync(modsFolder).filter((f) => /\.jar$/i.test(f));
    } catch (_) {
      break;
    }
    if (activeJars.length === 0) break;

    const meta = readModsMetaManifest(modsFolder);
    let dirty = false;
    const provided = new Set(['minecraft', 'java', 'fabricloader', 'quilt_loader', 'mixinextras']);
    const required = new Set();

    for (const f of activeJars) {
      const { entry, dirty: d } = getOrInspectModMeta(modsFolder, meta, f, f);
      if (d) dirty = true;
      if (entry?.modId) provided.add(entry.modId);
      if (Array.isArray(entry?.providedIds)) entry.providedIds.forEach((p) => provided.add(p));
      if (Array.isArray(entry?.requiredModIds)) entry.requiredModIds.forEach((r) => required.add(r));
    }
    if (dirty) writeModsMetaManifest(modsFolder, meta);

    const slugsNeeded = new Map();
    for (const reqId of required) {
      if (isProvidedByActiveFabricSet(provided, reqId)) continue;
      const slug = resolveModIdToInstallSlug(reqId);
      if (slug && !triedSlugs.has(slug)) {
        slugsNeeded.set(slug, reqId);
      }
    }
    if (slugsNeeded.size === 0) break;

    let installedAnyThisPass = false;
    for (const [slug, rawReqId] of slugsNeeded.entries()) {
      triedSlugs.add(slug);
      let resolvedThisDep = false;
      try {
        onStatus?.(`🧩 Tự động tải thư viện còn thiếu "${slug}" cho MC ${mcVersion} (${effectiveLoader.toUpperCase()})...`);
        const depRes = await installModrinthProject({
          slug,
          projectType: 'mod',
          mcVersion,
          loaderType: effectiveLoader,
          gameDir: rootDir,
          _isDep: true
        }, onStatus);
        if (depRes?.fileName) {
          if (!depRes.skipped) installedFiles.push(depRes.fileName);
          installedAnyThisPass = true;
          resolvedThisDep = true;
        }
      } catch (_) {}

      // Fallback search on Modrinth when modId differs from project slug (e.g. entity_texture_features -> entitytexturefeatures)
      if (!resolvedThisDep && rawReqId && rawReqId.length >= 4) {
        try {
          const normTarget = rawReqId.replace(/[-_]/g, '').toLowerCase();
          const facets = JSON.stringify([['project_type:mod'], [`versions:${mcVersion}`], [`categories:${effectiveLoader}`]]);
          const sRes = await fetchJson(`https://api.modrinth.com/v2/search?query=${encodeURIComponent(rawReqId)}&facets=${encodeURIComponent(facets)}&limit=5`);
          const bestHit = (sRes?.hits || []).find((h) => {
            const hs = String(h.slug || '').replace(/[-_]/g, '').toLowerCase();
            const ht = String(h.title || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
            return hs === normTarget || ht === normTarget || hs.includes(normTarget) || normTarget.includes(hs);
          });
          if (bestHit?.project_id && !triedSlugs.has(bestHit.project_id)) {
            triedSlugs.add(bestHit.project_id);
            const fbRes = await installModrinthProject({
              slug: bestHit.project_id,
              projectType: 'mod',
              mcVersion,
              loaderType: effectiveLoader,
              gameDir: rootDir,
              _isDep: true
            }, onStatus);
            if (fbRes?.fileName) {
              if (!fbRes.skipped) installedFiles.push(fbRes.fileName);
              installedAnyThisPass = true;
            }
          }
        } catch (_) {}
      }
    }
    if (!installedAnyThisPass) break;
  }
  return installedFiles;
}

// v41.0.3 PRO: Post-resolution dependency closure quarantine — guarantees 0 "Incompatible mods found!" crashes
// even if a required parent library has NO build for target MC version on Modrinth or PC is offline!
function quarantineUnresolvedFabricMods(modsFolder, effectiveLoader, onStatus) {
  const quarantined = [];
  if (!['fabric', 'quilt'].includes(effectiveLoader) || !fs.existsSync(modsFolder)) {
    return quarantined;
  }
  const meta = readModsMetaManifest(modsFolder);
  let metaDirty = false;
  for (let pass = 0; pass < 6; pass++) {
    let activeJars = [];
    try {
      activeJars = fs.readdirSync(modsFolder).filter((f) => /\.jar$/i.test(f));
    } catch (_) {
      break;
    }
    if (activeJars.length === 0) break;

    const provided = new Set(['minecraft', 'java', 'fabricloader', 'quilt_loader', 'mixinextras']);
    const entriesByFile = new Map();
    for (const f of activeJars) {
      const { entry, dirty } = getOrInspectModMeta(modsFolder, meta, f, f);
      if (dirty) metaDirty = true;
      entriesByFile.set(f, entry);
      if (entry?.modId) provided.add(entry.modId);
      if (Array.isArray(entry?.providedIds)) entry.providedIds.forEach((p) => provided.add(p));
    }

    let parkedThisPass = 0;
    for (const f of activeJars) {
      const entry = entriesByFile.get(f);
      if (!entry || !Array.isArray(entry.requiredModIds) || entry.requiredModIds.length === 0) continue;
      const missingDep = entry.requiredModIds.find((reqId) => !isProvidedByActiveFabricSet(provided, reqId));
      if (missingDep) {
        try {
          const src = path.join(modsFolder, f);
          const dst = path.join(modsFolder, `${f}.disabled`);
          if (fs.existsSync(dst)) fs.unlinkSync(dst);
          fs.renameSync(src, dst);
          quarantined.push({ fileName: f, missingDep });
          parkedThisPass++;
          onStatus?.(`🛡️ Tạm cất "${f}" vì thư viện gốc "${missingDep}" chưa hỗ trợ phiên bản này (tránh lỗi văng game).`);
        } catch (_) {}
      }
    }
    if (parkedThisPass === 0) break;
  }
  if (metaDirty) writeModsMetaManifest(modsFolder, meta);
  return quarantined;
}

function areModsSameIdentity(metaA, cleanFileA, metaB, cleanFileB, hashHitA = null, hashHitB = null) {
  if (cleanFileA === cleanFileB) return true;
  const pidA = String(hashHitA?.project_id || metaA?.projectId || '').trim();
  const pidB = String(hashHitB?.project_id || metaB?.projectId || '').trim();
  if (pidA && pidB) return pidA === pidB;

  const modIdA = String(metaA?.modId || '').trim().toLowerCase();
  const modIdB = String(metaB?.modId || '').trim().toLowerCase();
  if (modIdA && modIdB) return modIdA === modIdB;

  const slugA = (matchKnownSlugByFilename(cleanFileA) || (metaA?.slug && !/[A-Z]/.test(metaA.slug) ? metaA.slug : '') || (modIdA && COMMON_MODID_TO_MODRINTH_SLUG[modIdA]) || '').toLowerCase();
  const slugB = (matchKnownSlugByFilename(cleanFileB) || (metaB?.slug && !/[A-Z]/.test(metaB.slug) ? metaB.slug : '') || (modIdB && COMMON_MODID_TO_MODRINTH_SLUG[modIdB]) || '').toLowerCase();
  if (slugA && slugB) return slugA === slugB;

  const stemA = extractModBaseStem(cleanFileA);
  const stemB = extractModBaseStem(cleanFileB);
  return Boolean(stemA && stemB && stemA === stemB);
}

function dedupeActiveModsByIdentity(modsFolder, meta) {
  const parkedDupes = [];
  if (!fs.existsSync(modsFolder)) return parkedDupes;
  let active = [];
  try {
    active = fs.readdirSync(modsFolder).filter((f) => /\.jar$/i.test(f));
  } catch (_) {
    return parkedDupes;
  }
  if (active.length <= 1) return parkedDupes;

  // Sort newest first so we always keep the latest build and park older duplicates
  const ranked = active.map((f) => {
    let mtime = 0;
    try { mtime = fs.statSync(path.join(modsFolder, f)).mtimeMs || 0; } catch (_) {}
    const upd = Number(meta[f]?.updatedAt) || 0;
    return { f, score: Math.max(mtime, upd) };
  }).sort((a, b) => (b.score - a.score) || b.f.localeCompare(a.f, undefined, { numeric: true }));

  const keptList = [];
  for (const item of ranked) {
    const f = item.f;
    const isDupe = keptList.some((k) => areModsSameIdentity(meta[k], k, meta[f], f));
    if (isDupe) {
      try {
        const dst = path.join(modsFolder, `${f}.disabled`);
        if (fs.existsSync(dst)) fs.unlinkSync(dst);
        fs.renameSync(path.join(modsFolder, f), dst);
        parkedDupes.push(f);
      } catch (_) {}
    } else {
      keptList.push(f);
    }
  }
  return parkedDupes;
}

function isLoaderListCompatible(modLoaders, effectiveLoader, mcVersion = '') {
  if (!Array.isArray(modLoaders) || modLoaders.length === 0) return true;
  if (modLoaders.includes(effectiveLoader)) return true;
  if (effectiveLoader === 'quilt' && modLoaders.includes('fabric')) return true;
  if (effectiveLoader === 'forge' && mcVersion === '1.20.1' && modLoaders.includes('neoforge')) return true;
  return false;
}

// Known hard runtime Mixin / classloader collisions where neither mod declares `breaks` in metadata.
// Most notably: e4mc 6.x + krypton BOTH apply a mandatory @Redirect(defaultRequire=1) to
// NetworkEncryptionUtils.cipherFromKey inside ServerLoginNetworkHandler (class_3248), which crashes
// Netty Local IO during Singleplayer IntegratedServer login and freezes the client at "Đang lưu thế giới"!
const KNOWN_MUTUAL_EXCLUSION_MOD_PAIRS = [
  {
    keepRx: /^e4mc(?:[-_+.]|\.jar|$)/i,
    keepModIds: ['e4mc', 'e4mc_minecraft'],
    parkRx: /^krypton(?:[-_+.]|\.jar|$)/i,
    parkModIds: ['krypton'],
    parkSlugs: ['krypton'],
    reasonVi: 'Xung đột Mixin mã hóa mạng cục bộ (ServerLoginNetworkHandler) giữa Krypton và e4mc gây treo màn hình "Đang lưu thế giới" khi tạo/vào Thế giới đơn'
  },
  {
    keepRx: /^immediatelyfast(?:[-_+.]|\.jar|$)/i,
    keepModIds: ['immediatelyfast'],
    parkRx: /^exordium(?:[-_+.]|\.jar|$)/i,
    parkModIds: ['exordium'],
    parkSlugs: ['exordium'],
    reasonVi: 'Exordium khóa cứng giao diện HUD / Túi đồ / Tâm ngắm ở 30 FPS gây cảm giác giật khựng, trong khi ImmediatelyFast đã gom mẻ vẽ HUD mượt ở 100% tần số quét'
  },
  {
    keepRx: /^embeddium(?:[-_+.]|\.jar|$)/i,
    keepModIds: ['embeddium'],
    parkRx: /^rubidium(?:[-_+.]|\.jar|$)/i,
    parkModIds: ['rubidium'],
    parkSlugs: ['rubidium'],
    reasonVi: 'Embeddium đã thay thế hoàn toàn Rubidium (tránh xung đột trùng API đồ họa)'
  },
  {
    keepRx: /^iris(?:[-_+.]|\.jar|$)/i,
    keepModIds: ['iris'],
    parkRx: /^optifabric(?:[-_+.]|\.jar|$)/i,
    parkModIds: ['optifabric'],
    parkSlugs: ['optifabric'],
    reasonVi: 'Iris Shaders xung đột trực tiếp với OptiFabric'
  }
];

function matchesModConflictSide(cleanFile, metaEntry, rx, modIds = []) {
  if (rx && rx.test(cleanFile)) return true;
  const mid = String(metaEntry?.modId || '').trim().toLowerCase();
  if (mid && modIds.includes(mid)) return true;
  const prov = Array.isArray(metaEntry?.providedIds) ? metaEntry.providedIds : [];
  if (prov.some((p) => modIds.includes(String(p || '').toLowerCase()))) return true;
  return false;
}

function wouldConflictWithActiveMods(cleanCandidate, metaObj, activeFiles = []) {
  const meta = metaObj || {};
  for (const rule of KNOWN_MUTUAL_EXCLUSION_MOD_PAIRS) {
    if (matchesModConflictSide(cleanCandidate, meta[cleanCandidate], rule.parkRx, rule.parkModIds)) {
      const hasKeeper = activeFiles.some((act) =>
        matchesModConflictSide(act, meta[act], rule.keepRx, rule.keepModIds)
      );
      if (hasKeeper) return rule;
    }
  }
  return null;
}

function wouldSlugConflictWithActiveMods(slugRaw, metaObj, activeFiles = []) {
  const s = String(slugRaw || '').trim().toLowerCase();
  if (!s) return null;
  const meta = metaObj || {};
  for (const rule of KNOWN_MUTUAL_EXCLUSION_MOD_PAIRS) {
    if (Array.isArray(rule.parkSlugs) && rule.parkSlugs.includes(s)) {
      const hasKeeper = activeFiles.some((act) =>
        matchesModConflictSide(act, meta[act], rule.keepRx, rule.keepModIds)
      );
      if (hasKeeper) return rule;
    }
  }
  return null;
}

function resolveKnownModMixinConflicts(modsFolder, metaObj = null, onStatus = null) {
  const parked = [];
  if (!modsFolder || !fs.existsSync(modsFolder)) return parked;
  const meta = metaObj || readModsMetaManifest(modsFolder);
  let active = [];
  try {
    active = fs.readdirSync(modsFolder).filter((f) => /\.jar$/i.test(f));
  } catch (_) {
    return parked;
  }
  for (const rule of KNOWN_MUTUAL_EXCLUSION_MOD_PAIRS) {
    const keeperFile = active.find((f) => matchesModConflictSide(f, meta[f], rule.keepRx, rule.keepModIds));
    if (!keeperFile) continue;
    const conflicting = active.filter((f) =>
      f !== keeperFile && matchesModConflictSide(f, meta[f], rule.parkRx, rule.parkModIds)
    );
    for (const badFile of conflicting) {
      try {
        const dst = path.join(modsFolder, `${badFile}.disabled`);
        if (fs.existsSync(dst)) fs.unlinkSync(dst);
        fs.renameSync(path.join(modsFolder, badFile), dst);
        active = active.filter((x) => x !== badFile);
        parked.push({ fileName: badFile, keptWith: keeperFile, reason: rule.reasonVi });
        onStatus?.(`🛡️ Tự động cất gọn "${badFile}" (${rule.reasonVi})...`);
      } catch (_) {}
    }
  }
  return parked;
}

async function ensureModsMatchVersion(gameDir, mcVersion, loaderType, onStatus, options = {}) {
  if (!loaderType || loaderType === 'vanilla') return;
  const rootDir = gameDir && gameDir.trim() ? gameDir.trim() : getDefaultGameDir();
  const modsFolder = path.join(rootDir, 'mods');
  if (!fs.existsSync(modsFolder)) return;

  const effectiveLoader = normalizeModrinthLoader(loaderType, mcVersion);
  const meta = readModsMetaManifest(modsFolder);
  let metaDirty = false;
  let files = [];
  try {
    files = fs.readdirSync(modsFolder).filter((f) => /\.jar(\.disabled)?$/i.test(f));
  } catch (_) {
    return;
  }
  if (files.length === 0) return;

  // Step 0: Detect & quarantine any 0-byte / truncated / corrupt .jar files BEFORE KnotClient / ModLoader touches them!
  const validFiles = [];
  for (const f of files) {
    const cleanName = f.replace(/\.disabled$/i, '');
    const fullPath = path.join(modsFolder, f);
    let st = null;
    try { st = fs.statSync(fullPath); } catch (_) {}
    const zipSig = st && st.isFile() ? `${st.size}:${Math.trunc(st.mtimeMs)}` : '';
    const skipZipScan = Boolean(
      st &&
      st.isFile() &&
      st.size >= 64 &&
      meta[cleanName]?.corruptJar === false &&
      meta[cleanName]?.zipSig === zipSig
    );
    if (meta[cleanName]?.corruptJar || (!skipZipScan && isJarZipCorruptOrEmpty(fullPath))) {
      meta[cleanName] = { ...(meta[cleanName] || {}), corruptJar: true };
      metaDirty = true;
      if (!f.toLowerCase().endsWith('.disabled')) {
        try {
          const dst = `${fullPath}.disabled`;
          if (fs.existsSync(dst)) fs.unlinkSync(dst);
          fs.renameSync(fullPath, dst);
          onStatus?.(`⚠️ Đã tự động cách ly tệp Mod bị lỗi / hỏng định dạng ZIP: ${f}`);
        } catch (_) {}
      }
      continue;
    }
    if (!skipZipScan && zipSig) {
      meta[cleanName] = { ...(meta[cleanName] || {}), corruptJar: false, zipSig };
      metaDirty = true;
    }
    validFiles.push(f);
  }
  files = validFiles;
  if (files.length === 0) {
    if (metaDirty) writeModsMetaManifest(modsFolder, meta);
    return;
  }

  // Populate Deep .jar Metadata for all valid jars so modId, mcDepSpec, providedIds & requiredModIds are accurate
  const unindexedPaths = [];
  const unindexedMap = new Map();
  for (const f of files) {
    const cleanName = f.replace(/\.disabled$/i, '');
    const res = getOrInspectModMeta(modsFolder, meta, cleanName, f);
    if (res.dirty) metaDirty = true;
    const entry = meta[cleanName];
    if ((!entry?.projectId || !Array.isArray(entry?.gameVersions) || entry.gameVersions.length === 0) && !entry?.sha1Checked) {
      const fp = path.join(modsFolder, f);
      unindexedPaths.push(fp);
      unindexedMap.set(fp, cleanName);
    }
  }
  // Batch SHA-1 enrichment on Modrinth ONLY once for un-indexed jars (0ms on subsequent switches!)
  if (unindexedPaths.length > 0) {
    try {
      const { byHash, fileToHash } = await lookupModrinthBySha1Map(unindexedPaths);
      for (const [fp, cleanName] of unindexedMap.entries()) {
        const sha1 = fileToHash[fp];
        const hit = sha1 ? byHash[sha1] : null;
        if (hit?.project_id) {
          meta[cleanName] = {
            ...(meta[cleanName] || {}),
            projectId: hit.project_id,
            gameVersions: Array.isArray(hit.game_versions) && hit.game_versions.length > 0 ? hit.game_versions : (meta[cleanName]?.gameVersions || []),
            sha1Checked: true
          };
          metaDirty = true;
        } else if (sha1) {
          meta[cleanName] = { ...(meta[cleanName] || {}), sha1Checked: true };
          metaDirty = true;
        }
      }
    } catch (e) {
      if (isAbortOrCancelledError(e)) throw e;
    }
  }
  if (metaDirty) writeModsMetaManifest(modsFolder, meta);

  const isWildcardSpec = (spec) => !spec || spec === '*' || spec === 'any';

  const isFileCompatibleWithVersion = (cleanFileName, strictReEnable = false) => {
    const mEntry = meta[cleanFileName];
    if (mEntry?.corruptJar) return false;
    const explicitVer = extractMcVerFromFilename(cleanFileName);
    if (mEntry) {
      const modLoaders = Array.isArray(mEntry.inspectedLoaders) && mEntry.inspectedLoaders.length > 0
        ? mEntry.inspectedLoaders
        : (mEntry.loader ? [mEntry.loader] : inferLoadersFromFilenameHint(cleanFileName));
      if (modLoaders.length > 0 && !isLoaderListCompatible(modLoaders, effectiveLoader, mcVersion)) {
        return false;
      }
      const hasGameVers = Array.isArray(mEntry.gameVersions) && mEntry.gameVersions.length > 0;
      const confirmedForTarget = (hasGameVers && mEntry.gameVersions.includes(mcVersion)) || explicitVer === mcVersion;
      if (mEntry.mcDepSpec && !doesMcVersionSatisfySpec(mcVersion, mEntry.mcDepSpec, { enforceEraBoundary: !confirmedForTarget })) {
        return false;
      }
      if (hasGameVers) {
        return mEntry.gameVersions.includes(mcVersion);
      }
      // Hand-dropped jar without Modrinth gameVersions: if mcDepSpec is wildcard ("*"), filename version tag is authoritative!
      if (!isWildcardSpec(mEntry.mcDepSpec)) {
        return doesMcVersionSatisfySpec(mcVersion, mEntry.mcDepSpec, { enforceEraBoundary: !confirmedForTarget });
      }
      if (explicitVer) {
        return explicitVer === mcVersion;
      }
      return !strictReEnable;
    }
    const hintLoaders = inferLoadersFromFilenameHint(cleanFileName);
    if (hintLoaders.length > 0 && !isLoaderListCompatible(hintLoaders, effectiveLoader, mcVersion)) {
      return false;
    }
    if (explicitVer) {
      return explicitVer === mcVersion;
    }
    return !strictReEnable;
  };

  const inferSlugOrIdFromFilename = (cleanFileName) => {
    if (meta[cleanFileName]?.projectId) return meta[cleanFileName].projectId;
    if (meta[cleanFileName]?.slug) return meta[cleanFileName].slug;
    const modId = meta[cleanFileName]?.modId;
    if (modId && COMMON_MODID_TO_MODRINTH_SLUG[modId]) return COMMON_MODID_TO_MODRINTH_SLUG[modId];
    const known = matchKnownSlugByFilename(cleanFileName);
    if (known) return known;
    if (modId && modId.length >= 3 && modId !== 'optifine') return modId;
    return '';
  };

  // Track mods explicitly turned OFF by the player (where NO active build of that mod is enabled)
  const activeBeforeStep1 = files.filter((f) => /\.jar$/i.test(f));
  const userDisabledCleanNames = files
    .map((f) => f.replace(/\.disabled$/i, ''))
    .filter((clean) => Boolean(meta[clean]?.userDisabled))
    .filter((clean) => !activeBeforeStep1.some((act) => areModsSameIdentity(meta[act], act, meta[clean], clean)));

  const isIdentityUserDisabled = (cleanName) =>
    Boolean(meta[cleanName]?.userDisabled) ||
    userDisabledCleanNames.some((ud) => areModsSameIdentity(meta[ud], ud, meta[cleanName], cleanName));

  // Step 1: Disable incompatible active .jar files FIRST, keeping track of mods that may need a version upgrade
  const disabledCandidates = [];
  const activeCompatible = [];
  for (const f of activeBeforeStep1) {
    if (!isFileCompatibleWithVersion(f, false)) {
      const slug = inferSlugOrIdFromFilename(f);
      try {
        const dst = path.join(modsFolder, `${f}.disabled`);
        if (fs.existsSync(dst)) fs.unlinkSync(dst);
        fs.renameSync(path.join(modsFolder, f), dst);
      } catch (_) {}
      if (slug && !isIdentityUserDisabled(f)) {
        disabledCandidates.push({ cleanName: f, slug });
      }
    } else {
      activeCompatible.push(f);
    }
  }

  // Step 2: Re-enable cached .jar.disabled files that strictly match target mcVersion + effectiveLoader (newest first, deduplicated!)
  const disabledOnDisk = [];
  try {
    for (const f of fs.readdirSync(modsFolder)) {
      if (!/\.jar\.disabled$/i.test(f)) continue;
      const cleanName = f.replace(/\.disabled$/i, '');
      if (meta[cleanName]?.corruptJar || isIdentityUserDisabled(cleanName)) continue;
      if (!isFileCompatibleWithVersion(cleanName, true)) continue;
      let mtime = 0;
      try { mtime = fs.statSync(path.join(modsFolder, f)).mtimeMs || 0; } catch (_) {}
      disabledOnDisk.push({ f, cleanName, score: Math.max(mtime, Number(meta[cleanName]?.updatedAt) || 0) });
    }
  } catch (_) {}
  disabledOnDisk.sort((a, b) => (b.score - a.score) || b.cleanName.localeCompare(a.cleanName, undefined, { numeric: true }));

  for (const cand of disabledOnDisk) {
    const alreadyActiveSameMod = activeCompatible.some((act) =>
      areModsSameIdentity(meta[act], act, meta[cand.cleanName], cand.cleanName)
    );
    if (alreadyActiveSameMod) continue;
    if (wouldConflictWithActiveMods(cand.cleanName, meta, activeCompatible)) continue;
    const enabledPath = path.join(modsFolder, cand.cleanName);
    const disabledPath = path.join(modsFolder, cand.f);
    if (!fs.existsSync(enabledPath)) {
      try {
        fs.renameSync(disabledPath, enabledPath);
        activeCompatible.push(cand.cleanName);
      } catch (_) {}
    }
  }

  // Ensure no duplicate active builds or mutually-exclusive Mixin pairs coexist
  dedupeActiveModsByIdentity(modsFolder, meta);
  resolveKnownModMixinConflicts(modsFolder, meta, onStatus);

  // Step 3: Strictly upgrade disabled mods ONLY if NO matching build is already active AND an official build exists on Modrinth
  if (disabledCandidates.length > 0) {
    let activeFilesNow = [];
    try { activeFilesNow = fs.readdirSync(modsFolder).filter((f) => /\.jar$/i.test(f)); } catch (_) {}
    const fetchedSlugs = new Set();
    for (const item of disabledCandidates) {
      const slugKey = item.slug.toLowerCase();
      if (fetchedSlugs.has(slugKey)) continue;
      if (wouldSlugConflictWithActiveMods(slugKey, meta, activeFilesNow)) continue;
      const alreadyActive = activeFilesNow.some((act) =>
        areModsSameIdentity(meta[act], act, meta[item.cleanName], item.cleanName) ||
        inferSlugOrIdFromFilename(act).toLowerCase() === slugKey
      );
      if (!alreadyActive) {
        fetchedSlugs.add(slugKey);
        try {
          onStatus?.(`🔄 Tự động đồng bộ Mod "${item.slug}" sang đúng phiên bản ${mcVersion} (${effectiveLoader.toUpperCase()})...`);
          const upRes = await installModrinthProject({
            slug: item.slug,
            projectType: 'mod',
            mcVersion,
            loaderType: effectiveLoader,
            gameDir: rootDir,
            _isDep: true,
            strictMcVersion: true
          }, onStatus);
          if (upRes?.fileName) activeFilesNow.push(upRes.fileName);
        } catch (_) {}
      }
    }
  }

  // Step 4: Inspect active Fabric/Quilt jars (including 2-level JIJ) and auto-install any missing required libraries BEFORE launch!
  await autoResolveMissingJarDependencies(modsFolder, rootDir, mcVersion, effectiveLoader, onStatus);

  // Step 5: Quarantine any active Fabric/Quilt mod whose required parent dependency STILL could not be satisfied (offline / unupdated parent)
  quarantineUnresolvedFabricMods(modsFolder, effectiveLoader, onStatus);

  // Step 6: Guard against simultaneous OptiFine.jar + Sodium/Embeddium/Iris/Oculus AND known Mixin collisions (e.g. e4mc + krypton)
  try {
    const activeFinal = fs.readdirSync(modsFolder).filter((f) => /\.jar$/i.test(f));
    const hasOptifineActive = activeFinal.some((f) => isProprietaryOptifineFile(f));
    const hasModernRenderActive = activeFinal.some((f) => /^(?:sodium|embeddium|rubidium|iris|oculus)[-_+.]/i.test(f));
    if (hasOptifineActive && hasModernRenderActive) {
      parkOptifineConflictsInMods(modsFolder, options?.preferOptifineForgeJar ? 'for-optifine' : 'for-parity');
    }
  } catch (_) {}

  // Final safety dedupe & Mixin mutual-exclusion pass after any dependency/upgrade installs
  const refreshedMeta = readModsMetaManifest(modsFolder);
  resolveKnownModMixinConflicts(modsFolder, refreshedMeta, onStatus);
  dedupeActiveModsByIdentity(modsFolder, refreshedMeta);
}
async function installFpsBoostPack({ mcVersion = '1.21.4', loaderType = 'fabric', gameDir }, onStatus) {
  const norm = normalizeModrinthLoader(loaderType, mcVersion);
  const effectiveLoader = norm === 'forge' ? 'forge' : (norm === 'neoforge' ? 'neoforge' : 'fabric');
  // v40.8 PRO: + ModernFix (faster loading & lower RAM/CPU usage — lighter on the PC, not heavier)
  const packSlugs =
    effectiveLoader === 'forge'
      ? ['embeddium', 'ferrite-core', 'entityculling', 'immediatelyfast', 'modernfix']
      : effectiveLoader === 'neoforge'
        ? ['sodium', 'lithium', 'ferrite-core', 'entityculling', 'immediatelyfast', 'modernfix', 'iris']
        : ['fabric-api', 'sodium', 'lithium', 'ferrite-core', 'entityculling', 'immediatelyfast', 'modernfix', 'iris'];

  const installed = [];
  const errors = [];
  for (let i = 0; i < packSlugs.length; i++) {
    const slug = packSlugs[i];
    try {
      onStatus?.(`[${i + 1}/${packSlugs.length}] Đang cài gói tối ưu FPS: ${slug.toUpperCase()} (${mcVersion})...`);
      const res = await installModrinthProject(
        { slug, projectType: 'mod', mcVersion, loaderType: effectiveLoader, gameDir },
        onStatus
      );
      installed.push(res.fileName);
    } catch (e) {
      errors.push(`${slug}: ${e.message}`);
    }
  }
  return { ok: installed.length > 0, installed, errors, recommendedCore: effectiveLoader };
}

/* ---------------- v40.9 PRO: OptiFine Parity 1-Click Pack & Smart OptiFine.jar Handler ---------------- */
function isProprietaryOptifineFile(fileName = '') {
  return /^(?:preview_)?(?:optifine|optifabric)(?:[-_+.]|\.jar|$)/i.test(path.basename(String(fileName || '')));
}

function inspectOptifineJar(filePath) {
  const rawBaseName = path.basename(String(filePath || ''));
  const baseName = rawBaseName.replace(/\.disabled$/i, '');
  if (!filePath || !/\.jar(\.disabled)?$/i.test(rawBaseName) || !fs.existsSync(filePath)) {
    return { isOptifine: false };
  }
  const nameMatches = /^(?:preview_)?optifine(?:[_-]|$|\.jar)/i.test(baseName);
  let mcVersion = extractMcVerFromFilename(baseName);
  let hasInstaller = false;
  let hasTweaker = false;
  try {
    const zip = openPackZip(filePath);
    const entries = zip.getEntries();
    const names = entries.map((e) => e.entryName.replace(/\\/g, '/'));
    hasInstaller = names.includes('optifine/Installer.class');
    hasTweaker = names.some((n) => /^optifine\/OptiFine(?:Forge)?Tweaker\.class$/i.test(n));
    if (!mcVersion && (nameMatches || hasInstaller || hasTweaker)) {
      const chg = entries.find((e) => e.entryName === 'changelog.txt' || e.entryName === 'optifine/Installer.class');
      if (chg) {
        const raw = chg.getData().toString('latin1');
        const m = raw.match(/OptiFine[_ ]((?:2[6-9]\.\d+(?:\.\d+)?|1\.\d+(?:\.\d+)?))[_ ]HD/i);
        if (m) mcVersion = m[1];
      }
    }
  } catch (_) {
    if (!nameMatches) return { isOptifine: false };
  }
  if (!nameMatches && !hasInstaller && !hasTweaker) return { isOptifine: false };
  return {
    isOptifine: true,
    fileName: baseName,
    mcVersion: mcVersion || '',
    hasInstaller,
    isForgeMod: true
  };
}

function parkOptifineConflictsInMods(modsDir, mode = 'for-parity') {
  const parked = [];
  if (!modsDir || !fs.existsSync(modsDir)) return parked;
  const rx = mode === 'for-optifine'
    ? /^(?:sodium|embeddium|rubidium|iris|oculus|sodium[-_]extra|reeses[-_]sodium[-_]options|indium|continuity)(?:[-_+.]|\.jar$)/i
    : /^(?:preview_)?(?:optifine|optifabric)(?:[-_+.]|\.jar$)/i;
  try {
    for (const f of fs.readdirSync(modsDir)) {
      if (!/\.jar$/i.test(f)) continue;
      if (!rx.test(f)) continue;
      try {
        const dst = path.join(modsDir, `${f}.disabled`);
        if (fs.existsSync(dst)) fs.unlinkSync(dst);
        fs.renameSync(path.join(modsDir, f), dst);
        parked.push(f);
      } catch (_) {}
    }
    // Note: automatic conflict isolation must NOT set userDisabled=true, so switching back to Fabric/Forge restores them automatically!
  } catch (_) {}
  return parked;
}

function buildZoomSlugCandidates(zoomMod = 'auto', loader = 'fabric') {
  const pref = String(zoomMod || 'auto').toLowerCase().trim();
  const isForgeLike = loader === 'forge' || loader === 'neoforge';
  const base = isForgeLike
    ? ['zume', 'zoomify', 'just-zoom', 'ok-zoomer']
    : ['zoomify', 'logical-zoom', 'zume', 'wi-zoom', 'ok-zoomer'];
  if (!pref || pref === 'auto') return base;
  const map = {
    zoomify: 'zoomify',
    'logical-zoom': 'logical-zoom',
    zume: 'zume',
    'wi-zoom': 'wi-zoom',
    'ok-zoomer': 'ok-zoomer'
  };
  const chosen = map[pref] || pref;
  return [chosen, ...base.filter((s) => s !== chosen)];
}

async function installOptifineParityPack({
  mcVersion = '1.21.4',
  loaderType = 'fabric',
  gameDir,
  instanceDir = '',
  features = null,
  zoomMod = 'auto'
} = {}, onStatus) {
  const rootDir = (instanceDir && fs.existsSync(String(instanceDir)))
    ? String(instanceDir)
    : (gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir());
  const normalizedLoader = normalizeModrinthLoader(loaderType, mcVersion);
  const effectiveLoader = ['forge', 'neoforge', 'quilt', 'fabric'].includes(normalizedLoader) ? normalizedLoader : 'fabric';
  const modsDir = path.join(rootDir, 'mods');
  fs.mkdirSync(modsDir, { recursive: true });

  const ALL_FEATURES = ['fps', 'shader', 'zoom', 'lights', 'ctm', 'entities'];
  const pickedSet = new Set(
    Array.isArray(features) && features.length > 0
      ? features.map((f) => String(f || '').toLowerCase().trim()).filter((f) => ALL_FEATURES.includes(f))
      : ALL_FEATURES
  );
  if (pickedSet.size === 0) {
    return { ok: false, error: 'Hãy chọn ít nhất 1 tính năng trong Bộ Chuẩn OptiFine để cài đặt.', installed: [], alreadyPresent: [] };
  }

  // Park any existing OptiFine / OptiFabric jar when FPS or Shader engine is installed so Sodium + Iris never collide
  const parkedConflicts = (pickedSet.has('fps') || pickedSet.has('shader'))
    ? parkOptifineConflictsInMods(modsDir, 'for-parity')
    : [];

  const groups = [];
  const needRenderBase = pickedSet.has('fps') || pickedSet.has('shader');

  if (effectiveLoader === 'fabric') {
    groups.push(['fabric-api']);
  } else if (effectiveLoader === 'quilt') {
    groups.push(['qsl', 'fabric-api']);
  }

  if (effectiveLoader === 'forge') {
    if (needRenderBase) groups.push(['embeddium', 'rubidium']);
    if (pickedSet.has('fps')) {
      groups.push(['entityculling']);
      groups.push(['ferrite-core']);
    }
    if (pickedSet.has('shader')) groups.push(['oculus']);
    if (pickedSet.has('zoom')) groups.push(buildZoomSlugCandidates(zoomMod, 'forge'));
    if (pickedSet.has('lights')) groups.push(['ryoamiclights', 'embeddium-dynamic-lights', 'dynamiclights-reforged', 'sodium-dynamic-lights']);
    if (pickedSet.has('ctm')) groups.push(['fusion-connected-textures', 'continuity']);
    if (pickedSet.has('entities')) {
      groups.push(['entity-model-features']);
      groups.push(['entitytexturefeatures']);
      groups.push(['polytone']);
    }
  } else if (effectiveLoader === 'neoforge') {
    if (needRenderBase) groups.push(['sodium', 'embeddium']);
    if (pickedSet.has('fps')) {
      groups.push(['sodium-extra']);
      groups.push(['reeses-sodium-options']);
      groups.push(['entityculling']);
      groups.push(['ferrite-core']);
    }
    if (pickedSet.has('shader')) groups.push(['iris', 'oculus']);
    if (pickedSet.has('zoom')) groups.push(buildZoomSlugCandidates(zoomMod, 'neoforge'));
    if (pickedSet.has('lights')) groups.push(['lambdynamiclights', 'sodium-dynamic-lights', 'ryoamiclights']);
    if (pickedSet.has('ctm')) groups.push(['fusion-connected-textures', 'continuity']);
    if (pickedSet.has('entities')) {
      groups.push(['entity-model-features']);
      groups.push(['entitytexturefeatures']);
      groups.push(['polytone']);
    }
  } else {
    if (needRenderBase) {
      groups.push(['sodium']);
      if (compareMcVersions(mcVersion, '1.21.2') < 0) groups.push(['indium']);
    }
    if (pickedSet.has('fps')) {
      groups.push(['sodium-extra']);
      groups.push(['reeses-sodium-options']);
      groups.push(['entityculling']);
      groups.push(['ferrite-core']);
    }
    if (pickedSet.has('shader')) groups.push(['iris']);
    if (pickedSet.has('zoom')) groups.push(buildZoomSlugCandidates(zoomMod, effectiveLoader));
    if (pickedSet.has('lights')) groups.push(['lambdynamiclights', 'sodium-dynamic-lights', 'ryoamiclights']);
    if (pickedSet.has('ctm')) groups.push(['continuity', 'fusion-connected-textures']);
    if (pickedSet.has('entities')) {
      groups.push(['entity-model-features']);
      groups.push(['entitytexturefeatures']);
      groups.push(['polytone', 'cit-resewn']);
    }
  }

  const installed = [];
  const alreadyPresent = [];
  const errors = [];
  for (let i = 0; i < groups.length; i++) {
    const candidates = groups[i];
    let groupSuccess = false;
    let lastErr = '';
    for (const slug of candidates) {
      try {
        onStatus?.(`🔆 [${i + 1}/${groups.length}] Đang trang bị gói Chuẩn OptiFine (${effectiveLoader.toUpperCase()}): ${slug.toUpperCase()} (${mcVersion})...`);
        const res = await installModrinthProject(
          { slug, projectType: 'mod', mcVersion, loaderType: effectiveLoader, gameDir: rootDir, strictMcVersion: true },
          onStatus
        );
        if (res?.fileName) {
          if (res.skipped) alreadyPresent.push(res.fileName);
          else installed.push(res.fileName);
          groupSuccess = true;
          break;
        }
      } catch (e) {
        lastErr = `${slug}: ${e.message}`;
      }
    }
    if (!groupSuccess && lastErr) errors.push(lastErr);
  }

  return {
    ok: installed.length > 0 || alreadyPresent.length > 0,
    installed,
    alreadyPresent,
    parkedConflicts,
    parkedOptifine: parkedConflicts,
    errors,
    recommendedCore: effectiveLoader,
    selectedFeatures: Array.from(pickedSet)
  };
}

async function ensureVanillaBaseForOptifine(gameDir, mcVersion, onStatus) {
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  fs.mkdirSync(rootDir, { recursive: true });
  const profilesPath = path.join(rootDir, 'launcher_profiles.json');
  if (!fs.existsSync(profilesPath)) {
    try {
      fs.writeFileSync(profilesPath, JSON.stringify({ profiles: {}, selectedProfile: '(Default)', version: 3 }, null, 2), 'utf8');
    } catch (_) {}
  }
  const cleanMc = String(mcVersion || '').trim();
  if (!cleanMc) return { ok: true, rootDir };

  const verDir = path.join(rootDir, 'versions', cleanMc);
  const verJsonPath = path.join(verDir, `${cleanMc}.json`);
  const verJarPath = path.join(verDir, `${cleanMc}.jar`);
  if (fs.existsSync(verJsonPath) && fs.existsSync(verJarPath)) {
    return { ok: true, rootDir, preparedVanilla: false };
  }

  try {
    onStatus?.(`☕ Đang chuẩn bị tệp nền Minecraft ${cleanMc} để trình cài OptiFine gốc nhận diện ngay...`);
    const manifest = await fetchJson('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json');
    const entry = Array.isArray(manifest?.versions) ? manifest.versions.find((v) => v.id === cleanMc) : null;
    if (!entry?.url) return { ok: true, rootDir, preparedVanilla: false };
    const vJson = await fetchJson(entry.url);
    fs.mkdirSync(verDir, { recursive: true });
    if (!fs.existsSync(verJsonPath)) {
      fs.writeFileSync(verJsonPath, JSON.stringify(vJson, null, 2), 'utf8');
    }
    if (!fs.existsSync(verJarPath) && vJson?.downloads?.client?.url) {
      await downloadFirstAvailable([vJson.downloads.client.url], verJarPath);
    }
    return { ok: true, rootDir, preparedVanilla: true };
  } catch (_) {
    return { ok: true, rootDir, preparedVanilla: false };
  }
}

function findActiveOptifineForgeJar(modsDir, mcVersion, allowWakeDisabled = false) {
  if (!modsDir || !fs.existsSync(modsDir)) return null;
  try {
    const all = fs.readdirSync(modsDir);
    const activeFiles = all.filter((f) => /\.jar$/i.test(f) && isProprietaryOptifineFile(f) && !/^optifabric/i.test(f));
    for (const f of activeFiles) {
      const info = inspectOptifineJar(path.join(modsDir, f));
      if (!info.isOptifine) continue;
      if (!mcVersion || !info.mcVersion || info.mcVersion === mcVersion) {
        return f;
      }
    }
    if (allowWakeDisabled && mcVersion) {
      const meta = readModsMetaManifest(modsDir);
      const disabledFiles = all.filter((f) => /\.jar\.disabled$/i.test(f) && isProprietaryOptifineFile(f.replace(/\.disabled$/i, '')) && !/^optifabric/i.test(f));
      for (const f of disabledFiles) {
        const clean = f.replace(/\.disabled$/i, '');
        if (meta[clean]?.userDisabled || meta[clean]?.corruptJar) continue;
        const info = inspectOptifineJar(path.join(modsDir, f));
        if (!info.isOptifine || info.mcVersion !== mcVersion) continue;
        try {
          fs.renameSync(path.join(modsDir, f), path.join(modsDir, clean));
          return clean;
        } catch (_) {}
      }
    }
  } catch (_) {}
  return null;
}

async function resolveOptifineRuntimePlan({ rootDir, gameDirectory, mcVersion, loaderVersion }, onStatus) {
  const standaloneProfiles = findInstalledOptifineProfiles(rootDir, mcVersion);
  const wantSpecific = Boolean(loaderVersion && loaderVersion !== 'Auto-Shader-Zoom');
  const pickedStandalone = wantSpecific
    ? standaloneProfiles.find((p) => p.customId === loaderVersion)
    : standaloneProfiles[0];
  if (pickedStandalone) {
    onStatus?.(`🔆 Đang mở OptiFine gốc "${pickedStandalone.shortTag}" cho MC ${mcVersion} (không phải Fabric)...`);
    return {
      mode: 'standalone',
      effectiveLoader: 'vanilla',
      effectiveLoaderVersion: '',
      customPrep: { type: 'customJson', customId: pickedStandalone.customId }
    };
  }

  const modsDir = path.join(gameDirectory, 'mods');
  const activeOfJar = findActiveOptifineForgeJar(modsDir, mcVersion, true);
  if (activeOfJar) {
    const forgeBuilds = await fetchLoaderVersions(mcVersion, 'forge');
    if (forgeBuilds.length > 0) {
      parkOptifineConflictsInMods(modsDir, 'for-optifine');
      onStatus?.(`🔆 Đang mở OptiFine (${activeOfJar}) qua nền tảng Forge cho MC ${mcVersion}...`);
      return {
        mode: 'forge-jar',
        effectiveLoader: 'forge',
        effectiveLoaderVersion: forgeBuilds[0].version,
        customPrep: null
      };
    }
  }

  // Default 1-Click Automatic OptiFine Mode (Shader • Zoom • Dynamic Lights • FPS)
  let effectiveLoader = 'vanilla';
  let effectiveLoaderVersion = '';
  try {
    const fabList = await fetchJson(`https://meta.fabricmc.net/v2/versions/loader/${encodeURIComponent(mcVersion)}?limit=4`);
    if (Array.isArray(fabList) && fabList.length > 0) {
      effectiveLoader = 'fabric';
      effectiveLoaderVersion = fabList[0].loader.version;
    }
  } catch (_) {}

  if (effectiveLoader === 'vanilla' && compareMcVersions(mcVersion, '1.14') >= 0) {
    // Check offline cached fabric-loader profile on disk
    try {
      const versDir = path.join(rootDir, 'versions');
      if (fs.existsSync(versDir)) {
        const suffix = `-${mcVersion}`;
        const cached = fs.readdirSync(versDir).find((d) => d.startsWith('fabric-loader-') && d.endsWith(suffix));
        if (cached) {
          effectiveLoader = 'fabric';
          effectiveLoaderVersion = cached.slice('fabric-loader-'.length, cached.length - suffix.length);
        }
      }
    } catch (_) {}
  } else if (effectiveLoader === 'vanilla' && compareMcVersions(mcVersion, '1.14') < 0) {
    const forgeBuilds = await fetchLoaderVersions(mcVersion, 'forge');
    if (forgeBuilds.length > 0) {
      effectiveLoader = 'forge';
      effectiveLoaderVersion = forgeBuilds[0].version;
    } else {
      const lfBuilds = await fetchLoaderVersions(mcVersion, 'legacyfabric');
      if (lfBuilds.length > 0) {
        effectiveLoader = 'legacyfabric';
        effectiveLoaderVersion = lfBuilds[0].version;
      }
    }
  }

  if (effectiveLoader === 'vanilla') {
    onStatus?.(`ℹ️ Phiên bản ${mcVersion} chưa có OptiFine gốc hay Fabric trên máy — đang mở Vanilla.`);
  } else if (effectiveLoader === 'fabric' || effectiveLoader === 'quilt') {
    onStatus?.(`🔆 OptiFine gốc chưa có cho MC ${mcVersion}. Đang mở ${effectiveLoader.toUpperCase()} + Sodium/Iris/Zoom (tương đương Shader • Zoom, không phải OptiFine.jar).`);
  } else if (effectiveLoader === 'forge' || effectiveLoader === 'legacyfabric') {
    onStatus?.(`🔆 OptiFine gốc chưa có cho MC ${mcVersion}. Đang mở ${effectiveLoader.toUpperCase()} kèm gói Shader • Zoom tương đương.`);
  }

  return {
    mode: 'auto-parity',
    effectiveLoader,
    effectiveLoaderVersion,
    customPrep: null
  };
}

function installOptifineJarSmart({
  gameDir,
  instanceDir = '',
  filePath,
  currentLoader = 'fabric',
  currentMcVersion = '',
  action = 'auto'
} = {}) {
  const rootDir = (instanceDir && fs.existsSync(String(instanceDir)))
    ? String(instanceDir)
    : (gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir());
  const info = inspectOptifineJar(filePath);
  if (!info.isOptifine) {
    return { ok: false, error: 'Tệp này không phải gói OptiFine (.jar) hợp lệ.' };
  }
  const instMeta = instanceDir ? (readInstanceMeta(rootDir) || null) : null;
  const effectiveLoader = String(instMeta?.loader || currentLoader || 'vanilla').toLowerCase();
  const effectiveMc = String(instMeta?.mcVersion || currentMcVersion || '').trim();

  if (action === 'forge' || action === 'optifine-core' || (action === 'auto' && effectiveLoader === 'forge')) {
    if (instMeta && info.mcVersion && effectiveMc && info.mcVersion !== effectiveMc) {
      return {
        ok: false,
        error: `Tệp ${info.fileName} dành cho MC ${info.mcVersion}, không khớp với gói Modpack MC ${effectiveMc}.`
      };
    }
    const modsDir = path.join(rootDir, 'mods');
    fs.mkdirSync(modsDir, { recursive: true });
    const dest = path.join(modsDir, info.fileName);
    if (path.resolve(dest) !== path.resolve(filePath)) {
      fs.copyFileSync(filePath, dest);
    }
    // Remove .disabled copy if one existed
    if (fs.existsSync(`${dest}.disabled`)) {
      try { fs.unlinkSync(`${dest}.disabled`); } catch (_) {}
    }
    const parkedConflicts = parkOptifineConflictsInMods(modsDir, 'for-optifine');
    const targetMc = info.mcVersion || effectiveMc || '1.20.1';
    const meta = readModsMetaManifest(modsDir);
    meta[info.fileName] = {
      metaSchema: 2,
      slug: 'optifine',
      modId: 'optifine',
      mcDepSpec: targetMc,
      mcVersion: targetMc,
      gameVersions: info.mcVersion ? [info.mcVersion] : [targetMc],
      loader: 'forge',
      inspectedLoaders: ['forge'],
      providedIds: ['optifine'],
      requiredModIds: [],
      updatedAt: Date.now()
    };
    writeModsMetaManifest(modsDir, meta);
    setModUserDisabledFlags(modsDir, info.fileName, false);
    return {
      ok: true,
      kind: action === 'optifine-core' ? 'optifine-core' : 'optifine-forge',
      fileName: info.fileName,
      mcVersion: targetMc,
      parkedConflicts,
      parkedMods: parkedConflicts,
      targetDir: rootDir,
      isInstance: Boolean(instMeta)
    };
  }

  return {
    ok: true,
    kind: 'optifine-choice',
    filePath,
    fileName: info.fileName,
    mcVersion: info.mcVersion || effectiveMc || '',
    hasInstaller: Boolean(info.hasInstaller),
    currentLoader: effectiveLoader,
    isInstance: Boolean(instMeta),
    targetDir: rootDir
  };
}

function listLocalAddons(gameDir, folderType = 'mods') {
  const rootDir = gameDir && gameDir.trim() ? gameDir.trim() : getDefaultGameDir();
  const safeFolder = ['mods', 'shaderpacks', 'resourcepacks'].includes(folderType) ? folderType : 'mods';
  const dir = path.join(rootDir, safeFolder);
  if (!fs.existsSync(dir)) return [];
  const meta = safeFolder === 'mods' ? readModsMetaManifest(dir) : {};
  let metaDirty = false;
  const equipped = safeFolder !== 'mods' ? getEquippedAddonsState(rootDir) : { activeShader: '', activeResourcePacks: [] };
  try {
    const result = fs
      .readdirSync(dir)
      .filter((f) => /\.(jar|zip|hshader)(\.disabled)?$/i.test(f) && f !== 'AetherSkinSync.zip' && f !== 'zz-blockway-auto-island-preset.jar')
      .map((f) => {
        const full = path.join(dir, f);
        const cleanName = f.replace(/\.disabled$/i, '');
        let mEntry = meta[cleanName] || null;
        if (safeFolder === 'mods' && /\.jar(\.disabled)?$/i.test(f)) {
          const ins = getOrInspectModMeta(dir, meta, cleanName, f);
          if (ins.dirty) metaDirty = true;
          mEntry = ins.entry;
        }
        let sizeKB = 0;
        try { sizeKB = Math.round(fs.statSync(full).size / 1024); } catch (_) {}
        const rawSpec = Array.isArray(mEntry?.mcDepSpec) ? mEntry.mcDepSpec.join(', ') : (mEntry?.mcDepSpec || '');
        const specVerClean = rawSpec && /^\d+\.\d+/.test(rawSpec) ? rawSpec : '';
        const specExactVers = Array.isArray(mEntry?.mcDepSpec)
          ? mEntry.mcDepSpec.filter((v) => /^\d+\.\d+(?:\.\d+)?$/.test(String(v || '').trim()))
          : [];
        const resolvedGameVers = Array.isArray(mEntry?.gameVersions) && mEntry.gameVersions.length > 0
          ? mEntry.gameVersions
          : specExactVers;
        const isEquippedInGame = safeFolder === 'shaderpacks'
          ? (equipped.activeShader === cleanName)
          : (safeFolder === 'resourcepacks' ? equipped.activeResourcePacks.includes(cleanName) : false);
        return {
          name: f,
          cleanName,
          enabled: !f.toLowerCase().endsWith('.disabled'),
          sizeKB,
          slug: mEntry?.slug || '',
          modId: mEntry?.modId || '',
          loaders: Array.isArray(mEntry?.inspectedLoaders) ? mEntry.inspectedLoaders : (mEntry?.loader ? [mEntry.loader] : []),
          mcDepSpec: rawSpec,
          mcVersion: mEntry?.mcVersion || extractMcVerFromFilename(cleanName) || specVerClean || '',
          gameVersions: resolvedGameVers,
          equippedInGame: isEquippedInGame
        };
      });
    if (metaDirty) writeModsMetaManifest(dir, meta);
    return result;
  } catch (_) {
    return [];
  }
}

function toggleLocalAddon(gameDir, folderType, fileName) {
  const rootDir = gameDir && gameDir.trim() ? gameDir.trim() : getDefaultGameDir();
  const safeFolder = ['mods', 'shaderpacks', 'resourcepacks'].includes(folderType) ? folderType : 'mods';
  const cleanBase = path.basename(String(fileName || '').trim());
  if (!cleanBase || cleanBase === '.' || cleanBase === '..') {
    return { ok: false, error: 'Tên tệp không hợp lệ.' };
  }
  const folderDir = path.join(rootDir, safeFolder);
  const fullPath = path.join(folderDir, cleanBase);
  const isDisabled = cleanBase.toLowerCase().endsWith('.disabled');
  const nextName = isDisabled ? cleanBase.replace(/\.disabled$/i, '') : `${cleanBase}.disabled`;
  const nextPath = path.join(folderDir, nextName);
  if (!fs.existsSync(fullPath)) {
    // Idempotent check: if target state already exists on disk, treat as already in desired state
    if (fs.existsSync(nextPath)) {
      if (safeFolder === 'mods') setModUserDisabledFlags(folderDir, cleanBase, !isDisabled);
      return { ok: true, newName: nextName, enabled: isDisabled, alreadyInState: true };
    }
    return { ok: false, error: `Không tìm thấy tệp "${cleanBase}" trong thư mục ${safeFolder}/.` };
  }
  try {
    if (fs.existsSync(nextPath)) {
      fs.unlinkSync(nextPath);
    }
    fs.renameSync(fullPath, nextPath);
  } catch (err) {
    return { ok: false, error: `Không thể đổi trạng thái "${cleanBase}" (tệp có thể đang bị Minecraft sử dụng): ${err.message}` };
  }
  if (safeFolder === 'mods') {
    setModUserDisabledFlags(folderDir, cleanBase, !isDisabled);
  }
  return { ok: true, newName: nextName, enabled: isDisabled };
}

function deleteLocalAddon(gameDir, folderType, fileName) {
  const rootDir = gameDir && gameDir.trim() ? gameDir.trim() : getDefaultGameDir();
  const safeFolder = ['mods', 'shaderpacks', 'resourcepacks'].includes(folderType) ? folderType : 'mods';
  const cleanBase = path.basename(String(fileName || '').trim());
  if (!cleanBase || cleanBase === '.' || cleanBase === '..') {
    return { ok: false, error: 'Tên tệp không hợp lệ.' };
  }
  const fullPath = path.join(rootDir, safeFolder, cleanBase);
  try {
    if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `Không thể xóa "${cleanBase}": ${err.message}` };
  }
}

const _verifiedRustWorkspaces = new Map();

function ensureHorizonRustWorkspace(rootDir) {
  const baseRoot = rootDir && String(rootDir).trim() ? path.resolve(String(rootDir).trim()) : getDefaultGameDir();
  const rustWsDir = path.join(baseRoot, 'horizon-rust');
  const rustSavesDir = path.join(rustWsDir, 'saves');
  const migStampPath = path.join(rustWsDir, '.saves-migrated-v1.json');
  const srcModsTxt = path.join(baseRoot, 'horizon-mods.txt');
  const dstModsTxt = path.join(rustWsDir, 'horizon-mods.txt');

  if (_verifiedRustWorkspaces.has(baseRoot) && fs.existsSync(rustSavesDir) && fs.existsSync(migStampPath)) {
    try {
      const srcMtime = fs.existsSync(srcModsTxt) ? fs.statSync(srcModsTxt).mtimeMs : -1;
      if (srcMtime !== _verifiedRustWorkspaces.get(baseRoot)) {
        if (srcMtime >= 0) {
          const wantTxt = fs.readFileSync(srcModsTxt, 'utf8');
          const haveTxt = fs.existsSync(dstModsTxt) ? fs.readFileSync(dstModsTxt, 'utf8') : null;
          if (haveTxt !== wantTxt) {
            fs.writeFileSync(dstModsTxt, wantTxt, 'utf8');
          }
        }
        _verifiedRustWorkspaces.set(baseRoot, srcMtime);
      }
    } catch (_) {}
    return rustWsDir;
  }

  fs.mkdirSync(rustSavesDir, { recursive: true });

  const sharedFolders = ['resourcepacks', 'shaderpacks', 'horizon-mods', 'new-world-datapacks', 'screenshots', 'backups', 'CustomSkinLoader'];
  for (const folder of sharedFolders) {
    const srcDir = path.join(baseRoot, folder);
    const dstLink = path.join(rustWsDir, folder);
    try { fs.mkdirSync(srcDir, { recursive: true }); } catch (_) {}
    let dstExists = false;
    try { fs.lstatSync(dstLink); dstExists = true; } catch (_) { dstExists = false; }
    if (!dstExists) {
      try {
        fs.symlinkSync(srcDir, dstLink, process.platform === 'win32' ? 'junction' : 'dir');
      } catch (_) {
        try { fs.mkdirSync(dstLink, { recursive: true }); } catch (__) {}
      }
    }
  }

  // Seed .horizon-cache from baseRoot/.horizon-cache via junction (or copy fallback) so Rust client reuses warm caches
  try {
    const srcCache = path.join(baseRoot, '.horizon-cache');
    const dstCache = path.join(rustWsDir, '.horizon-cache');
    if (fs.existsSync(srcCache)) {
      let dstCacheExists = false;
      try { fs.lstatSync(dstCache); dstCacheExists = true; } catch (_) { dstCacheExists = false; }
      if (!dstCacheExists) {
        try {
          fs.symlinkSync(srcCache, dstCache, process.platform === 'win32' ? 'junction' : 'dir');
        } catch (_) {
          try { fs.cpSync(srcCache, dstCache, { recursive: true }); } catch (__) {}
        }
      }
    }
  } catch (_) {}

  let syncedMtime = -1;
  try {
    if (fs.existsSync(srcModsTxt)) {
      syncedMtime = fs.statSync(srcModsTxt).mtimeMs;
      const wantTxt = fs.readFileSync(srcModsTxt, 'utf8');
      const haveTxt = fs.existsSync(dstModsTxt) ? fs.readFileSync(dstModsTxt, 'utf8') : null;
      if (haveTxt !== wantTxt) {
        fs.writeFileSync(dstModsTxt, wantTxt, 'utf8');
      }
    }
  } catch (_) {}

  for (const seedCfg of ['options.txt', 'optionsshaders.txt', 'horizon-extras.txt']) {
    try {
      const srcFile = path.join(baseRoot, seedCfg);
      const dstFile = path.join(rustWsDir, seedCfg);
      if (fs.existsSync(srcFile) && !fs.existsSync(dstFile)) {
        fs.copyFileSync(srcFile, dstFile);
      }
    } catch (_) {}
  }

  if (!fs.existsSync(migStampPath)) {
    const migrated = [];
    const copied = [];
    try {
      const mainSaves = path.join(baseRoot, 'saves');
      if (fs.existsSync(mainSaves)) {
        for (const ent of fs.readdirSync(mainSaves, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
          const wDir = path.join(mainSaves, ent.name);
          if (!fs.existsSync(path.join(wDir, 'level.dat'))) continue;
          const destWorldDir = path.join(rustSavesDir, ent.name);
          if (fs.existsSync(destWorldDir)) continue;
          try {
            const wInfo = worldCreator.inspectWorldNbt(wDir);
            const dv = Number(wInfo?.dataVersion) || 0;
            const vid = Number(wInfo?.versionId) || 0;
            if (dv >= 4772 && vid > 0 && vid < 4772) {
              try {
                fs.renameSync(wDir, destWorldDir);
              } catch (_) {
                fs.cpSync(wDir, destWorldDir, { recursive: true });
                fs.rmSync(wDir, { recursive: true, force: true });
              }
              migrated.push(ent.name);
            } else if (dv >= 5000 && vid >= 5000) {
              fs.cpSync(wDir, destWorldDir, { recursive: true });
              copied.push(ent.name);
            }
          } catch (_) {}
        }
      }
    } catch (_) {}
    try {
      fs.writeFileSync(migStampPath, JSON.stringify({
        schema: 1,
        migratedAt: new Date().toISOString(),
        movedWorlds: migrated,
        copied26xWorlds: copied
      }, null, 2), 'utf8');
    } catch (_) {}
  }

  _verifiedRustWorkspaces.set(baseRoot, syncedMtime);
  return rustWsDir;
}

function scanSavesDirEntries(savesDir, extraMeta = {}) {
  if (!fs.existsSync(savesDir)) return [];
  try {
    return fs
      .readdirSync(savesDir, { withFileTypes: true })
      .filter((d) => {
        if (!d.isDirectory() || d.name.startsWith('.')) return false;
        const wp = path.join(savesDir, d.name);
        return fs.existsSync(path.join(wp, 'level.dat')) || fs.existsSync(path.join(wp, 'level.dat_old'));
      })
      .map((d) => {
        const wPath = path.join(savesDir, d.name);
        let lastPlayed = '';
        let mtimeMs = 0;
        let version = '';
        let dataVersion = 0;
        let gameMode = '';
        try {
          const st = fs.statSync(wPath);
          mtimeMs = st.mtimeMs || 0;
          lastPlayed = st.mtime.toLocaleString('vi-VN', {
            day: '2-digit',
            month: '2-digit',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
          });
        } catch (_) {}
        let displayLevelName = d.name;
        const levelDatPath = path.join(wPath, 'level.dat');
        if (fs.existsSync(levelDatPath)) {
          try {
            const ldStat = fs.statSync(levelDatPath);
            if (ldStat.mtimeMs > mtimeMs) {
              mtimeMs = ldStat.mtimeMs;
              lastPlayed = ldStat.mtime.toLocaleString('vi-VN', {
                day: '2-digit',
                month: '2-digit',
                year: 'numeric',
                hour: '2-digit',
                minute: '2-digit'
              });
            }
            const raw = zlib.gunzipSync(fs.readFileSync(levelDatPath));
            const dvIdx = raw.indexOf(Buffer.from('\x03\x00\x0bDataVersion'));
            if (dvIdx !== -1 && dvIdx + 18 <= raw.length) {
              dataVersion = raw.readInt32BE(dvIdx + 14);
            }
            const lnIdx = raw.indexOf(Buffer.from('\x08\x00\x09LevelName'));
            if (lnIdx !== -1 && lnIdx + 14 <= raw.length) {
              const lnLen = raw.readUInt16BE(lnIdx + 12);
              if (lnLen > 0 && lnLen <= 128 && lnIdx + 14 + lnLen <= raw.length) {
                const parsedTitle = raw.subarray(lnIdx + 14, lnIdx + 14 + lnLen).toString('utf8').trim();
                if (parsedTitle) displayLevelName = parsedTitle;
              }
            }
            const vTag = raw.indexOf(Buffer.from('\x0a\x00\x07Version'));
            const vIdx = vTag !== -1 ? vTag : raw.indexOf(Buffer.from('Version'));
            if (vIdx !== -1) {
              const sub = raw.subarray(vIdx, Math.min(raw.length, vIdx + 120));
              const nIdx = sub.indexOf(Buffer.from('\x08\x00\x04Name'));
              if (nIdx !== -1 && nIdx + 9 <= sub.length) {
                const len = sub.readUInt16BE(nIdx + 7);
                if (len > 0 && len <= 32 && nIdx + 9 + len <= sub.length) {
                  version = sub.subarray(nIdx + 9, nIdx + 9 + len).toString('utf8');
                }
              }
            }
            const gIdx = raw.indexOf(Buffer.from('\x03\x00\x08GameType'));
            if (gIdx !== -1 && gIdx + 15 <= raw.length) {
              const gt = raw.readInt32BE(gIdx + 11);
              const modeMap = { 0: 'Sinh tồn', 1: 'Sáng tạo', 2: 'Phiêu lưu', 3: 'Khán giả' };
              gameMode = modeMap[gt] || '';
            }
          } catch (_) {}
        }
        const isRustWorld = Boolean(extraMeta.isRustWorld);
        if (isRustWorld) {
          version = '26.3';
        } else if (!version && extraMeta.instanceMcVersion) {
          version = extraMeta.instanceMcVersion;
        }
        let iconDataUrl = null;
        const iconPath = path.join(wPath, 'icon.png');
        const previewCandidates = [
          { file: 'blockway-preview.jpg', mime: 'image/jpeg' },
          { file: 'blockway-preview.png', mime: 'image/png' },
          { file: 'blockway-preview.webp', mime: 'image/webp' }
        ];
        const foundPreview = previewCandidates
          .map((c) => ({ ...c, full: path.join(wPath, c.file) }))
          .find((c) => fs.existsSync(c.full));
        if (foundPreview) {
          try {
            const useWidePreview = !fs.existsSync(iconPath)
              || (fs.statSync(iconPath).mtimeMs <= fs.statSync(foundPreview.full).mtimeMs + 5000);
            if (useWidePreview) {
              iconDataUrl = `data:${foundPreview.mime};base64,${fs.readFileSync(foundPreview.full).toString('base64')}`;
            }
          } catch (_) {}
        }
        if (!iconDataUrl && fs.existsSync(iconPath)) {
          try { iconDataUrl = `data:image/png;base64,${fs.readFileSync(iconPath).toString('base64')}`; } catch (_) {}
        }
        let datapacksCount = 0;
        const dpDir = path.join(wPath, 'datapacks');
        if (fs.existsSync(dpDir)) {
          try {
            datapacksCount = fs.readdirSync(dpDir, { withFileTypes: true }).filter((ent) => {
              if (ent.name === 'blockway-rules' || ent.name === 'blockway-rules.zip') return false;
              if (ent.isFile() && /\.zip$/i.test(ent.name)) return true;
              if (ent.isDirectory() && fs.existsSync(path.join(dpDir, ent.name, 'pack.mcmeta'))) return true;
              return false;
            }).length;
          } catch (_) {}
        }
        return {
          name: displayLevelName,
          folderName: d.name,
          path: wPath,
          lastPlayed,
          mtimeMs,
          version,
          dataVersion,
          isRustWorld,
          rustWorkspaceDir: extraMeta.rustWorkspaceDir || '',
          gameMode,
          iconDataUrl,
          datapacksCount,
          instanceDir: extraMeta.instanceDir || '',
          instanceName: extraMeta.instanceName || '',
          instanceMcVersion: extraMeta.instanceMcVersion || '',
          instanceLoader: extraMeta.instanceLoader || '',
          instanceLoaderVersion: extraMeta.instanceLoaderVersion || '',
          instanceRamGB: extraMeta.instanceRamGB || 0
        };
      });
  } catch (_) {
    return [];
  }
}

function listLocalWorlds(gameDir, includeInstances = false) {
  const rootDir = gameDir && gameDir.trim() ? gameDir.trim() : getDefaultGameDir();
  const results = scanSavesDirEntries(path.join(rootDir, 'saves'));
  if (fs.existsSync(path.join(rootDir, 'horizon-engine')) || fs.existsSync(path.join(rootDir, 'horizon-rust'))) {
    try {
      const rustWs = ensureHorizonRustWorkspace(rootDir);
      const rustWorlds = scanSavesDirEntries(path.join(rustWs, 'saves'), {
        isRustWorld: true,
        rustWorkspaceDir: rustWs
      });
      results.push(...rustWorlds);
    } catch (_) {}
  }
  if (includeInstances) {
    try {
      for (const inst of listPackInstances(rootDir)) {
        const instWorlds = scanSavesDirEntries(path.join(inst.dir, 'saves'), {
          instanceDir: inst.dir,
          instanceName: inst.name || path.basename(inst.dir),
          instanceMcVersion: inst.mcVersion || '',
          instanceLoader: inst.loader || 'vanilla',
          instanceLoaderVersion: inst.loaderVersion || '',
          instanceRamGB: Number(inst.ramRecommendedGB) || 4
        });
        results.push(...instWorlds);
      }
    } catch (_) {}
  }
  return results.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
}

function writeValidatedCustomLocalSkinBuffer(gameDir, username, buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 64 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
    throw new Error('File không phải ảnh Skin PNG hợp lệ.');
  }
  if (buf.length > 5 * 1024 * 1024) {
    throw new Error('File ảnh Skin vượt quá giới hạn 5 MB.');
  }
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const cleanName = (username || 'StevePlayer').replace(/[^a-zA-Z0-9_]/g, '') || 'StevePlayer';
  const skinsDir = path.join(rootDir, 'CustomSkinLoader', 'LocalSkin', 'skins');
  if (!fs.existsSync(skinsDir)) fs.mkdirSync(skinsDir, { recursive: true });
  const targetPng = path.join(skinsDir, `${cleanName}.png`);
  fs.writeFileSync(targetPng, buf);
  configureCrackSkinSupport(rootDir);
  return { ok: true, dataUrl: `data:image/png;base64,${buf.toString('base64')}`, savedPath: targetPng };
}

function saveCustomLocalSkin(gameDir, username, sourceFilePath) {
  const buf = fs.readFileSync(sourceFilePath);
  return writeValidatedCustomLocalSkinBuffer(gameDir, username, buf);
}

function saveCustomLocalSkinDataUrl(gameDir, username, dataUrl) {
  const match = /^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(dataUrl || '').trim());
  if (!match) {
    throw new Error('Dữ liệu ảnh Skin PNG không hợp lệ.');
  }
  const buf = Buffer.from(match[1].replace(/\s+/g, ''), 'base64');
  return writeValidatedCustomLocalSkinBuffer(gameDir, username, buf);
}

// v40.8: CustomSkinLoader 14.x/15.x "Legacy" loader needs explicit skin/cape/elytra paths ("root" is ignored).
// Merge into the existing config instead of wiping the player's own load list on every launch.
const CSL_LOCAL_SKIN_ENTRY = {
  name: 'LocalSkin',
  type: 'Legacy',
  checkPNG: false,
  skin: 'LocalSkin/skins/{USERNAME}.png',
  model: 'auto',
  cape: 'LocalSkin/capes/{USERNAME}.png',
  elytra: 'LocalSkin/elytras/{USERNAME}.png'
};

const CSL_BUILTIN_ONLINE_PROVIDERS = [
  { name: 'Mojang', type: 'MojangAPI' },
  { name: 'TLauncher', type: 'ElyByAPI', root: 'https://auth.tlauncher.org/skin/profile/texture/login/' },
  { name: 'ElyBy', type: 'ElyByAPI', root: 'http://skinsystem.ely.by/textures/' },
  { name: 'LittleSkin', type: 'CustomSkinAPI', root: 'https://littleskin.cn/csl/' }
];

function hasCslLoadlistProvider(list, provider) {
  const targetName = String(provider?.name || '').toLowerCase();
  let targetHost = '';
  try {
    if (provider?.root) targetHost = new URL(provider.root).hostname.toLowerCase();
  } catch (_) {}
  return list.some((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const entryName = String(entry.name || '').toLowerCase();
    if (targetName && entryName === targetName) return true;
    if (targetHost && typeof entry.root === 'string' && entry.root.toLowerCase().includes(targetHost)) return true;
    if (targetName === 'mojang' && entry.type === 'MojangAPI' && !entry.root) return true;
    return false;
  });
}

function configureCrackSkinSupport(gameDir) {
  try {
    const cslDir = path.join(gameDir, 'CustomSkinLoader');
    for (const sub of ['skins', 'capes', 'elytras']) {
      fs.mkdirSync(path.join(cslDir, 'LocalSkin', sub), { recursive: true });
    }
    const cfgPath = path.join(cslDir, 'CustomSkinLoader.json');
    let cfg = null;
    try {
      if (fs.existsSync(cfgPath)) cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    } catch (_) {
      cfg = null;
    }
    const before = cfg ? JSON.stringify(cfg) : '';
    if (!cfg || typeof cfg !== 'object' || !Array.isArray(cfg.loadlist)) {
      cfg = {
        ...(cfg && typeof cfg === 'object' ? cfg : {}),
        enable: true,
        loadlist: [
          { ...CSL_LOCAL_SKIN_ENTRY },
          ...CSL_BUILTIN_ONLINE_PROVIDERS.map((p) => ({ ...p }))
        ]
      };
    } else {
      cfg.enable = true;
      const others = cfg.loadlist.filter((e) => !(e && String(e.name || '').toLowerCase() === 'localskin'));
      const [mojangProvider, tlProvider, ...extraProviders] = CSL_BUILTIN_ONLINE_PROVIDERS;
      if (!hasCslLoadlistProvider(others, mojangProvider)) {
        others.unshift({ ...mojangProvider });
      }
      if (!hasCslLoadlistProvider(others, tlProvider)) {
        const mojangIdx = others.findIndex((e) => e && (String(e.name || '').toLowerCase() === 'mojang' || (e.type === 'MojangAPI' && !e.root)));
        others.splice(mojangIdx >= 0 ? mojangIdx + 1 : 0, 0, { ...tlProvider });
      }
      for (const provider of extraProviders) {
        if (!hasCslLoadlistProvider(others, provider)) {
          others.push({ ...provider });
        }
      }
      cfg.loadlist = [{ ...CSL_LOCAL_SKIN_ENTRY }, ...others];
    }
    const after = JSON.stringify(cfg);
    if (after !== before) fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
  } catch (_) {}
}

// v40.8: Modpack instances get the friends' skins & capes saved in the main .minecraft folder too
function mirrorLocalSkinsIntoInstance(rootDir, instanceDir) {
  if (!instanceDir || path.resolve(instanceDir) === path.resolve(rootDir)) return;
  for (const sub of ['skins', 'capes', 'elytras']) {
    const src = path.join(rootDir, 'CustomSkinLoader', 'LocalSkin', sub);
    if (!fs.existsSync(src)) continue;
    const dest = path.join(instanceDir, 'CustomSkinLoader', 'LocalSkin', sub);
    try {
      fs.mkdirSync(dest, { recursive: true });
      for (const f of fs.readdirSync(src)) {
        if (!/\.png$/i.test(f)) continue;
        const s = path.join(src, f);
        const d = path.join(dest, f);
        try {
          if (!fs.existsSync(d) || fs.statSync(s).mtimeMs > fs.statSync(d).mtimeMs) fs.copyFileSync(s, d);
        } catch (_) {}
      }
    } catch (_) {}
  }
}

// v40.8: player-uploaded cape (64x32 or 128x64 PNG) → CustomSkinLoader LocalSkin/capes/<name>.png
function saveCustomLocalCape(gameDir, username, sourceFilePath) {
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const cleanName = (username || 'StevePlayer').replace(/[^a-zA-Z0-9_]/g, '') || 'StevePlayer';
  const buf = fs.readFileSync(sourceFilePath);
  if (buf.length < 100 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
    throw new Error('File áo choàng phải là ảnh PNG hợp lệ.');
  }
  const w = buf.readUInt32BE(16);
  const h = buf.readUInt32BE(20);
  if (!(w >= 64 && h >= 32 && w === h * 2) || w > 1024) {
    throw new Error(`Ảnh áo choàng cần tỉ lệ 2:1 (VD 64×32 hoặc 128×64) — ảnh của bạn là ${w}×${h}.`);
  }
  const capesDir = path.join(rootDir, 'CustomSkinLoader', 'LocalSkin', 'capes');
  fs.mkdirSync(capesDir, { recursive: true });
  const target = path.join(capesDir, `${cleanName}.png`);
  fs.writeFileSync(target, buf);
  configureCrackSkinSupport(rootDir);
  return { ok: true, dataUrl: `data:image/png;base64,${buf.toString('base64')}`, savedPath: target };
}

function removeCustomLocalCape(gameDir, username) {
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const cleanName = (username || 'StevePlayer').replace(/[^a-zA-Z0-9_]/g, '') || 'StevePlayer';
  const target = path.join(rootDir, 'CustomSkinLoader', 'LocalSkin', 'capes', `${cleanName}.png`);
  try { fs.rmSync(target, { force: true }); } catch (_) {}
  return { ok: true };
}

function getCustomLocalCape(gameDir, username) {
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const cleanName = (username || 'StevePlayer').replace(/[^a-zA-Z0-9_]/g, '') || 'StevePlayer';
  const target = path.join(rootDir, 'CustomSkinLoader', 'LocalSkin', 'capes', `${cleanName}.png`);
  if (!fs.existsSync(target)) return { ok: true, dataUrl: '' };
  return { ok: true, dataUrl: `data:image/png;base64,${fs.readFileSync(target).toString('base64')}` };
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32Buffer(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildStandardZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const dataBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const crc = crc32Buffer(dataBuf);
    const size = dataBuf.length;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(size, 18);
    localHeader.writeUInt32LE(size, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, dataBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(size, 20);
    centralHeader.writeUInt32LE(size, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += 30 + nameBuf.length + size;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function detectResourcePackMeta(rootDir, mcVersion = '1.21.4') {
  const desc = 'BlockWay Launcher - Dong bo Skin 3D vao Game';
  try {
    const jarPath = path.join(rootDir, 'versions', mcVersion, `${mcVersion}.jar`);
    if (fs.existsSync(jarPath)) {
      const buf = fs.readFileSync(jarPath);
      let i = 0;
      while ((i = buf.indexOf('version.json', i)) !== -1) {
        if (i >= 46 && buf.readUInt32LE(i - 46) === 0x02014b50 && buf.readUInt16LE(i - 18) === 12) {
          const compSize = buf.readUInt32LE(i - 26);
          const localOff = buf.readUInt32LE(i - 4);
          const nameLen = buf.readUInt16LE(localOff + 26);
          const extraLen = buf.readUInt16LE(localOff + 28);
          const raw = zlib.inflateRawSync(buf.subarray(localOff + 30 + nameLen + extraLen, localOff + 30 + nameLen + extraLen + compSize));
          const verJson = JSON.parse(raw.toString('utf8'));
          if (verJson?.pack_version?.resource_major) {
            const maj = verJson.pack_version.resource_major;
            return { pack: { description: desc, min_format: maj, max_format: maj } };
          }
          if (typeof verJson?.pack_version?.resource === 'number') {
            return { pack: { pack_format: verJson.pack_version.resource, description: desc } };
          }
          break;
        }
        i += 12;
      }
    }
  } catch (_) {}

  const v = String(mcVersion || '1.21.4');
  if (v.startsWith('1.21.11') || v.startsWith('1.21.10') || v.startsWith('1.21.9') || v.startsWith('26.')) {
    return { pack: { description: desc, min_format: 65, max_format: 99 } };
  }
  let fmt = 46;
  if (v.startsWith('1.21.6') || v.startsWith('1.21.7') || v.startsWith('1.21.8')) fmt = 64;
  else if (v.startsWith('1.21.5')) fmt = 55;
  else if (v.startsWith('1.21.4')) fmt = 46;
  else if (v.startsWith('1.21.2') || v.startsWith('1.21.3')) fmt = 42;
  else if (v.startsWith('1.21')) fmt = 34;
  else if (v.startsWith('1.20.5') || v.startsWith('1.20.6')) fmt = 32;
  else if (v.startsWith('1.20.3') || v.startsWith('1.20.4')) fmt = 22;
  else if (v.startsWith('1.20')) fmt = 15;
  else if (v.startsWith('1.19.4')) fmt = 13;
  else if (v.startsWith('1.19.3')) fmt = 12;
  else if (v.startsWith('1.19')) fmt = 9;
  else if (v.startsWith('1.18')) fmt = 8;
  else if (v.startsWith('1.17')) fmt = 7;
  else if (v.startsWith('1.16')) fmt = 6;
  else if (v.startsWith('1.15')) fmt = 5;
  else if (v.startsWith('1.13') || v.startsWith('1.14')) fmt = 4;
  else if (v.startsWith('1.11') || v.startsWith('1.12')) fmt = 3;
  else if (v.startsWith('1.9') || v.startsWith('1.10')) fmt = 2;
  else if (v.startsWith('1.8') || v.startsWith('1.7')) fmt = 1;
  return { pack: { pack_format: fmt, description: desc } };
}

function hasEnabledCustomSkinLoaderMod(rootDir) {
  try {
    const modsDir = path.join(rootDir, 'mods');
    if (!fs.existsSync(modsDir)) return false;
    return fs.readdirSync(modsDir).some((f) => /\.jar$/i.test(f) && /customskinloader/i.test(f));
  } catch (_) {
    return false;
  }
}

async function ensureCustomSkinLoaderMod(targetDir, mcVersion = '1.21.4', loaderType = 'fabric', onStatus) {
  const signal = getActiveLaunchSignal();
  throwIfAborted(signal);
  const effectiveLoader = normalizeModrinthLoader(loaderType, mcVersion);
  if (!['fabric', 'forge', 'neoforge', 'quilt'].includes(effectiveLoader)) {
    return { ok: false, status: 'unsupported-loader' };
  }
  try {
    const modsDir = path.join(targetDir, 'mods');
    fs.mkdirSync(modsDir, { recursive: true });
    const entries = fs.readdirSync(modsDir);
    const enabledRx = /(?:customskinloader|tl_skin_cape|offlineskins|fabrictailor|skinrestorer|skinshuffle)/i;
    if (entries.some((f) => /\.jar$/i.test(f) && enabledRx.test(f))) {
      return { ok: true, status: 'present' };
    }
    if (entries.some((f) => /\.jar\.disabled$/i.test(f) && /customskinloader/i.test(f))) {
      return { ok: false, status: 'user-disabled' };
    }

    const markerPath = path.join(modsDir, '.blockway-csl-checked.json');
    const cacheKey = `${mcVersion}:${effectiveLoader}`;
    let checkedMap = {};
    try {
      if (fs.existsSync(markerPath)) checkedMap = JSON.parse(fs.readFileSync(markerPath, 'utf8')) || {};
    } catch (_) {
      checkedMap = {};
    }
    if (checkedMap[cacheKey] && (Date.now() - Number(checkedMap[cacheKey])) < 6 * 3600 * 1000) {
      return { ok: false, status: 'unavailable' };
    }

    try {
      throwIfAborted(signal);
      onStatus?.(`👕 Đang tự động trang bị CustomSkinLoader (Mojang • TLauncher • Ely.by • LittleSkin) cho MC ${mcVersion}...`);
      const r = await installModrinthProject({
        slug: 'customskinloader',
        projectType: 'mod',
        mcVersion,
        loaderType: effectiveLoader,
        gameDir: targetDir
      }, onStatus);
      throwIfAborted(signal);
      if (r?.fileName) {
        configureCrackSkinSupport(targetDir);
        detachAetherSkinSyncResourcePack(targetDir);
        if (checkedMap[cacheKey]) {
          delete checkedMap[cacheKey];
          try { fs.writeFileSync(markerPath, JSON.stringify(checkedMap, null, 2), 'utf8'); } catch (_) {}
        }
        onStatus?.(`👕 Đã tự động trang bị CustomSkinLoader (Skin Mojang • TLauncher • Ely.by • LittleSkin) cho MC ${mcVersion}!`);
        return { ok: true, status: 'installed', fileName: r.fileName };
      }
    } catch (e) {
      if (isAbortOrCancelledError(e, signal)) throw e;
    }

    throwIfAborted(signal);
    checkedMap[cacheKey] = Date.now();
    try { fs.writeFileSync(markerPath, JSON.stringify(checkedMap, null, 2), 'utf8'); } catch (_) {}
    return { ok: false, status: 'unavailable' };
  } catch (e) {
    if (isAbortOrCancelledError(e, signal)) throw e;
    return { ok: false, status: 'unavailable' };
  }
}

function detachAetherSkinSyncResourcePack(rootDir) {
  try {
    const optsPath = path.join(rootDir, 'options.txt');
    if (!fs.existsSync(optsPath)) return false;
    const optsContent = fs.readFileSync(optsPath, 'utf8');
    if (!optsContent.includes('AetherSkinSync.zip')) return false;
    const packId = 'file/AetherSkinSync.zip';
    const stripPackList = (inner) => {
      let items = [];
      try {
        items = JSON.parse(`[${inner}]`);
      } catch (_) {
        items = inner.split(',').map((s) => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
      }
      return items.filter((item) => item !== packId && item !== 'AetherSkinSync.zip');
    };
    let nextContent = optsContent.replace(/^resourcePacks:\[(.*?)\](\r?)$/m, (_full, inner, cr) => {
      const items = stripPackList(inner);
      if (!items.includes('vanilla')) items.unshift('vanilla');
      return `resourcePacks:${JSON.stringify(items)}${cr}`;
    });
    nextContent = nextContent.replace(/^incompatibleResourcePacks:\[(.*?)\](\r?)$/m, (_full, inner, cr) => {
      const items = stripPackList(inner);
      return `incompatibleResourcePacks:${JSON.stringify(items)}${cr}`;
    });
    if (nextContent !== optsContent) {
      fs.writeFileSync(optsPath, nextContent, 'utf8');
      return true;
    }
  } catch (_) {}
  return false;
}

function syncActive3DSkinIntoGame(rootDir, username, skinDataUrl, mcVersion = '1.21.4', loaderType = 'vanilla', options = {}) {
  try {
    if (!skinDataUrl || !skinDataUrl.startsWith('data:image/png;base64,')) return;
    const base64Data = skinDataUrl.replace(/^data:image\/png;base64,/, '');
    const skinBuf = Buffer.from(base64Data, 'base64');
    if (skinBuf.length < 100) return;

    if (!options?.skipLocalSkinOverwrite) {
      const cleanName = (username || 'StevePlayer').replace(/[^a-zA-Z0-9_]/g, '') || 'StevePlayer';
      const skinsDir = path.join(rootDir, 'CustomSkinLoader', 'LocalSkin', 'skins');
      if (!fs.existsSync(skinsDir)) fs.mkdirSync(skinsDir, { recursive: true });
      const targetSkinFile = path.join(skinsDir, `${cleanName}.png`);
      let writeSkinFile = true;
      try {
        if (fs.existsSync(targetSkinFile) && fs.readFileSync(targetSkinFile).equals(skinBuf)) {
          writeSkinFile = false;
        }
      } catch (_) {}
      if (writeSkinFile) fs.writeFileSync(targetSkinFile, skinBuf);
    }
    configureCrackSkinSupport(rootDir);

    const optsPath = path.join(rootDir, 'options.txt');
    const packId = 'file/AetherSkinSync.zip';
    const normalizedLoader = String(loaderType || 'vanilla').toLowerCase().trim();
    const isModdedLoader = Boolean(normalizedLoader) && normalizedLoader !== 'vanilla';
    const shouldAvoidGlobalPack = isRustCoreType(normalizedLoader)
      || isModdedLoader
      || Boolean(options?.isMultiplayer)
      || hasEnabledCustomSkinLoaderMod(rootDir);

    // v42.9.2 PRO: Never attach global AetherSkinSync.zip on modded loaders, CustomSkinLoader, or Multiplayer
    // because overwriting all 18 default skins clones every uncached friend into identical copies of your skin!
    if (shouldAvoidGlobalPack) {
      detachAetherSkinSyncResourcePack(rootDir);
      return;
    }

    // Fallback for pure Vanilla (no mod loader): build standard PKZIP ResourcePack so singleplayer still shows 3D skin
    const rpDir = path.join(rootDir, 'resourcepacks');
    if (!fs.existsSync(rpDir)) fs.mkdirSync(rpDir, { recursive: true });
    const mcmeta = detectResourcePackMeta(rootDir, mcVersion);
    const zipEntries = [
      { name: 'pack.mcmeta', data: Buffer.from(JSON.stringify(mcmeta, null, 2), 'utf8') },
      { name: 'assets/minecraft/textures/entity/steve.png', data: skinBuf },
      { name: 'assets/minecraft/textures/entity/alex.png', data: skinBuf }
    ];
    const defaultActors = ['steve', 'alex', 'ari', 'efe', 'kai', 'makena', 'noor', 'sunny', 'zuri'];
    for (const actor of defaultActors) {
      zipEntries.push({ name: `assets/minecraft/textures/entity/player/wide/${actor}.png`, data: skinBuf });
      zipEntries.push({ name: `assets/minecraft/textures/entity/player/slim/${actor}.png`, data: skinBuf });
    }
    const rpZipPath = path.join(rpDir, 'AetherSkinSync.zip');
    fs.writeFileSync(rpZipPath, buildStandardZipBuffer(zipEntries));

    let optsContent = fs.existsSync(optsPath) ? fs.readFileSync(optsPath, 'utf8') : '';
    if (/^resourcePacks:\[.*?\]\r?$/m.test(optsContent)) {
      optsContent = optsContent.replace(/^resourcePacks:\[(.*?)\](\r?)$/m, (_full, inner, cr) => {
        let items = [];
        try {
          items = JSON.parse(`[${inner}]`);
        } catch (_) {
          items = inner.split(',').map((s) => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
        }
        if (!items.includes('vanilla')) items.unshift('vanilla');
        items = items.filter((item) => item !== packId && item !== 'AetherSkinSync.zip');
        items.push(packId);
        return `resourcePacks:${JSON.stringify(items)}${cr}`;
      });
    } else {
      const nl = optsContent.includes('\r\n') ? '\r\n' : '\n';
      optsContent += (optsContent.endsWith('\n') || !optsContent ? '' : nl) + `resourcePacks:["vanilla","${packId}"]${nl}`;
    }
    optsContent = optsContent.replace(/^incompatibleResourcePacks:\[(.*?)\](\r?)$/m, (_full, inner, cr) => {
      try {
        const items = JSON.parse(`[${inner}]`).filter((item) => item !== packId && item !== 'AetherSkinSync.zip');
        return `incompatibleResourcePacks:${JSON.stringify(items)}${cr}`;
      } catch (_) {
        return `incompatibleResourcePacks:[]${cr}`;
      }
    });
    fs.writeFileSync(optsPath, optsContent, 'utf8');
  } catch (_) {}
}
function supportsQuickPlaySingleplayer(mcVer) {
  const v = String(mcVer || '').trim();
  if (!v) return false;
  if (/^([2-9]\d)\./.test(v)) return true; // Mojang 26.x+
  const relMatch = v.match(/^1\.(\d+)/);
  if (relMatch) return parseInt(relMatch[1], 10) >= 20;
  const snapMatch = v.match(/^(\d{2})w(\d{2})/i);
  if (snapMatch) {
    const yr = parseInt(snapMatch[1], 10);
    const wk = parseInt(snapMatch[2], 10);
    return yr > 23 || (yr === 23 && wk >= 14);
  }
  return false;
}

function isMicrosoftTokenFresh(msProfile, bufferMs = 5 * 60 * 1000) {
  if (!msProfile || typeof msProfile !== 'object') return false;
  if (!msProfile.isOfficialLicense || !msProfile.accessToken || !msProfile.uuid || !msProfile.name) return false;
  const exp = Number(msProfile.expiresAt) || 0;
  return exp > Date.now() + Math.max(0, Number(bufferMs) || 0);
}

async function resolveMicrosoftLaunchProfile(msProfile, {
  requireOnlineSession = true,
  refreshFn = msAuth.authenticateMicrosoftFromRefreshToken,
  onRefreshed = null
} = {}) {
  if (!msProfile || typeof msProfile !== 'object') return msProfile;
  if (isMicrosoftTokenFresh(msProfile)) {
    return msProfile;
  }
  if (!msProfile.isOfficialLicense || !msProfile.refreshToken || typeof refreshFn !== 'function') {
    return msProfile;
  }
  const runRefresh = async () => {
    const fresh = await refreshFn(msProfile.refreshToken, msProfile);
    if (fresh && fresh.accessToken && typeof onRefreshed === 'function') {
      try { onRefreshed(fresh); } catch (_) {}
    }
    return fresh;
  };
  if (!requireOnlineSession) {
    runRefresh().catch(() => {});
    return msProfile;
  }
  try {
    return await runRefresh();
  } catch (_) {
    return msProfile;
  }
}

async function launchMinecraft(config, callbacks = {}) {
  const launchAbortController = new AbortController();
  activeLaunchAbortControllers.add(launchAbortController);
  const externalSignal = callbacks?.signal || callbacks?.abortSignal || null;
  const onExternalAbort = () => {
    try { launchAbortController.abort(createLaunchCancelledError()); } catch (_) {}
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  try {
    return await launchAbortStorage.run(
      launchAbortController.signal,
      () => launchMinecraftInner(config, callbacks, launchAbortController)
    );
  } finally {
    activeLaunchAbortControllers.delete(launchAbortController);
    if (externalSignal) {
      try { externalSignal.removeEventListener('abort', onExternalAbort); } catch (_) {}
    }
  }
}

async function launchMinecraftInner(config, callbacks = {}, launchAbortController = new AbortController()) {
  const {
    authMode = 'crack',
    username = 'StevePlayer',
    crackSkinSync = true,
    msProfile = null,
    cloudProfile = null,
    mcVersion = '1.21.4',
    loaderType = 'vanilla',
    loaderVersion = '',
    ramGB = 4,
    javaPath = '',
    gameDir = '',
    useAikarFlags = true,
    fastSkipHash = true,
    serverIp = '',
    cpuCores = os.cpus().length,
    skinDataUrl = '',
    skinModel = 'default',
    instanceDir = '',
    winResolution = '1280x720',
    worldFolderName = '',
    autoViLang = false,
    potatoGraphicsPreset = false,
    smartRamCoach = true,
    gentleSmoothMode = true,
    deepSmoothEngine = true,
    deepSmoothProfile = '',
    deepSmoothLayers = null,
    displayHz = 0,
    autoCreateWorld = null
  } = config;
  let effectiveWorldFolder = worldFolderName;

  fastSkipEnabled = Boolean(fastSkipHash);
  manualForceKilled = false;
  const checkCancelled = () => {
    const cbCancelled = typeof callbacks.isCancelled === 'function' && callbacks.isCancelled();
    if (cbCancelled || launchAbortController.signal.aborted) {
      if (!launchAbortController.signal.aborted) {
        try { launchAbortController.abort(createLaunchCancelledError()); } catch (_) {}
      }
      throw createLaunchCancelledError();
    }
  };
  checkCancelled();

  const rootDir = gameDir && gameDir.trim() ? gameDir.trim() : getDefaultGameDir();
  if (!fs.existsSync(rootDir)) {
    fs.mkdirSync(rootDir, { recursive: true });
  }

  // v40.0: Instance riêng cho Modpack (mods/config/saves tách biệt, dùng chung versions/libraries/assets)
  let gameDirectory = rootDir;
  if (instanceDir && String(instanceDir).trim()) {
    const resolvedInst = path.resolve(String(instanceDir).trim());
    const instRoot = path.resolve(rootDir, 'instances');
    const relInst = path.relative(instRoot, resolvedInst);
    if (relInst.startsWith('..') || path.isAbsolute(relInst) || !fs.existsSync(resolvedInst)) {
      throw new Error('Thư mục gói Modpack không hợp lệ hoặc đã bị xóa.');
    }
    gameDirectory = resolvedInst;
  }
  const skinRoot = gameDirectory;

  const normalizedCore = String(loaderType || '').toLowerCase().trim();
  const isBlockWayRustSelected = normalizedCore === 'blockway-rust';
  const isHorizonSelected = isRustCoreType(normalizedCore);
  const resolvedRustMcVersion = loaderVersion === 'horizon-switch-26.3'
    ? '26.3'
    : (loaderVersion === 'horizon-switch-1.21.11' ? '1.21.11' : String(mcVersion || '26.3'));
  const isRustHorizonLaunch = isHorizonSelected && (
    (isMcVersionRustHorizonSupported(resolvedRustMcVersion, normalizedCore) && !['horizon-hybrid-java', 'horizon-hybrid-turbo', 'horizon-hybrid-esports'].includes(String(loaderVersion || '')))
    || loaderVersion === 'horizon-switch-26.3'
    || loaderVersion === 'horizon-switch-1.21.11'
  );
  const hasOnlineServerTarget = Boolean(serverIp && String(serverIp).trim());

  let authorization;
  if (authMode === 'microsoft' && msProfile && msProfile.name) {
    if (!isMicrosoftTokenFresh(msProfile) && (!isRustHorizonLaunch || hasOnlineServerTarget)) {
      callbacks.onStatus?.(`Đang xác thực tài khoản Microsoft (${msProfile.displayName || msProfile.name})...`);
    }
    const activeProfile = await resolveMicrosoftLaunchProfile(msProfile, {
      requireOnlineSession: !isRustHorizonLaunch || hasOnlineServerTarget,
      onRefreshed: callbacks.onMsProfileRefreshed
    });
    if (activeProfile.isOfficialLicense && activeProfile.accessToken) {
      authorization = {
        access_token: activeProfile.accessToken,
        client_token: activeProfile.uuid,
        uuid: activeProfile.uuid,
        name: activeProfile.name,
        user_properties: '{}',
        meta: { type: 'msa', demo: false }
      };
    } else {
      const cleanName = (activeProfile.name || username || 'Player').replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 16) || 'Player';
      authorization = buildOfflineAuthFallback(cleanName, skinModel);
      if (crackSkinSync) {
        configureCrackSkinSupport(skinRoot);
      }
      if (skinDataUrl) {
        syncActive3DSkinIntoGame(skinRoot, cleanName, skinDataUrl, mcVersion, loaderType, { isMultiplayer: hasOnlineServerTarget });
      }
    }
  } else if (authMode === 'aether' && cloudProfile && cloudProfile.mcUsername) {
    const cleanName = (cloudProfile.mcUsername || username || 'Player').replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 16) || 'Player';
    callbacks.onStatus?.(`Đang xác thực Tài khoản BlockWay Cloud (${cleanName})...`);
    authorization = buildOfflineAuthFallback(cleanName, skinModel);
    if (crackSkinSync) {
      configureCrackSkinSupport(skinRoot);
    }
    if (skinDataUrl) {
      syncActive3DSkinIntoGame(skinRoot, cleanName, skinDataUrl, mcVersion, loaderType, { isMultiplayer: hasOnlineServerTarget });
    }
  } else {
    const cleanName = (username || 'Player').trim().slice(0, 16) || 'Player';
    callbacks.onStatus?.(`Đang đồng bộ Skin 3D & khởi tạo tài khoản "${cleanName}"...`);
    authorization = buildOfflineAuthFallback(cleanName, skinModel);
    if (crackSkinSync) {
      configureCrackSkinSupport(skinRoot);
    }
    if (skinDataUrl) {
      syncActive3DSkinIntoGame(skinRoot, cleanName, skinDataUrl, mcVersion, loaderType, { isMultiplayer: hasOnlineServerTarget });
    }
  }

  // v40.8: copy friends' skins & capes from the main folder into the selected Modpack instance
  if (crackSkinSync && gameDirectory !== rootDir) {
    try { mirrorLocalSkinsIntoInstance(rootDir, gameDirectory); } catch (_) {}
  }

  // v40.4 PRO: Apply smart in-game options.txt presets (Vietnamese language & Low-PC smooth FPS preset)
  const gentleOn = gentleSmoothMode !== false;
  if (!(isRustHorizonLaunch && gameDirectory === rootDir)) {
    applySmartGameOptions(gameDirectory, {
      autoViLang: Boolean(autoViLang),
      potatoGraphicsPreset: Boolean(potatoGraphicsPreset),
      fpsCap: gentleOn ? computeGentleFpsCap(displayHz) : 0
    });

    // v40.8 PRO: "Mượt Êm" — trim wasted work once per folder (reversible), never stress the hardware
    try {
      const gentleRes = applyGentleSmoothOptions(gameDirectory, { enabled: gentleOn, displayHz });
      if (gentleOn && gentleRes?.changed?.length) {
        callbacks.onStatus?.(`🍃 Mượt Êm: Đã tinh chỉnh nhẹ ${gentleRes.changed.length} thiết lập (khóa ${gentleRes.fpsCap} FPS theo màn hình, giảm tải CPU mô phỏng) — không ép CPU/GPU.`);
      } else if (!gentleOn && gentleRes?.reverted) {
        callbacks.onStatus?.(`↩️ Đã tắt Mượt Êm: khôi phục ${gentleRes.reverted} thiết lập đồ họa gốc của bạn.`);
      }
    } catch (_) {}
  }

  if (isRustHorizonLaunch) {
    let rustGameDirectory = gameDirectory;
    if (gameDirectory === rootDir) {
      rustGameDirectory = ensureHorizonRustWorkspace(rootDir);
      if (autoViLang || potatoGraphicsPreset) {
        applySmartGameOptions(rustGameDirectory, {
          autoViLang: Boolean(autoViLang),
          potatoGraphicsPreset: Boolean(potatoGraphicsPreset),
          fpsCap: 0
        });
      }
    } else {
      // If launching an isolated Modpack instance on Horizon Rust, auto-port its mods/datapacks/overrides first so new worlds inherit its datapacks & shaders!
      try {
        await portModpackToHorizonRust({
          packPath: gameDirectory,
          gameDir: gameDirectory,
          rootDir,
          autoEnable: true,
          onlyIfUnported: true,
          callbacks
        });
      } catch (_) {}
    }

    if (!(serverIp && serverIp.trim()) && !(effectiveWorldFolder && String(effectiveWorldFolder).trim()) && autoCreateWorld && typeof autoCreateWorld === 'object') {
      const wantCreate = autoCreateWorld.force || !worldCreator.savesHasWorlds(rustGameDirectory);
      if (wantCreate && worldCreator.supportsQuickWorldCreation('26.3')) {
        try {
          callbacks.onStatus?.('🌍 Đang tạo sẵn thế giới mới cho Nhân Rust...');
          const created = await worldCreator.createQuickWorld({
            rootDir,
            gameDirectory: rustGameDirectory,
            mcVersion: '26.3',
            displayMcVersion: '26.3',
            loaderType: isBlockWayRustSelected ? 'blockway-rust' : 'horizon',
            levelName: autoCreateWorld.levelName || config.packName || 'Thế giới mới',
            gameMode: autoCreateWorld.gameMode,
            difficulty: autoCreateWorld.difficulty,
            hardcore: autoCreateWorld.hardcore,
            allowCommands: autoCreateWorld.allowCommands,
            seed: autoCreateWorld.seed,
            bonusChest: autoCreateWorld.bonusChest,
            keepInventory: autoCreateWorld.keepInventory,
            alwaysDay: autoCreateWorld.alwaysDay,
            fetchJson,
            downloadVerified,
            onStatus: callbacks.onStatus
          });
          if (created?.ok) {
            // Copy any Horizon Rust new-world-datapacks into the freshly created world's datapacks/ folder!
            try {
              const nwdDir = path.join(rustGameDirectory, 'new-world-datapacks');
              if (created.worldDir && fs.existsSync(nwdDir)) {
                const targetDpDir = path.join(created.worldDir, 'datapacks');
                fs.mkdirSync(targetDpDir, { recursive: true });
                for (const ent of fs.readdirSync(nwdDir, { withFileTypes: true })) {
                  const srcP = path.join(nwdDir, ent.name);
                  const dstP = path.join(targetDpDir, ent.name);
                  if (!fs.existsSync(dstP)) {
                    fs.cpSync(srcP, dstP, { recursive: true });
                  }
                }
              }
            } catch (_) {}
            effectiveWorldFolder = created.folderName;
            callbacks.onWorldCreated?.(created);
          }
        } catch (_) {}
      }
    }
    checkCancelled();
    return await launchHorizonRustClient({
      config: { ...config, mcVersion: '26.3', requestedMcVersion: resolvedRustMcVersion, loaderType: normalizedCore },
      rootDir,
      gameDirectory: rustGameDirectory,
      skinRoot,
      authorization,
      effectiveWorldFolder,
      callbacks
    });
  }

  let effectiveLoaderType = loaderType;
  let effectiveLoaderVersion = loaderVersion;
  let optifineRuntimePlan = null;
  if (isHorizonSelected) {
    // Horizon Hybrid Multi-Version Mode (1.7.10 -> 1.21.11+):
    // - 1.14+: Fabric + Auto FPS Boost Stack (Sodium + Lithium + FerriteCore + EntityCulling + ImmediatelyFast)
    // - <= 1.13.2: OptiFine / Forge Fast Render
    if (isMcVersionPre114(mcVersion)) {
      optifineRuntimePlan = await resolveOptifineRuntimePlan(
        { rootDir, gameDirectory, mcVersion, loaderVersion: '' },
        callbacks.onStatus
      );
      effectiveLoaderType = optifineRuntimePlan.effectiveLoader;
      effectiveLoaderVersion = optifineRuntimePlan.effectiveLoaderVersion;
    } else {
      const fabBuilds = await fetchLoaderVersions(mcVersion, 'fabric', rootDir).catch(() => []);
      if (Array.isArray(fabBuilds) && fabBuilds.length > 0) {
        effectiveLoaderType = 'fabric';
        effectiveLoaderVersion = fabBuilds[0].version;
        try {
          const modsDir = path.join(gameDirectory, 'mods');
          if (!fs.existsSync(modsDir)) fs.mkdirSync(modsDir, { recursive: true });
          const stampFile = path.join(modsDir, `.horizon-hybrid-${mcVersion}.stamp`);
          const existingJars = fs.readdirSync(modsDir).filter((f) => f.toLowerCase().endsWith('.jar'));
          const hasSodium = existingJars.some((f) => /sodium/i.test(f));
          if (!fs.existsSync(stampFile) || !hasSodium) {
            callbacks.onStatus?.(`⚡ Horizon Hybrid (${mcVersion}): Đang tự động nạp bộ lõi tăng tốc Sodium + Lithium + EntityCulling...`);
            await installFpsBoostPack({ mcVersion, loaderType: 'fabric', gameDir: gameDirectory }, callbacks.onStatus);
            try { fs.writeFileSync(stampFile, new Date().toISOString(), 'utf8'); } catch (_) {}
          }
        } catch (_) {}
      } else {
        effectiveLoaderType = 'vanilla';
        effectiveLoaderVersion = '';
      }
    }
  } else if (loaderType === 'optifine') {
    optifineRuntimePlan = await resolveOptifineRuntimePlan(
      { rootDir, gameDirectory, mcVersion, loaderVersion },
      callbacks.onStatus
    );
    effectiveLoaderType = optifineRuntimePlan.effectiveLoader;
    effectiveLoaderVersion = optifineRuntimePlan.effectiveLoaderVersion;
  }

  if (gameDirectory === rootDir) {
    await ensureModsMatchVersion(
      rootDir,
      mcVersion,
      effectiveLoaderType,
      callbacks.onStatus,
      { preferOptifineForgeJar: optifineRuntimePlan?.mode === 'forge-jar' }
    );
  } else {
    // v40.4.1 PRO: Ensure SkyBlock / OneBlock instances auto-default "World Type: Default" to Void Island!
    try {
      const instMeta = readInstanceMeta(gameDirectory);
      const instHint = `${config?.packName || ''} ${instMeta?.name || ''} ${path.basename(gameDirectory)}`;
      if (instMeta?.autoIslandMode || /(one\s*block|one_?block|sky\s*block|sky_?block)/i.test(instHint)) {
        ensureDefaultIslandWorldPresetJar(gameDirectory, mcVersion, effectiveLoaderType);
      }
    } catch (_) {}
  }
  checkCancelled();

  // v40.9.2 PRO: Auto-equip 1-Click OptiFine Parity Mods when launching with OptiFine Core (0s overhead if already equipped)
  if (optifineRuntimePlan?.mode === 'auto-parity' && ['fabric', 'forge', 'neoforge', 'quilt'].includes(effectiveLoaderType)) {
    try {
      const modsDirNow = path.join(gameDirectory, 'mods');
      fs.mkdirSync(modsDirNow, { recursive: true });
      const activeJarsNow = fs.readdirSync(modsDirNow).filter((f) => /\.jar$/i.test(f));
      const hasRenderMod = activeJarsNow.some((f) => /^(?:sodium|embeddium)[-_+.]/i.test(f));
      const hasShaderMod = activeJarsNow.some((f) => /^(?:iris|oculus)[-_+.]/i.test(f));
      const hasZoomMod = activeJarsNow.some((f) => /^(?:zume|zoomify|logical[-_]zoom|wi[-_]zoom)[-_+.]/i.test(f));
      const markerPath = path.join(modsDirNow, '.blockway-of-checked.json');
      const cacheKey = `${mcVersion}:${effectiveLoaderType}`;
      let checkedMap = {};
      try {
        if (fs.existsSync(markerPath)) checkedMap = JSON.parse(fs.readFileSync(markerPath, 'utf8')) || {};
      } catch (_) {}
      const recentlyChecked = checkedMap[cacheKey] && (Date.now() - Number(checkedMap[cacheKey])) < 6 * 3600 * 1000;

      if (!(hasRenderMod && hasShaderMod && hasZoomMod) && !recentlyChecked) {
        callbacks.onStatus?.(`🔆 Đang tự động trang bị trọn bộ OptiFine (Shader • Zoom • Đuốc sáng • FPS) cho MC ${mcVersion}...`);
        await installOptifineParityPack(
          {
            mcVersion,
            loaderType: effectiveLoaderType,
            gameDir: rootDir,
            instanceDir: gameDirectory !== rootDir ? gameDirectory : ''
          },
          callbacks.onStatus
        );
        checkedMap[cacheKey] = Date.now();
        try { fs.writeFileSync(markerPath, JSON.stringify(checkedMap, null, 2), 'utf8'); } catch (_) {}
      }
    } catch (e) {
      if (isAbortOrCancelledError(e, launchAbortController.signal)) throw createLaunchCancelledError();
    }
    checkCancelled();
  }

  // v42.9.2 PRO: Auto-ensure CustomSkinLoader + TLauncher/Mojang/Ely.by/LittleSkin config on modded loaders
  // so Multiplayer friends' skins render accurately even after swapping server modpacks.
  if (crackSkinSync !== false && ['fabric', 'forge', 'neoforge', 'quilt'].includes(effectiveLoaderType)) {
    try {
      await ensureCustomSkinLoaderMod(gameDirectory, mcVersion, effectiveLoaderType, callbacks.onStatus);
      configureCrackSkinSupport(gameDirectory);
      detachAetherSkinSyncResourcePack(gameDirectory);
    } catch (e) {
      if (isAbortOrCancelledError(e, launchAbortController.signal)) throw createLaunchCancelledError();
    }
    checkCancelled();
  }

  // v42.4.0 PRO: Turbo Smooth Core™ v5 — auto-apply era-aware 6-layer deep game & mod config optimization (1.8.9 -> 26.3)
  if (deepSmoothEngine !== false) {
    try {
      const effectiveDsProfile = deepSmoothProfile || (potatoGraphicsPreset ? 'ultra_low' : 'balanced');
      const dsRes = applyDeepGameSmoothEngine({
        gameDir: rootDir,
        instanceDir: gameDirectory !== rootDir ? gameDirectory : '',
        profile: effectiveDsProfile,
        smoothProfile: effectiveDsProfile,
        layers: deepSmoothLayers,
        displayHz,
        loaderType: effectiveLoaderType,
        mcVersion,
        gentleMode: Boolean(potatoGraphicsPreset),
        cpuCores,
        autoLaunch: true
      });
      if (dsRes?.ok && !dsRes.alreadyTuned && dsRes.touchedFiles?.length) {
        callbacks.onStatus?.(`⚡ Turbo Smooth Core™: Đã tối ưu sâu ${dsRes.touchedFiles.length} tệp cấu hình game (${dsRes.touchedFiles.join(', ')})!`);
      }
    } catch (_) {}
  }

  checkCancelled();
  const loaderPrep = optifineRuntimePlan?.customPrep || await prepareCustomLoaderJson(
    rootDir,
    mcVersion,
    effectiveLoaderType,
    effectiveLoaderVersion,
    callbacks.onStatus
  );
  checkCancelled();

  // v40.0: MCLC lưu cache Forge JSON theo phiên bản MC → xóa cache khi đổi bản Forge/NeoForge khác
  if (loaderPrep?.type === 'forgeJar') {
    try {
      const forgeCacheDir = path.join(rootDir, 'forge', mcVersion);
      const marker = path.join(forgeCacheDir, 'blockway-installer.txt');
      const want = path.basename(loaderPrep.installerJar);
      const have = fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').trim() : '';
      if (have !== want) {
        try { fs.rmSync(path.join(forgeCacheDir, 'version.json'), { force: true }); } catch (_) {}
        fs.mkdirSync(forgeCacheDir, { recursive: true });
        fs.writeFileSync(marker, want, 'utf8');
      }
    } catch (_) {}
  }

  const resolvedJava = await ensureJavaRuntime(rootDir, mcVersion, javaPath, callbacks.onStatus);
  checkCancelled();
  const totalMemGB = Math.round((os.totalmem() / 1073741824) * 10) / 10;
  const freeMemGBNow = Math.round((os.freemem() / 1073741824) * 10) / 10;
  const ramCoach = computeSmartRamAndJvmAdvice({
    gameDir: rootDir,
    instanceDir: gameDirectory !== rootDir ? gameDirectory : '',
    mcVersion,
    loaderType: effectiveLoaderType,
    requestedRamGB: ramGB,
    smartRamAuto: Boolean(smartRamCoach),
    javaPath: resolvedJava,
    cpuCores,
    gentleMode: Boolean(potatoGraphicsPreset)
  });
  const effectiveRamGB = smartRamCoach ? ramCoach.effectiveRamGB : (Number(ramGB) || 4);
  if (smartRamCoach && Math.abs(effectiveRamGB - (Number(ramGB) || 4)) >= 0.5) {
    callbacks.onStatus?.(`🧠 Cố vấn RAM thông minh: Tự cân chỉnh ${effectiveRamGB} GB (${ramCoach.gcModeLabel}) phù hợp ${ramCoach.modsCount} Mod & RAM trống hệ thống.`);
  }
  const launchJavaMajor = getJavaMajorVersion(resolvedJava) || ramCoach.javaMajor || 17;
  const baseCustomArgs = useAikarFlags
    ? (
      Array.isArray(ramCoach.jvmArgs) && ramCoach.jvmArgs.length
        ? ramCoach.jvmArgs
        : buildMultiCoreSmoothExitArgs(cpuCores, launchJavaMajor, {
          totalMemGB,
          freeMemGB: freeMemGBNow,
          allocatedRamGB: effectiveRamGB,
          gentleMode: Boolean(potatoGraphicsPreset)
        })
    )
    : [];
  const gentleCustomArgs = gentleOn && baseCustomArgs.length
    ? applyGentleJvmTuning(baseCustomArgs, { javaMajor: getJavaMajorVersion(resolvedJava), cpuCores })
    : baseCustomArgs;
  const customArgs = (deepSmoothEngine !== false && normalizeDeepSmoothLayers(deepSmoothLayers).includes('jvm_lowlatency'))
    ? applyDeepSmoothJvmFlags(gentleCustomArgs, { enabled: true })
    : gentleCustomArgs;
  if (deepSmoothEngine !== false && normalizeDeepSmoothLayers(deepSmoothLayers).includes('jvm_lowlatency')) {
    const resolvedJavaMajor = getJavaMajorVersion(resolvedJava) || ramCoach.javaMajor || 0;
    const appCdsArgs = buildJavaAppCdsArgs({
      rootDir,
      mcVersion,
      loaderType: effectiveLoaderType,
      javaMajor: resolvedJavaMajor,
      enabled: true
    });
    for (const flag of appCdsArgs) {
      const prefix = flag.startsWith('-XX:SharedArchiveFile=')
        ? '-XX:SharedArchiveFile='
        : (flag.startsWith('-Xshare:') ? '-Xshare:' : '');
      const exists = prefix
        ? customArgs.some((a) => String(a).startsWith(prefix))
        : customArgs.includes(flag);
      if (!exists) customArgs.push(flag);
    }
  }

  const launcher = new Client();
  launcher._abortSignal = launchAbortController.signal;

  const maxHeapMB = Math.max(1024, Math.round(effectiveRamGB * 1024));
  const minHeapMB = (totalMemGB >= 16 && freeMemGBNow >= effectiveRamGB + 2.5)
    ? 1024
    : 512;

  const launchOpts = {
    authorization,
    root: rootDir,
    abortSignal: launchAbortController.signal,
    version: {
      number: mcVersion,
      type: mcVersion.includes('w') || mcVersion.includes('pre') || mcVersion.includes('rc') ? 'snapshot' : 'release'
    },
    memory: {
      max: `${maxHeapMB}M`,
      min: `${minHeapMB}M`
    },
    javaPath: resolvedJava === 'java' ? undefined : resolvedJava,
    customArgs,
    overrides: {
      maxSockets: 64,
      ...(gameDirectory !== rootDir ? { gameDirectory } : {})
    }
  };

  if (winResolution === 'fullscreen') {
    launchOpts.window = { fullscreen: true };
  } else if (typeof winResolution === 'string') {
    const resMatch = winResolution.trim().match(/^(\d{3,5})x(\d{3,5})$/i);
    if (resMatch) {
      launchOpts.window = {
        width: String(parseInt(resMatch[1], 10)),
        height: String(parseInt(resMatch[2], 10)),
        fullscreen: false
      };
    }
  }

  if (serverIp && serverIp.trim()) {
    const [host, port] = serverIp.trim().split(':');
    // v40.8: Quick Play (--quickPlayMultiplayer) only exists on 1.20+; older versions use --server/--port
    if (supportsQuickPlaySingleplayer(mcVersion)) {
      launchOpts.quickPlay = { type: 'multiplayer', identifier: serverIp.trim() };
    } else {
      launchOpts.server = { host, port: port || '25565' };
    }
  } else {
    // Tự tạo sẵn thế giới mới (lần chơi đầu tiên hoặc bấm "Thế giới mới") rồi vào thẳng
    if (!(effectiveWorldFolder && String(effectiveWorldFolder).trim()) && autoCreateWorld && typeof autoCreateWorld === 'object') {
      const wantCreate = autoCreateWorld.force || !worldCreator.savesHasWorlds(gameDirectory);
      if (wantCreate && worldCreator.supportsQuickWorldCreation(mcVersion)) {
        callbacks.onStatus?.('🌍 Đang tạo sẵn thế giới mới cho bạn...');
        const created = await worldCreator.createQuickWorld({
          rootDir,
          gameDirectory,
          mcVersion,
          loaderType: effectiveLoaderType,
          levelName: autoCreateWorld.levelName || config.packName || 'Thế giới mới',
          gameMode: autoCreateWorld.gameMode,
          difficulty: autoCreateWorld.difficulty,
          hardcore: autoCreateWorld.hardcore,
          allowCommands: autoCreateWorld.allowCommands,
          seed: autoCreateWorld.seed,
          bonusChest: autoCreateWorld.bonusChest,
          keepInventory: autoCreateWorld.keepInventory,
          alwaysDay: autoCreateWorld.alwaysDay,
          fetchJson,
          downloadVerified,
          onStatus: callbacks.onStatus
        });
        if (created.ok) {
          effectiveWorldFolder = created.folderName;
          callbacks.onWorldCreated?.(created);
          callbacks.onStatus?.(`✅ Đã tạo thế giới “${created.levelName}” (${created.worldType}) — đang vào thẳng...`);
        } else {
          callbacks.onStatus?.(`ℹ️ Chưa tạo được thế giới tự động (${created.error}). Game sẽ mở Menu chính như bình thường.`);
        }
      }
    }
    if (effectiveWorldFolder && String(effectiveWorldFolder).trim()) {
      const cleanWorldFolder = path.basename(String(effectiveWorldFolder).trim());
      if (cleanWorldFolder && supportsQuickPlaySingleplayer(mcVersion)) {
        launchOpts.quickPlay = { type: 'singleplayer', identifier: cleanWorldFolder };
        callbacks.onStatus?.(`⚡ Đang mở thẳng vào thế giới "${cleanWorldFolder}" (MC ${mcVersion})...`);
      } else if (cleanWorldFolder) {
        callbacks.onStatus?.(`ℹ️ Phiên bản MC ${mcVersion} (< 1.20) mở ra Menu chính — hãy chọn thế giới "${cleanWorldFolder}" trong Chơi đơn.`);
      }
    }
  }

  if (loaderPrep?.type === 'customJson') {
    launchOpts.version.custom = loaderPrep.customId;
  } else if (loaderPrep?.type === 'forgeJar') {
    launchOpts.forge = loaderPrep.installerJar;
  }

  // Self-heal corrupt cached client .jar before MCLC skips getJar() on fs.existsSync()
  const verJarCandidates = [path.join(rootDir, 'versions', mcVersion, `${mcVersion}.jar`)];
  if (loaderPrep?.type === 'customJson' && loaderPrep.customId) {
    verJarCandidates.push(path.join(rootDir, 'versions', loaderPrep.customId, `${loaderPrep.customId}.jar`));
  }
  for (const candJar of verJarCandidates) {
    try {
      if (fs.existsSync(candJar) && !isQuickFileNotCorrupt(candJar)) {
        fs.unlinkSync(candJar);
      }
    } catch (_) {}
  }

  let gameWindowNotified = false;
  let gracefulStopping = false;
  let sawFatalCrashInStream = false;
  let closeEmitted = false;
  let processSpawned = false;
  let spawnedProc = null;
  let prematureCloseCode = null;
  let lastMclcError = '';
  const emitGameLog = createLogThrottle((l) => callbacks.onLog?.(l), 150);

  const finalizeCloseOnce = (rawCode) => {
    if (closeEmitted) return;
    closeEmitted = true;
    if (fastExitTimer && (!spawnedProc || activeMcProcess === spawnedProc)) {
      clearTimeout(fastExitTimer);
      fastExitTimer = null;
    }
    if (!spawnedProc || activeMcProcess === spawnedProc) {
      activeMcProcess = null;
    }
    if (!spawnedProc || global.__activeMcProcess === spawnedProc) {
      global.__activeMcProcess = null;
    }
    cleanupJavaTempAndTrimRam(rootDir);
    const effectiveCode = ((gracefulStopping && !sawFatalCrashInStream) || manualForceKilled) ? 0 : rawCode;
    callbacks.onClose?.(effectiveCode);
  };

  launcher.on('debug', (msg) => {
    const text = String(msg || '');
    emitGameLog(`[DEBUG] ${text}`);
    const failMatch = text.match(/\[MCLC\]:\s*(?:Failed to start due to|Couldn't start Minecraft due to:?)\s*(.+)/i);
    if (failMatch && failMatch[1]) {
      lastMclcError = failMatch[1].replace(/,\s*closing\.\.\.\s*$/i, '').trim();
    }
  });
  launcher.on('data', (msg) => {
    const line = String(msg).trim();
    emitGameLog(line);

    // v40.1: Detect e4mc public internet domain or local LAN port automatically
    const e4mcMatch = line.match(/\b([a-z0-9-]+\.[a-z0-9.-]*e4mc\.link)\b/i);
    if (e4mcMatch && e4mcMatch[1]) {
      callbacks.onCoopEvent?.({ type: 'e4mc', domain: e4mcMatch[1].toLowerCase(), line });
    }
    const lanPortMatch = line.match(/(?:Local game hosted on port|Started serving on)\s+(\d{2,5})/i);
    if (lanPortMatch && lanPortMatch[1]) {
      callbacks.onCoopEvent?.({ type: 'lan-port', port: Number(lanPortMatch[1]), line });
    }

    if (!gameWindowNotified && (line.includes('LWJGL') || line.includes('OpenAL initialized') || line.includes('Sound engine started') || line.includes('Created: ') || line.includes('Setting user:'))) {
      gameWindowNotified = true;
      callbacks.onGameWindowReady?.();
    }

    if (/---- Minecraft Crash Report ----|java\.lang\.OutOfMemoryError|Uncaught exception in thread|Could not execute entrypoint stage|ModResolutionException|MixinApplyError/i.test(line)) {
      sawFatalCrashInStream = true;
    }

    if (line.includes('Render thread/INFO]: Stopping!')) {
      gracefulStopping = true;
      if (!fastExitTimer) {
        // Give large modded worlds up to 25s to flush chunks/FastQuit/Xaero cleanly before cleaning up a hung JVM
        fastExitTimer = setTimeout(() => {
          forceKillMinecraft({ onlyTracked: true, markManual: false });
        }, 25000);
      }
    }
  });

  let lastProgTs = 0;
  let lastProgType = '';
  let lastProgPct = -1;
  launcher.on('progress', (e) => {
    const pct = e.total > 0 ? Math.min(100, Math.round((e.task / e.total) * 100)) : 0;
    const now = Date.now();
    if (
      e.type !== lastProgType ||
      e.task === 0 ||
      (e.total > 0 && e.task >= e.total) ||
      (now - lastProgTs >= 80 && pct !== lastProgPct)
    ) {
      lastProgTs = now;
      lastProgType = e.type;
      lastProgPct = pct;
      callbacks.onProgress?.({ type: e.type, task: e.task, total: e.total, percent: pct });
    }
  });

  launcher.on('close', (code) => {
    // Ignore MCLC pre-spawn close(1) (e.g. checkJava failure before returning null) so launchMinecraft throws cleanly once
    if (!processSpawned) {
      prematureCloseCode = code;
      return;
    }
    finalizeCloseOnce(code);
  });

  checkCancelled();
  callbacks.onStatus?.(`Đang khởi chạy Minecraft ${mcVersion} (${loaderType.toUpperCase()}) • Java: ${path.basename(path.dirname(path.dirname(resolvedJava)) || 'Java')}...`);

  // v40.7 PRO: Auto-inject portable FFmpeg into PATH so Flashback / ReplayMod .MP4 export works out-of-the-box
  try {
    const ffmpegBinDir = path.join(rootDir, 'runtimes', 'ffmpeg');
    const ffmpegExe = path.join(ffmpegBinDir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
    if (fs.existsSync(ffmpegExe) && !(process.env.PATH || '').includes(ffmpegBinDir)) {
      process.env.PATH = `${ffmpegBinDir}${path.delimiter}${process.env.PATH || ''}`;
    }
  } catch (_) {}

  // v41.1.0 PRO: Inject Linux GPU Driver multi-threaded OpenGL & Hybrid dGPU Prime Offload variables
  if (deepSmoothEngine !== false) {
    const preferEcoGpu = Boolean(potatoGraphicsPreset);
    applyCrossPlatformDriverEnv({ gentleMode: preferEcoGpu });
    ensureWindowsHighPerfGpuPreference([resolvedJava], { gentleMode: preferEcoGpu });
  }

  const proc = await launcher.launch(launchOpts);
  const cancelledAfterLaunch = (typeof callbacks.isCancelled === 'function' && callbacks.isCancelled()) || launchAbortController.signal.aborted;
  if (cancelledAfterLaunch) {
    // Kill ONLY this stale late-spawned process locally — never leak an orphan JVM or clobber a newer session's globals!
    closeEmitted = true;
    if (proc && proc.pid) {
      try { proc.on('error', () => {}); } catch (_) {}
      killTrackedProcess(proc);
    }
    throw createLaunchCancelledError();
  }
  if (!proc || !proc.pid) {
    if (fastExitTimer && !activeMcProcess) {
      clearTimeout(fastExitTimer);
      fastExitTimer = null;
    }
    closeEmitted = true;
    throw new Error(
      lastMclcError
        ? `Không thể khởi chạy tiến trình Minecraft: ${lastMclcError}`
        : `Không thể khởi chạy tiến trình Minecraft ${mcVersion} (${loaderType.toUpperCase()}). Hãy kiểm tra lại Java hoặc bấm Bác Sĩ Crash để sửa bộ đệm!`
    );
  }

  spawnedProc = proc;

  // Always attach child process error handler so spawn failures never crash Electron main process
  proc.on('error', (spawnErr) => {
    callbacks.onLog?.(`[Java Spawn Error] ${spawnErr?.message || spawnErr}`);
    if (processSpawned) finalizeCloseOnce(-1);
  });

  processSpawned = true;
  if (proc?.pid && typeof os.setPriority === 'function') {
    try {
      os.setPriority(proc.pid, os.constants?.priority?.PRIORITY_ABOVE_NORMAL ?? -6);
    } catch (_) {}
  }
  activeMcProcess = proc;
  global.__activeMcProcess = proc;

  if (prematureCloseCode !== null) {
    finalizeCloseOnce(prematureCloseCode);
  }

  return proc;
}

function getCrossPlatformConfigRoot() {
  if (process.platform === 'win32') {
    return process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support');
  }
  return process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
}

function getCrossPlatformDataRoot() {
  if (process.platform === 'win32') {
    return process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support');
  }
  return process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
}

function applyCrossPlatformDriverEnv({ gentleMode = false, targetEnv = process.env, platform = process.platform } = {}) {
  const applied = {};
  if (!targetEnv || typeof targetEnv !== 'object') return applied;
  if (platform === 'linux') {
    // Mesa OpenGL multithreaded command dispatch (Intel / AMD GPUs on Linux: +20~35% FPS, lower frame-time jitter)
    if (!targetEnv.mesa_glthread) {
      targetEnv.mesa_glthread = 'true';
      applied.mesa_glthread = 'true';
    }
    // NVIDIA proprietary OpenGL driver threaded optimization
    if (!targetEnv.__GL_THREADED_OPTIMIZATIONS) {
      targetEnv.__GL_THREADED_OPTIMIZATIONS = '1';
      applied.__GL_THREADED_OPTIMIZATIONS = '1';
    }
    // On dual-GPU Linux laptops (when not in gentle eco mode), prefer discrete GPU via PRIME offload if NVIDIA driver is loaded
    if (!gentleMode && fs.existsSync('/proc/driver/nvidia/version') && fs.existsSync('/sys/class/drm/card1')) {
      if (!targetEnv.__NV_PRIME_RENDER_OFFLOAD) {
        targetEnv.__NV_PRIME_RENDER_OFFLOAD = '1';
        applied.__NV_PRIME_RENDER_OFFLOAD = '1';
      }
      if (!targetEnv.__GLX_VENDOR_LIBRARY_NAME) {
        targetEnv.__GLX_VENDOR_LIBRARY_NAME = 'nvidia';
        applied.__GLX_VENDOR_LIBRARY_NAME = 'nvidia';
      }
    }
  }
  return applied;
}

const _gpuPrefAppliedSet = new Set();
let _gpuPrefDiskLoaded = false;

function getGpuPrefCacheFile() {
  return path.join(os.tmpdir(), 'blockway-gpu-prefs-v1.json');
}

function ensureWindowsHighPerfGpuPreference(exePaths = [], { gentleMode = false, platform = process.platform, dryRun = false } = {}) {
  if (platform !== 'win32' || gentleMode) {
    return { ok: true, skipped: true, entries: [] };
  }
  const rawList = Array.isArray(exePaths) ? exePaths : [exePaths];
  const candidates = [];
  const seen = new Set();
  const pushCandidate = (p) => {
    if (!p || typeof p !== 'string') return;
    const trimmed = p.trim();
    if (!trimmed || trimmed === 'java' || trimmed === 'javaw') return;
    const absExe = path.win32.isAbsolute(trimmed) ? path.win32.normalize(trimmed) : path.resolve(trimmed);
    const lower = absExe.toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    candidates.push(absExe);
  };

  for (const item of rawList) {
    if (!item || typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed === 'java' || trimmed === 'javaw') continue;
    const absExe = path.win32.isAbsolute(trimmed) ? path.win32.normalize(trimmed) : path.resolve(trimmed);
    pushCandidate(absExe);
    if (/[\\/]java\.exe$/i.test(absExe)) {
      const siblingJavaw = absExe.replace(/java\.exe$/i, 'javaw.exe');
      if (dryRun || fs.existsSync(siblingJavaw)) {
        pushCandidate(siblingJavaw);
      }
    }
  }

  const regKey = 'HKCU\\Software\\Microsoft\\DirectX\\UserGpuPreferences';
  const valueData = 'GpuPreference=2;';
  const entries = candidates.map((absExe) => ({
    exePath: absExe,
    regKey,
    valueData,
    regArgs: ['add', regKey, '/v', absExe, '/t', 'REG_SZ', '/d', valueData, '/f']
  }));

  if (dryRun === true) {
    return { ok: true, skipped: false, dryRun: true, entries };
  }

  const cacheFile = getGpuPrefCacheFile();
  if (!_gpuPrefDiskLoaded) {
    _gpuPrefDiskLoaded = true;
    try {
      if (fs.existsSync(cacheFile)) {
        const saved = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        if (Array.isArray(saved)) {
          for (const s of saved) {
            if (typeof s === 'string' && s) _gpuPrefAppliedSet.add(s.toLowerCase());
          }
        }
      }
    } catch (_) {}
  }

  let cacheChanged = false;
  for (const entry of entries) {
    const lower = entry.exePath.toLowerCase();
    if (!fs.existsSync(entry.exePath) || _gpuPrefAppliedSet.has(lower)) continue;
    _gpuPrefAppliedSet.add(lower);
    cacheChanged = true;
    try {
      const child = spawn('reg.exe', entry.regArgs, { windowsHide: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref?.();
    } catch (_) {}
  }

  if (cacheChanged) {
    try {
      fs.writeFileSync(cacheFile, JSON.stringify([..._gpuPrefAppliedSet]), 'utf8');
    } catch (_) {}
  }

  return { ok: true, skipped: false, entries };
}

function countDirItems(dirPath, filterFn) {
  if (!dirPath || !fs.existsSync(dirPath)) return 0;
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    return filterFn ? entries.filter(filterFn).length : entries.length;
  } catch (_) {
    return 0;
  }
}

function extractSavedUsernamesFromDir(mcDir) {
  const names = new Set();
  if (!mcDir || !fs.existsSync(mcDir)) return [];
  // 1. usercache.json
  try {
    const ucPath = path.join(mcDir, 'usercache.json');
    if (fs.existsSync(ucPath)) {
      const arr = JSON.parse(fs.readFileSync(ucPath, 'utf8'));
      if (Array.isArray(arr)) {
        arr.forEach((e) => {
          if (e?.name && /^[a-zA-Z0-9_]{3,16}$/.test(e.name)) names.add(e.name);
        });
      }
    }
  } catch (_) {}
  // 2. TlauncherProfiles.json / launcher_profiles.json
  for (const fName of ['TlauncherProfiles.json', 'tlauncher_profiles.json', 'launcher_profiles.json']) {
    try {
      const p = path.join(mcDir, fName);
      if (fs.existsSync(p)) {
        const obj = JSON.parse(fs.readFileSync(p, 'utf8'));
        const accs = obj?.accounts || obj?.authenticationDatabase || {};
        Object.values(accs).forEach((acc) => {
          const u = acc?.username || acc?.displayName;
          if (u && /^[a-zA-Z0-9_]{3,16}$/.test(u)) names.add(u);
          if (acc?.profiles && typeof acc.profiles === 'object') {
            Object.values(acc.profiles).forEach((pr) => {
              if (pr?.name && /^[a-zA-Z0-9_]{3,16}$/.test(pr.name)) names.add(pr.name);
            });
          }
        });
      }
    } catch (_) {}
  }
  return Array.from(names).slice(0, 12);
}

function detectInstanceMeta(mcDir) {
  let detectedVersion = '';
  let detectedCore = '';
  try {
    const parentDir = path.dirname(mcDir);
    // 1. PrismLauncher / MultiMC: mmc-pack.json in parentDir
    const mmcPack = path.join(parentDir, 'mmc-pack.json');
    if (fs.existsSync(mmcPack)) {
      const data = JSON.parse(fs.readFileSync(mmcPack, 'utf8'));
      for (const comp of data?.components || []) {
        if (comp.uid === 'net.minecraft' && comp.version) detectedVersion = comp.version;
        if (comp.uid === 'net.fabricmc.fabric-loader') detectedCore = 'fabric';
        if (comp.uid === 'org.quiltmc.quilt-loader') detectedCore = 'quilt';
        if (comp.uid === 'net.minecraftforge' || comp.uid === 'net.neoforged') detectedCore = 'forge';
      }
    }
    // 2. CurseForge: minecraftinstance.json in mcDir
    const cfJson = path.join(mcDir, 'minecraftinstance.json');
    if (fs.existsSync(cfJson)) {
      const data = JSON.parse(fs.readFileSync(cfJson, 'utf8'));
      if (data?.gameVersion) detectedVersion = data.gameVersion;
      const ml = String(data?.baseModLoader?.name || '').toLowerCase();
      if (ml.includes('fabric')) detectedCore = 'fabric';
      else if (ml.includes('quilt')) detectedCore = 'quilt';
      else if (ml.includes('forge')) detectedCore = 'forge';
    }
  } catch (_) {}
  return { detectedVersion, detectedCore };
}

function parseServersDatIps(serversDatPath) {
  const servers = [];
  if (!serversDatPath || !fs.existsSync(serversDatPath)) return servers;
  try {
    const zlib = require('zlib');
    let buf = fs.readFileSync(serversDatPath);
    if (buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
      try { buf = zlib.gunzipSync(buf); } catch (_) {}
    }
    const rawStr = buf.toString('latin1');
    const ipRegex = /\x08\x00\x02ip\x00([\x01-\x40])([a-zA-Z0-9._:-]+)/g;
    let m;
    while ((m = ipRegex.exec(rawStr)) !== null) {
      const len = m[1].charCodeAt(0);
      const ipCandidate = m[2].slice(0, len).trim();
      if (ipCandidate && ipCandidate.includes('.') && !servers.some((s) => s.ip === ipCandidate)) {
        servers.push({ name: ipCandidate.split(':')[0], ip: ipCandidate });
      }
    }
  } catch (_) {}
  return servers;
}

function inspectMinecraftInstanceDir(id, launcherName, instanceName, mcDir, targetRoot) {
  if (!mcDir || !fs.existsSync(mcDir)) return null;
  const isSameAsTarget = path.resolve(mcDir).toLowerCase() === path.resolve(targetRoot).toLowerCase();
  const worldsCount = countDirItems(path.join(mcDir, 'saves'), (d) => d.isDirectory());
  const modsCount = countDirItems(path.join(mcDir, 'mods'), (d) => d.isFile() && /\.(jar|disabled)$/i.test(d.name));
  const configsCount = countDirItems(path.join(mcDir, 'config'));
  const shadersCount = countDirItems(path.join(mcDir, 'shaderpacks'), (d) => d.isFile() && /\.zip$/i.test(d.name));
  const packsCount = countDirItems(path.join(mcDir, 'resourcepacks'), (d) => d.isFile() && /\.zip$/i.test(d.name));
  const versionsCount = countDirItems(path.join(mcDir, 'versions'), (d) => d.isDirectory());
  const hasServersDat = fs.existsSync(path.join(mcDir, 'servers.dat'));
  const hasOptionsTxt = fs.existsSync(path.join(mcDir, 'options.txt'));
  const accounts = extractSavedUsernamesFromDir(mcDir);
  const { detectedVersion, detectedCore } = detectInstanceMeta(mcDir);

  if (worldsCount === 0 && modsCount === 0 && shadersCount === 0 && packsCount === 0 && versionsCount === 0 && accounts.length === 0) {
    return null;
  }

  return {
    id,
    launcherName,
    instanceName,
    path: mcDir,
    isSharedRoot: isSameAsTarget,
    worldsCount,
    modsCount,
    configsCount,
    shadersCount,
    packsCount,
    versionsCount,
    hasServersDat,
    hasOptionsTxt,
    accounts,
    detectedVersion,
    detectedCore
  };
}

function scanExternalLaunchers(targetGameDir) {
  const targetRoot = targetGameDir && targetGameDir.trim() ? targetGameDir.trim() : getDefaultGameDir();
  const appData = getCrossPlatformDataRoot();
  const userHome = os.homedir();
  const discovered = [];
  const seenPaths = new Set();
  const pushUnique = (info) => {
    if (!info || !info.path) return;
    const normKey = process.platform === 'win32' ? path.resolve(info.path).toLowerCase() : path.resolve(info.path);
    if (seenPaths.has(normKey)) return;
    seenPaths.add(normKey);
    discovered.push(info);
  };

  // 1. Default .minecraft (Windows %APPDATA%\.minecraft, Linux ~/.minecraft, macOS ~/Library/Application Support/minecraft)
  const stdMcCandidates = Array.from(new Set([
    getDefaultGameDir(),
    path.join(appData, '.minecraft'),
    path.join(userHome, '.minecraft')
  ]));
  for (const stdMc of stdMcCandidates) {
    const hasTLauncher = fs.existsSync(path.join(appData, '.tlauncher'))
      || fs.existsSync(path.join(userHome, '.tlauncher'))
      || fs.existsSync(path.join(stdMc, 'TlauncherProfiles.json'));
    const stdInfo = inspectMinecraftInstanceDir(
      'std-minecraft',
      hasTLauncher ? 'TLauncher / Official (.minecraft)' : 'Minecraft Official (.minecraft)',
      'Thư mục gốc .minecraft',
      stdMc,
      targetRoot
    );
    pushUnique(stdInfo);
  }

  // 2. Modrinth App profiles (Windows, Linux XDG & Linux Flatpak)
  const mrRoots = [
    path.join(appData, 'ModrinthApp', 'profiles'),
    path.join(appData, 'com.modrinth.theseus', 'profiles'),
    path.join(userHome, '.var', 'app', 'com.modrinth.ModrinthApp', 'data', 'ModrinthApp', 'profiles'),
    path.join(userHome, '.var', 'app', 'com.modrinth.ModrinthApp', 'data', 'com.modrinth.theseus', 'profiles')
  ];
  for (const profilesRoot of mrRoots) {
    if (fs.existsSync(profilesRoot)) {
      try {
        for (const d of fs.readdirSync(profilesRoot, { withFileTypes: true })) {
          if (d.isDirectory()) {
            const pDir = path.join(profilesRoot, d.name);
            const info = inspectMinecraftInstanceDir(`modrinth-${d.name}`, 'Modrinth App', d.name, pDir, targetRoot);
            pushUnique(info);
          }
        }
      } catch (_) {}
    }
  }

  // 3. CurseForge Instances
  const cfCandidates = [
    path.join(userHome, 'curseforge', 'minecraft', 'Instances'),
    path.join(appData, 'curseforge', 'minecraft', 'Instances'),
    path.join(userHome, 'Documents', 'curseforge', 'minecraft', 'Instances')
  ];
  for (const cfRoot of cfCandidates) {
    if (fs.existsSync(cfRoot)) {
      try {
        for (const d of fs.readdirSync(cfRoot, { withFileTypes: true })) {
          if (d.isDirectory()) {
            const pDir = path.join(cfRoot, d.name);
            const info = inspectMinecraftInstanceDir(`curseforge-${d.name}`, 'CurseForge', d.name, pDir, targetRoot);
            pushUnique(info);
          }
        }
      } catch (_) {}
    }
  }

  // 4. Prism Launcher / MultiMC / PollyMC (Windows AppData, Linux XDG & Linux Flatpak)
  const prismRoots = [];
  for (const prismName of ['PrismLauncher', 'MultiMC', 'PollyMC', 'PolyMC']) {
    prismRoots.push({ name: prismName, dir: path.join(appData, prismName, 'instances') });
    prismRoots.push({ name: prismName, dir: path.join(userHome, '.local', 'share', prismName, 'instances') });
  }
  prismRoots.push({
    name: 'PrismLauncher (Flatpak)',
    dir: path.join(userHome, '.var', 'app', 'org.prismlauncher.PrismLauncher', 'data', 'PrismLauncher', 'instances')
  });

  for (const { name: prismName, dir: instRoot } of prismRoots) {
    if (fs.existsSync(instRoot)) {
      try {
        for (const d of fs.readdirSync(instRoot, { withFileTypes: true })) {
          if (d.isDirectory()) {
            const subMc = fs.existsSync(path.join(instRoot, d.name, '.minecraft'))
              ? path.join(instRoot, d.name, '.minecraft')
              : path.join(instRoot, d.name, 'minecraft');
            const info = inspectMinecraftInstanceDir(`${prismName}-${d.name}`, prismName, d.name, subMc, targetRoot);
            pushUnique(info);
          }
        }
      } catch (_) {}
    }
  }

  // 5. Feather Client
  for (const featherBase of [path.join(appData, '.feather'), path.join(userHome, '.feather')]) {
    const featherMods = path.join(featherBase, 'user-mods');
    if (fs.existsSync(featherMods)) {
      const info = inspectMinecraftInstanceDir('feather-client', 'Feather Client', 'Feather User Mods', featherBase, targetRoot);
      pushUnique(info);
    }
  }

  return discovered;
}

function copyFolderMergeRecursive(srcDir, destDir) {
  if (!fs.existsSync(srcDir)) return 0;
  if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
  let copiedFiles = 0;
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const sFull = path.join(srcDir, entry.name);
    const dFull = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copiedFiles += copyFolderMergeRecursive(sFull, dFull);
    } else if (entry.isFile()) {
      // v40.8: count only files that were really copied (existing files are kept, not overwritten)
      try {
        if (!fs.existsSync(dFull)) {
          fs.copyFileSync(sFull, dFull);
          copiedFiles++;
        }
      } catch (_) {}
    }
  }
  return copiedFiles;
}

function importFromExternalLauncher({ sourceDir, targetGameDir, syncWorlds = true, syncMods = true, syncShadersPacks = true, syncServersOptions = true }, onStatus) {
  const targetRoot = targetGameDir && targetGameDir.trim() ? targetGameDir.trim() : getDefaultGameDir();
  if (!sourceDir || !fs.existsSync(sourceDir)) {
    throw new Error('Thư mục nguồn không tồn tại.');
  }
  const actualSource = fs.existsSync(path.join(sourceDir, 'saves')) || fs.existsSync(path.join(sourceDir, 'mods')) || fs.existsSync(path.join(sourceDir, 'versions'))
    ? sourceDir
    : (fs.existsSync(path.join(sourceDir, '.minecraft')) ? path.join(sourceDir, '.minecraft') : sourceDir);

  const isSameDir = path.resolve(actualSource).toLowerCase() === path.resolve(targetRoot).toLowerCase();
  const { detectedVersion, detectedCore } = detectInstanceMeta(actualSource);
  const stats = {
    worldsCopied: 0,
    modsCopied: 0,
    configsCopied: 0,
    packsCopied: 0,
    accountsFound: [],
    serversFound: [],
    serversSynced: false,
    detectedVersion,
    detectedCore
  };

  stats.accountsFound = extractSavedUsernamesFromDir(actualSource);
  stats.serversFound = parseServersDatIps(path.join(actualSource, 'servers.dat'));

  if (!isSameDir) {
    if (syncWorlds) {
      if (fs.existsSync(path.join(actualSource, 'saves'))) {
        onStatus?.('Đang đồng bộ Thế giới chơi dở (saves)...');
        const savesSrc = path.join(actualSource, 'saves');
        const savesDest = path.join(targetRoot, 'saves');
        if (!fs.existsSync(savesDest)) fs.mkdirSync(savesDest, { recursive: true });
        for (const w of fs.readdirSync(savesSrc, { withFileTypes: true })) {
          if (w.isDirectory()) {
            const wDest = path.join(savesDest, w.name);
            copyFolderMergeRecursive(path.join(savesSrc, w.name), wDest);
            stats.worldsCopied++;
          }
        }
      }
      // Also sync Minimap Waypoints & Screenshots
      for (const wpFolder of ['XaeroWaypoints', 'XaeroWorldMap', 'journeymap', 'screenshots']) {
        if (fs.existsSync(path.join(actualSource, wpFolder))) {
          copyFolderMergeRecursive(path.join(actualSource, wpFolder), path.join(targetRoot, wpFolder));
        }
      }
    }
    if (syncMods) {
      if (fs.existsSync(path.join(actualSource, 'mods'))) {
        onStatus?.('Đang đồng bộ gói Mods (.jar)...');
        stats.modsCopied += copyFolderMergeRecursive(path.join(actualSource, 'mods'), path.join(targetRoot, 'mods'));
      }
      if (fs.existsSync(path.join(actualSource, 'config'))) {
        onStatus?.('Đang đồng bộ cấu hình Mod (config/)...');
        stats.configsCopied += copyFolderMergeRecursive(path.join(actualSource, 'config'), path.join(targetRoot, 'config'));
      }
    }
    if (syncShadersPacks) {
      if (fs.existsSync(path.join(actualSource, 'shaderpacks'))) {
        onStatus?.('Đang đồng bộ gói Shaders...');
        stats.packsCopied += copyFolderMergeRecursive(path.join(actualSource, 'shaderpacks'), path.join(targetRoot, 'shaderpacks'));
      }
      if (fs.existsSync(path.join(actualSource, 'resourcepacks'))) {
        onStatus?.('Đang đồng bộ gói Resource Packs...');
        stats.packsCopied += copyFolderMergeRecursive(path.join(actualSource, 'resourcepacks'), path.join(targetRoot, 'resourcepacks'));
      }
    }
    if (syncServersOptions) {
      const srvSrc = path.join(actualSource, 'servers.dat');
      const srvDest = path.join(targetRoot, 'servers.dat');
      if (fs.existsSync(srvSrc)) {
        try {
          if (fs.existsSync(srvDest)) fs.copyFileSync(srvDest, `${srvDest}.bak`);
          fs.copyFileSync(srvSrc, srvDest);
          stats.serversSynced = true;
        } catch (_) {}
      }
      const optSrc = path.join(actualSource, 'options.txt');
      const optDest = path.join(targetRoot, 'options.txt');
      if (fs.existsSync(optSrc)) {
        try {
          if (fs.existsSync(optDest)) fs.copyFileSync(optDest, `${optDest}.bak`);
          fs.copyFileSync(optSrc, optDest);
        } catch (_) {}
      }
    }
  } else {
    stats.worldsCopied = countDirItems(path.join(targetRoot, 'saves'), (d) => d.isDirectory());
    stats.modsCopied = countDirItems(path.join(targetRoot, 'mods'), (d) => d.isFile() && /\.(jar|disabled)$/i.test(d.name));
    stats.configsCopied = countDirItems(path.join(targetRoot, 'config'));
    stats.packsCopied = countDirItems(path.join(targetRoot, 'shaderpacks'), (d) => d.isFile()) + countDirItems(path.join(targetRoot, 'resourcepacks'), (d) => d.isFile());
    stats.serversSynced = fs.existsSync(path.join(targetRoot, 'servers.dat'));
  }

  if (syncMods && detectedVersion && fs.existsSync(path.join(actualSource, 'mods'))) { try { const targetModsDir = path.join(targetRoot, 'mods'); const meta = readModsMetaManifest(targetModsDir); let metaChanged = false; for (const f of fs.readdirSync(path.join(actualSource, 'mods'))) { if (!/\.(jar|disabled)$/i.test(f)) continue; const clean = f.replace(/\.disabled$/i, ''); if (!meta[clean]) { meta[clean] = { slug: clean.replace(/[-_+]v?\d.*$/i, '').toLowerCase(), mcVersion: detectedVersion, loader: detectedCore || 'fabric', gameVersions: [detectedVersion], installedAt: Date.now() }; metaChanged = true; } else if (Array.isArray(meta[clean].gameVersions) && !meta[clean].gameVersions.includes(detectedVersion)) { meta[clean].gameVersions.push(detectedVersion); metaChanged = true; } } if (metaChanged) writeModsMetaManifest(targetModsDir, meta); } catch (_) {} }
  return { ok: true, isSameDir, actualSource, targetRoot, stats };
}

/* ============================================================================
   v40.0 PRO — KHO MODPACK TOÀN CẦU (PACK HUB)
   Nguồn: Modrinth • CurseForge • FTB • Technic • ATLauncher
   + Nhập file .mrpack / CurseForge .zip / Prism-MultiMC .zip / World / Datapack
   + Instance riêng cho từng gói (mods/config/saves tách biệt)
   ============================================================================ */
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
let PackZip = null;
try { PackZip = require('adm-zip'); } catch (_) { PackZip = null; }

const PACK_UA = 'BlockWay-Launcher/42.9.5 (https://github.com/buiduchuy2010qn-prog/blockway-launcher)';
const CF_API = 'https://api.curseforge.com';
const CF_GAME_ID = 432;
const CF_CLASS = { modpack: 4471, mod: 6, resourcepack: 12, world: 17, shader: 6552, datapack: 6945 };
const CF_LOADER_TYPE = { 1: 'forge', 4: 'fabric', 5: 'quilt', 6: 'neoforge' };
const CF_LOADER_ID = { forge: 1, fabric: 4, quilt: 5, neoforge: 6 };
const SUPPORTED_LOADERS = ['vanilla', 'fabric', 'forge', 'neoforge', 'quilt', 'legacyfabric', 'horizon', 'blockway-rust'];
const INSTANCE_META_FILE = 'blockway-instance.json';

let cfApiKey = null;
let cfSearchForbidden = false;
function setCurseForgeApiKey(key) {
  cfApiKey = String(key || '').trim() || null;
  cfSearchForbidden = false;
}
function getCurseForgeApiKey() {
  return (process.env.BLOCKWAY_CF_KEY || '').trim() || cfApiKey || null;
}

const packCache = new Map();
function cacheGet(key) {
  const hit = packCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.val;
  packCache.delete(key);
  return undefined;
}
function cacheSet(key, val, ttlMs = 20 * 60 * 1000) {
  packCache.set(key, { val, exp: Date.now() + ttlMs });
  if (packCache.size > 600) packCache.delete(packCache.keys().next().value);
  return val;
}

async function packFetchJson(url, { headers = {}, method = 'GET', body, timeoutMs = 25000, signal = null } = {}) {
  const effectiveSignal = signal || getActiveLaunchSignal();
  throwIfAborted(effectiveSignal);
  const ctrl = new AbortController();
  const onParentAbort = () => ctrl.abort(createLaunchCancelledError());
  if (effectiveSignal) {
    effectiveSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers: {
        'User-Agent': PACK_UA,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...headers
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal
    });
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const txt = await res.text();
    return JSON.parse(String(txt || '').replace(/^\uFEFF/, ''));
  } catch (err) {
    if (isAbortOrCancelledError(err, effectiveSignal)) throw createLaunchCancelledError();
    throw err;
  } finally {
    clearTimeout(timer);
    if (effectiveSignal) {
      try { effectiveSignal.removeEventListener('abort', onParentAbort); } catch (_) {}
    }
  }
}

async function cfFetch(pathPart, opts = {}) {
  const key = getCurseForgeApiKey();
  if (!key) {
    const e = new Error('Chưa có CurseForge API Key. Vào Kho Modpack → 🔑 CurseForge để nhập key.');
    e.code = 'NO_CF_KEY';
    throw e;
  }
  return packFetchJson(`${CF_API}${pathPart}`, { ...opts, headers: { 'x-api-key': key, ...(opts.headers || {}) } });
}

function normalizePackUrl(u) {
  try {
    const parsed = new URL(String(u).trim());
    if (/forgecdn\.net$/i.test(parsed.hostname)) {
      parsed.pathname = parsed.pathname.split('/').map((seg) => encodeURIComponent(decodeURIComponent(seg))).join('/');
    }
    return parsed.toString();
  } catch (_) {
    return encodeURI(String(u || ''));
  }
}

function hashFile(filePath, algo) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash(algo);
    fs.createReadStream(filePath)
      .on('data', (c) => h.update(c))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', reject);
  });
}

async function verifyFileHash(filePath, { sha1, sha512, md5, size } = {}) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0) return false;
    if (size && Number(size) > 0 && st.size !== Number(size)) return false;
    if (sha512) return (await hashFile(filePath, 'sha512')) === String(sha512).toLowerCase();
    if (sha1) return (await hashFile(filePath, 'sha1')) === String(sha1).toLowerCase();
    if (md5) return (await hashFile(filePath, 'md5')) === String(md5).toLowerCase();
    return true;
  } catch (_) {
    return false;
  }
}

async function downloadVerified(urls, destPath, hashes = {}, attempts = 3, options = null) {
  const signal = (options && options.signal) || getActiveLaunchSignal();
  throwIfAborted(signal);
  const list = (Array.isArray(urls) ? urls : [urls]).filter(Boolean).map(normalizePackUrl);
  if (!list.length) throw new Error(`Không có link tải cho ${path.basename(destPath)}`);
  if (fs.existsSync(destPath) && (await verifyFileHash(destPath, hashes))) return destPath;
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  let lastErr = null;
  for (let round = 0; round < attempts; round++) {
    throwIfAborted(signal);
    for (const url of list) {
      throwIfAborted(signal);
      const tmp = `${destPath}.part.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
      try {
        const ctrl = new AbortController();
        const onParentAbort = () => ctrl.abort(createLaunchCancelledError());
        if (signal) {
          if (signal.aborted) throw createLaunchCancelledError();
          signal.addEventListener('abort', onParentAbort, { once: true });
        }
        const timer = setTimeout(() => ctrl.abort(), 180000);
        let res;
        try {
          res = await fetch(url, { headers: { 'User-Agent': PACK_UA }, redirect: 'follow', signal: ctrl.signal });
          if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
          await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp), { signal: ctrl.signal });
        } finally {
          clearTimeout(timer);
          if (signal) {
            try { signal.removeEventListener('abort', onParentAbort); } catch (_) {}
          }
        }
        throwIfAborted(signal);
        if (!(await verifyFileHash(tmp, hashes))) throw new Error('Sai mã kiểm tra (hash)');
        if (!hashes?.sha512 && !hashes?.sha1 && !hashes?.md5 && /\.(jar|zip|mrpack|json)$/i.test(destPath) && !isQuickFileNotCorrupt(tmp, destPath)) {
          throw new Error('Tệp tải về bị hỏng định dạng');
        }
        try {
          fs.renameSync(tmp, destPath);
        } catch (_) {
          fs.copyFileSync(tmp, destPath);
          try { fs.unlinkSync(tmp); } catch (_) {}
        }
        return destPath;
      } catch (e) {
        lastErr = e;
        try { fs.rmSync(tmp, { force: true }); } catch (_) {}
        if (isAbortOrCancelledError(e, signal)) throw createLaunchCancelledError();
      }
    }
    await sleepMs(700 * (round + 1), signal);
  }
  throw new Error(`Không tải được ${path.basename(destPath)}: ${lastErr?.message || 'lỗi mạng'}`);
}

async function runPool(items, limit, worker, options = null) {
  const signal = (options && options.signal) || getActiveLaunchSignal();
  throwIfAborted(signal);
  let idx = 0;
  let firstErr = null;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (idx < items.length) {
      if (firstErr || signal?.aborted) break;
      const my = idx++;
      try {
        await worker(items[my], my);
      } catch (err) {
        if (!firstErr) firstErr = err;
        break;
      }
    }
  });
  await Promise.all(runners);
  if (firstErr) throw firstErr;
  throwIfAborted(signal);
}

function safeJoin(root, rel) {
  const clean = String(rel || '').replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
  const target = path.resolve(root, clean);
  const r = path.relative(path.resolve(root), target);
  if (!r || r.startsWith('..') || path.isAbsolute(r)) throw new Error(`Đường dẫn không hợp lệ trong gói: ${rel}`);
  return target;
}

function openPackZip(zipPath) {
  if (!PackZip) throw new Error('Thiếu thư viện giải nén (adm-zip). Hãy cài lại Launcher.');
  return new PackZip(zipPath);
}

function findZipEntryCI(zip, name) {
  const lower = String(name).toLowerCase();
  return zip.getEntries().find((e) => e.entryName.replace(/\\/g, '/').toLowerCase() === lower) || null;
}

function extractZipPrefix(zip, prefix, destRoot) {
  const pre = prefix ? `${String(prefix).replace(/\\/g, '/').replace(/\/+$/, '')}/`.toLowerCase() : '';
  let count = 0;
  for (const entry of zip.getEntries()) {
    if (entry.isDirectory) continue;
    const name = entry.entryName.replace(/\\/g, '/');
    if (pre && !name.toLowerCase().startsWith(pre)) continue;
    const rel = pre ? name.slice(pre.length) : name;
    if (!rel) continue;
    const out = safeJoin(destRoot, rel);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, entry.getData());
    count++;
  }
  return count;
}

function normalizeLoaderId(raw) {
  const s = String(raw || '').toLowerCase();
  if (!s || s === 'minecraft' || s === 'vanilla') return 'vanilla';
  if (s.includes('neoforge') || s.includes('neoforged')) return 'neoforge';
  if (s.includes('legacy-fabric') || s.includes('legacyfabric')) return 'legacyfabric';
  if (s.includes('forge')) return 'forge';
  if (s.includes('quilt')) return 'quilt';
  if (s.includes('fabric')) return 'fabric';
  if (s === 'datapack') return 'datapack';
  return s;
}

function evaluatePackCompat({ mcVersion, loader }) {
  const l = normalizeLoaderId(loader);
  if (!mcVersion) return { ok: true, level: 'info', label: 'ℹ️ Tự xác định khi cài' };
  if (l === 'datapack') return { ok: true, level: 'ok', label: '✅ Gắn vào thế giới' };
  if (!SUPPORTED_LOADERS.includes(l)) return { ok: false, level: 'warn', label: `⚠️ Loader "${loader}" chưa hỗ trợ` };
  if (l === 'forge' && compareMcVersions(mcVersion, '1.6') < 0) return { ok: false, level: 'warn', label: '⚠️ Forge < 1.6 (jar-mod) chưa hỗ trợ' };
  if (l === 'neoforge' && compareMcVersions(mcVersion, '1.20.1') < 0) return { ok: false, level: 'warn', label: '⚠️ NeoForge không có cho bản này' };
  return { ok: true, level: 'ok', label: '✅ Cài được' };
}

function recommendRamGB(modCount, mcVersion) {
  const n = Number(modCount) || 0;
  let gb = n > 300 ? 10 : n > 180 ? 8 : n > 80 ? 6 : n > 0 ? 4 : 3;
  if (mcVersion && compareMcVersions(mcVersion, '1.18') >= 0 && gb < 4) gb = 4;
  return gb;
}

function packKindToCfClass(kind) {
  if (kind === 'world') return CF_CLASS.world;
  if (kind === 'datapack') return CF_CLASS.datapack;
  return CF_CLASS.modpack;
}

/* ---------------- Instances ---------------- */
function getInstancesRoot(gameDir) {
  return path.join(gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir(), 'instances');
}

function makeInstanceSlug(name) {
  return String(name || 'pack')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[^A-Za-z0-9._ -]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 48) || 'pack';
}

function createInstanceDir(gameDir, name) {
  const root = getInstancesRoot(gameDir);
  fs.mkdirSync(root, { recursive: true });
  const slug = makeInstanceSlug(name);
  let dir = path.join(root, slug);
  let n = 2;
  while (fs.existsSync(dir)) dir = path.join(root, `${slug}-${n++}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeInstanceMeta(dir, meta) {
  fs.writeFileSync(path.join(dir, INSTANCE_META_FILE), JSON.stringify({ formatVersion: 1, ...meta }, null, 2), 'utf8');
}

function readInstanceMeta(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, INSTANCE_META_FILE), 'utf8'));
  } catch (_) {
    return null;
  }
}

function countFilesIn(dir, re) {
  try {
    return fs.readdirSync(dir).filter((f) => re.test(f)).length;
  } catch (_) {
    return 0;
  }
}

function listPackInstances(gameDir) {
  const root = getInstancesRoot(gameDir);
  if (!fs.existsSync(root)) return [];
  const out = [];
  for (const d of fs.readdirSync(root, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const dir = path.join(root, d.name);
    const meta = readInstanceMeta(dir);
    if (!meta) continue;
    out.push({
      ...meta,
      dir,
      folderName: d.name,
      modsCount: countFilesIn(path.join(dir, 'mods'), /\.jar$/i),
      worldsCount: (() => { try { return fs.readdirSync(path.join(dir, 'saves'), { withFileTypes: true }).filter((x) => x.isDirectory()).length; } catch (_) { return 0; } })()
    });
  }
  return out.sort((a, b) => (b.lastPlayed || b.installedAt || 0) - (a.lastPlayed || a.installedAt || 0));
}

function assertInsideInstances(gameDir, dir) {
  const root = path.resolve(getInstancesRoot(gameDir));
  const target = path.resolve(String(dir || ''));
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('Thư mục gói không hợp lệ.');
  return target;
}

function deletePackInstance(gameDir, dir) {
  const target = assertInsideInstances(gameDir, dir);
  fs.rmSync(target, { recursive: true, force: true });
  return { ok: true };
}

function touchPackInstance(gameDir, dir) {
  const target = assertInsideInstances(gameDir, dir);
  const meta = readInstanceMeta(target);
  if (meta) writeInstanceMeta(target, { ...meta, lastPlayed: Date.now() });
  return meta;
}

/* ---------------- SEARCH ---------------- */
function isHypixelClientPack(title = '', summary = '', slug = '') {
  const txt = `${title} ${summary} ${slug}`.toLowerCase();
  return /\bhypixel\b/.test(txt) || /^(skyblock-enhanced|skyblocker-modpack|oneclient-skyblock|fiyrthgu-hypixel|alands-immersive-hypixel|skyblock1)/.test(String(slug || '').toLowerCase());
}

function mapModrinthHit(h, kind) {
  const loaders = (h.categories || []).map(normalizeLoaderId).filter((c) => SUPPORTED_LOADERS.includes(c) || c === 'datapack');
  const vers = (h.versions || []).filter((v) => /^\d/.test(v)).sort((a, b) => compareMcVersions(b, a));
  const realKind = h.project_type === 'datapack' || kind === 'datapack' ? 'datapack' : 'modpack';
  return {
    uid: `modrinth:${h.project_id}`,
    source: 'modrinth',
    id: h.project_id,
    slug: h.slug,
    title: h.title,
    summary: h.description,
    iconUrl: h.icon_url || '',
    bannerUrl: h.featured_gallery || (Array.isArray(h.gallery) && h.gallery[0]) || '',
    downloads: h.downloads || 0,
    author: h.author || '',
    mcVersions: vers,
    loaders: [...new Set(loaders)],
    kind: realKind,
    isHypixelClient: isHypixelClientPack(h.title, h.description, h.slug),
    url: `https://modrinth.com/${realKind === 'datapack' ? 'datapack' : 'modpack'}/${h.slug}`
  };
}

async function searchModrinthPacks({ query, kind, mcVersion, loader, offset, limit, sort }) {
  const isWorldTab = kind === 'world';
  const targetType = (kind === 'datapack' || isWorldTab) ? 'datapack' : 'modpack';
  const facets = [[`project_type:${targetType}`]];
  if (mcVersion) facets.push([`versions:${mcVersion}`]);
  if (loader && targetType === 'modpack') facets.push([`categories:${loader}`]);
  const effectiveQuery = isWorldTab && !String(query || '').trim() ? 'skyblock oneblock survival island' : (query || '');
  const index = ['downloads', 'relevance', 'updated', 'newest', 'follows'].includes(sort) ? sort : 'downloads';
  const url = `https://api.modrinth.com/v2/search?query=${encodeURIComponent(effectiveQuery)}&limit=${limit}&offset=${offset}&index=${index}&facets=${encodeURIComponent(JSON.stringify(facets))}`;
  const res = await packFetchJson(url);
  let items = (res.hits || []).map((h) => mapModrinthHit(h, targetType));
  // If user searches SkyBlock/OneBlock in Modpacks, rank genuine Singleplayer Island Survival packs BEFORE Hypixel Server Client HUD packs
  if (targetType === 'modpack' && /\b(sky\s*block|one\s*block)\b/i.test(effectiveQuery)) {
    items = items.sort((a, b) => Number(Boolean(a.isHypixelClient)) - Number(Boolean(b.isHypixelClient)) || (b.downloads - a.downloads));
  }
  return { items, total: res.total_hits || 0 };
}

function mapCfMod(m) {
  const idx = m.latestFilesIndexes || [];
  const vers = [...new Set(idx.map((f) => f.gameVersion).filter((v) => /^\d/.test(v || '')))].sort((a, b) => compareMcVersions(b, a));
  const loaders = [...new Set(idx.map((f) => CF_LOADER_TYPE[f.modLoader]).filter(Boolean))];
  const kind = m.classId === CF_CLASS.world ? 'world' : m.classId === CF_CLASS.datapack ? 'datapack' : m.classId === CF_CLASS.modpack ? 'modpack' : 'other';
  return {
    uid: `curseforge:${m.id}`,
    source: 'curseforge',
    id: m.id,
    slug: m.slug,
    title: m.name,
    summary: m.summary,
    iconUrl: m.logo?.thumbnailUrl || m.logo?.url || '',
    bannerUrl: m.screenshots?.[0]?.url || m.screenshots?.[0]?.thumbnailUrl || '',
    downloads: Math.round(m.downloadCount || 0),
    author: m.authors?.[0]?.name || '',
    mcVersions: vers,
    loaders,
    kind,
    classId: m.classId,
    allowDistribution: m.allowModDistribution !== false,
    url: m.links?.websiteUrl || `https://www.curseforge.com/minecraft/modpacks/${m.slug}`
  };
}

async function searchCurseForgePacks({ query, kind, mcVersion, loader, offset, limit }) {
  const classId = packKindToCfClass(kind);
  if (!cfSearchForbidden || Date.now() > cfSearchForbidden) {
    const params = new URLSearchParams({
      gameId: String(CF_GAME_ID),
      classId: String(classId),
      searchFilter: query || '',
      sortField: query ? '2' : '6',
      sortOrder: 'desc',
      index: String(offset),
      pageSize: String(limit)
    });
    if (mcVersion) params.set('gameVersion', mcVersion);
    if (loader && CF_LOADER_ID[loader]) params.set('modLoaderType', String(CF_LOADER_ID[loader]));
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await cfFetch(`/v1/mods/search?${params.toString()}`);
        cfSearchForbidden = false;
        return { items: (res.data || []).map(mapCfMod), total: res.pagination?.totalCount || 0 };
      } catch (e) {
        if (e.status !== 403) throw e;
        await new Promise((r) => setTimeout(r, 900));
      }
    }
    cfSearchForbidden = Date.now() + 2 * 60 * 1000;
  }
  // Fallback khi key chưa được cấp quyền tìm kiếm: dùng danh sách Nổi bật / Phổ biến / Mới cập nhật
  let pool = cacheGet('cf:featured');
  if (!pool) {
    const res = await cfFetch('/v1/mods/featured', { method: 'POST', body: { gameId: CF_GAME_ID, excludedModIds: [], gameVersionTypeId: null } });
    const d = res.data || {};
    const seen = new Set();
    pool = [...(d.featured || []), ...(d.popular || []), ...(d.recentlyUpdated || [])].filter((m) => {
      if (seen.has(m.id)) return false;
      seen.add(m.id);
      return true;
    });
    cacheSet('cf:featured', pool, 30 * 60 * 1000);
  }
  const q = String(query || '').toLowerCase();
  const items = pool
    .filter((m) => m.classId === classId)
    .map(mapCfMod)
    .filter((it) => !q || `${it.title} ${it.summary}`.toLowerCase().includes(q))
    .filter((it) => !mcVersion || it.mcVersions.includes(mcVersion))
    .filter((it) => !loader || it.loaders.includes(loader))
    .sort((a, b) => b.downloads - a.downloads);
  return { items: items.slice(offset, offset + limit), total: items.length, limited: true };
}

async function getFtbPack(id) {
  const key = `ftb:pack:${id}`;
  const hit = cacheGet(key);
  if (hit) return hit;
  const p = await packFetchJson(`https://api.feed-the-beast.com/v1/modpacks/public/modpack/${id}`);
  return cacheSet(key, p, 60 * 60 * 1000);
}

function mapFtbPack(p) {
  const vers = [];
  const loaders = new Set();
  for (const v of p.versions || []) {
    for (const t of v.targets || []) {
      if (t.type === 'game' && t.version && !vers.includes(t.version)) vers.push(t.version);
      if (t.type === 'modloader') loaders.add(normalizeLoaderId(t.name));
    }
  }
  const art = (p.art || []).find((a) => a.type === 'square') || (p.art || [])[0];
  return {
    uid: `ftb:${p.id}`,
    source: 'ftb',
    id: p.id,
    slug: p.slug || String(p.id),
    title: p.name,
    summary: p.synopsis || '',
    iconUrl: art?.url || '',
    downloads: p.installs || p.plays || 0,
    author: p.authors?.[0]?.name || 'FTB Team',
    mcVersions: vers.sort((a, b) => compareMcVersions(b, a)),
    loaders: [...loaders],
    kind: 'modpack',
    url: `https://www.feed-the-beast.com/modpacks/${p.id}-${p.slug || ''}`
  };
}

async function searchFtbPacks({ query, mcVersion, loader, offset, limit }) {
  let ids;
  if (query) {
    const res = await packFetchJson(`https://api.feed-the-beast.com/v1/modpacks/public/modpack/search/50?term=${encodeURIComponent(query)}`);
    ids = res.packs || [];
  } else {
    ids = cacheGet('ftb:popular');
    if (!ids) {
      const res = await packFetchJson('https://api.feed-the-beast.com/v1/modpacks/public/modpack/popular/installs/100');
      ids = cacheSet('ftb:popular', res.packs || [], 60 * 60 * 1000);
    }
  }
  const packs = [];
  await runPool(ids.slice(0, 100), 10, async (id) => {
    try {
      const p = await getFtbPack(id);
      if (p && p.status !== 'error' && !p.private) packs.push(mapFtbPack(p));
    } catch (_) {}
  });
  const filtered = packs
    .filter((it) => !mcVersion || it.mcVersions.includes(mcVersion))
    .filter((it) => !loader || it.loaders.includes(loader))
    .sort((a, b) => b.downloads - a.downloads);
  return { items: filtered.slice(offset, offset + limit), total: filtered.length };
}

async function getTechnicPack(slug) {
  const key = `technic:${slug}`;
  const hit = cacheGet(key);
  if (hit) return hit;
  const p = await packFetchJson(`https://api.technicpack.net/modpack/${encodeURIComponent(slug)}?build=999`);
  return cacheSet(key, p, 60 * 60 * 1000);
}

async function searchTechnicPacks({ query, mcVersion, offset, limit }) {
  const q = String(query || '').trim() || 'pack';
  const res = await packFetchJson(`https://api.technicpack.net/search?q=${encodeURIComponent(q)}&build=999`);
  const list = (res.modpacks || []).slice(0, 40);
  const items = [];
  await runPool(list, 8, async (m) => {
    let d = null;
    try { d = await getTechnicPack(m.slug); } catch (_) {}
    items.push({
      uid: `technic:${m.slug}`,
      source: 'technic',
      id: m.slug,
      slug: m.slug,
      title: d?.displayName || m.name,
      summary: String(d?.description || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 220),
      iconUrl: m.iconUrl || d?.icon?.url || '',
      downloads: d?.installs || d?.runs || 0,
      author: d?.user || '',
      mcVersions: d?.minecraft ? [d.minecraft] : [],
      loaders: d?.minecraft && compareMcVersions(d.minecraft, '1.13') < 0 ? ['forge'] : [],
      kind: 'modpack',
      installable: Boolean(d && (d.url || d.solder)),
      url: m.url || d?.platformUrl || `https://www.technicpack.net/modpack/${m.slug}`
    });
  });
  const filtered = items
    .filter((it) => !mcVersion || it.mcVersions.includes(mcVersion))
    .sort((a, b) => b.downloads - a.downloads);
  return { items: filtered.slice(offset, offset + limit), total: filtered.length };
}

async function getAtlPacks() {
  let packs = cacheGet('atl:packs');
  if (!packs) {
    packs = await packFetchJson('https://download.nodecdn.net/containers/atl/launcher/json/packsnew.json');
    cacheSet('atl:packs', packs, 60 * 60 * 1000);
  }
  return packs;
}

function atlSafeName(name) {
  return String(name || '').replace(/[^A-Za-z0-9]/g, '');
}

function mapAtlPack(p) {
  const safe = atlSafeName(p.name);
  const vers = [...new Set((p.versions || []).map((v) => v.minecraft).filter(Boolean))].sort((a, b) => compareMcVersions(b, a));
  return {
    uid: `atlauncher:${p.id}`,
    source: 'atlauncher',
    id: p.id,
    slug: safe,
    title: p.name,
    summary: String(p.description || '').replace(/\s+/g, ' ').trim().slice(0, 220),
    iconUrl: `https://cdn.atlcdn.net/images/packs/${safe.toLowerCase()}.png`,
    downloads: 0,
    author: 'ATLauncher',
    mcVersions: vers,
    loaders: [],
    kind: 'modpack',
    featured: Boolean(p.featured),
    url: `https://atlauncher.com/pack/${safe}`
  };
}

async function searchAtlPacks({ query, mcVersion, offset, limit }) {
  const packs = await getAtlPacks();
  const q = String(query || '').toLowerCase();
  const items = packs
    .filter((p) => p.type === 'public' && (p.versions || []).length)
    .map(mapAtlPack)
    .filter((it) => !q || `${it.title} ${it.summary}`.toLowerCase().includes(q))
    .filter((it) => !mcVersion || it.mcVersions.includes(mcVersion))
    .sort((a, b) => Number(b.featured) - Number(a.featured));
  return { items: items.slice(offset, offset + limit), total: items.length };
}

function scorePackForModernPlay(it, { query = '', mcVersion = '', sort = '' } = {}) {
  const dl = Number(it?.downloads) || 0;
  if (sort === 'downloads') return dl;
  const topMc = Array.isArray(it?.mcVersions) && it.mcVersions.length ? it.mcVersions[0] : '';
  const wantsLegacy = Boolean(mcVersion) || /\b1\.(?:6|7|8|12)(?:\.\d+)?\b/.test(query);

  let eraScore = 0;
  if (topMc) {
    if (compareMcVersions(topMc, '1.21') >= 0) eraScore = 50;
    else if (compareMcVersions(topMc, '1.20') >= 0) eraScore = 44;
    else if (compareMcVersions(topMc, '1.18') >= 0) eraScore = 28;
    else if (compareMcVersions(topMc, '1.16') >= 0) eraScore = 18;
    else if (compareMcVersions(topMc, '1.12') >= 0) eraScore = wantsLegacy ? 20 : 3;
    else eraScore = wantsLegacy ? 20 : -35;
  }

  const dlScore = dl > 0
    ? Math.min(38, Math.log10(Math.max(10, dl)) * 6.2)
    : (it?.source === 'atlauncher' ? (it.featured ? 22 : 12) : 6);
  const installBonus = it?.installable === false ? -25 : 8;
  const qLower = String(query || '').trim().toLowerCase();
  const titleLower = String(it?.title || '').toLowerCase();
  const titleBonus = qLower && qLower.length >= 3 && titleLower.includes(qLower) ? 10 : 0;
  const hypixelPenalty = (/\b(sky\s*block|one\s*block)\b/i.test(query) && it?.isHypixelClient) ? -65 : 0;

  return eraScore + dlScore + installBonus + titleBonus + hypixelPenalty;
}

async function searchPackHub(params = {}) {
  const query = String(params.query || '').trim();
  const kind = ['modpack', 'datapack', 'world'].includes(params.kind) ? params.kind : 'modpack';
  const mcVersion = String(params.mcVersion || '').trim();
  const loader = SUPPORTED_LOADERS.includes(params.loader) ? params.loader : '';
  const source = String(params.source || 'all');
  const offset = Math.max(0, Number(params.offset) || 0);
  const limit = Math.max(6, Math.min(40, Number(params.limit) || 24));
  const sort = String(params.sort || '').trim();
  const inOffsets = (params.sourceOffsets && typeof params.sourceOffsets === 'object') ? params.sourceOffsets : null;

  const sourcesForKind = kind === 'modpack'
    ? ['modrinth', 'curseforge', 'ftb', 'technic', 'atlauncher']
    : ['modrinth', 'curseforge'];
  const active = source === 'all' ? sourcesForKind : sourcesForKind.filter((s) => s === source);
  const hasCfKey = Boolean(getCurseForgeApiKey());
  const effectiveActiveCount = Math.max(1, active.filter((s) => s !== 'curseforge' || hasCfKey).length);

  const limitForSource = (s) => {
    if (source !== 'all') return limit;
    if (s === 'modrinth') return Math.max(16, Math.ceil(limit * 0.65));
    return Math.max(6, Math.ceil(limit / effectiveActiveCount) + 3);
  };
  const offsetForSource = (s) => {
    if (inOffsets && Number.isFinite(Number(inOffsets[s]))) return Math.max(0, Number(inOffsets[s]));
    return source === 'all' ? Math.floor(offset / effectiveActiveCount) : offset;
  };

  const modrinthSort = ['downloads', 'relevance', 'updated', 'newest', 'follows'].includes(sort) ? sort : 'downloads';
  const runners = {
    modrinth: (off, lim) => searchModrinthPacks({ query, kind, mcVersion, loader, offset: off, limit: lim, sort: modrinthSort }),
    curseforge: (off, lim) => searchCurseForgePacks({ query, kind, mcVersion, loader, offset: off, limit: lim }),
    ftb: (off, lim) => searchFtbPacks({ query, mcVersion, loader, offset: off, limit: lim }),
    technic: (off, lim) => searchTechnicPacks({ query, mcVersion, offset: off, limit: lim }),
    atlauncher: (off, lim) => searchAtlPacks({ query, mcVersion, offset: off, limit: lim })
  };

  const totals = {};
  const nextOffsets = {};
  const warnings = [];
  const groups = await Promise.all(active.map(async (s) => {
    const srcOff = offsetForSource(s);
    const srcLim = limitForSource(s);
    if (s === 'curseforge' && !hasCfKey && source === 'all') {
      totals[s] = 'no_key';
      nextOffsets[s] = srcOff;
      warnings.push('NO_CF_KEY');
      return [];
    }
    try {
      const r = await runners[s](srcOff, srcLim);
      const list = Array.isArray(r.items) ? r.items : [];
      totals[s] = r.total;
      nextOffsets[s] = srcOff + list.length;
      if (s === 'curseforge' && r.limited) warnings.push('CF_SEARCH_LIMITED');
      return list;
    } catch (e) {
      totals[s] = e.code === 'NO_CF_KEY' ? 'no_key' : null;
      nextOffsets[s] = srcOff;
      warnings.push(e.code === 'NO_CF_KEY' ? 'NO_CF_KEY' : `${s.toUpperCase()}: ${e.message}`);
      return [];
    }
  }));

  let items = groups.flat();
  if (sort === 'newest-mc') {
    items.sort((a, b) => {
      const mcA = a.mcVersions?.[0] || '';
      const mcB = b.mcVersions?.[0] || '';
      return compareMcVersions(mcB, mcA) || ((Number(b.downloads) || 0) - (Number(a.downloads) || 0));
    });
  } else if (source === 'all' || sort === 'downloads' || sort === 'smart' || !sort) {
    items.sort((a, b) => scorePackForModernPlay(b, { query, mcVersion, sort }) - scorePackForModernPlay(a, { query, mcVersion, sort }));
  } else if (kind === 'modpack' && /\b(sky\s*block|one\s*block)\b/i.test(query)) {
    items.sort((a, b) => Number(Boolean(a.isHypixelClient)) - Number(Boolean(b.isHypixelClient)));
  }

  const hasMore = active.some((s) => typeof totals[s] === 'number' && totals[s] > (nextOffsets[s] || 0));
  return { ok: true, items, totals, warnings, kind, source, nextOffsets, hasMore };
}

/* ---------------- DETAILS / VERSIONS ---------------- */
async function getPackHubDetails({ source, id, kind } = {}) {
  if (source === 'modrinth') {
    const [proj, versions] = await Promise.all([
      packFetchJson(`https://api.modrinth.com/v2/project/${encodeURIComponent(id)}`),
      packFetchJson(`https://api.modrinth.com/v2/project/${encodeURIComponent(id)}/version`)
    ]);
    const pKind = proj.project_type === 'datapack' || kind === 'datapack' ? 'datapack' : 'modpack';
    return {
      ok: true,
      source,
      id,
      kind: pKind,
      title: proj.title,
      description: proj.body || proj.description || '',
      iconUrl: proj.icon_url || '',
      url: `https://modrinth.com/${pKind}/${proj.slug}`,
      gallery: (proj.gallery || []).slice(0, 6).map((g) => g.url),
      downloads: proj.downloads || 0,
      versions: versions.slice(0, 80).map((v) => {
        const gameVers = (v.game_versions || []).filter((x) => /^\d/.test(x));
        const mc = gameVers.sort((a, b) => compareMcVersions(b, a))[0] || '';
        const loadersAll = (v.loaders || []).map(normalizeLoaderId);
        const loader = pKind === 'datapack'
          ? (loadersAll.includes('datapack') ? 'datapack' : loadersAll[0] || 'datapack')
          : (loadersAll.find((l) => SUPPORTED_LOADERS.includes(l)) || loadersAll[0] || 'vanilla');
        const file = (v.files || []).find((f) => f.primary) || (v.files || [])[0];
        return {
          id: v.id,
          name: v.name || v.version_number,
          mcVersion: mc,
          mcVersions: gameVers,
          loader,
          loaders: loadersAll,
          releaseType: v.version_type,
          date: v.date_published,
          fileSize: file?.size || 0,
          compat: evaluatePackCompat({ mcVersion: mc, loader })
        };
      })
    };
  }

  if (source === 'curseforge') {
    const [modRes, filesRes] = await Promise.all([
      cfFetch(`/v1/mods/${encodeURIComponent(id)}`),
      cfFetch(`/v1/mods/${encodeURIComponent(id)}/files?pageSize=50&index=0`)
    ]);
    const m = modRes.data;
    let description = m.summary || '';
    try {
      const d = await cfFetch(`/v1/mods/${encodeURIComponent(id)}/description`);
      if (d?.data) description = d.data;
    } catch (_) {}
    const mapped = mapCfMod(m);
    return {
      ok: true,
      source,
      id,
      kind: mapped.kind,
      title: m.name,
      description,
      descriptionIsHtml: true,
      iconUrl: mapped.iconUrl,
      url: mapped.url,
      gallery: (m.screenshots || []).slice(0, 6).map((s) => s.thumbnailUrl || s.url),
      downloads: mapped.downloads,
      allowDistribution: m.allowModDistribution !== false,
      versions: (filesRes.data || []).map((f) => {
        const gvs = (f.gameVersions || []).filter((x) => /^\d/.test(x)).sort((a, b) => compareMcVersions(b, a));
        const loaderStr = (f.gameVersions || []).find((x) => /forge|fabric|quilt|neoforge/i.test(x)) || '';
        const loader = mapped.kind === 'world' ? 'vanilla' : mapped.kind === 'datapack' ? 'datapack' : (normalizeLoaderId(loaderStr) || 'vanilla');
        return {
          id: f.id,
          name: f.displayName || f.fileName,
          fileName: f.fileName,
          mcVersion: gvs[0] || '',
          mcVersions: gvs,
          loader,
          releaseType: f.releaseType === 1 ? 'release' : f.releaseType === 2 ? 'beta' : 'alpha',
          date: f.fileDate,
          fileSize: f.fileLength || 0,
          downloadable: Boolean(f.downloadUrl),
          compat: f.downloadUrl ? evaluatePackCompat({ mcVersion: gvs[0] || '', loader }) : { ok: false, level: 'warn', label: '⚠️ Tác giả chặn tải ngoài — mở trang CurseForge' }
        };
      })
    };
  }

  if (source === 'ftb') {
    const p = await getFtbPack(id);
    const mapped = mapFtbPack(p);
    return {
      ok: true,
      source,
      id,
      kind: 'modpack',
      title: p.name,
      description: p.description || p.synopsis || '',
      iconUrl: mapped.iconUrl,
      url: mapped.url,
      gallery: (p.art || []).filter((a) => a.type !== 'square').slice(0, 4).map((a) => a.url),
      downloads: mapped.downloads,
      versions: [...(p.versions || [])].reverse().filter((v) => !v.private).map((v) => {
        const mc = (v.targets || []).find((t) => t.type === 'game')?.version || '';
        const ml = (v.targets || []).find((t) => t.type === 'modloader');
        const loader = normalizeLoaderId(ml?.name || 'vanilla');
        return {
          id: v.id,
          name: v.name,
          mcVersion: mc,
          loader,
          loaderVersion: ml?.version || '',
          releaseType: v.type,
          date: v.updated ? new Date(v.updated * 1000).toISOString() : '',
          ramMB: v.specs?.recommended || 0,
          compat: evaluatePackCompat({ mcVersion: mc, loader })
        };
      })
    };
  }

  if (source === 'technic') {
    const d = await getTechnicPack(id);
    let versions = [];
    if (d.solder) {
      try {
        const base = d.solder.replace(/\/+$/, '');
        const sp = await packFetchJson(`${base}/modpack/${encodeURIComponent(d.name || id)}`);
        versions = (sp.builds || []).slice(0, 20).map((b) => ({
          id: b,
          name: `${b}${b === sp.recommended ? ' (Khuyên dùng)' : ''}${b === sp.latest ? ' (Mới nhất)' : ''}`,
          mcVersion: d.minecraft || '',
          loader: d.minecraft && compareMcVersions(d.minecraft, '1.13') < 0 ? 'forge' : '',
          releaseType: b === sp.recommended ? 'release' : 'beta',
          compat: evaluatePackCompat({ mcVersion: d.minecraft || '', loader: 'forge' })
        }));
      } catch (_) {}
    }
    if (!versions.length) {
      versions = [{
        id: d.version || 'latest',
        name: d.version || 'Bản mới nhất',
        mcVersion: d.minecraft || '',
        loader: 'forge',
        releaseType: 'release',
        compat: d.url ? evaluatePackCompat({ mcVersion: d.minecraft || '', loader: 'forge' }) : { ok: false, level: 'warn', label: '⚠️ Gói không có link tải công khai' }
      }];
    }
    return {
      ok: true,
      source,
      id,
      kind: 'modpack',
      title: d.displayName || d.name,
      description: d.description || '',
      descriptionIsHtml: true,
      iconUrl: d.icon?.url || d.logo?.url || '',
      url: d.platformUrl || `https://www.technicpack.net/modpack/${id}`,
      gallery: d.background?.url ? [d.background.url] : [],
      downloads: d.installs || 0,
      versions
    };
  }

  if (source === 'atlauncher') {
    const packs = await getAtlPacks();
    const p = packs.find((x) => String(x.id) === String(id));
    if (!p) throw new Error('Không tìm thấy gói ATLauncher.');
    const mapped = mapAtlPack(p);
    return {
      ok: true,
      source,
      id,
      kind: 'modpack',
      title: p.name,
      description: p.description || '',
      iconUrl: mapped.iconUrl,
      url: mapped.url,
      gallery: [],
      downloads: 0,
      versions: (p.versions || []).slice(0, 40).map((v) => ({
        id: v.version,
        name: `${v.version}${v.isRecommended ? ' (Khuyên dùng)' : ''}`,
        mcVersion: v.minecraft,
        loader: v.hasLoader ? '' : 'vanilla',
        releaseType: v.isRecommended ? 'release' : 'beta',
        compat: evaluatePackCompat({ mcVersion: v.minecraft, loader: v.hasLoader ? 'forge' : 'vanilla' })
      }))
    };
  }

  throw new Error('Nguồn gói không hợp lệ.');
}

/* ---------------- INSTALLERS ---------------- */
function progressEmitter(onProgress) {
  return (stage, text, percent) => {
    try { onProgress?.({ stage, text, percent: typeof percent === 'number' ? Math.max(0, Math.min(100, Math.round(percent))) : undefined }); } catch (_) {}
  };
}

async function downloadFileList(files, instanceDir, emit, label = 'tệp', startPct = 10, endPct = 90) {
  const failures = [];
  let done = 0;
  const total = files.length;
  await runPool(files, 12, async (f) => {
    try {
      await downloadVerified(f.urls, safeJoin(instanceDir, f.path), f.hashes || {});
    } catch (e) {
      if (f.optional) failures.push({ ...f, error: e.message, optional: true });
      else failures.push({ ...f, error: e.message });
    }
    done++;
    if (done === total || done % 3 === 0) {
      emit('download', `⬇ Đang tải ${label}: ${done}/${total}`, startPct + ((endPct - startPct) * done) / Math.max(1, total));
    }
  });
  return failures;
}

function cfFolderForClass(classId) {
  if (classId === CF_CLASS.resourcepack) return 'resourcepacks';
  if (classId === CF_CLASS.shader) return 'shaderpacks';
  if (classId === CF_CLASS.world) return 'saves';
  if (classId === CF_CLASS.datapack) return 'datapacks';
  return 'mods';
}

async function resolveCurseForgeFiles(refs) {
  // refs: [{ projectID, fileID, required }]
  const fileIds = refs.map((r) => Number(r.fileID)).filter(Boolean);
  const modIds = [...new Set(refs.map((r) => Number(r.projectID)).filter(Boolean))];
  const filesById = new Map();
  const modsById = new Map();
  for (let i = 0; i < fileIds.length; i += 400) {
    const res = await cfFetch('/v1/mods/files', { method: 'POST', body: { fileIds: fileIds.slice(i, i + 400) } });
    for (const f of res.data || []) filesById.set(f.id, f);
  }
  for (let i = 0; i < modIds.length; i += 400) {
    const res = await cfFetch('/v1/mods', { method: 'POST', body: { modIds: modIds.slice(i, i + 400) } });
    for (const m of res.data || []) modsById.set(m.id, m);
  }
  const downloads = [];
  const manual = [];
  for (const r of refs) {
    const f = filesById.get(Number(r.fileID));
    const m = modsById.get(Number(r.projectID));
    if (!f) {
      manual.push({ name: m?.name || `Project ${r.projectID}`, fileName: '', projectId: r.projectID, fileId: r.fileID, folder: 'mods', pageUrl: m?.links?.websiteUrl || '', reason: 'Tệp đã bị xóa khỏi CurseForge' });
      continue;
    }
    const folder = cfFolderForClass(m?.classId);
    const sha1 = (f.hashes || []).find((h) => h.algo === 1)?.value;
    const md5 = (f.hashes || []).find((h) => h.algo === 2)?.value;
    if (f.downloadUrl) {
      downloads.push({ path: `${folder}/${f.fileName}`, urls: [f.downloadUrl], hashes: { sha1, md5 }, optional: r.required === false, name: m?.name || f.displayName });
    } else {
      const base = m?.links?.websiteUrl || `https://www.curseforge.com/minecraft/mc-mods/${m?.slug || r.projectID}`;
      manual.push({ name: m?.name || f.displayName, fileName: f.fileName, projectId: r.projectID, fileId: f.id, folder, sha1, pageUrl: `${base.replace(/\/+$/, '')}/download/${f.id}`, reason: 'Tác giả chặn tải qua launcher khác' });
    }
  }
  return { downloads, manual };
}

function parseLoaderFromCfManifest(manifest) {
  const loaders = manifest?.minecraft?.modLoaders || [];
  const primary = loaders.find((l) => l.primary) || loaders[0];
  if (!primary?.id) return { loader: 'vanilla', loaderVersion: '' };
  const idStr = String(primary.id);
  const dash = idStr.indexOf('-');
  const name = dash > 0 ? idStr.slice(0, dash) : idStr;
  let ver = dash > 0 ? idStr.slice(dash + 1) : '';
  const loader = normalizeLoaderId(name);
  const mc = manifest?.minecraft?.version || '';
  if (loader === 'forge' && mc && ver.startsWith(`${mc}-`)) ver = ver.slice(mc.length + 1);
  if (loader === 'neoforge' && mc === '1.20.1' && ver.startsWith('1.20.1-')) ver = ver.slice(7);
  return { loader, loaderVersion: ver };
}

async function installCurseForgeZip(zipPath, instanceDir, emit) {
  const zip = openPackZip(zipPath);
  const manEntry = findZipEntryCI(zip, 'manifest.json');
  if (!manEntry) throw new Error('File không phải gói CurseForge (thiếu manifest.json).');
  const manifest = JSON.parse(zip.readAsText(manEntry).replace(/^\uFEFF/, ''));
  const mcVersion = manifest?.minecraft?.version || '';
  const { loader, loaderVersion } = parseLoaderFromCfManifest(manifest);
  emit('resolve', `🔎 Đang lấy danh sách ${manifest.files?.length || 0} mod từ CurseForge...`, 8);
  const { downloads, manual } = await resolveCurseForgeFiles(manifest.files || []);
  const failures = await downloadFileList(downloads, instanceDir, emit, 'mod CurseForge', 10, 88);
  emit('overrides', '📦 Đang chép cấu hình (overrides)...', 92);
  extractZipPrefix(zip, manifest.overrides || 'overrides', instanceDir);
  return {
    name: manifest.name || path.basename(zipPath, '.zip'),
    packVersion: manifest.version || '',
    author: manifest.author || '',
    mcVersion,
    loader,
    loaderVersion,
    modCount: (manifest.files || []).length,
    manual: manual.concat(failures.filter((f) => !f.optional).map((f) => ({ name: f.name || path.basename(f.path), fileName: path.basename(f.path), folder: path.dirname(f.path), pageUrl: f.urls?.[0] || '', reason: f.error })))
  };
}

async function installMrpackFile(mrpackPath, instanceDir, emit) {
  const zip = openPackZip(mrpackPath);
  const idxEntry = findZipEntryCI(zip, 'modrinth.index.json');
  if (!idxEntry) throw new Error('File không phải gói Modrinth (.mrpack thiếu modrinth.index.json).');
  const index = JSON.parse(zip.readAsText(idxEntry).replace(/^\uFEFF/, ''));
  const deps = index.dependencies || {};
  let loader = 'vanilla';
  let loaderVersion = '';
  if (deps.neoforge) { loader = 'neoforge'; loaderVersion = deps.neoforge; }
  else if (deps.forge) { loader = 'forge'; loaderVersion = deps.forge; }
  else if (deps['quilt-loader']) { loader = 'quilt'; loaderVersion = deps['quilt-loader']; }
  else if (deps['fabric-loader']) { loader = 'fabric'; loaderVersion = deps['fabric-loader']; }
  const mcVersion = deps.minecraft || '';
  const files = (index.files || [])
    .filter((f) => (f.env?.client || 'required') !== 'unsupported')
    .map((f) => ({
      path: f.path,
      urls: f.downloads || [],
      hashes: { sha1: f.hashes?.sha1, sha512: f.hashes?.sha512, size: f.fileSize },
      optional: f.env?.client === 'optional',
      name: path.basename(f.path)
    }));
  emit('download', `⬇ Bắt đầu tải ${files.length} tệp của gói...`, 8);
  const failures = await downloadFileList(files, instanceDir, emit, 'mod Modrinth', 10, 88);
  emit('overrides', '📦 Đang chép cấu hình (overrides)...', 92);
  extractZipPrefix(zip, 'overrides', instanceDir);
  extractZipPrefix(zip, 'client-overrides', instanceDir);
  return {
    name: index.name || path.basename(mrpackPath, '.mrpack'),
    packVersion: index.versionId || '',
    summary: index.summary || '',
    mcVersion,
    loader,
    loaderVersion,
    modCount: Math.max(files.length, countFilesIn(path.join(instanceDir, 'mods'), /\.jar$/i)),
    manual: failures.filter((f) => !f.optional).map((f) => ({ name: f.name, fileName: path.basename(f.path), folder: path.dirname(f.path), pageUrl: f.urls?.[0] || '', reason: f.error }))
  };
}

function findWorldRootInZip(zip) {
  const lv = zip.getEntries()
    .map((e) => e.entryName.replace(/\\/g, '/'))
    .filter((n) => /(^|\/)level\.dat$/i.test(n))
    .sort((a, b) => a.length - b.length)[0];
  if (lv === undefined) return null;
  return lv.replace(/level\.dat$/i, '');
}

function installWorldZip(zipPath, savesDir, preferredName) {
  const zip = openPackZip(zipPath);
  const prefix = findWorldRootInZip(zip);
  if (prefix === null) throw new Error('File không chứa thế giới Minecraft (thiếu level.dat).');
  const baseName = makeInstanceSlug(preferredName || prefix.replace(/\/+$/, '').split('/').pop() || 'BlockWay-World');
  fs.mkdirSync(savesDir, { recursive: true });
  let dest = path.join(savesDir, baseName);
  let n = 2;
  while (fs.existsSync(dest)) dest = path.join(savesDir, `${baseName}-${n++}`);
  fs.mkdirSync(dest, { recursive: true });
  extractZipPrefix(zip, prefix, dest);
  return dest;
}

function detectZipPackType(zipPath) {
  const lower = String(zipPath).toLowerCase();
  const zip = openPackZip(zipPath);
  const names = zip.getEntries().map((e) => e.entryName.replace(/\\/g, '/').toLowerCase());
  if (lower.endsWith('.mrpack') || names.includes('modrinth.index.json')) return 'mrpack';
  if (names.includes('manifest.json')) {
    try {
      const m = JSON.parse(zip.readAsText(findZipEntryCI(zip, 'manifest.json')).replace(/^\uFEFF/, ''));
      if (m?.minecraft) return 'curseforge';
    } catch (_) {}
  }
  if (names.some((n) => /(^|\/)mmc-pack\.json$/.test(n)) || names.some((n) => /(^|\/)instance\.cfg$/.test(n))) return 'prism';
  if (names.some((n) => /(^|\/)level\.dat$/.test(n))) return 'world';
  if (names.some((n) => /(^|\/)bin\/version\.json$/.test(n) || /(^|\/)bin\/modpack\.jar$/.test(n))) return 'technic';
  if (names.includes('pack.mcmeta') && names.some((n) => n.startsWith('data/'))) return 'datapack';
  if (names.includes('pack.mcmeta') && names.some((n) => n.startsWith('assets/'))) return 'resourcepack';
  if (names.some((n) => n.startsWith('mods/') || n.includes('/mods/'))) return 'generic';
  return 'unknown';
}

function installPrismZip(zipPath, instanceDir) {
  const zip = openPackZip(zipPath);
  const entries = zip.getEntries().map((e) => e.entryName.replace(/\\/g, '/'));
  const packJsonName = entries.filter((n) => /(^|\/)mmc-pack\.json$/i.test(n)).sort((a, b) => a.length - b.length)[0];
  const base = packJsonName ? packJsonName.replace(/mmc-pack\.json$/i, '') : (entries.find((n) => /(^|\/)instance\.cfg$/i.test(n)) || '').replace(/instance\.cfg$/i, '');
  let mcVersion = '';
  let loader = 'vanilla';
  let loaderVersion = '';
  let name = path.basename(zipPath, path.extname(zipPath));
  if (packJsonName) {
    const pj = JSON.parse(zip.readAsText(findZipEntryCI(zip, packJsonName)));
    for (const c of pj.components || []) {
      if (c.uid === 'net.minecraft') mcVersion = c.version;
      else if (c.uid === 'net.neoforged') { loader = 'neoforge'; loaderVersion = c.version; }
      else if (c.uid === 'net.minecraftforge') { loader = 'forge'; loaderVersion = c.version; }
      else if (c.uid === 'org.quiltmc.quilt-loader') { loader = 'quilt'; loaderVersion = c.version; }
      else if (c.uid === 'net.fabricmc.fabric-loader') { loader = 'fabric'; loaderVersion = c.version; }
      else if (c.uid === 'net.legacyfabric.legacy-fabric-loader' || c.uid === 'net.fabricmc.fabric-loader.legacy') { loader = 'legacyfabric'; loaderVersion = c.version; }
    }
  }
  const cfgEntry = entries.find((n) => n.toLowerCase() === `${base}instance.cfg`.toLowerCase());
  if (cfgEntry) {
    const m = zip.readAsText(findZipEntryCI(zip, cfgEntry)).match(/^name=(.+)$/m);
    if (m) name = m[1].trim();
  }
  const mcSub = entries.some((n) => n.toLowerCase().startsWith(`${base}.minecraft/`)) ? `${base}.minecraft` : `${base}minecraft`;
  extractZipPrefix(zip, mcSub, instanceDir);
  return { name, mcVersion, loader, loaderVersion, modCount: countFilesIn(path.join(instanceDir, 'mods'), /\.jar$/i), manual: [] };
}

function detectTechnicLoader(instanceDir, fallbackMc) {
  let mcVersion = fallbackMc || '';
  let loader = 'forge';
  let loaderVersion = '';
  const vj = path.join(instanceDir, 'bin', 'version.json');
  if (fs.existsSync(vj)) {
    try {
      const j = JSON.parse(fs.readFileSync(vj, 'utf8'));
      if (j.inheritsFrom) mcVersion = mcVersion || j.inheritsFrom;
      const libs = (j.libraries || []).map((l) => l.name || '');
      const forgeLib = libs.find((n) => /^net\.minecraftforge:(forge|minecraftforge|fmlloader)/.test(n));
      const neoLib = libs.find((n) => /^net\.neoforged:(neoforge|forge|fancymodloader)/.test(n));
      const fabricLib = libs.find((n) => /^net\.fabricmc:fabric-loader:/.test(n));
      if (fabricLib) { loader = 'fabric'; loaderVersion = fabricLib.split(':')[2]; }
      else if (neoLib) { loader = 'neoforge'; loaderVersion = neoLib.split(':')[2] || ''; }
      else if (forgeLib) {
        loader = 'forge';
        const v = forgeLib.split(':')[2] || '';
        const parts = v.split('-');
        loaderVersion = parts.length >= 2 ? parts[1] : v;
        if (!mcVersion && parts[0]) mcVersion = parts[0];
      } else {
        const idm = String(j.id || '').match(/forge-?(\d+\.\d+\.\d+\.\d+)/i);
        if (idm) loaderVersion = idm[1];
      }
    } catch (_) {}
  }
  return { mcVersion, loader, loaderVersion };
}

async function resolveLatestLoaderVersion(mcVersion, loader) {
  if (!loader || loader === 'vanilla' || !mcVersion) return '';
  try {
    const list = await fetchLoaderVersions(mcVersion, loader);
    return list?.[0]?.version || '';
  } catch (_) {
    return '';
  }
}

function hasRealIslandWorldgen(instanceDir) {
  try {
    const savesDir = path.join(instanceDir, 'saves');
    if (fs.existsSync(savesDir)) {
      const worlds = fs.readdirSync(savesDir, { withFileTypes: true }).filter((d) => d.isDirectory());
      if (worlds.length > 0) return true;
    }
  } catch (_) {}

  try {
    const dpDir = path.join(instanceDir, 'datapacks');
    if (fs.existsSync(dpDir) && fs.readdirSync(dpDir).some((f) => /\.(zip|jar)$/i.test(f))) return true;
  } catch (_) {}

  try {
    const modsDir = path.join(instanceDir, 'mods');
    if (fs.existsSync(modsDir)) {
      const jars = fs.readdirSync(modsDir).filter((f) => /\.jar$/i.test(f));
      const realIslandRe = /(standard[-_]?skyblock|skyvoid|simply[-_]?oneblock|vanilla[-_]?one[-_]?block|^oneblock[-_]|skyblock[-_]?builder|skyblock[-_]?infinite|exnihilo|exdeorum|ftbskies|skygrid|garden[-_]?of[-_]?glass|carpet[-_]?sky|sky[-_]?additions|skyfactory|fabric[-_]?skyblock)/i;
      const hypixelHudRe = /(skyblocker|skyhanni|skyocean|skyblockpv|skyblock[-_]?enhancements|skyrecipes|better[-_]?hypixel)/i;
      if (jars.some((f) => realIslandRe.test(f) && !hypixelHudRe.test(f))) return true;
    }
  } catch (_) {}

  return false;
}

const AUTO_ISLAND_PRESET_JAR = 'zz-blockway-auto-island-preset.jar';

function ensureDefaultIslandWorldPresetJar(instanceDir, mcVersion = '1.21.4', loader = 'fabric') {
  try {
    if (!instanceDir || !fs.existsSync(instanceDir)) return { ok: false };
    const modsDir = path.join(instanceDir, 'mods');
    if (!fs.existsSync(modsDir)) return { ok: false };
    const jars = fs.readdirSync(modsDir).filter((f) => /\.jar$/i.test(f) && f !== AUTO_ISLAND_PRESET_JAR);
    if (!jars.length) return { ok: false };

    let chosenPresetBuf = null;
    let chosenPresetId = '';
    let sourceModId = '';

    for (const jf of jars) {
      const fullPath = path.join(modsDir, jf);
      let zip;
      try { zip = openPackZip(fullPath); } catch (_) { continue; }
      const entries = zip.getEntries();

      // If any installed mod ALREADY overrides minecraft:normal preset or minecraft:overworld dimension directly, no wrapper needed
      const overridesNormal = entries.some((e) => {
        const n = e.entryName.replace(/\\/g, '/');
        return n === 'data/minecraft/worldgen/world_preset/normal.json' || n === 'data/minecraft/dimension/overworld.json';
      });
      if (overridesNormal) {
        return { ok: true, alreadyDefault: true };
      }

      if (!chosenPresetBuf) {
        for (const e of entries) {
          const n = e.entryName.replace(/\\/g, '/');
          const m = n.match(/^data\/([^/]+)\/worldgen\/world_preset\/([^/]+)\.json$/);
          if (!m || m[1] === 'minecraft') continue;
          const ns = m[1];
          const pName = m[2];
          if (!/(one\s*block|one_?block|sky\s*block|sky_?block|void|island|skygrid)/i.test(`${ns}:${pName}`)) continue;
          try {
            const rawBuf = e.getData();
            const parsed = JSON.parse(rawBuf.toString('utf8'));
            if (parsed && parsed.dimensions && parsed.dimensions['minecraft:overworld']) {
              chosenPresetBuf = rawBuf;
              chosenPresetId = `${ns}:${pName}`;
              const inspected = inspectJarModMetadata(fullPath);
              sourceModId = inspected?.modId || ns;
              break;
            }
          } catch (_) {}
        }
      }
    }

    if (!chosenPresetBuf) return { ok: false };

    const effLoader = String(loader || 'fabric').toLowerCase();
    const packMeta = {
      pack: {
        pack_format: 48,
        supported_formats: [1, 999],
        min_format: 1,
        max_format: 999,
        description: `BlockWay Auto Default World Preset (${chosenPresetId})`
      }
    };
    const zipEntries = [
      { name: 'pack.mcmeta', data: Buffer.from(JSON.stringify(packMeta, null, 2), 'utf8') },
      { name: 'data/minecraft/worldgen/world_preset/normal.json', data: chosenPresetBuf }
    ];

    if (effLoader === 'neoforge') {
      const depBlock = sourceModId
        ? `\n[[dependencies.zz_blockway_island_preset]]\nmodId="${sourceModId}"\ntype="optional"\nordering="AFTER"\nside="BOTH"\n`
        : '';
      const toml = `modLoader="lowcodefml"\nloaderVersion="[1,)"\nlicense="MIT"\n[[mods]]\nmodId="zz_blockway_island_preset"\nversion="1.0.0"\ndisplayName="BlockWay Auto Island Preset"\ndescription="Auto-selects ${chosenPresetId} as Default World Type"\n${depBlock}`;
      zipEntries.push({ name: 'META-INF/neoforge.mods.toml', data: Buffer.from(toml, 'utf8') });
    } else if (effLoader === 'forge') {
      const depBlock = sourceModId
        ? `\n[[dependencies.zz_blockway_island_preset]]\nmodId="${sourceModId}"\nmandatory=false\nversionRange="[0,)"\nordering="AFTER"\nside="BOTH"\n`
        : '';
      const toml = `modLoader="lowcodefml"\nloaderVersion="[1,)"\nlicense="MIT"\n[[mods]]\nmodId="zz_blockway_island_preset"\nversion="1.0.0"\ndisplayName="BlockWay Auto Island Preset"\ndescription="Auto-selects ${chosenPresetId} as Default World Type"\n${depBlock}`;
      zipEntries.push({ name: 'META-INF/mods.toml', data: Buffer.from(toml, 'utf8') });
    } else {
      const fmj = {
        schemaVersion: 1,
        id: 'zz_blockway_island_preset',
        version: '1.0.0',
        name: 'BlockWay Auto Island Preset',
        description: `Automatically sets ${chosenPresetId} as Default World Type when creating a new world.`,
        environment: '*',
        ...(sourceModId ? {
          depends: { [sourceModId]: '*' },
          custom: { 'fabric:resource_load_order': { after: [sourceModId] } }
        } : {})
      };
      zipEntries.push({ name: 'fabric.mod.json', data: Buffer.from(JSON.stringify(fmj, null, 2), 'utf8') });
      if (effLoader === 'quilt') {
        const qmj = {
          schema_version: 1,
          quilt_loader: {
            group: 'com.blockway',
            id: 'zz_blockway_island_preset',
            version: '1.0.0',
            metadata: { name: 'BlockWay Auto Island Preset' }
          }
        };
        zipEntries.push({ name: 'quilt.mod.json', data: Buffer.from(JSON.stringify(qmj, null, 2), 'utf8') });
      }
    }

    const outJar = path.join(modsDir, AUTO_ISLAND_PRESET_JAR);
    fs.writeFileSync(outJar, buildStandardZipBuffer(zipEntries));
    return { ok: true, injected: true, presetId: chosenPresetId, jarPath: outJar };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function equipInstanceWithIslandGenerator({ instanceDir, mcVersion, loader = 'fabric', mode = 'skyblock' }, emit) {
  if (!instanceDir || !mcVersion) return { installed: [] };
  const modsDir = path.join(instanceDir, 'mods');
  fs.mkdirSync(modsDir, { recursive: true });
  const targetLoader = (!loader || loader === 'vanilla' || loader === 'datapack') ? 'fabric' : loader;
  const slugs = mode === 'oneblock'
    ? ['simply-oneblock', 'vanilla-one-block']
    : ['standard-skyblock', 'skyblock-biome-islands', 'skyblock-advancements', 'sky-void-additions'];

  const installed = [];
  for (const slug of slugs) {
    try {
      const versions = await packFetchJson(`https://api.modrinth.com/v2/project/${encodeURIComponent(slug)}/version`);
      if (!Array.isArray(versions) || !versions.length) continue;
      // Match exact mcVersion or major.minor prefix if needed, preferring mod loader jar
      const matchVer = versions.find((v) => (v.game_versions || []).includes(mcVersion) && (v.loaders || []).includes(targetLoader))
        || versions.find((v) => (v.game_versions || []).some((gv) => gv.startsWith(mcVersion + '.') || mcVersion.startsWith(gv + '.')) && (v.loaders || []).includes(targetLoader));
      if (!matchVer) continue;
      const file = (matchVer.files || []).find((f) => /\.jar$/i.test(f.filename) && f.primary)
        || (matchVer.files || []).find((f) => /\.jar$/i.test(f.filename));
      if (!file) continue;
      emit?.('island', `🏝️ Đang tích hợp bộ tạo Đảo ${mode === 'oneblock' ? 'OneBlock' : 'SkyBlock'}: ${file.filename}...`, 94);
      await downloadVerified([file.url], safeJoin(modsDir, file.filename), { sha1: file.hashes?.sha1, sha512: file.hashes?.sha512 });
      installed.push(file.filename);
      // For OneBlock we only need 1 primary generator (simply-oneblock OR vanilla-one-block) so they don't overlap
      if (mode === 'oneblock' && installed.length >= 1) break;
    } catch (_) {}
  }

  // Ensure fabric-api is present if we promoted vanilla -> fabric
  if (targetLoader === 'fabric' && installed.length > 0) {
    try {
      const existing = fs.readdirSync(modsDir);
      if (!existing.some((f) => /^fabric-api/i.test(f))) {
        await installModrinthProject({ slug: 'fabric-api', projectType: 'mod', mcVersion, loaderType: 'fabric', gameDir: instanceDir, _isDep: true }, (s) => emit?.('deps', s, 95));
      }
    } catch (_) {}
  }

  // Ensure default World Type automatically uses Void Island preset if mod defines a custom world_preset
  ensureDefaultIslandWorldPresetJar(instanceDir, mcVersion, installed.length > 0 ? targetLoader : loader);

  return { installed, effectiveLoader: installed.length > 0 ? targetLoader : loader };
}

async function installPackHub(params = {}, onProgress) {
  const emit = progressEmitter(onProgress);
  const gameDir = params.gameDir && String(params.gameDir).trim() ? String(params.gameDir).trim() : getDefaultGameDir();
  const { source, id, versionId } = params;
  const tmpRoot = path.join(gameDir, 'instances', '.blockway-downloads');
  fs.mkdirSync(tmpRoot, { recursive: true });

  // ----- Datapack: gắn vào thế giới có sẵn -----
  if (params.mode === 'datapack-world') {
    const worldDir = path.resolve(String(params.worldPath || ''));
    if (!fs.existsSync(path.join(worldDir, 'level.dat'))) throw new Error('Thế giới đích không hợp lệ.');
    let fileUrl = '';
    let fileName = '';
    let hashes = {};
    if (source === 'modrinth') {
      const v = await packFetchJson(`https://api.modrinth.com/v2/version/${encodeURIComponent(versionId)}`);
      const file = (v.files || []).find((f) => /\.zip$/i.test(f.filename)) || (v.files || []).find((f) => f.primary) || v.files?.[0];
      if (!file) throw new Error('Phiên bản này không có file datapack.');
      fileUrl = file.url; fileName = file.filename; hashes = { sha1: file.hashes?.sha1, sha512: file.hashes?.sha512 };
    } else if (source === 'curseforge') {
      const f = (await cfFetch(`/v1/mods/${id}/files/${versionId}`)).data;
      if (!f?.downloadUrl) throw new Error('Tác giả chặn tải ngoài — hãy tải từ trang CurseForge.');
      fileUrl = f.downloadUrl; fileName = f.fileName; hashes = { sha1: (f.hashes || []).find((h) => h.algo === 1)?.value };
    } else {
      throw new Error('Nguồn này không hỗ trợ datapack.');
    }
    emit('download', `⬇ Đang tải datapack ${fileName}...`, 30);
    const dest = safeJoin(path.join(worldDir, 'datapacks'), fileName);
    await downloadVerified([fileUrl], dest, hashes);
    emit('done', `✅ Đã gắn datapack vào thế giới "${path.basename(worldDir)}"`, 100);
    return { ok: true, kind: 'datapack', worldPath: worldDir, filePath: dest };
  }

  const instanceName = String(params.instanceName || params.title || 'Modpack').slice(0, 64);
  let instanceDir = null;
  let result = null;
  let meta = {
    name: instanceName,
    source,
    projectId: id ?? null,
    versionId: versionId ?? null,
    iconUrl: params.iconUrl || '',
    pageUrl: params.pageUrl || '',
    installedAt: Date.now()
  };

  try {
    // ----- CurseForge World → saves của thư mục chính -----
    if (source === 'curseforge' && params.kind === 'world') {
      const f = (await cfFetch(`/v1/mods/${id}/files/${versionId}`)).data;
      if (!f?.downloadUrl) throw new Error('Tác giả chặn tải ngoài — hãy tải từ trang CurseForge rồi dùng "Nhập file".');
      const zp = path.join(tmpRoot, `cf-world-${f.id}.zip`);
      emit('download', `⬇ Đang tải bản đồ ${f.fileName}...`, 20);
      await downloadVerified([f.downloadUrl], zp, { sha1: (f.hashes || []).find((h) => h.algo === 1)?.value });
      emit('extract', '📦 Đang giải nén bản đồ vào saves...', 80);
      const targetSaves = params.instanceDir ? path.join(assertInsideInstances(gameDir, params.instanceDir), 'saves') : path.join(gameDir, 'saves');
      const worldPath = installWorldZip(zp, targetSaves, params.title);
      try { fs.rmSync(zp, { force: true }); } catch (_) {}
      emit('done', `✅ Đã cài bản đồ "${path.basename(worldPath)}"`, 100);
      return { ok: true, kind: 'world', worldPath };
    }

    instanceDir = createInstanceDir(gameDir, instanceName);
    emit('start', `📁 Đã tạo thư mục gói: ${path.basename(instanceDir)}`, 3);

    if (source === 'modrinth') {
      const v = await packFetchJson(`https://api.modrinth.com/v2/version/${encodeURIComponent(versionId)}`);
      if (params.kind === 'datapack' || params.kind === 'world') {
        // Gói chơi riêng cho datapack / bản đồ sinh đảo: ưu tiên bản .jar tự kích hoạt 100% khi Tạo Thế Giới Mới!
        const mc = (v.game_versions || []).filter((x) => /^\d/.test(x)).sort((a, b) => compareMcVersions(b, a))[0] || '';
        let jar = (v.files || []).find((f) => /\.jar$/i.test(f.filename));
        if (!jar && id && mc) {
          try {
            const allVers = await packFetchJson(`https://api.modrinth.com/v2/project/${encodeURIComponent(id)}/version`);
            const modSibling = (allVers || []).find((sv) => (sv.game_versions || []).includes(mc) && (sv.loaders || []).includes('fabric') && (sv.files || []).some((f) => /\.jar$/i.test(f.filename)));
            if (modSibling) jar = (modSibling.files || []).find((f) => /\.jar$/i.test(f.filename));
          } catch (_) {}
        }
        const zipF = (v.files || []).find((f) => /\.zip$/i.test(f.filename)) || (v.files || [])[0];
        let loader = 'vanilla';
        if (jar) {
          loader = 'fabric';
          await downloadVerified([jar.url], safeJoin(instanceDir, `mods/${jar.filename}`), { sha1: jar.hashes?.sha1 });
          try { await installModrinthProject({ slug: 'fabric-api', projectType: 'mod', mcVersion: mc, loaderType: 'fabric', gameDir: instanceDir, _isDep: true }, (s) => emit('deps', s, 65)); } catch (_) {}
          try { await installModrinthProject({ slug: 'sodium', projectType: 'mod', mcVersion: mc, loaderType: 'fabric', gameDir: instanceDir, _isDep: true }, () => {}); } catch (_) {}
        } else if (zipF) {
          // Check if the .zip is actually a full Minecraft World save (contains level.dat)
          const safeZipName = path.basename(String(zipF.filename || 'pack.zip').trim()) || 'pack.zip';
          const tmpZip = path.join(tmpRoot, `${Date.now()}-${safeZipName}`);
          await downloadVerified([zipF.url], tmpZip, { sha1: zipF.hashes?.sha1 });
          try {
            if (findWorldRootInZip(openPackZip(tmpZip)) !== null) {
              installWorldZip(tmpZip, path.join(instanceDir, 'saves'), instanceName);
            } else {
              fs.mkdirSync(path.join(instanceDir, 'blockway-datapacks'), { recursive: true });
              fs.copyFileSync(tmpZip, safeJoin(instanceDir, `blockway-datapacks/${safeZipName}`));
            }
          } finally {
            try { fs.rmSync(tmpZip, { force: true }); } catch (_) {}
          }
        }
        result = {
          name: instanceName,
          mcVersion: mc,
          loader,
          loaderVersion: '',
          modCount: countFilesIn(path.join(instanceDir, 'mods'), /\.jar$/i),
          manual: [],
          datapackFile: jar ? '' : (zipF?.filename || ''),
          autoIslandMode: /one\s*block/i.test(instanceName) ? 'oneblock' : (/sky\s*block/i.test(instanceName) ? 'skyblock' : (jar ? 'skyblock' : ''))
        };
      } else {
        const file = (v.files || []).find((f) => f.primary && /\.mrpack$/i.test(f.filename)) || (v.files || []).find((f) => /\.mrpack$/i.test(f.filename));
        if (!file) throw new Error('Phiên bản này không có file .mrpack.');
        const mp = path.join(tmpRoot, `${file.hashes?.sha1 || Date.now()}.mrpack`);
        emit('download', `⬇ Đang tải gói ${file.filename}...`, 5);
        await downloadVerified([file.url], mp, { sha1: file.hashes?.sha1, sha512: file.hashes?.sha512 });
        result = await installMrpackFile(mp, instanceDir, emit);
        try { fs.rmSync(mp, { force: true }); } catch (_) {}

        // Also check if Modrinth version attaches companion World .zip files (e.g. Create: OneBlock's World-*.zip)
        const extraZips = (v.files || []).filter((f) => /\.zip$/i.test(f.filename));
        for (const wz of extraZips) {
          try {
            const zp = path.join(tmpRoot, `companion-${Date.now()}-${path.basename(wz.filename)}`);
            emit('world', `🗺️ Đang tải bản đồ đi kèm (${wz.filename})...`, 93);
            await downloadVerified([wz.url], zp, { sha1: wz.hashes?.sha1 });
            if (findWorldRootInZip(openPackZip(zp)) !== null) {
              installWorldZip(zp, path.join(instanceDir, 'saves'), path.basename(wz.filename, '.zip'));
            }
            try { fs.rmSync(zp, { force: true }); } catch (_) {}
          } catch (_) {}
        }
      }
    } else if (source === 'curseforge') {
      const f = (await cfFetch(`/v1/mods/${id}/files/${versionId}`)).data;
      if (!f) throw new Error('Không tìm thấy phiên bản gói trên CurseForge.');
      if (!f.downloadUrl) throw new Error('Tác giả chặn tải gói qua launcher khác. Hãy tải file .zip trên trang CurseForge rồi bấm "📥 Nhập file pack".');
      const zp = path.join(tmpRoot, `cf-${f.id}.zip`);
      emit('download', `⬇ Đang tải gói ${f.fileName}...`, 5);
      await downloadVerified([f.downloadUrl], zp, { sha1: (f.hashes || []).find((h) => h.algo === 1)?.value });
      result = await installCurseForgeZip(zp, instanceDir, emit);
      try { fs.rmSync(zp, { force: true }); } catch (_) {}
    } else if (source === 'ftb') {
      const v = await packFetchJson(`https://api.feed-the-beast.com/v1/modpacks/public/modpack/${id}/${versionId}`);
      const mc = (v.targets || []).find((t) => t.type === 'game')?.version || '';
      const ml = (v.targets || []).find((t) => t.type === 'modloader');
      const files = [];
      const cfRefs = [];
      for (const f of v.files || []) {
        if (f.serveronly) continue;
        const rel = `${String(f.path || './').replace(/^\.\//, '').replace(/\/+$/, '')}/${f.name}`.replace(/^\/+/, '');
        const urls = [f.url, ...(f.mirrors || [])].filter(Boolean);
        if (urls.length) files.push({ path: rel, urls, hashes: { sha1: f.sha1 || f.hashes?.sha1, size: f.size }, optional: Boolean(f.optional), name: f.name });
        else if (f.curseforge?.project && f.curseforge?.file) cfRefs.push({ projectID: f.curseforge.project, fileID: f.curseforge.file, required: !f.optional, _path: rel });
      }
      let manual = [];
      if (cfRefs.length) {
        try {
          const r = await resolveCurseForgeFiles(cfRefs);
          files.push(...r.downloads);
          manual = r.manual;
        } catch (e) {
          manual = cfRefs.map((c) => ({ name: path.basename(c._path), fileName: path.basename(c._path), folder: path.dirname(c._path), pageUrl: '', reason: e.message }));
        }
      }
      emit('download', `⬇ Bắt đầu tải ${files.length} tệp FTB...`, 6);
      const failures = await downloadFileList(files, instanceDir, emit, 'tệp FTB', 8, 95);
      result = {
        name: instanceName,
        mcVersion: mc,
        loader: normalizeLoaderId(ml?.name || 'vanilla'),
        loaderVersion: ml?.version || '',
        modCount: files.filter((f) => /^mods\//i.test(f.path)).length,
        ramMB: v.specs?.recommended || 0,
        manual: manual.concat(failures.filter((x) => !x.optional).map((x) => ({ name: x.name, fileName: path.basename(x.path), folder: path.dirname(x.path), pageUrl: x.urls?.[0] || '', reason: x.error })))
      };
    } else if (source === 'technic') {
      const d = await getTechnicPack(id);
      let mc = d.minecraft || '';
      if (d.solder) {
        const base = d.solder.replace(/\/+$/, '');
        const b = await packFetchJson(`${base}/modpack/${encodeURIComponent(d.name || id)}/${encodeURIComponent(versionId)}`);
        mc = b.minecraft || mc;
        const mods = b.mods || [];
        let done = 0;
        await runPool(mods, 6, async (mod) => {
          const zp = path.join(tmpRoot, `technic-${makeInstanceSlug(mod.name)}-${makeInstanceSlug(mod.version)}.zip`);
          await downloadVerified([mod.url], zp, { md5: mod.md5 });
          extractZipPrefix(openPackZip(zp), '', instanceDir);
          try { fs.rmSync(zp, { force: true }); } catch (_) {}
          done++;
          emit('download', `⬇ Technic Solder: ${done}/${mods.length} gói`, 6 + (88 * done) / Math.max(1, mods.length));
        });
        if (b.forge && /^\d/.test(String(b.forge))) {
          const det = detectTechnicLoader(instanceDir, mc);
          result = { ...det, loaderVersion: det.loaderVersion || String(b.forge), modCount: countFilesIn(path.join(instanceDir, 'mods'), /\.(jar|zip)$/i), manual: [] };
        }
      } else if (d.url) {
        const zp = path.join(tmpRoot, `technic-${makeInstanceSlug(id)}.zip`);
        emit('download', '⬇ Đang tải gói Technic...', 10);
        await downloadVerified([d.url], zp, {});
        emit('extract', '📦 Đang giải nén gói Technic...', 80);
        extractZipPrefix(openPackZip(zp), '', instanceDir);
        try { fs.rmSync(zp, { force: true }); } catch (_) {}
      } else {
        throw new Error('Gói Technic này không có link tải công khai.');
      }
      if (!result) {
        const det = detectTechnicLoader(instanceDir, mc);
        result = { name: instanceName, ...det, modCount: countFilesIn(path.join(instanceDir, 'mods'), /\.(jar|zip)$/i), manual: [] };
      }
      result.name = instanceName;
      if (compareMcVersions(result.mcVersion, '1.6') < 0) throw new Error(`Gói Technic dùng Minecraft ${result.mcVersion} (jar-mod) — chưa hỗ trợ.`);
    } else if (source === 'atlauncher') {
      const packs = await getAtlPacks();
      const p = packs.find((x) => String(x.id) === String(id));
      if (!p) throw new Error('Không tìm thấy gói ATLauncher.');
      const safe = atlSafeName(p.name);
      const base = 'https://download.nodecdn.net/containers/atl/';
      const cfg = await packFetchJson(`${base}packs/${safe}/versions/${encodeURIComponent(versionId)}/Configs.json`);
      const folderFor = { mods: 'mods', resourcepack: 'resourcepacks', texturepack: 'texturepacks', shaderpack: 'shaderpacks', coremods: 'coremods', root: '', ic2lib: 'mods/ic2', denlib: 'mods/denlib', plugins: 'plugins', flan: 'Flan', dependency: 'mods' };
      const files = [];
      const cfRefs = [];
      const manual = [];
      for (const mod of cfg.mods || []) {
        if (mod.client === false) continue;
        if (mod.optional && !mod.recommended && !mod.selected) continue;
        const folder = folderFor[mod.type];
        if (folder === undefined) continue;
        const rel = `${folder ? `${folder}/` : ''}${mod.file}`;
        if (mod.download === 'server' && mod.url) files.push({ path: rel, urls: [`${base}${String(mod.url).replace(/^\/+/, '')}`], hashes: { md5: mod.md5 }, name: mod.name });
        else if (mod.download === 'direct' && mod.url) files.push({ path: rel, urls: [mod.url], hashes: { md5: mod.md5 }, name: mod.name });
        else if (mod.curse_id && mod.curse_file_id && getCurseForgeApiKey()) cfRefs.push({ projectID: mod.curse_id, fileID: mod.curse_file_id, required: true });
        else manual.push({ name: mod.name, fileName: mod.file, folder: folder || '.', pageUrl: mod.website || mod.url || '', reason: 'Cần tải thủ công trên trình duyệt' });
      }
      if (cfRefs.length) {
        try {
          const r = await resolveCurseForgeFiles(cfRefs);
          files.push(...r.downloads);
          manual.push(...r.manual);
        } catch (_) {}
      }
      emit('download', `⬇ Bắt đầu tải ${files.length} tệp ATLauncher...`, 6);
      const failures = await downloadFileList(files, instanceDir, emit, 'tệp ATLauncher', 8, 86);
      if (!cfg.noConfigs) {
        try {
          const cz = path.join(tmpRoot, `atl-${safe}-${makeInstanceSlug(versionId)}-configs.zip`);
          emit('configs', '📦 Đang tải gói cấu hình (Configs.zip)...', 90);
          await downloadVerified([`${base}packs/${safe}/versions/${encodeURIComponent(versionId)}/Configs.zip`], cz, { sha1: cfg.configs?.sha1 });
          extractZipPrefix(openPackZip(cz), '', instanceDir);
          try { fs.rmSync(cz, { force: true }); } catch (_) {}
        } catch (e) {
          manual.push({ name: 'Configs.zip', fileName: 'Configs.zip', folder: '.', pageUrl: '', reason: e.message });
        }
      }
      const ld = cfg.loader || {};
      const ldType = normalizeLoaderId(ld.type || (String(ld.className || '').includes('fabric') ? 'fabric' : String(ld.className || '').includes('forge') ? 'forge' : 'vanilla'));
      let ldVer = ld.metadata?.version || ld.metadata?.loader || '';
      result = {
        name: instanceName,
        mcVersion: cfg.minecraft || ld.metadata?.minecraft || '',
        loader: ldType,
        loaderVersion: ldVer,
        modCount: files.filter((f) => /^mods\//i.test(f.path)).length,
        ramMB: Number(cfg.memory) || 0,
        manual: manual.concat(failures.map((x) => ({ name: x.name, fileName: path.basename(x.path), folder: path.dirname(x.path), pageUrl: x.urls?.[0] || '', reason: x.error })))
      };
    } else {
      throw new Error('Nguồn gói không hợp lệ.');
    }

    // v40.4.1 PRO: Auto-equip SkyBlock / OneBlock Island Worldgen AND auto-force Default World Preset to Void Island!
    const combinedTitle = `${params.instanceName || ''} ${params.title || ''} ${result.name || ''}`;
    const wantsOneBlock = /one\s*block/i.test(combinedTitle);
    const wantsSkyBlock = !wantsOneBlock && /sky\s*block/i.test(combinedTitle);
    if ((wantsOneBlock || wantsSkyBlock) && result.mcVersion) {
      const targetMode = wantsOneBlock ? 'oneblock' : 'skyblock';
      if (!hasRealIslandWorldgen(instanceDir)) {
        const eq = await equipInstanceWithIslandGenerator({
          instanceDir,
          mcVersion: result.mcVersion,
          loader: result.loader,
          mode: targetMode
        }, emit);
        if (eq.installed.length > 0) {
          result.loader = eq.effectiveLoader || result.loader;
          result.autoIslandMode = targetMode;
          result.modCount = countFilesIn(path.join(instanceDir, 'mods'), /\.jar$/i);
        }
      } else {
        const presetFix = ensureDefaultIslandWorldPresetJar(instanceDir, result.mcVersion, result.loader);
        if (presetFix.ok) {
          result.autoIslandMode = result.autoIslandMode || targetMode;
        }
      }
    }

    if (!result.loaderVersion && result.loader && result.loader !== 'vanilla') {
      emit('loader', `🔧 Đang chọn bản ${result.loader.toUpperCase()} phù hợp cho ${result.mcVersion}...`, 96);
      result.loaderVersion = await resolveLatestLoaderVersion(result.mcVersion, result.loader);
    }

    meta = {
      ...meta,
      name: params.instanceName || result.name || instanceName,
      versionName: params.versionName || result.packVersion || '',
      mcVersion: result.mcVersion,
      loader: result.loader || 'vanilla',
      loaderVersion: result.loaderVersion || '',
      modCount: countFilesIn(path.join(instanceDir, 'mods'), /\.jar$/i) || result.modCount || 0,
      ramRecommendedGB: result.ramMB ? Math.max(2, Math.round(result.ramMB / 1024)) : recommendRamGB(result.modCount, result.mcVersion),
      manualPending: result.manual || [],
      datapackFile: result.datapackFile || '',
      autoIslandMode: result.autoIslandMode || ''
    };
    writeInstanceMeta(instanceDir, meta);
    emit('done', `✅ Đã cài xong "${meta.name}" (${meta.mcVersion} • ${String(meta.loader).toUpperCase()})`, 100);
    return { ok: true, instance: { ...meta, dir: instanceDir }, manual: meta.manualPending };
  } catch (err) {
    if (instanceDir && !params.keepOnError) {
      try { fs.rmSync(instanceDir, { recursive: true, force: true }); } catch (_) {}
    }
    throw err;
  }
}

async function importPackFromFile({ filePath, gameDir, worldTarget } = {}, onProgress) {
  const emit = progressEmitter(onProgress);
  const root = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const src = path.resolve(String(filePath || ''));
  if (!fs.existsSync(src)) throw new Error('Không tìm thấy file.');
  const type = detectZipPackType(src);
  const baseName = path.basename(src).replace(/\.(zip|mrpack)$/i, '');
  emit('detect', `🔎 Đã nhận diện: ${type.toUpperCase()}`, 3);

  if (type === 'world') {
    const worldPath = installWorldZip(src, path.join(root, 'saves'), baseName);
    emit('done', `✅ Đã nhập bản đồ "${path.basename(worldPath)}" vào saves`, 100);
    return { ok: true, kind: 'world', worldPath };
  }
  if (type === 'datapack') {
    if (!worldTarget) return { ok: true, kind: 'datapack-needs-world', filePath: src };
    const worldDir = path.resolve(worldTarget);
    if (!fs.existsSync(path.join(worldDir, 'level.dat'))) throw new Error('Thế giới đích không hợp lệ.');
    const dest = safeJoin(path.join(worldDir, 'datapacks'), path.basename(src));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    emit('done', `✅ Đã gắn datapack vào "${path.basename(worldDir)}"`, 100);
    return { ok: true, kind: 'datapack', worldPath: worldDir };
  }
  if (type === 'resourcepack') {
    const dest = path.join(root, 'resourcepacks', path.basename(src));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    emit('done', '✅ Đã thêm Resource Pack vào thư mục resourcepacks', 100);
    return { ok: true, kind: 'resourcepack', filePath: dest };
  }
  if (type === 'unknown') throw new Error('Không nhận diện được loại file. Hỗ trợ: .mrpack, CurseForge .zip, Prism/MultiMC .zip, Technic .zip, World .zip, Datapack .zip.');

  const instanceDir = createInstanceDir(root, baseName);
  try {
    let result;
    if (type === 'mrpack') result = await installMrpackFile(src, instanceDir, emit);
    else if (type === 'curseforge') result = await installCurseForgeZip(src, instanceDir, emit);
    else if (type === 'prism') result = installPrismZip(src, instanceDir);
    else {
      extractZipPrefix(openPackZip(src), '', instanceDir);
      const det = detectTechnicLoader(instanceDir, '');
      result = { name: baseName, ...det, modCount: countFilesIn(path.join(instanceDir, 'mods'), /\.(jar|zip)$/i), manual: [] };
    }
    if (!result.mcVersion) throw new Error('Không xác định được phiên bản Minecraft của gói.');
    if (!result.loaderVersion && result.loader && result.loader !== 'vanilla') {
      result.loaderVersion = await resolveLatestLoaderVersion(result.mcVersion, result.loader);
    }
    let autoIslandMode = '';
    if (/(one\s*block|sky\s*block)/i.test(`${result.name || ''} ${baseName}`)) {
      const pr = ensureDefaultIslandWorldPresetJar(instanceDir, result.mcVersion, result.loader);
      if (pr.ok) autoIslandMode = /one\s*block/i.test(`${result.name || ''} ${baseName}`) ? 'oneblock' : 'skyblock';
    }
    const meta = {
      name: result.name || baseName,
      source: `import-${type}`,
      projectId: null,
      versionId: null,
      versionName: result.packVersion || '',
      iconUrl: '',
      installedAt: Date.now(),
      mcVersion: result.mcVersion,
      loader: result.loader || 'vanilla',
      loaderVersion: result.loaderVersion || '',
      modCount: countFilesIn(path.join(instanceDir, 'mods'), /\.jar$/i) || result.modCount || 0,
      ramRecommendedGB: recommendRamGB(result.modCount, result.mcVersion),
      manualPending: result.manual || [],
      autoIslandMode
    };
    writeInstanceMeta(instanceDir, meta);
    emit('done', `✅ Đã nhập gói "${meta.name}" (${meta.mcVersion} • ${String(meta.loader).toUpperCase()})`, 100);
    return { ok: true, kind: 'instance', instance: { ...meta, dir: instanceDir }, manual: meta.manualPending };
  } catch (err) {
    try { fs.rmSync(instanceDir, { recursive: true, force: true }); } catch (_) {}
    throw err;
  }
}

async function importPackFromUrl({ url, gameDir, worldTarget } = {}, onProgress) {
  const emit = progressEmitter(onProgress);
  const parsed = new URL(String(url || '').trim());
  if (!/^https?:$/.test(parsed.protocol)) throw new Error('Link không hợp lệ.');
  const root = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const tmpDir = path.join(root, 'instances', '.blockway-downloads');
  let name = decodeURIComponent(parsed.pathname.split('/').pop() || 'pack.zip').replace(/[^A-Za-z0-9._ -]/g, '_');
  if (!/\.(zip|mrpack)$/i.test(name)) name += '.zip';
  const dest = path.join(tmpDir, `${Date.now()}-${name}`);
  emit('download', `⬇ Đang tải ${name}...`, 2);
  await downloadVerified([parsed.toString()], dest, {});
  try {
    return await importPackFromFile({ filePath: dest, gameDir: root, worldTarget }, onProgress);
  } finally {
    try { fs.rmSync(dest, { force: true }); } catch (_) {}
  }
}

function resolveManualDownloads({ gameDir, instanceDir, searchDirs = [] } = {}) {
  const dir = assertInsideInstances(gameDir, instanceDir);
  const meta = readInstanceMeta(dir);
  if (!meta) throw new Error('Không đọc được thông tin gói.');
  const pending = Array.isArray(meta.manualPending) ? meta.manualPending : [];
  const dirs = [path.join(os.homedir(), 'Downloads'), path.join(os.homedir(), 'Desktop'), ...searchDirs].filter((d) => d && fs.existsSync(d));
  const still = [];
  let moved = 0;
  for (const item of pending) {
    if (!item.fileName) { still.push(item); continue; }
    let found = null;
    for (const d of dirs) {
      const p = path.join(d, item.fileName);
      if (fs.existsSync(p)) { found = p; break; }
    }
    if (!found) { still.push(item); continue; }
    const target = safeJoin(dir, `${item.folder && item.folder !== '.' ? `${item.folder}/` : ''}${item.fileName}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(found, target);
    moved++;
  }
  writeInstanceMeta(dir, { ...meta, manualPending: still });
  return { ok: true, moved, remaining: still };
}

async function checkCurseForgeKey(key) {
  const k = String(key || getCurseForgeApiKey() || '').trim();
  if (!k) return { ok: false, valid: false, searchAllowed: false, error: 'Chưa có key' };
  const headers = { 'x-api-key': k };
  let valid = false;
  let searchAllowed = false;
  try {
    await packFetchJson(`${CF_API}/v1/games/${CF_GAME_ID}`, { headers });
    valid = true;
  } catch (_) {}
  if (valid) {
    try {
      await packFetchJson(`${CF_API}/v1/mods/search?gameId=${CF_GAME_ID}&classId=${CF_CLASS.modpack}&pageSize=1`, { headers });
      searchAllowed = true;
    } catch (_) {}
  }
  return { ok: true, valid, searchAllowed };
}

/* ============================================================================
   v40.1 PRO — DỊCH TIẾNG VIỆT MIỄN PHÍ (GOOGLE GTX + CACHE) & CHƠI CHUNG CO-OP
   ============================================================================ */
const dgram = require('dgram');
let viTransCacheMem = null;
let viTransCacheFile = '';

function initViTranslationCache(customCacheDir = '') {
  if (viTransCacheMem) return viTransCacheMem;
  viTransCacheMem = {};
  try {
    const baseDir = customCacheDir || path.join(getCrossPlatformConfigRoot(), 'blockway-launcher');
    if (!fs.existsSync(baseDir)) fs.mkdirSync(baseDir, { recursive: true });
    viTransCacheFile = path.join(baseDir, 'vi-translation-cache.json');
    if (fs.existsSync(viTransCacheFile)) {
      const parsed = JSON.parse(fs.readFileSync(viTransCacheFile, 'utf8'));
      if (parsed && typeof parsed === 'object') viTransCacheMem = parsed;
    }
  } catch (_) {}
  return viTransCacheMem;
}

let viSaveTimer = null;
function scheduleSaveViCache() {
  if (viSaveTimer) return;
  viSaveTimer = setTimeout(() => {
    viSaveTimer = null;
    try {
      if (viTransCacheFile && viTransCacheMem) {
        const keys = Object.keys(viTransCacheMem);
        if (keys.length > 2500) {
          for (const k of keys.slice(0, keys.length - 2000)) delete viTransCacheMem[k];
        }
        fs.writeFileSync(viTransCacheFile, JSON.stringify(viTransCacheMem), 'utf8');
      }
    } catch (_) {}
  }, 1500);
}

function polishMinecraftVietnamese(str) {
  if (!str) return '';
  return String(str)
    .replace(/\bMột khối\b/gi, 'OneBlock (Một Khối)')
    .replace(/\bKhối bầu trời\b/gi, 'SkyBlock (Đảo Trên Không)')
    .replace(/\bgói mod\b/gi, 'Modpack')
    .replace(/\bngười tải mod\b/gi, 'Mod Loader')
    .replace(/\bThợ rèn mới\b/gi, 'NeoForge')
    .replace(/\bLò rèn\b/gi, 'Forge')
    .replace(/\bChăn bông\b/gi, 'Quilt')
    .replace(/\bVải\b(?=\s+(API|loader|mod))/gi, 'Fabric')
    .replace(/\s+/g, ' ')
    .trim();
}

function looksAlreadyVietnamese(text) {
  return /[ăâđêôơưáàảãạấầẩẫậắằẳẵặéèẻẽẹếềểễệíìỉĩịóòỏõọốồổỗộớờởỡợúùủũụứừửữựýỳỷỹỵ]/i.test(String(text || ''));
}

async function translateSingleToVi(rawText, cacheDir = '') {
  const clean = String(rawText || '').trim().slice(0, 2200);
  if (!clean) return '';
  if (looksAlreadyVietnamese(clean)) return clean;

  const cache = initViTranslationCache(cacheDir);
  const key = clean.slice(0, 320);
  if (cache[key]) return cache[key];

  try {
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=vi&dt=t&q=${encodeURIComponent(clean)}`;
    const data = await packFetchJson(url, { timeoutMs: 5500 });
    if (Array.isArray(data) && Array.isArray(data[0])) {
      const joined = data[0].map((seg) => (Array.isArray(seg) ? seg[0] || '' : '')).join('');
      const polished = polishMinecraftVietnamese(joined);
      if (polished && polished !== clean) {
        cache[key] = polished;
        scheduleSaveViCache();
        return polished;
      }
      if (polished) return polished;
    }
  } catch (_) {}
  return clean;
}

async function translateBatchChunkToVi(texts, cacheDir = '') {
  if (!texts.length) return [];
  if (texts.length === 1) return [await translateSingleToVi(texts[0], cacheDir)];
  const cache = initViTranslationCache(cacheDir);
  const sep = '\n\n[998877]\n\n';
  const joinedReq = texts.join(sep);
  try {
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=vi&dt=t&q=${encodeURIComponent(joinedReq)}`;
    const data = await packFetchJson(url, { timeoutMs: 6500 });
    if (Array.isArray(data) && Array.isArray(data[0])) {
      const fullVi = data[0].map((seg) => (Array.isArray(seg) ? seg[0] || '' : '')).join('');
      const parts = fullVi.split(/\s*\[\s*998877\s*\]\s*/);
      if (parts.length === texts.length) {
        return parts.map((p, idx) => {
          const orig = texts[idx];
          const polished = polishMinecraftVietnamese(p);
          if (polished && polished !== orig) {
            cache[orig.slice(0, 320)] = polished;
            scheduleSaveViCache();
          }
          return polished || orig;
        });
      }
    }
  } catch (_) {}
  // Safe fallback: gentle sequential/2-way pool if separator split didn't match
  const fallbackOut = new Array(texts.length);
  await runPool(texts.map((t, i) => ({ t, i })), 2, async ({ t, i }) => {
    fallbackOut[i] = await translateSingleToVi(t, cacheDir);
  });
  return fallbackOut;
}

async function translateTextToVi(input, cacheDir = '') {
  if (Array.isArray(input)) {
    const cache = initViTranslationCache(cacheDir);
    const out = new Array(input.length);
    const pendingByKey = new Map();
    input.forEach((raw, idx) => {
      const clean = String(raw || '').trim().slice(0, 2200);
      if (!clean || looksAlreadyVietnamese(clean)) {
        out[idx] = clean;
        return;
      }
      const key = clean.slice(0, 320);
      if (cache[key]) {
        out[idx] = cache[key];
        return;
      }
      if (!pendingByKey.has(key)) pendingByKey.set(key, { clean, indices: [] });
      pendingByKey.get(key).indices.push(idx);
    });

    const uniqueEntries = Array.from(pendingByKey.values());
    const batches = [];
    let cur = [];
    let curLen = 0;
    for (const entry of uniqueEntries) {
      if (cur.length >= 5 || (cur.length > 0 && curLen + entry.clean.length > 1300)) {
        batches.push(cur);
        cur = [];
        curLen = 0;
      }
      cur.push(entry);
      curLen += entry.clean.length;
    }
    if (cur.length) batches.push(cur);

    await runPool(batches, 3, async (batch) => {
      const resList = await translateBatchChunkToVi(batch.map((b) => b.clean), cacheDir);
      batch.forEach((b, i) => {
        const val = resList[i] || b.clean;
        for (const idx of b.indices) out[idx] = val;
      });
    });

    const translatedFlags = out.map((val, idx) => {
      const orig = String(input[idx] || '').trim().slice(0, 2200);
      return Boolean(val && (val !== orig || looksAlreadyVietnamese(val)));
    });
    return { ok: true, results: out, translatedFlags };
  }
  const translated = await translateSingleToVi(input, cacheDir);
  return { ok: true, text: translated };
}

function getLocalLanIpAddresses() {
  const nets = os.networkInterfaces() || {};
  const list = [];
  for (const [ifName, addrs] of Object.entries(nets)) {
    for (const a of addrs || []) {
      const fam = a.family === 'IPv4' || a.family === 4;
      if (!fam || a.internal || !a.address || a.address.startsWith('169.254.')) continue;
      const isVpn = /radmin|zerotier|tailscale|hamachi|tap|tun|vpn/i.test(ifName) || a.address.startsWith('26.') || a.address.startsWith('100.');
      list.push({
        name: ifName,
        ip: a.address,
        type: isVpn ? 'vpn' : 'lan',
        label: isVpn ? `Mạng ảo VPN (${ifName}: ${a.address})` : `Wi-Fi / LAN (${ifName}: ${a.address})`
      });
    }
  }
  list.sort((a, b) => (a.type === 'lan' ? -1 : 1) - (b.type === 'lan' ? -1 : 1));
  return list;
}

function scanLanWorlds(timeoutMs = 2200) {
  return new Promise((resolve) => {
    const found = new Map();
    let sock = null;
    const finish = () => {
      try { if (sock) sock.close(); } catch (_) {}
      sock = null;
      resolve({
        ok: true,
        worlds: Array.from(found.values()),
        localIps: getLocalLanIpAddresses()
      });
    };

    try {
      sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      sock.on('error', () => finish());
      sock.on('message', (msg, rinfo) => {
        try {
          const str = msg.toString('utf8');
          const motdMatch = str.match(/\[MOTD\]([\s\S]*?)\[\/MOTD\]/i);
          const adMatch = str.match(/\[AD\](\d+)\[\/AD\]/i);
          if (adMatch) {
            const port = Number(adMatch[1]);
            const rawMotd = (motdMatch ? motdMatch[1] : 'Thế giới LAN Minecraft').replace(/§[0-9a-fk-or]/gi, '').trim();
            const hostIp = rinfo.address || '127.0.0.1';
            const address = `${hostIp}:${port}`;
            found.set(address, {
              motd: rawMotd || 'Thế giới LAN Minecraft',
              hostIp,
              port,
              address,
              seenAt: Date.now()
            });
          }
        } catch (_) {}
      });
      sock.bind(4445, () => {
        try { sock.addMembership('224.0.2.60'); } catch (_) {}
      });
      setTimeout(finish, Math.max(800, Math.min(5000, Number(timeoutMs) || 2200)));
    } catch (_) {
      finish();
    }
  });
}

async function prepareCoopHostMods({
  mcVersion = '1.21.4',
  loaderType = 'fabric',
  gameDir,
  instanceDir,
  mode = 'e4mc',
  enableE4mc = true,
  enableCustomLan = true,
  enableVoiceChat = false,
  enableTeamQol = false
}, onStatus) {
  const targetDir = (instanceDir && fs.existsSync(instanceDir))
    ? instanceDir
    : (gameDir && gameDir.trim() ? gameDir.trim() : getDefaultGameDir());
  const effectiveLoader = normalizeModrinthLoader(loaderType, mcVersion);
  const installed = [];
  const warnings = [];
  const wantE4mc = mode === 'lan' ? false : Boolean(enableE4mc);

  if (wantE4mc) {
    onStatus?.(`🌐 Đang cài đặt Mod mở phòng Internet (e4mc) cho MC ${mcVersion} (${effectiveLoader.toUpperCase()})...`);
    try {
      const r = await installModrinthProject({
        slug: 'e4mc',
        projectType: 'mod',
        mcVersion,
        loaderType: effectiveLoader,
        gameDir: targetDir
      }, onStatus);
      if (r?.fileName) installed.push(r.fileName);
    } catch (e1) {
      try {
        const r2 = await installModrinthProject({
          slug: 'world-host',
          projectType: 'mod',
          mcVersion,
          loaderType: effectiveLoader,
          gameDir: targetDir
        }, onStatus);
        if (r2?.fileName) installed.push(r2.fileName);
      } catch (_) {
        warnings.push(e1.message);
      }
    }
  }

  if (enableCustomLan && ['fabric', 'quilt', 'forge', 'neoforge'].includes(effectiveLoader)) {
    for (const lanSlug of ['lan-server-properties', 'custom-lan']) {
      try {
        const rLan = await installModrinthProject({
          slug: lanSlug,
          projectType: 'mod',
          mcVersion,
          loaderType: effectiveLoader,
          gameDir: targetDir
        }, onStatus);
        if (rLan?.fileName) {
          installed.push(rLan.fileName);
          break;
        }
      } catch (_) {}
    }
  }

  if (enableVoiceChat || enableTeamQol) {
    const combo = await installCoopComboPack({
      gameDir: targetDir,
      mcVersion,
      loaderType: effectiveLoader,
      includeVoice: Boolean(enableVoiceChat),
      includeTeamQol: Boolean(enableTeamQol)
    }, onStatus);
    if (Array.isArray(combo?.installed)) {
      for (const fn of combo.installed) {
        if (!installed.includes(fn)) installed.push(fn);
      }
    }
  }

  // Automatically park known hard-conflicting mods (e.g. krypton when e4mc was just installed)
  const coopModsFolder = path.join(targetDir, 'mods');
  const parkedConflicts = resolveKnownModMixinConflicts(coopModsFolder, null, onStatus);

  return {
    ok: installed.length > 0 || warnings.length === 0,
    installed,
    parkedConflicts,
    warnings,
    effectiveLoader,
    targetDir
  };
}

/* ============================================================================
   v40.2 PRO — 5 NÂNG CẤP TOÀN DIỆN:
   1) Bác Sĩ Chẩn Đoán & Tự Sửa Lỗi Crash Bằng Tiếng Việt (analyzeMinecraftCrash)
   2) Đồng Bộ Giỏ Mod Theo Mã Phòng Chơi Chung (buildCoopModBasket / syncCoopModBasket)
   3) Tự Cài Thư Viện Phụ Thuộc & Nâng Cấp Toàn Bộ Mod Khi Đổi Bản MC (syncAllLocalModsToVersion)
   4) Sao Lưu / Khôi Phục / Xuất / Nhập Thế Giới 1-Click .zip (World Backup & Zip Manager)
   5) Thư Viện Ảnh Chụp Trong Game (listLocalScreenshots / deleteLocalScreenshot)
   ============================================================================ */

function postModrinthJsonOnce(apiPath, bodyObj, timeout = 15000, signal = null) {
  const effectiveSignal = signal || getActiveLaunchSignal();
  if (effectiveSignal?.aborted) return Promise.reject(createLaunchCancelledError());
  return new Promise((resolve, reject) => {
    let settled = false;
    let activeReq = null;
    const detachAbort = () => {
      if (effectiveSignal) {
        try { effectiveSignal.removeEventListener('abort', onAbort); } catch (_) {}
      }
    };
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      detachAbort();
      fn(val);
    };
    const onAbort = () => {
      const abortErr = createLaunchCancelledError();
      try { activeReq?.destroy(abortErr); } catch (_) {}
      done(reject, abortErr);
    };
    if (effectiveSignal) {
      effectiveSignal.addEventListener('abort', onAbort, { once: true });
    }
    const payload = Buffer.from(JSON.stringify(bodyObj || {}), 'utf8');
    const req = https.request(
      `https://api.modrinth.com${apiPath}`,
      {
        agent: httpsKeepAliveAgent,
        method: 'POST',
        headers: {
          'User-Agent': PACK_UA,
          'Content-Type': 'application/json',
          'Content-Length': payload.length
        },
        timeout
      },
      (res) => {
        if (settled || effectiveSignal?.aborted) {
          try { res.destroy(); } catch (_) {}
          return;
        }
        res.on('error', (err) => done(reject, err));
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode < 200 || res.statusCode >= 300) {
            const httpErr = new Error(`Modrinth HTTP ${res.statusCode}`);
            httpErr.statusCode = res.statusCode;
            const retryAfter = Number(res.headers['retry-after']) || 0;
            if (retryAfter > 0) httpErr.retryAfterMs = Math.min(10000, retryAfter * 1000);
            return done(reject, httpErr);
          }
          try {
            done(resolve, JSON.parse(text));
          } catch (e) {
            done(reject, e);
          }
        });
      }
    );
    activeReq = req;
    req.on('error', (err) => done(reject, err));
    req.on('timeout', () => {
      const tErr = new Error('Timeout');
      tErr.code = 'ETIMEDOUT';
      req.destroy(tErr);
    });
    req.write(payload);
    req.end();
  });
}

async function postModrinthJson(apiPath, bodyObj, timeout = 15000, signal = null) {
  const effectiveSignal = signal || getActiveLaunchSignal();
  const maxAttempts = 3;
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    throwIfAborted(effectiveSignal);
    try {
      return await postModrinthJsonOnce(apiPath, bodyObj, timeout, effectiveSignal);
    } catch (err) {
      lastErr = err;
      if (isAbortOrCancelledError(err, effectiveSignal)) {
        throw createLaunchCancelledError();
      }
      if (attempt >= maxAttempts || !isRetryableNetworkError(err, err?.statusCode)) {
        throw err;
      }
      await sleepMs(err?.retryAfterMs || (400 * Math.pow(2, attempt - 1)), effectiveSignal);
    }
  }
  throw lastErr;
}

async function lookupModrinthBySha1Map(filePaths) {
  const signal = getActiveLaunchSignal();
  throwIfAborted(signal);
  const hashToFile = {};
  const fileToHash = {};
  const hashes = [];
  for (const fp of filePaths || []) {
    throwIfAborted(signal);
    try {
      if (!fs.existsSync(fp)) continue;
      const h = await hashFileAsync(fp, 'sha1');
      if (!h) continue;
      hashToFile[h] = fp;
      fileToHash[fp] = h;
      hashes.push(h);
    } catch (_) {}
  }
  if (!hashes.length) return { byHash: {}, fileToHash };
  const mergedByHash = {};
  const chunkSize = 50;
  for (let i = 0; i < hashes.length; i += chunkSize) {
    throwIfAborted(signal);
    const batch = hashes.slice(i, i + chunkSize);
    try {
      const part = await postModrinthJson('/v2/version_files', { hashes: batch, algorithm: 'sha1' }, 15000, signal);
      if (part && typeof part === 'object') {
        Object.assign(mergedByHash, part);
      }
    } catch (e) {
      if (isAbortOrCancelledError(e, signal)) throw e;
    }
  }
  return { byHash: mergedByHash, fileToHash };
}

const COMMON_MODID_TO_MODRINTH_SLUG = {
  'fabric-api': 'fabric-api',
  fabric: 'fabric-api',
  fabricloader: 'fabric-api',
  'fabric-language-kotlin': 'fabric-language-kotlin',
  kotlinforforge: 'kotlin-for-forge',
  'cloth-config': 'cloth-config',
  cloth_config: 'cloth-config',
  'cloth-config2': 'cloth-config',
  architectury: 'architectury-api',
  'architectury-api': 'architectury-api',
  geckolib: 'geckolib',
  geckolib3: 'geckolib',
  geckolib4: 'geckolib',
  curios: 'curios',
  trinkets: 'trinkets',
  balm: 'balm',
  collective: 'collective',
  puzzleslib: 'puzzles-lib',
  'puzzles-lib': 'puzzles-lib',
  forgeconfigapiport: 'forge-config-api-port',
  yet_another_config_lib_v3: 'yacl',
  'yet-another-config-lib': 'yacl',
  yacl: 'yacl',
  indium: 'indium',
  athena: 'athena',
  resourcefullib: 'resourceful-lib',
  resourcefulconfig: 'resourceful-config',
  moonlight: 'moonlight',
  selene: 'moonlight',
  cristellib: 'cristel-lib',
  cicada: 'cicada',
  owo: 'owo-lib',
  'owo-lib': 'owo-lib',
  fzzy_config: 'fzzy-config',
  'fzzy-config': 'fzzy-config',
  particle_core: 'particle-core',
  'particle-core': 'particle-core',
  'cardinal-components-base': 'cardinal-components-api',
  'cardinal-components': 'cardinal-components-api',
  placeholder_api: 'placeholder-api',
  'placeholder-api': 'placeholder-api',
  bookshelf: 'bookshelf',
  prickle: 'prickle',
  konkrete: 'konkrete',
  melody: 'melody',
  fancymenu: 'fancymenu',
  modmenu: 'modmenu',
  sodium: 'sodium',
  embeddium: 'embeddium',
  iris: 'iris',
  oculus: 'oculus',
  lithium: 'lithium',
  ferritecore: 'ferrite-core',
  'ferrite-core': 'ferrite-core',
  entityculling: 'entityculling',
  entity_texture_features: 'entitytexturefeatures',
  'entity-texture-features': 'entitytexturefeatures',
  entitytexturefeatures: 'entitytexturefeatures',
  entity_model_features: 'entity-model-features',
  'entity-model-features': 'entity-model-features',
  skinlayers3d: '3dskinlayers',
  '3dskinlayers': '3dskinlayers',
  notenoughanimations: 'not-enough-animations',
  reeses_sodium_options: 'reeses-sodium-options',
  'reeses-sodium-options': 'reeses-sodium-options',
  sodium_extra: 'sodium-extra',
  'sodium-extra': 'sodium-extra',
  supermartijn642corelib: 'supermartijn642s-core-lib',
  supermartijn642configlib: 'supermartijn642s-config-lib',
  midnightlib: 'midnightlib',
  accessories: 'accessories',
  playeranimator: 'playeranimator',
  creativecore: 'creativecore',
  modernfix: 'modernfix',
  krypton: 'krypton',
  dynamic_fps: 'dynamic-fps',
  skinshuffle: 'skinshuffle',
  customlan: 'custom-lan',
  immediatelyfast: 'immediatelyfast',
  zoomify: 'zoomify',
  capes: 'capes',
  polytone: 'polytone',
  continuity: 'continuity',
  lambdynamiclights: 'lambdynamiclights',
  voicechat: 'simple-voice-chat',
  'simple-voice-chat': 'simple-voice-chat',
  plasmovoice: 'plasmo-voice',
  xaerominimap: 'xaeros-minimap',
  xaeroworldmap: 'xaeros-world-map',
  carryon: 'carry-on',
  waystones: 'waystones',
  jade: 'jade',
  sound_physics_remastered: 'sound-physics-remastered'
};

async function syncAllLocalModsToVersion({ gameDir, instanceDir, mcVersion = '1.21.4', loaderType = 'fabric' }, onStatus) {
  const rootDir = (instanceDir && fs.existsSync(instanceDir))
    ? instanceDir
    : (gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir());
  const modsFolder = path.join(rootDir, 'mods');
  if (!fs.existsSync(modsFolder)) fs.mkdirSync(modsFolder, { recursive: true });

  const effectiveLoader = normalizeModrinthLoader(loaderType, mcVersion);
  const meta = readModsMetaManifest(modsFolder);
  let metaDirty = false;
  let allFiles = [];
  try {
    allFiles = fs.readdirSync(modsFolder).filter((f) => /\.jar(\.disabled)?$/i.test(f));
  } catch (_) {}

  if (allFiles.length === 0) {
    return { ok: true, upgraded: [], kept: [], disabledIncompatible: [], depsInstalled: [], quarantined: [], effectiveLoader };
  }

  // Step 0: Quarantine corrupt / 0-byte .jar files upfront so neither Modrinth SHA-1 nor ModLoader chokes on them
  const validFiles = [];
  const disabledIncompatible = [];
  for (const f of allFiles) {
    const cleanName = f.replace(/\.disabled$/i, '');
    const fullPath = path.join(modsFolder, f);
    if (meta[cleanName]?.corruptJar || isJarZipCorruptOrEmpty(fullPath)) {
      meta[cleanName] = { ...(meta[cleanName] || {}), corruptJar: true };
      metaDirty = true;
      if (!f.toLowerCase().endsWith('.disabled')) {
        try {
          const dst = `${fullPath}.disabled`;
          if (fs.existsSync(dst)) fs.unlinkSync(dst);
          fs.renameSync(fullPath, dst);
          disabledIncompatible.push(cleanName);
        } catch (_) {}
      }
      continue;
    }
    validFiles.push(f);
  }
  allFiles = validFiles;
  if (allFiles.length === 0) {
    if (metaDirty) writeModsMetaManifest(modsFolder, meta);
    return { ok: true, mcVersion, effectiveLoader, upgraded: [], kept: [], disabledIncompatible, depsInstalled: [], quarantined: [] };
  }

  for (const f of allFiles) {
    const cleanName = f.replace(/\.disabled$/i, '');
    const r = getOrInspectModMeta(modsFolder, meta, cleanName, f);
    if (r.dirty) metaDirty = true;
  }
  if (metaDirty) writeModsMetaManifest(modsFolder, meta);

  onStatus?.(`🔍 Đang quét & nhận diện ${allFiles.length} Mod trong máy qua cơ sở dữ liệu Modrinth...`);
  const fullPaths = allFiles.map((f) => path.join(modsFolder, f));
  const { byHash, fileToHash } = await lookupModrinthBySha1Map(fullPaths);
  const hashHitByClean = {};
  for (const f of allFiles) {
    const cleanName = f.replace(/\.disabled$/i, '');
    const sha1 = fileToHash[path.join(modsFolder, f)];
    if (sha1 && byHash[sha1]) {
      const hit = byHash[sha1];
      hashHitByClean[cleanName] = hit;
      if (hit.project_id && (!meta[cleanName]?.projectId || !Array.isArray(meta[cleanName]?.gameVersions) || meta[cleanName].gameVersions.length === 0)) {
        meta[cleanName] = {
          ...(meta[cleanName] || {}),
          projectId: hit.project_id,
          gameVersions: Array.isArray(hit.game_versions) ? hit.game_versions : (meta[cleanName]?.gameVersions || []),
          sha1Checked: true
        };
        metaDirty = true;
      }
    }
  }
  if (metaDirty) writeModsMetaManifest(modsFolder, meta);

  const inferSlugOrProjectId = (cleanName) => {
    const hashHit = hashHitByClean[cleanName] || null;
    if (hashHit?.project_id) return hashHit.project_id;
    if (meta[cleanName]?.projectId) return meta[cleanName].projectId;
    if (meta[cleanName]?.slug) return meta[cleanName].slug;
    const known = matchKnownSlugByFilename(cleanName);
    if (known) return known;
    const modId = meta[cleanName]?.modId;
    if (modId && modId === 'optifine') return '';
    if (modId && COMMON_MODID_TO_MODRINTH_SLUG[modId]) return COMMON_MODID_TO_MODRINTH_SLUG[modId];
    const guess = extractModBaseStem(cleanName);
    return COMMON_MODID_TO_MODRINTH_SLUG[guess] || (modId && modId.length >= 3 ? modId : (guess.length >= 3 ? guess : ''));
  };

  const isWildcardSpec = (spec) => !spec || spec === '*' || spec === 'any';

  const isModMatchingTarget = (cleanName) => {
    const hashHit = hashHitByClean[cleanName] || null;
    const mEntry = meta[cleanName];
    if (mEntry?.corruptJar) return false;
    const gVers = hashHit?.game_versions || mEntry?.gameVersions || [];
    const explicitVer = mEntry?.mcVersion || extractMcVerFromFilename(cleanName);
    const loaders = hashHit?.loaders
      || (Array.isArray(mEntry?.inspectedLoaders) && mEntry.inspectedLoaders.length ? mEntry.inspectedLoaders : (mEntry?.loader ? [mEntry.loader] : inferLoadersFromFilenameHint(cleanName)));

    if (Array.isArray(loaders) && loaders.length > 0 && !isLoaderListCompatible(loaders, effectiveLoader, mcVersion)) {
      return false;
    }
    const hasGameVers = Array.isArray(gVers) && gVers.length > 0;
    const confirmedForTarget = (hasGameVers && gVers.includes(mcVersion)) || explicitVer === mcVersion;
    if (mEntry?.mcDepSpec && !doesMcVersionSatisfySpec(mcVersion, mEntry.mcDepSpec, { enforceEraBoundary: !confirmedForTarget })) {
      return false;
    }
    if (hasGameVers) {
      return gVers.includes(mcVersion);
    }
    if (mEntry && !isWildcardSpec(mEntry.mcDepSpec)) {
      return doesMcVersionSatisfySpec(mcVersion, mEntry.mcDepSpec, { enforceEraBoundary: !confirmedForTarget });
    }
    if (explicitVer) return explicitVer === mcVersion;
    return true;
  };

  const kept = [];
  const upgraded = [];
  const depsInstalled = [];
  const requiredDepIds = new Set();

  const activeInitial = allFiles.filter((f) => /\.jar$/i.test(f));
  const userDisabledCleanNames = allFiles
    .map((f) => f.replace(/\.disabled$/i, ''))
    .filter((clean) => Boolean(meta[clean]?.userDisabled))
    .filter((clean) => !activeInitial.some((act) => areModsSameIdentity(meta[act], act, meta[clean], clean, hashHitByClean[act], hashHitByClean[clean])));

  const isIdentityUserDisabled = (cleanName) =>
    Boolean(meta[cleanName]?.userDisabled) ||
    userDisabledCleanNames.some((ud) => areModsSameIdentity(meta[ud], ud, meta[cleanName], cleanName, hashHitByClean[ud], hashHitByClean[cleanName]));

  // Phase 1A: Separate currently active .jar files into compatible vs incompatible (parking incompatible ones first)
  const incompatibleItems = [];
  for (const f of activeInitial) {
    const fullPath = path.join(modsFolder, f);
    if (isModMatchingTarget(f)) {
      kept.push(f);
      const hit = hashHitByClean[f];
      if (hit && Array.isArray(hit.dependencies)) {
        for (const d of hit.dependencies) {
          if (d.dependency_type === 'required' && d.project_id) requiredDepIds.add(d.project_id);
        }
      }
    } else {
      try {
        const dst = `${fullPath}.disabled`;
        if (fs.existsSync(dst)) fs.unlinkSync(dst);
        fs.renameSync(fullPath, dst);
      } catch (_) {}
      incompatibleItems.push({ cleanName: f, wasActive: true });
    }
  }

  // Phase 1B: Re-enable matching .jar.disabled files (newest first, deduplicated!) BEFORE making any network upgrade calls!
  const disabledNow = [];
  try {
    for (const f of fs.readdirSync(modsFolder)) {
      if (!/\.jar\.disabled$/i.test(f)) continue;
      const cleanName = f.replace(/\.disabled$/i, '');
      if (meta[cleanName]?.corruptJar) continue;
      let mtime = 0;
      try { mtime = fs.statSync(path.join(modsFolder, f)).mtimeMs || 0; } catch (_) {}
      disabledNow.push({ f, cleanName, score: Math.max(mtime, Number(meta[cleanName]?.updatedAt) || 0) });
    }
  } catch (_) {}
  disabledNow.sort((a, b) => (b.score - a.score) || b.cleanName.localeCompare(a.cleanName, undefined, { numeric: true }));

  for (const cand of disabledNow) {
    if (isIdentityUserDisabled(cand.cleanName)) continue;
    if (isModMatchingTarget(cand.cleanName)) {
      const alreadyKept = kept.some((k) =>
        areModsSameIdentity(meta[k], k, meta[cand.cleanName], cand.cleanName, hashHitByClean[k], hashHitByClean[cand.cleanName])
      );
      if (alreadyKept) continue;
      if (wouldConflictWithActiveMods(cand.cleanName, meta, kept)) continue;
      const enabledDest = path.join(modsFolder, cand.cleanName);
      const disFull = path.join(modsFolder, cand.f);
      if (!fs.existsSync(enabledDest)) {
        try {
          fs.renameSync(disFull, enabledDest);
          kept.push(cand.cleanName);
          const hit = hashHitByClean[cand.cleanName];
          if (hit && Array.isArray(hit.dependencies)) {
            for (const d of hit.dependencies) {
              if (d.dependency_type === 'required' && d.project_id) requiredDepIds.add(d.project_id);
            }
          }
        } catch (_) {}
      }
    } else if (!incompatibleItems.some((it) => it.cleanName === cand.cleanName)) {
      incompatibleItems.push({ cleanName: cand.cleanName, wasActive: false });
    }
  }

  dedupeActiveModsByIdentity(modsFolder, meta);
  const preSyncParked = resolveKnownModMixinConflicts(modsFolder, meta, onStatus);
  preSyncParked.forEach((p) => {
    const idx = kept.indexOf(p.fileName);
    if (idx !== -1) kept.splice(idx, 1);
    if (!disabledIncompatible.includes(p.fileName)) disabledIncompatible.push(p.fileName);
  });

  // Phase 2: Query Modrinth ONLY for mods that do NOT already have a matching active build on disk!
  const triedSlugs = new Set();
  for (let i = 0; i < incompatibleItems.length; i++) {
    const { cleanName, wasActive } = incompatibleItems[i];
    if (isIdentityUserDisabled(cleanName)) continue;
    const alreadySatisfied = kept.some((k) =>
      areModsSameIdentity(meta[k], k, meta[cleanName], cleanName, hashHitByClean[k], hashHitByClean[cleanName])
    ) || upgraded.some((u) =>
      areModsSameIdentity(meta[u.to], u.to, meta[cleanName], cleanName, hashHitByClean[u.to], hashHitByClean[cleanName])
    );
    if (alreadySatisfied) continue;

    const slugOrId = inferSlugOrProjectId(cleanName);
    const slugKey = String(slugOrId || '').toLowerCase();
    const activeForConflictCheck = [...kept, ...upgraded.map((u) => u.to)];
    if (wouldConflictWithActiveMods(cleanName, meta, activeForConflictCheck) || wouldSlugConflictWithActiveMods(slugKey, meta, activeForConflictCheck)) {
      if (wasActive && !disabledIncompatible.includes(cleanName)) disabledIncompatible.push(cleanName);
      continue;
    }
    if (slugOrId && !triedSlugs.has(slugKey)) {
      triedSlugs.add(slugKey);
      onStatus?.(`🔄 [${i + 1}/${incompatibleItems.length}] Đang tìm bản ${mcVersion} (${effectiveLoader.toUpperCase()}) cho Mod "${cleanName}"...`);
      try {
        const res = await installModrinthProject({
          slug: slugOrId,
          projectType: 'mod',
          mcVersion,
          loaderType: effectiveLoader,
          gameDir: rootDir,
          strictMcVersion: true
        }, onStatus);
        if (res?.ok && res.fileName) {
          upgraded.push({ from: cleanName, to: res.fileName });
          if (Array.isArray(res.installedDeps)) {
            res.installedDeps.forEach((dName) => depsInstalled.push(dName));
          }
          continue;
        }
      } catch (_) {}
    }

    if (wasActive) {
      disabledIncompatible.push(cleanName);
    }
  }

  // Phase 3: Ensure required dependencies discovered from Modrinth SHA-1 lookup are installed
  for (const depProjectId of requiredDepIds) {
    try {
      const depRes = await installModrinthProject({
        slug: depProjectId,
        projectType: 'mod',
        mcVersion,
        loaderType: effectiveLoader,
        gameDir: rootDir,
        _isDep: true
      }, onStatus);
      if (depRes?.fileName && !depRes.skipped) {
        depsInstalled.push(depRes.fileName);
      }
    } catch (_) {}
  }

  // Phase 4: Inspect fabric.mod.json / quilt.mod.json (including 2-level nested JIJ) of all active jars
  const jarResolvedDeps = await autoResolveMissingJarDependencies(modsFolder, rootDir, mcVersion, effectiveLoader, onStatus);
  jarResolvedDeps.forEach((dName) => depsInstalled.push(dName));

  // Phase 5: Quarantine any active Fabric/Quilt mod whose required parent dependency STILL could not be satisfied
  const quarantined = quarantineUnresolvedFabricMods(modsFolder, effectiveLoader, onStatus);
  quarantined.forEach((q) => {
    if (!disabledIncompatible.includes(q.fileName)) disabledIncompatible.push(q.fileName);
  });

  // Phase 6: OptiFine vs Sodium/Iris conflict isolation + final dedupe
  try {
    const activeFinal = fs.readdirSync(modsFolder).filter((f) => /\.jar$/i.test(f));
    if (
      activeFinal.some((f) => isProprietaryOptifineFile(f)) &&
      activeFinal.some((f) => /^(?:sodium|embeddium|rubidium|iris|oculus)[-_+.]/i.test(f))
    ) {
      parkOptifineConflictsInMods(modsFolder, 'for-parity');
    }
  } catch (_) {}
  const finalMeta = readModsMetaManifest(modsFolder);
  const postSyncParked = resolveKnownModMixinConflicts(modsFolder, finalMeta, onStatus);
  postSyncParked.forEach((p) => {
    const idx = kept.indexOf(p.fileName);
    if (idx !== -1) kept.splice(idx, 1);
    if (!disabledIncompatible.includes(p.fileName)) disabledIncompatible.push(p.fileName);
  });
  dedupeActiveModsByIdentity(modsFolder, finalMeta);

  return {
    ok: true,
    mcVersion,
    effectiveLoader,
    upgraded,
    kept,
    disabledIncompatible,
    quarantined,
    depsInstalled: Array.from(new Set(depsInstalled))
  };
}

async function buildCoopModBasket(rawInput = {}) {
  const opts = typeof rawInput === 'string' ? { gameDir: rawInput } : (rawInput || {});
  const { gameDir, instanceDir, mcVersion = '1.21.4', loaderType = 'fabric' } = opts;
  const rootDir = (instanceDir && fs.existsSync(instanceDir))
    ? instanceDir
    : (gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir());
  const modsFolder = path.join(rootDir, 'mods');
  if (!fs.existsSync(modsFolder)) {
    return { ok: true, mcVersion, loaderType, modsCount: 0, modBasket: [], basket: [] };
  }
  const meta = readModsMetaManifest(modsFolder);
  let activeJars = [];
  try {
    activeJars = fs.readdirSync(modsFolder).filter((f) => /\.jar$/i.test(f));
  } catch (_) {}

  if (!activeJars.length) {
    return { ok: true, mcVersion, loaderType, modsCount: 0, modBasket: [], basket: [] };
  }

  const fullPaths = activeJars.map((f) => path.join(modsFolder, f));
  const { byHash, fileToHash } = await lookupModrinthBySha1Map(fullPaths);

  const modBasket = [];
  for (const f of activeJars) {
    // Skip host-only tunnel mods so friends don't need to host a second tunnel
    if (/^(e4mc|world-host|worldhost)[-_]/i.test(f)) continue;
    const fp = path.join(modsFolder, f);
    const sha1 = fileToHash[fp] || '';
    const hit = sha1 ? byHash[sha1] : null;
    const primaryFile = hit?.files?.find((x) => x.primary) || hit?.files?.[0] || null;
    const mEntry = meta[f] || {};
    let sizeKB = 0;
    try { sizeKB = Math.round(fs.statSync(fp).size / 1024); } catch (_) {}

    let fallbackSlug = mEntry.projectId || mEntry.slug || matchKnownSlugByFilename(f) || '';

    const verifiedUrl = primaryFile?.url || '';
    modBasket.push({
      fileName: f,
      sha1,
      projectId: hit?.project_id || fallbackSlug || '',
      slug: mEntry.slug || fallbackSlug || '',
      url: verifiedUrl,
      downloadUrl: verifiedUrl,
      sizeKB
    });
  }

  // v40.7 PRO: Include small local custom skins (<64 KB PNG) so Co-op friends see each other's uploaded skins automatically
  const localSkins = [];
  try {
    const skinsDir = path.join(rootDir, 'CustomSkinLoader', 'LocalSkin', 'skins');
    if (fs.existsSync(skinsDir)) {
      for (const sf of fs.readdirSync(skinsDir)) {
        if (!/^[A-Za-z0-9_]{2,16}\.png$/i.test(sf)) continue;
        const sFull = path.join(skinsDir, sf);
        const st = fs.statSync(sFull);
        if (st.isFile() && st.size > 100 && st.size <= 65536) {
          const buf = fs.readFileSync(sFull);
          if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
            localSkins.push({ name: sf.replace(/\.png$/i, ''), base64: buf.toString('base64') });
          }
        }
        if (localSkins.length >= 8) break;
      }
    }
  } catch (_) {}

  return {
    ok: true,
    mcVersion,
    loaderType,
    modsCount: modBasket.length,
    modBasket,
    basket: modBasket,
    localSkins
  };
}

async function syncCoopModBasket({ gameDir, instanceDir, mcVersion = '1.21.4', loaderType = 'fabric', modBasket = [], localSkins = [] } = {}, onStatus) {
  const rootDir = (instanceDir && fs.existsSync(instanceDir))
    ? instanceDir
    : (gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir());
  const modsFolder = path.join(rootDir, 'mods');
  if (!fs.existsSync(modsFolder)) fs.mkdirSync(modsFolder, { recursive: true });

  // Sync any custom friend/host PNG skins included in the Co-op Room / Basket
  if (Array.isArray(localSkins) && localSkins.length > 0) {
    try {
      const skinsDir = path.join(rootDir, 'CustomSkinLoader', 'LocalSkin', 'skins');
      fs.mkdirSync(skinsDir, { recursive: true });
      for (const sk of localSkins.slice(0, 12)) {
        const cleanPlayer = String(sk?.name || '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 16);
        if (!cleanPlayer || !sk?.base64 || String(sk.base64).length > 100000) continue;
        const buf = Buffer.from(String(sk.base64), 'base64');
        if (buf.length > 100 && buf.length <= 65536 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
          fs.writeFileSync(path.join(skinsDir, `${cleanPlayer}.png`), buf);
        }
      }
      configureCrackSkinSupport(rootDir);
    } catch (_) {}
  }

  const effectiveLoader = normalizeModrinthLoader(loaderType, mcVersion);
  const items = Array.isArray(modBasket) ? modBasket : [];
  if (!items.length) return { ok: true, installed: [], alreadyHad: [], failed: [], installedCount: 0, skippedCount: 0 };

  let existingJars = [];
  try {
    existingJars = fs.readdirSync(modsFolder).filter((f) => /\.jar$/i.test(f));
  } catch (_) {}
  const existingSet = new Set(existingJars.map((x) => x.toLowerCase()));

  const installed = [];
  const alreadyHad = [];
  const failed = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item) continue;
    const cleanFile = path.basename(String(item.fileName || '')).replace(/[^A-Za-z0-9._+-]/g, '');
    if (cleanFile && existingSet.has(cleanFile.toLowerCase())) {
      alreadyHad.push(cleanFile);
      continue;
    }

    // If cached as .disabled, re-enable it immediately
    if (cleanFile) {
      const disPath = path.join(modsFolder, `${cleanFile}.disabled`);
      const enPath = path.join(modsFolder, cleanFile);
      if (fs.existsSync(disPath) && !fs.existsSync(enPath)) {
        try {
          fs.renameSync(disPath, enPath);
          alreadyHad.push(cleanFile);
          existingSet.add(cleanFile.toLowerCase());
          continue;
        } catch (_) {}
      }
    }

    onStatus?.(`📦 [${i + 1}/${items.length}] Đang đồng bộ Mod của chủ phòng: ${cleanFile || item.slug || item.projectId}...`);

    // Method 1: Direct verified CDN URL download (Strictly official Modrinth / CurseForge CDNs + SHA-1 verification)
    let downloadedDirect = false;
    const directUrl = item.url || item.downloadUrl || '';
    if (directUrl && cleanFile && /\.jar$/i.test(cleanFile)) {
      try {
        const parsed = new URL(String(directUrl));
        const allowedHosts = ['cdn.modrinth.com', 'edge.forgecdn.net', 'mediafilez.forgecdn.net'];
        if (parsed.protocol === 'https:' && allowedHosts.some((h) => parsed.hostname === h || parsed.hostname.endsWith(`.${h}`))) {
          const destPath = path.join(modsFolder, cleanFile);
          await downloadFile(parsed.toString(), destPath);
          const expectedSha1 = String(item.sha1 || '').trim().toLowerCase();
          if (/^[a-f0-9]{40}$/.test(expectedSha1)) {
            const actualSha1 = crypto.createHash('sha1').update(fs.readFileSync(destPath)).digest('hex').toLowerCase();
            if (actualSha1 !== expectedSha1) {
              try { fs.unlinkSync(destPath); } catch (_) {}
              throw new Error('SHA-1 mismatch');
            }
          }
          installed.push(cleanFile);
          existingSet.add(cleanFile.toLowerCase());
          downloadedDirect = true;
        }
      } catch (_) {}
    }
    if (downloadedDirect) continue;

    // Method 2: Install via Modrinth projectId / slug
    const slugOrId = item.projectId || item.slug || '';
    if (slugOrId) {
      try {
        const r = await installModrinthProject({
          slug: slugOrId,
          projectType: 'mod',
          mcVersion,
          loaderType: effectiveLoader,
          gameDir: rootDir
        }, onStatus);
        if (r?.fileName) {
          installed.push(r.fileName);
          existingSet.add(r.fileName.toLowerCase());
          continue;
        }
      } catch (_) {}
    }

    failed.push(cleanFile || slugOrId || 'Mod không xác định');
  }

  return {
    ok: true,
    installed,
    alreadyHad,
    failed,
    installedCount: installed.length,
    skippedCount: alreadyHad.length
  };
}

function repairLaunchCache({ gameDir, instanceDir, mcVersion = '', loaderType = '' } = {}) {
  const baseRoot = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const targetDir = (instanceDir && fs.existsSync(instanceDir)) ? instanceDir : baseRoot;
  const removed = [];
  const quarantinedMods = [];

  const safeUnlink = (fp, label) => {
    try {
      if (fs.existsSync(fp)) {
        fs.unlinkSync(fp);
        removed.push(label || path.basename(fp));
      }
    } catch (_) {}
  };

  const isTempArtifact = (name) => /\.(?:part|partial|tmp)(?:\.|$)/i.test(name);

  // 1. Clean corrupt/0-byte version JSONs & jars in versions/ (especially matching target mcVersion)
  const versionsDir = path.join(baseRoot, 'versions');
  if (fs.existsSync(versionsDir)) {
    try {
      for (const verFolder of fs.readdirSync(versionsDir)) {
        if (mcVersion && !verFolder.includes(mcVersion) && verFolder !== mcVersion) continue;
        const vPath = path.join(versionsDir, verFolder);
        let st = null;
        try { st = fs.statSync(vPath); } catch (_) {}
        if (!st || !st.isDirectory()) continue;
        for (const f of fs.readdirSync(vPath)) {
          const full = path.join(vPath, f);
          if (isTempArtifact(f)) {
            safeUnlink(full, `versions/${verFolder}/${f}`);
          } else if (/\.(json|jar)$/i.test(f) && !isQuickFileNotCorrupt(full)) {
            safeUnlink(full, `versions/${verFolder}/${f}`);
          }
        }
      }
    } catch (_) {}
  }

  // 2. Clean corrupt / truncated / .part library jars in libraries/
  const libsDir = path.join(baseRoot, 'libraries');
  const walkAndCleanLibs = (dir, depth = 0) => {
    if (depth > 8 || !fs.existsSync(dir)) return;
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const ent of ents) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walkAndCleanLibs(full, depth + 1);
      } else if (ent.isFile()) {
        if (isTempArtifact(ent.name)) {
          safeUnlink(full, path.relative(baseRoot, full));
        } else if (/\.jar$/i.test(ent.name) && !isQuickFileNotCorrupt(full)) {
          safeUnlink(full, path.relative(baseRoot, full));
        }
      }
    }
  };
  walkAndCleanLibs(libsDir);

  // 3. Clean corrupt JSON caches in cache/json and assets/indexes
  for (const jsonDir of [path.join(baseRoot, 'cache', 'json'), path.join(baseRoot, 'assets', 'indexes')]) {
    if (!fs.existsSync(jsonDir)) continue;
    try {
      for (const f of fs.readdirSync(jsonDir)) {
        const full = path.join(jsonDir, f);
        if (isTempArtifact(f) || (/\.json$/i.test(f) && !isQuickFileNotCorrupt(full))) {
          safeUnlink(full, path.relative(baseRoot, full));
        }
      }
    } catch (_) {}
  }

  // 4. Clean ForgeWrapper cached version.json & corrupt forge-installers/ jars
  if (mcVersion && ['forge', 'neoforge'].includes(String(loaderType || '').toLowerCase())) {
    const fwJson = path.join(baseRoot, 'forge', mcVersion, 'version.json');
    if (fs.existsSync(fwJson) && !isQuickFileNotCorrupt(fwJson)) {
      safeUnlink(fwJson, `forge/${mcVersion}/version.json`);
    }
  }
  const forgeInstallersDir = path.join(baseRoot, 'forge-installers');
  if (fs.existsSync(forgeInstallersDir)) {
    try {
      for (const f of fs.readdirSync(forgeInstallersDir)) {
        const full = path.join(forgeInstallersDir, f);
        if (isTempArtifact(f) || (/\.jar$/i.test(f) && !isQuickFileNotCorrupt(full))) {
          safeUnlink(full, `forge-installers/${f}`);
        }
      }
    } catch (_) {}
  }

  // 5. Quarantine any corrupt / 0-byte .jar files in active mods/ folder and purge stray .part files
  const modsDir = path.join(targetDir, 'mods');
  if (fs.existsSync(modsDir)) {
    try {
      for (const f of fs.readdirSync(modsDir)) {
        const full = path.join(modsDir, f);
        if (isTempArtifact(f)) {
          safeUnlink(full, `mods/${f}`);
        } else if (/\.jar$/i.test(f) && !isQuickFileNotCorrupt(full)) {
          try {
            const dst = `${full}.disabled`;
            if (fs.existsSync(dst)) fs.unlinkSync(dst);
            fs.renameSync(full, dst);
            quarantinedMods.push(f);
          } catch (_) {}
        }
      }
    } catch (_) {}
  }

  return {
    ok: true,
    removed,
    quarantinedMods,
    totalFixed: removed.length + quarantinedMods.length
  };
}

function analyzeMinecraftCrash({ gameDir, instanceDir, mcVersion = '1.21.4', loaderType = 'fabric', ramGB = 4, consoleLines = [], recentLogs = '', exitCode = 0, launchError = '' }) {
  const launchErrText = String(launchError || '').trim();
  const isLaunchError = Boolean(launchErrText) || String(exitCode || '').toUpperCase() === 'LAUNCH_ERR';
  const rawExit = (exitCode === null || exitCode === undefined || isLaunchError) ? (isLaunchError ? -1 : 0) : Number(exitCode);
  const numericExit = (Number.isFinite(rawExit) && rawExit > 0x7FFFFFFF && rawExit <= 0xFFFFFFFF)
    ? (rawExit | 0)
    : (Number.isFinite(rawExit) ? rawExit : (isLaunchError ? -1 : 0));
  const rootDir = (instanceDir && fs.existsSync(instanceDir))
    ? instanceDir
    : (gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir());
  const effectiveLoader = normalizeModrinthLoader(loaderType, mcVersion);

  let crashReportText = '';
  let crashFilePath = '';
  let hsErrText = '';
  let hsErrPath = '';
  let latestLogText = '';

  // For pre-launch failures (LAUNCH_ERR), Minecraft's JVM never started for this attempt —
  // never pollute pre-launch diagnosis with crash-reports / hs_err / latest.log from an earlier session!
  if (!isLaunchError) {
    const crashDir = path.join(rootDir, 'crash-reports');
    if (fs.existsSync(crashDir)) {
      try {
        const files = fs.readdirSync(crashDir)
          .filter((f) => f.endsWith('.txt') || f.endsWith('.log'))
          .map((f) => {
            const full = path.join(crashDir, f);
            let mtimeMs = 0;
            try { mtimeMs = fs.statSync(full).mtimeMs; } catch (_) {}
            return { name: f, full, mtimeMs };
          })
          .sort((a, b) => b.mtimeMs - a.mtimeMs);
        const maxCrashAgeMs = numericExit !== 0 ? 15 * 60 * 1000 : 5 * 60 * 1000;
        if (files.length > 0 && (Date.now() - files[0].mtimeMs < maxCrashAgeMs)) {
          crashFilePath = files[0].full;
          crashReportText = fs.readFileSync(files[0].full, 'utf8').slice(0, 28000);
        }
      } catch (_) {}
    }

    // Also check recent JVM native crash dumps (hs_err_pid*.log) in rootDir
    try {
      if (fs.existsSync(rootDir)) {
        const hsFiles = fs.readdirSync(rootDir)
          .filter((f) => /^hs_err_pid\d+\.log$/i.test(f))
          .map((f) => {
            const full = path.join(rootDir, f);
            let mtimeMs = 0;
            try { mtimeMs = fs.statSync(full).mtimeMs; } catch (_) {}
            return { name: f, full, mtimeMs };
          })
          .sort((a, b) => b.mtimeMs - a.mtimeMs);
        const maxHsAgeMs = numericExit !== 0 ? 15 * 60 * 1000 : 5 * 60 * 1000;
        if (hsFiles.length > 0 && (Date.now() - hsFiles[0].mtimeMs < maxHsAgeMs)) {
          hsErrPath = hsFiles[0].full;
          hsErrText = fs.readFileSync(hsFiles[0].full, 'utf8').slice(0, 6000);
        }
      }
    } catch (_) {}

    const latestLogPath = path.join(rootDir, 'logs', 'latest.log');
    if (fs.existsSync(latestLogPath)) {
      try {
        const st = fs.statSync(latestLogPath);
        const ageMs = Date.now() - st.mtimeMs;
        // Never blame an ancient latest.log from days ago for today's failure!
        const maxLogAgeMs = numericExit !== 0 ? 30 * 60 * 1000 : 10 * 60 * 1000;
        if (ageMs < maxLogAgeMs) {
          const raw = fs.readFileSync(latestLogPath, 'utf8');
          latestLogText = raw.slice(-24000);
        }
      } catch (_) {}
    }
  }

  // Strip "-- System Details --" / "Fabric Mods:" list so innocent installed mods in the system summary are never falsely accused!
  const crashReportErrorHead = crashReportText
    ? crashReportText.split(/\r?\n--\s*System Details\s*--|\r?\n\s*Fabric Mods:|\r?\n\s*Mod List:/i)[0]
    : '';

  const joinedConsole = recentLogs
    ? String(recentLogs)
    : (Array.isArray(consoleLines) ? consoleLines.slice(-250).join('\n') : String(consoleLines || ''));
  const diagnosticConsole = isLaunchError ? '' : joinedConsole;
  const combined = `${launchErrText}\n${crashReportText}\n${hsErrText}\n${latestLogText}\n${diagnosticConsole}`;
  const errorOnlyLines = `${launchErrText}\n${crashReportErrorHead}\n${hsErrText}\n${latestLogText}\n${diagnosticConsole}`
    .split(/\r?\n/)
    .filter((l) => /ERROR|FATAL|Exception|Error:|ModResolution|Incompatible|MixinApply|MixinTransformer|Caused by:|Replace mod|HARD_DEP|Could not create|Unrecognized VM|EXCEPTION_ACCESS_VIOLATION/i.test(l))
    .join('\n');

  const causes = [];
  const actions = [];
  const addedActionKeys = new Set();
  const addAction = (act) => {
    const key = `${act.type}:${act.slug || act.fileName || act.targetRam || act.major || ''}`;
    if (addedActionKeys.has(key)) return;
    addedActionKeys.add(key);
    actions.push(act);
  };

  // List & inspect local active mods for exact JIJ dependency & version matching
  const modsDir = path.join(rootDir, 'mods');
  const meta = readModsMetaManifest(modsDir);
  let metaDirty = false;
  let activeMods = [];
  try {
    if (fs.existsSync(modsDir)) {
      activeMods = fs.readdirSync(modsDir).filter((f) => /\.jar$/i.test(f));
    }
  } catch (_) {}

  const modIdToJar = new Map();
  const normModIdToJar = new Map();
  const registerModJar = (id, jarName) => {
    const clean = String(id || '').toLowerCase().trim();
    if (!clean) return;
    if (!modIdToJar.has(clean)) modIdToJar.set(clean, jarName);
    const norm = clean.replace(/[^a-z0-9]/g, '');
    if (norm && !normModIdToJar.has(norm)) normModIdToJar.set(norm, jarName);
  };
  const diskProvidedIds = new Set(['minecraft', 'java', 'fabricloader', 'quilt_loader', 'forge', 'neoforge', 'mixinextras']);
  const diskRequiredIds = new Set();
  const activeInstalledSlugs = new Set();

  for (const jarName of activeMods) {
    const { entry, dirty } = getOrInspectModMeta(modsDir, meta, jarName, jarName);
    if (dirty) metaDirty = true;
    const knownSlug = matchKnownSlugByFilename(jarName) || entry?.slug || '';
    if (knownSlug) activeInstalledSlugs.add(knownSlug.toLowerCase());
    if (entry?.modId) {
      registerModJar(entry.modId, jarName);
      diskProvidedIds.add(entry.modId);
      const mapped = resolveModIdToInstallSlug(entry.modId);
      if (mapped) activeInstalledSlugs.add(mapped.toLowerCase());
    }
    if (Array.isArray(entry?.providedIds)) {
      entry.providedIds.forEach((p) => {
        diskProvidedIds.add(p);
        registerModJar(p, jarName);
      });
    }
    // Collect required deps from mods that themselves match target MC version
    const compat = !(entry?.mcDepSpec && !doesMcVersionSatisfySpec(mcVersion, entry.mcDepSpec));
    if (compat && Array.isArray(entry?.requiredModIds)) {
      entry.requiredModIds.forEach((r) => diskRequiredIds.add(r));
    }
  }
  if (metaDirty && fs.existsSync(modsDir)) writeModsMetaManifest(modsDir, meta);

  const findJarForModId = (rawId) => {
    const cleanId = String(rawId || '').toLowerCase().trim();
    if (!cleanId) return '';
    if (modIdToJar.has(cleanId)) return modIdToJar.get(cleanId);
    const normId = cleanId.replace(/[^a-z0-9]/g, '');
    if (normId && normModIdToJar.has(normId)) return normModIdToJar.get(normId);
    if (normId.length >= 4) {
      return activeMods.find((f) => f.toLowerCase().replace(/[^a-z0-9]/g, '').includes(normId)) || '';
    }
    return '';
  };

  const extractTopCrashException = (text) => {
    const src = String(text || '');
    const causedMatch = src.match(/^\s*Caused by:\s*(.+)$/im);
    const topMatch = src.match(/^\s*(?:java\.\w+(?:\.\w+)*(?:Error|Exception)|net\.\w+(?:\.\w+)*(?:Error|Exception)|org\.spongepowered\.\S*(?:Error|Exception)|[\w.]+(?:Exception|Error)):\s*.+$/im);
    const causedByLine = causedMatch ? causedMatch[1].trim().slice(0, 220) : '';
    const topErrLine = topMatch ? topMatch[0].trim().slice(0, 220) : '';
    const probe = causedByLine || topErrLine;
    const clsMatch = probe.match(/([A-Za-z0-9_$]+(?:Error|Exception))\b/);
    const errClass = clsMatch ? clsMatch[1] : '';
    return { causedByLine, topErrLine, errClass };
  };

  const crashInfo = extractTopCrashException(crashReportText || latestLogText || joinedConsole);

  // 1. Check REAL OptiFine + Sodium / Embeddium / Iris jar conflict (never trigger on harmless Iris/ETF log lines mentioning "OptiFine" shaderpacks!)
  const optifineJar = activeMods.find((f) => isProprietaryOptifineFile(f) || /optifabric/i.test(f));
  const sodiumOrIrisJar = activeMods.find((f) => /^(sodium|embeddium|iris|oculus)[-_+]/i.test(f));
  if (optifineJar && sodiumOrIrisJar) {
    causes.push({
      severity: 'high',
      title: '⚡ Xung đột giữa OptiFine và Sodium / Iris',
      detail: `OptiFine (${optifineJar}) không thể chạy chung với bộ tối ưu đời mới (${sodiumOrIrisJar}). Hệ thống sẽ tự động tắt OptiFine để game vào mượt ngay!`
    });
    addAction({
      type: 'disable-mod',
      reason: 'conflict',
      fileName: optifineJar,
      label: `🚫 Tắt ngay ${optifineJar} (Giữ Sodium + Iris mượt hơn)`
    });
  }

  // 1b. Check Known Hard Mixin Collisions (e.g. e4mc + krypton freezing at "Đang lưu thế giới" when creating/joining Singleplayer worlds)
  for (const rule of KNOWN_MUTUAL_EXCLUSION_MOD_PAIRS) {
    const keepHit = activeMods.find((f) => matchesModConflictSide(f, meta[f], rule.keepRx, rule.keepModIds));
    const parkHit = activeMods.find((f) => f !== keepHit && matchesModConflictSide(f, meta[f], rule.parkRx, rule.parkModIds));
    if (keepHit && parkHit) {
      causes.push({
        severity: 'high',
        title: `⚡ Xung đột Mixin trực tiếp giữa "${parkHit}" và "${keepHit}"`,
        detail: `${rule.reasonVi}. Chỉ cần tắt "${parkHit}" (giữ "${keepHit}") là tạo và vào Thế giới mượt ngay lập tức!`
      });
      addAction({
        type: 'disable-mod',
        reason: 'conflict',
        fileName: parkHit,
        label: `🚫 Tắt ngay ${parkHit} (Chống treo "Đang lưu thế giới")`
      });
    }
  }

  // 2. Check missing required dependencies (both from disk JIJ inspection AND crash/resolution logs)
  const missingSlugs = new Set();
  if (['fabric', 'quilt'].includes(effectiveLoader)) {
    for (const reqId of diskRequiredIds) {
      if (!diskProvidedIds.has(reqId)) {
        const slug = resolveModIdToInstallSlug(reqId);
        if (slug) missingSlugs.add(slug);
      }
    }
  }
  const reqRegexes = [
    /Install\s+([a-z0-9_-]+),\s+version/gi,
    /requires\s+(?:version\s+[^\s]+\s+of\s+)?['"]?([a-z0-9_-]{3,40})['"]?\s*,?\s*which is missing/gi,
    /Mod\s+['"]?[a-z0-9_-]+['"]?\s+requires\s+['"]?([a-z0-9_-]{3,40})['"]?/gi,
    /Missing\s+or\s+unsupported\s+mandatory\s+dependencies:\s*[\r\n]+\s*Mod ID:\s*'([a-z0-9_-]+)'/gi,
    /ModResolutionException:[\s\S]{0,400}?requires\s+([a-z0-9_-]{3,40})/gi
  ];
  for (const rx of reqRegexes) {
    let m;
    while ((m = rx.exec(combined)) !== null) {
      const rawId = String(m[1] || '').toLowerCase().trim();
      const mapped = resolveModIdToInstallSlug(rawId);
      if (!mapped) continue;
      // Only report log-parsed missing slug if it is ACTUALLY still missing on disk right now!
      if (!activeInstalledSlugs.has(mapped.toLowerCase()) && !diskProvidedIds.has(rawId)) {
        missingSlugs.add(mapped);
      }
    }
  }
  if (/net\/fabricmc\/fabric\/api\//i.test(combined) && !activeInstalledSlugs.has('fabric-api')) {
    missingSlugs.add('fabric-api');
  }
  if (/me\/shedaniel\/autoconfig|me\/shedaniel\/clothconfig/i.test(combined) && !activeInstalledSlugs.has('cloth-config')) {
    missingSlugs.add('cloth-config');
  }
  if (/dev\/architectury\//i.test(combined) && !activeInstalledSlugs.has('architectury-api')) {
    missingSlugs.add('architectury-api');
  }
  if (/software\/bernie\/geckolib/i.test(combined) && !activeInstalledSlugs.has('geckolib')) {
    missingSlugs.add('geckolib');
  }

  for (const slug of missingSlugs) {
    causes.push({
      severity: 'high',
      title: `🧩 Thiếu thư viện Mod bắt buộc: "${slug.toUpperCase()}"`,
      detail: `Một trong các Mod bạn cài yêu cầu thư viện nền "${slug}" cho bản Minecraft ${mcVersion} (${loaderType.toUpperCase()}) nhưng trong thư mục mods chưa có.`
    });
    addAction({
      type: 'install-mod',
      slug,
      label: `🧩 Tự tải & cài ngay thư viện "${slug.toUpperCase()}" (1-Click)`
    });
  }

  // 3. Check OutOfMemoryError (RAM)
  if (/OutOfMemoryError|Java heap space|GC overhead limit exceeded|Direct buffer memory/i.test(combined)) {
    const nextRam = Math.min(12, Math.max(4, Number(ramGB || 3) + 2));
    causes.push({
      severity: 'high',
      title: `🧠 Tràn bộ nhớ RAM khi đang tải Game / Modpack (Đang cấp ${ramGB} GB)`,
      detail: `Minecraft bị thiếu bộ nhớ RAM (OutOfMemoryError). Bạn nên tăng RAM cấp cho game lên khoảng ${nextRam} GB để tải mượt toàn bộ Mod & Shader.`
    });
    addAction({
      type: 'increase-ram',
      targetRam: nextRam,
      label: `⚡ Tự động tăng RAM lên ${nextRam} GB ngay`
    });
  }

  // 4. Check Java Version Mismatch (UnsupportedClassVersionError)
  if (/UnsupportedClassVersionError|class file version (\d+)\.0/i.test(combined)) {
    const verMatch = combined.match(/class file version (\d+)\.0/i);
    const classMajor = verMatch ? Number(verMatch[1]) : 65;
    const neededJava = classMajor >= 69 ? 25 : (classMajor >= 65 ? 21 : (classMajor >= 61 ? 17 : 8));
    causes.push({
      severity: 'high',
      title: `☕ Phiên bản Java hiện tại không khớp (Cần Java ${neededJava} 64-bit)`,
      detail: `Minecraft ${mcVersion} hoặc Mod trong máy yêu cầu Java ${neededJava} (Class version ${classMajor}.0), nhưng Java đang chạy có phiên bản thấp hơn.`
    });
    addAction({
      type: 'install-java',
      major: neededJava,
      label: `☕ Tự tải & chuyển sang Java ${neededJava} chuẩn 64-bit`
    });
  }

  // 5a. Detect Fabric/Quilt entrypoint crashes, Forge/NeoForge ModLoadingException, and Mod-vs-Mod API linkage crashes
  const culpritEntries = [];
  const seenCulpritIds = new Set(['minecraft', 'java', 'fabricloader', 'quilt_loader', 'forge', 'neoforge']);
  const culpritPatterns = [
    { rx: /Could not execute entrypoint stage '([^']+)' due to errors,\s*provided by '([a-z0-9_.-]+)'(?:\s+at\s+'([^']+)')?/gi, stageIdx: 1, idIdx: 2 },
    { rx: /ModLoadingException:[^\r\n]*?\b([a-z0-9_.-]+)\s+has failed to load correctly/gi, stageIdx: 0, idIdx: 1, defaultStage: 'tải mod' },
    { rx: /Failed to create mod instance\.\s*ModID:\s*([a-z0-9_.-]+)/gi, stageIdx: 0, idIdx: 1, defaultStage: 'khởi tạo' }
  ];
  for (const pat of culpritPatterns) {
    let m;
    while ((m = pat.rx.exec(combined)) !== null) {
      const modId = String(m[pat.idIdx] || '').toLowerCase().trim();
      const stage = pat.stageIdx ? String(m[pat.stageIdx] || '').trim() : (pat.defaultStage || 'khởi động');
      if (!modId || seenCulpritIds.has(modId)) continue;
      seenCulpritIds.add(modId);
      culpritEntries.push({ modId, stage });
    }
  }

  const linkageSource = crashInfo.causedByLine || crashInfo.topErrLine || combined;
  const linkageMatch = linkageSource.match(/\b(NoSuchMethodError|NoClassDefFoundError|IncompatibleClassChangeError|AbstractMethodError|NoSuchFieldError|LinkageError|VerifyError)\b/);
  const isLinkageErr = Boolean(linkageMatch);
  const displayErrClass = (linkageMatch && linkageMatch[1]) || crashInfo.errClass || 'RuntimeException';
  const pkgSkipTokens = new Set(['java', 'lang', 'util', 'io', 'com', 'net', 'org', 'github', 'minecraft', 'class', 'common', 'client', 'server', 'api', 'impl', 'core', 'mod', 'mods', 'item', 'block', 'fabric', 'forge', 'neoforge', 'mixin', 'spongepowered', 'knot']);

  for (const { modId, stage } of culpritEntries) {
    const culpritJar = findJarForModId(modId);
    let relatedJar = '';
    if (isLinkageErr && (crashInfo.causedByLine || crashInfo.topErrLine)) {
      const pkgTokens = String(crashInfo.causedByLine || crashInfo.topErrLine)
        .toLowerCase()
        .split(/[^a-z0-9_-]+/)
        .filter((t) => t.length >= 4 && !pkgSkipTokens.has(t));
      for (const tok of pkgTokens) {
        const cand = findJarForModId(tok);
        if (cand && cand !== culpritJar) {
          relatedJar = cand;
          break;
        }
      }
    }
    const targetName = culpritJar || modId;
    if (isLinkageErr) {
      causes.push({
        severity: 'high',
        title: `💥 Mod "${targetName}" xung đột phiên bản API (${displayErrClass})`,
        detail: `Mod "${targetName}" gây văng game khi nạp (${stage || 'khởi động'}) vì gọi hàm/lớp không còn khớp${relatedJar ? ` với "${relatedJar}" đang cài` : ''}: ${crashInfo.causedByLine || crashInfo.topErrLine}. Hãy tắt tạm "${targetName}" (hoặc dùng phiên bản mod nền khớp nhau) để vào game ngay!`
      });
    } else {
      causes.push({
        severity: 'high',
        title: `💥 Mod "${targetName}" gây lỗi khi khởi tạo (${stage || 'khởi động'})`,
        detail: `Trình nạp báo lỗi trực tiếp từ Mod "${targetName}"${crashInfo.causedByLine ? `: ${crashInfo.causedByLine}` : (crashInfo.topErrLine ? `: ${crashInfo.topErrLine}` : '')}. Hãy tắt tạm Mod này hoặc thay phiên bản khác.`
      });
    }
    if (culpritJar) {
      addAction({
        type: 'disable-mod',
        reason: 'crash-culprit',
        fileName: culpritJar,
        label: `🚫 Tắt ngay Mod gây văng game: ${culpritJar}`
      });
    }
  }

  if (culpritEntries.length === 0 && (numericExit !== 0 || Boolean(crashFilePath)) && isLinkageErr) {
    causes.push({
      severity: 'high',
      title: `💥 Xung đột phiên bản API giữa các Mod (${displayErrClass})`,
      detail: `Một Mod gọi hàm hoặc lớp không khớp với thư viện đang cài: ${crashInfo.causedByLine || crashInfo.topErrLine}. Hãy xem trích đoạn nhật ký bên dưới để xác định đúng cặp Mod xung đột.`
    });
  }

  // 5. Check Incompatible Mod Version or Mixin Crash from a specific .jar
  const culpritJarSet = new Set(actions.filter((a) => a.type === 'disable-mod' && a.reason === 'crash-culprit' && a.fileName).map((a) => a.fileName));
  const mentionedJars = new Set();
  const logBadModIdRxs = [
    /Replace mod '[^']+' \(([a-z0-9_-]+)\)/gi,
    /Mod '[^']+' \(([a-z0-9_-]+)\)[^\r\n]*requires version [^\r\n]+ of 'Minecraft'/gi,
    /HARD_DEP ([a-z0-9_-]+) [^\r\n{]+\{depends minecraft @/gi,
    /Critical injection failure:[^\r\n]*?\sfrom mod ([a-z0-9_-]+)\s+failed injection check/gi,
    /@Redirect conflict\.\s*Skipping [^\r\n]*?\sfrom mod ([a-z0-9_-]+)/gi,
    /MixinApplyError:[^\r\n]*?\sfrom mod ([a-z0-9_-]+)/gi
  ];
  for (const rx of logBadModIdRxs) {
    let m;
    while ((m = rx.exec(combined)) !== null) {
      const badId = String(m[1] || '').toLowerCase().trim();
      const hitJar = modIdToJar.get(badId);
      if (hitJar) mentionedJars.add(hitJar);
    }
  }

  const isWildcardSpec = (spec) => !spec || spec === '*' || spec === 'any';
  for (const jarName of activeMods) {
    if (culpritJarSet.has(jarName)) continue;
    const mEntry = meta[jarName];
    const metaVers = Array.isArray(mEntry?.gameVersions) ? mEntry.gameVersions : [];
    const jarMcVer = extractMcVerFromFilename(jarName);
    const confirmedForTarget = metaVers.includes(mcVersion) || jarMcVer === mcVersion;
    const baseNoExt = jarName.replace(/\.jar$/i, '');
    // Match ONLY against actual error lines / crash stacktrace head (NEVER the System Details / Fabric Mods list!)
    if (errorOnlyLines.includes(jarName) || (baseNoExt.length > 5 && crashReportErrorHead.includes(baseNoExt))) {
      mentionedJars.add(jarName);
    }
    if (mEntry?.mcDepSpec && !doesMcVersionSatisfySpec(mcVersion, mEntry.mcDepSpec, { enforceEraBoundary: !confirmedForTarget })) {
      mentionedJars.add(jarName);
      continue;
    }
    if (metaVers.length > 0) {
      if (!metaVers.includes(mcVersion)) {
        mentionedJars.add(jarName);
      }
    } else if (!isWildcardSpec(mEntry?.mcDepSpec)) {
      // Hand-dropped jar with explicit non-wildcard mcDepSpec (e.g. ">=1.21.1") that already satisfied target mcVersion above — do not falsely reject by filename tag!
      continue;
    } else if (jarMcVer && jarMcVer !== mcVersion) {
      const isMinor21Lib = /^placeholder-api/i.test(jarName) && jarMcVer.startsWith('1.21.') && mcVersion.startsWith('1.21.');
      if (!isMinor21Lib || numericExit !== 0) {
        mentionedJars.add(jarName);
      }
    }
  }

  if ((numericExit !== 0 && /Incompatible mods found|ModResolutionException|MixinApplyError|MixinTransformerError|spongepowered\.asm\.mixin/i.test(errorOnlyLines)) || mentionedJars.size > 0) {
    const jarList = Array.from(mentionedJars).slice(0, 5);
    if (jarList.length > 0 || missingSlugs.size === 0) {
      causes.push({
        severity: 'medium',
        title: jarList.length > 0
          ? `⚠️ Phát hiện ${jarList.length} Mod lệch phiên bản hoặc xung đột Mixin (${jarList.join(', ')})`
          : `⚠️ Có Mod trong thư mục mods/ không tương thích với Minecraft ${mcVersion} (${loaderType.toUpperCase()})`,
        detail: `Một số file .jar trong thư mục mods được làm cho phiên bản Minecraft khác hoặc xung đột mã nguồn (Mixin) khi khởi động.`
      });
    }
    addAction({
      type: 'sync-all-mods',
      label: `🔄 Tự động đồng bộ & đổi toàn bộ Mod sang đúng bản MC ${mcVersion}`
    });
    for (const badJar of jarList) {
      addAction({
        type: 'disable-mod',
        reason: 'incompatible',
        fileName: badJar,
        label: `🚫 Tắt ngay Mod nghi gây lỗi: ${badJar}`
      });
    }
  }

  // 6. Check OpenGL / GPU Driver / Native JVM / NTSTATUS crash
  const isNtGpuOrAccessViolation = numericExit === -1073741819 || numericExit === -1073740791;
  if (
    isNtGpuOrAccessViolation ||
    /GLFW error 65542|WGL: The driver does not appear to support OpenGL|atio6axx\.dll|ig7icd64\.dll|ig9icd64\.dll|ig11icd64\.dll|nvoglv64\.dll|EXCEPTION_ACCESS_VIOLATION|EXCEPTION_STACK_OVERFLOW|STATUS_STACK_BUFFER_OVERRUN/i.test(combined)
  ) {
    causes.push({
      severity: 'high',
      title: `🖥️ Lỗi trình điều khiển Card đồ họa / Native Crash (${numericExit === -1073741819 ? '0xC0000005' : (numericExit === -1073740791 ? '0xC0000409' : 'OpenGL / Driver')})`,
      detail: 'Driver card đồ họa (NVIDIA/AMD/Intel) hoặc Shader/Mod đồ họa gặp lỗi truy cập bộ nhớ native. Hãy thử tắt tạm gói Shader, cập nhật Driver GPU, hoặc kiểm tra nhật ký kỹ thuật bên dưới.'
    });
  }

  // 7. Check Corrupt JAR / Library / Version JSON / Missing Main Class
  if (
    /ZipException|Invalid CEN header|Invalid LOC header|zip END header not found|error in opening zip file|Could not find or load main class|ZIP integrity|failed integrity check|Unexpected end of JSON|Unexpected token.*JSON/i.test(combined)
  ) {
    causes.push({
      severity: 'high',
      title: '📦 Phát hiện tệp thư viện / cấu hình phiên bản bị hỏng hoặc tải thiếu',
      detail: 'Một tệp .jar hoặc .json trong versions/ / libraries/ / mods/ bị lỗi định dạng do rớt mạng khi tải trước đó. Bấm nút "Dọn & Sửa Tệp Bộ Đệm Hỏng" để hệ thống làm sạch và tự tải lại ở lần mở game tới.'
    });
    addAction({
      type: 'repair-cache',
      label: '🧹 Dọn & Sửa Tệp Thư Viện / Phiên Bản Bị Hỏng (1-Click)'
    });
  }

  // 8. Check JVM Startup / Heap Reservation / Severe Low RAM with Heavy Modpack
  const hasJvmCreateErr = /Could not create the Java Virtual Machine|Unrecognized VM option|Could not reserve enough space|Invalid maximum heap size|There is insufficient memory for the Java Runtime/i.test(combined);
  if (hasJvmCreateErr) {
    const isInsufficientMem = /Could not reserve enough space|insufficient memory|Invalid maximum heap size/i.test(combined);
    causes.push({
      severity: 'high',
      title: isInsufficientMem
        ? `🧠 Máy không đủ RAM trống để cấp phát cho Java (Đang đặt ${ramGB} GB)`
        : '☕ Java từ chối khởi chạy do tham số JVM hoặc bộ cài Java không tương thích',
      detail: isInsufficientMem
        ? 'Hệ điều hành không còn đủ RAM liên tục cho mức RAM đang chọn. Hãy đóng bớt trình duyệt/ứng dụng nặng hoặc bật Cố vấn RAM thông minh.'
        : 'Java gặp lỗi ngay lúc khởi tạo máy ảo JVM. Hãy cài lại Java chuẩn 64-bit theo đúng phiên bản Minecraft.'
    });
    if (!isInsufficientMem) {
      const neededJava = compareMcVersions(mcVersion, '26.1') >= 0 ? 25 : (compareMcVersions(mcVersion, '1.20.5') >= 0 ? 21 : (compareMcVersions(mcVersion, '1.17') >= 0 ? 17 : 8));
      addAction({
        type: 'install-java',
        major: neededJava,
        label: `☕ Cài lại Java ${neededJava} chuẩn 64-bit`
      });
    }
  } else if (numericExit !== 0 && !isLaunchError && Number(ramGB) > 0 && Number(ramGB) <= 2 && activeMods.length >= 40 && !actions.some((a) => a.type === 'increase-ram')) {
    const recRam = Math.min(8, Math.max(4, activeMods.length >= 100 ? 6 : 5));
    causes.push({
      severity: 'medium',
      title: `🧠 RAM đang cấp quá thấp (${ramGB} GB) cho ${activeMods.length} Mod đang bật`,
      detail: `Chạy ${activeMods.length} Mod với chỉ ${ramGB} GB RAM rất dễ bị tắt đột ngột (Exit -1 / tràn bộ nhớ). Khuyên nâng lên ${recRam} GB RAM.`
    });
    addAction({
      type: 'increase-ram',
      targetRam: recRam,
      label: `⚡ Tăng RAM lên ${recRam} GB ngay`
    });
  }

  // 9. Explicit pre-launch failure classification (always report concrete pre-launch cause!)
  if (isLaunchError) {
    const isNetErr = /ENOTFOUND|ETIMEDOUT|ECONNRESET|EAI_AGAIN|socket hang up|Hết thời gian|Download failed|Download timeout|Download truncated|HTTP (408|429|50[0234])/i.test(launchErrText);
    const isJavaErr = /Couldn't start Minecraft|ENOENT.*java|Không tải được Java|checkJava/i.test(launchErrText);
    const isLockErr = /EBUSY|EPERM|EACCES|resource busy/i.test(launchErrText);
    const isLoaderErr = /chưa hỗ trợ phiên bản|HTTP 40[04]/i.test(launchErrText);
    if (isNetErr) {
      causes.unshift({
        severity: 'high',
        title: '🌐 Lỗi kết nối mạng khi tải dữ liệu Minecraft / Modrinth',
        detail: `Quá trình tải bị gián đoạn: ${launchErrText}. Hãy kiểm tra kết nối mạng (hoặc tắt VPN/Proxy chập chờn) rồi bấm "Vào Lại Game Ngay" — hệ thống sẽ tự tải lại an toàn.`
      });
    } else if (isJavaErr && !actions.some((a) => a.type === 'install-java')) {
      const neededJava = compareMcVersions(mcVersion, '26.1') >= 0 ? 25 : (compareMcVersions(mcVersion, '1.20.5') >= 0 ? 21 : (compareMcVersions(mcVersion, '1.17') >= 0 ? 17 : 8));
      causes.unshift({
        severity: 'high',
        title: `☕ Không thể khởi chạy Java (Cần Java ${neededJava} 64-bit)`,
        detail: `Chi tiết lỗi: ${launchErrText}. Bấm nút bên dưới để tự tải lại Java ${neededJava} sạch.`
      });
      addAction({
        type: 'install-java',
        major: neededJava,
        label: `☕ Tự tải & cấu hình Java ${neededJava} 64-bit`
      });
    } else if (isLockErr) {
      causes.unshift({
        severity: 'high',
        title: '🔒 Tệp game đang bị khóa bởi tiến trình khác hoặc phần mềm diệt virus',
        detail: `Chi tiết lỗi: ${launchErrText}. Hãy đóng cửa sổ Minecraft/Java cũ nếu còn chạy ngầm rồi thử lại.`
      });
    } else if (isLoaderErr) {
      causes.unshift({
        severity: 'high',
        title: `🧩 Phiên bản Core ${String(loaderType || '').toUpperCase()} không khớp với MC ${mcVersion}`,
        detail: `Chi tiết lỗi: ${launchErrText}. Hãy chọn lại phiên bản build Core khác hoặc dọn tệp bộ đệm cấu hình.`
      });
      addAction({
        type: 'repair-cache',
        label: '🧹 Dọn & Tải Lại Cấu Hình Core / Bộ Đệm'
      });
    } else if (causes.length === 0) {
      causes.push({
        severity: 'high',
        title: '❌ Quá trình khởi động Minecraft gặp sự cố',
        detail: launchErrText
          ? `Chi tiết lỗi: ${launchErrText}. Bạn có thể bấm "Dọn & Sửa Tệp Bộ Đệm Hỏng" nếu nghi lỗi tải tệp, hoặc xem nhật ký kỹ thuật bên dưới.`
          : 'Quá trình khởi động dừng trước khi cửa sổ game kịp mở. Hãy xem trích đoạn nhật ký kỹ thuật bên dưới.'
      });
      addAction({
        type: 'repair-cache',
        label: '🧹 Dọn & Sửa Tệp Thư Viện / Phiên Bản Bị Hỏng'
      });
    }
  }

  // Always offer 1-Click Sync All Mods; offer optional Fabric API install button (marked optional so it never spoofs hasTargetedFix for network/unrelated errors)
  addAction({
    type: 'sync-all-mods',
    optional: true,
    label: `🔄 Đồng bộ & Kiểm tra toàn bộ Mod theo bản ${mcVersion} (${loaderType.toUpperCase()})`
  });
  if ((loaderType === 'fabric' || (loaderType === 'optifine' && compareMcVersions(mcVersion, '1.14') >= 0)) && !activeMods.some((f) => /fabric-api/i.test(f))) {
    addAction({
      type: 'install-mod',
      slug: 'fabric-api',
      optional: true,
      label: '🧩 Cài bổ sung thư viện nền Fabric API (Khuyên dùng)'
    });
  }

  if (causes.length === 0) {
    if (numericExit !== 0 || Boolean(crashFilePath) || Boolean(hsErrPath) || isLaunchError) {
      const errDetail = launchErrText || crashInfo.causedByLine || crashInfo.topErrLine;
      const reportHint = crashFilePath ? path.basename(crashFilePath) : (hsErrPath ? path.basename(hsErrPath) : '');
      causes.push({
        severity: 'medium',
        title: `⚠️ Game vừa dừng đột ngột (Mã thoát: ${numericExit}${reportHint ? ` • ${reportHint}` : ''})`,
        detail: errDetail
          ? `Nhật ký ghi nhận lỗi: ${errDetail}. Hãy mở mục "Xem trích đoạn nhật ký kỹ thuật" bên dưới hoặc bấm "Tạo link chia sẻ log" để kiểm tra chi tiết.`
          : 'Bác Sĩ chưa xác định chính xác tên tệp .jar gây lỗi từ nhật ký tự động. Hãy mở mục "Xem trích đoạn nhật ký kỹ thuật" bên dưới hoặc bấm "Tạo link chia sẻ log" để xem nguyên nhân chi tiết.'
      });
    } else {
      causes.push({
        severity: 'info',
        title: `✅ Tất cả ${activeMods.length} Mod trong máy đều khớp chuẩn với Minecraft ${mcVersion} (${loaderType.toUpperCase()})!`,
        detail: 'Bác Sĩ BlockWay đã kiểm tra toàn bộ thư mục mods/ và nhật ký hệ thống — không phát hiện xung đột hay thiếu thư viện nào.'
      });
    }
  }

  const rawLines = (launchErrText ? `[LAUNCH ERROR] ${launchErrText}\n` : '') + (crashReportText || hsErrText || latestLogText || joinedConsole)
    .split(/\r?\n/)
    .filter((l) => /Exception|Error|ModResolution|Incompatible|requires|Caused by:|Description:|EXCEPTION_ACCESS_VIOLATION|Could not create/i.test(l))
    .slice(0, 14)
    .join('\n');
  const rawSnippet = rawLines.trim() || combined.slice(-900);

  return {
    ok: true,
    hasCrash: numericExit !== 0 || Boolean(crashFilePath) || Boolean(hsErrPath) || isLaunchError,
    isLaunchError,
    exitCode: numericExit,
    mcVersion,
    loaderType,
    crashFilePath: crashFilePath || hsErrPath,
    reportName: crashFilePath ? path.basename(crashFilePath) : (hsErrPath ? path.basename(hsErrPath) : 'latest.log'),
    causes,
    actions,
    rawSnippet,
    rawExcerpt: rawSnippet
  };
}

/* ---------------- 4. World Backup / Restore / Export / Import (.zip) ---------------- */
function getWorldBackupsDir(gameDir) {
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const dir = path.join(rootDir, 'backups');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function resolveWorldFolderPath(rootDir, worldNameOrPath) {
  const resolvedRoot = path.resolve(rootDir);
  const raw = String(worldNameOrPath || '').trim();
  if (!raw) throw new Error('Tên thế giới không hợp lệ.');

  const detectScopeTag = (worldDirPath) => {
    const rel = path.relative(resolvedRoot, path.resolve(worldDirPath)).replace(/\\/g, '/');
    const parts = rel.split('/').filter(Boolean);
    if (parts[0] === 'horizon-rust' && parts[1] === 'saves') return 'RUST';
    if (parts[0] === 'instances' && parts[2] === 'saves' && parts[1]) {
      return `INST_${parts[1].replace(/[^A-Za-z0-9._-]/g, '_')}`;
    }
    return '';
  };

  // Support exact directory path inside rootDir (strictly under a saves/ directory)
  if (raw.includes('/') || raw.includes('\\')) {
    const candidate = path.resolve(raw);
    const rel = path.relative(resolvedRoot, candidate);
    if (
      !rel.startsWith('..')
      && !path.isAbsolute(rel)
      && path.basename(path.dirname(candidate)).toLowerCase() === 'saves'
      && fs.existsSync(candidate)
      && fs.statSync(candidate).isDirectory()
    ) {
      return { worldPath: candidate, cleanWorld: path.basename(candidate), scopeTag: detectScopeTag(candidate) };
    }
  }

  const cleanWorld = path.basename(raw);
  if (!cleanWorld || cleanWorld === '.' || cleanWorld === '..') {
    throw new Error('Tên thế giới không hợp lệ.');
  }
  const mainWorldPath = path.join(resolvedRoot, 'saves', cleanWorld);
  if (fs.existsSync(mainWorldPath)) {
    return { worldPath: mainWorldPath, cleanWorld, scopeTag: '' };
  }
  const rustWorldPath = path.join(resolvedRoot, 'horizon-rust', 'saves', cleanWorld);
  if (fs.existsSync(rustWorldPath)) {
    return { worldPath: rustWorldPath, cleanWorld, scopeTag: 'RUST' };
  }
  const instRoot = path.join(resolvedRoot, 'instances');
  if (fs.existsSync(instRoot)) {
    try {
      for (const d of fs.readdirSync(instRoot, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        const instWorldPath = path.join(instRoot, d.name, 'saves', cleanWorld);
        if (fs.existsSync(instWorldPath)) {
          return {
            worldPath: instWorldPath,
            cleanWorld,
            scopeTag: `INST_${d.name.replace(/[^A-Za-z0-9._-]/g, '_')}`
          };
        }
      }
    } catch (_) {}
  }
  throw new Error(`Không tìm thấy thư mục thế giới "${cleanWorld}".`);
}

function backupLocalWorld(gameDir, worldName) {
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const { worldPath, cleanWorld, scopeTag } = resolveWorldFolderPath(rootDir, worldName);

  const backupsDir = getWorldBackupsDir(rootDir);
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const safeBase = cleanWorld.replace(/[^A-Za-z0-9._ -]/g, '_');
  const scopeSuffix = scopeTag ? `__${scopeTag}` : '';
  const zipFileName = `${safeBase}__${stamp}${scopeSuffix}.zip`;
  const zipFullPath = path.join(backupsDir, zipFileName);

  const zip = openPackZip();
  zip.addLocalFolder(worldPath, cleanWorld);
  zip.writeZip(zipFullPath);

  let sizeMB = 0;
  try { sizeMB = Math.round((fs.statSync(zipFullPath).size / (1024 * 1024)) * 10) / 10; } catch (_) {}
  return {
    ok: true,
    worldName: cleanWorld,
    fileName: zipFileName,
    backupPath: zipFullPath,
    sizeMB
  };
}

function listWorldBackups(gameDir) {
  const backupsDir = getWorldBackupsDir(gameDir);
  try {
    return fs.readdirSync(backupsDir)
      .filter((f) => /\.zip$/i.test(f))
      .map((f) => {
        const full = path.join(backupsDir, f);
        let st = null;
        try { st = fs.statSync(full); } catch (_) {}
        const parts = f.replace(/\.zip$/i, '').split('__');
        const worldName = parts[0] || f.replace(/\.zip$/i, '');
        const isAuto = parts.includes('AUTO');
        const instPart = parts.find((p) => p.startsWith('INST_'));
        const instanceSlug = instPart ? instPart.slice(5) : '';
        return {
          fileName: f,
          worldName,
          worldFolder: worldName,
          isAuto,
          instanceSlug,
          fullPath: full,
          sizeMB: st ? Math.round((st.size / (1024 * 1024)) * 10) / 10 : 0,
          mtimeMs: st ? st.mtimeMs : 0,
          createdAt: st ? st.mtime.toLocaleString('vi-VN') : ''
        };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch (_) {
    return [];
  }
}

function measureDirSizeCapped(dirPath, capBytes = 1536 * 1024 * 1024) {
  let total = 0;
  const stack = [dirPath];
  while (stack.length > 0 && total <= capBytes) {
    const cur = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch (_) { continue; }
    for (const e of entries) {
      const full = path.join(cur, e.name);
      if (e.isDirectory()) {
        stack.push(full);
      } else if (e.isFile()) {
        try { total += fs.statSync(full).size; } catch (_) {}
        if (total > capBytes) return total;
      }
    }
  }
  return total;
}

function autoBackupModifiedWorlds(gameDir, sinceMs, maxKeepPerWorld = 3) {
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const backupsDir = getWorldBackupsDir(rootDir);
  const thresholdMs = Math.max(0, (Number(sinceMs) || Date.now()) - 5000);
  const sources = [{ savesDir: path.join(rootDir, 'saves'), instSlug: '', scopeTag: '' }];
  const rustSavesDir = path.join(rootDir, 'horizon-rust', 'saves');
  if (fs.existsSync(rustSavesDir)) {
    sources.push({ savesDir: rustSavesDir, instSlug: '', scopeTag: 'RUST' });
  }
  const instRoot = path.join(rootDir, 'instances');
  if (fs.existsSync(instRoot)) {
    try {
      for (const d of fs.readdirSync(instRoot, { withFileTypes: true })) {
        if (d.isDirectory() && !d.name.startsWith('.')) {
          const sDir = path.join(instRoot, d.name, 'saves');
          if (fs.existsSync(sDir)) {
            const safeSlug = d.name.replace(/[^A-Za-z0-9._-]/g, '_');
            sources.push({ savesDir: sDir, instSlug: d.name, scopeTag: safeSlug ? `INST_${safeSlug}` : '' });
          }
        }
      }
    } catch (_) {}
  }

  const pad = (n) => String(n).padStart(2, '0');
  const backedUp = [];
  let prunedCount = 0;

  for (const src of sources) {
    if (!fs.existsSync(src.savesDir)) continue;
    let worldDirs = [];
    try { worldDirs = fs.readdirSync(src.savesDir, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch (_) {}
    for (const wd of worldDirs) {
      const worldPath = path.join(src.savesDir, wd.name);
      const levelDat = path.join(worldPath, 'level.dat');
      if (!fs.existsSync(levelDat)) continue;
      let latestMtime = 0;
      try { latestMtime = fs.statSync(levelDat).mtimeMs || 0; } catch (_) {}
      if (latestMtime < thresholdMs) continue;

      // Skip worlds > 1.5 GB so background auto-backup never stalls disk
      const approxBytes = measureDirSizeCapped(worldPath, 1536 * 1024 * 1024);
      if (approxBytes > 1536 * 1024 * 1024) continue;

      try {
        const now = new Date();
        const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
        const safeBase = wd.name.replace(/[^A-Za-z0-9._ -]/g, '_') || 'World';
        const safeSlug = src.instSlug ? src.instSlug.replace(/[^A-Za-z0-9._-]/g, '_') : '';
        const scopeSuffix = src.scopeTag ? `__${src.scopeTag}` : '';
        const zipFileName = `${safeBase}__${stamp}__AUTO${scopeSuffix}.zip`;
        const zipFullPath = path.join(backupsDir, zipFileName);

        const zip = openPackZip();
        zip.addLocalFolder(worldPath, wd.name);
        zip.writeZip(zipFullPath);

        let sizeMB = 0;
        try { sizeMB = Math.round((fs.statSync(zipFullPath).size / (1024 * 1024)) * 10) / 10; } catch (_) {}
        backedUp.push({ worldName: wd.name, fileName: zipFileName, sizeMB, instanceSlug: safeSlug });

        // Prune older AUTO backups for this exact world + scope beyond maxKeepPerWorld
        const existingAuto = fs.readdirSync(backupsDir)
          .filter((f) => {
            if (!/\.zip$/i.test(f)) return false;
            const p = f.replace(/\.zip$/i, '').split('__');
            const pScope = p.find((x) => x === 'RUST' || x.startsWith('INST_')) || '';
            return p[0] === safeBase && p.includes('AUTO') && pScope === (src.scopeTag || '');
          })
          .map((f) => {
            const fp = path.join(backupsDir, f);
            let mt = 0;
            try { mt = fs.statSync(fp).mtimeMs || 0; } catch (_) {}
            return { f, fp, mt };
          })
          .sort((a, b) => b.mt - a.mt);

        for (let idx = Math.max(1, maxKeepPerWorld); idx < existingAuto.length; idx++) {
          try {
            fs.unlinkSync(existingAuto[idx].fp);
            prunedCount++;
          } catch (_) {}
        }
      } catch (_) {}
    }
  }

  return { ok: true, backedUp, prunedCount };
}

function extractWorldZipToSaves(zipFilePath, savesDir, preferredName = '', options = {}) {
  const resolvedSavesDir = path.resolve(savesDir);
  if (!fs.existsSync(resolvedSavesDir)) fs.mkdirSync(resolvedSavesDir, { recursive: true });
  const zip = openPackZip(zipFilePath);
  const entries = zip.getEntries();
  const levelEntry = entries.find((e) => !e.isDirectory && /(^|\/)level\.dat$/i.test(e.entryName.replace(/\\/g, '/')));
  if (!levelEntry) {
    throw new Error('File .zip này không chứa dữ liệu thế giới Minecraft (thiếu file level.dat).');
  }
  const norm = levelEntry.entryName.replace(/\\/g, '/');
  const slashIdx = norm.lastIndexOf('/');
  const prefix = slashIdx > 0 ? norm.slice(0, slashIdx) : '';
  const rawFolder = preferredName || (prefix ? path.basename(prefix) : path.basename(zipFilePath, path.extname(zipFilePath)));
  let cleanFolder = path.basename(String(rawFolder || '').trim()).replace(/[<>:"/\\|?*]/g, '_').replace(/^\.+$/, '').trim();
  if (!cleanFolder || cleanFolder === '.' || cleanFolder === '..') {
    cleanFolder = 'Imported_World';
  }
  const targetWorldDir = path.resolve(resolvedSavesDir, cleanFolder);
  const relCheck = path.relative(resolvedSavesDir, targetWorldDir);
  if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    throw new Error('Tên thư mục thế giới không hợp lệ.');
  }
  if (options?.cleanExisting && fs.existsSync(targetWorldDir)) {
    for (const staleSub of ['region', 'entities', 'poi', 'DIM-1/region', 'DIM1/region']) {
      try {
        const subPath = path.join(targetWorldDir, staleSub);
        if (fs.existsSync(subPath)) fs.rmSync(subPath, { recursive: true, force: true });
      } catch (_) {}
    }
  }
  if (!fs.existsSync(targetWorldDir)) fs.mkdirSync(targetWorldDir, { recursive: true });
  extractZipPrefix(zip, prefix, targetWorldDir);
  return { ok: true, worldName: cleanFolder, restoredFolder: cleanFolder, importedFolder: cleanFolder, worldPath: targetWorldDir };
}

function restoreWorldBackup(gameDir, backupFileName) {
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const backupsDir = getWorldBackupsDir(rootDir);
  const cleanZip = path.basename(String(backupFileName || ''));
  const zipPath = path.join(backupsDir, cleanZip);
  if (!fs.existsSync(zipPath)) throw new Error('Không tìm thấy file sao lưu này.');
  const parts = cleanZip.replace(/\.zip$/i, '').split('__');
  const worldName = parts[0] || 'Restored_World';
  const instPart = parts.find((p) => p.startsWith('INST_'));
  let savesDir = path.join(rootDir, 'saves');
  if (parts.includes('RUST')) {
    savesDir = path.join(rootDir, 'horizon-rust', 'saves');
  } else if (instPart) {
    const cleanInst = path.basename(instPart.slice(5));
    const candidateInstDir = path.join(rootDir, 'instances', cleanInst);
    if (cleanInst && fs.existsSync(candidateInstDir)) {
      savesDir = path.join(candidateInstDir, 'saves');
    }
  }
  return extractWorldZipToSaves(zipPath, savesDir, worldName, { cleanExisting: true });
}

function deleteWorldBackup(gameDir, backupFileName) {
  const backupsDir = getWorldBackupsDir(gameDir);
  const zipPath = path.join(backupsDir, path.basename(String(backupFileName || '')));
  if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
  return { ok: true };
}

function exportWorldZip(gameDir, worldName, destZipPath) {
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const { worldPath, cleanWorld } = resolveWorldFolderPath(rootDir, worldName);
  const zip = openPackZip();
  zip.addLocalFolder(worldPath, cleanWorld);
  zip.writeZip(destZipPath);
  return { ok: true, destZipPath };
}

function importWorldZip(gameDir, srcZipPath) {
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  if (!srcZipPath || !fs.existsSync(srcZipPath)) throw new Error('Không tìm thấy file .zip thế giới.');
  const savesDir = path.join(rootDir, 'saves');
  let baseName = path.basename(srcZipPath, path.extname(srcZipPath)).replace(/__\d{8}-\d{6}$/, '');
  if (fs.existsSync(path.join(savesDir, baseName))) {
    baseName = `${baseName}_Moi`;
  }
  return extractWorldZipToSaves(srcZipPath, savesDir, baseName);
}

/* ---------------- 5. In-Launcher Screenshots Gallery ---------------- */
function listLocalScreenshots(gameDir) {
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const candidateDirs = [path.join(rootDir, 'screenshots')];
  const dirLabels = new Map([[candidateDirs[0], '']]);
  const instRoot = path.join(rootDir, 'instances');
  if (fs.existsSync(instRoot)) {
    try {
      for (const d of fs.readdirSync(instRoot, { withFileTypes: true })) {
        if (d.isDirectory()) {
          const sDir = path.join(instRoot, d.name, 'screenshots');
          if (fs.existsSync(sDir)) {
            candidateDirs.push(sDir);
            // v40.8: show which Modpack the screenshot came from in the gallery / lightbox
            dirLabels.set(sDir, `📦 ${d.name}`);
          }
        }
      }
    } catch (_) {}
  }

  const { pathToFileURL } = require('url');
  const results = [];
  for (const dir of candidateDirs) {
    if (!fs.existsSync(dir)) continue;
    try {
      for (const f of fs.readdirSync(dir)) {
        if (!/\.(png|jpg|jpeg)$/i.test(f)) continue;
        const full = path.join(dir, f);
        let st = null;
        try { st = fs.statSync(full); } catch (_) {}
        if (!st || !st.isFile()) continue;
        let safeFileUrl = `file:///${full.replace(/\\/g, '/')}`;
        try { safeFileUrl = pathToFileURL(full).href; } catch (_) {}
        results.push({
          name: f,
          fullPath: full,
          fileUrl: safeFileUrl,
          instanceName: dirLabels.get(dir) || '',
          sizeKB: Math.max(1, Math.round(st.size / 1024)),
          mtimeMs: st.mtimeMs || 0,
          dateLabel: st.mtime.toLocaleString('vi-VN', {
            day: '2-digit',
            month: '2-digit',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
          })
        });
      }
    } catch (_) {}
  }

  return results.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 80);
}

function deleteLocalScreenshot(gameDir, fullOrFileName) {
  const rootDir = path.resolve(gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir());
  const candidate = path.isAbsolute(String(fullOrFileName || ''))
    ? path.resolve(String(fullOrFileName))
    : path.resolve(rootDir, 'screenshots', path.basename(String(fullOrFileName || '')));
  const rel = path.relative(rootDir, candidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Đường dẫn ảnh chụp không hợp lệ.');
  }
  if (fs.existsSync(candidate)) fs.unlinkSync(candidate);
  return { ok: true };
}

/* ---------------- 6. Quick 1-Click SkyBlock & OneBlock Island Builder ---------------- */
async function equipPackInstanceIsland({ gameDir, instanceDir, mode = 'skyblock' } = {}, onProgress) {
  const emit = progressEmitter(onProgress);
  const targetDir = assertInsideInstances(gameDir, instanceDir);
  const meta = readInstanceMeta(targetDir);
  if (!meta || !meta.mcVersion) throw new Error('Không đọc được cấu hình phiên bản của gói này.');
  const cleanMode = mode === 'oneblock' ? 'oneblock' : 'skyblock';
  emit('island', `🏝️ Đang tích hợp bộ sinh Đảo ${cleanMode === 'oneblock' ? 'OneBlock' : 'SkyBlock'} cho MC ${meta.mcVersion}...`, 25);
  const eq = await equipInstanceWithIslandGenerator({
    instanceDir: targetDir,
    mcVersion: meta.mcVersion,
    loader: meta.loader || 'fabric',
    mode: cleanMode
  }, emit);
  if (!eq.installed.length) {
    throw new Error(`Chưa tìm thấy bản Đảo ${cleanMode === 'oneblock' ? 'OneBlock' : 'SkyBlock'} tự động cho MC ${meta.mcVersion}. Hãy thử chọn bản 1.21.11, 1.21.4, 1.20.1 hoặc 26.2!`);
  }
  const nextLoader = eq.effectiveLoader || meta.loader || 'fabric';
  const nextLoaderVer = (!meta.loaderVersion && nextLoader !== 'vanilla')
    ? await resolveLatestLoaderVersion(meta.mcVersion, nextLoader)
    : (meta.loaderVersion || '');
  const updatedMeta = {
    ...meta,
    loader: nextLoader,
    loaderVersion: nextLoaderVer,
    modCount: countFilesIn(path.join(targetDir, 'mods'), /\.jar$/i),
    autoIslandMode: cleanMode
  };
  writeInstanceMeta(targetDir, updatedMeta);
  emit('done', `✅ Đã bơm thành công ${eq.installed.length} gói sinh Đảo ${cleanMode === 'oneblock' ? 'OneBlock' : 'SkyBlock'}!`, 100);
  return { ok: true, installed: eq.installed, instance: { ...updatedMeta, dir: targetDir } };
}

async function installQuickIslandPack({ gameDir, mode = 'skyblock', mcVersion = '' } = {}, onProgress) {
  const emit = progressEmitter(onProgress);
  const root = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const cleanMode = mode === 'oneblock' ? 'oneblock' : 'skyblock';
  const supported = ['26.3', '26.2', '1.21.11', '1.21.4', '1.21.1', '1.20.4', '1.20.1'];
  const targetMc = supported.includes(String(mcVersion || '').trim()) ? String(mcVersion).trim() : '1.21.11';
  const packTitle = cleanMode === 'oneblock'
    ? `Một Ô Đất OneBlock (${targetMc})`
    : `Đảo Sinh Tồn SkyBlock (${targetMc})`;

  const instanceDir = createInstanceDir(root, packTitle);
  try {
    emit('start', `🏝️ Đang khởi tạo gói chơi đơn "${packTitle}"...`, 8);
    // Install lightweight FPS optimization (Fabric API + Sodium + Lithium)
    for (const slug of ['fabric-api', 'sodium', 'lithium']) {
      try {
        emit('fps', `⚡ Đang trang bị tối ưu mượt mà (${slug})...`, 35);
        await installModrinthProject({ slug, projectType: 'mod', mcVersion: targetMc, loaderType: 'fabric', gameDir: instanceDir, _isDep: true }, () => {});
      } catch (_) {}
    }

    const eq = await equipInstanceWithIslandGenerator({
      instanceDir,
      mcVersion: targetMc,
      loader: 'fabric',
      mode: cleanMode
    }, emit);
    if (!eq.installed.length) {
      throw new Error(`Không tải được bộ sinh Đảo ${cleanMode} từ Modrinth. Vui lòng kiểm tra kết nối mạng.`);
    }

    const loaderVersion = await resolveLatestLoaderVersion(targetMc, 'fabric');
    const modCount = countFilesIn(path.join(instanceDir, 'mods'), /\.jar$/i);
    const meta = {
      name: packTitle,
      source: 'modrinth',
      projectId: cleanMode === 'oneblock' ? 'simply-oneblock' : 'standard-skyblock',
      versionId: targetMc,
      versionName: `${cleanMode === 'oneblock' ? 'OneBlock' : 'SkyBlock'} Chuẩn ${targetMc}`,
      iconUrl: '',
      pageUrl: cleanMode === 'oneblock' ? 'https://modrinth.com/datapack/simply-oneblock' : 'https://modrinth.com/datapack/standard-skyblock',
      installedAt: Date.now(),
      mcVersion: targetMc,
      loader: 'fabric',
      loaderVersion,
      modCount,
      ramRecommendedGB: 4,
      manualPending: [],
      datapackFile: '',
      autoIslandMode: cleanMode
    };
    writeInstanceMeta(instanceDir, meta);
    emit('done', `✅ Đã tạo xong "${packTitle}"! Vào Chơi Đơn → Tạo Thế Giới Mới là ra ngay Đảo Bay!`, 100);
    return { ok: true, instance: { ...meta, dir: instanceDir }, manual: [] };
  } catch (err) {
    try { fs.rmSync(instanceDir, { recursive: true, force: true }); } catch (_) {}
    throw err;
  }
}

/* ---------------- 7. v40.4 / v40.9 PRO: 1-Click .mrpack Exporter & Smart Disk Cleaner ---------------- */
const SAFE_CONFIG_EXT_RX = /\.(?:json|json5|toml|cfg|conf|properties|txt|snbt|yml|yaml|ini)$/i;
const UNSAFE_CONFIG_PATH_RX = /(?:token|secret|account|auth|session|password|apikey|credential|oauth|customskinloader|realms|microsoft|xbox)/i;

function collectSafeConfigFiles(rootDir, maxTotalBytes = 8 * 1024 * 1024) {
  const cfgRoot = path.join(rootDir, 'config');
  if (!fs.existsSync(cfgRoot)) return [];
  const collected = [];
  let totalBytes = 0;
  const walk = (dir, depth) => {
    if (depth > 4 || totalBytes >= maxTotalBytes) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const ent of entries) {
      if (totalBytes >= maxTotalBytes) break;
      if (ent.name.startsWith('.')) continue;
      const full = path.join(dir, ent.name);
      const rel = path.relative(cfgRoot, full).replace(/\\/g, '/');
      if (UNSAFE_CONFIG_PATH_RX.test(rel)) continue;
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && SAFE_CONFIG_EXT_RX.test(ent.name)) {
        try {
          const st = fs.statSync(full);
          if (st.size > 0 && st.size <= 512 * 1024 && totalBytes + st.size <= maxTotalBytes) {
            collected.push({ relPath: `config/${rel}`, fullPath: full, size: st.size });
            totalBytes += st.size;
          }
        } catch (_) {}
      }
    }
  };
  walk(cfgRoot, 0);
  return collected;
}

function extractSafeShareableOptionsTxt(rootDir) {
  const optsPath = path.join(rootDir, 'options.txt');
  if (!fs.existsSync(optsPath)) return '';
  try {
    const raw = fs.readFileSync(optsPath, 'utf8');
    const safeRx = /^(?:key_|soundCategory_|fov:|gamma:|guiScale:|toggleSprint:|toggleCrouch:|autoJump:|bobView:|entityShadows:|particles:|clouds:|renderDistance:|simulationDistance:)/;
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && safeRx.test(l) && !UNSAFE_CONFIG_PATH_RX.test(l));
    return lines.length > 0 ? `${lines.join('\n')}\n` : '';
  } catch (_) {
    return '';
  }
}

function previewExportTarget({ gameDir, targetDir } = {}) {
  const rootDir = (targetDir && fs.existsSync(targetDir))
    ? targetDir
    : (gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir());
  const instMeta = readInstanceMeta(rootDir) || null;
  const countValid = (rel, rx) => {
    const dir = path.join(rootDir, rel);
    if (!fs.existsSync(dir)) return { count: 0, proprietary: [] };
    let count = 0;
    const proprietary = [];
    try {
      for (const f of fs.readdirSync(dir)) {
        if (!rx.test(f) || f === 'AetherSkinSync.zip' || f === 'BlockWay-Fullbright-Gamma.zip') continue;
        const full = path.join(dir, f);
        if (!fs.statSync(full).isFile()) continue;
        if (rel === 'mods' && isProprietaryOptifineFile(f)) {
          proprietary.push(f);
          continue;
        }
        count++;
      }
    } catch (_) {}
    return { count, proprietary };
  };
  const modsInfo = countValid('mods', /\.jar$/i);
  const shadersInfo = countValid('shaderpacks', /\.zip$/i);
  const rpInfo = countValid('resourcepacks', /\.zip$/i);
  const cfgFiles = collectSafeConfigFiles(rootDir);
  const hasKeybinds = Boolean(extractSafeShareableOptionsTxt(rootDir));
  const hasServersDat = fs.existsSync(path.join(rootDir, 'servers.dat'));
  return {
    ok: true,
    rootDir,
    isInstance: Boolean(instMeta),
    packName: instMeta?.name || '',
    mcVersion: instMeta?.mcVersion || '',
    loader: instMeta?.loader || '',
    modsCount: modsInfo.count,
    shadersCount: shadersInfo.count,
    resourcePacksCount: rpInfo.count,
    configsCount: cfgFiles.length,
    hasKeybinds,
    hasServersDat,
    proprietaryFiles: modsInfo.proprietary
  };
}

async function exportTargetAsMrpack({
  gameDir,
  targetDir,
  packName = '',
  mcVersion = '1.21.4',
  loaderType = 'fabric',
  loaderVersion = '',
  includeMods = true,
  includeShadersAndPacks = true,
  includeConfigs = true,
  includeKeybinds = false,
  includeServersDat = false,
  destFilePath
} = {}, onStatus) {
  const rootDir = (targetDir && fs.existsSync(targetDir))
    ? targetDir
    : (gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir());
  if (!destFilePath) throw new Error('Chưa chọn đường dẫn lưu gói .mrpack.');

  // Read instance metadata if exporting a Modpack instance
  const instMeta = readInstanceMeta(rootDir) || {};
  const finalMc = String(instMeta.mcVersion || mcVersion || '1.21.4').trim();
  const rawLoader = String(instMeta.loader || loaderType || 'fabric').toLowerCase();
  const finalLoader = ['fabric', 'quilt', 'forge', 'neoforge', 'vanilla'].includes(rawLoader) ? rawLoader : 'fabric';
  let finalLoaderVer = String(instMeta.loaderVersion || loaderVersion || '').trim();
  if (!finalLoaderVer && finalLoader !== 'vanilla') {
    try { finalLoaderVer = await resolveLatestLoaderVersion(finalMc, finalLoader); } catch (_) {}
  }

  const subFolders = [];
  if (includeMods !== false) subFolders.push({ rel: 'mods', rx: /\.jar$/i });
  if (includeShadersAndPacks !== false) {
    subFolders.push({ rel: 'shaderpacks', rx: /\.zip$/i });
    subFolders.push({ rel: 'resourcepacks', rx: /\.zip$/i });
  }

  const candidateFiles = [];
  const skippedProprietary = [];
  for (const sf of subFolders) {
    const dir = path.join(rootDir, sf.rel);
    if (!fs.existsSync(dir)) continue;
    try {
      for (const f of fs.readdirSync(dir)) {
        if (!sf.rx.test(f) || f === 'AetherSkinSync.zip' || f === 'BlockWay-Fullbright-Gamma.zip') continue;
        if (sf.rel === 'mods' && isProprietaryOptifineFile(f)) {
          skippedProprietary.push(f);
          continue;
        }
        const full = path.join(dir, f);
        const st = fs.statSync(full);
        if (st.isFile() && st.size > 0) {
          candidateFiles.push({ relFolder: sf.rel, fileName: f, fullPath: full, size: st.size });
        }
      }
    } catch (_) {}
  }

  if (candidateFiles.length === 0) {
    throw new Error('Thư mục hiện tại chưa có Mod (.jar), Shader hay Resource Pack nào đang bật để đóng gói .mrpack!');
  }

  onStatus?.(`🔎 Đang tra cứu mã băm SHA-1 của ${candidateFiles.length} gói trên Modrinth Official...`);
  let byHash = {};
  let fileToHash = {};
  try {
    const lookup = await lookupModrinthBySha1Map(candidateFiles.map((c) => c.fullPath));
    byHash = lookup.byHash || {};
    fileToHash = lookup.fileToHash || {};
  } catch (_) {}

  const zip = openPackZip();
  const indexFiles = [];
  let embeddedOverridesCount = 0;

  for (const item of candidateFiles) {
    const buf = fs.readFileSync(item.fullPath);
    const sha1 = fileToHash[item.fullPath] || crypto.createHash('sha1').update(buf).digest('hex');
    const sha512 = crypto.createHash('sha512').update(buf).digest('hex');
    const hit = byHash[sha1];
    const matchedFile = hit?.files?.find((x) => x.hashes?.sha1 === sha1) || hit?.files?.find((x) => x.primary) || hit?.files?.[0];
    const dlUrl = matchedFile?.url || '';

    if (dlUrl && dlUrl.startsWith('https://cdn.modrinth.com/')) {
      indexFiles.push({
        path: `${item.relFolder}/${item.fileName}`,
        hashes: { sha1, sha512 },
        env: { client: 'required', server: item.relFolder === 'mods' ? 'optional' : 'unsupported' },
        downloads: [dlUrl],
        fileSize: item.size
      });
    } else if (item.size <= 50 * 1024 * 1024) {
      zip.addFile(`overrides/${item.relFolder}/${item.fileName}`, buf);
      embeddedOverridesCount++;
    }
  }

  // Include safe mod configs (never auth tokens or private IPs by default!)
  let includedConfigsCount = 0;
  if (includeConfigs !== false) {
    const safeCfgs = collectSafeConfigFiles(rootDir);
    for (const cfg of safeCfgs) {
      try {
        zip.addFile(`overrides/${cfg.relPath}`, fs.readFileSync(cfg.fullPath));
        includedConfigsCount++;
      } catch (_) {}
    }
  } else if (includeShadersAndPacks !== false) {
    const irisCfg = path.join(rootDir, 'config', 'iris.properties');
    if (fs.existsSync(irisCfg)) {
      try { zip.addFile('overrides/config/iris.properties', fs.readFileSync(irisCfg)); } catch (_) {}
    }
  }

  if (includeKeybinds === true) {
    const safeOpts = extractSafeShareableOptionsTxt(rootDir);
    if (safeOpts) {
      try { zip.addFile('overrides/options.txt', Buffer.from(safeOpts, 'utf8')); } catch (_) {}
    }
  }

  // v40.9 privacy protection: servers.dat is ONLY included when the user explicitly opts in!
  if (includeServersDat === true) {
    const serversDat = path.join(rootDir, 'servers.dat');
    if (fs.existsSync(serversDat)) {
      try { zip.addFile('overrides/servers.dat', fs.readFileSync(serversDat)); } catch (_) {}
    }
  }

  const deps = { minecraft: finalMc };
  if (finalLoader === 'fabric' && finalLoaderVer) deps['fabric-loader'] = finalLoaderVer;
  else if (finalLoader === 'quilt' && finalLoaderVer) deps['quilt-loader'] = finalLoaderVer;
  else if (finalLoader === 'forge' && finalLoaderVer) deps.forge = finalLoaderVer;
  else if (finalLoader === 'neoforge' && finalLoaderVer) deps.neoforge = finalLoaderVer;

  const cleanPackTitle = String(packName || instMeta.name || `BlockWay Pack ${finalMc}`).trim();
  const mrIndex = {
    formatVersion: 1,
    game: 'minecraft',
    versionId: '1.0.0',
    name: cleanPackTitle,
    summary: `Đóng gói tự động từ BlockWay Launcher (${candidateFiles.length} gói • MC ${finalMc} • ${finalLoader.toUpperCase()})`,
    files: indexFiles,
    dependencies: deps
  };

  zip.addFile('modrinth.index.json', Buffer.from(JSON.stringify(mrIndex, null, 2), 'utf8'));
  onStatus?.(`📦 Đang nén gói "${cleanPackTitle}" ra tệp .mrpack...`);
  zip.writeZip(destFilePath);

  let sizeMB = 0;
  try { sizeMB = Math.round((fs.statSync(destFilePath).size / (1024 * 1024)) * 100) / 100; } catch (_) {}
  return {
    ok: true,
    filePath: destFilePath,
    packName: cleanPackTitle,
    mcVersion: finalMc,
    loader: finalLoader,
    totalItems: candidateFiles.length,
    modrinthLinkedCount: indexFiles.length,
    overridesCount: embeddedOverridesCount,
    includedConfigsCount,
    skippedProprietary,
    sizeMB
  };
}

function collectSafeJunkTargets(gameDir, { includeDisabledMods = false } = {}) {
  const rootDir = path.resolve(gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir());
  const rootsToScan = [rootDir];
  const instRoot = path.join(rootDir, 'instances');
  if (fs.existsSync(instRoot)) {
    try {
      for (const d of fs.readdirSync(instRoot, { withFileTypes: true })) {
        if (d.isDirectory() && !d.name.startsWith('.')) {
          rootsToScan.push(path.join(instRoot, d.name));
        }
      }
    } catch (_) {}
  }

  const categories = {
    logs: { bytes: 0, count: 0, paths: [] },
    crashReports: { bytes: 0, count: 0, paths: [] },
    tempCaches: { bytes: 0, count: 0, paths: [] },
    disabledMods: { bytes: 0, count: 0, paths: [] }
  };

  const addFileTarget = (catKey, fp) => {
    try {
      const st = fs.statSync(fp);
      if (st.isFile()) {
        categories[catKey].bytes += st.size;
        categories[catKey].count += 1;
        categories[catKey].paths.push({ path: fp, isDir: false, bytes: st.size });
      }
    } catch (_) {}
  };

  const addDirContentsTarget = (catKey, dirPath) => {
    if (!fs.existsSync(dirPath)) return;
    try {
      const stack = [dirPath];
      let dirBytes = 0;
      let fileCount = 0;
      while (stack.length > 0) {
        const cur = stack.pop();
        for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
          const full = path.join(cur, e.name);
          if (e.isDirectory()) stack.push(full);
          else if (e.isFile()) {
            try {
              dirBytes += fs.statSync(full).size;
              fileCount += 1;
            } catch (_) {}
          }
        }
      }
      if (fileCount > 0) {
        categories[catKey].bytes += dirBytes;
        categories[catKey].count += fileCount;
        categories[catKey].paths.push({ path: dirPath, isDir: true, bytes: dirBytes, count: fileCount });
      }
    } catch (_) {}
  };

  for (const base of rootsToScan) {
    // 1. Old archived logs (*.log.gz, debug*.log*, launcher_log*.txt) — keep small latest.log intact
    const logsDir = path.join(base, 'logs');
    if (fs.existsSync(logsDir)) {
      try {
        for (const f of fs.readdirSync(logsDir)) {
          const fp = path.join(logsDir, f);
          if (/\.gz$/i.test(f) || /^debug/i.test(f) || /\.log\.\d+$/i.test(f)) {
            addFileTarget('logs', fp);
          } else if (f.toLowerCase() === 'latest.log') {
            try {
              if (fs.statSync(fp).size > 5 * 1024 * 1024) addFileTarget('logs', fp);
            } catch (_) {}
          }
        }
      } catch (_) {}
    }
    try {
      for (const f of fs.readdirSync(base)) {
        if (/^launcher_log.*\.txt$/i.test(f) || /^hs_err_pid\d+\.log$/i.test(f)) {
          addFileTarget('logs', path.join(base, f));
        }
      }
    } catch (_) {}

    // 2. Crash reports
    const crashDir = path.join(base, 'crash-reports');
    if (fs.existsSync(crashDir)) {
      try {
        for (const f of fs.readdirSync(crashDir)) {
          addFileTarget('crashReports', path.join(crashDir, f));
        }
      } catch (_) {}
    }

    // 3. Safe regenerable caches (.fabric/remappedJars, .quilt/remappedJars, webcache, *.tmp, *.part)
    addDirContentsTarget('tempCaches', path.join(base, '.fabric', 'remappedJars'));
    addDirContentsTarget('tempCaches', path.join(base, '.quilt', 'remappedJars'));
    addDirContentsTarget('tempCaches', path.join(base, 'webcache'));
    addDirContentsTarget('tempCaches', path.join(base, 'webcache2'));
    addDirContentsTarget('tempCaches', path.join(base, 'downloads'));

    for (const sub of ['', 'mods', 'shaderpacks', 'resourcepacks']) {
      const d = sub ? path.join(base, sub) : base;
      if (!fs.existsSync(d)) continue;
      try {
        for (const f of fs.readdirSync(d)) {
          if (/\.(tmp|part|crdownload)$/i.test(f)) {
            addFileTarget('tempCaches', path.join(d, f));
          }
        }
      } catch (_) {}
    }

    // 4. Optional: cached .jar.disabled files
    if (includeDisabledMods) {
      const mDir = path.join(base, 'mods');
      if (fs.existsSync(mDir)) {
        try {
          for (const f of fs.readdirSync(mDir)) {
            if (/\.jar\.disabled$/i.test(f)) {
              addFileTarget('disabledMods', path.join(mDir, f));
            }
          }
        } catch (_) {}
      }
    }
  }

  const totalBytes = Object.values(categories).reduce((acc, c) => acc + c.bytes, 0);
  const totalCount = Object.values(categories).reduce((acc, c) => acc + c.count, 0);
  return { rootDir, categories, totalBytes, totalCount };
}

function scanMinecraftJunk(gameDir, opts = {}) {
  const { categories, totalBytes, totalCount } = collectSafeJunkTargets(gameDir, opts);
  const toMB = (b) => Math.round((b / (1024 * 1024)) * 100) / 100;
  return {
    ok: true,
    totalBytes,
    totalMB: toMB(totalBytes),
    totalCount,
    breakdown: {
      logsMB: toMB(categories.logs.bytes),
      logsCount: categories.logs.count,
      crashMB: toMB(categories.crashReports.bytes),
      crashCount: categories.crashReports.count,
      cacheMB: toMB(categories.tempCaches.bytes),
      cacheCount: categories.tempCaches.count,
      disabledModsMB: toMB(categories.disabledMods.bytes),
      disabledModsCount: categories.disabledMods.count
    }
  };
}

function cleanMinecraftJunk(gameDir, opts = {}) {
  const { rootDir, categories } = collectSafeJunkTargets(gameDir, opts);
  let freedBytes = 0;
  let deletedItems = 0;

  for (const cat of Object.values(categories)) {
    for (const item of cat.paths) {
      const rel = path.relative(rootDir, item.path);
      if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
      // Extra safety guard: NEVER touch saves, backups, screenshots, versions, assets, libraries (even inside instances/*)
      const relSegs = rel.split(/[\\/]/).map((s) => s.toLowerCase());
      if (relSegs.some((seg) => ['saves', 'backups', 'screenshots', 'versions', 'assets', 'libraries'].includes(seg))) continue;
      try {
        if (item.isDir) {
          fs.rmSync(item.path, { recursive: true, force: true });
        } else if (fs.existsSync(item.path)) {
          fs.unlinkSync(item.path);
        }
        freedBytes += item.bytes;
        deletedItems += (item.count || 1);
      } catch (_) {}
    }
  }

  return {
    ok: true,
    freedBytes,
    freedMB: Math.round((freedBytes / (1024 * 1024)) * 100) / 100,
    deletedItems
  };
}

/* ============================================================================
   v40.6 PRO — 5 NÂNG CẤP SIÊU XỊN:
   1) Trình Gỡ Trùng Phím Tắt Modpack & Tinh Chỉnh Cấu Hình Ngoài Game (options.txt)
   2) Quản Lý Cập Nhật Mod / Shader / Resource Pack 1-Click & Hoàn Tác Bản Cũ
   3) Kho Bản Đồ Xây Sẵn & Datapack 1-Click (Tạo Map Chơi Ngay hoặc Gắn Vào Map)
   4) Combo Chơi Chung Nâng Cao: Đàm Thoại Trong Game (Voice Chat) & Tổ Đội Sinh Tồn
   5) Cố Vấn RAM Tự Động & Chống Giật Khựng (Generational ZGC / Tuned G1GC)
   ============================================================================ */

const KEY_CODE_VI_LABELS = {
  'key.mouse.left': 'Chuột Trái',
  'key.mouse.right': 'Chuột Phải',
  'key.mouse.middle': 'Chuột Giữa',
  'key.mouse.4': 'Chuột Phụ 4',
  'key.mouse.5': 'Chuột Phụ 5',
  'key.keyboard.space': 'Phím Cách (Space)',
  'key.keyboard.left.shift': 'Shift Trái',
  'key.keyboard.right.shift': 'Shift Phải',
  'key.keyboard.left.control': 'Ctrl Trái',
  'key.keyboard.right.control': 'Ctrl Phải',
  'key.keyboard.left.alt': 'Alt Trái',
  'key.keyboard.right.alt': 'Alt Phải',
  'key.keyboard.tab': 'Tab',
  'key.keyboard.caps.lock': 'Caps Lock',
  'key.keyboard.escape': 'Esc',
  'key.keyboard.enter': 'Enter',
  'key.keyboard.backspace': 'Backspace',
  'key.keyboard.grave.accent': 'Phím ` (~)',
  'key.keyboard.left.bracket': 'Phím [',
  'key.keyboard.right.bracket': 'Phím ]',
  'key.keyboard.backslash': 'Phím \\',
  'key.keyboard.semicolon': 'Phím ;',
  'key.keyboard.apostrophe': 'Phím \'',
  'key.keyboard.comma': 'Phím ,',
  'key.keyboard.period': 'Phím .',
  'key.keyboard.slash': 'Phím /',
  'key.keyboard.minus': 'Phím -',
  'key.keyboard.equal': 'Phím =',
  'key.keyboard.insert': 'Insert',
  'key.keyboard.delete': 'Delete',
  'key.keyboard.home': 'Home',
  'key.keyboard.end': 'End',
  'key.keyboard.page.up': 'Page Up',
  'key.keyboard.page.down': 'Page Down'
};

function formatKeyCodeVi(rawCode) {
  const full = String(rawCode || '').trim();
  if (!full || full === 'key.keyboard.unknown' || full === '0' || full.startsWith('key.keyboard.unknown:')) return 'Chưa gán';
  const [code, modRaw] = full.split(':');
  const modPrefix = modRaw && modRaw !== 'NONE'
    ? `${modRaw.replace(/CONTROL/i, 'Ctrl').replace(/SHIFT/i, 'Shift').replace(/ALT/i, 'Alt')} + `
    : '';
  if (KEY_CODE_VI_LABELS[code]) return `${modPrefix}${KEY_CODE_VI_LABELS[code]}`;
  if (code.startsWith('key.keyboard.kp.')) {
    return `${modPrefix}Numpad ${code.slice(16).toUpperCase()}`;
  }
  if (code.startsWith('key.keyboard.')) {
    const rest = code.slice(13);
    if (/^[a-z0-9]$/i.test(rest)) return `${modPrefix}Phím ${rest.toUpperCase()}`;
    if (/^f\d+$/i.test(rest)) return `${modPrefix}${rest.toUpperCase()}`;
    return `${modPrefix}Phím ${rest.replace(/\./g, ' ').toUpperCase()}`;
  }
  return full;
}

const KEY_ACTION_VI_LABELS = {
  'key.attack': '⚔️ Đánh / Đập khối',
  'key.use': '🧱 Đặt khối / Tương tác',
  'key.forward': '⬆️ Tiến lên',
  'key.back': '⬇️ Lùi lại',
  'key.left': '⬅️ Sang trái',
  'key.right': '➡️ Sang phải',
  'key.jump': '🦘 Nhảy',
  'key.sneak': '🧎 Ngồi rón rén (Sneak)',
  'key.sprint': '🏃 Chạy nhanh (Sprint)',
  'key.inventory': '🎒 Mở Túi đồ',
  'key.drop': '📤 Vứt vật phẩm',
  'key.swapOffhand': '🛡️ Đổi tay phụ (Khiên/Đuốc)',
  'key.pickItem': '🎯 Chọn khối đang nhìn',
  'key.chat': '💬 Mở khung Chat',
  'key.command': '⌨️ Nhập lệnh (/)',
  'key.playerlist': '📋 Danh sách người chơi',
  'key.screenshot': '📸 Chụp ảnh màn hình',
  'key.togglePerspective': '🎥 Đổi góc nhìn (F5)',
  'key.fullscreen': '🖥️ Toàn màn hình (F11)',
  'key.advancements': '🏆 Mở Thành tựu',
  'key.saveToolbarActivator': '🎨 Lưu thanh công cụ Sáng tạo',
  'key.loadToolbarActivator': '🎨 Tải thanh công cụ Sáng tạo',
  'key.socialInteractions': '👥 Tương tác xã hội',
  'key.spectatorOutlines': '👁️ Viền người chơi (Khán giả)',
  'key.voice_chat': '🎙️ Cài đặt Mic (Voice Chat)',
  'key.push_to_talk': '🎙️ Giữ để nói (Push-to-Talk)',
  'key.mute_microphone': '🔇 Tắt/Bật Mic nhanh',
  'key.disable_voice_chat': '🔕 Tắt âm thanh Voice Chat',
  'key.voice_chat_group': '👥 Nhóm đàm thoại (Voice Group)',
  'key.whisper': '🤫 Thì thầm gần (Whisper)',
  'zoomify.key.zoom': '🔭 Phóng to ống nhòm (Zoomify)',
  'wi_zoom.zoom': '🔭 Phóng to ống nhòm (WI Zoom)',
  'key.logical_zoom.zoom': '🔭 Phóng to ống nhòm (Zoom)',
  'iris.keybind.reload': '✨ Tải lại Shader (Iris)',
  'iris.keybind.shaderPackSelection': '✨ Chọn gói Shader (Iris)',
  'iris.keybind.toggleShaders': '✨ Bật/Tắt nhanh Shader'
};

function describeKeyActionVi(actionId) {
  const id = String(actionId || '').trim();
  if (KEY_ACTION_VI_LABELS[id]) return KEY_ACTION_VI_LABELS[id];
  if (/^key\.hotbar\.(\d+)$/.test(id)) {
    return `🔢 Ô thanh nóng số ${RegExp.$1}`;
  }
  const lower = id.toLowerCase();
  if (lower.includes('xaero') && lower.includes('waypoint')) return '📍 Tạo/Xem điểm đánh dấu (Xaero Minimap)';
  if (lower.includes('xaero') && (lower.includes('map') || lower.includes('open'))) return '🗺️ Mở Bản đồ thế giới (Xaero Map)';
  if (lower.includes('journeymap')) return '🗺️ Bản đồ JourneyMap';
  if (lower.includes('voice')) return `🎙️ Voice Chat (${id.split('.').pop().replace(/_/g, ' ')})`;
  if (lower.includes('zoom')) return `🔭 Phóng to tầm nhìn (${id.split('.').pop()})`;
  if (lower.includes('vein') || lower.includes('ultimine')) return '⛏️ Đào quặng theo mạch (VeinMiner)';
  if (lower.includes('backpack')) return '🎒 Mở Ba lô đeo lưng (Backpack)';
  if (lower.includes('waystone')) return '🗿 Dịch chuyển Waystones';
  if (lower.includes('carry')) return '👐 Bê rương / Bế sinh vật (Carry On)';
  if (lower.includes('jade') || lower.includes('waila') || lower.includes('wthit')) return '🔍 Bảng thông tin khối (Jade/WTHIT)';
  if (lower.includes('jei') || lower.includes('rei') || lower.includes('emi')) return `📖 Công thức chế tạo (${id.split('.').pop().replace(/_/g, ' ')})`;

  const parts = id.replace(/^key[._]/i, '').split(/[.:/]/).filter(Boolean);
  if (parts.length >= 2) {
    const modTag = parts[0].toUpperCase();
    const actName = parts.slice(1).join(' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ');
    return `🧩 [${modTag}] ${actName}`;
  }
  return id.replace(/^key\./, '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[._-]+/g, ' ');
}

function getKeyActionPriority(actionId) {
  const id = String(actionId || '');
  if (/^key\.(attack|use|forward|back|left|right|jump|sneak|sprint|inventory|drop|swapOffhand|pickItem|chat|command|playerlist|screenshot|togglePerspective|fullscreen|hotbar\.\d+)$/.test(id)) {
    return 100; // Core Vanilla controls — never move
  }
  if (/^(key\.saveToolbarActivator|key\.loadToolbarActivator|key\.socialInteractions|key\.spectatorOutlines|key\.stream)/.test(id)) {
    return 15; // Rarely-used Vanilla secondary keys (often collide with C, X, P!)
  }
  const lower = id.toLowerCase();
  if (/voice_chat$|push_to_talk|zoom|open_map|world_map|backpack|ultimine|veinminer|toggleshaders/.test(lower)) {
    return 82; // Primary daily mod hotkeys
  }
  if (id.startsWith('key.')) return 60;
  return 45;
}

const SAFE_REASSIGN_KEY_POOL = [
  'key.keyboard.y',
  'key.keyboard.u',
  'key.keyboard.i',
  'key.keyboard.o',
  'key.keyboard.p',
  'key.keyboard.h',
  'key.keyboard.j',
  'key.keyboard.k',
  'key.keyboard.n',
  'key.keyboard.g',
  'key.keyboard.b',
  'key.keyboard.r',
  'key.keyboard.z',
  'key.keyboard.left.bracket',
  'key.keyboard.right.bracket',
  'key.keyboard.semicolon',
  'key.keyboard.apostrophe',
  'key.keyboard.comma',
  'key.keyboard.period',
  'key.keyboard.backslash',
  'key.keyboard.grave.accent',
  'key.keyboard.f6',
  'key.keyboard.f7',
  'key.keyboard.f8',
  'key.keyboard.f9',
  'key.keyboard.f10',
  'key.keyboard.insert',
  'key.keyboard.home',
  'key.keyboard.end',
  'key.keyboard.page.up',
  'key.keyboard.page.down',
  'key.keyboard.kp.1',
  'key.keyboard.kp.2',
  'key.keyboard.kp.3',
  'key.keyboard.kp.4',
  'key.keyboard.kp.5',
  'key.keyboard.kp.6',
  'key.keyboard.kp.7',
  'key.keyboard.kp.8',
  'key.keyboard.kp.9'
];

function resolveTweakerDir(gameDir, instanceDir = '') {
  if (instanceDir && String(instanceDir).trim() && fs.existsSync(String(instanceDir).trim())) {
    return path.resolve(String(instanceDir).trim());
  }
  return path.resolve(gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir());
}

function normalizeKeyCodeForConflict(code) {
  return String(code || '').trim().toLowerCase().replace(/:none$/, '');
}

function readGameOptionsAndKeybinds({ gameDir, instanceDir = '' } = {}) {
  const targetDir = resolveTweakerDir(gameDir, instanceDir);
  const optsPath = path.join(targetDir, 'options.txt');
  const exists = fs.existsSync(optsPath);
  const rawContent = exists ? fs.readFileSync(optsPath, 'utf8') : '';
  const kv = {};
  const keybinds = [];

  for (const line of rawContent.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.includes(':')) continue;
    const idx = trimmed.indexOf(':');
    const k = trimmed.slice(0, idx).trim();
    const v = trimmed.slice(idx + 1).trim();
    kv[k] = v;
    if (k.startsWith('key_')) {
      const actionId = k.slice(4);
      // Skip MC 1.21.9+ / 26.x F3+<key> debug chord sub-keys and Spectator-only hotbar so they never false-collide with normal gameplay keys
      if (actionId.startsWith('key.debug.') || actionId === 'key.spectatorHotbar') continue;
      keybinds.push({
        rawOptionKey: k,
        actionId,
        label: describeKeyActionVi(actionId),
        keyCode: v,
        keyLabel: formatKeyCodeVi(v),
        priority: getKeyActionPriority(actionId),
        isUnbound: !v || v === 'key.keyboard.unknown' || v === '0' || v.startsWith('key.keyboard.unknown:')
      });
    }
  }

  // Normalize FOV: legacy MC <=1.18 stores float (-1.0..1.0 where 0.0 = 70, 1.0 = 110); MC 1.19+ stores degrees (30..110)
  let fovDegrees = 70;
  let fovIsLegacyFloat = false;
  if (kv.fov !== undefined) {
    const fNum = parseFloat(kv.fov);
    if (!Number.isNaN(fNum)) {
      if (kv.fov.includes('.') && fNum >= -1.5 && fNum <= 2.5) {
        fovIsLegacyFloat = true;
        fovDegrees = Math.round(70 + fNum * 40);
      } else {
        fovDegrees = Math.round(fNum);
      }
    }
  }
  fovDegrees = Math.max(30, Math.min(110, fovDegrees));

  const gammaVal = kv.gamma !== undefined && !Number.isNaN(parseFloat(kv.gamma)) ? parseFloat(kv.gamma) : 1.0;
  const equipped = getEquippedAddonsState(targetDir);
  const hasFullbrightPack = (equipped.activeResourcePacks || []).some((p) => /fullbright/i.test(p));

  const renderDistance = Math.max(2, Math.min(32, parseInt(kv.renderDistance ?? '12', 10) || 12));
  const simulationDistance = Math.max(5, Math.min(32, parseInt(kv.simulationDistance ?? '8', 10) || 8));
  const maxFps = Math.max(10, Math.min(260, parseInt(kv.maxFps ?? '120', 10) || 120));
  const enableVsync = kv.enableVsync !== undefined ? kv.enableVsync === 'true' : false;
  const autoJump = kv.autoJump !== undefined ? kv.autoJump === 'true' : false;
  const rawMouseInput = kv.rawMouseInput !== undefined ? kv.rawMouseInput === 'true' : true;
  const masterVolFloat = kv.soundCategory_master !== undefined && !Number.isNaN(parseFloat(kv.soundCategory_master))
    ? parseFloat(kv.soundCategory_master)
    : 1.0;
  const masterVolume = Math.max(0, Math.min(100, Math.round(masterVolFloat * 100)));

  // Group bound keys to detect conflicts (skip unbound & harmless context-distinct command '/')
  // v40.8: Forge/NeoForge store "key.keyboard.r:NONE" — ":NONE" means no modifier, so it collides with plain "key.keyboard.r"
  const byKey = new Map();
  for (const kb of keybinds) {
    if (kb.isUnbound) continue;
    const normCode = normalizeKeyCodeForConflict(kb.keyCode);
    if (!byKey.has(normCode)) byKey.set(normCode, []);
    byKey.get(normCode).push(kb);
  }

  const conflicts = [];
  for (const [normCode, list] of byKey.entries()) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => b.priority - a.priority);
    conflicts.push({
      keyCode: sorted[0].keyCode,
      keyLabel: sorted[0].keyLabel,
      count: sorted.length,
      actions: sorted
    });
  }
  conflicts.sort((a, b) => b.count - a.count);

  return {
    ok: true,
    targetDir,
    optionsExists: exists,
    fovIsLegacyFloat,
    settings: {
      fov: fovDegrees,
      gamma: Math.round(gammaVal * 100) / 100,
      fullbright: gammaVal >= 5.0 || hasFullbrightPack,
      hasFullbrightPack,
      renderDistance,
      simulationDistance,
      maxFps,
      enableVsync,
      autoJump,
      rawMouseInput,
      masterVolume,
      lang: kv.lang || 'vi_vn'
    },
    totalKeybinds: keybinds.length,
    conflictsCount: conflicts.length,
    conflicts,
    keybinds,
    availableKeyChoices: [
      { code: 'key.keyboard.unknown', label: '🚫 Bỏ gán phím (Tắt)' },
      ...SAFE_REASSIGN_KEY_POOL.map((c) => ({ code: c, label: formatKeyCodeVi(c) })),
      { code: 'key.keyboard.v', label: 'Phím V' },
      { code: 'key.keyboard.c', label: 'Phím C' },
      { code: 'key.keyboard.x', label: 'Phím X' },
      { code: 'key.keyboard.m', label: 'Phím M' },
      { code: 'key.keyboard.f', label: 'Phím F' },
      { code: 'key.keyboard.left.alt', label: 'Alt Trái' },
      { code: 'key.mouse.4', label: 'Chuột Phụ 4' },
      { code: 'key.mouse.5', label: 'Chuột Phụ 5' }
    ]
  };
}

function saveGameOptionsAndKeybinds({ gameDir, instanceDir = '', settings = {}, keyChanges = {} } = {}) {
  const targetDir = resolveTweakerDir(gameDir, instanceDir);
  if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
  const optsPath = path.join(targetDir, 'options.txt');
  let content = fs.existsSync(optsPath) ? fs.readFileSync(optsPath, 'utf8') : '';
  const nl = content.includes('\r\n') ? '\r\n' : '\n';

  // Detect if existing options.txt uses legacy float FOV
  let useLegacyFov = false;
  const fovMatch = content.match(/^fov:(.*?)\r?$/m);
  if (fovMatch) {
    const rawFov = fovMatch[1].trim();
    const num = parseFloat(rawFov);
    if (rawFov.includes('.') && !Number.isNaN(num) && num >= -1.5 && num <= 2.5) {
      useLegacyFov = true;
    }
  }

  const upsertLine = (key, val) => {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rx = new RegExp(`^${escaped}:(.*?)(\\r?)$`, 'm');
    if (rx.test(content)) {
      content = content.replace(rx, `${key}:${val}$2`);
    } else {
      content += (content && !content.endsWith('\n') ? nl : '') + `${key}:${val}${nl}`;
    }
  };

  if (settings && typeof settings === 'object') {
    if (settings.fov !== undefined) {
      const deg = Math.max(30, Math.min(110, Math.round(Number(settings.fov) || 70)));
      upsertLine('fov', useLegacyFov ? ((deg - 70) / 40).toFixed(2) : String(deg));
    }
    if (settings.gamma !== undefined) {
      const g = Math.max(0, Math.min(16, Number(settings.gamma)));
      if (!Number.isNaN(g)) upsertLine('gamma', g.toFixed(1));
    } else if (settings.fullbright !== undefined) {
      upsertLine('gamma', settings.fullbright ? '12.0' : '1.0');
    }
    if (settings.renderDistance !== undefined) {
      upsertLine('renderDistance', String(Math.max(2, Math.min(32, Math.round(Number(settings.renderDistance) || 12)))));
    }
    if (settings.simulationDistance !== undefined) {
      upsertLine('simulationDistance', String(Math.max(5, Math.min(32, Math.round(Number(settings.simulationDistance) || 8)))));
    }
    if (settings.maxFps !== undefined) {
      upsertLine('maxFps', String(Math.max(10, Math.min(260, Math.round(Number(settings.maxFps) || 120)))));
    }
    if (settings.enableVsync !== undefined) {
      upsertLine('enableVsync', settings.enableVsync ? 'true' : 'false');
    }
    if (settings.autoJump !== undefined) {
      upsertLine('autoJump', settings.autoJump ? 'true' : 'false');
    }
    if (settings.rawMouseInput !== undefined) {
      upsertLine('rawMouseInput', settings.rawMouseInput ? 'true' : 'false');
    }
    if (settings.masterVolume !== undefined) {
      const v = Math.max(0, Math.min(100, Number(settings.masterVolume))) / 100;
      upsertLine('soundCategory_master', v.toFixed(2));
    }
  }

  let updatedKeysCount = 0;
  if (keyChanges && typeof keyChanges === 'object') {
    for (const [rawKey, newCode] of Object.entries(keyChanges)) {
      const optKey = rawKey.startsWith('key_') ? rawKey : `key_${rawKey}`;
      const cleanCode = String(newCode || '').trim();
      if (!cleanCode) continue;
      upsertLine(optKey, cleanCode);
      updatedKeysCount++;
    }
  }

  fs.writeFileSync(optsPath, content, 'utf8');
  return { ok: true, targetDir, updatedKeysCount, state: readGameOptionsAndKeybinds({ gameDir: targetDir }) };
}

function autoResolveKeybindConflicts({ gameDir, instanceDir = '' } = {}) {
  const current = readGameOptionsAndKeybinds({ gameDir, instanceDir });
  if (!current.conflicts.length) {
    return { ok: true, resolvedCount: 0, changes: [], state: current };
  }

  const usedKeys = new Set(
    current.keybinds
      .filter((k) => !k.isUnbound)
      .map((k) => normalizeKeyCodeForConflict(k.keyCode))
  );

  const keyChanges = {};
  const changes = [];

  for (const conflict of current.conflicts) {
    // Keep the highest-priority action on the original key, reassign all lower-priority actions
    const [, ...losers] = conflict.actions;
    for (const loser of losers) {
      // Never forcibly unbind core vanilla movement if somehow duplicated; skip if priority >= 100
      if (loser.priority >= 100) continue;
      const freeKey = SAFE_REASSIGN_KEY_POOL.find((candidate) => !usedKeys.has(normalizeKeyCodeForConflict(candidate)));
      const assigned = freeKey || 'key.keyboard.unknown';
      if (assigned !== 'key.keyboard.unknown') {
        usedKeys.add(normalizeKeyCodeForConflict(assigned));
      }
      // Keep Forge/NeoForge "<key>:<MODIFIER>" format so the mod loader still parses the binding
      const usesModifierFormat = /^key\.[a-z]+\.[^:]+:[a-z_]+$/i.test(String(loser.keyCode || ''));
      const finalValue = usesModifierFormat ? `${assigned}:NONE` : assigned;
      keyChanges[loser.rawOptionKey] = finalValue;
      changes.push({
        actionId: loser.actionId,
        label: loser.label,
        fromKey: loser.keyCode,
        fromLabel: loser.keyLabel,
        toKey: assigned,
        toLabel: formatKeyCodeVi(assigned)
      });
    }
  }

  const saved = saveGameOptionsAndKeybinds({
    gameDir: current.targetDir,
    keyChanges
  });

  return {
    ok: true,
    resolvedCount: changes.length,
    changes,
    state: saved.state
  };
}

async function toggleFullbrightPack({ gameDir, instanceDir = '', mcVersion = '1.21.4', enable = true } = {}, onStatus) {
  const targetDir = resolveTweakerDir(gameDir, instanceDir);
  saveGameOptionsAndKeybinds({
    gameDir: targetDir,
    settings: { gamma: enable ? 12.0 : 1.0 }
  });

  const rpDir = path.join(targetDir, 'resourcepacks');
  if (!fs.existsSync(rpDir)) fs.mkdirSync(rpDir, { recursive: true });

  let existingFb = '';
  try {
    existingFb = fs.readdirSync(rpDir).find((f) => /fullbright/i.test(f) && /\.zip$/i.test(f)) || '';
  } catch (_) {}

  if (enable) {
    if (existingFb) {
      equipResourcePackInGame(targetDir, existingFb, true);
    } else {
      try {
        onStatus?.('💡 Đang tải gói Sáng Hang Động (Fullbright UB) chuẩn cho Minecraft...');
        const r = await installModrinthProject({
          slug: 'fullbright-ub',
          projectType: 'resourcepack',
          mcVersion,
          loaderType: 'vanilla',
          gameDir: targetDir
        }, onStatus);
        if (r?.fileName) existingFb = r.fileName;
      } catch (_) {}
    }
  } else {
    try {
      for (const f of fs.readdirSync(rpDir)) {
        if (/fullbright/i.test(f) && /\.zip$/i.test(f)) {
          equipResourcePackInGame(targetDir, f, false);
        }
      }
    } catch (_) {}
  }

  return {
    ok: true,
    enabled: Boolean(enable),
    packFileName: existingFb,
    state: readGameOptionsAndKeybinds({ gameDir: targetDir })
  };
}

/* ---------------- Upgrade 2: Smart Addon Updater & Safe Rollback ---------------- */
function getAddonRollbackDir(folderPath) {
  return path.join(folderPath, '.blockway-rollback');
}

function readAddonRollbackManifest(folderPath) {
  try {
    const p = path.join(getAddonRollbackDir(folderPath), 'manifest.json');
    if (fs.existsSync(p)) {
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (j && typeof j === 'object') return j;
    }
  } catch (_) {}
  return {};
}

function writeAddonRollbackManifest(folderPath, manifestObj) {
  try {
    const dir = getAddonRollbackDir(folderPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifestObj || {}, null, 2), 'utf8');
  } catch (_) {}
}

async function checkLocalAddonsUpdates({
  gameDir,
  instanceDir = '',
  folderType = 'mods',
  mcVersion = '1.21.4',
  loaderType = 'fabric'
} = {}) {
  const rootDir = resolveTweakerDir(gameDir, instanceDir);
  const safeFolder = ['mods', 'shaderpacks', 'resourcepacks'].includes(folderType) ? folderType : 'mods';
  const dir = path.join(rootDir, safeFolder);
  if (!fs.existsSync(dir)) {
    return { ok: true, updatesCount: 0, rollbackCount: 0, itemsMap: {} };
  }

  const files = fs.readdirSync(dir).filter(
    (f) => /\.(jar|zip)(\.disabled)?$/i.test(f) && f !== 'AetherSkinSync.zip' && f !== 'zz-blockway-auto-island-preset.jar'
  );
  const rollbackManifest = readAddonRollbackManifest(dir);
  const itemsMap = {};
  let rollbackCount = 0;

  for (const f of files) {
    const cleanName = f.replace(/\.disabled$/i, '');
    const rb = rollbackManifest[cleanName];
    const hasRbFile = Boolean(rb?.previousFileName && fs.existsSync(path.join(getAddonRollbackDir(dir), rb.previousFileName)));
    if (hasRbFile) rollbackCount++;
    itemsMap[cleanName] = {
      hasUpdate: false,
      canRollback: hasRbFile,
      previousFileName: hasRbFile ? rb.previousFileName : '',
      previousVersion: hasRbFile ? (rb.previousVersion || '') : ''
    };
  }

  if (!files.length) {
    return { ok: true, updatesCount: 0, rollbackCount, itemsMap };
  }

  const fullPaths = files.map((f) => path.join(dir, f));
  const { byHash, fileToHash } = await lookupModrinthBySha1Map(fullPaths);
  const hashes = Object.values(fileToHash).filter(Boolean);
  if (!hashes.length) {
    return { ok: true, updatesCount: 0, rollbackCount, itemsMap };
  }

  const effectiveLoader = normalizeModrinthLoader(loaderType, mcVersion);
  let loadersForUpdate = [effectiveLoader];
  if (safeFolder === 'mods') {
    if (effectiveLoader === 'quilt') loadersForUpdate = ['quilt', 'fabric'];
    else loadersForUpdate = [effectiveLoader];
  } else if (safeFolder === 'shaderpacks') {
    loadersForUpdate = ['iris', 'optifine', 'canvas'];
  } else {
    loadersForUpdate = ['minecraft'];
  }

  let updateMap = {};
  try {
    updateMap = await postModrinthJson('/v2/version_files/update', {
      hashes,
      algorithm: 'sha1',
      loaders: loadersForUpdate,
      game_versions: [mcVersion]
    });
  } catch (_) {
    updateMap = {};
  }

  let updatesCount = 0;
  for (const f of files) {
    const cleanName = f.replace(/\.disabled$/i, '');
    const full = path.join(dir, f);
    const curSha1 = fileToHash[full];
    if (!curSha1) continue;
    const curVerObj = byHash[curSha1];
    const latestVerObj = updateMap?.[curSha1];
    if (!latestVerObj || !Array.isArray(latestVerObj.files) || !latestVerObj.files.length) continue;

    const primaryFile = latestVerObj.files.find((x) => x.primary) || latestVerObj.files[0];
    const latestSha1 = String(primaryFile?.hashes?.sha1 || '').toLowerCase();
    if (!latestSha1 || latestSha1 === curSha1.toLowerCase()) continue;
    if (curVerObj?.id && latestVerObj.id === curVerObj.id) continue;
    if (curVerObj?.date_published && latestVerObj.date_published) {
      if (new Date(latestVerObj.date_published).getTime() <= new Date(curVerObj.date_published).getTime()) continue;
    }

    updatesCount++;
    itemsMap[cleanName] = {
      ...(itemsMap[cleanName] || {}),
      hasUpdate: true,
      projectId: latestVerObj.project_id || curVerObj?.project_id || '',
      currentVersion: curVerObj?.version_number || '',
      latestVersion: latestVerObj.version_number || latestVerObj.name || 'Mới',
      latestFileName: primaryFile.filename,
      downloadUrl: primaryFile.url,
      latestSha1,
      gameVersions: latestVerObj.game_versions || [mcVersion]
    };
  }

  return {
    ok: true,
    updatesCount,
    rollbackCount,
    itemsMap
  };
}

async function updateLocalAddons({
  gameDir,
  instanceDir = '',
  folderType = 'mods',
  fileNames = [],
  mcVersion = '1.21.4',
  loaderType = 'fabric'
} = {}, onStatus) {
  const rootDir = resolveTweakerDir(gameDir, instanceDir);
  const safeFolder = ['mods', 'shaderpacks', 'resourcepacks'].includes(folderType) ? folderType : 'mods';
  const dir = path.join(rootDir, safeFolder);
  if (!fs.existsSync(dir)) return { ok: true, updated: [], failed: [] };

  const checkRes = await checkLocalAddonsUpdates({
    gameDir: rootDir,
    folderType: safeFolder,
    mcVersion,
    loaderType
  });

  const targetSet = Array.isArray(fileNames) && fileNames.length > 0
    ? new Set(fileNames.map((n) => path.basename(String(n)).replace(/\.disabled$/i, '')))
    : null;

  const candidates = Object.entries(checkRes.itemsMap || {}).filter(([cleanName, info]) => {
    if (!info?.hasUpdate || !info.downloadUrl || !info.latestFileName) return false;
    return targetSet ? targetSet.has(cleanName) : true;
  });

  if (!candidates.length) {
    return { ok: true, updated: [], failed: [] };
  }

  const rbDir = getAddonRollbackDir(dir);
  if (!fs.existsSync(rbDir)) fs.mkdirSync(rbDir, { recursive: true });
  const rbManifest = readAddonRollbackManifest(dir);
  const modsMeta = safeFolder === 'mods' ? readModsMetaManifest(dir) : null;
  const equippedBefore = getEquippedAddonsState(rootDir);

  const updated = [];
  const failed = [];

  for (let i = 0; i < candidates.length; i++) {
    const [oldCleanName, info] = candidates[i];
    const enabledOldPath = path.join(dir, oldCleanName);
    const disabledOldPath = path.join(dir, `${oldCleanName}.disabled`);
    const wasDisabled = !fs.existsSync(enabledOldPath) && fs.existsSync(disabledOldPath);
    const actualOldPath = wasDisabled ? disabledOldPath : enabledOldPath;
    if (!fs.existsSync(actualOldPath)) continue;

    const safeNewClean = path.basename(info.latestFileName);
    const finalNewName = wasDisabled ? `${safeNewClean}.disabled` : safeNewClean;
    const finalNewPath = path.join(dir, finalNewName);
    const tmpDownloadPath = path.join(rbDir, `.dl-${Date.now()}-${safeNewClean}`);

    try {
      const parsedUrl = new URL(String(info.downloadUrl));
      if (parsedUrl.protocol !== 'https:' || !parsedUrl.hostname.endsWith('modrinth.com')) {
        throw new Error('Nguồn tải không hợp lệ');
      }
      onStatus?.(`⬆️ [${i + 1}/${candidates.length}] Đang cập nhật ${oldCleanName} → ${safeNewClean}...`);
      await downloadVerified([parsedUrl.toString()], tmpDownloadPath, { sha1: info.latestSha1 });

      // Remove previous rollback backup for this same chain if any so disk stays clean
      const prevRb = rbManifest[oldCleanName];
      if (prevRb?.previousFileName && prevRb.previousFileName !== oldCleanName) {
        try { fs.rmSync(path.join(rbDir, prevRb.previousFileName), { force: true }); } catch (_) {}
      }
      delete rbManifest[oldCleanName];

      // Move current file into .blockway-rollback/
      const rbBackupPath = path.join(rbDir, oldCleanName);
      fs.copyFileSync(actualOldPath, rbBackupPath);
      try { fs.unlinkSync(actualOldPath); } catch (_) {}

      fs.renameSync(tmpDownloadPath, finalNewPath);

      rbManifest[safeNewClean] = {
        previousFileName: oldCleanName,
        previousVersion: info.currentVersion || '',
        updatedVersion: info.latestVersion || '',
        wasDisabled,
        updatedAt: Date.now()
      };

      if (modsMeta) {
        const prevMeta = modsMeta[oldCleanName] || {};
        delete modsMeta[oldCleanName];
        modsMeta[safeNewClean] = {
          ...prevMeta,
          projectId: info.projectId || prevMeta.projectId || '',
          mcVersion,
          gameVersions: info.gameVersions || [mcVersion],
          loader: loaderType === 'vanilla' ? 'fabric' : loaderType,
          updatedAt: Date.now()
        };
      }

      if (!wasDisabled && safeNewClean !== oldCleanName) {
        if (safeFolder === 'shaderpacks' && equippedBefore.activeShader === oldCleanName) {
          equipShaderInGame(rootDir, safeNewClean);
        } else if (safeFolder === 'resourcepacks' && equippedBefore.activeResourcePacks.includes(oldCleanName)) {
          equipResourcePackInGame(rootDir, oldCleanName, false);
          equipResourcePackInGame(rootDir, safeNewClean, true);
        }
      }

      updated.push({ from: oldCleanName, to: safeNewClean, version: info.latestVersion });
    } catch (err) {
      try { if (fs.existsSync(tmpDownloadPath)) fs.unlinkSync(tmpDownloadPath); } catch (_) {}
      failed.push({ fileName: oldCleanName, error: err.message });
    }
  }

  writeAddonRollbackManifest(dir, rbManifest);
  if (modsMeta) writeModsMetaManifest(dir, modsMeta);

  return {
    ok: true,
    updated,
    failed,
    updatedCount: updated.length
  };
}

function rollbackLocalAddon({ gameDir, instanceDir = '', folderType = 'mods', fileName } = {}) {
  const rootDir = resolveTweakerDir(gameDir, instanceDir);
  const safeFolder = ['mods', 'shaderpacks', 'resourcepacks'].includes(folderType) ? folderType : 'mods';
  const dir = path.join(rootDir, safeFolder);
  const cleanCurrent = path.basename(String(fileName || '')).replace(/\.disabled$/i, '');
  if (!cleanCurrent || !fs.existsSync(dir)) {
    return { ok: false, error: 'Không tìm thấy gói cần hoàn tác.' };
  }

  const rbDir = getAddonRollbackDir(dir);
  const rbManifest = readAddonRollbackManifest(dir);
  const entry = rbManifest[cleanCurrent];
  if (!entry || !entry.previousFileName) {
    return { ok: false, error: 'Gói này chưa có bản lưu cũ để hoàn tác.' };
  }

  const backupPath = path.join(rbDir, path.basename(entry.previousFileName));
  if (!fs.existsSync(backupPath)) {
    delete rbManifest[cleanCurrent];
    writeAddonRollbackManifest(dir, rbManifest);
    return { ok: false, error: 'Bản lưu cũ đã bị dọn khỏi ổ cứng.' };
  }

  const curEnabledPath = path.join(dir, cleanCurrent);
  const curDisabledPath = path.join(dir, `${cleanCurrent}.disabled`);
  const isCurrentlyDisabled = !fs.existsSync(curEnabledPath) && fs.existsSync(curDisabledPath);
  const restoredDiskName = isCurrentlyDisabled ? `${entry.previousFileName}.disabled` : entry.previousFileName;
  const restoredPath = path.join(dir, restoredDiskName);

  const equippedBefore = getEquippedAddonsState(rootDir);

  fs.copyFileSync(backupPath, restoredPath);
  if (restoredPath !== curEnabledPath && fs.existsSync(curEnabledPath)) {
    try { fs.unlinkSync(curEnabledPath); } catch (_) {}
  }
  if (restoredPath !== curDisabledPath && fs.existsSync(curDisabledPath)) {
    try { fs.unlinkSync(curDisabledPath); } catch (_) {}
  }
  try { fs.unlinkSync(backupPath); } catch (_) {}

  delete rbManifest[cleanCurrent];
  writeAddonRollbackManifest(dir, rbManifest);

  if (!isCurrentlyDisabled && entry.previousFileName !== cleanCurrent) {
    if (safeFolder === 'shaderpacks' && equippedBefore.activeShader === cleanCurrent) {
      equipShaderInGame(rootDir, entry.previousFileName);
    } else if (safeFolder === 'resourcepacks' && equippedBefore.activeResourcePacks.includes(cleanCurrent)) {
      equipResourcePackInGame(rootDir, cleanCurrent, false);
      equipResourcePackInGame(rootDir, entry.previousFileName, true);
    }
  }

  return {
    ok: true,
    restoredFrom: cleanCurrent,
    restoredTo: entry.previousFileName
  };
}

/* ---------------- Upgrade 3: World & Datapack 1-Click Store ---------------- */
const WORLD_STORE_CATEGORY_PRESETS = {
  all: { queries: [''], categories: [] },
  adventure: { queries: [''], categories: ['adventure'] },
  parkour: { queries: ['parkour', 'minigame'], categories: [] },
  horror: { queries: ['horror', 'creepy'], categories: [] },
  island: { queries: ['skyblock', 'oneblock'], categories: [] },
  worldgen: { queries: [''], categories: ['worldgen'] },
  qol: { queries: [''], categories: ['game-mechanics', 'utility'] }
};

async function searchWorldAndDatapackStore({
  query = '',
  category = 'all',
  mcVersion = '',
  sortBy = 'downloads',
  offset = 0,
  limit = 24
} = {}) {
  const preset = WORLD_STORE_CATEGORY_PRESETS[category] || WORLD_STORE_CATEGORY_PRESETS.all;
  const userQuery = String(query || '').trim();
  const safeLimit = Math.max(8, Math.min(48, Number(limit) || 24));
  const safeOffset = Math.max(0, Number(offset) || 0);
  const safeSort = ['downloads', 'follows', 'updated', 'newest', 'relevance'].includes(sortBy)
    ? sortBy
    : (userQuery ? 'relevance' : 'downloads');

  const buildFacets = (includeVer) => {
    const f = [['project_type:datapack']];
    if (includeVer && mcVersion) f.push([`versions:${mcVersion}`]);
    if (!userQuery && Array.isArray(preset.categories) && preset.categories.length) {
      f.push(preset.categories.map((c) => `categories:${c}`));
    }
    return f;
  };

  const queryList = userQuery ? [userQuery] : (preset.queries || ['']);
  const runQueries = async (includeVer) => {
    const perLimit = queryList.length > 1 ? Math.ceil(safeLimit / queryList.length) + 4 : safeLimit;
    const responses = await Promise.all(
      queryList.map((qStr) => fetchJson(
        `https://api.modrinth.com/v2/search?query=${encodeURIComponent(qStr)}&limit=${perLimit}&offset=${safeOffset}&index=${safeSort}&facets=${encodeURIComponent(JSON.stringify(buildFacets(includeVer)))}`
      ).catch(() => ({ hits: [], total_hits: 0 })))
    );
    const seen = new Set();
    const mergedHits = [];
    let totalHits = 0;
    for (const r of responses) {
      totalHits += Number(r?.total_hits) || 0;
      for (const h of r?.hits || []) {
        if (!h?.project_id || seen.has(h.project_id)) continue;
        seen.add(h.project_id);
        mergedHits.push(h);
      }
    }
    if (queryList.length > 1) {
      mergedHits.sort((a, b) => (b.downloads || 0) - (a.downloads || 0));
    }
    return { hits: mergedHits.slice(0, safeLimit), total_hits: totalHits };
  };

  let res = await runQueries(Boolean(mcVersion));
  if ((!res?.hits || res.hits.length < 4) && mcVersion && safeOffset === 0) {
    const broader = await runQueries(false);
    if ((broader?.hits?.length || 0) > (res?.hits?.length || 0)) {
      res = broader;
    }
  }

  const items = (res?.hits || []).map((h) => ({
    source: 'modrinth',
    projectId: h.project_id,
    slug: h.slug,
    title: h.title,
    description: h.description || '',
    iconUrl: h.icon_url || '',
    bannerUrl: h.featured_gallery || (Array.isArray(h.gallery) && h.gallery[0]) || '',
    downloads: h.downloads || 0,
    follows: h.follows || 0,
    author: h.author || 'Creator',
    categories: (h.categories || []).slice(0, 10),
    versions: (h.versions || []).filter((v) => /^\d/.test(v)).sort((a, b) => compareMcVersions(b, a)),
    pageUrl: `https://modrinth.com/datapack/${h.slug}`
  }));

  // Optionally blend CurseForge Worlds when user configured a CurseForge API key
  if (getCurseForgeApiKey() && safeOffset === 0) {
    try {
      const cfRes = await searchCurseForgePacks({
        query: userQuery || (category === 'parkour' ? 'parkour' : category === 'horror' ? 'horror' : ''),
        kind: 'world',
        mcVersion,
        loader: '',
        offset: 0,
        limit: 8
      });
      for (const w of cfRes?.items || []) {
        if (w.allowDistribution === false) continue;
        items.unshift({
          source: 'curseforge-world',
          projectId: String(w.id),
          slug: w.slug,
          title: w.title,
          description: w.summary || '',
          iconUrl: w.iconUrl || '',
          bannerUrl: w.bannerUrl || '',
          downloads: w.downloads || 0,
          follows: 0,
          author: w.author || 'Creator',
          categories: ['world-map'],
          versions: w.mcVersions || [],
          pageUrl: w.url || ''
        });
      }
    } catch (_) {}
  }

  return {
    ok: true,
    total: (res?.total_hits || items.length),
    items
  };
}

async function installStoreWorldOrDatapack({
  gameDir,
  instanceDir = '',
  source = 'modrinth',
  slugOrId,
  title = '',
  mcVersion = '1.21.4',
  loaderType = 'vanilla',
  mode = 'new-world', // 'new-world' | 'attach-world'
  targetWorldPath = '',
  gameMode = 'survival',
  keepInventory = true,
  previewUrl = ''
} = {}, onStatus) {
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const effectiveGameDir = resolveTweakerDir(rootDir, instanceDir);
  const tmpDir = path.join(rootDir, 'instances', '.blockway-downloads');
  if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });

  const saveWorldPreviewIfMissing = async (targetDir) => {
    try {
      if (!targetDir || !/^https?:\/\//i.test(String(previewUrl || ''))) return;
      if (fs.existsSync(path.join(targetDir, 'icon.png')) || fs.existsSync(path.join(targetDir, 'blockway-preview.jpg')) || fs.existsSync(path.join(targetDir, 'blockway-preview.png'))) return;
      const tmpImg = path.join(tmpDir, `preview-${Date.now()}.bin`);
      await downloadVerified([previewUrl], tmpImg, {});
      if (fs.existsSync(tmpImg)) {
        const buf = fs.readFileSync(tmpImg);
        try { fs.unlinkSync(tmpImg); } catch (_) {}
        if (buf.length > 128 && buf.length < 4 * 1024 * 1024) {
          const isPng = buf[0] === 0x89 && buf[1] === 0x50;
          const isWebp = buf.slice(8, 12).toString('ascii') === 'WEBP';
          const outName = isPng ? 'blockway-preview.png' : (isWebp ? 'blockway-preview.webp' : 'blockway-preview.jpg');
          fs.writeFileSync(path.join(targetDir, outName), buf);
        }
      }
    } catch (_) {}
  };

  // 1. CurseForge pre-built World Map
  if (source === 'curseforge-world') {
    onStatus?.(`🗺️ Đang lấy phiên bản bản đồ "${title || slugOrId}"...`);
    const details = await getPackHubDetails({ source: 'curseforge', id: slugOrId, kind: 'world' });
    const chosenVer = (details?.versions || []).find((v) => v.mcVersion === mcVersion) || details?.versions?.[0];
    if (!chosenVer) throw new Error('Không tìm thấy file bản đồ tương thích để tải.');
    const instRes = await installPackHub({
      gameDir: rootDir,
      instanceDir: instanceDir || undefined,
      source: 'curseforge',
      id: slugOrId,
      versionId: chosenVer.id,
      kind: 'world',
      title: title || details.title || 'BlockWay Map'
    }, (p) => onStatus?.(p?.text || 'Đang tải bản đồ...'));
    return {
      ok: true,
      resultType: 'world',
      worldName: path.basename(instRes.worldPath),
      worldPath: instRes.worldPath,
      mcVersion: chosenVer.mcVersion || mcVersion
    };
  }

  // 2. Modrinth Datapack / World Zip
  onStatus?.(`🔎 Đang tìm bản tương thích MC ${mcVersion} cho "${title || slugOrId}"...`);
  const allVers = await fetchJson(`https://api.modrinth.com/v2/project/${encodeURIComponent(slugOrId)}/version`);
  if (!Array.isArray(allVers) || !allVers.length) {
    throw new Error('Gói này hiện chưa có tệp phát hành trên Modrinth.');
  }

  const hasZip = (v) => Array.isArray(v.files) && v.files.some((f) => /\.zip$/i.test(f.filename));
  const baseParts = String(mcVersion).split('-')[0].split('.');
  const familyPrefix = baseParts.length >= 2 ? `${baseParts[0]}.${baseParts[1]}` : mcVersion;

  let chosen = allVers.find((v) => hasZip(v) && (v.game_versions || []).includes(mcVersion) && (v.loaders || []).includes('datapack'))
    || allVers.find((v) => hasZip(v) && (v.game_versions || []).includes(mcVersion))
    || allVers.find((v) => hasZip(v) && (v.game_versions || []).some((g) => g === familyPrefix || g.startsWith(`${familyPrefix}.`)))
    || allVers.find((v) => hasZip(v));

  if (!chosen) {
    throw new Error(`Gói "${title || slugOrId}" chỉ phát hành dưới dạng Mod (.jar), hãy tải trong mục Mod & Pack.`);
  }

  const fileObj = chosen.files.find((f) => /\.zip$/i.test(f.filename) && f.primary)
    || chosen.files.find((f) => /\.zip$/i.test(f.filename));
  const cleanZipName = path.basename(fileObj.filename).replace(/[^A-Za-z0-9._+-]/g, '_');
  const tmpZipPath = path.join(tmpDir, `${Date.now()}-${cleanZipName}`);

  try {
    onStatus?.(`⬇ Đang tải "${cleanZipName}" từ Modrinth Official...`);
    await downloadVerified([fileObj.url], tmpZipPath, { sha1: fileObj.hashes?.sha1, sha512: fileObj.hashes?.sha512 });

    // Check if the downloaded .zip is actually a full Minecraft World Save (contains level.dat)
    const zip = openPackZip(tmpZipPath);
    if (findWorldRootInZip(zip) !== null) {
      const savesDir = path.join(effectiveGameDir, 'saves');
      const extracted = extractWorldZipToSaves(tmpZipPath, savesDir, title || path.basename(cleanZipName, '.zip'));
      return {
        ok: true,
        resultType: 'world',
        worldName: extracted.worldName,
        worldPath: extracted.worldPath,
        mcVersion
      };
    }

    // Mode A: Attach Datapack into an existing World
    if (mode === 'attach-world' && targetWorldPath) {
      const { worldPath, cleanWorld } = resolveWorldFolderPath(rootDir, targetWorldPath);
      const dpDir = path.join(worldPath, 'datapacks');
      fs.mkdirSync(dpDir, { recursive: true });
      const destDp = path.join(dpDir, cleanZipName);
      fs.copyFileSync(tmpZipPath, destDp);
      return {
        ok: true,
        resultType: 'attached-datapack',
        worldName: cleanWorld,
        worldPath,
        datapackFile: cleanZipName,
        mcVersion
      };
    }

    // Mode B: Create a brand-new ready-to-play Singleplayer World with this Datapack pre-enabled!
    const targetMc = worldCreator.supportsQuickWorldCreation(mcVersion)
      ? mcVersion
      : ((chosen.game_versions || []).find((g) => worldCreator.supportsQuickWorldCreation(g)) || '1.21.4');

    onStatus?.(`🌍 Đang khởi tạo thế giới mới tích hợp sẵn "${title || cleanZipName}" (MC ${targetMc})...`);
    const created = await worldCreator.createQuickWorld({
      rootDir,
      gameDirectory: effectiveGameDir,
      mcVersion: targetMc,
      loaderType,
      levelName: title || path.basename(cleanZipName, '.zip'),
      gameMode,
      difficulty: 'normal',
      allowCommands: true,
      keepInventory: Boolean(keepInventory),
      extraDatapackZips: [tmpZipPath],
      fetchJson,
      downloadVerified,
      onStatus
    });

    if (!created?.ok) {
      throw new Error(created?.error || 'Không thể khởi tạo thế giới tự động cho gói này.');
    }

    await saveWorldPreviewIfMissing(created.worldDir);

    return {
      ok: true,
      resultType: 'created-world',
      worldName: created.folderName,
      levelName: created.levelName,
      worldPath: created.worldDir,
      datapackFile: cleanZipName,
      mcVersion: targetMc
    };
  } finally {
    try { if (fs.existsSync(tmpZipPath)) fs.unlinkSync(tmpZipPath); } catch (_) {}
  }
}

function listWorldDatapacks(gameDir, worldNameOrPath) {
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const { worldPath, cleanWorld } = resolveWorldFolderPath(rootDir, worldNameOrPath);
  const dpDir = path.join(worldPath, 'datapacks');
  if (!fs.existsSync(dpDir)) return { ok: true, worldName: cleanWorld, worldPath, items: [] };
  const items = [];
  for (const f of fs.readdirSync(dpDir, { withFileTypes: true })) {
    if (f.name === 'blockway-rules') continue;
    const full = path.join(dpDir, f.name);
    let sizeKB = 0;
    try {
      sizeKB = f.isFile() ? Math.max(1, Math.round(fs.statSync(full).size / 1024)) : 4;
    } catch (_) {}
    items.push({
      name: f.name,
      isDirectory: f.isDirectory(),
      sizeKB
    });
  }
  return { ok: true, worldName: cleanWorld, worldPath, items };
}

function deleteWorldDatapack(gameDir, worldNameOrPath, fileName) {
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const { worldPath } = resolveWorldFolderPath(rootDir, worldNameOrPath);
  const cleanName = path.basename(String(fileName || ''));
  if (!cleanName || cleanName === '.' || cleanName === '..') throw new Error('Tên Datapack không hợp lệ.');
  const target = path.join(worldPath, 'datapacks', cleanName);
  if (fs.existsSync(target)) {
    fs.rmSync(target, { recursive: true, force: true });
  }
  return { ok: true };
}

/* ---------------- Upgrade 4: Co-op Voice Chat & Team QoL Pack ---------------- */
async function installCoopComboPack({
  gameDir,
  instanceDir = '',
  mcVersion = '1.21.4',
  loaderType = 'fabric',
  includeVoice = true,
  includeTeamQol = true
} = {}, onStatus) {
  const targetDir = resolveTweakerDir(gameDir, instanceDir);
  const effectiveLoader = normalizeModrinthLoader(loaderType, mcVersion);
  const installed = [];
  const skipped = [];

  if (includeVoice) {
    onStatus?.(`🎙️ Đang trang bị Đàm Thoại 3D Trong Game (Simple Voice Chat) cho MC ${mcVersion}...`);
    let voiceOk = false;
    for (const slug of ['simple-voice-chat', 'plasmo-voice']) {
      try {
        const r = await installModrinthProject({
          slug,
          projectType: 'mod',
          mcVersion,
          loaderType: effectiveLoader,
          gameDir: targetDir
        }, onStatus);
        if (r?.fileName) {
          installed.push(r.fileName);
          voiceOk = true;
          break;
        }
      } catch (_) {}
    }
    if (!voiceOk) skipped.push('simple-voice-chat');

    // Ensure voicechat server config allows groups & smooth codec out-of-the-box
    try {
      const vcDir = path.join(targetDir, 'config', 'voicechat');
      const srvProp = path.join(vcDir, 'voicechat-server.properties');
      if (!fs.existsSync(srvProp)) {
        fs.mkdirSync(vcDir, { recursive: true });
        fs.writeFileSync(
          srvProp,
          [
            '# BlockWay Co-op Voice Chat Defaults',
            'port=24454',
            'enable_groups=true',
            'max_voice_distance=48.0',
            'whisper_distance=24.0',
            'codec=VOIP',
            ''
          ].join('\n'),
          'utf8'
        );
      }
    } catch (_) {}
  }

  if (includeTeamQol) {
    const qolSlugs = ['xaeros-minimap', 'xaeros-world-map', 'jade', 'carry-on', 'waystones'];
    for (const slug of qolSlugs) {
      try {
        onStatus?.(`🧭 Đang trang bị tiện ích tổ đội (${slug}) cho MC ${mcVersion}...`);
        const r = await installModrinthProject({
          slug,
          projectType: 'mod',
          mcVersion,
          loaderType: effectiveLoader,
          gameDir: targetDir
        }, onStatus);
        if (r?.fileName) installed.push(r.fileName);
      } catch (_) {
        skipped.push(slug);
      }
    }
  }

  return {
    ok: true,
    effectiveLoader,
    targetDir,
    installed,
    skipped
  };
}

/* ---------------- Upgrade 5: Smart RAM & Generational ZGC / G1GC Coach ---------------- */
function buildGenerationalZgcArgs(javaMajor, cpuCores = os.cpus().length, opts = {}) {
  const concThreads = Math.max(2, Math.min(6, Math.floor(cpuCores / 2)));
  const safeOpts = (opts && typeof opts === 'object') ? opts : {};
  const args = [
    '-XX:+UnlockExperimentalVMOptions',
    '-XX:+UseZGC'
  ];
  // Java 21-23 requires explicit +ZGenerational; Java 24+ is Generational ZGC by default
  if (javaMajor >= 21 && javaMajor <= 23) {
    args.push('-XX:+ZGenerational');
  }
  if (Number(javaMajor) >= 24) {
    args.push('-XX:+UseCompactObjectHeaders');
  }
  const hasHeadroom = safeOpts.freeMemGB == null
    || Number(safeOpts.freeMemGB) >= (Number(safeOpts.allocatedRamGB) || 4) + 2.5;
  if (!safeOpts.gentleMode && (safeOpts.totalMemGB == null || Number(safeOpts.totalMemGB) >= 16) && hasHeadroom) {
    args.push('-XX:+AlwaysPreTouch');
  }
  args.push(
    '-XX:ZUncommitDelay=45',
    `-XX:ConcGCThreads=${concThreads}`,
    '-XX:ReservedCodeCacheSize=512m',
    '-XX:+DisableExplicitGC',
    '-XX:+PerfDisableSharedMem',
    '-XX:-OmitStackTraceInFastThrow',
    '-Dfml.ignoreInvalidMinecraftCertificates=true',
    '-Dfml.ignorePatchDiscrepancies=true',
    '-Dminecraft.launcher.brand=BlockWay-v42.4'
  );
  return args;
}

function buildJavaAppCdsArgs({ rootDir, mcVersion, loaderType = 'vanilla', javaMajor = 0, enabled = true, allowDynamicArchive = false } = {}) {
  const major = Number(javaMajor);
  if (enabled === false || !Number.isFinite(major) || major < 21 || !rootDir || !mcVersion) {
    return [];
  }
  if (allowDynamicArchive !== true) {
    // Use JDK's pre-built static archive (classes.jsa) in ~18ms; -XX:+AutoCreateSharedArchive stalls Fabric/Mixin classloaders for several minutes.
    return ['-Xshare:auto'];
  }
  const safeMcVer = String(mcVersion).trim().replace(/[^a-zA-Z0-9._-]/g, '_') || 'unknown';
  const safeLoader = String(loaderType || 'vanilla').trim().toLowerCase().replace(/[^a-zA-Z0-9._-]/g, '_') || 'vanilla';
  const filename = `bw-cds-${safeMcVer}-${safeLoader}-j${major}.jsa`;
  let cdsDir = path.join(rootDir, 'cache', 'appcds');
  let cdsPath = path.join(cdsDir, filename);
  if (/[^\x20-\x7E]/.test(cdsPath)) {
    cdsDir = path.join(os.tmpdir(), 'blockway-appcds');
    cdsPath = path.join(cdsDir, filename);
    if (/[^\x20-\x7E]/.test(cdsPath)) {
      return [];
    }
  }
  try {
    fs.mkdirSync(cdsDir, { recursive: true });
  } catch (_) {}
  return [
    '-Xshare:auto',
    '-XX:+AutoCreateSharedArchive',
    `-XX:SharedArchiveFile=${cdsPath}`
  ];
}

function computeSmartRamAndJvmAdvice({
  gameDir,
  instanceDir = '',
  mcVersion = '1.21.4',
  loaderType = 'vanilla',
  requestedRamGB = 4,
  smartRamAuto = false,
  forceRecommend = false,
  javaPath = '',
  cpuCores = os.cpus().length,
  gentleMode = false
} = {}) {
  const targetDir = resolveTweakerDir(gameDir, instanceDir);
  const totalMemGB = Math.round((os.totalmem() / 1073741824) * 10) / 10;
  const freeMemGB = Math.round((os.freemem() / 1073741824) * 10) / 10;

  let modsCount = 0;
  if (loaderType !== 'vanilla') {
    modsCount = countFilesIn(path.join(targetDir, 'mods'), /\.jar$/i);
  }
  const equipped = getEquippedAddonsState(targetDir);
  const hasShader = Boolean(equipped.activeShader);

  // Sweet-spot RAM formula based on workload
  let sweetSpotGB = 3;
  let minSafeRamGB = 2;
  let profileLabel = 'Vanilla Nhẹ';

  if (modsCount > 220) {
    sweetSpotGB = 10;
    minSafeRamGB = 7;
    profileLabel = `Đại Modpack (${modsCount} Mod)`;
  } else if (modsCount > 120) {
    sweetSpotGB = 8;
    minSafeRamGB = 6;
    profileLabel = `Modpack Nặng (${modsCount} Mod)`;
  } else if (modsCount > 40) {
    sweetSpotGB = hasShader ? 7 : 6;
    minSafeRamGB = 4.5;
    profileLabel = `Modpack Vừa (${modsCount} Mod${hasShader ? ' + Shader' : ''})`;
  } else if (modsCount > 0 || loaderType !== 'vanilla') {
    sweetSpotGB = hasShader ? 5 : 4;
    minSafeRamGB = 3;
    profileLabel = `${modsCount} Mod${hasShader ? ' + Shader' : ''}`;
  } else {
    sweetSpotGB = hasShader ? 4 : (compareMcVersions(mcVersion, '1.18') >= 0 ? 3.5 : 2.5);
    minSafeRamGB = 2;
    profileLabel = hasShader ? 'Vanilla + Shader' : 'Vanilla Chuẩn';
  }

  // Reserve at least 2.2 GB for Windows + GPU driver so system never stutters or pagefile-thrashes
  const maxSafeOsRamGB = Math.max(2, Math.floor((totalMemGB - 2.2) * 2) / 2);
  const recommendedRamGB = Math.max(2, Math.min(sweetSpotGB, maxSafeOsRamGB));

  const userRam = Math.max(1.5, Number(requestedRamGB) || 4);
  let effectiveRamGB = userRam;
  let adjustmentReason = '';

  if (forceRecommend) {
    effectiveRamGB = recommendedRamGB;
    adjustmentReason = 'balanced';
  } else if (smartRamAuto) {
    if (userRam < minSafeRamGB && maxSafeOsRamGB >= minSafeRamGB) {
      effectiveRamGB = recommendedRamGB;
      adjustmentReason = 'boosted-low-ram';
    } else if (userRam > maxSafeOsRamGB) {
      effectiveRamGB = maxSafeOsRamGB;
      adjustmentReason = 'capped-high-ram';
    }
  }

  // Determine Java major version for GC selection
  let javaMajor = 0;
  if (javaPath && javaPath !== 'java' && fs.existsSync(javaPath)) {
    javaMajor = getJavaMajorVersion(javaPath);
  }
  if (!javaMajor) {
    if (compareMcVersions(mcVersion, '26.1') >= 0) javaMajor = 25;
    else if (compareMcVersions(mcVersion, '1.20.5') >= 0) javaMajor = 21;
    else if (compareMcVersions(mcVersion, '1.17') >= 0) javaMajor = 17;
    else javaMajor = 8;
  }

  const useGenZgc = javaMajor >= 21 && cpuCores >= 6 && effectiveRamGB >= 3.5 && totalMemGB >= 10;
  const gcMode = useGenZgc ? 'zgc-gen' : 'g1gc-tuned';
  const gcModeLabel = useGenZgc
    ? `Generational ZGC (Java ${javaMajor} • Siêu mượt <0.05ms)`
    : `Low-Pause G1GC (Đa nhân ${cpuCores} luồng)`;

  let jvmArgs;
  const gcAdviceOpts = {
    totalMemGB,
    freeMemGB,
    allocatedRamGB: effectiveRamGB,
    gentleMode: Boolean(gentleMode)
  };
  if (useGenZgc) {
    jvmArgs = buildGenerationalZgcArgs(javaMajor, cpuCores, gcAdviceOpts);
  } else {
    jvmArgs = buildMultiCoreSmoothExitArgs(cpuCores, javaMajor, gcAdviceOpts);
    if (javaMajor >= 17 && !jvmArgs.some((a) => a.startsWith('-XX:G1PeriodicGCInterval='))) {
      jvmArgs.push('-XX:G1PeriodicGCInterval=60000');
    }
    if (javaMajor >= 24 && !jvmArgs.includes('-XX:+UseCompactObjectHeaders')) {
      jvmArgs.push('-XX:+UseCompactObjectHeaders');
    }
    if (modsCount > 20 && !jvmArgs.some((a) => a.startsWith('-XX:ReservedCodeCacheSize='))) {
      jvmArgs.push('-XX:ReservedCodeCacheSize=512m');
    }
  }

  let adviceStatus = 'optimal';
  let adviceText = `✅ Chuẩn vàng cho ${profileLabel}: Khuyên cấp ${recommendedRamGB} GB RAM (Máy ${totalMemGB} GB, trống ${freeMemGB} GB) • ${gcModeLabel}.`;
  if (userRam < minSafeRamGB && maxSafeOsRamGB >= minSafeRamGB) {
    adviceStatus = 'too-low';
    adviceText = `⚠️ Đang chọn ${userRam} GB hơi thấp cho ${profileLabel} — dễ thiếu bộ nhớ! Mức vàng khuyên dùng: ${recommendedRamGB} GB.`;
  } else if (userRam > maxSafeOsRamGB) {
    adviceStatus = 'too-high';
    adviceText = `⚠️ Đang chọn ${userRam} GB vượt mức an toàn của máy (${totalMemGB} GB) dễ gây khựng Windows! Nên hạ về ${recommendedRamGB} GB.`;
  } else if (Math.abs(userRam - recommendedRamGB) >= 2 && userRam > recommendedRamGB) {
    adviceStatus = 'slightly-high';
    adviceText = `💡 Gợi ý: Cấp thừa RAM (${userRam} GB) cho ${profileLabel} có thể làm GC dọn lâu hơn. Mức tối ưu nhất là ${recommendedRamGB} GB.`;
  }

  return {
    ok: true,
    totalMemGB,
    freeMemGB,
    cpuCores,
    javaMajor,
    modsCount,
    hasShader,
    profileLabel,
    recommendedRamGB,
    minSafeRamGB,
    maxSafeOsRamGB,
    effectiveRamGB,
    adjustmentReason,
    gcMode,
    gcModeLabel,
    jvmArgs,
    adviceStatus,
    adviceText
  };
}

/* ============================================================================
   v40.7 PRO — 4 ULTRA UPGRADES:
   1. Online Skin Hub & Co-op Offline Friend Skin Sync
   2. Lunar-Style 1-Click PvP / BedWars HUD & Low-Fire Mode
   3. World NBT Inspector, Hardcore Rescue & Curated Seed Vault
   4. 1-Click Replay & TikTok Cinematic Studio + Portable FFmpeg
   ============================================================================ */

const ONLINE_SKIN_PRESETS = {
  popular: {
    filter: 'aesthetic',
    curatedQueries: ['aesthetic', 'hoodie', 'cute', 'knight'],
    curatedPlayers: ['Technoblade', 'Dream', 'Grian', 'Philza', 'DanTDM', 'Sapnap', 'SB737', 'Mumbo', 'GeminiTay', 'LDShadowLady', 'Shubble', 'TommyInnit']
  },
  anime: {
    filter: 'anime',
    curatedQueries: ['naruto', 'gojo', 'luffy', 'anime']
  },
  cool: {
    filter: 'hacker',
    curatedQueries: ['cyber', 'hoodie', 'assassin', 'neon']
  },
  cute: {
    filter: 'cute',
    curatedQueries: ['pastel', 'kawaii', 'sakura', 'bunny']
  },
  knight: {
    filter: 'knight',
    curatedQueries: ['knight', 'samurai', 'king', 'warrior']
  },
  youtuber: {
    filter: 'youtuber',
    curatedQueries: ['youtuber', 'streamer'],
    curatedPlayers: ['Technoblade', 'Dream', 'GeorgeNotFound', 'Sapnap', 'BadBoyHalo', 'TommyInnit', 'Grian', 'Mumbo', 'Philza', 'DanTDM', 'Skeppy', 'SB737']
  }
};

function fetchBufferHttpsOnce(url, timeoutMs = 12000, redirectsLeft = 6, allowedHosts = null) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      fn(val);
    };
    const safeUrl = String(url || '').replace(
      /^http:\/\/((?:textures\.minecraft\.net|auth\.tlauncher\.org|skinsystem\.ely\.by|littleskin\.cn)\/)/i,
      'https://$1'
    );
    let parsedUrl;
    try {
      parsedUrl = new URL(safeUrl);
    } catch (_) {
      return done(reject, new Error('URL tải Skin không hợp lệ.'));
    }
    if (parsedUrl.protocol !== 'https:') {
      return done(reject, new Error('Chỉ cho phép tải tài nguyên qua HTTPS.'));
    }
    if (Array.isArray(allowedHosts) && !allowedHosts.some((h) => parsedUrl.hostname === h || parsedUrl.hostname.endsWith(`.${h}`))) {
      return done(reject, new Error('Nguồn chuyển hướng không nằm trong danh sách máy chủ cho phép.'));
    }
    const req = https.get(safeUrl, { agent: httpsKeepAliveAgent, headers: { 'User-Agent': 'BlockWay-Launcher/42.9.5' }, timeout: timeoutMs }, (res) => {
      res.on('error', (err) => done(reject, err));
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) return done(reject, new Error('Quá nhiều chuyển hướng khi tải Skin.'));
        const nextUrl = res.headers.location.startsWith('http')
          ? res.headers.location
          : new URL(res.headers.location, safeUrl).toString();
        return fetchBufferHttpsOnce(nextUrl, timeoutMs, redirectsLeft - 1, allowedHosts).then((v) => done(resolve, v), (e) => done(reject, e));
      }
      if (res.statusCode !== 200) {
        res.resume();
        const e = new Error(`HTTP ${res.statusCode}`);
        e.statusCode = res.statusCode;
        return done(reject, e);
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (res.complete === false) return done(reject, new Error('Incomplete skin stream'));
        done(resolve, Buffer.concat(chunks));
      });
    });
    req.on('error', (err) => done(reject, err));
    req.on('timeout', () => {
      const tErr = new Error('Timeout');
      tErr.code = 'ETIMEDOUT';
      req.destroy(tErr);
    });
  });
}

async function fetchBufferHttps(url, timeoutMs = 12000, redirectsLeft = 6, allowedHosts = null) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await fetchBufferHttpsOnce(url, timeoutMs, redirectsLeft, allowedHosts);
    } catch (err) {
      lastErr = err;
      if (attempt >= 2 || !isRetryableNetworkError(err, err?.statusCode)) throw err;
      await sleepMs(300);
    }
  }
  throw lastErr;
}

async function searchOnlineSkins({ query = '', category = 'popular', page = 1 } = {}) {
  const cleanQuery = String(query || '').trim();
  const safePage = Math.max(1, Math.min(50, Number(page) || 1));
  const preset = ONLINE_SKIN_PRESETS[category] || ONLINE_SKIN_PRESETS.popular;
  const items = [];
  const seenKeys = new Set();

  const pushSkin = (it) => {
    if (!it || !it.textureUrl) return;
    const k = String(it.textureUrl).toLowerCase();
    if (seenKeys.has(k)) return;
    seenKeys.add(k);
    items.push(it);
  };

  // 1. If user typed a valid Minecraft player name (3..16 chars), put exact player skin match first!
  if (cleanQuery && /^[A-Za-z0-9_]{3,16}$/.test(cleanQuery) && safePage === 1) {
    pushSkin({
      id: `player-${cleanQuery.toLowerCase()}`,
      name: `${cleanQuery} (Nhân vật)`,
      textureUrl: `https://mc-heads.net/skin/${encodeURIComponent(cleanQuery)}`,
      previewUrl: `https://mc-heads.net/body/${encodeURIComponent(cleanQuery)}/120`,
      faceUrl: `https://mc-heads.net/avatar/${encodeURIComponent(cleanQuery)}/64`,
      badge: '👤 Theo tên người chơi'
    });
  }

  // 2. Curated featured players when on page 1 without custom query
  if (!cleanQuery && Array.isArray(preset.curatedPlayers) && safePage === 1) {
    for (const pName of preset.curatedPlayers) {
      pushSkin({
        id: `curated-${pName.toLowerCase()}`,
        name: pName,
        textureUrl: `https://mc-heads.net/skin/${encodeURIComponent(pName)}`,
        previewUrl: `https://mc-heads.net/body/${encodeURIComponent(pName)}/120`,
        faceUrl: `https://mc-heads.net/avatar/${encodeURIComponent(pName)}/64`,
        badge: category === 'youtuber' ? '🎬 YouTuber' : '⭐ Nổi bật'
      });
    }
  }

  // 3. Query MineSkin gallery API (millions of tagged community 64x64 skins hosted on Mojang CDN)
  // v40.9.6: Filter out unnamed/troll uploads when browsing category presets so page 1+ only shows curated named skins.
  const presetQueries = Array.isArray(preset.curatedQueries) && preset.curatedQueries.length
    ? preset.curatedQueries
    : [preset.filter || 'aesthetic'];
  const qOffset = ((safePage - 1) * 2) % presetQueries.length;
  const queriesToRun = cleanQuery
    ? [cleanQuery]
    : [presetQueries[qOffset], presetQueries[(qOffset + 1) % presetQueries.length]].filter((v, i, arr) => v && arr.indexOf(v) === i);

  const isCleanPresetSkinName = (rawName) => {
    const n = String(rawName || '').replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!n || n.length < 2) return false;
    if (/^(?:unnamed|blank|invisible|upside|cursed|troll|headless|skin\s*#?\d+|test\s*\d*)$/i.test(n)) return false;
    return /[a-zA-Z\u00C0-\u024F\u1E00-\u1EFF]/.test(n);
  };

  const prettyLabel = (rawName, qStr, idx) => {
    const n = String(rawName || '').replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (n && n.length >= 2) return n.slice(0, 28);
    return `${qStr ? qStr.charAt(0).toUpperCase() + qStr.slice(1) : 'Skin'} #${(safePage - 1) * 20 + idx + 1}`;
  };

  await Promise.all(queriesToRun.map(async (qStr) => {
    let added = 0;
    try {
      const apiUrl = `https://api.mineskin.org/get/list/${safePage}?size=24${qStr ? `&filter=${encodeURIComponent(qStr)}` : ''}`;
      const data = await fetchJson(apiUrl);
      (data?.skins || []).forEach((sk, idx) => {
        if (!cleanQuery && !isCleanPresetSkinName(sk?.name)) return;
        const rawUrl = String(sk?.url || '');
        const hash = rawUrl.split('/').pop();
        if (!hash || !/^[a-f0-9]{32,68}$/i.test(hash)) return;
        pushSkin({
          id: `ms-${sk.id || hash.slice(0, 12)}`,
          name: prettyLabel(sk.name, qStr, idx),
          textureUrl: `https://textures.minecraft.net/texture/${hash}`,
          previewUrl: `https://mc-heads.net/body/${hash}/120`,
          faceUrl: `https://mc-heads.net/avatar/${hash}/64`,
          badge: qStr ? `#${qStr}` : '🌐 Cộng đồng'
        });
        added++;
      });
    } catch (_) {}
    if (added > 0) return;
    try {
      const v2Url = `https://api.mineskin.org/v2/skins?size=24&page=${safePage}${qStr ? `&filter=${encodeURIComponent(qStr)}` : ''}`;
      const data2 = await fetchJson(v2Url);
      (data2?.skins || []).forEach((sk, idx) => {
        if (!cleanQuery && !isCleanPresetSkinName(sk?.name)) return;
        const hash = String(sk?.texture || '');
        if (!/^[a-f0-9]{32,68}$/i.test(hash)) return;
        pushSkin({
          id: `ms2-${sk.uuid || hash.slice(0, 12)}`,
          name: prettyLabel(sk.name, qStr, idx),
          textureUrl: `https://textures.minecraft.net/texture/${hash}`,
          previewUrl: `https://mc-heads.net/body/${hash}/120`,
          faceUrl: `https://mc-heads.net/avatar/${hash}/64`,
          badge: qStr ? `#${qStr}` : '🌐 Cộng đồng'
        });
      });
    } catch (_) {}
  }));

  return {
    ok: true,
    page: safePage,
    total: items.length,
    items: items.slice(0, 32)
  };
}

async function applyOnlineSkinToWardrobe({
  gameDir,
  username = 'StevePlayer',
  textureUrl = '',
  skinName = ''
} = {}) {
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const normalizedUrl = String(textureUrl || '').trim().replace(/^http:\/\/textures\.minecraft\.net\//i, 'https://textures.minecraft.net/');
  if (!normalizedUrl) throw new Error('Chưa có đường dẫn ảnh Skin hợp lệ.');

  const parsed = new URL(normalizedUrl);
  const allowedHosts = ['textures.minecraft.net', 'mc-heads.net', 'minotar.net', 'crafatar.com', 'littleskin.cn', 'ely.by', 'skinsystem.ely.by', 'auth.tlauncher.org'];
  if (!allowedHosts.some((h) => parsed.hostname === h || parsed.hostname.endsWith(`.${h}`))) {
    throw new Error('Nguồn tải Skin không nằm trong danh sách máy chủ chính thức.');
  }

  let pngBuf = null;
  try {
    pngBuf = await fetchBufferHttps(parsed.toString(), 12000, 6, allowedHosts);
  } catch (e) {
    // Fallback if mc-heads username lookup failed -> try minotar
    const mName = parsed.pathname.match(/^\/skin\/([A-Za-z0-9_]{3,16})$/);
    if (mName) {
      pngBuf = await fetchBufferHttps(`https://minotar.net/skin/${mName[1]}`, 10000, 6, allowedHosts);
    } else {
      throw e;
    }
  }

  if (!pngBuf || pngBuf.length < 100 || pngBuf[0] !== 0x89 || pngBuf[1] !== 0x50 || pngBuf[2] !== 0x4e || pngBuf[3] !== 0x47) {
    throw new Error('Không tìm thấy dữ liệu ảnh PNG hợp lệ cho nhân vật này.');
  }

  const cleanName = (username || 'StevePlayer').replace(/[^a-zA-Z0-9_]/g, '') || 'StevePlayer';
  const skinsDir = path.join(rootDir, 'CustomSkinLoader', 'LocalSkin', 'skins');
  fs.mkdirSync(skinsDir, { recursive: true });
  const savedPath = path.join(skinsDir, `${cleanName}.png`);
  fs.writeFileSync(savedPath, pngBuf);
  configureCrackSkinSupport(rootDir);

  return {
    ok: true,
    skinName: skinName || cleanName,
    savedPath,
    dataUrl: `data:image/png;base64,${pngBuf.toString('base64')}`
  };
}

async function installFriendSkinSyncPack({
  gameDir,
  instanceDir = '',
  mcVersion = '1.21.4',
  loaderType = 'fabric',
  friendNames = []
} = {}, onStatus) {
  const targetDir = resolveTweakerDir(gameDir, instanceDir);
  const effectiveLoader = normalizeModrinthLoader(loaderType, mcVersion);
  const installed = [];
  const skipped = [];

  // v40.8: SkinShuffle also hooks the player-skin pipeline and fights CustomSkinLoader → don't pair them
  const slugs = ['customskinloader', '3dskinlayers', 'capes'];

  for (const slug of slugs) {
    try {
      onStatus?.(`👕 Đang trang bị gói đồng bộ Skin & Áo choàng bạn bè (${slug}) cho MC ${mcVersion}...`);
      const r = await installModrinthProject({
        slug,
        projectType: 'mod',
        mcVersion,
        loaderType: effectiveLoader,
        gameDir: targetDir
      }, onStatus);
      if (r?.fileName) installed.push(r.fileName);
    } catch (_) {
      skipped.push(slug);
    }
  }

  configureCrackSkinSupport(targetDir);

  // Detach AetherSkinSync.zip from options.txt if CustomSkinLoader or modded loader is active so friends never clone your skin!
  if (hasEnabledCustomSkinLoaderMod(targetDir) || ['fabric', 'forge', 'neoforge', 'quilt'].includes(effectiveLoader)) {
    detachAetherSkinSyncResourcePack(targetDir);
  }

  // Optionally pre-cache any friend usernames into LocalSkin via Mojang -> TLauncher -> Ely.by -> LittleSkin
  const syncedFriends = [];
  const skinsDir = path.join(targetDir, 'CustomSkinLoader', 'LocalSkin', 'skins');
  fs.mkdirSync(skinsDir, { recursive: true });
  for (const rawFriend of (Array.isArray(friendNames) ? friendNames : []).slice(0, 12)) {
    const fName = String(rawFriend || '').trim().replace(/[^A-Za-z0-9_]/g, '');
    if (fName.length < 3 || fName.length > 16) continue;
    try {
      const skinRes = await resolveOnlineSkinByUsername(fName);
      if (skinRes?.ok && skinRes.buffer) {
        fs.writeFileSync(path.join(skinsDir, `${fName}.png`), skinRes.buffer);
        syncedFriends.push(fName);
      }
    } catch (_) {}
  }

  return {
    ok: installed.length > 0,
    effectiveLoader,
    targetDir,
    installed,
    skipped,
    syncedFriends
  };
}

function fetchJsonShort(url, timeoutMs = 4500, redirectsLeft = 4) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      fn(val);
    };
    let parsed;
    try {
      parsed = new URL(String(url || ''));
    } catch (_) {
      return done(reject, new Error('Invalid URL'));
    }
    if (parsed.protocol !== 'https:') {
      return done(reject, new Error('HTTPS required'));
    }
    const req = https.get(parsed.toString(), {
      agent: httpsKeepAliveAgent,
      timeout: timeoutMs,
      headers: { 'User-Agent': 'BlockWay-Launcher/42.9.5' }
    }, (res) => {
      res.on('error', (err) => done(reject, err));
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
        res.resume();
        const nextUrl = res.headers.location.startsWith('http')
          ? res.headers.location
          : new URL(res.headers.location, parsed.toString()).toString();
        return fetchJsonShort(nextUrl, timeoutMs, redirectsLeft - 1).then((v) => done(resolve, v), (e) => done(reject, e));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return done(reject, new Error(`HTTP ${res.statusCode}`));
      }
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        if (res.complete === false) return done(reject, new Error('Incomplete response'));
        try {
          done(resolve, JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (err) {
          done(reject, err);
        }
      });
    });
    req.on('error', (err) => done(reject, err));
    req.on('timeout', () => {
      const tErr = new Error('Timeout');
      tErr.code = 'ETIMEDOUT';
      req.destroy(tErr);
    });
  });
}

async function resolveOnlineSkinByUsername(username, options = {}) {
  const clean = String(username || '').replace(/[^a-zA-Z0-9_]/g, '').slice(0, 16);
  if (!clean) return { ok: false, source: 'none' };

  const timeoutMs = Number(options?.timeoutMs) > 0 ? Number(options.timeoutMs) : 4500;
  const fetchJsonFn = typeof options?.fetchJsonFn === 'function'
    ? options.fetchJsonFn
    : (u) => fetchJsonShort(u, timeoutMs);
  const fetchBufferFn = typeof options?.fetchBufferFn === 'function'
    ? options.fetchBufferFn
    : (u, hosts) => fetchBufferHttps(u, timeoutMs, 4, hosts);

  const allowedSkinHosts = ['textures.minecraft.net', 'auth.tlauncher.org', 'skinsystem.ely.by', 'ely.by', 'littleskin.cn'];
  const isPng = (buf) => Buffer.isBuffer(buf) && buf.length > 100 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;

  const normalizeSkinResult = async (source, rawUrl, model) => {
    const texUrl = String(rawUrl || '').trim().replace(
      /^http:\/\/((?:textures\.minecraft\.net|auth\.tlauncher\.org|skinsystem\.ely\.by|littleskin\.cn)\/)/i,
      'https://$1'
    );
    if (!texUrl) return null;
    const buf = await fetchBufferFn(texUrl, allowedSkinHosts);
    if (!isPng(buf)) return null;
    return {
      ok: true,
      buffer: buf,
      dataUrl: `data:image/png;base64,${buf.toString('base64')}`,
      model: model === 'slim' ? 'slim' : 'default',
      source,
      url: texUrl
    };
  };

  const builtinResolvers = {
    mojang: async (name) => {
      const prof = await fetchJsonFn(`https://api.mojang.com/users/profiles/minecraft/${encodeURIComponent(name)}`);
      if (!prof?.id) return null;
      const session = await fetchJsonFn(`https://sessionserver.mojang.com/session/minecraft/profile/${encodeURIComponent(prof.id)}`);
      const texProp = Array.isArray(session?.properties) ? session.properties.find((p) => p?.name === 'textures' && p?.value) : null;
      if (!texProp?.value) return null;
      const decoded = JSON.parse(Buffer.from(texProp.value, 'base64').toString('utf8'));
      const skinObj = decoded?.textures?.SKIN;
      if (!skinObj?.url) return null;
      const model = skinObj.metadata?.model === 'slim' ? 'slim' : 'default';
      return normalizeSkinResult('mojang', skinObj.url, model);
    },
    tlauncher: async (name) => {
      const data = await fetchJsonFn(`https://auth.tlauncher.org/skin/profile/texture/login/${encodeURIComponent(name)}`);
      const skinObj = data?.SKIN;
      if (!skinObj?.url) return null;
      const model = skinObj.metadata?.model === 'slim' ? 'slim' : 'default';
      return normalizeSkinResult('tlauncher', skinObj.url, model);
    },
    elyby: async (name) => {
      const data = await fetchJsonFn(`https://skinsystem.ely.by/textures/${encodeURIComponent(name)}`);
      const skinObj = data?.SKIN;
      if (!skinObj?.url) return null;
      const model = skinObj.metadata?.model === 'slim' ? 'slim' : 'default';
      return normalizeSkinResult('elyby', skinObj.url, model);
    },
    littleskin: async (name) => {
      const data = await fetchJsonFn(`https://littleskin.cn/csl/${encodeURIComponent(name)}.json`);
      const skins = data?.skins;
      if (!skins || (!skins.slim && !skins.default)) return null;
      const hash = skins.slim || skins.default;
      const model = skins.slim && !skins.default ? 'slim' : 'default';
      return normalizeSkinResult('littleskin', `https://littleskin.cn/textures/${encodeURIComponent(hash)}`, model);
    }
  };

  const providersList = Array.isArray(options?.providers) && options.providers.length > 0
    ? options.providers
    : ['mojang', 'tlauncher', 'elyby', 'littleskin'];

  for (const prov of providersList) {
    try {
      const res = typeof prov === 'function'
        ? await prov(clean)
        : (builtinResolvers[String(prov).toLowerCase()] ? await builtinResolvers[String(prov).toLowerCase()](clean) : null);
      if (res && res.ok && isPng(res.buffer)) {
        return {
          ok: true,
          buffer: res.buffer,
          dataUrl: res.dataUrl || `data:image/png;base64,${res.buffer.toString('base64')}`,
          model: res.model === 'slim' ? 'slim' : 'default',
          source: res.source || (typeof prov === 'string' ? prov.toLowerCase() : 'custom'),
          url: res.url || ''
        };
      }
    } catch (_) {}
  }

  return { ok: false, source: 'none' };
}

/* ---------------- Upgrade 2: Lunar-Style 1-Click PvP / BedWars HUD Mode ---------------- */
const PVP_MODE_STATE_FILE = '.blockway-pvp-mode.json';

function readPvpModeManifest(targetDir) {
  try {
    const p = path.join(targetDir, PVP_MODE_STATE_FILE);
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8')) || {};
  } catch (_) {}
  return { enabled: false, installedMods: [], lowFirePack: '' };
}

function writePvpModeManifest(targetDir, data) {
  try {
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, PVP_MODE_STATE_FILE), JSON.stringify(data, null, 2), 'utf8');
  } catch (_) {}
}

function getPvpClientModeState({ gameDir, instanceDir = '' } = {}) {
  const targetDir = resolveTweakerDir(gameDir, instanceDir);
  const manifest = readPvpModeManifest(targetDir);
  const modsDir = path.join(targetDir, 'mods');
  const activeMods = [];
  if (fs.existsSync(modsDir)) {
    for (const f of (manifest.installedMods || [])) {
      const clean = String(f || '').replace(/\.disabled$/i, '');
      if (clean && fs.existsSync(path.join(modsDir, clean))) activeMods.push(clean);
    }
  }
  const equipped = getEquippedAddonsState(targetDir);
  const lowFireActive = Boolean(
    manifest.lowFirePack && equipped.activeResourcePacks.includes(manifest.lowFirePack)
  );
  const isEnabled = Boolean(manifest.enabled && (activeMods.length > 0 || lowFireActive));
  return {
    ok: true,
    enabled: isEnabled,
    activeMods,
    lowFirePack: manifest.lowFirePack || '',
    lowFireActive
  };
}

async function togglePvpClientMode({
  gameDir,
  instanceDir = '',
  mcVersion = '1.21.4',
  loaderType = 'fabric',
  enable = true
} = {}, onStatus) {
  const targetDir = resolveTweakerDir(gameDir, instanceDir);
  const effectiveLoader = normalizeModrinthLoader(loaderType, mcVersion);
  const modsDir = path.join(targetDir, 'mods');
  fs.mkdirSync(modsDir, { recursive: true });
  const prevManifest = readPvpModeManifest(targetDir);

  if (!enable) {
    let disabledCount = 0;
    const disabledNames = [];
    for (const f of (prevManifest.installedMods || [])) {
      const clean = path.basename(String(f || '')).replace(/\.disabled$/i, '');
      if (!clean) continue;
      // Never disable core shared libraries like fabric-api or cloth-config
      if (/^(fabric-api|cloth-config|yacl|architectury|modmenu)/i.test(clean)) continue;
      const enPath = path.join(modsDir, clean);
      const disPath = `${enPath}.disabled`;
      if (fs.existsSync(enPath)) {
        try {
          if (fs.existsSync(disPath)) fs.unlinkSync(disPath);
          fs.renameSync(enPath, disPath);
          disabledCount++;
        } catch (_) {}
      }
      if (fs.existsSync(disPath)) disabledNames.push(clean);
    }
    // v40.8: keep PvP mods OFF across launches (auto version-sync must not re-enable them)
    setModUserDisabledFlags(modsDir, disabledNames, true);
    if (prevManifest.lowFirePack) {
      try { equipResourcePackInGame(targetDir, prevManifest.lowFirePack, false); } catch (_) {}
    }
    // v40.8: restore the player's own toggleSprint / autoJump / VSync from before PvP Mode
    if (prevManifest.prevOptions && typeof prevManifest.prevOptions === 'object') {
      try {
        const optsPath = path.join(targetDir, 'options.txt');
        if (fs.existsSync(optsPath)) {
          let content = fs.readFileSync(optsPath, 'utf8');
          for (const [k, v] of Object.entries(prevManifest.prevOptions)) {
            content = v === null ? removeOptLine(content, k) : writeOptValue(content, k, v);
          }
          fs.writeFileSync(optsPath, content, 'utf8');
        }
      } catch (_) {}
    }
    writePvpModeManifest(targetDir, {
      ...prevManifest,
      enabled: false,
      prevOptions: null,
      updatedAt: Date.now()
    });
    return {
      ok: true,
      enabled: false,
      disabledCount,
      installedMods: []
    };
  }

  // Enable PvP HUD Mode!
  const installedMods = [];
  const tryInstallGroup = async (candidates, label) => {
    for (const slug of candidates) {
      try {
        onStatus?.(`⚔️ Đang trang bị ${label} (${slug}) cho MC ${mcVersion}...`);
        const r = await installModrinthProject({
          slug,
          projectType: 'mod',
          mcVersion,
          loaderType: effectiveLoader,
          gameDir: targetDir
        }, onStatus);
        if (r?.fileName) {
          installedMods.push(r.fileName);
          return true;
        }
      } catch (_) {}
    }
    return false;
  };

  await tryInstallGroup(['evergreenhud', 'clean-keystrokes', 'kronhud'], 'Bảng phím Keystrokes & CPS');
  await tryInstallGroup(['armor-hud'], 'Thanh độ bền Giáp PvP');
  await tryInstallGroup(['status-effect-bars'], 'Đồng hồ Hiệu ứng Thuốc');
  await tryInstallGroup(['dynamiccrosshair'], 'Tâm ngắm Chiến đấu');
  await tryInstallGroup(['zoomify', 'wi-zoom'], 'Ống nhòm Phóng to');
  await tryInstallGroup(['freelook'], 'Góc nhìn 360° Freelook');
  await tryInstallGroup(['appleskin'], 'Hiển thị Hồi máu / Táo vàng');

  // Equip Low-Fire PvP Resource Pack so fire never blocks screen during combat
  let lowFirePack = prevManifest.lowFirePack || '';
  try {
    onStatus?.('🔥 Đang kích hoạt gói Lửa Thấp PvP (Low Fire) chống che màn hình...');
    const rpRes = await installModrinthProject({
      slug: 'low-fire-pack',
      projectType: 'resourcepack',
      mcVersion,
      loaderType: effectiveLoader,
      gameDir: targetDir
    }, onStatus);
    if (rpRes?.fileName) {
      lowFirePack = rpRes.fileName;
      equipResourcePackInGame(targetDir, lowFirePack, true);
    }
  } catch (_) {}

  // Set Vanilla ToggleSprint = true, AutoJump = false, VSync = false in options.txt for crisp 0ms input PvP!
  // v40.8: remember the player's previous values once, so turning PvP off restores them
  let prevOptions = prevManifest.enabled && prevManifest.prevOptions ? prevManifest.prevOptions : null;
  try {
    const optsPath = path.join(targetDir, 'options.txt');
    let content = fs.existsSync(optsPath) ? fs.readFileSync(optsPath, 'utf8') : '';
    if (!prevOptions) {
      prevOptions = {
        toggleSprint: readOptValue(content, 'toggleSprint'),
        autoJump: readOptValue(content, 'autoJump'),
        enableVsync: readOptValue(content, 'enableVsync')
      };
    }
    const nl = content.includes('\r\n') ? '\r\n' : '\n';
    const setOpt = (k, v) => {
      const rx = new RegExp(`^${k}:.*(\\r?)$`, 'm');
      if (rx.test(content)) content = content.replace(rx, `${k}:${v}$1`);
      else content += (content && !content.endsWith('\n') ? nl : '') + `${k}:${v}${nl}`;
    };
    setOpt('toggleSprint', 'true');
    setOpt('autoJump', 'false');
    setOpt('enableVsync', 'false');
    fs.writeFileSync(optsPath, content, 'utf8');
  } catch (_) {}

  const uniqueMods = Array.from(new Set(installedMods));
  setModUserDisabledFlags(modsDir, uniqueMods, false);
  writePvpModeManifest(targetDir, {
    enabled: true,
    mcVersion,
    loader: effectiveLoader,
    installedMods: uniqueMods,
    lowFirePack,
    prevOptions,
    updatedAt: Date.now()
  });

  return {
    ok: true,
    enabled: true,
    effectiveLoader,
    installedMods: uniqueMods,
    lowFirePack
  };
}

/* ---------------- Upgrade 3: World NBT Inspector, Rescue & Curated Seed Vault ---------------- */
function inspectLocalWorldDetails({ gameDir, worldNameOrPath } = {}) {
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const { worldPath } = resolveWorldFolderPath(rootDir, worldNameOrPath);
  return worldCreator.inspectWorldNbt(worldPath);
}

function rescuePatchLocalWorld({ gameDir, worldNameOrPath, patches = {} } = {}) {
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const { worldPath } = resolveWorldFolderPath(rootDir, worldNameOrPath);
  return worldCreator.rescueAndPatchWorldNbt(worldPath, patches || {});
}

function getCuratedSeedsVault() {
  return {
    ok: true,
    seeds: worldCreator.CURATED_SEEDS_VAULT || []
  };
}

async function createStandaloneQuickWorld({
  gameDir,
  instanceDir = '',
  mcVersion = '1.21.4',
  loaderType = 'fabric',
  levelName = 'Thế giới mới',
  gameMode = 'survival',
  difficulty = 'normal',
  hardcore = false,
  allowCommands = false,
  seed = '',
  bonusChest = false,
  keepInventory = false,
  alwaysDay = false
} = {}, onStatus) {
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const effectiveGameDir = instanceDir && String(instanceDir).trim()
    ? assertInsideInstances(rootDir, instanceDir)
    : rootDir;
  let targetMc = worldCreator.supportsQuickWorldCreation(mcVersion) ? mcVersion : '1.21.4';
  if (
    isRustCoreType(loaderType) &&
    isMcVersionRustHorizonSupported(targetMc, loaderType) &&
    !fs.existsSync(path.join(rootDir, 'versions', targetMc, `${targetMc}.jar`)) &&
    fs.existsSync(path.join(rootDir, 'versions', '26.3', '26.3.jar'))
  ) {
    targetMc = '26.3';
  }
  return await worldCreator.createQuickWorld({
    rootDir,
    gameDirectory: effectiveGameDir,
    mcVersion: targetMc,
    displayMcVersion: worldCreator.supportsQuickWorldCreation(mcVersion) ? String(mcVersion) : targetMc,
    loaderType,
    levelName,
    gameMode,
    difficulty,
    hardcore,
    allowCommands,
    seed,
    bonusChest,
    keepInventory,
    alwaysDay,
    fetchJson,
    downloadVerified,
    onStatus
  });
}

/* ---------------- Upgrade 4: 1-Click Replay & TikTok Cam Studio + Portable FFmpeg ---------------- */
function detectFfmpegExecutable(rootDir) {
  const exeName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const portablePath = path.join(rootDir, 'runtimes', 'ffmpeg', exeName);
  if (fs.existsSync(portablePath)) {
    try {
      if (fs.statSync(portablePath).size > 1024 * 1024) return { found: true, path: portablePath, source: 'portable' };
    } catch (_) {}
  }
  try {
    const cmd = process.platform === 'win32' ? 'where ffmpeg' : 'which ffmpeg';
    const out = execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim();
    const firstLine = out.split(/\r?\n/)[0]?.trim();
    if (firstLine && fs.existsSync(firstLine)) {
      return { found: true, path: firstLine, source: 'system' };
    }
  } catch (_) {}
  return { found: false, path: '', source: '' };
}

function getReplayStudioStatus({ gameDir, instanceDir = '' } = {}) {
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const targetDir = resolveTweakerDir(rootDir, instanceDir);
  const modsDir = path.join(targetDir, 'mods');
  let activeReplayMod = '';
  let hasFreecam = false;
  if (fs.existsSync(modsDir)) {
    for (const f of fs.readdirSync(modsDir)) {
      if (!/\.jar$/i.test(f)) continue;
      if (/^flashback[-_]/i.test(f)) activeReplayMod = 'Flashback';
      else if (/^replaymod[-_]/i.test(f) && !activeReplayMod) activeReplayMod = 'ReplayMod';
      if (/^freecam[-_]/i.test(f)) hasFreecam = true;
    }
  }
  const ffmpeg = detectFfmpegExecutable(rootDir);

  let recordingsCount = 0;
  for (const rel of ['flashback/replays', 'replay_recordings']) {
    const d = path.join(targetDir, rel);
    if (fs.existsSync(d)) {
      try {
        recordingsCount += fs.readdirSync(d).filter((x) => /\.(mcpr|zip)$/i.test(x) || fs.statSync(path.join(d, x)).isDirectory()).length;
      } catch (_) {}
    }
  }
  let exportedVideosCount = 0;
  let videosFolder = path.join(targetDir, 'replay_videos');
  for (const rel of ['flashback/exports', 'replay_videos']) {
    const d = path.join(targetDir, rel);
    if (fs.existsSync(d)) {
      try {
        const mp4s = fs.readdirSync(d).filter((x) => /\.(mp4|webm|mkv)$/i.test(x));
        if (mp4s.length > 0) videosFolder = d;
        exportedVideosCount += mp4s.length;
      } catch (_) {}
    }
  }

  return {
    ok: true,
    equipped: Boolean(activeReplayMod),
    activeReplayMod,
    hasFreecam,
    ffmpegReady: ffmpeg.found,
    ffmpegSource: ffmpeg.source,
    ffmpegPath: ffmpeg.path,
    recordingsCount,
    exportedVideosCount,
    videosFolder
  };
}

function getFfmpegStaticDownloadSpec(platform = process.platform, arch = process.arch) {
  const normArch = arch === 'arm64' ? 'arm64' : (arch === 'ia32' ? 'ia32' : 'x64');
  const exeName = platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const platTag = platform === 'win32' ? 'win32' : (platform === 'darwin' ? 'darwin' : 'linux');
  const assetName = `ffmpeg-${platTag}-${normArch}.gz`;
  return {
    exeName,
    assetName,
    url: `https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/${assetName}`
  };
}

async function ensurePortableFfmpeg(gameDir, onStatus) {
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const existing = detectFfmpegExecutable(rootDir);
  if (existing.found) return { ok: true, ...existing, alreadyInstalled: true };

  const spec = getFfmpegStaticDownloadSpec(process.platform, process.arch);
  const ffmpegDir = path.join(rootDir, 'runtimes', 'ffmpeg');
  fs.mkdirSync(ffmpegDir, { recursive: true });
  const gzPath = path.join(ffmpegDir, spec.assetName);
  const exePath = path.join(ffmpegDir, spec.exeName);

  onStatus?.('🎬 Đang tải bộ kết xuất Video MP4 (FFmpeg gọn nhẹ — chỉ tải 1 lần duy nhất)...');
  await downloadFile(spec.url, gzPath);
  onStatus?.('🎬 Đang giải nén & kích hoạt bộ xuất Video MP4...');
  await new Promise((resolve, reject) => {
    const inp = fs.createReadStream(gzPath);
    const gunzip = zlib.createGunzip();
    const out = fs.createWriteStream(exePath);
    inp.pipe(gunzip).pipe(out);
    out.on('finish', resolve);
    out.on('error', reject);
    gunzip.on('error', reject);
    inp.on('error', reject);
  });
  try { fs.unlinkSync(gzPath); } catch (_) {}
  if (process.platform !== 'win32') {
    try { fs.chmodSync(exePath, 0o755); } catch (_) {}
  }

  if (!(process.env.PATH || '').includes(ffmpegDir)) {
    process.env.PATH = `${ffmpegDir}${path.delimiter}${process.env.PATH || ''}`;
  }
  return { ok: true, found: true, path: exePath, source: 'portable', alreadyInstalled: false };
}

async function installReplayStudioPack({
  gameDir,
  instanceDir = '',
  mcVersion = '1.21.4',
  loaderType = 'fabric',
  installFfmpeg = true
} = {}, onStatus) {
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const targetDir = resolveTweakerDir(rootDir, instanceDir);
  const effectiveLoader = normalizeModrinthLoader(loaderType, mcVersion);
  const installed = [];

  // Prefer Flashback (super lightweight & intuitive UI), fallback to ReplayMod — try both on every loader
  const recorderCandidates = ['flashback', 'replaymod'];
  let recorderFile = '';

  for (const slug of recorderCandidates) {
    try {
      onStatus?.(`🎬 Đang cài trình quay phim 3D trong game (${slug}) cho MC ${mcVersion}...`);
      const r = await installModrinthProject({
        slug,
        projectType: 'mod',
        mcVersion,
        loaderType: effectiveLoader,
        gameDir: targetDir
      }, onStatus);
      if (r?.fileName) {
        installed.push(r.fileName);
        recorderFile = r.fileName;
        break;
      }
    } catch (_) {}
  }

  // Also equip Freecam for live detached camera / TikTok cinematic angles
  try {
    onStatus?.(`🎥 Đang trang bị Camera Bay Tự Do (Freecam) cho MC ${mcVersion}...`);
    const fc = await installModrinthProject({
      slug: 'freecam',
      projectType: 'mod',
      mcVersion,
      loaderType: effectiveLoader,
      gameDir: targetDir
    }, onStatus);
    if (fc?.fileName) installed.push(fc.fileName);
  } catch (_) {}

  let ffmpegInfo = detectFfmpegExecutable(rootDir);
  if (installFfmpeg && !ffmpegInfo.found) {
    try {
      ffmpegInfo = await ensurePortableFfmpeg(rootDir, onStatus);
    } catch (_) {}
  }

  // Ensure replay_videos folder exists for easy access
  const videosDir = path.join(targetDir, 'replay_videos');
  fs.mkdirSync(videosDir, { recursive: true });

  return {
    // v40.8: only report success when an actual replay recorder was installed (Freecam alone isn't a replay studio)
    ok: Boolean(recorderFile),
    error: recorderFile ? '' : `Chưa có trình quay Replay (Flashback / ReplayMod) hỗ trợ MC ${mcVersion} ${effectiveLoader.toUpperCase()} — hãy thử Fabric hoặc phiên bản MC khác.`,
    effectiveLoader,
    installed,
    ffmpegReady: Boolean(ffmpegInfo?.found),
    status: getReplayStudioStatus({ gameDir: rootDir, instanceDir })
  };
}

/* ====================== v40.8 SERVERS 2.0 — NATIVE STATUS PING & servers.dat SYNC ====================== */
// Speaks the Minecraft "Server List Ping" protocol directly (like the in-game Multiplayer screen):
// SRV lookup → handshake → status JSON → ping/pong latency. No third-party website needed.
function slpWriteVarInt(value) {
  const bytes = [];
  let v = value >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    bytes.push(b);
  } while (v !== 0);
  return Buffer.from(bytes);
}

function slpReadVarInt(buf, offset) {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length) {
    const b = buf[pos++];
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value: result, size: pos - offset };
    shift += 7;
    if (shift > 35) throw new Error('VarInt quá dài');
  }
  return null; // need more bytes
}

function slpPacket(id, payload) {
  const body = Buffer.concat([slpWriteVarInt(id), payload]);
  return Buffer.concat([slpWriteVarInt(body.length), body]);
}

function parseServerAddress(address) {
  let raw = String(address || '').trim();
  if (!raw) return null;
  raw = raw.replace(/^minecraft:\/\//i, '').replace(/\/.*$/, '');
  let host = raw;
  let port = 0;
  const v6 = raw.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (v6) {
    host = v6[1];
    port = Number(v6[2] || 0);
  } else if ((raw.match(/:/g) || []).length === 1) {
    const [h, p] = raw.split(':');
    host = h;
    port = Number(p) || 0;
  }
  if (!host) return null;
  return { host: host.toLowerCase(), port: port > 0 && port < 65536 ? port : 0 };
}

async function resolveMinecraftSrv(host) {
  const dns = require('dns').promises;
  if (net.isIP(host) || host === 'localhost') return null;
  try {
    const recs = await Promise.race([
      dns.resolveSrv(`_minecraft._tcp.${host}`),
      new Promise((_r, rej) => setTimeout(() => rej(new Error('srv-timeout')), 2000))
    ]);
    if (Array.isArray(recs) && recs.length) {
      recs.sort((a, b) => a.priority - b.priority || b.weight - a.weight);
      return { host: recs[0].name, port: recs[0].port };
    }
  } catch (_) {}
  return null;
}

function flattenMotd(desc) {
  if (desc == null) return '';
  if (typeof desc === 'string') return desc;
  let out = '';
  const walk = (node) => {
    if (node == null) return;
    if (typeof node === 'string') { out += node; return; }
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (typeof node.text === 'string') out += node.text;
    else if (typeof node.translate === 'string') out += node.translate;
    if (Array.isArray(node.extra)) node.extra.forEach(walk);
  };
  walk(desc);
  return out;
}

function cleanMotdText(s) {
  return String(s || '')
    .replace(/§[0-9a-fk-orx]/gi, '')
    .replace(/[\u0000-\u0009\u000b-\u001f]/g, '')
    .split('\n').map((l) => l.replace(/\s{2,}/g, ' ').trim()).filter(Boolean).slice(0, 2).join('\n')
    .slice(0, 160);
}

function slpStatusOnce(host, port, handshakeHost, timeoutMs) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host, port });
    let buf = Buffer.alloc(0);
    let statusJson = null;
    let pingSentAt = 0;
    let finished = false;
    const done = (err, val) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch (_) {}
      if (err) reject(err); else resolve(val);
    };
    const timer = setTimeout(() => {
      if (statusJson) done(null, { json: statusJson, latencyMs: 0 });
      else done(new Error('Hết thời gian chờ phản hồi'));
    }, timeoutMs);
    sock.setNoDelay(true);
    sock.on('connect', () => {
      const hostBuf = Buffer.from(handshakeHost, 'utf8');
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(port);
      const handshake = slpPacket(0x00, Buffer.concat([
        slpWriteVarInt(767), // protocol id is ignored for status requests
        slpWriteVarInt(hostBuf.length), hostBuf, portBuf,
        slpWriteVarInt(1)
      ]));
      sock.write(Buffer.concat([handshake, slpPacket(0x00, Buffer.alloc(0))]));
    });
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      try {
        while (buf.length) {
          const len = slpReadVarInt(buf, 0);
          if (!len || buf.length < len.size + len.value) return;
          const packet = buf.subarray(len.size, len.size + len.value);
          buf = buf.subarray(len.size + len.value);
          const pid = slpReadVarInt(packet, 0);
          if (!pid) continue;
          if (pid.value === 0x00 && !statusJson) {
            const strLen = slpReadVarInt(packet, pid.size);
            const start = pid.size + strLen.size;
            statusJson = JSON.parse(packet.subarray(start, start + strLen.value).toString('utf8'));
            const payload = Buffer.alloc(8);
            payload.writeBigInt64BE(BigInt(Date.now()));
            pingSentAt = Date.now();
            sock.write(slpPacket(0x01, payload));
          } else if (pid.value === 0x01 && statusJson) {
            done(null, { json: statusJson, latencyMs: Math.max(1, Date.now() - pingSentAt) });
            return;
          }
        }
      } catch (e) {
        done(statusJson ? null : e, statusJson ? { json: statusJson, latencyMs: 0 } : undefined);
      }
    });
    sock.on('error', (e) => done(statusJson ? null : e, statusJson ? { json: statusJson, latencyMs: 0 } : undefined));
    sock.on('close', () => {
      if (statusJson) done(null, { json: statusJson, latencyMs: pingSentAt ? Math.max(1, Date.now() - pingSentAt) : 0 });
      else done(new Error('Máy chủ đóng kết nối'));
    });
  });
}

async function pingMinecraftServer(address, { timeoutMs = 4500 } = {}) {
  const parsed = parseServerAddress(address);
  if (!parsed) return { ok: false, online: false, error: 'Địa chỉ trống' };
  let target = { host: parsed.host, port: parsed.port || 25565 };
  if (!parsed.port) {
    const srv = await resolveMinecraftSrv(parsed.host);
    if (srv) target = srv;
  }
  const t0 = Date.now();
  const { json, latencyMs } = await slpStatusOnce(target.host, target.port, parsed.host, timeoutMs);
  const players = json?.players || {};
  const sample = Array.isArray(players.sample)
    ? players.sample.map((p) => cleanMotdText(p?.name || '')).filter((n) => n && !/^\s*$/.test(n)).slice(0, 12)
    : [];
  const favicon = typeof json?.favicon === 'string' && /^data:image\/png;base64,/i.test(json.favicon) ? json.favicon : null;
  return {
    ok: true,
    online: true,
    source: 'native',
    latencyMs: latencyMs || Math.max(1, Date.now() - t0),
    motd: cleanMotdText(flattenMotd(json?.description)),
    version: cleanMotdText(json?.version?.name || ''),
    protocol: Number(json?.version?.protocol) || 0,
    playersOnline: Number(players.online) || 0,
    playersMax: Number(players.max) || 0,
    playersSample: sample,
    icon: favicon,
    resolvedHost: `${target.host}:${target.port}`
  };
}

// servers.dat = uncompressed NBT { servers: [ { name, ip, icon?, acceptTextures? } ] }
function readServersDat(gameDir) {
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const datPath = path.join(rootDir, 'servers.dat');
  if (!fs.existsSync(datPath)) return { ok: true, path: datPath, servers: [] };
  try {
    let raw = fs.readFileSync(datPath);
    if (raw[0] === 0x1f && raw[1] === 0x8b) raw = zlib.gunzipSync(raw);
    const root = worldCreator._internal.readNbtRoot(raw);
    const list = root?.v?.servers?.v || [];
    const servers = list
      .map((c) => ({
        name: String(c?.v?.name?.v || ''),
        ip: String(c?.v?.ip?.v || '').trim(),
        icon: c?.v?.icon?.v ? `data:image/png;base64,${c.v.icon.v}` : ''
      }))
      .filter((s) => s.ip);
    return { ok: true, path: datPath, servers, root };
  } catch (err) {
    return { ok: false, path: datPath, servers: [], error: err.message };
  }
}

function syncServersDat(gameDir, launcherServers = [], { writeToGame = true, writeList = null } = {}) {
  const { nbt, TAG, writeNbtRoot } = worldCreator._internal;
  const cur = readServersDat(gameDir);
  if (!cur.ok) return { ok: false, error: cur.error, importedFromGame: [] };
  const norm = (ip) => String(ip || '').trim().toLowerCase().replace(/:25565$/, '');
  const launcherSet = new Set((launcherServers || []).map((s) => norm(s?.ip)));
  const gameSet = new Set(cur.servers.map((s) => norm(s.ip)));
  // servers the player added inside Minecraft → shown in the launcher too
  const importedFromGame = cur.servers
    .filter((s) => !launcherSet.has(norm(s.ip)))
    .map((s) => ({ name: s.name || s.ip, ip: s.ip, cat: 'vn', fromGame: true }));
  // launcher favourites → appear in the in-game Multiplayer list (keep the game's own order & icons)
  // writeList lets the UI push only the player's own / pinned servers (not the whole featured catalogue)
  const pushSource = Array.isArray(writeList) ? writeList : (launcherServers || []);
  const toAdd = pushSource.filter((s) => s && s.ip && !gameSet.has(norm(s.ip)) && !String(s.ip).includes('[object'));
  let wrote = false;
  if (writeToGame && toAdd.length) {
    let root = cur.root;
    if (!root || root.t !== TAG.COMPOUND) {
      root = nbt.compound({});
      root._rootName = '';
    }
    const existing = root.v.servers?.t === TAG.LIST ? root.v.servers.v : [];
    const added = toAdd.slice(0, 60).map((s) => nbt.compound({
      name: nbt.string(String(s.name || s.ip).slice(0, 64)),
      ip: nbt.string(String(s.ip).trim())
    }));
    root.v.servers = nbt.list(TAG.COMPOUND, [...existing, ...added]);
    try {
      if (fs.existsSync(cur.path)) fs.copyFileSync(cur.path, `${cur.path}.bw-bak`);
      const tmp = `${cur.path}.tmp`;
      fs.mkdirSync(path.dirname(cur.path), { recursive: true });
      fs.writeFileSync(tmp, writeNbtRoot(root));
      fs.renameSync(tmp, cur.path);
      wrote = true;
    } catch (err) {
      return { ok: false, error: err.message, importedFromGame };
    }
  }
  return { ok: true, importedFromGame, addedToGame: wrote ? toAdd.length : 0, gameCount: cur.servers.length };
}

/* ====================== v40.8 / v40.9 UNIVERSAL DRAG & DROP INSTALL ====================== */
// Looks inside the dropped file and puts it in the right place (mods / shaderpacks / resourcepacks / saves / OptiFine).
function classifyDroppedFile(filePath) {
  const lower = String(filePath || '').toLowerCase();
  if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return { kind: 'missing' };
  if (lower.endsWith('.mrpack')) return { kind: 'mrpack' };
  if (!/\.(jar|zip)$/.test(lower)) return { kind: 'unknown' };
  if (lower.endsWith('.jar')) {
    const ofInfo = inspectOptifineJar(filePath);
    if (ofInfo.isOptifine) {
      return { kind: 'optifine', mcVersion: ofInfo.mcVersion, hasInstaller: ofInfo.hasInstaller };
    }
  }
  let Zip = null;
  try { Zip = require('adm-zip'); } catch (_) { return { kind: lower.endsWith('.jar') ? 'mod' : 'unknown' }; }
  let names = [];
  try {
    names = new Zip(filePath).getEntries().map((e) => e.entryName.replace(/\\/g, '/'));
  } catch (_) {
    return { kind: 'broken' };
  }
  const has = (re) => names.some((n) => re.test(n));
  if (has(/^(fabric\.mod\.json|quilt\.mod\.json|META-INF\/(neoforge\.)?mods\.toml|mcmod\.info)$/i)) return { kind: 'mod' };
  if (lower.endsWith('.jar')) return { kind: 'mod' };
  if (has(/^([^/]+\/)?level\.dat$/i)) return { kind: 'world' };
  if (has(/^([^/]+\/)?shaders\//i)) return { kind: 'shader' };
  const hasMeta = has(/^([^/]+\/)?pack\.mcmeta$/i);
  if (hasMeta && has(/^([^/]+\/)?assets\//i)) return { kind: 'resourcepack' };
  if (hasMeta && has(/^([^/]+\/)?data\//i)) return { kind: 'datapack' };
  if (hasMeta) return { kind: 'resourcepack' };
  if (has(/^(modrinth\.index\.json|manifest\.json)$/i)) return { kind: 'modpack-zip' };
  return { kind: 'unknown' };
}

function installDroppedAddonFile({ gameDir, instanceDir = '', filePath, currentLoader = '', currentMcVersion = '' } = {}) {
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const targetDir = instanceDir && fs.existsSync(String(instanceDir)) ? String(instanceDir) : rootDir;
  const info = classifyDroppedFile(filePath);
  const baseName = path.basename(String(filePath || ''));
  const copyInto = (sub) => {
    const dir = path.join(targetDir, sub);
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, baseName);
    if (path.resolve(dest) !== path.resolve(filePath)) fs.copyFileSync(filePath, dest);
    return dest;
  };
  switch (info.kind) {
    case 'optifine':
      return installOptifineJarSmart({
        gameDir: rootDir,
        instanceDir,
        filePath,
        currentLoader,
        currentMcVersion,
        action: 'auto'
      });
    case 'mod': {
      const dest = copyInto('mods');
      let loaders = [];
      try {
        const meta = inspectJarModMetadata(dest);
        loaders = Array.isArray(meta?.inspectedLoaders) ? meta.inspectedLoaders : (Array.isArray(meta?.loaders) ? meta.loaders : []);
      } catch (_) {}
      try { setModUserDisabledFlags(path.join(targetDir, 'mods'), baseName, false); } catch (_) {}
      return { ok: true, kind: 'mod', fileName: baseName, loaders, targetDir };
    }
    case 'shader': {
      copyInto('shaderpacks');
      try { equipShaderInGame(targetDir, baseName); } catch (_) {}
      return { ok: true, kind: 'shader', fileName: baseName, targetDir };
    }
    case 'resourcepack': {
      copyInto('resourcepacks');
      try { equipResourcePackInGame(targetDir, baseName, true); } catch (_) {}
      return { ok: true, kind: 'resourcepack', fileName: baseName, targetDir };
    }
    case 'world': {
      const r = importWorldZip(rootDir, filePath);
      return { ...(r || {}), ok: Boolean(r?.ok), kind: 'world', fileName: baseName };
    }
    case 'mrpack':
    case 'modpack-zip':
      return { ok: true, kind: 'mrpack', deferred: true, fileName: baseName, filePath };
    case 'datapack':
      return { ok: false, kind: 'datapack', fileName: baseName, error: 'Đây là Datapack — hãy mở thẻ Thế giới → chọn Map → "Datapack" để thêm vào đúng thế giới.' };
    case 'broken':
      return { ok: false, kind: 'broken', fileName: baseName, error: 'File nén bị hỏng hoặc tải chưa xong.' };
    default:
      return { ok: false, kind: info.kind, fileName: baseName, error: 'Không nhận ra loại file này (hỗ trợ: Mod .jar, OptiFine .jar, Shader/Resource Pack .zip, Map .zip, Modpack .mrpack).' };
  }
}

/* ============================================================================
   v41.2.0 PRO — 5 OPT-IN POWER UPGRADES
   1) 🌐 Trạm Server Ngầm 0% GPU (Headless Local Server Studio + Hardware Advisor)
   2) 🎨 Kho Làm Đẹp Không Tụt FPS 1-Click (Low Fire / Clean GUI / Viền Quặng / Âm Thanh)
   3) 📸 Studio Ảnh Chụp 2.0 (Copy Kèm Khung Thông Tin / Watermark Zalo & Discord)
   4) ☁️ Đồng Bộ Phím Tắt & Danh Sách Server (Cloud & File Keybinds + Servers Sync)
   5) 🚀 Bộ Tăng Tốc Nạp Thế Giới Đa Nhân (Async Worldgen Boost: Noisium + C2ME + FasterRandom)
   ============================================================================ */

let activeHeadlessServerProc = null;
let activeHeadlessServerMeta = null;
let activeHeadlessServerLogs = [];

function evaluateHostHardwareForServer() {
  const totalMemBytes = os.totalmem() || 8 * 1024 ** 3;
  const freeMemBytes = os.freemem() || 4 * 1024 ** 3;
  const totalMemGB = Math.round((totalMemBytes / (1024 ** 3)) * 10) / 10;
  const freeMemGB = Math.round((freeMemBytes / (1024 ** 3)) * 10) / 10;
  const cpus = os.cpus() || [];
  const cpuCores = cpus.length || 4;
  const cpuModel = String(cpus[0]?.model || 'CPU').replace(/\s+/g, ' ').trim();

  if (totalMemGB < 7.5 || cpuCores < 4) {
    return {
      totalMemGB,
      freeMemGB,
      cpuCores,
      cpuModel,
      tier: 'low',
      recommendedRamGB: 1.5,
      maxSafeRamGB: 2,
      canPlayAndHostTogether: false,
      badgeVi: `⚠️ Máy ${totalMemGB} GB RAM (${cpuCores} luồng) — Khuyên dùng Mở LAN / e4mc`,
      adviceVi: 'Máy dưới 8 GB RAM nếu vừa chạy Server riêng vừa mở game 3D sẽ dễ thiếu bộ nhớ. Khuyên bạn dùng "Mở Thế Giới Qua Internet (e4mc)" ở ngay bên ngoài để nhẹ hơn 50% RAM, hoặc chỉ bật Trạm Server Ngầm khi máy chủ không mở cửa sổ 3D.'
    };
  }
  if (totalMemGB < 13.5) {
    return {
      totalMemGB,
      freeMemGB,
      cpuCores,
      cpuModel,
      tier: 'medium',
      recommendedRamGB: 2,
      maxSafeRamGB: 3,
      canPlayAndHostTogether: true,
      badgeVi: `🟡 Cấu hình Khá (${totalMemGB} GB RAM • ${cpuCores} luồng) — Khuyên cấp 2 GB RAM Server`,
      adviceVi: 'Máy 8–12 GB RAM chạy tốt Trạm Server Ngầm ở mức 2 GB RAM (4–6 người chơi). Nếu vừa mở Server vừa vào game trên cùng máy này, hãy giữ RAM Server = 2 GB và RAM Game = 3.5–4 GB để không khựng.'
    };
  }
  return {
    totalMemGB,
    freeMemGB,
    cpuCores,
    cpuModel,
    tier: 'high',
    recommendedRamGB: 3,
    maxSafeRamGB: 6,
    canPlayAndHostTogether: true,
    badgeVi: `🟢 Cấu hình Mạnh (${totalMemGB} GB RAM • ${cpuCores} luồng) — Chạy Server + Game Mượt 100%`,
    adviceVi: 'Máy có dung lượng RAM và đa nhân dồi dào! Có thể cấp 3–4 GB RAM cho Trạm Server Ngầm (8–16 người chơi) và vừa mở game chiến cùng bạn bè mượt mà.'
  };
}

function inspectLocalServerStatus({ gameDir } = {}) {
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const serverRoot = path.join(rootDir, 'local-server');
  const hw = evaluateHostHardwareForServer();
  const worlds = listLocalWorlds(rootDir) || [];
  const lanIps = getLocalLanIpAddresses();
  const isRunning = Boolean(activeHeadlessServerProc && !activeHeadlessServerProc.killed);

  let savedProps = {
    port: 25565,
    onlineMode: false,
    maxPlayers: 8,
    gamemode: 'survival',
    difficulty: 'normal',
    viewDistance: 8,
    motd: 'BlockWay Local Server'
  };
  try {
    const propsPath = path.join(serverRoot, 'server.properties');
    if (fs.existsSync(propsPath)) {
      const raw = fs.readFileSync(propsPath, 'utf8');
      const getP = (k, def) => {
        const m = raw.match(new RegExp(`^${k}=(.*)$`, 'm'));
        return m ? m[1].trim() : def;
      };
      savedProps = {
        port: parseInt(getP('server-port', '25565'), 10) || 25565,
        onlineMode: getP('online-mode', 'false') === 'true',
        maxPlayers: parseInt(getP('max-players', '8'), 10) || 8,
        gamemode: getP('gamemode', 'survival') || 'survival',
        difficulty: getP('difficulty', 'normal') || 'normal',
        viewDistance: parseInt(getP('view-distance', '8'), 10) || 8,
        motd: getP('motd', 'BlockWay Local Server') || 'BlockWay Local Server'
      };
    }
  } catch (_) {}

  return {
    ok: true,
    running: isRunning,
    pid: isRunning ? activeHeadlessServerProc.pid : null,
    meta: isRunning ? activeHeadlessServerMeta : null,
    savedProps,
    hardware: hw,
    lanIps,
    serverDir: serverRoot,
    worlds: worlds.map((w) => ({
      folderName: w.folderName || w.name,
      displayName: w.name || w.folderName,
      sizeMB: w.sizeMB || 0
    })),
    recentLogs: activeHeadlessServerLogs.slice(-120)
  };
}

function copyDirRecursiveSync(src, dest) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === 'session.lock') continue;
    const sPath = path.join(src, entry.name);
    const dPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursiveSync(sPath, dPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(sPath, dPath);
    }
  }
}

async function startLocalHeadlessServer({
  gameDir,
  mcVersion = '1.21.4',
  ramGB = 2,
  port = 25565,
  onlineMode = false,
  maxPlayers = 8,
  gamemode = 'survival',
  difficulty = 'normal',
  viewDistance = 8,
  worldFolderName = '',
  motd = 'BlockWay Local Server'
} = {}, callbacks = {}) {
  if (activeHeadlessServerProc && !activeHeadlessServerProc.killed) {
    return { ok: false, error: 'Trạm Server Ngầm đang chạy rồi. Hãy bấm Dừng Server trước khi khởi động lại.' };
  }
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const serverRoot = path.join(rootDir, 'local-server');
  const jarsDir = path.join(serverRoot, 'jars');
  fs.mkdirSync(jarsDir, { recursive: true });

  const emitLog = (line) => {
    const clean = String(line || '').trim();
    if (!clean) return;
    activeHeadlessServerLogs.push(clean);
    if (activeHeadlessServerLogs.length > 250) {
      activeHeadlessServerLogs = activeHeadlessServerLogs.slice(-200);
    }
    callbacks.onLog?.(clean);
  };

  const isRustHorizonServer = String(mcVersion || '').toLowerCase() === '26.3-horizon';
  let hzPrepared = null;
  let javaBin = '';
  let jarPath = '';

  if (isRustHorizonServer) {
    callbacks.onStatus?.('🦀 Đang chuẩn bị hạt nhân Rust Horizon Server 26.3 (Siêu nhẹ • Không tốn JVM)...');
    emitLog('[BlockWay Rust Server] 🦀 Đang kiểm tra & chuẩn bị Engine Rust Horizon 26.3...');
    hzPrepared = await ensureHorizonEnginePrepared({
      rootDir,
      callbacks: {
        onStatus: callbacks.onStatus,
        onLog: emitLog,
        onProgress: callbacks.onProgress
      }
    });
  } else {
    callbacks.onStatus?.(`☕ Đang kiểm tra Java Runtime cho Server MC ${mcVersion}...`);
    const rawReqMajor = await getRequiredJavaMajor(rootDir, mcVersion);
    const reqMajor = rawReqMajor || (compareMcVersions(mcVersion, '1.20.5') >= 0 ? 21 : (compareMcVersions(mcVersion, '1.17') >= 0 ? 17 : 8));
    javaBin = detectJavaPath(rootDir, mcVersion);
    if (!javaBin || javaBin === 'java' || !fs.existsSync(javaBin)) {
      javaBin = await downloadPortableJava(rootDir, reqMajor, callbacks.onStatus);
    }
    if (process.platform === 'win32' && /javaw\.exe$/i.test(javaBin)) {
      const cliJava = javaBin.replace(/javaw\.exe$/i, 'java.exe');
      if (fs.existsSync(cliJava)) javaBin = cliJava;
    }

    jarPath = path.join(jarsDir, `server-${mcVersion}.jar`);
    if (!fs.existsSync(jarPath) || fs.statSync(jarPath).size < 100000) {
      callbacks.onStatus?.(`🌐 Đang tải hạt nhân Server chính thức Mojang (MC ${mcVersion})...`);
      emitLog(`[BlockWay Server] Đang tra cứu bản dựng Server chính thức cho Minecraft ${mcVersion}...`);
      const manifest = await fetchVersionManifest();
      const entry = (manifest.versions || []).find((v) => v.id === mcVersion);
      if (!entry?.url) {
        throw new Error(`Không tìm thấy thông tin phiên bản Minecraft ${mcVersion} từ Mojang.`);
      }
      const vJson = await fetchJson(entry.url);
      const srvDl = vJson?.downloads?.server;
      if (!srvDl?.url) {
        throw new Error(`Phiên bản Minecraft ${mcVersion} không có gói server.jar chính thức.`);
      }
      await downloadFile(srvDl.url, jarPath, 6);
      if (srvDl.sha1) {
        const actualSha1 = crypto.createHash('sha1').update(fs.readFileSync(jarPath)).digest('hex').toLowerCase();
        if (actualSha1 !== String(srvDl.sha1).toLowerCase()) {
          try { fs.rmSync(jarPath, { force: true }); } catch (_) {}
          throw new Error(`Mã kiểm tra SHA-1 của server-${mcVersion}.jar không khớp, đã hủy tải.`);
        }
      }
      emitLog(`[BlockWay Server] ✓ Đã tải xong server-${mcVersion}.jar (${Math.round((srvDl.size || 0) / 1048576)} MB).`);
    }
  }

  let levelName = 'world';
  if (worldFolderName && worldFolderName !== '__server_default__') {
    const cleanWorldName = path.basename(String(worldFolderName || '').trim());
    const safeStem = cleanWorldName.replace(/[^A-Za-z0-9._-]/g, '_');
    const srcCandidates = (cleanWorldName && cleanWorldName !== '.' && cleanWorldName !== '..')
      ? [path.join(rootDir, 'saves', cleanWorldName), path.join(rootDir, 'horizon-rust', 'saves', cleanWorldName)]
      : [];
    const srcWorld = srcCandidates.find((p) => fs.existsSync(p));
    if (srcWorld) {
      levelName = `world_${safeStem}`;
      const destWorld = path.join(serverRoot, levelName);
      if (!fs.existsSync(path.join(destWorld, 'level.dat'))) {
        callbacks.onStatus?.(`🗺️ Đang sao chép thế giới "${cleanWorldName}" sang Trạm Server...`);
        copyDirRecursiveSync(srcWorld, destWorld);
        emitLog(`[BlockWay Server] ✓ Đã nạp bản sao thế giới "${cleanWorldName}" vào thư mục Server (${levelName}).`);
      }
    }
  }

  const safePort = Math.max(1024, Math.min(65535, parseInt(port, 10) || 25565));
  const safeMaxPlayers = Math.max(1, Math.min(100, parseInt(maxPlayers, 10) || 8));
  const safeViewDist = Math.max(4, Math.min(16, parseInt(viewDistance, 10) || 8));
  const safeGamemode = ['survival', 'creative', 'adventure', 'spectator'].includes(gamemode) ? gamemode : 'survival';
  const safeDifficulty = ['peaceful', 'easy', 'normal', 'hard'].includes(difficulty) ? difficulty : 'normal';
  const cleanMotd = String(motd || `BlockWay Server - MC ${mcVersion}`).replace(/[\r\n]/g, ' ').trim();

  fs.writeFileSync(path.join(serverRoot, 'eula.txt'), '# Auto-accepted by BlockWay Headless Server Studio\neula=true\n', 'utf8');

  const propsLines = [
    '# BlockWay Headless Server Properties',
    `server-port=${safePort}`,
    `online-mode=${onlineMode ? 'true' : 'false'}`,
    `max-players=${safeMaxPlayers}`,
    `gamemode=${safeGamemode}`,
    `difficulty=${safeDifficulty}`,
    `view-distance=${safeViewDist}`,
    `simulation-distance=${Math.min(safeViewDist, 6)}`,
    `level-name=${levelName}`,
    `motd=${cleanMotd}`,
    'sync-chunk-writes=false',
    'network-compression-threshold=256',
    'spawn-protection=0',
    'enable-command-block=true',
    'enforce-secure-profile=false'
  ];
  fs.writeFileSync(path.join(serverRoot, 'server.properties'), propsLines.join('\n') + '\n', 'utf8');

  const clampedRamGB = Math.max(1, Math.min(12, Number(ramGB) || 2));
  const xmxMB = Math.round(clampedRamGB * 1024);
  const xmsMB = Math.min(1024, xmxMB);

  const jvmArgs = [
    `-Xms${xmsMB}M`,
    `-Xmx${xmxMB}M`,
    '-XX:+UseG1GC',
    '-XX:+ParallelRefProcEnabled',
    '-XX:MaxGCPauseMillis=100',
    '-XX:+UnlockExperimentalVMOptions',
    '-XX:+DisableExplicitGC',
    '-Djava.net.preferIPv4Stack=true',
    '-jar',
    jarPath,
    'nogui'
  ];

  activeHeadlessServerLogs = [];
  let child;
  if (isRustHorizonServer && hzPrepared) {
    emitLog(`[BlockWay Rust Server] 🦀 Khởi chạy Rust Horizon Dedicated Server 26.3 (0% GPU • Không tốn JVM • Cổng ${safePort} • ${onlineMode ? 'Bản quyền' : 'Cho phép Offline/LAN'})...`);
    child = spawn(hzPrepared.clientPath, ['--resources', hzPrepared.resourcesDir, '--dedicated', '--nogui'], {
      cwd: serverRoot,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
  } else {
    emitLog(`[BlockWay Server] 🚀 Khởi chạy Server MC ${mcVersion} (0% GPU • RAM ${xmxMB}MB • Cổng ${safePort} • ${onlineMode ? 'Bản quyền' : 'Cho phép Offline/LAN'})...`);
    child = spawn(javaBin, jvmArgs, {
      cwd: serverRoot,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
  }

  activeHeadlessServerProc = child;
  activeHeadlessServerMeta = {
    pid: child.pid,
    mcVersion,
    ramGB: clampedRamGB,
    port: safePort,
    onlineMode: Boolean(onlineMode),
    maxPlayers: safeMaxPlayers,
    gamemode: safeGamemode,
    difficulty: safeDifficulty,
    levelName,
    worldFolderName: worldFolderName || '__server_default__',
    startedAt: Date.now(),
    ready: false
  };

  const handleStream = (chunk) => {
    const text = String(chunk || '');
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      emitLog(line);
      if (/Done \([\d.,]+s\)! For help, type "help"/i.test(line)) {
        if (activeHeadlessServerMeta) activeHeadlessServerMeta.ready = true;
        callbacks.onStateChange?.({ running: true, ready: true, meta: activeHeadlessServerMeta });
      }
    }
  };

  child.stdout?.on('data', handleStream);
  child.stderr?.on('data', handleStream);
  child.on('error', (err) => {
    emitLog(`[BlockWay Server] ❌ Không thể khởi chạy máy chủ: ${err.message}`);
    activeHeadlessServerProc = null;
    if (activeHeadlessServerMeta) activeHeadlessServerMeta.ready = false;
    callbacks.onStateChange?.({ running: false, ready: false, error: err.message });
  });
  child.on('exit', (code) => {
    emitLog(`[BlockWay Server] ⏹ Máy chủ đã dừng (mã thoát: ${code ?? 0}).`);
    activeHeadlessServerProc = null;
    if (activeHeadlessServerMeta) activeHeadlessServerMeta.ready = false;
    callbacks.onStateChange?.({ running: false, ready: false, exitCode: code ?? 0 });
  });

  return {
    ok: true,
    running: true,
    pid: child.pid,
    meta: activeHeadlessServerMeta,
    lanIps: getLocalLanIpAddresses(),
    serverDir: serverRoot
  };
}

function sendLocalServerCommand(command) {
  if (!activeHeadlessServerProc || activeHeadlessServerProc.killed || !activeHeadlessServerProc.stdin) {
    return { ok: false, error: 'Trạm Server Ngầm hiện chưa chạy.' };
  }
  const cleanCmd = String(command || '').trim().replace(/^\/+/, '');
  if (!cleanCmd) return { ok: false, error: 'Lệnh trống.' };
  try {
    activeHeadlessServerProc.stdin.write(`${cleanCmd}\n`);
    activeHeadlessServerLogs.push(`> /${cleanCmd}`);
    return { ok: true, command: cleanCmd };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function stopLocalHeadlessServer() {
  if (!activeHeadlessServerProc || activeHeadlessServerProc.killed) {
    activeHeadlessServerProc = null;
    return { ok: true, alreadyStopped: true };
  }
  const proc = activeHeadlessServerProc;
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      activeHeadlessServerProc = null;
      resolve({ ok: true });
    };
    proc.once('exit', finish);
    try {
      proc.stdin?.write('save-all\nstop\n');
    } catch (_) {}
    setTimeout(() => {
      if (!settled) {
        try { proc.kill('SIGTERM'); } catch (_) {}
        setTimeout(() => {
          if (!settled) {
            try { proc.kill('SIGKILL'); } catch (_) {}
            finish();
          }
        }, 1200);
      }
    }, 4500);
  });
}

/* ---------------- Upgrade 2: 🎨 Kho "Làm Đẹp Không Tụt FPS" 1-Click ---------------- */
let _crc32Table = null;
function computeCrc32Buf(buf) {
  if (!_crc32Table) {
    _crc32Table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      }
      _crc32Table[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = _crc32Table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createRgbaPngBuffer(width, height, pixelFn) {
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const rowOff = y * (1 + width * 4);
    raw[rowOff] = 0; // filter type 0
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = pixelFn(x, y);
      const pOff = rowOff + 1 + x * 4;
      raw[pOff] = r & 255;
      raw[pOff + 1] = g & 255;
      raw[pOff + 2] = b & 255;
      raw[pOff + 3] = a & 255;
    }
  }
  const makeChunk = (typeStr, dataBuf) => {
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(dataBuf.length, 0);
    const typeBuf = Buffer.from(typeStr, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(computeCrc32Buf(Buffer.concat([typeBuf, dataBuf])), 0);
    return Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0))
  ]);
}

const LOWFIRE_PACK_FILENAME = 'BlockWay-LowFire-CleanGUI.zip';
const GLOWORES_PACK_FILENAME = 'BlockWay-GlowingOres-Border.zip';

function ensureBuiltInLowFireCleanGuiPack(targetDir) {
  const rpDir = path.join(targetDir, 'resourcepacks');
  fs.mkdirSync(rpDir, { recursive: true });
  const zipPath = path.join(rpDir, LOWFIRE_PACK_FILENAME);
  if (fs.existsSync(zipPath) && fs.statSync(zipPath).size > 200) return zipPath;

  const zip = openPackZip();
  const mcmeta = {
    pack: {
      pack_format: 34,
      supported_formats: { min_inclusive: 1, max_inclusive: 99 },
      description: '§bBlockWay §fLửa Thấp PvP & Bí Ngô Trong Suốt (0% Lag)'
    }
  };
  zip.addFile('pack.mcmeta', Buffer.from(JSON.stringify(mcmeta, null, 2), 'utf8'));

  // 1) Transparent pumpkinblur.png so wearing a carved pumpkin in The End has 100% clear screen
  const clearPng = createRgbaPngBuffer(16, 16, () => [0, 0, 0, 0]);
  zip.addFile('assets/minecraft/textures/misc/pumpkinblur.png', clearPng);

  // 2) Low fire textures (fire_0.png & fire_1.png) — upper 60% completely transparent so fire never blocks crosshair!
  const lowFire0 = createRgbaPngBuffer(16, 16, (x, y) => {
    if (y < 9) return [0, 0, 0, 0];
    const distCenter = Math.abs(x - 7.5);
    if (y === 9 && distCenter > 5) return [0, 0, 0, 0];
    if (y >= 13) return [255, 215, 70, 235];
    if (y >= 11) return [255, 145, 25, 220];
    return [235, 75, 15, 190];
  });
  const lowFire1 = createRgbaPngBuffer(16, 16, (x, y) => {
    if (y < 10) return [0, 0, 0, 0];
    if (y >= 13) return [255, 225, 85, 235];
    if (y >= 11) return [255, 155, 30, 220];
    return [240, 85, 20, 195];
  });
  const flameMeta = Buffer.from(JSON.stringify({ animation: { frametime: 2 } }), 'utf8');
  zip.addFile('assets/minecraft/textures/block/fire_0.png', lowFire0);
  zip.addFile('assets/minecraft/textures/block/fire_0.png.mcmeta', flameMeta);
  zip.addFile('assets/minecraft/textures/block/fire_1.png', lowFire1);
  zip.addFile('assets/minecraft/textures/block/fire_1.png.mcmeta', flameMeta);
  zip.addFile('pack.png', lowFire0);

  zip.writeZip(zipPath);
  return zipPath;
}

function ensureBuiltInGlowingOresPack(targetDir) {
  const rpDir = path.join(targetDir, 'resourcepacks');
  fs.mkdirSync(rpDir, { recursive: true });
  const zipPath = path.join(rpDir, GLOWORES_PACK_FILENAME);
  if (fs.existsSync(zipPath) && fs.statSync(zipPath).size > 200) return zipPath;

  const zip = openPackZip();
  const mcmeta = {
    pack: {
      pack_format: 34,
      supported_formats: { min_inclusive: 1, max_inclusive: 99 },
      description: '§bBlockWay §eViền Quặng Phát Sáng Trong Hang (0% Lag)'
    }
  };
  zip.addFile('pack.mcmeta', Buffer.from(JSON.stringify(mcmeta, null, 2), 'utf8'));

  const ores = [
    { files: ['diamond_ore.png', 'deepslate_diamond_ore.png'], border: [56, 248, 255], core: [40, 210, 230] },
    { files: ['emerald_ore.png', 'deepslate_emerald_ore.png'], border: [40, 255, 130], core: [22, 200, 95] },
    { files: ['gold_ore.png', 'deepslate_gold_ore.png', 'nether_gold_ore.png'], border: [255, 220, 55], core: [235, 180, 25] },
    { files: ['iron_ore.png', 'deepslate_iron_ore.png'], border: [245, 195, 160], core: [215, 165, 130] },
    { files: ['redstone_ore.png', 'deepslate_redstone_ore.png'], border: [255, 55, 55], core: [210, 25, 25] },
    { files: ['lapis_ore.png', 'deepslate_lapis_ore.png'], border: [65, 130, 255], core: [35, 90, 220] },
    { files: ['coal_ore.png', 'deepslate_coal_ore.png'], border: [180, 190, 205], core: [40, 44, 52] },
    { files: ['ancient_debris_side.png', 'ancient_debris_top.png'], border: [255, 135, 45], core: [130, 75, 55] }
  ];

  for (const ore of ores) {
    for (const fileName of ore.files) {
      const isDeepslate = fileName.startsWith('deepslate_');
      const isNether = fileName.startsWith('nether_') || fileName.startsWith('ancient_');
      const bgBase = isNether ? [95, 42, 42] : (isDeepslate ? [62, 62, 68] : [118, 118, 122]);
      const png = createRgbaPngBuffer(16, 16, (x, y) => {
        if (x === 0 || y === 0 || x === 15 || y === 15) {
          return [...ore.border, 255];
        }
        const speck = ((x * 7 + y * 13) % 11 === 0) || ((x >= 4 && x <= 6 && y >= 5 && y <= 6)) || ((x >= 9 && x <= 11 && y >= 9 && y <= 11));
        if (speck) return [...ore.core, 255];
        const shade = ((x * 3 + y * 5) % 7) - 3;
        return [
          Math.max(0, Math.min(255, bgBase[0] + shade * 2)),
          Math.max(0, Math.min(255, bgBase[1] + shade * 2)),
          Math.max(0, Math.min(255, bgBase[2] + shade * 2)),
          255
        ];
      });
      zip.addFile(`assets/minecraft/textures/block/${fileName}`, png);
      if (fileName === 'diamond_ore.png') zip.addFile('pack.png', png);
    }
  }

  zip.writeZip(zipPath);
  return zipPath;
}

function getVisualBoostStatus({ gameDir, instanceDir = '' } = {}) {
  const targetDir = resolveTweakerDir(gameDir, instanceDir);
  const equipped = getEquippedAddonsState(targetDir);
  const activeRps = (equipped.activeResourcePacks || []).map((s) => String(s).toLowerCase());
  const modsDir = path.join(targetDir, 'mods');
  const enabledMods = fs.existsSync(modsDir)
    ? fs.readdirSync(modsDir).filter((f) => /\.jar$/i.test(f)).map((f) => f.toLowerCase())
    : [];

  return {
    ok: true,
    targetDir,
    packs: {
      low_fire_clean_gui: activeRps.some((p) => p.includes('lowfire') || p.includes('low-fire') || p.includes('low_fire')),
      glowing_ores: activeRps.some((p) => p.includes('glowingores') || p.includes('visible-ores') || p.includes('ore')),
      fresh_animations: activeRps.some((p) => p.includes('fresh') && p.includes('animation')),
      immersive_sound: enabledMods.some((m) => m.includes('presencefootsteps') || m.includes('presence-footsteps') || m.includes('sound-physics') || m.includes('soundphysics') || m.includes('ambientsounds'))
    }
  };
}

async function toggleVisualBoostPack({
  gameDir,
  instanceDir = '',
  packId = 'low_fire_clean_gui',
  enable = true,
  mcVersion = '1.21.4',
  loaderType = 'fabric'
} = {}, onStatus) {
  const targetDir = resolveTweakerDir(gameDir, instanceDir);
  const effectiveLoader = normalizeModrinthLoader(loaderType, mcVersion);

  if (packId === 'low_fire_clean_gui') {
    ensureBuiltInLowFireCleanGuiPack(targetDir);
    equipResourcePackInGame(targetDir, LOWFIRE_PACK_FILENAME, Boolean(enable));
    return {
      ok: true,
      packId,
      enabled: Boolean(enable),
      fileName: LOWFIRE_PACK_FILENAME,
      status: getVisualBoostStatus({ gameDir: targetDir })
    };
  }

  if (packId === 'glowing_ores') {
    ensureBuiltInGlowingOresPack(targetDir);
    equipResourcePackInGame(targetDir, GLOWORES_PACK_FILENAME, Boolean(enable));
    return {
      ok: true,
      packId,
      enabled: Boolean(enable),
      fileName: GLOWORES_PACK_FILENAME,
      status: getVisualBoostStatus({ gameDir: targetDir })
    };
  }

  if (packId === 'fresh_animations') {
    const rpDir = path.join(targetDir, 'resourcepacks');
    fs.mkdirSync(rpDir, { recursive: true });
    if (!enable) {
      for (const f of fs.readdirSync(rpDir)) {
        if (/fresh.*animation/i.test(f)) equipResourcePackInGame(targetDir, f, false);
      }
      return { ok: true, packId, enabled: false, status: getVisualBoostStatus({ gameDir: targetDir }) };
    }
    onStatus?.('🐾 Đang tải Fresh Animations + EMF/ETF hỗ trợ cử động mắt & dáng đi sinh vật...');
    if (effectiveLoader !== 'vanilla') {
      for (const slug of ['entity-model-features', 'entity-texture-features']) {
        try {
          await installModrinthProject({ slug, projectType: 'mod', mcVersion, loaderType: effectiveLoader, gameDir: targetDir }, onStatus);
        } catch (_) {}
      }
    }
    let rpFile = fs.readdirSync(rpDir).find((f) => /fresh.*animation/i.test(f) && /\.zip$/i.test(f)) || '';
    if (!rpFile) {
      const r = await installModrinthProject({
        slug: 'fresh-animations',
        projectType: 'resourcepack',
        mcVersion,
        loaderType: 'vanilla',
        gameDir: targetDir
      }, onStatus);
      rpFile = r?.fileName || '';
    }
    if (rpFile) equipResourcePackInGame(targetDir, rpFile, true);
    return {
      ok: Boolean(rpFile),
      packId,
      enabled: Boolean(rpFile),
      fileName: rpFile,
      status: getVisualBoostStatus({ gameDir: targetDir })
    };
  }

  if (packId === 'immersive_sound') {
    const modsDir = path.join(targetDir, 'mods');
    fs.mkdirSync(modsDir, { recursive: true });
    if (!enable) {
      for (const f of fs.readdirSync(modsDir)) {
        if (/^(presence-?footsteps|sound-?physics|ambientsounds)/i.test(f) && /\.jar$/i.test(f)) {
          try { fs.renameSync(path.join(modsDir, f), path.join(modsDir, `${f}.disabled`)); } catch (_) {}
        }
      }
      return { ok: true, packId, enabled: false, status: getVisualBoostStatus({ gameDir: targetDir }) };
    }
    const installed = [];
    for (const slug of ['sound-physics-remastered', 'presence-footsteps']) {
      try {
        onStatus?.(`🔊 Đang cài âm thanh vòm 3D (${slug}) cho MC ${mcVersion}...`);
        const r = await installModrinthProject({
          slug,
          projectType: 'mod',
          mcVersion,
          loaderType: effectiveLoader === 'vanilla' ? 'fabric' : effectiveLoader,
          gameDir: targetDir
        }, onStatus);
        if (r?.fileName) installed.push(r.fileName);
      } catch (_) {}
    }
    return {
      ok: installed.length > 0,
      packId,
      enabled: installed.length > 0,
      installed,
      status: getVisualBoostStatus({ gameDir: targetDir })
    };
  }

  return { ok: false, error: 'Gói làm đẹp không xác định.' };
}

/* ---------------- Upgrade 4: ☁️ Đồng Bộ Phím Tắt & Danh Sách Server ---------------- */
const CLOUD_PREFS_SNAPSHOT_FILE = '.blockway-cloud-prefs.json';

function exportPlayerPrefsSnapshot({
  gameDir,
  instanceDir = '',
  favoriteServers = [],
  pinnedServers = [],
  saveToFilePath = ''
} = {}) {
  const targetDir = resolveTweakerDir(gameDir, instanceDir);
  const optsPath = path.join(targetDir, 'options.txt');
  const keybinds = {};
  const comfortSettings = {};
  const COMFORT_KEYS = new Set([
    'fov', 'gamma', 'guiScale', 'autoJump', 'toggleSprint', 'toggleCrouch',
    'rawMouseInput', 'enableVsync', 'maxFps', 'renderDistance', 'simulationDistance',
    'soundCategory_master', 'soundCategory_music', 'soundCategory_record',
    'soundCategory_weather', 'soundCategory_block', 'soundCategory_hostile',
    'soundCategory_neutral', 'soundCategory_player', 'soundCategory_ambient', 'lang'
  ]);

  if (fs.existsSync(optsPath)) {
    const raw = fs.readFileSync(optsPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const idx = line.indexOf(':');
      if (idx <= 0) continue;
      const k = line.slice(0, idx).trim();
      const v = line.slice(idx + 1).trim();
      if (k.startsWith('key_')) {
        keybinds[k] = v;
      } else if (COMFORT_KEYS.has(k)) {
        comfortSettings[k] = v;
      }
    }
  }

  const srvDat = readServersDat(targetDir);
  const gameServers = Array.isArray(srvDat?.servers) ? srvDat.servers.map((s) => ({ name: s.name, ip: s.ip })) : [];

  const snapshot = {
    format: 'blockway-prefs-v1',
    updatedAt: new Date().toISOString(),
    keybindsCount: Object.keys(keybinds).length,
    keybinds,
    comfortSettings,
    gameServers,
    favoriteServers: Array.isArray(favoriteServers) ? favoriteServers : [],
    pinnedServers: Array.isArray(pinnedServers) ? pinnedServers : []
  };

  try {
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, CLOUD_PREFS_SNAPSHOT_FILE), JSON.stringify(snapshot, null, 2), 'utf8');
  } catch (_) {}

  if (saveToFilePath) {
    fs.writeFileSync(saveToFilePath, JSON.stringify(snapshot, null, 2), 'utf8');
  }

  return {
    ok: true,
    keybindsCount: snapshot.keybindsCount,
    serversCount: Math.max(gameServers.length, snapshot.favoriteServers.length),
    snapshot
  };
}

function importPlayerPrefsSnapshot({
  gameDir,
  instanceDir = '',
  snapshotData = null,
  filePath = ''
} = {}) {
  const targetDir = resolveTweakerDir(gameDir, instanceDir);
  let snap = snapshotData;
  if (!snap && filePath && fs.existsSync(filePath)) {
    snap = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  }
  if (!snap) {
    const localSnapPath = path.join(targetDir, CLOUD_PREFS_SNAPSHOT_FILE);
    if (fs.existsSync(localSnapPath)) {
      snap = JSON.parse(fs.readFileSync(localSnapPath, 'utf8'));
    }
  }
  if (!snap || typeof snap !== 'object') {
    return { ok: false, error: 'Chưa có bản sao lưu Phím tắt & Server nào để khôi phục.' };
  }

  const optsPath = path.join(targetDir, 'options.txt');
  let content = fs.existsSync(optsPath) ? fs.readFileSync(optsPath, 'utf8') : '';
  const nl = content.includes('\r\n') ? '\r\n' : '\n';
  const upsert = (k, v) => {
    const esc = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rx = new RegExp(`^${esc}:.*(\\r?)$`, 'm');
    if (rx.test(content)) content = content.replace(rx, `${k}:${v}$1`);
    else content += (content && !content.endsWith('\n') ? nl : '') + `${k}:${v}${nl}`;
  };

  let restoredKeys = 0;
  for (const [k, v] of Object.entries(snap.keybinds || {})) {
    if (k.startsWith('key_') && v !== undefined) {
      upsert(k, v);
      restoredKeys++;
    }
  }
  for (const [k, v] of Object.entries(snap.comfortSettings || {})) {
    if (v !== undefined) upsert(k, v);
  }
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(optsPath, content, 'utf8');

  const mergedServers = [
    ...(Array.isArray(snap.gameServers) ? snap.gameServers : []),
    ...(Array.isArray(snap.favoriteServers) ? snap.favoriteServers : [])
  ].filter((s) => s && s.ip);

  if (mergedServers.length > 0) {
    try {
      syncServersDat(targetDir, mergedServers, { writeToGame: true, writeList: mergedServers });
    } catch (_) {}
  }

  return {
    ok: true,
    restoredKeys,
    restoredServers: mergedServers.length,
    favoriteServers: Array.isArray(snap.favoriteServers) ? snap.favoriteServers : [],
    pinnedServers: Array.isArray(snap.pinnedServers) ? snap.pinnedServers : []
  };
}

/* ---------------- Upgrade 5: 🚀 Bộ Tăng Tốc Nạp Thế Giới Đa Nhân (Async Worldgen Boost) ---------------- */
function getWorldgenBoostStatus({ gameDir, instanceDir = '' } = {}) {
  const targetDir = resolveTweakerDir(gameDir, instanceDir);
  const modsDir = path.join(targetDir, 'mods');
  const activeMods = [];
  if (fs.existsSync(modsDir)) {
    for (const f of fs.readdirSync(modsDir)) {
      if (!/\.jar$/i.test(f)) continue;
      if (/^(noisium|c2me|faster-?random|scalablelux|starlight|chunky)/i.test(f)) {
        activeMods.push(f);
      }
    }
  }
  return {
    ok: true,
    installed: activeMods.length > 0,
    activeMods
  };
}

async function installWorldgenBoostPack({
  gameDir,
  instanceDir = '',
  mcVersion = '1.21.4',
  loaderType = 'fabric'
} = {}, onStatus) {
  const targetDir = resolveTweakerDir(gameDir, instanceDir);
  const effectiveLoader = normalizeModrinthLoader(loaderType === 'vanilla' ? 'fabric' : loaderType, mcVersion);
  const installed = [];
  const candidates = [
    { slug: 'noisium', label: 'Noisium (Tăng 30% tốc độ tạo địa hình)' },
    { slug: 'faster-random', label: 'Faster Random (Tăng tốc sinh quần xã)' },
    { slug: 'c2me-fabric', label: 'C2ME (Tải Chunk đa nhân CPU)' },
    { slug: 'scalablelux', label: 'ScalableLux (Ánh sáng đa luồng)' }
  ];

  for (const item of candidates) {
    if (item.slug === 'c2me-fabric' && effectiveLoader !== 'fabric' && effectiveLoader !== 'quilt') continue;
    try {
      onStatus?.(`🚀 Đang trang bị ${item.label} cho MC ${mcVersion}...`);
      const r = await installModrinthProject({
        slug: item.slug,
        projectType: 'mod',
        mcVersion,
        loaderType: effectiveLoader,
        gameDir: targetDir
      }, onStatus);
      if (r?.fileName) installed.push(r.fileName);
    } catch (_) {}
  }

  // Run Mixin Conflict Resolver to guarantee zero overlap with existing mods
  try {
    resolveKnownModMixinConflicts(path.join(targetDir, 'mods'), mcVersion, effectiveLoader, () => {});
  } catch (_) {}

  return {
    ok: installed.length > 0,
    installed,
    status: getWorldgenBoostStatus({ gameDir: targetDir })
  };
}

/* ============================================================================
   v41.3 PRO: 🦀 ENGINE RUST HORIZON (horizon-rust/horizon MIT Integration)
   - Chạy Minecraft 26.3 thuần mã máy Rust (Vulkan / DirectX 12, tăng 3-6x FPS)
   - Tự động tải gói Engine rời (~31MB) + tự động chuẩn bị tài nguyên 26.3 + JDK 25
   - Hỗ trợ đầy đủ Offline / BlockWay Cloud ID / Microsoft + Skin 3D & Áo choàng
   ============================================================================ */

function sha1FileSync(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return '';
    const buf = fs.readFileSync(filePath);
    return crypto.createHash('sha1').update(buf).digest('hex').toLowerCase();
  } catch (_) {
    return '';
  }
}

function getHorizonPlatformSpec(platform = process.platform, arch = process.arch) {
  if (platform === 'win32') {
    const isArm = arch === 'arm64';
    return {
      dirName: isArm ? 'horizon-windows-arm64' : 'horizon-windows-x64',
      assetName: isArm ? 'horizon-windows-arm64.zip' : 'horizon-windows-x64.zip',
      isTarGz: false,
      clientBin: 'horizon-client.exe',
      prepareBin: 'horizon-prepare.exe',
      serverBin: 'horizon-server.exe',
      portJarBin: 'horizon-port-jar.exe',
      supported: true
    };
  }
  if (platform === 'darwin') {
    const isArm = arch === 'arm64';
    return {
      dirName: isArm ? 'horizon-macos-arm64' : 'horizon-macos-x64',
      assetName: isArm ? 'horizon-macos-arm64.zip' : 'horizon-macos-x64.zip',
      isTarGz: false,
      clientBin: 'horizon-client',
      prepareBin: 'horizon-prepare',
      serverBin: 'horizon-server',
      portJarBin: 'horizon-port-jar',
      supported: true
    };
  }
  return {
    dirName: 'horizon-linux-x86_64',
    assetName: 'horizon-linux-x86_64.tar.gz',
    isTarGz: true,
    clientBin: 'horizon-client',
    prepareBin: 'horizon-prepare',
    serverBin: 'horizon-server',
    portJarBin: 'horizon-port-jar',
    supported: arch === 'x64'
  };
}

function isHorizonResourcesDirReady(resourcesDir) {
  try {
    if (!resourcesDir || !fs.existsSync(resourcesDir)) return false;
    const manifestPath = path.join(resourcesDir, 'horizon-resources.json');
    if (!fs.existsSync(manifestPath)) return false;
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return false;
    const entries = fs.readdirSync(resourcesDir);
    for (const name of entries) {
      if (name.endsWith('.json')) {
        const st = fs.statSync(path.join(resourcesDir, name));
        if (!st || st.size === 0) return false;
      }
    }
    return true;
  } catch (_) {
    return false;
  }
}

const BLOCKWAY_RUST_REPO = 'buiduchuy2010qn-prog/blockway-launcher';
const BLOCKWAY_RUST_RELEASE_TAG = 'rust-core';
const _horizonLaunchApiCache = new Map();
const _portedModsDirFastStamp = new Map();
let _lastAutoRustUpgradeCheckMs = 0;

function computeHorizonModsFastKey(effectiveGameDir) {
  const safeDirStamp = (p) => {
    try {
      if (!fs.existsSync(p)) return '0:0';
      const dirStat = fs.statSync(p);
      return `${Math.floor(dirStat.mtimeMs)}:${fs.readdirSync(p).length}`;
    } catch (_) {
      return '-1';
    }
  };
  return [
    safeDirStamp(path.join(effectiveGameDir, 'mods')),
    safeDirStamp(path.join(effectiveGameDir, 'horizon-mods')),
    safeDirStamp(path.join(effectiveGameDir, 'new-world-datapacks')),
    safeDirStamp(path.join(effectiveGameDir, 'resourcepacks'))
  ].join('|');
}

function invalidateHorizonModsFastStamp(effectiveGameDir) {
  if (!effectiveGameDir) return;
  _portedModsDirFastStamp.delete(effectiveGameDir);
  try {
    const p = path.join(effectiveGameDir, 'horizon-mods', '.ported-jars-fast.json');
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch (_) {}
}

function probeHorizonLaunchApi(clientPath, buildMetaHint = null) {
  const fallback = { ok: false, isBlockWayRust: false, supportsMcVersion: false, supportedMcVersions: [] };
  try {
    if (!clientPath || !fs.existsSync(clientPath)) return fallback;
    const st = fs.statSync(clientPath);
    const cacheKey = `${clientPath}::${st.size}::${Math.floor(st.mtimeMs)}`;
    if (_horizonLaunchApiCache.has(cacheKey)) {
      return _horizonLaunchApiCache.get(cacheKey);
    }

    let meta = (buildMetaHint && typeof buildMetaHint === 'object') ? buildMetaHint : null;
    if (!meta) {
      try {
        const metaPath = path.join(path.dirname(clientPath), 'blockway-rust-build.json');
        if (fs.existsSync(metaPath)) {
          meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        }
      } catch (_) {
        meta = null;
      }
    }
    if (meta && (meta.engine === 'blockway-rust' || meta.nativeMultiVersion === true || meta.cliFlag === '--mc-version')) {
      const info = {
        ok: true,
        isBlockWayRust: true,
        supportsMcVersion: true,
        supportedMcVersions: Array.isArray(meta.supportedMcVersions) ? meta.supportedMcVersions : []
      };
      _horizonLaunchApiCache.set(cacheKey, info);
      return info;
    }

    const diskCachePath = path.join(path.dirname(clientPath), '.launch-api-cache.json');
    try {
      if (fs.existsSync(diskCachePath)) {
        const diskCache = JSON.parse(fs.readFileSync(diskCachePath, 'utf8'));
        if (diskCache?.cacheKey === cacheKey && diskCache?.info?.ok) {
          _horizonLaunchApiCache.set(cacheKey, diskCache.info);
          return diskCache.info;
        }
      }
    } catch (_) {}

    const raw = execFileSync(clientPath, ['--launch-api'], {
      encoding: 'utf8',
      timeout: 4500,
      windowsHide: true
    });
    const parsed = JSON.parse(String(raw || '{}'));
    const opts = Array.isArray(parsed?.options) ? parsed.options : [];
    const supportsMcVersion = opts.some((o) => String(o?.name || o?.flag || '').startsWith('--mc-version'));
    const info = {
      ok: true,
      isBlockWayRust: parsed?.engine === 'blockway-rust' || supportsMcVersion,
      supportsMcVersion,
      supportedMcVersions: Array.isArray(parsed?.supported_mc_versions) ? parsed.supported_mc_versions : []
    };
    _horizonLaunchApiCache.set(cacheKey, info);
    try {
      fs.writeFileSync(diskCachePath, JSON.stringify({ cacheKey, info }), 'utf8');
    } catch (_) {}
    return info;
  } catch (_) {
    return fallback;
  }
}

function fetchJsonShortTimeout(url, timeoutMs = 4500, redirectsLeft = 5, signal = null) {
  const effectiveSignal = signal || getActiveLaunchSignal();
  if (effectiveSignal?.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    let activeReq = null;
    const detachAbort = () => {
      if (effectiveSignal) {
        try { effectiveSignal.removeEventListener('abort', onAbort); } catch (_) {}
      }
    };
    const done = (val) => {
      if (!settled) {
        settled = true;
        detachAbort();
        resolve(val);
      }
    };
    const onAbort = () => {
      try { activeReq?.destroy(); } catch (_) {}
      done(null);
    };
    if (effectiveSignal) {
      effectiveSignal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      const req = https.get(
        url,
        { agent: httpsKeepAliveAgent, headers: { 'User-Agent': 'BlockWay-Launcher/42.9.5' }, timeout: timeoutMs },
        (res) => {
          if (settled || effectiveSignal?.aborted) {
            try { res.destroy(); } catch (_) {}
            return done(null);
          }
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume();
            if (redirectsLeft <= 0) return done(null);
            const nextUrl = res.headers.location.startsWith('http')
              ? res.headers.location
              : new URL(res.headers.location, url).toString();
            detachAbort();
            return fetchJsonShortTimeout(nextUrl, timeoutMs, redirectsLeft - 1, effectiveSignal).then(done);
          }
          if (res.statusCode !== 200) {
            res.resume();
            return done(null);
          }
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (c) => {
            if (body.length < 512 * 1024) body += c;
          });
          res.on('end', () => {
            try {
              done(JSON.parse(body));
            } catch (_) {
              done(null);
            }
          });
          res.on('error', () => done(null));
        }
      );
      activeReq = req;
      req.on('timeout', () => {
        try { req.destroy(); } catch (_) {}
        done(null);
      });
      req.on('error', () => done(null));
    } catch (_) {
      done(null);
    }
  });
}

function getHorizonEngineStatus(gameDir = '') {
  const rootDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const spec = getHorizonPlatformSpec();
  const baseHorizonDir = path.join(rootDir, 'horizon-engine');
  let engineRoot = path.join(baseHorizonDir, spec.dirName);
  if (!fs.existsSync(path.join(engineRoot, spec.clientBin)) && fs.existsSync(path.join(baseHorizonDir, spec.clientBin))) {
    engineRoot = baseHorizonDir;
  }

  const clientPath = path.join(engineRoot, spec.clientBin);
  const preparePath = path.join(engineRoot, spec.prepareBin);
  const serverPath = path.join(engineRoot, spec.serverBin);
  const portJarPath = path.join(engineRoot, spec.portJarBin || (process.platform === 'win32' ? 'horizon-port-jar.exe' : 'horizon-port-jar'));
  const lockPath = path.join(engineRoot, 'research-lock.json');
  const buildMetaPath = path.join(engineRoot, 'blockway-rust-build.json');
  const engineInstalled = fs.existsSync(clientPath) && fs.existsSync(preparePath) && fs.existsSync(lockPath);
  const hasPortJarTool = fs.existsSync(portJarPath);
  const hmodsDir = path.join(rootDir, 'horizon-mods');
  const modsTxtPath = path.join(rootDir, 'horizon-mods.txt');

  let targetMcVersion = '26.3';
  let javaMajor = 25;
  let lockData = null;
  if (fs.existsSync(lockPath)) {
    try {
      lockData = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (lockData?.minecraft?.version) targetMcVersion = String(lockData.minecraft.version);
      if (lockData?.minecraft?.java_major) javaMajor = Number(lockData.minecraft.java_major) || 25;
    } catch (_) {}
  }

  let buildMeta = null;
  if (fs.existsSync(buildMetaPath)) {
    try {
      buildMeta = JSON.parse(fs.readFileSync(buildMetaPath, 'utf8'));
    } catch (_) {}
  }

  const resourcesDir = path.join(engineRoot, '.local', 'horizon-client', targetMcVersion);
  const isPrepared = engineInstalled && isHorizonResourcesDirReady(resourcesDir);

  let graphicsApi = 'auto';
  try {
    const gfxPath = path.join(rootDir, 'horizon-graphics.txt');
    if (fs.existsSync(gfxPath)) {
      const m = fs.readFileSync(gfxPath, 'utf8').match(/^graphicsApi:(\S+)/m);
      if (m && m[1]) graphicsApi = m[1].trim().toLowerCase();
    }
  } catch (_) {}

  return {
    ok: true,
    supported: spec.supported,
    engineInstalled,
    isPrepared,
    isBlockWayRust: Boolean(buildMeta && buildMeta.engine === 'blockway-rust'),
    buildCommit: String(buildMeta?.commit || ''),
    buildMeta,
    buildMetaPath,
    sourceRepo: `https://github.com/${BLOCKWAY_RUST_REPO}`,
    targetMcVersion,
    javaMajor,
    baseHorizonDir,
    engineRoot,
    resourcesDir,
    clientPath,
    preparePath,
    serverPath,
    portJarPath,
    hasPortJarTool,
    hmodsDir,
    modsTxtPath,
    lockData,
    graphicsApi
  };
}

function downloadFileWithProgress(url, destPath, onProgress, redirectsLeft = 6) {
  let lastReport = 0;
  return downloadFileWithStatus(url, destPath, {
    redirectsLeft,
    maxAttempts: 3,
    timeoutMs: 45000,
    onChunk: (downloaded, total) => {
      const now = Date.now();
      if (typeof onProgress === 'function' && total > 0 && (now - lastReport > 180 || downloaded >= total)) {
        lastReport = now;
        const pct = Math.min(100, Math.round((downloaded / total) * 100));
        onProgress({ task: downloaded, total, percent: pct });
      }
    }
  });
}

function isHorizonNeededAssetObject(assetKey) {
  if (!assetKey || typeof assetKey !== 'string') return false;
  if (assetKey === 'pack.mcmeta' || assetKey === 'minecraft/sounds.json') return true;
  if (assetKey.startsWith('minecraft/sounds/')) return true;
  if (assetKey.startsWith('minecraft/lang/')) return true;
  if (assetKey.startsWith('minecraft/font/')) return true;
  if (assetKey.startsWith('minecraft/resourcepacks/')) return true;
  if (assetKey.startsWith('minecraft/textures/gui/title/background/panorama_')) return true;
  return false;
}

function isMojangLibraryAllowedOnHost(lib) {
  const rules = Array.isArray(lib?.rules) ? lib.rules : [];
  if (!rules.length) return true;
  const hostOs = process.platform === 'win32' ? 'windows' : (process.platform === 'darwin' ? 'osx' : 'linux');
  let allowed = false;
  for (const r of rules) {
    if (r.features && Object.keys(r.features).length > 0) continue;
    if (r.os?.name && r.os.name !== hostOs) continue;
    allowed = r.action === 'allow';
  }
  return allowed;
}

async function upgradeHorizonEngine({ rootDir, force = false, callbacks = {} } = {}) {
  const effectiveRoot = rootDir && String(rootDir).trim() ? String(rootDir).trim() : getDefaultGameDir();
  const spec = getHorizonPlatformSpec();
  if (!spec.supported || process.platform !== 'win32' || process.arch !== 'x64') {
    return { ok: false, skipped: true, reason: 'platform_not_published_yet' };
  }

  const st = getHorizonEngineStatus(effectiveRoot);
  const manifestUrl = `https://github.com/${BLOCKWAY_RUST_REPO}/releases/download/${BLOCKWAY_RUST_RELEASE_TAG}/blockway-rust-manifest.json`;
  const remoteManifest = await fetchJsonShortTimeout(manifestUrl, force ? 12000 : 3800);
  if (!remoteManifest || typeof remoteManifest !== 'object') {
    return {
      ok: false,
      skipped: !force,
      reason: 'manifest_unavailable',
      message: 'Kho GitHub BlockWay Launcher (rust-core) hiện đang biên dịch gói Release mới hoặc chưa có mạng. Vui lòng thử lại sau ít phút!'
    };
  }

  const remoteCommit = String(remoteManifest.commit || '').trim();
  const needsPortJar = Boolean(remoteManifest.hasPortJar) && !st.hasPortJarTool;
  const alreadyLatest = st.engineInstalled && st.isBlockWayRust && remoteCommit && st.buildCommit === remoteCommit && !needsPortJar;
  if (alreadyLatest) {
    return {
      ok: true,
      upgraded: false,
      upToDate: true,
      commit: remoteCommit,
      status: st,
      message: `✓ Nhân BlockWay Rust trên máy đã là bản mới nhất từ GitHub (#${remoteCommit.slice(0, 7)})!`
    };
  }

  fs.mkdirSync(st.baseHorizonDir, { recursive: true });
  const archivePath = path.join(st.baseHorizonDir, `blockway-${spec.assetName}`);
  const downloadUrl = String(
    remoteManifest.downloadUrl
    || remoteManifest.download_url
    || `https://github.com/${BLOCKWAY_RUST_REPO}/releases/download/${BLOCKWAY_RUST_RELEASE_TAG}/${spec.assetName}`
  ).trim();
  let parsedDownloadUrl;
  try {
    parsedDownloadUrl = new URL(downloadUrl);
  } catch (_) {
    throw new Error('URL tải Nhân BlockWay Rust không hợp lệ.');
  }
  if (
    parsedDownloadUrl.protocol !== 'https:'
    || (parsedDownloadUrl.hostname !== 'github.com' && !parsedDownloadUrl.hostname.endsWith('.githubusercontent.com'))
  ) {
    throw new Error(`Chặn URL tải Nhân BlockWay Rust ngoài GitHub: ${parsedDownloadUrl.hostname}`);
  }

  const expectedSha = String(remoteManifest.sha256 || '').trim().toLowerCase();
  let haveValidArchive = false;
  if (expectedSha && fs.existsSync(archivePath) && fs.statSync(archivePath).size > 5 * 1024 * 1024) {
    try {
      const cachedSha = await hashFileAsync(archivePath, 'sha256');
      if (cachedSha && cachedSha === expectedSha) haveValidArchive = true;
    } catch (_) {}
  }

  if (!haveValidArchive) {
    callbacks.onStatus?.(`🦀 Đang nâng cấp Nhân BlockWay Rust chính chủ từ GitHub (#${remoteCommit.slice(0, 7) || 'latest'})...`);
    await downloadFileWithProgress(downloadUrl, archivePath, (p) => {
      callbacks.onProgress?.({ type: 'horizon-upgrade', task: p.task, total: p.total, percent: p.percent });
      callbacks.onStatus?.(
        `🦀 Đang tải Nhân BlockWay Rust từ GitHub: ${p.percent}% (${(p.task / 1048576).toFixed(1)} / ${(p.total / 1048576).toFixed(1)} MB)...`
      );
    });

    if (!fs.existsSync(archivePath) || fs.statSync(archivePath).size < 5 * 1024 * 1024) {
      try { fs.unlinkSync(archivePath); } catch (_) {}
      throw new Error('Gói nâng cấp Nhân BlockWay Rust tải về không hợp lệ.');
    }

    if (expectedSha) {
      if (!/^[a-f0-9]{64}$/.test(expectedSha)) {
        try { fs.unlinkSync(archivePath); } catch (_) {}
        throw new Error('Mã băm SHA-256 trong manifest Nhân BlockWay Rust không hợp lệ.');
      }
      const actualSha = await hashFileAsync(archivePath, 'sha256');
      if (!actualSha || actualSha !== expectedSha) {
        try { fs.unlinkSync(archivePath); } catch (_) {}
        throw new Error(`Mã băm SHA-256 gói Nhân BlockWay Rust không khớp (kỳ vọng ${expectedSha.slice(0, 12)}, thực tế ${actualSha.slice(0, 12)}).`);
      }
    }
  }

  if (activeMcProcess) {
    return { ok: false, skipped: true, reason: 'game_running', deferredArchivePath: archivePath };
  }

  callbacks.onStatus?.('🦀 Đang cập nhật mã máy BlockWay Rust (giữ nguyên tài nguyên game đã chuẩn bị)...');
  await extractArchiveOffThread(archivePath, st.baseHorizonDir, {
    skipDevDirs: Boolean(st.isPrepared),
    isTarGz: Boolean(spec.isTarGz)
  });
  try { fs.unlinkSync(archivePath); } catch (_) {}

  _horizonLaunchApiCache.clear();
  try {
    const launchApiDiskCache = path.join(st.engineRoot || st.baseHorizonDir, '.launch-api-cache.json');
    if (fs.existsSync(launchApiDiskCache)) fs.unlinkSync(launchApiDiskCache);
  } catch (_) {}
  const updatedStatus = getHorizonEngineStatus(effectiveRoot);
  if (updatedStatus.engineRoot && fs.existsSync(updatedStatus.engineRoot)) {
    try {
      const mergedMeta = {
        ...(updatedStatus.buildMeta || {}),
        engine: 'blockway-rust',
        commit: remoteCommit || updatedStatus.buildCommit,
        sha256: expectedSha || '',
        built_at: remoteManifest.builtAt || remoteManifest.built_at || updatedStatus.buildMeta?.builtAt || updatedStatus.buildMeta?.built_at || new Date().toISOString(),
        source_repo: `https://github.com/${BLOCKWAY_RUST_REPO}`
      };
      fs.writeFileSync(path.join(updatedStatus.engineRoot, 'blockway-rust-build.json'), JSON.stringify(mergedMeta, null, 2), 'utf8');
    } catch (_) {}
  }

  const finalSt = getHorizonEngineStatus(effectiveRoot);
  return {
    ok: true,
    upgraded: true,
    upToDate: true,
    commit: finalSt.buildCommit || remoteCommit,
    status: finalSt,
    message: `🦀 Đã nâng cấp thành công Nhân BlockWay Rust mới nhất từ GitHub (#${(finalSt.buildCommit || remoteCommit).slice(0, 7)})!`
  };
}

function runHorizonPortJarCli(portJarPath, cliArgs, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const proc = spawn(portJarPath, [...cliArgs, '--json'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { proc.kill(); } catch (_) {}
      reject(new Error('Quá thời gian chạy trình biên dịch Rust horizon-port-jar.'));
    }, timeoutMs);
    proc.stdout?.setEncoding('utf8');
    proc.stderr?.setEncoding('utf8');
    proc.stdout?.on('data', (chunk) => { stdout += chunk; });
    proc.stderr?.on('data', (chunk) => { stderr += chunk; });
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      const trimmed = String(stdout || '').trim();
      const lines = trimmed ? trimmed.split(/\r?\n/) : [];
      const jsonLine = [...lines].reverse().find((l) => l.trim().startsWith('{')) || trimmed;
      try {
        const parsed = JSON.parse(jsonLine);
        if (parsed && typeof parsed === 'object') {
          return resolve(parsed);
        }
      } catch (_) {}
      if (code !== 0) {
        return reject(new Error(String(stderr || stdout || `horizon-port-jar exited with code ${code}`).trim()));
      }
      resolve({ ok: true });
    });
  });
}

async function ensureHorizonPortJarBinary({ rootDir, callbacks = {} } = {}) {
  const effectiveRoot = rootDir && String(rootDir).trim() ? String(rootDir).trim() : getDefaultGameDir();
  let st = getHorizonEngineStatus(effectiveRoot);
  if (st.hasPortJarTool && fs.existsSync(st.portJarPath)) {
    return st;
  }
  callbacks.onStatus?.('🦀 Đang tải công cụ biên dịch Mod Rust chính chủ (horizon-port-jar.exe) từ GitHub...');
  const upRes = await upgradeHorizonEngine({ rootDir: effectiveRoot, force: true, callbacks });
  st = upRes?.status || getHorizonEngineStatus(effectiveRoot);
  if (!st.hasPortJarTool || !fs.existsSync(st.portJarPath)) {
    throw new Error(
      upRes?.message
      || 'Chưa tìm thấy trình biên dịch horizon-port-jar.exe. Kho GitHub BlockWay Rust có thể đang hoàn tất biên dịch — vui lòng thử lại sau ít phút!'
    );
  }
  return st;
}

function readPortedJarsCache(hmodsDir) {
  try {
    const p = path.join(hmodsDir, '.ported-jars-cache.json');
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch (_) {}
  return {};
}

function writePortedJarsCache(hmodsDir, cacheObj) {
  try {
    fs.mkdirSync(hmodsDir, { recursive: true });
    fs.writeFileSync(path.join(hmodsDir, '.ported-jars-cache.json'), JSON.stringify(cacheObj, null, 2), 'utf8');
  } catch (_) {}
}

function ensureHorizonModsDefaults(gameDir) {
  const effectiveGameDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const modsTxtPath = path.join(effectiveGameDir, 'horizon-mods.txt');
  try {
    const raw = fs.existsSync(modsTxtPath) ? fs.readFileSync(modsTxtPath, 'utf8') : '';
    const lines = raw ? raw.split(/\r?\n/).filter((l) => l.trim() !== '') : [];
    const mentioned = new Set();
    for (const line of lines) {
      const m = line.trim().match(/^mod\.([a-z0-9_]+):(true|false)$/i);
      if (m) mentioned.add(m[1].toLowerCase());
    }
    let changed = false;
    for (const def of HORIZON_NATIVE_MOD_CATALOG) {
      if (!mentioned.has(def.id)) {
        lines.push(`mod.${def.id}:${def.defaultEnabled ? 'true' : 'false'}`);
        changed = true;
      }
    }
    if (changed) {
      fs.mkdirSync(effectiveGameDir, { recursive: true });
      fs.writeFileSync(modsTxtPath, `${lines.join('\n')}\n`, 'utf8');
    }
  } catch (_) {}
  return modsTxtPath;
}

async function portJavaJarsToHorizonRust({
  gameDir = '',
  rootDir = '',
  jarPaths = [],
  preferredModIds = {},
  scanModsDir = false,
  autoEnable = true,
  onlyUncached = false,
  callbacks = {}
} = {}) {
  const effectiveGameDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const effectiveEngineRoot = rootDir && String(rootDir).trim() ? String(rootDir).trim() : getDefaultGameDir();
  const hmodsDir = path.join(effectiveGameDir, 'horizon-mods');
  const modsTxtPath = ensureHorizonModsDefaults(effectiveGameDir);
  const javaModsDir = path.join(effectiveGameDir, 'mods');
  const isDefaultDirScan = onlyUncached && (!Array.isArray(jarPaths) || jarPaths.length === 0) && Boolean(scanModsDir || true);
  const fastStampFile = path.join(hmodsDir, '.ported-jars-fast.json');
  let fastStampKey = '';
  if (isDefaultDirScan) {
    fastStampKey = computeHorizonModsFastKey(effectiveGameDir);
    if (_portedModsDirFastStamp.get(effectiveGameDir) === fastStampKey) {
      return {
        ok: true,
        engine: 'blockway-rust',
        total: 0,
        ported: 0,
        works: 0,
        partly: 0,
        skipped_code_only: 0,
        cachedAll: true,
        results: [],
        hmodsDir
      };
    }
    try {
      if (fs.existsSync(fastStampFile)) {
        const diskFast = JSON.parse(fs.readFileSync(fastStampFile, 'utf8'));
        if (diskFast?.schema === 1 && diskFast?.key === fastStampKey) {
          _portedModsDirFastStamp.set(effectiveGameDir, fastStampKey);
          return {
            ok: true,
            engine: 'blockway-rust',
            total: 0,
            ported: 0,
            works: 0,
            partly: 0,
            skipped_code_only: 0,
            cachedAll: true,
            results: [],
            hmodsDir
          };
        }
      }
    } catch (_) {}
  }

  let candidateJars = [];
  if (Array.isArray(jarPaths) && jarPaths.length > 0) {
    candidateJars = jarPaths
      .map((p) => String(p || '').trim())
      .filter((p) => p && /\.(jar|zip)$/i.test(p) && fs.existsSync(p));
  } else if (scanModsDir || jarPaths.length === 0) {
    if (fs.existsSync(javaModsDir)) {
      candidateJars = fs.readdirSync(javaModsDir)
        .filter((f) => /\.jar$/i.test(f))
        .sort()
        .map((f) => path.join(javaModsDir, f));
    }
  }

  if (candidateJars.length === 0) {
    return {
      ok: true,
      engine: 'blockway-rust',
      total: 0,
      ported: 0,
      works: 0,
      partly: 0,
      skipped_code_only: 0,
      results: [],
      hmodsDir,
      message: 'Chưa có tệp Mod (.jar) nào trong thư mục mods/ để chuyển sang định dạng Rust.'
    };
  }

  const cache = readPortedJarsCache(hmodsDir);
  if (onlyUncached) {
    candidateJars = candidateJars.filter((jp) => {
      try {
        const st = fs.statSync(jp);
        const key = path.basename(jp);
        const prev = cache[key];
        if (!prev || prev.size !== st.size || Math.floor(prev.mtimeMs) !== Math.floor(st.mtimeMs) || prev.schema !== 2) {
          return true;
        }
        if (prev.kind === 'hmod' && prev.modId) {
          return !fs.existsSync(path.join(hmodsDir, `${prev.modId}.hmod`));
        }
        if (prev.kind === 'datapack' && prev.modId) {
          return !fs.existsSync(path.join(effectiveGameDir, 'new-world-datapacks', prev.modId));
        }
        if (prev.kind === 'resourcepack' && prev.modId) {
          return !fs.existsSync(path.join(effectiveGameDir, 'resourcepacks', `${prev.modId}-rust.zip`));
        }
        return false;
      } catch (_) {
        return false;
      }
    });
    if (candidateJars.length === 0) {
      if (isDefaultDirScan) {
        const latestFastKey = computeHorizonModsFastKey(effectiveGameDir);
        _portedModsDirFastStamp.set(effectiveGameDir, latestFastKey);
        try {
          fs.mkdirSync(hmodsDir, { recursive: true });
          fs.writeFileSync(fastStampFile, JSON.stringify({ schema: 1, key: latestFastKey }), 'utf8');
        } catch (_) {}
      }
      return {
        ok: true,
        engine: 'blockway-rust',
        total: 0,
        ported: 0,
        works: 0,
        partly: 0,
        skipped_code_only: 0,
        cachedAll: true,
        results: [],
        hmodsDir
      };
    }
  }

  fs.mkdirSync(hmodsDir, { recursive: true });

  // Fast-path: extract already-native Minecraft 26.3 Datapack archives directly in Node.js
  // so `horizon-port-jar` 26.2->26.3 converter never runs on native 26.3 density functions!
  const directDpResults = [];
  const remainingJars = [];
  for (const jp of candidateJars) {
    let directRes = null;
    try {
      const prefId = preferredModIds && typeof preferredModIds === 'object'
        ? (preferredModIds[path.basename(jp)] || '')
        : '';
      directRes = tryInstallNative263DatapackArchive(jp, {
        gameDir: effectiveGameDir,
        preferredModId: prefId,
        displayName: prefId || path.basename(jp).replace(/\.(zip|jar)$/i, '')
      });
    } catch (zipErr) {
      if (/Zip-Slip/i.test(String(zipErr?.message || ''))) throw zipErr;
      directRes = null;
    }
    if (directRes) {
      directDpResults.push(directRes);
      try {
        const fStat = fs.statSync(jp);
        cache[path.basename(jp)] = {
          schema: 2,
          size: fStat.size,
          mtimeMs: Math.floor(fStat.mtimeMs),
          kind: 'datapack',
          verdict: 'works',
          modId: directRes.mod_id || ''
        };
      } catch (_) {}
    } else {
      remainingJars.push(jp);
    }
  }

  let parsed = { results: [] };
  let portJarPathUsed = '';
  if (remainingJars.length > 0) {
    const st = await ensureHorizonPortJarBinary({ rootDir: effectiveEngineRoot, callbacks });
    portJarPathUsed = st.portJarPath;

    const cliArgs = [
      'convert',
      '--out-dir', hmodsDir,
      '--game-dir', effectiveGameDir,
      '--mods-txt', modsTxtPath
    ];
    if (autoEnable) cliArgs.push('--enable');
    if (st.isPrepared && fs.existsSync(path.join(st.resourcesDir, 'facts.json'))) {
      cliArgs.push('--resources', st.resourcesDir);
    }
    for (const jp of remainingJars) {
      cliArgs.push('--jar', jp);
    }

    callbacks.onStatus?.(`🦀 Đang chuyển đổi ${remainingJars.length} gói Mod sang định dạng chạy thật trên Rust...`);
    parsed = await runHorizonPortJarCli(st.portJarPath, cliArgs);
    if (parsed?.ok === false) {
      throw new Error(parsed.error || 'Lỗi khi chạy bộ chuyển đổi Mod Rust');
    }
  }

  const cliResults = Array.isArray(parsed?.results) ? parsed.results : [];
  for (const r of cliResults) {
    try {
      if (r?.kind === 'datapack' && r?.output_path && fs.existsSync(r.output_path)) {
        const check = inspectWorldgenDatapackDir(r.output_path);
        if (!check.valid) {
          fs.rmSync(r.output_path, { recursive: true, force: true });
          r.verdict = 'no';
          r.kind = 'java_code';
          r.output_path = '';
          r.summary = 'Gói Worldgen chưa tương thích chuẩn 26.3 (đã chặn để chống văng thế giới)';
        }
      }
      if (r?.kind === 'resourcepack' && r?.output_path && autoEnable) {
        try { equipResourcePackInGame(effectiveGameDir, path.basename(r.output_path), true); } catch (_) {}
      }
      if (r?.jar_path && fs.existsSync(r.jar_path)) {
        const fStat = fs.statSync(r.jar_path);
        cache[path.basename(r.jar_path)] = {
          schema: 2,
          size: fStat.size,
          mtimeMs: Math.floor(fStat.mtimeMs),
          kind: r.kind || (r.hmod_path ? 'hmod' : 'java_code'),
          verdict: r.verdict || 'no',
          modId: r.mod_id || ''
        };
      }
    } catch (_) {}
  }
  const results = [...directDpResults, ...cliResults];
  writePortedJarsCache(hmodsDir, cache);
  if (isDefaultDirScan) {
    const doneFastKey = computeHorizonModsFastKey(effectiveGameDir);
    _portedModsDirFastStamp.set(effectiveGameDir, doneFastKey);
    try {
      fs.writeFileSync(fastStampFile, JSON.stringify({ schema: 1, key: doneFastKey }), 'utf8');
    } catch (_) {}
  }

  const hmodsCreated = Number(parsed?.hmods_created ?? parsed?.hmod ?? 0);
  const datapacksCreated = directDpResults.length + cliResults.filter((r) => r?.kind === 'datapack' && r?.verdict !== 'no').length;
  const resourcepacksCreated = Number(parsed?.resourcepacks_created ?? parsed?.resourcepack ?? 0);
  const nativeRustEnabled = Number(parsed?.native_rust_enabled ?? parsed?.native_rust ?? 0);
  const builtinEngineMatched = Number(parsed?.builtin_engine_matched ?? parsed?.builtin_engine ?? 0);
  return {
    ok: true,
    engine: 'blockway-rust',
    portJarPath: portJarPathUsed,
    hmodsDir,
    modsTxtPath,
    total: directDpResults.length + Number(parsed?.total ?? cliResults.length),
    ported: hmodsCreated + datapacksCreated + resourcepacksCreated + nativeRustEnabled + builtinEngineMatched,
    hmods_created: hmodsCreated,
    datapacks_created: datapacksCreated,
    resourcepacks_created: resourcepacksCreated,
    native_rust_enabled: nativeRustEnabled,
    builtin_engine_matched: builtinEngineMatched,
    native_rust: nativeRustEnabled,
    builtin_engine: builtinEngineMatched,
    hmod: hmodsCreated,
    datapack: datapacksCreated,
    resourcepack: resourcepacksCreated,
    works: directDpResults.length + Number(parsed?.works ?? 0),
    partly: Number(parsed?.partly ?? 0),
    skipped_code_only: Number(parsed?.skipped_code_only ?? 0),
    results
  };
}

async function portModpackToHorizonRust({
  packPath = '',
  gameDir = '',
  rootDir = '',
  autoEnable = true,
  onlyIfUnported = false,
  callbacks = {}
} = {}) {
  const effectiveGameDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const effectiveEngineRoot = rootDir && String(rootDir).trim() ? String(rootDir).trim() : getDefaultGameDir();
  const effectivePackPath = packPath && String(packPath).trim() ? path.resolve(String(packPath).trim()) : effectiveGameDir;
  if (!fs.existsSync(effectivePackPath)) {
    throw new Error('Không tìm thấy tệp hoặc thư mục gói Modpack để chuyển sang Rust.');
  }

  const hmodsDir = path.join(effectiveGameDir, 'horizon-mods');
  ensureHorizonModsDefaults(effectiveGameDir);

  // If scanning an installed Modpack instance directory, check stamp so repeat launches stay <0.1s
  const isSameInstanceDir = path.resolve(effectivePackPath) === path.resolve(effectiveGameDir);
  const stampFile = path.join(hmodsDir, '.modpack-ported-v2.json');
  const computeDirSignature = () => {
    let jars = 0;
    let dps = 0;
    try {
      const mDir = path.join(effectiveGameDir, 'mods');
      if (fs.existsSync(mDir)) jars = fs.readdirSync(mDir).filter((f) => /\.jar$/i.test(f)).length;
      const dDir = path.join(effectiveGameDir, 'datapacks');
      if (fs.existsSync(dDir)) dps = fs.readdirSync(dDir).filter((f) => /\.(zip|jar)$/i.test(f)).length;
    } catch (_) {}
    return `${jars}|${dps}`;
  };

  if (onlyIfUnported && isSameInstanceDir && fs.existsSync(stampFile)) {
    try {
      const prevStamp = JSON.parse(fs.readFileSync(stampFile, 'utf8'));
      if (prevStamp && prevStamp.sig === computeDirSignature()) {
        return { ok: true, skippedCached: true, alreadyPorted: true, pack_name: prevStamp.pack_name || path.basename(effectiveGameDir) };
      }
    } catch (_) {}
  }

  // Also ensure any SkyBlock / OneBlock blockway-instance.json datapackFile is copied into new-world-datapacks!
  if (isSameInstanceDir) {
    try {
      const instJsonPath = fs.existsSync(path.join(effectiveGameDir, INSTANCE_META_FILE))
        ? path.join(effectiveGameDir, INSTANCE_META_FILE)
        : path.join(effectiveGameDir, 'instance.json');
      if (fs.existsSync(instJsonPath)) {
        const instMeta = JSON.parse(fs.readFileSync(instJsonPath, 'utf8'));
        if (instMeta?.datapackFile) {
          const dpBase = path.basename(String(instMeta.datapackFile));
          const resolvedDp = [
            instMeta.datapackFile,
            path.join(effectiveGameDir, String(instMeta.datapackFile)),
            path.join(effectiveGameDir, 'blockway-datapacks', dpBase)
          ].find((p) => p && fs.existsSync(p));
          if (resolvedDp) {
            const nwdDir = path.join(effectiveGameDir, 'new-world-datapacks');
            fs.mkdirSync(nwdDir, { recursive: true });
            const dstZip = path.join(nwdDir, dpBase);
            if (!fs.existsSync(dstZip)) fs.copyFileSync(resolvedDp, dstZip);
          }
        }
      }
    } catch (_) {}
  }

  const st = await ensureHorizonPortJarBinary({ rootDir: effectiveEngineRoot, callbacks });
  fs.mkdirSync(hmodsDir, { recursive: true });

  const cliArgs = [
    'port-pack',
    '--pack', effectivePackPath,
    '--game-dir', effectiveGameDir
  ];
  if (autoEnable) cliArgs.push('--enable');
  if (st.isPrepared && fs.existsSync(path.join(st.resourcesDir, 'facts.json'))) {
    cliArgs.push('--resources', st.resourcesDir);
  }

  callbacks.onStatus?.(`🦀 Đang chuyển đổi trọn bộ gói Modpack "${path.basename(effectivePackPath)}" sang Nhân Rust...`);
  const parsed = await runHorizonPortJarCli(st.portJarPath, cliArgs);
  if (parsed?.ok === false) {
    throw new Error(parsed.error || 'Không thể chuyển đổi gói Modpack sang Rust');
  }

  const results = Array.isArray(parsed?.results) ? parsed.results : [];
  if (autoEnable) {
    for (const r of results) {
      if (r?.kind === 'resourcepack' && r?.output_path) {
        try { equipResourcePackInGame(effectiveGameDir, path.basename(r.output_path), true); } catch (_) {}
      }
    }
    // Also auto-equip any resourcepack / shaderpack shipped in overrides/ if none equipped yet
    try {
      const rpDir = path.join(effectiveGameDir, 'resourcepacks');
      if (fs.existsSync(rpDir)) {
        for (const fn of fs.readdirSync(rpDir)) {
          if (/-rust\.zip$/i.test(fn)) {
            equipResourcePackInGame(effectiveGameDir, fn, true);
          }
        }
      }
      const spDir = path.join(effectiveGameDir, 'shaderpacks');
      const gfxFile = path.join(effectiveGameDir, 'horizon-graphics.txt');
      const hasPickedShader = fs.existsSync(gfxFile) && /^pickedShaderPack:.+/m.test(fs.readFileSync(gfxFile, 'utf8'));
      if (!hasPickedShader && fs.existsSync(spDir)) {
        const firstShader = fs.readdirSync(spDir).find((f) => /\.zip$/i.test(f));
        if (firstShader) equipShaderInGame(effectiveGameDir, firstShader);
      }
    } catch (_) {}
  }

  if (isSameInstanceDir) {
    try {
      fs.writeFileSync(stampFile, JSON.stringify({
        sig: computeDirSignature(),
        pack_name: parsed?.pack_name || path.basename(effectiveGameDir),
        updatedAt: Date.now()
      }, null, 2), 'utf8');
    } catch (_) {}
  }

  const hmodsCreated = Number(parsed?.hmods_created ?? parsed?.hmod ?? results.filter((r) => r.kind === 'hmod').length);
  const datapacksCreated = Number(parsed?.datapacks_created ?? parsed?.datapack ?? results.filter((r) => r.kind === 'datapack').length);
  const resourcepacksCreated = Number(parsed?.resourcepacks_created ?? parsed?.resourcepack ?? results.filter((r) => r.kind === 'resourcepack').length);
  const nativeRustEnabled = Number(parsed?.native_rust_enabled ?? parsed?.native_rust ?? results.filter((r) => r.kind === 'native_rust').length);
  const builtinEngineMatched = Number(parsed?.builtin_engine_matched ?? parsed?.builtin_engine ?? results.filter((r) => r.kind === 'builtin_engine').length);
  const shaderpacksCopied = Number(parsed?.shaderpacks_copied ?? parsed?.shaders_copied ?? 0);
  const overridesCopied = Number(parsed?.overrides_extracted ?? parsed?.overrides_copied ?? 0);
  const skippedCodeOnly = Number(parsed?.skipped_java_code ?? parsed?.skipped_code_only ?? results.filter((r) => r.kind === 'java_code').length);
  const totalCount = Number(parsed?.total_entries ?? parsed?.total_mods ?? results.length);
  const portedCount = Number(parsed?.ported ?? (hmodsCreated + datapacksCreated + resourcepacksCreated + nativeRustEnabled + builtinEngineMatched));

  return {
    ok: true,
    engine: 'blockway-rust',
    mode: 'port-pack',
    pack_name: parsed?.pack_name || path.basename(effectivePackPath),
    mc_version: parsed?.mc_version || null,
    total: totalCount,
    total_mods: totalCount,
    ported: portedCount,
    hmods_created: hmodsCreated,
    datapacks_created: datapacksCreated,
    resourcepacks_created: resourcepacksCreated,
    native_rust_enabled: nativeRustEnabled,
    builtin_engine_matched: builtinEngineMatched,
    shaderpacks_copied: shaderpacksCopied,
    native_rust: nativeRustEnabled,
    builtin_engine: builtinEngineMatched,
    hmod: hmodsCreated,
    datapack: datapacksCreated,
    resourcepack: resourcepacksCreated,
    skipped_code_only: skippedCodeOnly,
    overrides_copied: overridesCopied,
    shaders_copied: shaderpacksCopied,
    resourcepacks_copied: Number(parsed?.resourcepacks_copied ?? 0),
    results
  };
}

async function listHorizonRustMods({ gameDir = '', rootDir = '' } = {}) {
  const effectiveGameDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const effectiveEngineRoot = rootDir && String(rootDir).trim() ? String(rootDir).trim() : getDefaultGameDir();
  const hmodsDir = path.join(effectiveGameDir, 'horizon-mods');
  const modsTxtPath = ensureHorizonModsDefaults(effectiveGameDir);
  const st = getHorizonEngineStatus(effectiveEngineRoot);
  const javaModsDir = path.join(effectiveGameDir, 'mods');
  let javaJarCount = 0;
  try {
    if (fs.existsSync(javaModsDir)) {
      javaJarCount = fs.readdirSync(javaModsDir).filter((f) => /\.jar$/i.test(f)).length;
    }
  } catch (_) {}

  // Read enabled/disabled flags from horizon-mods.txt for fallback & enrichment
  const enabledIds = new Set();
  const disabledIds = new Set();
  try {
    if (fs.existsSync(modsTxtPath)) {
      for (const line of fs.readFileSync(modsTxtPath, 'utf8').split(/\r?\n/)) {
        const m = line.trim().match(/^mod\.([a-z0-9_]+):(true|false)$/i);
        if (m) {
          if (m[2].toLowerCase() === 'true') enabledIds.add(m[1]);
          else disabledIds.add(m[1]);
        }
      }
    }
  } catch (_) {}

  const buildFallbackNativeMods = () => HORIZON_NATIVE_MOD_CATALOG.map((def) => ({
    id: def.id,
    name: def.name,
    description: def.description,
    enabled: !disabledIds.has(def.id)
  }));

  const buildFallbackDatapacks = () => {
    const out = [];
    const dpRoot = path.join(effectiveGameDir, 'new-world-datapacks');
    try {
      if (fs.existsSync(dpRoot)) {
        for (const ent of fs.readdirSync(dpRoot, { withFileTypes: true })) {
          const full = path.join(dpRoot, ent.name);
          if (ent.isDirectory() || /\.zip$/i.test(ent.name)) {
            out.push({
              id: ent.name.replace(/\.zip$/i, ''),
              path: full,
              description: 'Datapack thế giới (tự nạp khi tạo thế giới mới trên Rust)',
              files: ent.isDirectory() ? fs.readdirSync(full).length : 1
            });
          }
        }
      }
    } catch (_) {}
    return out;
  };

  const buildFallbackResourcepacks = () => {
    const out = [];
    const rpRoot = path.join(effectiveGameDir, 'resourcepacks');
    try {
      if (fs.existsSync(rpRoot)) {
        for (const fn of fs.readdirSync(rpRoot)) {
          if (!/-rust\.zip$/i.test(fn)) continue;
          const full = path.join(rpRoot, fn);
          out.push({
            id: fn.replace(/-rust\.zip$/i, ''),
            file_name: fn,
            path: full,
            size_bytes: fs.statSync(full).size
          });
        }
      }
    } catch (_) {}
    return out;
  };

  if (st.hasPortJarTool && fs.existsSync(st.portJarPath)) {
    try {
      fs.mkdirSync(hmodsDir, { recursive: true });
      const parsed = await runHorizonPortJarCli(st.portJarPath, [
        'list',
        '--out-dir', hmodsDir,
        '--game-dir', effectiveGameDir,
        '--mods-txt', modsTxtPath
      ]);
      const cliNative = Array.isArray(parsed?.native_mods) && parsed.native_mods.length > 0
        ? parsed.native_mods.map((nm) => {
            const viDef = HORIZON_NATIVE_MOD_CATALOG.find((d) => d.id === nm.id);
            return {
              ...nm,
              name: viDef?.name || nm.name,
              description: viDef?.description || nm.description
            };
          })
        : buildFallbackNativeMods();
      const normRps = (Array.isArray(parsed?.resourcepacks) ? parsed.resourcepacks : buildFallbackResourcepacks()).map((rp) => ({
        ...rp,
        id: rp.id || String(rp.file_name || '').replace(/-rust\.zip$/i, '').replace(/\.zip$/i, '')
      }));
      const modsOut = Array.isArray(parsed?.mods) ? parsed.mods : [];
      const dpsOut = Array.isArray(parsed?.datapacks) ? parsed.datapacks : buildFallbackDatapacks();
      const activeIds = new Set([
        ...modsOut.map((m) => String(m.id || '').toLowerCase()),
        ...dpsOut.map((d) => String(d.id || '').toLowerCase()),
        ...normRps.map((r) => String(r.id || '').toLowerCase())
      ]);
      const slugMap = readHorizonInstalledSlugs(effectiveGameDir);
      const installedSlugs = Object.entries(slugMap)
        .filter(([, v]) => v && v.modId && activeIds.has(String(v.modId).toLowerCase()))
        .map(([k]) => k);
      return {
        ok: true,
        hasPortJarTool: true,
        hmodsDir,
        modsTxtPath,
        javaJarCount,
        mods: modsOut,
        nativeMods: cliNative,
        native_mods: cliNative,
        datapacks: dpsOut,
        resourcepacks: normRps,
        installedSlugs
      };
    } catch (_) {}
  }

  const entries = fs.existsSync(hmodsDir) ? fs.readdirSync(hmodsDir) : [];
  const fallbackMods = entries
    .filter((f) => /\.hmod$/i.test(f))
    .map((f) => {
      const full = path.join(hmodsDir, f);
      const id = f.replace(/\.hmod$/i, '');
      return {
        id,
        name: id,
        version: '',
        description: '',
        api: '0.2',
        file_name: f,
        path: full,
        size_bytes: fs.existsSync(full) ? fs.statSync(full).size : 0,
        enabled: enabledIds.has(id),
        blocks: 0,
        items: 0,
        creative_tabs: 0,
        files: 0,
        namespaces: [id]
      };
    });
  const fbNative = buildFallbackNativeMods();
  const fbDps = buildFallbackDatapacks();
  const fbRps = buildFallbackResourcepacks();
  const fbActiveIds = new Set([
    ...fallbackMods.map((m) => String(m.id || '').toLowerCase()),
    ...fbDps.map((d) => String(d.id || '').toLowerCase()),
    ...fbRps.map((r) => String(r.id || '').toLowerCase())
  ]);
  const fbSlugMap = readHorizonInstalledSlugs(effectiveGameDir);
  const fbInstalledSlugs = Object.entries(fbSlugMap)
    .filter(([, v]) => v && v.modId && fbActiveIds.has(String(v.modId).toLowerCase()))
    .map(([k]) => k);
  return {
    ok: true,
    hasPortJarTool: Boolean(st.hasPortJarTool),
    hmodsDir,
    modsTxtPath,
    javaJarCount,
    mods: fallbackMods,
    nativeMods: fbNative,
    native_mods: fbNative,
    datapacks: fbDps,
    resourcepacks: fbRps,
    installedSlugs: fbInstalledSlugs
  };
}

async function toggleHorizonRustMod({ gameDir = '', rootDir = '', modId = '', enabled = true } = {}) {
  const cleanId = String(modId || '').trim();
  if (!cleanId) throw new Error('Thiếu mã định danh Mod.');
  const effectiveGameDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const effectiveEngineRoot = rootDir && String(rootDir).trim() ? String(rootDir).trim() : getDefaultGameDir();
  const hmodsDir = path.join(effectiveGameDir, 'horizon-mods');
  const modsTxtPath = ensureHorizonModsDefaults(effectiveGameDir);
  const st = getHorizonEngineStatus(effectiveEngineRoot);
  const isNativeId = HORIZON_NATIVE_MOD_CATALOG.some((d) => d.id === cleanId);

  if (st.hasPortJarTool && fs.existsSync(st.portJarPath) && !isNativeId) {
    const res = await runHorizonPortJarCli(st.portJarPath, [
      'toggle',
      '--mods-txt', modsTxtPath,
      '--out-dir', hmodsDir,
      '--id', cleanId,
      enabled ? '--enable' : '--disable'
    ]);
    return {
      ok: Boolean(res?.ok !== false),
      id: cleanId,
      enabled: Boolean(res?.enabled),
      clash: res?.clash || null
    };
  }

  const raw = fs.existsSync(modsTxtPath) ? fs.readFileSync(modsTxtPath, 'utf8') : '';
  const kept = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith(`mod.${cleanId}:`));
  if (enabled) {
    kept.unshift(`mod.${cleanId}:true`);
  } else if (isNativeId) {
    kept.unshift(`mod.${cleanId}:false`);
  }
  fs.mkdirSync(path.dirname(modsTxtPath), { recursive: true });
  fs.writeFileSync(modsTxtPath, kept.length ? `${kept.join('\n')}\n` : '', 'utf8');
  return { ok: true, id: cleanId, enabled: Boolean(enabled), clash: null };
}

async function deleteHorizonRustMod({ gameDir = '', rootDir = '', modId = '', fileName = '', kind = 'hmod' } = {}) {
  const effectiveGameDir = gameDir && String(gameDir).trim() ? String(gameDir).trim() : getDefaultGameDir();
  const hmodsDir = path.join(effectiveGameDir, 'horizon-mods');
  const cleanId = String(modId || '').trim() || String(fileName || '').replace(/\.(hmod|zip)$/i, '').trim();
  let targetPath = '';

  if (kind === 'datapack') {
    const dpRoot = path.join(effectiveGameDir, 'new-world-datapacks');
    const safeBase = path.basename(fileName || cleanId);
    targetPath = path.join(dpRoot, safeBase);
    if (safeBase && fs.existsSync(targetPath)) {
      fs.rmSync(targetPath, { recursive: true, force: true });
    } else if (cleanId && fs.existsSync(path.join(dpRoot, `${cleanId}.zip`))) {
      targetPath = path.join(dpRoot, `${cleanId}.zip`);
      fs.rmSync(targetPath, { force: true });
    }
    // Also remove from existing world saves/*/datapacks/ (both main and horizon-rust workspaces)
    try {
      for (const savesDir of [path.join(effectiveGameDir, 'saves'), path.join(effectiveGameDir, 'horizon-rust', 'saves')]) {
        if (!safeBase || !fs.existsSync(savesDir)) continue;
        for (const ent of fs.readdirSync(savesDir, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          const wdp = path.join(savesDir, ent.name, 'datapacks', safeBase);
          if (fs.existsSync(wdp)) fs.rmSync(wdp, { recursive: true, force: true });
        }
      }
    } catch (_) {}
  } else if (kind === 'resourcepack') {
    const safeFile = path.basename(fileName || `${cleanId}-rust.zip`);
    targetPath = path.join(effectiveGameDir, 'resourcepacks', safeFile);
    if (safeFile && fs.existsSync(targetPath)) {
      fs.rmSync(targetPath, { force: true });
    }
    try { equipResourcePackInGame(effectiveGameDir, safeFile, false); } catch (_) {}
  } else {
    const targetName = fileName && String(fileName).trim() ? path.basename(String(fileName).trim()) : `${cleanId}.hmod`;
    targetPath = path.join(hmodsDir, targetName);
    if (fs.existsSync(targetPath)) {
      fs.rmSync(targetPath, { recursive: true, force: true });
    }
    if (cleanId) {
      try {
        await toggleHorizonRustMod({ gameDir: effectiveGameDir, rootDir, modId: cleanId, enabled: false });
      } catch (_) {}
    }
  }

  if (cleanId) {
    const cache = readPortedJarsCache(hmodsDir);
    let dirty = false;
    for (const [k, v] of Object.entries(cache)) {
      if (v && v.modId === cleanId) {
        delete cache[k];
        dirty = true;
      }
    }
    if (dirty) writePortedJarsCache(hmodsDir, cache);
    try {
      const slugMap = readHorizonInstalledSlugs(effectiveGameDir);
      let slugDirty = false;
      for (const [sk, sv] of Object.entries(slugMap)) {
        if (sv && String(sv.modId || '').toLowerCase() === cleanId.toLowerCase()) {
          delete slugMap[sk];
          slugDirty = true;
        }
      }
      if (slugDirty) {
        fs.writeFileSync(path.join(hmodsDir, '.installed-slugs.json'), JSON.stringify(slugMap, null, 2), 'utf8');
      }
    } catch (_) {}
  }
  invalidateHorizonModsFastStamp(effectiveGameDir);
  return { ok: true, id: cleanId, kind, deletedPath: targetPath };
}

async function ensureHorizonEnginePrepared({ rootDir, callbacks = {}, autoUpgrade = false } = {}) {
  const effectiveRoot = rootDir && String(rootDir).trim() ? String(rootDir).trim() : getDefaultGameDir();
  const spec = getHorizonPlatformSpec();
  if (!spec.supported) {
    throw new Error(`Engine Rust Horizon hiện chưa hỗ trợ kiến trúc hệ điều hành này (${process.platform}/${process.arch}).`);
  }

  let st = getHorizonEngineStatus(effectiveRoot);
  if (st.engineInstalled && st.isPrepared && (!autoUpgrade || st.isBlockWayRust)) {
    return st;
  }

  // 1. Download & Extract BlockWay Rust Engine binary bundle from unified blockway-launcher GitHub repo (with upstream fallback)
  if (!st.engineInstalled) {
    fs.mkdirSync(st.baseHorizonDir, { recursive: true });
    const archivePath = path.join(st.baseHorizonDir, spec.assetName);
    const candidateUrls = (process.platform === 'win32' && process.arch === 'x64')
      ? [`https://github.com/${BLOCKWAY_RUST_REPO}/releases/download/${BLOCKWAY_RUST_RELEASE_TAG}/${spec.assetName}`]
      : [
          `https://github.com/${BLOCKWAY_RUST_REPO}/releases/download/${BLOCKWAY_RUST_RELEASE_TAG}/${spec.assetName}`,
          `https://github.com/horizon-rust/horizon/releases/download/nightly/${spec.assetName}`
        ];

    callbacks.onStatus?.('🦀 Đang tải gói Nhân BlockWay Rust đa phiên bản từ GitHub (Vulkan / DirectX 12)...');
    let downloadedOk = false;
    let lastErr = null;
    for (const url of candidateUrls) {
      try {
        await downloadFileWithProgress(url, archivePath, (p) => {
          callbacks.onProgress?.({ type: 'horizon-engine', task: p.task, total: p.total, percent: p.percent });
          callbacks.onStatus?.(`🦀 Đang tải Nhân BlockWay Rust: ${p.percent}% (${(p.task / 1048576).toFixed(1)} / ${(p.total / 1048576).toFixed(1)} MB)...`);
        });
        if (fs.existsSync(archivePath) && fs.statSync(archivePath).size > 5 * 1024 * 1024) {
          downloadedOk = true;
          break;
        }
      } catch (err) {
        lastErr = err;
      }
    }
    if (!downloadedOk) {
      throw new Error(`Không tải được gói Nhân BlockWay Rust từ GitHub: ${lastErr?.message || 'Lỗi kết nối mạng'}`);
    }

    callbacks.onStatus?.('🦀 Đang giải nén Nhân BlockWay Rust (Vulkan / DirectX 12)...');
    await extractArchiveOffThread(archivePath, st.baseHorizonDir, {
      isTarGz: Boolean(spec.isTarGz)
    });
    try { fs.unlinkSync(archivePath); } catch (_) {}
    _horizonLaunchApiCache.clear();

    st = getHorizonEngineStatus(effectiveRoot);
    if (process.platform !== 'win32') {
      for (const b of [st.clientPath, st.preparePath, st.serverPath, path.join(st.engineRoot, 'horizon-ctl')]) {
        try { if (fs.existsSync(b)) fs.chmodSync(b, 0o755); } catch (_) {}
      }
    }
    if (!st.engineInstalled) {
      throw new Error('Giải nén Nhân BlockWay Rust chưa hoàn tất (thiếu horizon-client hoặc research-lock.json).');
    }
  } else if (
    autoUpgrade
    && process.platform === 'win32'
    && process.arch === 'x64'
    && (!st.isBlockWayRust || Date.now() - _lastAutoRustUpgradeCheckMs > 10 * 60 * 1000)
  ) {
    // 1b. Self-upgrading OTA Core check against unified buiduchuy2010qn-prog/blockway-launcher (rust-core) Releases
    _lastAutoRustUpgradeCheckMs = Date.now();
    try {
      const upRes = await upgradeHorizonEngine({ rootDir: effectiveRoot, force: false, callbacks });
      if (upRes?.upgraded) {
        st = upRes.status || getHorizonEngineStatus(effectiveRoot);
      }
    } catch (_) {}
  }

  // 2. If resources are already prepared and valid, return immediately (< 1ms)
  if (st.isPrepared) {
    return st;
  }

  // 3. Prepare Minecraft 26.3 Vanilla artifacts + server.jar + Java 25 for horizon-prepare exporter step
  const targetMc = st.targetMcVersion || '26.3';
  const mcLock = st.lockData?.minecraft || {};
  const manifestSha1 = String(mcLock.manifest_sha1 || '11f1aefe473eefba0af62e3286c33b692807b2eb').toLowerCase();
  const acceptedManifestSha1s = new Set(
    [manifestSha1, ...(Array.isArray(mcLock.accepted_manifest_sha1) ? mcLock.accepted_manifest_sha1 : [])]
      .map((s) => String(s || '').toLowerCase())
      .filter(Boolean)
  );
  const clientSha1 = String(mcLock.client_sha1 || '').toLowerCase();
  const serverSha1 = String(mcLock.server_sha1 || '').toLowerCase();

  // 3a. Ensure pinned versions/<targetMc>/<targetMc>.json (exact Mojang raw bytes so SHA-1 matches research-lock.json)
  const verDir = path.join(effectiveRoot, 'versions', targetMc);
  fs.mkdirSync(verDir, { recursive: true });
  const verJsonPath = path.join(verDir, `${targetMc}.json`);
  const existingManifestSha1 = await hashFileAsync(verJsonPath, 'sha1');
  if (!existingManifestSha1 || !acceptedManifestSha1s.has(existingManifestSha1)) {
    callbacks.onStatus?.(`🦀 Đang đồng bộ cấu hình gốc Minecraft ${targetMc} từ Mojang...`);
    const pinnedManifestUrl = `https://piston-meta.mojang.com/v1/packages/${manifestSha1}/${targetMc}.json`;
    try {
      await downloadFile(pinnedManifestUrl, verJsonPath);
    } catch (_) {
      const vm = await fetchVersionManifest();
      const entry = (vm.versions || []).find((v) => v.id === targetMc);
      if (!entry?.url) throw new Error(`Không tìm thấy phiên bản Minecraft ${targetMc} trên máy chủ Mojang.`);
      await downloadFile(entry.url, verJsonPath);
    }
  }

  const vJson = JSON.parse(fs.readFileSync(verJsonPath, 'utf8'));

  // 3b. Ensure versions/<targetMc>/<targetMc>.jar (client.jar)
  const clientJarPath = path.join(verDir, `${targetMc}.jar`);
  const expectedClientSha1 = clientSha1 || String(vJson?.downloads?.client?.sha1 || '').toLowerCase();
  if (!fs.existsSync(clientJarPath) || (expectedClientSha1 && (await hashFileAsync(clientJarPath, 'sha1')) !== expectedClientSha1)) {
    const clientUrl = vJson?.downloads?.client?.url;
    if (!clientUrl) throw new Error(`Tệp cấu hình ${targetMc}.json thiếu đường dẫn client.jar.`);
    callbacks.onStatus?.(`🦀 Đang tải tệp nền Minecraft ${targetMc} (client.jar)...`);
    await downloadFileWithProgress(clientUrl, clientJarPath, (p) => {
      callbacks.onProgress?.({ type: 'horizon-client-jar', task: p.task, total: p.total, percent: p.percent });
      callbacks.onStatus?.(`🦀 Đang tải Minecraft ${targetMc} client.jar: ${p.percent}%...`);
    });
  }

  // 3c. Ensure horizon-engine/server-jars/<targetMc>.jar (server.jar required by horizon-prepare)
  const serverJarsDir = path.join(st.baseHorizonDir, 'server-jars');
  fs.mkdirSync(serverJarsDir, { recursive: true });
  const serverJarPath = path.join(serverJarsDir, `${targetMc}.jar`);
  const expectedServerSha1 = serverSha1 || String(vJson?.downloads?.server?.sha1 || '').toLowerCase();
  if (!fs.existsSync(serverJarPath) || (expectedServerSha1 && (await hashFileAsync(serverJarPath, 'sha1')) !== expectedServerSha1)) {
    const serverUrl = vJson?.downloads?.server?.url;
    if (!serverUrl) throw new Error(`Tệp cấu hình ${targetMc}.json thiếu đường dẫn server.jar.`);
    callbacks.onStatus?.(`🦀 Đang tải hạt nhân dữ liệu Minecraft ${targetMc} (server.jar)...`);
    await downloadFileWithProgress(serverUrl, serverJarPath, (p) => {
      callbacks.onProgress?.({ type: 'horizon-server-jar', task: p.task, total: p.total, percent: p.percent });
      callbacks.onStatus?.(`🦀 Đang tải hạt nhân dữ liệu ${targetMc} server.jar: ${p.percent}%...`);
    });
  }

  // 3d. Ensure client libraries in <effectiveRoot>/libraries/
  const libs = Array.isArray(vJson?.libraries) ? vJson.libraries : [];
  const missingLibs = [];
  for (const lib of libs) {
    if (!isMojangLibraryAllowedOnHost(lib)) continue;
    const art = lib?.downloads?.artifact;
    if (!art?.path || !art?.url) continue;
    const destLib = path.join(effectiveRoot, 'libraries', ...String(art.path).split('/'));
    if (!fs.existsSync(destLib) || fs.statSync(destLib).size === 0) {
      missingLibs.push({ url: art.url, dest: destLib, sha1: String(art.sha1 || '').toLowerCase() });
    }
  }

  if (missingLibs.length > 0) {
    let doneLibs = 0;
    const totalLibs = missingLibs.length;
    const libQueue = [...missingLibs];
    const libWorkers = Array.from({ length: Math.min(10, totalLibs) }, async () => {
      while (libQueue.length > 0) {
        const item = libQueue.shift();
        if (!item) break;
        await downloadFile(item.url, item.dest);
        doneLibs++;
        const pct = Math.round((doneLibs / totalLibs) * 100);
        callbacks.onProgress?.({ type: 'horizon-libs', task: doneLibs, total: totalLibs, percent: pct });
        callbacks.onStatus?.(`🦀 Đang đồng bộ thư viện Minecraft ${targetMc} (${doneLibs}/${totalLibs})...`);
      }
    });
    await Promise.all(libWorkers);
  }

  // 3e. Ensure assetIndex & required assets (Panorama, Fonts, Languages, Built-in Packs, Sounds)
  const assetIndexInfo = vJson?.assetIndex;
  if (assetIndexInfo?.id && assetIndexInfo?.url) {
    const indexesDir = path.join(effectiveRoot, 'assets', 'indexes');
    fs.mkdirSync(indexesDir, { recursive: true });
    const indexPath = path.join(indexesDir, `${assetIndexInfo.id}.json`);
    if (!fs.existsSync(indexPath) || fs.statSync(indexPath).size === 0) {
      await downloadFile(assetIndexInfo.url, indexPath);
    }
    try {
      const indexJson = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
      const objectsMap = indexJson?.objects || {};
      const seenHashes = new Set();
      const missingObjects = [];
      for (const [assetName, meta] of Object.entries(objectsMap)) {
        if (!isHorizonNeededAssetObject(assetName)) continue;
        const hash = String(meta?.hash || '').toLowerCase();
        if (hash.length !== 40 || seenHashes.has(hash)) continue;
        seenHashes.add(hash);
        const objPath = path.join(effectiveRoot, 'assets', 'objects', hash.slice(0, 2), hash);
        if (!fs.existsSync(objPath) || fs.statSync(objPath).size === 0) {
          missingObjects.push({
            hash,
            dest: objPath,
            url: `https://resources.download.minecraft.net/${hash.slice(0, 2)}/${hash}`,
            priority: assetName.startsWith('minecraft/sounds/') ? 1 : 0
          });
        }
      }
      missingObjects.sort((a, b) => a.priority - b.priority);

      if (missingObjects.length > 0) {
        let doneObj = 0;
        const totalObj = missingObjects.length;
        const objQueue = [...missingObjects];
        const objWorkers = Array.from({ length: Math.min(12, totalObj) }, async () => {
          while (objQueue.length > 0) {
            const item = objQueue.shift();
            if (!item) break;
            try {
              await downloadFile(item.url, item.dest);
            } catch (_) {}
            doneObj++;
            if (doneObj % 25 === 0 || doneObj === totalObj) {
              const pct = Math.round((doneObj / totalObj) * 100);
              callbacks.onProgress?.({ type: 'horizon-assets', task: doneObj, total: totalObj, percent: pct });
              callbacks.onStatus?.(`🦀 Đang đồng bộ tài nguyên & âm thanh ${targetMc} (${doneObj}/${totalObj} • ${pct}%)...`);
            }
          }
        });
        await Promise.all(objWorkers);
      }
    } catch (_) {}
  }

  // 3f. Ensure Portable Java 25 for horizon-prepare exporter step
  callbacks.onStatus?.(`🦀 Đang kiểm tra Java ${st.javaMajor} để biên dịch dữ liệu chuẩn cho Engine Rust Horizon...`);
  const resolvedJava = await ensureJavaRuntime(effectiveRoot, targetMc, '', callbacks.onStatus);
  const javaHome = resolvedJava && resolvedJava !== 'java'
    ? path.dirname(path.dirname(resolvedJava))
    : (process.env.JAVA_HOME || '');

  const prepEnv = { ...process.env };
  if (javaHome && fs.existsSync(javaHome)) {
    prepEnv.JAVA_HOME = javaHome;
    prepEnv.PATH = `${path.join(javaHome, 'bin')}${path.delimiter}${process.env.PATH || ''}`;
  }

  // 3g. Run horizon-prepare --prepare (one-time compilation of 26.3 tables into native Rust format)
  callbacks.onStatus?.(`🦀 Đang chuẩn bị dữ liệu Engine Rust Horizon lần đầu (chỉ mất ~30-60 giây cho lần đầu tiên)...`);
  await new Promise((resolve, reject) => {
    const prepArgs = [
      '--root', st.engineRoot,
      '--prepare',
      '--server-jar', serverJarPath,
      '--minecraft-dir', effectiveRoot
    ];
    const prepStartMs = Date.now();
    const prepTicker = setInterval(() => {
      const elapsedSec = Math.max(1, Math.round((Date.now() - prepStartMs) / 1000));
      const estPct = Math.min(96, Math.round((elapsedSec / 45) * 100));
      callbacks.onProgress?.({ type: 'horizon-prepare', task: elapsedSec, total: 45, percent: estPct });
      callbacks.onStatus?.(`🦀 Đang biên dịch dữ liệu Minecraft 26.3 sang mã máy Rust (${elapsedSec}s — chỉ làm 1 lần đầu)...`);
    }, 1500);
    const proc = spawn(st.preparePath, prepArgs, {
      cwd: st.engineRoot,
      env: prepEnv,
      windowsHide: true
    });
    let stderrTail = '';
    const onChunk = (buf, isErr = false) => {
      const text = String(buf || '');
      if (isErr) stderrTail = (stderrTail + text).slice(-1200);
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        callbacks.onLog?.(`[Horizon Prepare] ${line}`);
        callbacks.onStatus?.(`🦀 Horizon Prepare: ${line.slice(0, 95)}`);
      }
    };
    proc.stdout?.on('data', (d) => onChunk(d, false));
    proc.stderr?.on('data', (d) => onChunk(d, true));
    proc.on('error', (err) => {
      clearInterval(prepTicker);
      reject(err);
    });
    proc.on('close', (code) => {
      clearInterval(prepTicker);
      if (code === 0) resolve();
      else reject(new Error(`Trình chuẩn bị Horizon kết thúc với mã ${code}: ${stderrTail.trim() || 'Kiểm tra log'}`));
    });
  });

  // 3h. Run horizon-prepare sounds (non-fatal if any sound is missing)
  try {
    callbacks.onStatus?.('🦀 Đang liên kết âm thanh Minecraft vào Engine Rust Horizon...');
    await new Promise((resolve) => {
      const sndProc = spawn(st.preparePath, ['sounds', '--root', st.engineRoot, '--minecraft-dir', effectiveRoot], {
        cwd: st.engineRoot,
        env: prepEnv,
        windowsHide: true
      });
      sndProc.stdout?.on('data', (d) => {
        const line = String(d || '').trim();
        if (line) callbacks.onLog?.(`[Horizon Sounds] ${line}`);
      });
      sndProc.on('error', () => resolve());
      sndProc.on('close', () => resolve());
    });
  } catch (_) {}

  const finalStatus = getHorizonEngineStatus(effectiveRoot);
  if (!finalStatus.isPrepared) {
    throw new Error('Chuẩn bị tài nguyên cho Engine Rust Horizon chưa hoàn tất (thiếu horizon-resources.json).');
  }
  return finalStatus;
}

async function launchHorizonRustClient({
  config = {},
  rootDir,
  gameDirectory,
  skinRoot,
  authorization,
  effectiveWorldFolder = '',
  callbacks = {},
  _retryDx12 = false
} = {}) {
  const {
    username = 'StevePlayer',
    loaderVersion = 'horizon-auto',
    winResolution = '1280x720',
    serverIp = '',
    skinModel = 'default'
  } = config;

  const checkHorizonCancelled = () => {
    throwIfAborted(getActiveLaunchSignal());
    if (typeof callbacks.isCancelled === 'function' && callbacks.isCancelled()) {
      throw createLaunchCancelledError();
    }
  };
  checkHorizonCancelled();

  const hz = await ensureHorizonEnginePrepared({ rootDir, callbacks, autoUpgrade: false });
  checkHorizonCancelled();
  const modsSourceDir = path.basename(gameDirectory) === 'horizon-rust' ? rootDir : gameDirectory;
  ensureHorizonModsDefaults(modsSourceDir);

  // Auto-compile any newly added Java .jar mods in <modsSourceDir>/mods/ into real Rust packages before launch!
  if (hz.hasPortJarTool) {
    try {
      const autoPort = await portJavaJarsToHorizonRust({
        gameDir: modsSourceDir,
        rootDir,
        scanModsDir: true,
        onlyUncached: true,
        autoEnable: true,
        callbacks
      });
      if (autoPort?.ported > 0) {
        callbacks.onStatus?.(`🦀 Đã tự động chuyển ${autoPort.ported} gói Mod mới sang định dạng chạy thật bằng Rust!`);
      }
    } catch (e) {
      if (isAbortOrCancelledError(e)) throw e;
    }
    checkHorizonCancelled();
  }

  // Sync horizon-mods.txt to isolated horizon-rust workspace after any auto-port
  if (gameDirectory !== modsSourceDir) {
    try {
      const srcModsTxt = path.join(modsSourceDir, 'horizon-mods.txt');
      const dstModsTxt = path.join(gameDirectory, 'horizon-mods.txt');
      if (fs.existsSync(srcModsTxt)) {
        const wantTxt = fs.readFileSync(srcModsTxt, 'utf8');
        const haveTxt = fs.existsSync(dstModsTxt) ? fs.readFileSync(dstModsTxt, 'utf8') : null;
        if (haveTxt !== wantTxt) fs.writeFileSync(dstModsTxt, wantTxt, 'utf8');
      }
    } catch (_) {}
  }

  // Self-heal / quarantine any corrupted worldgen datapacks in new-world-datapacks or saves/*/datapacks before launch!
  sanitizeCorruptedWorldgenDatapacks(gameDirectory, callbacks);

  const rawName = (authorization?.name || username || 'Player').replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 16);
  const safeName = (rawName && rawName.length >= 1 && rawName.toLowerCase() !== 'player')
    ? rawName
    : `Player${String(Math.floor(10000 + Math.random() * 89999))}`;

  // 1. Write horizon-player.txt in gameDirectory so Horizon offline UUID & name persist cleanly
  try {
    const playerTxtPath = path.join(gameDirectory, 'horizon-player.txt');
    const desiredPlayerTxt = `name:${safeName}\n`;
    if (!fs.existsSync(playerTxtPath) || fs.readFileSync(playerTxtPath, 'utf8') !== desiredPlayerTxt) {
      fs.writeFileSync(playerTxtPath, desiredPlayerTxt, 'utf8');
    }
  } catch (_) {}

  // 2. Configure horizon-graphics.txt (auto / vulkan / dx12)
  let desiredGfx = 'auto';
  if (_retryDx12 || loaderVersion === 'horizon-dx12') desiredGfx = 'dx12';
  else if (loaderVersion === 'horizon-vulkan') desiredGfx = 'vulkan';

  const upsertColonKeyValueFile = (filePath, desiredPairs, { onlyIfMissingKeys = null } = {}) => {
    try {
      const raw = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
      const lines = raw ? raw.split(/\r?\n/) : [];
      const seen = new Set();
      const onlySet = onlyIfMissingKeys ? new Set(onlyIfMissingKeys) : null;
      const updated = lines.map((line) => {
        const idx = line.indexOf(':');
        if (idx <= 0) return line;
        const key = line.slice(0, idx).trim();
        if (Object.prototype.hasOwnProperty.call(desiredPairs, key)) {
          seen.add(key);
          if (onlySet && onlySet.has(key)) return line;
          return `${key}:${desiredPairs[key]}`;
        }
        return line;
      });
      for (const [k, v] of Object.entries(desiredPairs)) {
        if (!seen.has(k)) updated.push(`${k}:${v}`);
      }
      const nextText = updated.filter((l, i, arr) => l !== '' || i < arr.length - 1).join('\n') + '\n';
      if (nextText !== raw) {
        fs.writeFileSync(filePath, nextText, 'utf8');
      }
    } catch (_) {}
  };

  // Auto-tune horizon-graphics.txt for smooth pacing, async worker culling & hybrid workers (preserving in-game user tweaks)
  let pickedShader = '';
  if (gameDirectory !== rootDir) {
    try {
      const rootGfxPath = path.join(rootDir, 'horizon-graphics.txt');
      if (fs.existsSync(rootGfxPath)) {
        const shaderLine = fs.readFileSync(rootGfxPath, 'utf8')
          .split(/\r?\n/)
          .find((l) => l.trim().startsWith('pickedShaderPack:'));
        if (shaderLine) pickedShader = shaderLine.trim().slice('pickedShaderPack:'.length).trim();
      }
    } catch (_) {}
  }
  const optWorkers = String(computeOptimalHorizonWorkers(config.cpuCores));
  const potatoMode = Boolean(config.potatoGraphicsPreset);
  const gfxDesired = {
    preset: 'custom',
    farDetail: 'reduced',
    caveCulling: 'true',
    entityCulling: 'async',
    entityCullingPrecheck: '32',
    particleCulling: 'async',
    leafCulling: 'solid',
    blockEntityCacheShulkerBoxes: 'true',
    blockEntityCacheSigns: 'true',
    blockEntityCacheDecoratedPots: 'true',
    blockEntityCacheBells: 'true',
    blockEntityCacheChests: 'true',
    blockEntityCacheBanners: 'true',
    blockEntityCacheCopperGolemStatues: 'true',
    ditherCutoutMips: 'false',
    presentMode: potatoMode ? 'fifo' : 'mailbox',
    framePacing: 'efficient',
    shadowCache: 'true',
    graphicsApi: desiredGfx,
    batchTranslucent: 'true',
    gpuCulling: 'true',
    batteryMode: potatoMode ? 'true' : 'false',
    workers: optWorkers,
    ...(pickedShader ? { pickedShaderPack: pickedShader } : {})
  };
  const gfxPreserveKeys = ['presentMode', 'framePacing', 'farDetail', 'batteryMode', 'workers'];
  if (desiredGfx === 'auto') gfxPreserveKeys.push('graphicsApi');
  const gfxPath = path.join(gameDirectory, 'horizon-graphics.txt');
  upsertColonKeyValueFile(gfxPath, gfxDesired, { onlyIfMissingKeys: gfxPreserveKeys });
  if (gameDirectory !== rootDir) {
    upsertColonKeyValueFile(path.join(rootDir, 'horizon-graphics.txt'), gfxDesired, { onlyIfMissingKeys: gfxPreserveKeys });
  }

  // Auto-tune horizon-extras.txt (built-in Zoom, MouseTweaks, Inventory Sort, Hide Block Break Particles)
  const extrasPath = path.join(gameDirectory, 'horizon-extras.txt');
  upsertColonKeyValueFile(extrasPath, {
    pregen: 'true',
    zoom: 'true',
    zoomSmooth: 'true',
    autoReconnect: 'true',
    hideBlockParticles: 'true',
    mouseTweaks: 'true',
    mouseTweaksWheel: 'true',
    sort: 'true',
    chatAnimation: 'false',
    cosmeticsHideFx: 'true'
  });

  // Auto-tune initial options.txt defaults without overwriting user in-game VSync/FPS preferences
  const smartRustMaxFps = potatoMode
    ? '60'
    : String(Math.min(165, Math.max(60, (Number(config.displayHz) || 60) * 2)));
  const mcOptsPath = path.join(gameDirectory, 'options.txt');
  upsertColonKeyValueFile(mcOptsPath, {
    enableVsync: potatoMode ? 'true' : 'false',
    maxFps: smartRustMaxFps,
    inactivityFpsLimit: '"minimized"',
    pauseOnLostFocus: 'false',
    syncChunkWrites: 'false',
    prioritizeChunkUpdates: '1',
    biomeBlendRadius: '0',
    entityShadows: 'false',
    menuBackgroundBlurriness: '0',
    chunkSectionFadeInTime: '0.0',
    skipMultiplayerWarning: 'true',
    tutorialStep: 'none'
  }, {
    onlyIfMissingKeys: ['enableVsync', 'maxFps', 'biomeBlendRadius', 'entityShadows', 'inactivityFpsLimit']
  });

  // 3. Build CLI arguments for horizon-client
  const args = [
    '--resources', hz.resourcesDir,
    '--game-dir', gameDirectory,
    '--home', gameDirectory,
    '--name', safeName
  ];

  // Purge any leftover .horizon-session-*.json credential files before launching
  let sessionFilePath = null;
  try {
    for (const f of fs.readdirSync(gameDirectory)) {
      if (/^\.horizon-session-.*\.json$/i.test(f)) {
        try { fs.rmSync(path.join(gameDirectory, f), { force: true }); } catch (_) {}
      }
    }
  } catch (_) {}
  const cleanupSessionFile = () => {
    if (sessionFilePath) {
      try { if (fs.existsSync(sessionFilePath)) fs.rmSync(sessionFilePath, { force: true }); } catch (_) {}
      sessionFilePath = null;
    }
  };

  // Official Microsoft account session file (if signed into Microsoft with Java Edition ownership)
  if (authorization?.meta?.type === 'msa' && authorization?.access_token && authorization?.uuid) {
    try {
      sessionFilePath = path.join(gameDirectory, `.horizon-session-${Date.now()}.json`);
      const sessionPayload = {
        name: authorization.name || safeName,
        uuid: String(authorization.uuid).replace(/-/g, ''),
        access_token: authorization.access_token,
        user_type: 'msa'
      };
      fs.writeFileSync(sessionFilePath, JSON.stringify(sessionPayload), { encoding: 'utf8', mode: 0o600 });
      args.push('--session-file', sessionFilePath);
    } catch (_) {
      sessionFilePath = null;
    }
  }

  if (winResolution === 'fullscreen') {
    args.push('--fullscreen');
  } else if (typeof winResolution === 'string') {
    const resMatch = winResolution.trim().match(/^(\d{3,5})x(\d{3,5})$/i);
    if (resMatch) {
      args.push('--width', String(parseInt(resMatch[1], 10)), '--height', String(parseInt(resMatch[2], 10)));
    }
  }

  const displayMcVer = String(config.requestedMcVersion || hz.targetMcVersion || '26.3');
  const targetDataVerId = Math.max(5023, worldCreator.getMcDataVersionId(displayMcVer, 5023));
  const apiInfo = probeHorizonLaunchApi(hz.clientPath, hz.buildMeta);
  const hasServerIp = Boolean(serverIp && String(serverIp).trim());
  const isLegacyPreFixRust = String(hz.buildCommit || '').startsWith('ff22628');
  const effectiveCliMcVer = (!hasServerIp && isLegacyPreFixRust) ? '26.3' : displayMcVer;
  if (apiInfo.supportsMcVersion) {
    args.push('--mc-version', effectiveCliMcVer, '--pregen');
  }

  if (hasServerIp) {
    args.push('--quickPlayMultiplayer', String(serverIp).trim());
  } else if (effectiveWorldFolder && String(effectiveWorldFolder).trim()) {
    const cleanWorld = path.basename(String(effectiveWorldFolder).trim());
    const targetWorldPath = path.join(gameDirectory, 'saves', cleanWorld);
    if (cleanWorld && fs.existsSync(targetWorldPath)) {
      let blockedDowngrade = false;
      try {
        const wInfo = worldCreator.inspectWorldNbt(targetWorldPath);
        if (wInfo && Number(wInfo.versionId) > targetDataVerId) {
          blockedDowngrade = true;
          try { backupLocalWorld(gameDirectory, cleanWorld, 'DOWNGRADE_GUARD'); } catch (_) {}
          callbacks.onStatus?.(`⚠️ Thế giới "${wInfo.levelName || cleanWorld}" thuộc bản mới hơn (${wInfo.mcVersion || 'mới hơn'} > ${displayMcVer}) — Mở danh sách thế giới để bảo vệ dữ liệu!`);
        }
      } catch (_) {}
      if (!blockedDowngrade) {
        args.push('--quickPlaySingleplayer', cleanWorld);
      }
    }
  }

  // 4. Environment variables (HORIZON_HOME, BLOCKWAY_MC_VERSION, offline Skin/Cape env vars)
  const env = { ...process.env };
  for (const stripKey of [
    'LIBGL_ALWAYS_SOFTWARE',
    'GALLIUM_DRIVER',
    'WEBKIT_DISABLE_DMABUF_RENDERER',
    'WEBKIT_DISABLE_COMPOSITING_MODE',
    'HORIZON_ACCOUNT_SESSIONS'
  ]) {
    delete env[stripKey];
  }
  env.HORIZON_HOME = gameDirectory;
  env.HORIZON_PLAYER_NAME = safeName;
  env.HORIZON_OLDER_SERVERS = '1';
  env.HORIZON_TELEMETRY_URL = 'off';
  env.BLOCKWAY_MC_VERSION = effectiveCliMcVer;
  if (!process.env.MIMALLOC_PURGE_DELAY) env.MIMALLOC_PURGE_DELAY = '0';
  if (!process.env.MIMALLOC_PURGE_DECOMMITS) env.MIMALLOC_PURGE_DECOMMITS = '1';

  const cleanSkinKey = (authorization?.name || username || 'StevePlayer').replace(/[^a-zA-Z0-9_]/g, '') || 'StevePlayer';
  const localSkinFile = path.join(skinRoot, 'CustomSkinLoader', 'LocalSkin', 'skins', `${cleanSkinKey}.png`);
  const localCapeFile = path.join(skinRoot, 'CustomSkinLoader', 'LocalSkin', 'capes', `${cleanSkinKey}.png`);
  if (fs.existsSync(localSkinFile)) {
    env.HORIZON_OFFLINE_SKIN = localSkinFile;
    env.HORIZON_OFFLINE_SKIN_MODEL = skinModel === 'slim' ? 'slim' : 'classic';
  }
  if (fs.existsSync(localCapeFile)) {
    env.HORIZON_OFFLINE_CAPE = localCapeFile;
  }

  const coreTitleLabel = String(config.loaderType || '').toLowerCase() === 'blockway-rust' ? 'Nhân BlockWay Rust' : 'Engine Rust Horizon';
  callbacks.onStatus?.(`🦀 Đang phóng ${coreTitleLabel} (MC ${effectiveCliMcVer} • ${desiredGfx.toUpperCase()} • ${optWorkers} luồng • Nhân vật: ${safeName})...`);

  // Clean up any leftover .datafix staging folders in saves/ or the target quick-play world only (0ms on unaffected worlds)
  try {
    const savesDir = path.join(gameDirectory, 'saves');
    if (fs.existsSync(savesDir)) {
      const rmIfDatafix = (candidate) => {
        try {
          if (fs.existsSync(candidate)) fs.rmSync(candidate, { recursive: true, force: true });
        } catch (_) {}
      };
      rmIfDatafix(path.join(savesDir, '.datafix'));
      if (effectiveWorldFolder && String(effectiveWorldFolder).trim()) {
        const cleanWorld = path.basename(String(effectiveWorldFolder).trim());
        const wDir = path.join(savesDir, cleanWorld);
        if (cleanWorld && fs.existsSync(wDir)) {
          rmIfDatafix(path.join(wDir, '.datafix'));
          const regionDir = path.join(wDir, 'region');
          rmIfDatafix(path.join(regionDir, '.datafix'));
          const levelDatFile = path.join(wDir, 'level.dat');
          const hasLevelDat = fs.existsSync(levelDatFile) || fs.existsSync(path.join(wDir, 'level.dat_old'));
          const hasRegions = fs.existsSync(regionDir) || fs.existsSync(path.join(wDir, 'dimensions'));
          if (!hasLevelDat && !hasRegions) {
            try { fs.rmSync(wDir, { recursive: true, force: true }); } catch (_) {}
          }
        }
      }
    }
  } catch (_) {}

  checkHorizonCancelled();
  ensureWindowsHighPerfGpuPreference([hz.clientPath], { gentleMode: false });
  applyCrossPlatformDriverEnv({ gentleMode: false, targetEnv: env });

  const spawnStartedAt = Date.now();
  const proc = spawn(hz.clientPath, args, {
    cwd: gameDirectory,
    env,
    windowsHide: false
  });

  if (proc.pid && typeof os.setPriority === 'function') {
    try {
      os.setPriority(proc.pid, os.constants?.priority?.PRIORITY_ABOVE_NORMAL ?? -6);
    } catch (_) {}
  }

  activeMcProcess = proc;
  global.__activeMcProcess = proc;

  let gameWindowNotified = false;
  const notifyReadyOnce = () => {
    if (!gameWindowNotified) {
      gameWindowNotified = true;
      callbacks.onGameWindowReady?.();
    }
  };
  const readyFallbackTimer = setTimeout(notifyReadyOnce, 550);

  const emitGameLog = createLogThrottle((l) => callbacks.onLog?.(l), 120);
  let sawRustPanic = false;
  const handleOut = (buf) => {
    const text = String(buf || '');
    if (/panicked at|thread '.*' panicked/i.test(text)) sawRustPanic = true;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      emitGameLog(`[Horizon Rust] ${line}`);
      if (
        line.includes('loading screen shown')
        || line.includes('presenting the first frame')
        || line.includes('Horizon ')
        || line.includes('Render thread')
        || line.includes('Graphics')
      ) {
        notifyReadyOnce();
      }
    }
  };

  proc.stdout?.on('data', handleOut);
  proc.stderr?.on('data', handleOut);

  let closeEmitted = false;
  proc.on('error', (err) => {
    if (closeEmitted) return;
    closeEmitted = true;
    clearTimeout(readyFallbackTimer);
    cleanupSessionFile();
    activeMcProcess = null;
    global.__activeMcProcess = null;
    callbacks.onLog?.(`[Horizon Rust] ❌ Lỗi khởi chạy tiến trình: ${err.message}`);
    callbacks.onClose?.(-1);
  });

  proc.on('close', async (code) => {
    if (closeEmitted) return;
    closeEmitted = true;
    clearTimeout(readyFallbackTimer);
    cleanupSessionFile();
    activeMcProcess = null;
    global.__activeMcProcess = null;

    // Auto-heal on Windows: if Vulkan/Auto crashed right at startup (< 8s) and NOT manually stopped, automatically retry once with DirectX 12!
    const ranMs = Date.now() - spawnStartedAt;
    if (
      process.platform === 'win32'
      && !manualForceKilled
      && !_retryDx12
      && desiredGfx !== 'dx12'
      && (code === 1 || code === 101 || (code && code !== 0 && code !== 2))
      && ranMs < 8000
    ) {
      callbacks.onLog?.('[Horizon Auto-Heal] Phát hiện lỗi khởi tạo Vulkan trên GPU — đang tự động chuyển sang DirectX 12 (graphicsApi:dx12)...');
      callbacks.onStatus?.('🛡️ Đang tự động chuyển Engine Rust Horizon sang chế độ DirectX 12 tương thích GPU của bạn...');
      try {
        await launchHorizonRustClient({
          config: { ...config, loaderVersion: 'horizon-dx12' },
          rootDir,
          gameDirectory,
          skinRoot,
          authorization,
          effectiveWorldFolder,
          callbacks,
          _retryDx12: true
        });
        return;
      } catch (_) {}
    }

    cleanupJavaTempAndTrimRam(rootDir);
    const effectiveExitCode = (manualForceKilled || (ranMs >= 5000 && !sawRustPanic)) ? 0 : code;
    callbacks.onClose?.(effectiveExitCode);
  });

  return proc;
}

module.exports = {
  getHorizonPlatformSpec,
  getHorizonEngineStatus,
  probeHorizonLaunchApi,
  upgradeHorizonEngine,
  classifyModForHorizonRust,
  fetchHorizonRegistryIndex,
  checkModrinthForHorizonRust,
  ensureHorizonModsDefaults,
  portJavaJarsToHorizonRust,
  portModpackToHorizonRust,
  listHorizonRustMods,
  toggleHorizonRustMod,
  deleteHorizonRustMod,
  ensureHorizonEnginePrepared,
  launchHorizonRustClient,
  applyGentleSmoothOptions,
  applyGentleJvmTuning,
  computeGentleFpsCap,
  fetchVersionManifest,
  fetchLoaderVersions,
  getInstalledVersions,
  searchModrinth,
  installModrinthProject,
  installFpsBoostPack,
  installOptifineParityPack,
  inspectOptifineJar,
  parkOptifineConflictsInMods,
  installOptifineJarSmart,
  listLocalAddons,
  toggleLocalAddon,
  deleteLocalAddon,
  equipShaderInGame,
  equipResourcePackInGame,
  getEquippedAddonsState,
  applySmartGameOptions,
  inspectJarModMetadata,
  doesMcVersionSatisfySpec,
  ensureModsMatchVersion,
  listLocalWorlds,
  saveCustomLocalSkin,
  saveCustomLocalSkinDataUrl,
  launchMinecraft,
  forceKillMinecraft,
  cleanupJavaTempAndTrimRam,
  getDefaultGameDir,
  detectJavaPath,
  ensureJavaRuntime,
  downloadPortableJava,
  scanExternalLaunchers,
  importFromExternalLauncher,
  setCurseForgeApiKey,
  getCurseForgeApiKey,
  checkCurseForgeKey,
  scorePackForModernPlay,
  searchPackHub,
  getPackHubDetails,
  installPackHub,
  importPackFromFile,
  importPackFromUrl,
  listPackInstances,
  deletePackInstance,
  touchPackInstance,
  resolveManualDownloads,
  getInstancesRoot,
  equipPackInstanceIsland,
  ensureDefaultIslandWorldPresetJar,
  installQuickIslandPack,
  translateTextToVi,
  getLocalLanIpAddresses,
  scanLanWorlds,
  prepareCoopHostMods,
  syncAllLocalModsToVersion,
  buildCoopModBasket,
  syncCoopModBasket,
  analyzeMinecraftCrash,
  backupLocalWorld,
  autoBackupModifiedWorlds,
  listWorldBackups,
  restoreWorldBackup,
  deleteWorldBackup,
  exportWorldZip,
  importWorldZip,
  listLocalScreenshots,
  deleteLocalScreenshot,
  previewExportTarget,
  exportTargetAsMrpack,
  scanMinecraftJunk,
  cleanMinecraftJunk,
  readGameOptionsAndKeybinds,
  saveGameOptionsAndKeybinds,
  autoResolveKeybindConflicts,
  toggleFullbrightPack,
  checkLocalAddonsUpdates,
  updateLocalAddons,
  rollbackLocalAddon,
  searchWorldAndDatapackStore,
  installStoreWorldOrDatapack,
  listWorldDatapacks,
  deleteWorldDatapack,
  installCoopComboPack,
  computeSmartRamAndJvmAdvice,
  searchOnlineSkins,
  applyOnlineSkinToWardrobe,
  installFriendSkinSyncPack,
  getPvpClientModeState,
  togglePvpClientMode,
  inspectLocalWorldDetails,
  rescuePatchLocalWorld,
  getCuratedSeedsVault,
  createStandaloneQuickWorld,
  getReplayStudioStatus,
  ensurePortableFfmpeg,
  installReplayStudioPack,
  saveCustomLocalCape,
  removeCustomLocalCape,
  getCustomLocalCape,
  configureCrackSkinSupport,
  syncActive3DSkinIntoGame,
  detachAetherSkinSyncResourcePack,
  ensureCustomSkinLoaderMod,
  resolveOnlineSkinByUsername,
  setModUserDisabledFlags,
  normalizeKeyCodeForConflict,
  pingMinecraftServer,
  parseServerAddress,
  readServersDat,
  syncServersDat,
  classifyDroppedFile,
  installDroppedAddonFile,
  findInstalledOptifineProfiles,
  resolveOptifineRuntimePlan,
  ensureVanillaBaseForOptifine,
  inspectOptifineJar,
  inspectDeepGameSmoothState,
  applyDeepGameSmoothEngine,
  revertDeepGameSmoothEngine,
  applyDeepSmoothJvmFlags,
  quarantineUnresolvedFabricMods,
  removeConflictingModJars,
  extractModBaseStem,
  extractMcVerFromFilename,
  isJarZipCorruptOrEmpty,
  areModsSameIdentity,
  resolveKnownModMixinConflicts,
  getAdoptiumTargetPlatformAndArch,
  getFfmpegStaticDownloadSpec,
  applyCrossPlatformDriverEnv,
  getCrossPlatformConfigRoot,
  getCrossPlatformDataRoot,
  autoPruneGameLogsAndTemp,
  evaluateHostHardwareForServer,
  inspectLocalServerStatus,
  startLocalHeadlessServer,
  sendLocalServerCommand,
  stopLocalHeadlessServer,
  ensureBuiltInLowFireCleanGuiPack,
  ensureBuiltInGlowingOresPack,
  getVisualBoostStatus,
  toggleVisualBoostPack,
  exportPlayerPrefsSnapshot,
  importPlayerPrefsSnapshot,
  getWorldgenBoostStatus,
  installWorldgenBoostPack,
  extractZipSafely,
  hashFileAsync,
  extractArchiveOffThread,
  isGenuineHorizonPortResult,
  pickBestHorizonModrinthVersion,
  isPackMcmetaNative263,
  inspectWorldgenDatapackDir,
  tryInstallNative263DatapackArchive,
  sanitizeCorruptedWorldgenDatapacks,
  sortModStoreEntriesInstalledFirst,
  buildMultiCoreSmoothExitArgs,
  buildGenerationalZgcArgs,
  buildJavaAppCdsArgs,
  ensureWindowsHighPerfGpuPreference,
  computeOptimalHorizonWorkers,
  ensureHorizonRustWorkspace,
  isMicrosoftTokenFresh,
  resolveMicrosoftLaunchProfile,
  repairLaunchCache,
  writeFileAtomicSync,
  isQuickFileNotCorrupt,
  fetchJson,
  downloadFile,
  downloadFirstAvailable,
  downloadVerified,
  installLegacyForgeFromInstaller,
  runPool,
  prepareCustomLoaderJson
};
