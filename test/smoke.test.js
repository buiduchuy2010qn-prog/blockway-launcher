const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');

function walkFiles(dir, relBase = '') {
  const results = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      results.push(...walkFiles(full, rel));
    } else if (ent.isFile()) {
      results.push({ full, rel });
    }
  }
  return results;
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function matchesExpectedTextOrBinSha(buf, expectedSha, relPath) {
  const clean = String(expectedSha || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(clean)) return false;
  if (sha256Buffer(buf) === clean) return true;
  if (!/\.(js|json|html|css|txt|md|yml|yaml|bat|svg|xml|map)$/i.test(relPath)) return false;
  const lf = Buffer.from(buf.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
  if (sha256Buffer(lf) === clean) return true;
  const crlf = Buffer.from(buf.toString('latin1').replace(/\r\n/g, '\n').replace(/\n/g, '\r\n'), 'latin1');
  return sha256Buffer(crlf) === clean;
}

test('1. Syntax check passes on all JavaScript files in src/', () => {
  const jsFiles = walkFiles(path.join(REPO_ROOT, 'src'), 'src').filter((f) => f.rel.endsWith('.js'));
  assert.ok(jsFiles.length >= 6, 'Expected at least 6 JS files in src/');
  for (const file of jsFiles) {
    execFileSync(process.execPath, ['--check', file.full], { stdio: 'pipe' });
  }
});

test('2. Version sync & OTA SHA-256 manifest integrity', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ota-manifest.json'), 'utf8'));
  const html = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/index.html'), 'utf8');

  assert.equal(manifest.version, pkg.version, 'ota-manifest.json version must match package.json');
  assert.ok(html.includes(`BlockWay Launcher v${pkg.version} PRO`), 'index.html <title> must match package.json version');
  assert.ok(html.includes(`id="titlebarUpdateVer">v${pkg.version}<`), 'titlebarUpdateVer must match package.json version');
  assert.ok(html.includes(`id="updateBtnText">v${pkg.version}<`), 'updateBtnText must match package.json version');

  assert.ok(manifest.files && typeof manifest.files === 'object' && !Array.isArray(manifest.files));
  assert.ok(manifest.files['package.json'], 'ota-manifest.json must include package.json');

  const srcFiles = walkFiles(path.join(REPO_ROOT, 'src'), 'src');
  for (const f of [{ full: path.join(REPO_ROOT, 'package.json'), rel: 'package.json' }, ...srcFiles]) {
    const entry = manifest.files[f.rel];
    assert.ok(entry, `Missing ${f.rel} in ota-manifest.json`);
    assert.match(entry.sha256, /^[a-f0-9]{64}$/, `Invalid sha256 format for ${f.rel}`);
    const diskBuf = fs.readFileSync(f.full);
    if (/\.(js|json|html|css|txt|svg|md|yml)$/i.test(f.rel)) {
      assert.equal(
        diskBuf.includes(0x0d),
        false,
        `Text file ${f.rel} must use pure LF line endings (zero \\r bytes) for deterministic OTA SHA-256`
      );
    }
    assert.ok(
      matchesExpectedTextOrBinSha(diskBuf, entry.sha256, f.rel),
      `SHA-256 mismatch for ${f.rel}`
    );
    assert.equal(
      sha256Buffer(diskBuf),
      entry.sha256,
      `Exact byte-for-byte LF SHA-256 mismatch for ${f.rel}`
    );
  }
});

test('3. UI CSP, 8 Core Loaders invariant, and honest performance labels', () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/index.html'), 'utf8');

  const cspMatch = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i);
  assert.ok(cspMatch, 'index.html must declare a Content-Security-Policy meta tag');
  const csp = cspMatch[1];
  assert.ok(csp.includes("default-src 'self'"), 'CSP must restrict default-src to self');
  assert.ok(csp.includes("object-src 'none'"), 'CSP must disable object-src');
  assert.ok(!csp.includes("'unsafe-eval'"), 'CSP must not allow unsafe-eval');

  const cores = [...html.matchAll(/data-core="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(
    cores,
    ['vanilla', 'optifine', 'fabric', 'forge', 'neoforge', 'quilt', 'legacyfabric', 'horizon'],
    'Must preserve the exact 8 Core Loader buttons'
  );

  assert.ok(!html.includes('260 FPS • 0ms'), 'index.html must not contain unverified "260 FPS • 0ms" claims');
  assert.ok(!html.includes('0% GPU'), 'index.html must not contain unverified "0% GPU" claims');
});

test('4. Electron Main process security guards & XSS escaping hygiene', () => {
  const mainSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/main.js'), 'utf8');
  assert.ok(mainSrc.includes('contextIsolation: true'), 'BrowserWindow must enable contextIsolation');
  assert.ok(mainSrc.includes('nodeIntegration: false'), 'BrowserWindow must disable nodeIntegration');
  assert.ok(mainSrc.includes('sandbox: true'), 'BrowserWindow must enable sandbox');
  assert.ok(mainSrc.includes('function assertTrustedIpcSender'), 'IPC handlers must verify sender frame/origin');
  assert.ok(mainSrc.includes('async function openDirectorySafely'), 'Directory opener must block UNC and file execution');
  assert.ok(mainSrc.includes('function encryptSecretForDisk'), 'Credentials must use safeStorage encryption helper');
  assert.ok(mainSrc.includes('function parseOtaManifestEntries'), 'OTA updater must parse object-map manifest entries');

  const authSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/microsoft-auth.js'), 'utf8');
  assert.ok(authSrc.includes('crypto.timingSafeEqual'), 'Auth loopback & portal must verify CSRF/state tokens in constant time');

  for (const uiRel of ['src/ui/renderer.js', 'src/ui/store-features.js']) {
    const uiSrc = fs.readFileSync(path.join(REPO_ROOT, uiRel), 'utf8');
    assert.ok(
      !uiSrc.includes('(s) => String(s ?? \'\')'),
      `${uiRel} must not contain no-op escapeHtml fallbacks`
    );
  }
});

test('5. Zip-Slip protection & Horizon Rust compatibility classifier unit tests', () => {
  const Module = require('node:module');
  const localNm = path.join(REPO_ROOT, 'node_modules');
  const installedAppNm = path.join(
    process.env.LOCALAPPDATA || '',
    'Programs',
    'aether-craft-launcher',
    'AetherCraft',
    'resources',
    'app',
    'node_modules'
  );
  if (!fs.existsSync(localNm) && installedAppNm && fs.existsSync(installedAppNm)) {
    process.env.NODE_PATH = process.env.NODE_PATH ? `${process.env.NODE_PATH}${path.delimiter}${installedAppNm}` : installedAppNm;
    Module._initPaths();
  }
  const engine = require('../src/launcher-engine');
  const auth = require('../src/microsoft-auth');

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-smoke-test-'));
  try {
    // 5a. Safe ZIP extraction works
    const safeZip = {
      getEntries: () => [
        {
          entryName: 'sub/hello.txt',
          isDirectory: false,
          getData: () => Buffer.from('blockway-ok', 'utf8')
        }
      ]
    };
    const safeDest = path.join(tmpBase, 'safe-out');
    engine.extractZipSafely(safeZip, safeDest);
    assert.equal(fs.readFileSync(path.join(safeDest, 'sub/hello.txt'), 'utf8'), 'blockway-ok');

    // 5b. Malicious Zip-Slip entry is blocked before touching parent directory
    const evilDest = path.join(tmpBase, 'nested', 'target');
    const escapedFile = path.join(tmpBase, 'pwned.txt');
    const evilZip = {
      getEntries: () => [
        {
          entryName: '../../pwned.txt',
          isDirectory: false,
          getData: () => Buffer.from('evil', 'utf8')
        }
      ]
    };
    assert.throws(
      () => engine.extractZipSafely(evilZip, evilDest),
      /Zip-Slip/i,
      'extractZipSafely must throw on path traversal entries'
    );
    assert.equal(fs.existsSync(escapedFile), false, 'Zip-Slip file must never be written outside destDir');
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }

  // 5c. Horizon Rust port classifier rejects pure-Java Mixin fallback resourcepacks (e.g. AppleSkin)
  assert.equal(
    engine.isGenuineHorizonPortResult({ verdict: 'no', kind: 'java_code', files_packed: 0 }),
    false
  );
  assert.equal(
    engine.isGenuineHorizonPortResult({
      verdict: 'partly',
      kind: 'resourcepack',
      files_packed: 2,
      skipped: ['8 Java Mixins']
    }),
    false,
    'Must reject Java Mixin mods that only had minor GUI PNGs'
  );
  assert.equal(
    engine.isGenuineHorizonPortResult({ verdict: 'works', kind: 'datapack', files_packed: 41, skipped: [] }),
    true
  );
  assert.equal(
    engine.isGenuineHorizonPortResult({ verdict: 'works', kind: 'hmod', blocks: 12, items: 4 }),
    true
  );

  // 5d. Horizon version picker prioritizes native Datapack over NeoForge/Fabric .jar
  const picked = engine.pickBestHorizonModrinthVersion(
    [
      { id: 'jar-v1', loaders: ['neoforge'], game_versions: ['1.21.11'] },
      { id: 'dp-v2', loaders: ['datapack'], game_versions: ['26.3', '1.21.11'] }
    ],
    '26.3'
  );
  assert.equal(picked?.id, 'dp-v2', 'Must pick datapack version first for Horizon Rust');

  // 5e. Deterministic RFC 4122 v3 Offline UUID generation
  const uuidA = auth.generateOfflineUUID('StevePlayer');
  const uuidB = auth.generateOfflineUUID('StevePlayer');
  assert.equal(uuidA, uuidB);
  assert.match(uuidA, /^[0-9a-f]{8}-[0-9a-f]{4}-3[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
});

test('6. Native 26.3 Datapack extraction & Worldgen self-healing prevent map crash', () => {
  const engine = require('../src/launcher-engine');
  const tmpGame = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-dp263-test-'));
  try {
    const mockTerralithZip = {
      getEntries: () => [
        {
          entryName: 'pack.mcmeta',
          isDirectory: false,
          getData: () => Buffer.from(JSON.stringify({ pack: { description: 'Terralith 26.3', min_format: 121, max_format: 121 } }), 'utf8')
        },
        {
          entryName: 'data/minecraft/tags/worldgen/configured_feature/can_spawn_from_bone_meal.json',
          isDirectory: false,
          getData: () => Buffer.from(JSON.stringify({ values: ['minecraft:oak'] }), 'utf8')
        },
        {
          entryName: 'data/minecraft/worldgen/density_function/overworld/final_density.json',
          isDirectory: false,
          getData: () => Buffer.from(JSON.stringify({
            type: 'minecraft:add',
            left: 'minecraft:beardifier',
            right: {
              type: 'minecraft:cache',
              input: {
                type: 'minecraft:interpolated',
                cell_size_xz: 4,
                cell_size_y: 8,
                input: { type: 'minecraft:abs', input: 0.5 }
              }
            }
          }), 'utf8')
        },
        {
          entryName: 'data/terralith/function/init.mcfunction',
          isDirectory: false,
          getData: () => Buffer.from('say Terralith ready\n', 'utf8')
        }
      ]
    };

    const installed = engine.tryInstallNative263DatapackArchive(mockTerralithZip, {
      gameDir: tmpGame,
      preferredModId: 'terralith',
      displayName: 'Terralith'
    });
    assert.ok(installed, 'Must recognize native 26.3 datapack archive');
    assert.equal(installed.mod_id, 'terralith');
    assert.equal(installed.verdict, 'works');

    const checkClean = engine.inspectWorldgenDatapackDir(installed.output_path);
    assert.equal(checkClean.valid, true, 'Extracted 26.3 density_function must remain 100% valid');
    assert.equal(checkClean.checkedFiles, 1);

    // Simulate a previously corrupted world datapack (`"left": null, "right": null`)
    const worldDir = path.join(tmpGame, 'saves', 'New World');
    const brokenDp = path.join(worldDir, 'datapacks', 'terralith', 'data', 'minecraft', 'worldgen', 'density_function', 'overworld');
    fs.mkdirSync(brokenDp, { recursive: true });
    fs.writeFileSync(path.join(worldDir, 'level.dat'), 'dummy');
    fs.writeFileSync(
      path.join(brokenDp, 'final_density.json'),
      JSON.stringify({ type: 'minecraft:add', left: null, right: null }),
      'utf8'
    );

    assert.equal(
      engine.inspectWorldgenDatapackDir(path.join(worldDir, 'datapacks', 'terralith')).valid,
      false,
      'Must detect null left/right density_function corruption'
    );

    const healReport = engine.sanitizeCorruptedWorldgenDatapacks(tmpGame);
    assert.deepEqual(healReport.repairedInSaves, ['New World/terralith']);
    assert.equal(
      engine.inspectWorldgenDatapackDir(path.join(worldDir, 'datapacks', 'terralith')).valid,
      true,
      'World datapack must be automatically repaired from clean new-world-datapacks copy'
    );
  } finally {
    fs.rmSync(tmpGame, { recursive: true, force: true });
  }
});

test('7. Unified Monorepo: Rust engine lives in rust-engine/ and zero separate-repo references remain', () => {
  assert.equal(
    fs.existsSync(path.join(REPO_ROOT, 'rust-engine', 'Cargo.toml')),
    true,
    'rust-engine/Cargo.toml must exist inside unified blockway-launcher repo'
  );
  const srcFiles = walkFiles(path.join(REPO_ROOT, 'src'), 'src').filter((f) => /\.(js|html|css)$/i.test(f.rel));
  for (const f of srcFiles) {
    const txt = fs.readFileSync(f.full, 'utf8');
    assert.equal(
      txt.includes('blockway-rust-engine'),
      false,
      `${f.rel} must not reference legacy separate blockway-rust-engine repo`
    );
  }
});

test('8. Kho Mod sorts already-installed addons continuously to the top', () => {
  const engine = require('../src/launcher-engine');
  const mixed = [
    { slug: 'ferrite-core', isInstalledExact: true, isBuiltinLocked: false },
    { slug: 'yacl', isInstalledExact: false, isBuiltinLocked: false },
    { slug: 'fabric-language-kotlin', isInstalledExact: true, isBuiltinLocked: false },
    { slug: 'sodium', isInstalledExact: true, isBuiltinLocked: true },
    { slug: 'xaeros-minimap', isInstalledExact: true, isBuiltinLocked: false },
    { slug: 'entity-texture-features', isInstalledExact: false, isBuiltinLocked: false },
    { slug: 'architectury-api', isInstalledExact: false, isBuiltinLocked: false },
    { slug: 'sodium-extra', isInstalledExact: true, isBuiltinLocked: false }
  ];
  const sorted = engine.sortModStoreEntriesInstalledFirst(mixed);
  assert.deepEqual(
    sorted.map((x) => x.slug),
    [
      'ferrite-core',
      'fabric-language-kotlin',
      'xaeros-minimap',
      'sodium-extra',
      'sodium',
      'yacl',
      'entity-texture-features',
      'architectury-api'
    ],
    'Installed addons must appear first in original popularity order, followed by builtin engine and uninstalled items'
  );

  const storeUi = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/store-features.js'), 'utf8');
  assert.ok(storeUi.includes('getModCardSortRank'), 'store-features.js must define getModCardSortRank');
  assert.ok(storeUi.includes('is-installed-card'), 'store-features.js must tag installed cards with is-installed-card');
  assert.ok(storeUi.includes('promoteCardToInstalledGroup'), 'store-features.js must promote newly installed cards to the installed block');
});

test('9. Pure Horizon Theme Studio popover overflow guard & translucent dark glass tokens', () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/index.html'), 'utf8');
  const glassCss = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/horizon-glass.css'), 'utf8');
  const glassJs = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/horizon-glass.js'), 'utf8');

  const popMatch = html.match(/id="themePickerPopover"[\s\S]*?<\/header>/);
  assert.ok(popMatch, '#themePickerPopover block must exist in header');
  const popBlock = popMatch[0];
  for (const themeId of ['horizon', 'sakura', 'prism', 'lunar', 'rust', 'mojang', 'modrinth', 'feather', 'cherry']) {
    assert.ok(
      popBlock.includes(`data-theme-pick="${themeId}"`),
      `#themePickerPopover must include data-theme-pick="${themeId}"`
    );
  }

  assert.ok(glassCss.includes('#themePickerPopover .tsw-label'), 'horizon-glass.css must style #themePickerPopover .tsw-label');
  assert.ok(glassCss.includes('text-overflow: ellipsis !important'), 'horizon-glass.css must guard labels with text-overflow ellipsis');
  assert.ok(glassCss.includes('#tab-play .dsp-block'), 'horizon-glass.css must apply frosted glass to #tab-play .dsp-block');

  const searchWidthMatch = glassCss.match(/#globalSearchInput\s*\{[^}]*width:\s*(\d+)px\s*!important/);
  assert.ok(searchWidthMatch && Number(searchWidthMatch[1]) >= 76, '#globalSearchInput width must be >= 76px so placeholder does not clip');

  for (const field of ['auroraA', 'auroraB']) {
    assert.ok(glassJs.includes(`lunar:`) && glassJs.includes(`${field}:`), `SCENE_PALETTES must define ${field} for dark frosted glass themes`);
  }
});

test('10. v42.3.0 PRO Deep Java (Compact Headers + AppCDS + Turbo Smooth v4), dGPU Pref & Rust Hybrid P-Core / Anti-EcoQoS', () => {
  const Module = require('node:module');
  const localNm = path.join(REPO_ROOT, 'node_modules');
  const installedAppNm = path.join(
    process.env.LOCALAPPDATA || '',
    'Programs',
    'aether-craft-launcher',
    'AetherCraft',
    'resources',
    'app',
    'node_modules'
  );
  if (!fs.existsSync(localNm) && installedAppNm && fs.existsSync(installedAppNm)) {
    process.env.NODE_PATH = process.env.NODE_PATH ? `${process.env.NODE_PATH}${path.delimiter}${installedAppNm}` : installedAppNm;
    Module._initPaths();
  }
  const engine = require('../src/launcher-engine');

  // 10a. Java 25 Compact Object Headers & ReservedCodeCacheSize vs Java 21 ZGenerational
  const zgc25 = engine.buildGenerationalZgcArgs(25, 12);
  assert.ok(zgc25.includes('-XX:+UseCompactObjectHeaders'), 'Java 25 must include -XX:+UseCompactObjectHeaders');
  assert.ok(zgc25.includes('-XX:ReservedCodeCacheSize=512m'), 'Java 25 must include -XX:ReservedCodeCacheSize=512m');
  const zgc21 = engine.buildGenerationalZgcArgs(21, 12);
  assert.ok(zgc21.includes('-XX:+ZGenerational'), 'Java 21 must include -XX:+ZGenerational');
  assert.ok(!zgc21.includes('-XX:+UseCompactObjectHeaders'), 'Java 21 must NOT include -XX:+UseCompactObjectHeaders');

  const tmpAsciiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-v423-test-'));
  try {
    // 10b. Safe AppCDS policy: Java 21/25 use fast static -Xshare:auto by default; explicit opt-in allows .jsa creation; Java 17 returns empty
    const cds25 = engine.buildJavaAppCdsArgs({
      rootDir: tmpAsciiDir,
      mcVersion: '26.3',
      loaderType: 'fabric',
      javaMajor: 25
    });
    assert.deepEqual(cds25, ['-Xshare:auto'], 'Java 25 default AppCDS args must only pass fast -Xshare:auto');
    const cds25Dynamic = engine.buildJavaAppCdsArgs({
      rootDir: tmpAsciiDir,
      mcVersion: '26.3',
      loaderType: 'fabric',
      javaMajor: 25,
      allowDynamicArchive: true
    });
    assert.ok(Array.isArray(cds25Dynamic) && cds25Dynamic.length >= 3, 'Opt-in dynamic AppCDS args must contain archive flags');
    assert.equal(cds25Dynamic[0], '-Xshare:auto');
    assert.equal(cds25Dynamic[1], '-XX:+AutoCreateSharedArchive');
    assert.ok(cds25Dynamic[cds25Dynamic.length - 1].endsWith('.jsa'), 'AppCDS SharedArchiveFile flag must end with .jsa');
    assert.deepEqual(
      engine.buildJavaAppCdsArgs({
        rootDir: tmpAsciiDir,
        mcVersion: '26.3',
        loaderType: 'fabric',
        javaMajor: 17
      }),
      [],
      'Java 17 must return empty AppCDS args'
    );

    // 10c. Turbo Smooth v4 apply & clean revert for FerriteCore, Lithium, C2ME, MoreCulling & gpuCulling:auto
    const tmpSmoothDir = path.join(tmpAsciiDir, 'smooth-game');
    const modsDir = path.join(tmpSmoothDir, 'mods');
    fs.mkdirSync(modsDir, { recursive: true });
    for (const jarName of ['ferritecore-7.0.jar', 'lithium-0.14.jar', 'c2me-0.3.jar', 'moreculling-1.0.jar']) {
      fs.writeFileSync(path.join(modsDir, jarName), 'mock-jar', 'utf8');
    }

    const applyRes = engine.applyDeepGameSmoothEngine({ gameDir: tmpSmoothDir, loaderType: 'fabric' });
    assert.equal(applyRes.ok, true, 'applyDeepGameSmoothEngine must succeed');

    const ferriteCfg = fs.readFileSync(path.join(tmpSmoothDir, 'config', 'ferritecore.mixin.properties'), 'utf8');
    assert.ok(ferriteCfg.includes('replaceBakedQuad=true'), 'ferritecore.mixin.properties must set replaceBakedQuad=true');

    const lithiumCfg = fs.readFileSync(path.join(tmpSmoothDir, 'config', 'lithium.properties'), 'utf8');
    assert.ok(lithiumCfg.includes('mixin.ai.nearby_entity_tracking=true'), 'lithium.properties must set mixin.ai.nearby_entity_tracking=true');

    const c2meCfg = fs.readFileSync(path.join(tmpSmoothDir, 'config', 'c2me.toml'), 'utf8');
    assert.ok(c2meCfg.includes('globalExecutorParallelism'), 'c2me.toml must configure globalExecutorParallelism');

    const moreCullingCfg = fs.readFileSync(path.join(tmpSmoothDir, 'config', 'moreculling.toml'), 'utf8');
    assert.ok(moreCullingCfg.includes('useBlockStateCulling = true'), 'moreculling.toml must set useBlockStateCulling = true');

    const hzGfx = fs.readFileSync(path.join(tmpSmoothDir, 'horizon-graphics.txt'), 'utf8');
    assert.ok(hzGfx.includes('gpuCulling:auto'), 'horizon-graphics.txt must set gpuCulling:auto');

    const revertRes = engine.revertDeepGameSmoothEngine({ gameDir: tmpSmoothDir });
    assert.equal(revertRes.ok, true, 'revertDeepGameSmoothEngine must succeed');
    for (const rel of [
      'config/ferritecore.mixin.properties',
      'config/lithium.properties',
      'config/c2me.toml',
      'config/moreculling.toml',
      'horizon-graphics.txt'
    ]) {
      assert.equal(
        fs.existsSync(path.join(tmpSmoothDir, ...rel.split('/'))),
        false,
        `revertDeepGameSmoothEngine must remove newly created ${rel}`
      );
    }
  } finally {
    fs.rmSync(tmpAsciiDir, { recursive: true, force: true });
  }

  // 10d. Windows DirectX High-Performance dGPU preference
  const gpuRes = engine.ensureWindowsHighPerfGpuPreference(
    ['C:\\Java\\bin\\javaw.exe', 'C:\\Horizon\\horizon-client.exe'],
    { platform: 'win32', gentleMode: false, dryRun: true }
  );
  assert.equal(gpuRes.ok, true);
  assert.ok(Array.isArray(gpuRes.entries) && gpuRes.entries.length >= 2);
  for (const entry of gpuRes.entries) {
    assert.equal(entry.regKey, 'HKCU\\Software\\Microsoft\\DirectX\\UserGpuPreferences');
    assert.equal(entry.valueData, 'GpuPreference=2;');
  }
  const gpuGentle = engine.ensureWindowsHighPerfGpuPreference(
    ['C:\\Java\\bin\\javaw.exe'],
    { platform: 'win32', gentleMode: true, dryRun: true }
  );
  assert.equal(gpuGentle.skipped, true, 'gentleMode: true must skip dGPU registry override');

  // 10e. Rust horizon-threads Windows Hybrid P-Core & Anti-EcoQoS symbols
  const threadsRs = fs.readFileSync(
    path.join(REPO_ROOT, 'rust-engine', 'crates', 'horizon-threads', 'src', 'lib.rs'),
    'utf8'
  );
  for (const sym of [
    'parse_windows_performance_cores',
    'GetLogicalProcessorInformationEx',
    'disable_thread_power_throttling',
    'disable_process_power_throttling'
  ]) {
    assert.ok(threadsRs.includes(sym), `horizon-threads/src/lib.rs must include ${sym}`);
  }
});

test('11. v42.4.0 PRO Full-Version Smooth v5 (1.8.9 -> 26.3), Ultra-Light Rust HeapCompact & 120Hz Launcher Hibernation', () => {
  const Module = require('node:module');
  const localNm = path.join(REPO_ROOT, 'node_modules');
  const installedAppNm = path.join(
    process.env.LOCALAPPDATA || '',
    'Programs',
    'aether-craft-launcher',
    'AetherCraft',
    'resources',
    'app',
    'node_modules'
  );
  if (!fs.existsSync(localNm) && installedAppNm && fs.existsSync(installedAppNm)) {
    process.env.NODE_PATH = process.env.NODE_PATH ? `${process.env.NODE_PATH}${path.delimiter}${installedAppNm}` : installedAppNm;
    Module._initPaths();
  }
  const engine = require('../src/launcher-engine');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-v424-test-'));
  try {
    // 11a. Legacy 1.8.9 esports tuning writes useVbo/fboEnable and omits post-1.16 options
    const legacyDir = path.join(tmpRoot, 'legacy-189');
    fs.mkdirSync(legacyDir, { recursive: true });
    const legacyRes = engine.applyDeepGameSmoothEngine({
      gameDir: legacyDir,
      loaderType: 'vanilla',
      mcVersion: '1.8.9',
      smoothProfile: 'esports'
    });
    assert.equal(legacyRes.ok, true, '1.8.9 applyDeepGameSmoothEngine must succeed');
    const legacyOpts = fs.readFileSync(path.join(legacyDir, 'options.txt'), 'utf8');
    assert.ok(legacyOpts.includes('useVbo:true'), '1.8.9 options.txt must set useVbo:true');
    assert.ok(legacyOpts.includes('fboEnable:true'), '1.8.9 options.txt must set fboEnable:true');
    assert.ok(!legacyOpts.includes('simulationDistance:'), '1.8.9 options.txt must omit simulationDistance');
    assert.ok(!legacyOpts.includes('syncChunkWrites:'), '1.8.9 options.txt must omit syncChunkWrites');

    // 11b. Modern 26.3 ultra_low + BadOptimizations tuning & clean 1-Click Revert
    const modernDir = path.join(tmpRoot, 'modern-263');
    const modernMods = path.join(modernDir, 'mods');
    fs.mkdirSync(modernMods, { recursive: true });
    fs.writeFileSync(path.join(modernMods, 'badoptimizations-2.2.jar'), 'mock-jar', 'utf8');

    const modernRes = engine.applyDeepGameSmoothEngine({
      gameDir: modernDir,
      loaderType: 'fabric',
      mcVersion: '26.3',
      smoothProfile: 'ultra_low'
    });
    assert.equal(modernRes.ok, true, '26.3 applyDeepGameSmoothEngine must succeed');

    const modernOpts = fs.readFileSync(path.join(modernDir, 'options.txt'), 'utf8');
    assert.ok(modernOpts.includes('menuBackgroundBlurriness:0'), '26.3 options.txt must set menuBackgroundBlurriness:0');

    const hzGfx = fs.readFileSync(path.join(modernDir, 'horizon-graphics.txt'), 'utf8');
    assert.ok(hzGfx.includes('lodDistance:16'), 'ultra_low horizon-graphics.txt must set lodDistance:16');
    assert.ok(hzGfx.includes('opaqueIce:true'), 'ultra_low horizon-graphics.txt must set opaqueIce:true');

    const badOptCfg = fs.readFileSync(path.join(modernDir, 'config', 'badoptimizations.txt'), 'utf8');
    assert.ok(
      badOptCfg.includes('enable_toast_optimizations=true'),
      'config/badoptimizations.txt must set enable_toast_optimizations=true'
    );

    const revertModern = engine.revertDeepGameSmoothEngine({ gameDir: modernDir });
    assert.equal(revertModern.ok, true, 'revertDeepGameSmoothEngine on 26.3 must succeed');
    for (const rel of ['options.txt', 'horizon-graphics.txt', 'config/badoptimizations.txt']) {
      assert.equal(
        fs.existsSync(path.join(modernDir, ...rel.split('/'))),
        false,
        `revertDeepGameSmoothEngine must cleanly remove newly created ${rel}`
      );
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  // 11c. Smart Hybrid G1GC thread capping & -XX:+AlwaysPreTouch
  const g1Args = engine.buildMultiCoreSmoothExitArgs(16, 17, { totalMemGB: 16, allocatedRamGB: 4 });
  assert.ok(g1Args.includes('-XX:+AlwaysPreTouch'), '16GB system with 4GB heap must include -XX:+AlwaysPreTouch');
  const pgcFlag = g1Args.find((a) => a.startsWith('-XX:ParallelGCThreads='));
  assert.ok(pgcFlag, 'Java 17 G1GC args must specify -XX:ParallelGCThreads=');
  const pgcVal = Number(pgcFlag.split('=')[1]);
  assert.ok(Number.isFinite(pgcVal) && pgcVal >= 2 && pgcVal <= 11, `Expected ParallelGCThreads <= 11, got ${pgcFlag}`);

  // 11d. 120Hz Launcher Chromium GPU Zero-Copy & 1 FPS Gameplay Hibernation + CSS content-visibility
  const mainSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'main.js'), 'utf8');
  assert.ok(mainSrc.includes('enable-gpu-rasterization'), 'src/main.js must append enable-gpu-rasterization');
  assert.ok(mainSrc.includes('setFrameRate(1)'), 'src/main.js must drop minimized gameplay compositor to setFrameRate(1)');

  const glassCss = fs.readFileSync(path.join(REPO_ROOT, 'src', 'ui', 'horizon-glass.css'), 'utf8');
  assert.ok(glassCss.includes('content-visibility: auto'), 'src/ui/horizon-glass.css must enable content-visibility: auto');

  // 11e. Ultra-Light Rust Core: Win32 HeapCompact, mimalloc PURGE_DECOMMITS, 1 MiB worker stack & debuginfo strip
  const threadsLib = fs.readFileSync(
    path.join(REPO_ROOT, 'rust-engine', 'crates', 'horizon-threads', 'src', 'lib.rs'),
    'utf8'
  );
  assert.ok(threadsLib.includes('HeapCompact'), 'horizon-threads/src/lib.rs must include Win32 HeapCompact');
  assert.ok(threadsLib.includes('PURGE_DECOMMITS'), 'horizon-threads/src/lib.rs must configure mimalloc PURGE_DECOMMITS');

  const threadsJobs = fs.readFileSync(
    path.join(REPO_ROOT, 'rust-engine', 'crates', 'horizon-threads', 'src', 'jobs.rs'),
    'utf8'
  );
  assert.ok(
    threadsJobs.includes('.stack_size(1024 * 1024)'),
    'horizon-threads/src/jobs.rs must set 1 MiB worker stack_size(1024 * 1024)'
  );

  const cargoToml = fs.readFileSync(path.join(REPO_ROOT, 'rust-engine', 'Cargo.toml'), 'utf8');
  assert.ok(cargoToml.includes('strip = "debuginfo"'), 'rust-engine/Cargo.toml must strip debuginfo in release profile');
});

test('12. v42.4.1 PRO Instant <1s Rust Launch: zero-network warm ensureHorizonEnginePrepared, 0ms metadata probeHorizonLaunchApi & filtered extractZipSafely', async () => {
  const Module = require('node:module');
  const localNm = path.join(REPO_ROOT, 'node_modules');
  const installedAppNm = path.join(
    process.env.LOCALAPPDATA || '',
    'Programs',
    'aether-craft-launcher',
    'AetherCraft',
    'resources',
    'app',
    'node_modules'
  );
  if (!fs.existsSync(localNm) && installedAppNm && fs.existsSync(installedAppNm)) {
    process.env.NODE_PATH = process.env.NODE_PATH ? `${process.env.NODE_PATH}${path.delimiter}${installedAppNm}` : installedAppNm;
    Module._initPaths();
  }
  const engine = require('../src/launcher-engine');
  const AdmZip = require('adm-zip');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-v4241-test-'));
  try {
    const platSpec = engine.getHorizonPlatformSpec();
    const engineRoot = path.join(tmpRoot, 'horizon-engine', platSpec.dirName);
    const resDir = path.join(engineRoot, '.local', 'horizon-client', '26.3');
    fs.mkdirSync(resDir, { recursive: true });

    const clientPath = path.join(engineRoot, platSpec.clientBin);
    // Deliberately write non-executable dummy bytes so any spawn attempt would fail
    fs.writeFileSync(clientPath, 'NOT_AN_EXECUTABLE_DUMMY_BINARY', 'utf8');
    fs.writeFileSync(path.join(engineRoot, platSpec.prepareBin), 'dummy-prepare', 'utf8');
    fs.writeFileSync(path.join(engineRoot, 'research-lock.json'), JSON.stringify({ minecraft: { version: '26.3', java_major: 25 } }), 'utf8');
    fs.writeFileSync(path.join(engineRoot, 'blockway-rust-build.json'), JSON.stringify({
      engine: 'blockway-rust',
      commit: 'testcommit1234',
      nativeMultiVersion: true,
      cliFlag: '--mc-version'
    }), 'utf8');
    fs.writeFileSync(path.join(resDir, 'horizon-resources.json'), JSON.stringify({ ok: true }), 'utf8');

    // 12a. Warm ensureHorizonEnginePrepared returns in < 50ms with zero network requests
    const t0 = performance.now();
    const st = await engine.ensureHorizonEnginePrepared({ rootDir: tmpRoot });
    const prepMs = performance.now() - t0;
    assert.equal(st.engineInstalled, true);
    assert.equal(st.isPrepared, true);
    assert.ok(prepMs < 50, `Expected warm ensureHorizonEnginePrepared < 50ms, got ${prepMs.toFixed(2)}ms`);

    // 12b. Metadata probeHorizonLaunchApi returns in < 15ms without spawning horizon-client
    const t1 = performance.now();
    const apiInfo = engine.probeHorizonLaunchApi(clientPath);
    const probeMs = performance.now() - t1;
    assert.equal(apiInfo.ok, true);
    assert.equal(apiInfo.isBlockWayRust, true);
    assert.equal(apiInfo.supportsMcVersion, true);
    assert.ok(probeMs < 15, `Expected metadata probeHorizonLaunchApi < 15ms, got ${probeMs.toFixed(2)}ms`);

    // 12c. Filtered extractZipSafely skips crates/ while keeping runtime binaries & still enforces Zip-Slip
    const zip = new AdmZip();
    zip.addFile('horizon-windows-x64/horizon-client.exe', Buffer.from('runtime-bin'));
    zip.addFile('horizon-windows-x64/crates/foo.rs', Buffer.from('fn dev_only() {}'));
    const zipDest = path.join(tmpRoot, 'unzip-out');
    engine.extractZipSafely(zip, zipDest, {
      filterEntry: (cleanRel) => !/(^|\/)(crates|tools|exporters)\//i.test(cleanRel)
    });
    assert.equal(fs.existsSync(path.join(zipDest, 'horizon-windows-x64', 'horizon-client.exe')), true);
    assert.equal(fs.existsSync(path.join(zipDest, 'horizon-windows-x64', 'crates', 'foo.rs')), false);

    const evilZip = {
      getEntries: () => [
        { entryName: '../evil.txt', isDirectory: false, getData: () => Buffer.from('pwn') }
      ]
    };
    assert.throws(() => {
      engine.extractZipSafely(evilZip, zipDest, { filterEntry: () => true });
    }, /Zip-Slip/i);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('13. v42.5.0 PRO Hybrid U-Series Worker Unlock, Battery Unthrottling & Isolated Rust 26.3 Saves', async () => {
  const zlib = require('node:zlib');
  const AdmZip = require('adm-zip');
  const engine = require('../src/launcher-engine');
  const worldCreator = require('../src/world-creator');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-v425-'));
  try {
    // 13a. Hybrid U-series worker budget (Core 7 150U 12T -> 9, 8T -> 6, 4T -> 3)
    assert.equal(engine.computeOptimalHorizonWorkers(12), 9);
    assert.equal(engine.computeOptimalHorizonWorkers(8), 6);
    assert.equal(engine.computeOptimalHorizonWorkers(4), 3);

    // 13b. No synchronous PowerShell EmptyWorkingSet trim stall left in launcher-engine.js
    const engineSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'launcher-engine.js'), 'utf8');
    assert.equal(engineSrc.includes('EmptyWorkingSet'), false);

    // 13c. applyDeepGameSmoothEngine clears batteryMode & unlocks workers even with gentleMode:true, and reverts cleanly
    const gfxPath = path.join(tmpRoot, 'horizon-graphics.txt');
    fs.writeFileSync(gfxPath, 'batteryMode:true\nworkers:3\n', 'utf8');
    const smoothRes = engine.applyDeepGameSmoothEngine({
      gameDir: tmpRoot,
      loaderType: 'horizon',
      mcVersion: '26.3',
      cpuCores: 12,
      gentleMode: true
    });
    assert.equal(smoothRes.ok, true);
    const tunedGfx = fs.readFileSync(gfxPath, 'utf8');
    assert.match(tunedGfx, /^batteryMode:false$/m);
    assert.match(tunedGfx, /^workers:9$/m);

    const revRes = engine.revertDeepGameSmoothEngine({ gameDir: tmpRoot });
    assert.equal(revRes.ok, true);
    const revertedGfx = fs.readFileSync(gfxPath, 'utf8');
    assert.match(revertedGfx, /^batteryMode:true$/m);
    assert.match(revertedGfx, /^workers:3$/m);

    // 13d. createQuickWorld writes truthful 26.3/5023 metadata even if displayMcVersion is 1.21.11
    const mockJarDir = path.join(tmpRoot, 'versions', '26.3');
    fs.mkdirSync(mockJarDir, { recursive: true });
    const mockJarZip = new AdmZip();
    mockJarZip.addFile(
      'version.json',
      Buffer.from(JSON.stringify({
        id: '26.3',
        name: '26.3',
        world_version: 5023,
        series_id: 'main',
        pack_version: { resource: 75, data: 101 },
        stable: true
      }), 'utf8')
    );
    mockJarZip.addFile(
      'data/minecraft/worldgen/world_preset/normal.json',
      Buffer.from(JSON.stringify({
        dimensions: {
          'minecraft:overworld': {
            type: 'minecraft:overworld',
            generator: {
              type: 'minecraft:noise',
              settings: 'minecraft:overworld',
              biome_source: { type: 'minecraft:multi_noise', preset: 'minecraft:overworld' }
            }
          }
        }
      }), 'utf8')
    );
    mockJarZip.writeZip(path.join(mockJarDir, '26.3.jar'));

    const qwGameDir = path.join(tmpRoot, 'qw-game');
    const qw = await worldCreator.createQuickWorld({
      rootDir: tmpRoot,
      gameDirectory: qwGameDir,
      mcVersion: '26.3',
      displayMcVersion: '1.21.11',
      loaderType: 'horizon',
      levelName: 'Test Rust 26.3'
    });
    assert.equal(qw.ok, true, qw.error || 'createQuickWorld failed');
    const qwInspected = worldCreator.inspectWorldNbt(path.join(qwGameDir, 'saves', qw.folderName));
    assert.equal(qwInspected.dataVersion, 5023);
    assert.equal(qwInspected.versionId, 5023);
    assert.equal(qwInspected.mcVersion, '1.21.11');

    const qwVanilla = await worldCreator.createQuickWorld({
      rootDir: tmpRoot,
      gameDirectory: qwGameDir,
      mcVersion: '26.3',
      displayMcVersion: '1.21.11',
      loaderType: 'vanilla',
      levelName: 'Test Vanilla 26.3'
    });
    assert.equal(qwVanilla.ok, true, qwVanilla.error || 'createQuickWorld vanilla failed');
    const qwVanillaInspected = worldCreator.inspectWorldNbt(path.join(qwGameDir, 'saves', qwVanilla.folderName));
    assert.equal(qwVanillaInspected.dataVersion, 5023);
    assert.equal(qwVanillaInspected.versionId, 5023);
    assert.equal(qwVanillaInspected.mcVersion, '26.3');

    // 13e. ensureHorizonRustWorkspace migrates mismatched Rust saves (5023/4671) into horizon-rust/saves & leaves genuine 1.21.11 (4671/4671) untouched
    const wsRoot = path.join(tmpRoot, 'ws-root');
    const { writeNbtRoot, nbt } = worldCreator._internal;
    const writeDummyLevelDat = (dir, { dataVersion, versionId, versionName, levelName }) => {
      fs.mkdirSync(dir, { recursive: true });
      const raw = writeNbtRoot(nbt.compound({
        Data: nbt.compound({
          DataVersion: nbt.int(dataVersion),
          Version: nbt.compound({
            Id: nbt.int(versionId),
            Name: nbt.string(versionName),
            Series: nbt.string('main'),
            Snapshot: nbt.byte(0)
          }),
          LevelName: nbt.string(levelName)
        })
      }));
      fs.writeFileSync(path.join(dir, 'level.dat'), zlib.gzipSync(raw));
    };

    writeDummyLevelDat(path.join(wsRoot, 'saves', 'RustMismatched'), {
      dataVersion: 5023,
      versionId: 4671,
      versionName: '1.21.11',
      levelName: 'Mismatched Rust Map'
    });
    writeDummyLevelDat(path.join(wsRoot, 'saves', 'Java12111'), {
      dataVersion: 4671,
      versionId: 4671,
      versionName: '1.21.11',
      levelName: 'Real Java 1.21.11'
    });

    const rustWs = engine.ensureHorizonRustWorkspace(wsRoot);
    assert.equal(rustWs, path.join(wsRoot, 'horizon-rust'));
    assert.equal(fs.existsSync(path.join(rustWs, 'saves', 'RustMismatched', 'level.dat')), true);
    assert.equal(fs.existsSync(path.join(wsRoot, 'saves', 'RustMismatched')), false);
    assert.equal(fs.existsSync(path.join(wsRoot, 'saves', 'Java12111', 'level.dat')), true);
    assert.equal(fs.existsSync(path.join(rustWs, 'saves', 'Java12111')), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('14. v42.5.1 PRO Instant 0ms Cached Microsoft Token, Non-Blocking Rust Singleplayer Refresh & Fast Workspace Cache', async () => {
  const engine = require('../src/launcher-engine');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-v4251-'));
  try {
    // 14a. Token freshness checks
    const validProfile = {
      name: 'Deadnated1',
      uuid: 'db646d57-90e6-47b5-8183-95e9127ff0fc',
      isOfficialLicense: true,
      accessToken: 'fresh_token_abc',
      refreshToken: 'refresh_token_xyz',
      expiresAt: Date.now() + 20 * 60 * 1000
    };
    const expiredProfile = {
      ...validProfile,
      accessToken: 'stale_token_old',
      expiresAt: Date.now() - 10 * 1000
    };
    const legacyExpiredProfile = {
      ...validProfile,
      accessToken: 'stale_token_1793',
      expiresAt: 1793706953217
    };
    assert.equal(engine.isMicrosoftTokenFresh(validProfile), true);
    assert.equal(engine.isMicrosoftTokenFresh(expiredProfile), false);
    assert.equal(engine.isMicrosoftTokenFresh(legacyExpiredProfile), false);

    // 14b. Fresh token returns immediately (< 5ms) with zero network refresh
    const t0 = performance.now();
    const resFresh = await engine.resolveMicrosoftLaunchProfile(validProfile, {
      requireOnlineSession: true,
      refreshFn: () => {
        throw new Error('must not call network for fresh token');
      }
    });
    const freshMs = performance.now() - t0;
    assert.equal(resFresh, validProfile);
    assert.ok(freshMs < 5, `Expected fresh token check < 5ms, got ${freshMs.toFixed(2)}ms`);

    // 14c. Stale token during Rust singleplayer does not block launch & completes background refresh asynchronously
    const expectedRefreshed = {
      ...expiredProfile,
      accessToken: 'refreshed_token_new',
      expiresAt: Date.now() + 24 * 60 * 60 * 1000
    };
    let onRefreshedCalledWith = null;
    const t1 = performance.now();
    const resNonBlocking = await engine.resolveMicrosoftLaunchProfile(expiredProfile, {
      requireOnlineSession: false,
      refreshFn: () => new Promise((resolve) => setTimeout(() => resolve(expectedRefreshed), 80)),
      onRefreshed: (fresh) => {
        onRefreshedCalledWith = fresh;
      }
    });
    const nonBlockMs = performance.now() - t1;
    assert.equal(resNonBlocking, expiredProfile);
    assert.ok(nonBlockMs < 15, `Expected non-blocking Rust singleplayer auth < 15ms, got ${nonBlockMs.toFixed(2)}ms`);
    assert.equal(onRefreshedCalledWith, null, 'Background refresh should still be in-flight right after launch return');
    await new Promise((resolve) => setTimeout(resolve, 130));
    assert.deepEqual(onRefreshedCalledWith, expectedRefreshed);

    // 14d. ensureHorizonRustWorkspace seeds .horizon-cache & caches repeated calls (< 5ms)
    const cacheSrcDir = path.join(tmpRoot, '.horizon-cache');
    fs.mkdirSync(cacheSrcDir, { recursive: true });
    fs.writeFileSync(path.join(cacheSrcDir, 'registry-v1.bin'), Buffer.from('warm-cache-bytes'));
    const rustWs1 = engine.ensureHorizonRustWorkspace(tmpRoot);
    assert.equal(fs.existsSync(path.join(rustWs1, '.horizon-cache', 'registry-v1.bin')), true);

    const t2 = performance.now();
    const rustWs2 = engine.ensureHorizonRustWorkspace(tmpRoot);
    const warmWsMs = performance.now() - t2;
    assert.equal(rustWs2, rustWs1);
    assert.ok(warmWsMs < 5, `Expected warm ensureHorizonRustWorkspace < 5ms, got ${warmWsMs.toFixed(2)}ms`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('15. v42.6.0 PRO Final Release Polish: Sidebar Rust Core Status, Modern Dependencies & README Sync', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const html = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/index.html'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/preload.js'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/main.js'), 'utf8');
  const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');

  // 15a. Upgraded dependencies in package.json
  const parseMajor = (spec) => Number(String(spec || '').replace(/^[^\d]*/, '').split('.')[0]) || 0;
  assert.ok(String(pkg.dependencies['adm-zip'] || '').includes('0.6'), 'adm-zip should be on 0.6.x');
  assert.ok(String(pkg.dependencies['minecraft-launcher-core'] || '').includes('3.18'), 'minecraft-launcher-core should be on 3.18.x');
  assert.ok(parseMajor(pkg.devDependencies.electron) >= 40, `Expected Electron >= 40, got ${pkg.devDependencies.electron}`);
  assert.ok(parseMajor(pkg.devDependencies['electron-builder']) >= 26, `Expected electron-builder >= 26, got ${pkg.devDependencies['electron-builder']}`);

  // 15b. Live Rust Core sidebar status badge & IPC event hook
  assert.ok(html.includes('id="btnSidebarRustStatus"'), 'index.html must include sidebar Rust Core status button');
  assert.ok(html.includes('id="sidebarRustVer"'), 'index.html must include sidebar Rust Core version badge');
  assert.ok(preloadSrc.includes('onHorizonUpgraded'), 'preload.js must expose onHorizonUpgraded');
  assert.ok(mainSrc.includes("'horizon:upgraded'"), 'main.js must emit horizon:upgraded when background core update finishes');

  // 15c. README stays synced with package.json version
  assert.ok(readme.includes(`BlockWay Launcher v${pkg.version} PRO`), `README.md must reflect v${pkg.version} PRO`);
});

test('16. v42.6.2 PRO Legacy OTA Self-Healing & Zero-Snap Horizontal Drag/Wheel/Chevron Tab Scroll', () => {
  const mainSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/main.js'), 'utf8');
  const html = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/index.html'), 'utf8');
  const rendererSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/renderer.js'), 'utf8');
  const glassCss = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/horizon-glass.css'), 'utf8');
  const glassJs = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/horizon-glass.js'), 'utf8');

  // 16a. Legacy pre-v41.8.0 OTA self-heal & missing UI asset detection
  for (const sym of [
    'CRITICAL_OTA_UI_FILES',
    'isWritableUnpackedAppRoot',
    'findMissingCriticalOtaAssets',
    'autoRepairMissingOtaAssets',
    'repairMissingAssets'
  ]) {
    assert.ok(mainSrc.includes(sym), `src/main.js must include ${sym}`);
  }
  assert.ok(mainSrc.includes("'src/ui/horizon-glass.css'"), 'src/main.js must guard src/ui/horizon-glass.css');
  assert.ok(mainSrc.includes("'src/ui/horizon-glass.js'"), 'src/main.js must guard src/ui/horizon-glass.js');
  assert.ok(rendererSrc.includes('repairMissingAssets'), 'src/ui/renderer.js must handle repairMissingAssets prompt');

  // 16b. Draggable, wheel-scrollable & chevron-navigable horizontal tab strips without MutationObserver snap-back
  assert.ok(html.includes('class="hzl-top-nav-shell"'), 'index.html must wrap top nav in .hzl-top-nav-shell');
  assert.ok(html.includes('id="btnTopNavScrollLeft"'), 'index.html must include #btnTopNavScrollLeft');
  assert.ok(html.includes('id="btnTopNavScrollRight"'), 'index.html must include #btnTopNavScrollRight');
  for (const sym of [
    'enableHorizontalStripScroll',
    "'wheel'",
    "'pointerdown'",
    "'pointermove'",
    'hzl-is-dragging',
    'lastActiveTopTab',
    'syncScrollArrows',
    'hzlHomeTabbedStrip'
  ]) {
    assert.ok(glassJs.includes(sym), `src/ui/horizon-glass.js must include ${sym}`);
  }
  assert.ok(glassCss.includes('.hzl-top-nav-shell'), 'horizon-glass.css must style .hzl-top-nav-shell');
  assert.ok(glassCss.includes('.hzl-nav-scroll-btn'), 'horizon-glass.css must style .hzl-nav-scroll-btn');
  assert.ok(glassCss.includes('-webkit-app-region: no-drag !important'), 'horizon-glass.css must enforce no-drag on top nav strip');
  assert.ok(glassCss.includes('.hzl-is-dragging'), 'horizon-glass.css must style .hzl-is-dragging grab feedback');
  assert.ok(glassCss.includes('cursor: grabbing !important'), 'horizon-glass.css must show grabbing cursor while dragging tabs');
});

test('17. v42.6.3 PRO Rail Top-Nav Protection, 2-Col Skin Studio, Stable 3D Framing & Local PNG Skin Upload', () => {
  const layoutCss = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/layout-v33.css'), 'utf8');
  const glassCss = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/horizon-glass.css'), 'utf8');
  const html = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/index.html'), 'utf8');
  const rendererSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/renderer.js'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/preload.js'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/main.js'), 'utf8');
  const engine = require('../src/launcher-engine');

  // 17a. Rail mode must never hide top navigation spans or squish top nav pills
  assert.equal(
    /html\[data-ui-sidebar="rail"\]\s+\.sidebar-nav\b/.test(layoutCss),
    false,
    'layout-v33.css must scope rail .sidebar-nav rules to .sidebar'
  );
  assert.ok(
    layoutCss.includes('html[data-ui-sidebar="rail"] .sidebar .sidebar-nav .nav-item span'),
    'layout-v33.css must scope rail .nav-item span hiding to .sidebar'
  );
  assert.equal(
    /#tab-skin\s+\.wtab-panel\.hidden\s*\{/.test(layoutCss),
    false,
    'layout-v33.css must not hide #tab-skin .wtab-panel sections'
  );
  assert.ok(
    glassCss.includes('html:root:root[data-ui-sidebar="rail"]') && glassCss.includes('.hzl-top-nav-strip .nav-item span'),
    'horizon-glass.css must protect .hzl-top-nav-strip .nav-item span in rail mode'
  );

  // 17b. 2-col Skin Studio layout & all 3 wardrobe panels visible with prominent upload + drop overlay
  assert.ok(glassCss.includes('#tab-skin .skin-studio-page-grid'), 'horizon-glass.css must define #tab-skin 2-col grid');
  assert.ok(glassCss.includes('@media (max-width: 780px)'), 'horizon-glass.css must keep #tab-skin 2-col down to 780px');
  assert.ok(glassCss.includes('.hzl-skin-upload-primary'), 'horizon-glass.css must style .hzl-skin-upload-primary');
  assert.ok(glassCss.includes('.hzl-skin-drop-overlay'), 'horizon-glass.css must style .hzl-skin-drop-overlay');

  assert.ok(html.includes('id="skinDropOverlay"'), 'index.html must include #skinDropOverlay');
  assert.ok(html.includes('id="btnUploadSkinPng"'), 'index.html must include #btnUploadSkinPng');
  assert.ok(/<div class="wtab-panel active" id="wtab-skin">/.test(html), '#wtab-skin must be visible (not hidden)');
  assert.ok(/<div class="wtab-panel active" id="wtab-cape">/.test(html), '#wtab-cape must be visible (not hidden)');

  // 17c. Stable 3D character framing & local PNG upload + dataUrl save path
  for (const sym of ['resizeAndFrame3DSkinViewer', 'enableZoom = false', 'applyUploadedLocalSkinDataUrl', 'saveLocalSkinDataUrl']) {
    assert.ok(rendererSrc.includes(sym), `src/ui/renderer.js must include ${sym}`);
  }
  assert.ok(preloadSrc.includes('saveLocalSkinDataUrl'), 'src/preload.js must expose saveLocalSkinDataUrl');
  assert.ok(mainSrc.includes('saveCustomLocalSkinDataUrl'), 'src/main.js must wire saveCustomLocalSkinDataUrl');

  // 17d. Unit test saveCustomLocalSkinDataUrl PNG validation & write
  const tmpSkinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-v4263-skin-'));
  try {
    const fakeValidPng = Buffer.alloc(96, 0);
    fakeValidPng[0] = 0x89;
    fakeValidPng[1] = 0x50;
    fakeValidPng[2] = 0x4e;
    fakeValidPng[3] = 0x47;
    fakeValidPng[4] = 0x0d;
    fakeValidPng[5] = 0x0a;
    fakeValidPng[6] = 0x1a;
    fakeValidPng[7] = 0x0a;
    const validRes = engine.saveCustomLocalSkinDataUrl(
      tmpSkinDir,
      'TestUser',
      `data:image/png;base64,${fakeValidPng.toString('base64')}`
    );
    assert.equal(validRes.ok, true);
    assert.equal(
      fs.existsSync(path.join(tmpSkinDir, 'CustomSkinLoader', 'LocalSkin', 'skins', 'TestUser.png')),
      true,
      'saveCustomLocalSkinDataUrl must write validated PNG into LocalSkin/skins/TestUser.png'
    );
    assert.throws(
      () => engine.saveCustomLocalSkinDataUrl(tmpSkinDir, 'TestUser', 'data:image/png;base64,bm90LXBuZw=='),
      /PNG/i,
      'saveCustomLocalSkinDataUrl must reject non-PNG header bytes'
    );
  } finally {
    fs.rmSync(tmpSkinDir, { recursive: true, force: true });
  }
});

test('18. v42.7.0 PRO Full-App Audit Fixes: Engine, Security, Auth, IPC & Zero-Clip Horizon UI', () => {
  const engineSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/launcher-engine.js'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/main.js'), 'utf8');
  const worldCreatorSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/world-creator.js'), 'utf8');
  const authSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/microsoft-auth.js'), 'utf8');
  const storeFeaturesSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/store-features.js'), 'utf8');
  const rendererSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/renderer.js'), 'utf8');
  const glassJsSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/horizon-glass.js'), 'utf8');
  const layoutCss = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/layout-v33.css'), 'utf8');
  const glassCss = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/horizon-glass.css'), 'utf8');
  const html = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/index.html'), 'utf8');
  const engine = require('../src/launcher-engine');
  const AdmZip = require('adm-zip');

  // 18a. Backend launcher engine fixes
  for (const sym of [
    'fetchJson(url, redirectsLeft = 6)',
    'url: v.url',
    'await getRequiredJavaMajor',
    "child.on('error'",
    'INSTANCE_META_FILE',
    '.horizon-session-',
    "proc.on('error'",
    'safeModFilename',
    'safeZipName'
  ]) {
    assert.ok(engineSrc.includes(sym), `src/launcher-engine.js must include ${sym}`);
  }
  assert.ok(
    /function fetchBufferHttps\([^)]*redirectsLeft = 6/.test(engineSrc),
    'src/launcher-engine.js fetchBufferHttps must enforce redirectsLeft = 6'
  );

  // 18b. Unit test backupLocalWorld traversal guard & importWorldZip sandboxed extraction
  const tmpWorldDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-v4270-world-'));
  try {
    assert.throws(
      () => engine.backupLocalWorld(tmpWorldDir, '../outside'),
      'backupLocalWorld must block path traversal outside saves/'
    );
    const zip = new AdmZip();
    zip.addFile('world/level.dat', Buffer.from('blockway-world-test'));
    zip.addFile('../escaped.txt', Buffer.from('should-not-escape'));
    const zipPath = path.join(tmpWorldDir, 'SampleWorld.zip');
    zip.writeZip(zipPath);
    const importRes = engine.importWorldZip(tmpWorldDir, zipPath);
    assert.equal(importRes.ok, true);
    const savesRoot = path.resolve(tmpWorldDir, 'saves');
    assert.ok(
      path.resolve(importRes.worldPath).startsWith(savesRoot + path.sep),
      'importWorldZip must extract strictly inside saves/'
    );
    assert.equal(fs.existsSync(path.join(tmpWorldDir, 'escaped.txt')), false, 'Zip traversal must never escape tmpDir');
    assert.equal(fs.existsSync(path.join(savesRoot, 'escaped.txt')), false, 'Zip traversal must never escape world folder');
  } finally {
    fs.rmSync(tmpWorldDir, { recursive: true, force: true });
  }

  // 18c. Main IPC, concurrency, CurseForge lazy load & updater semver gating
  for (const sym of [
    'if (mcGameRunning)',
    'clearPlaytimeTimer',
    'acquiredLock',
    'compareSemver(relVer, latestVersion) >= 0',
    '_cfKeyApplied'
  ]) {
    assert.ok(mainSrc.includes(sym), `src/main.js must include ${sym}`);
  }
  assert.equal(
    /^loadCurseForgeKeyFromDisk\s*\(/m.test(mainSrc),
    false,
    'src/main.js must not execute loadCurseForgeKeyFromDisk() unconditionally at top-level'
  );

  // 18d. World creator & Microsoft Auth fixes
  assert.ok(worldCreatorSrc.includes("'blockway-rust'"), 'src/world-creator.js must include blockway-rust unmodded check');
  assert.ok(worldCreatorSrc.includes("'file/blockway-rules'"), 'src/world-creator.js must manage file/blockway-rules cleanup');
  for (const sym of [
    'crypto.randomInt(100000, 1000000)',
    "server.once('error'",
    'activeAuthAbort',
    'activeBrowserAbort'
  ]) {
    assert.ok(authSrc.includes(sym), `src/microsoft-auth.js must include ${sym}`);
  }

  // 18e. Frontend JS guards & DOM ID alignment
  assert.ok(storeFeaturesSrc.includes('formatWorldLastPlayed'), 'store-features.js must define formatWorldLastPlayed');
  assert.equal(
    /getElementById\(['"]username['"]\)/.test(storeFeaturesSrc),
    false,
    'store-features.js must use usernameInput instead of missing username element'
  );
  assert.ok(storeFeaturesSrc.includes('usernameInput'), 'store-features.js must reference usernameInput');
  assert.ok(storeFeaturesSrc.includes('cleanName'), 'store-features.js must safely guard cleanName');
  assert.ok(rendererSrc.includes("typeof uuid === 'string'"), 'renderer.js must guard uuid type in updateCrackUuidPreview');
  assert.ok(glassJsSrc.includes('modTargetInstanceSelect'), 'horizon-glass.js must reference modTargetInstanceSelect');
  assert.equal(glassJsSrc.includes('modTargetPackSelect'), false, 'horizon-glass.js must not reference stale modTargetPackSelect');

  // 18f. CSS & HTML polish (zero stale theme selectors, Section 12 zero-clip rules, clean Tools header)
  assert.equal(/\.theme-(?:prism|sakura)\b/.test(layoutCss), false, 'layout-v33.css must not use stale .theme-prism/.theme-sakura selectors');
  for (const cssRule of [
    '#homeRightSkinSlot .stage-ctrl-btn',
    '#tab-play .version-selectors-row .vtype-btn',
    '.mods-cat-primary-chips',
    '.soi-side-action'
  ]) {
    assert.ok(glassCss.includes(cssRule), `horizon-glass.css must include v42.7.0 rule: ${cssRule}`);
  }
  assert.equal(html.includes('giữ nút cho JS'), false, 'index.html #tab-tools subtitle must not expose internal DOM note');
  assert.equal(html.includes('0% GPU'), false, 'index.html must not contain unverified 0% GPU text');
  assert.equal(html.includes('260 FPS • 0ms'), false, 'index.html must not contain unverified 260 FPS • 0ms text');
});

test('19. v42.8.0 PRO Zero-Lag Install, Non-Blocking Worker Unpack, Metadata Mod Probes & GPU Hibernation', async () => {
  const engine = require('../src/launcher-engine');
  const AdmZip = require('adm-zip');
  const mainSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/main.js'), 'utf8');
  const storeFeaturesSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/store-features.js'), 'utf8');
  const glassCss = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/horizon-glass.css'), 'utf8');

  // 19a. Streaming hashFileAsync & off-thread extractArchiveOffThread (plus Zip-Slip guard)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-v4280-test-'));
  try {
    const samplePath = path.join(tmpDir, 'sample.bin');
    const sampleBuf = Buffer.from('blockway-streaming-hash-check');
    fs.writeFileSync(samplePath, sampleBuf);
    const expSha256 = crypto.createHash('sha256').update(sampleBuf).digest('hex').toLowerCase();
    const expSha1 = crypto.createHash('sha1').update(sampleBuf).digest('hex').toLowerCase();
    assert.equal(await engine.hashFileAsync(samplePath, 'sha256'), expSha256);
    assert.equal(await engine.hashFileAsync(samplePath, 'sha1'), expSha1);

    const safeZipPath = path.join(tmpDir, 'worker-test.zip');
    const zip = new AdmZip();
    zip.addFile('bin/hello.txt', Buffer.from('worker-ok', 'utf8'));
    zip.addFile('crates/skip.rs', Buffer.from('fn unused() {}', 'utf8'));
    zip.writeZip(safeZipPath);
    const extractOut = path.join(tmpDir, 'out');
    await engine.extractArchiveOffThread(safeZipPath, extractOut, { skipDevDirs: true });
    assert.equal(fs.readFileSync(path.join(extractOut, 'bin', 'hello.txt'), 'utf8'), 'worker-ok');
    assert.equal(fs.existsSync(path.join(extractOut, 'crates', 'skip.rs')), false);

    const evilZipPath = path.join(tmpDir, 'evil.zip');
    const evilZip = new AdmZip();
    evilZip.addFile('escaped.txt', Buffer.from('pwned', 'utf8'));
    evilZip.getEntries()[0].entryName = '../escaped.txt';
    evilZip.writeZip(evilZipPath);
    await assert.rejects(
      () => engine.extractArchiveOffThread(evilZipPath, extractOut),
      /Zip-Slip/i
    );
    assert.equal(fs.existsSync(path.join(tmpDir, 'escaped.txt')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 19b. Smart Anti-Swap AlwaysPreTouch gating
  assert.equal(
    engine.buildMultiCoreSmoothExitArgs(8, 21, { totalMemGB: 8, allocatedRamGB: 4 }).includes('-XX:+AlwaysPreTouch'),
    false,
    '8GB total RAM systems must omit -XX:+AlwaysPreTouch'
  );
  assert.equal(
    engine.buildMultiCoreSmoothExitArgs(16, 21, { totalMemGB: 16, allocatedRamGB: 6, freeMemGB: 4 }).includes('-XX:+AlwaysPreTouch'),
    false,
    'Insufficient free RAM headroom must omit -XX:+AlwaysPreTouch'
  );
  assert.equal(
    engine.buildMultiCoreSmoothExitArgs(16, 17, { totalMemGB: 16, allocatedRamGB: 4 }).includes('-XX:+AlwaysPreTouch'),
    true,
    '16GB total RAM with omitted freeMemGB must preserve -XX:+AlwaysPreTouch'
  );

  // 19c. Background throttling, cached sys:info, metadata mod probe & 12px frosted blur + gameplay hibernation
  assert.equal(mainSrc.includes('disable-renderer-backgrounding'), false);
  assert.equal(mainSrc.includes('disable-background-timer-throttling'), false);
  assert.ok(mainSrc.includes('backgroundThrottling: true'));
  assert.ok(mainSrc.includes('_staticSysCache'));
  assert.ok(storeFeaturesSrc.includes('probeOnly: true'));
  assert.ok(glassCss.includes('blur(12px)'));
  assert.ok(glassCss.includes('html.is-gameplay-hibernated'));
});

test('20. v42.9.0 PRO Instant Fabric/Java Launch, Safe CDS Policy, ZipSig Mod Cache & Zero-Overlap Launching Bar', async () => {
  const Module = require('node:module');
  const localNm = path.join(REPO_ROOT, 'node_modules');
  const installedAppNm = path.join(
    process.env.LOCALAPPDATA || '',
    'Programs',
    'aether-craft-launcher',
    'AetherCraft',
    'resources',
    'app',
    'node_modules'
  );
  if (!fs.existsSync(localNm) && installedAppNm && fs.existsSync(installedAppNm)) {
    process.env.NODE_PATH = process.env.NODE_PATH ? `${process.env.NODE_PATH}${path.delimiter}${installedAppNm}` : installedAppNm;
    Module._initPaths();
  }
  const engine = require('../src/launcher-engine');
  const AdmZip = require('adm-zip');

  // 20a. Default AppCDS flags never emit -XX:+AutoCreateSharedArchive for Fabric Java 21 / 25
  for (const major of [21, 25]) {
    const args = engine.buildJavaAppCdsArgs({
      rootDir: os.tmpdir(),
      mcVersion: major === 25 ? '26.3' : '1.21.11',
      loaderType: 'fabric',
      javaMajor: major
    });
    assert.deepEqual(args, ['-Xshare:auto'], `Java ${major} Fabric default CDS must stay ['-Xshare:auto']`);
    assert.equal(args.includes('-XX:+AutoCreateSharedArchive'), false);
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-v429-test-'));
  try {
    // 20b. ensureJavaRuntime bundled fast-path resolves in < 20ms without scanning C:\Program Files
    const verDir = path.join(tmpRoot, 'versions', '1.21.11');
    fs.mkdirSync(verDir, { recursive: true });
    fs.writeFileSync(
      path.join(verDir, '1.21.11.json'),
      JSON.stringify({ id: '1.21.11', javaVersion: { majorVersion: 21 } }),
      'utf8'
    );
    const jreHome = path.join(tmpRoot, 'runtimes', 'jre-21', 'jdk-21.0.12-jre');
    const jreBinDir = path.join(jreHome, 'bin');
    fs.mkdirSync(jreBinDir, { recursive: true });
    fs.writeFileSync(path.join(jreHome, 'release'), 'JAVA_VERSION="21.0.12"\n', 'utf8');
    const mockJavaBin = path.join(jreBinDir, process.platform === 'win32' ? 'javaw.exe' : 'java');
    fs.writeFileSync(mockJavaBin, 'mock-java-bin', 'utf8');

    const tJava0 = performance.now();
    const resolvedJava = await engine.ensureJavaRuntime(tmpRoot, '1.21.11', '');
    const javaMs = performance.now() - tJava0;
    assert.equal(resolvedJava, mockJavaBin, 'ensureJavaRuntime must resolve bundled jre-21 fast-path');
    assert.ok(javaMs < 20, `Expected bundled ensureJavaRuntime < 20ms, got ${javaMs.toFixed(2)}ms`);

    // 20c. ensureModsMatchVersion zipSig caching & corrupt jar quarantine
    const modsDir = path.join(tmpRoot, 'mods');
    fs.mkdirSync(modsDir, { recursive: true });
    const goodJarName = 'goodmod-1.0.0-1.21.11.jar';
    const goodZip = new AdmZip();
    goodZip.addFile(
      'fabric.mod.json',
      Buffer.from(JSON.stringify({ schemaVersion: 1, id: 'goodmod', version: '1.0.0', depends: { minecraft: '~1.21' } }), 'utf8')
    );
    goodZip.writeZip(path.join(modsDir, goodJarName));
    fs.writeFileSync(
      path.join(modsDir, '.aether-mods-meta.json'),
      JSON.stringify({
        [goodJarName]: {
          metaSchema: 3,
          inspectedLoaders: ['fabric'],
          mcDepSpec: '*',
          modId: 'goodmod',
          providedIds: ['goodmod'],
          requiredModIds: [],
          gameVersions: ['1.21.11'],
          projectId: 'mockproj',
          sha1Checked: true
        }
      }),
      'utf8'
    );
    const corruptJarName = 'broken-empty.jar';
    fs.writeFileSync(path.join(modsDir, corruptJarName), 'BAD!', 'utf8');

    await engine.ensureModsMatchVersion(tmpRoot, '1.21.11', 'fabric');
    const meta1 = JSON.parse(fs.readFileSync(path.join(modsDir, '.aether-mods-meta.json'), 'utf8'));
    assert.equal(meta1[goodJarName]?.corruptJar, false, 'Valid jar must be marked corruptJar: false');
    assert.match(String(meta1[goodJarName]?.zipSig || ''), /^\d+:\d+$/, 'Valid jar must record zipSig');
    assert.equal(fs.existsSync(path.join(modsDir, `${corruptJarName}.disabled`)), true, 'Corrupt jar must be quarantined');
    assert.equal(meta1[corruptJarName]?.corruptJar, true);

    const tMods2 = performance.now();
    await engine.ensureModsMatchVersion(tmpRoot, '1.21.11', 'fabric');
    const modsMs2 = performance.now() - tMods2;
    assert.ok(modsMs2 < 100, `Expected warm zipSig ensureModsMatchVersion < 100ms, got ${modsMs2.toFixed(2)}ms`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  // 20d. Hero launching bar CSS overlap fix, 54px cancel button height, live status strip & high-contrast stage active button
  const glassCss = fs.readFileSync(path.join(REPO_ROOT, 'src', 'ui', 'horizon-glass.css'), 'utf8');
  const rendererSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'ui', 'renderer.js'), 'utf8');
  const storeFeaturesSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'ui', 'store-features.js'), 'utf8');

  assert.equal(
    /@media\s*\(\s*min-width:\s*1160px\s*\)\s*\{\s*[^}]*\.hpc-main-row\s*\{\s*flex-wrap:\s*nowrap/i.test(glassCss),
    false,
    'horizon-glass.css must not force .hpc-main-row flex-wrap: nowrap at >=1160px'
  );
  assert.ok(glassCss.includes('#sharedLaunchBarWrap .btn-instant-kill:not(.hidden)'), 'CSS must size btn-instant-kill to 54px');
  assert.ok(glassCss.includes('height: 54px !important;'), 'btn-instant-kill must match 54px row height');
  assert.ok(glassCss.includes('#sharedLaunchBarWrap.is-launching .hpc-header'), 'CSS must show live status header while launching');
  assert.ok(glassCss.includes('.stage-ctrl-btn.active'), 'CSS must style active stage button contrast');
  assert.ok(glassCss.includes('color: #ffffff !important;'), 'Active stage button must use crisp white text');
  assert.ok(rendererSrc.includes("classList.add('is-launching')"), 'renderer.js must toggle is-launching class');
  assert.ok(rendererSrc.includes("classList.toggle('has-status-error'"), 'renderer.js must toggle has-status-error class');
  assert.ok(storeFeaturesSrc.includes("heroBtn.querySelector('span')"), 'store-features.js must preserve span inside btnHeroTurboSmooth');
});

test('21. v42.9.1 PRO Smart Crash Doctor 2.0: Entrypoint/API Mismatch Detection, Signed Exit Codes & Honest Fallback', () => {
  const Module = require('node:module');
  const localNm = path.join(REPO_ROOT, 'node_modules');
  const installedAppNm = path.join(
    process.env.LOCALAPPDATA || '',
    'Programs',
    'aether-craft-launcher',
    'AetherCraft',
    'resources',
    'app',
    'node_modules'
  );
  if (!fs.existsSync(localNm) && installedAppNm && fs.existsSync(installedAppNm)) {
    process.env.NODE_PATH = process.env.NODE_PATH ? `${process.env.NODE_PATH}${path.delimiter}${installedAppNm}` : installedAppNm;
    Module._initPaths();
  }
  const engine = require('../src/launcher-engine');
  const AdmZip = require('adm-zip');

  // 21a. Fabric entrypoint + NoSuchMethodError API linkage mismatch detection
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-v4291-crash-'));
  try {
    const modsDir = path.join(tmpRoot, 'mods');
    const crashDir = path.join(tmpRoot, 'crash-reports');
    fs.mkdirSync(modsDir, { recursive: true });
    fs.mkdirSync(crashDir, { recursive: true });

    const sdZip = new AdmZip();
    sdZip.addFile('fabric.mod.json', Buffer.from(JSON.stringify({ schemaVersion: 1, id: 'spanishdelight', version: '1.21.11-1.0.8a', depends: { minecraft: '>=1.21.11' } }), 'utf8'));
    sdZip.writeZip(path.join(modsDir, 'spanishdelight-1.21.11-1.0.8a.jar'));

    const fdZip = new AdmZip();
    fdZip.addFile('fabric.mod.json', Buffer.from(JSON.stringify({ schemaVersion: 1, id: 'farmersdelight', version: '1.21.11-3.6.16+refabricated', depends: { minecraft: '1.21.11' } }), 'utf8'));
    fdZip.writeZip(path.join(modsDir, 'FarmersDelight-1.21.11-3.6.16+refabricated.jar'));

    fs.writeFileSync(
      path.join(crashDir, 'crash-test.txt'),
      [
        '---- Minecraft Crash Report ----',
        'Description: Initializing game',
        '',
        "java.lang.RuntimeException: Could not execute entrypoint stage 'main' due to errors, provided by 'spanishdelight' at 'io.github.macuguita.SpanishDelightRefabricated'!",
        '\tat net.fabricmc.loader.impl.FabricLoaderImpl.invokeEntrypoints(FabricLoaderImpl.java:416)',
        "Caused by: java.lang.NoSuchMethodError: 'net.minecraft.class_1293 vectorwing.farmersdelight.common.FoodValues.comfort(int)'",
        '\tat knot//io.github.macuguita.item.ModConsumableComponents.<clinit>(ModConsumableComponents.java:42)'
      ].join('\n'),
      'utf8'
    );

    const resA = engine.analyzeMinecraftCrash({
      gameDir: tmpRoot,
      mcVersion: '1.21.11',
      loaderType: 'fabric',
      ramGB: 4,
      exitCode: 4294967295
    });
    assert.equal(resA.exitCode, -1, 'Unsigned Windows 4294967295 must normalize to -1');
    assert.ok(
      resA.causes.some((c) => c.severity === 'high' && c.title.includes('spanishdelight') && c.detail.includes('FarmersDelight')),
      'Crash Doctor must report spanishdelight + FarmersDelight API mismatch as high severity'
    );
    assert.ok(
      resA.actions.some((a) => a.type === 'disable-mod' && a.reason === 'crash-culprit' && a.fileName === 'spanishdelight-1.21.11-1.0.8a.jar'),
      'Crash Doctor must propose disable-mod crash-culprit action for spanishdelight jar'
    );

    // 21b. Unclassified crash must NOT claim "không phát hiện xung đột" in green info severity
    const emptyCrashDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-v4291-unclassified-'));
    try {
      fs.mkdirSync(path.join(emptyCrashDir, 'mods'), { recursive: true });
      const resB = engine.analyzeMinecraftCrash({
        gameDir: emptyCrashDir,
        mcVersion: '1.21.11',
        loaderType: 'fabric',
        exitCode: 4294967295,
        recentLogs: 'java.lang.IllegalStateException: Boom during early init'
      });
      assert.equal(resB.exitCode, -1);
      assert.equal(resB.causes[0].severity, 'medium', 'Real crash fallback must be medium severity, never green info');
      assert.equal(resB.causes[0].detail.includes('không phát hiện xung đột'), false, 'Real crash fallback must not say không phát hiện xung đột');
      assert.ok(resB.causes[0].detail.includes('IllegalStateException: Boom'), 'Real crash fallback should include extracted exception line');

      // 21c. Healthy manual check (exitCode: 0, no crash report) keeps info status
      const resC = engine.analyzeMinecraftCrash({
        gameDir: emptyCrashDir,
        mcVersion: '1.21.11',
        loaderType: 'fabric',
        exitCode: 0
      });
      assert.equal(resC.causes[0].severity, 'info', 'Healthy exitCode=0 manual check must stay info');
    } finally {
      fs.rmSync(emptyCrashDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  // 21d. store-features.js handles crash-culprit auto-disable and hasTargetedFix + clean modal footer CSS
  const storeFeaturesSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'ui', 'store-features.js'), 'utf8');
  const glassCss = fs.readFileSync(path.join(REPO_ROOT, 'src', 'ui', 'horizon-glass.css'), 'utf8');
  assert.ok(storeFeaturesSrc.includes("act.reason === 'crash-culprit'"), 'executeAutoHealAll must disable crash-culprit mods');
  assert.ok(storeFeaturesSrc.includes('hasTargetedFix'), 'openCrashDoctorModal must gate auto-heal CTA on hasTargetedFix');
  assert.ok(glassCss.includes('#crashDoctorModal .crash-modal-foot'), 'horizon-glass.css must style single-row crash modal footer');
});

test('22. v42.9.2 PRO Multi-Provider Skin Sync (TLauncher), Zero-Clone Multiplayer & Auto-CustomSkinLoader', async () => {
  const engine = require('../src/launcher-engine');
  const mainSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'main.js'), 'utf8');
  const engineSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'launcher-engine.js'), 'utf8');
  const rendererSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'ui', 'renderer.js'), 'utf8');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-v4292-skin-'));
  try {
    // 22a. Fresh configureCrackSkinSupport includes LocalSkin, Mojang, TLauncher, ElyBy, LittleSkin
    const freshDir = path.join(tmpRoot, 'fresh');
    fs.mkdirSync(freshDir, { recursive: true });
    engine.configureCrackSkinSupport(freshDir);
    const freshCfg = JSON.parse(fs.readFileSync(path.join(freshDir, 'CustomSkinLoader', 'CustomSkinLoader.json'), 'utf8'));
    assert.equal(freshCfg.enable, true);
    assert.deepEqual(
      freshCfg.loadlist.map((e) => e.name),
      ['LocalSkin', 'Mojang', 'TLauncher', 'ElyBy', 'LittleSkin'],
      'Fresh CustomSkinLoader.json must include TLauncher between Mojang and ElyBy'
    );
    const freshTl = freshCfg.loadlist.find((e) => e.name === 'TLauncher');
    assert.equal(freshTl.type, 'ElyByAPI');
    assert.equal(freshTl.root, 'https://auth.tlauncher.org/skin/profile/texture/login/');

    // 22b. Legacy 4-entry CustomSkinLoader.json migration injects TLauncher right after Mojang & keeps custom user entry
    const legacyDir = path.join(tmpRoot, 'legacy');
    const legacyCslDir = path.join(legacyDir, 'CustomSkinLoader');
    fs.mkdirSync(legacyCslDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacyCslDir, 'CustomSkinLoader.json'),
      JSON.stringify({
        version: '15.1',
        enable: true,
        loadlist: [
          { name: 'LocalSkin', type: 'Legacy', root: 'LocalSkin/' },
          { name: 'Mojang', type: 'MojangAPI' },
          { name: 'ElyBy', type: 'ElyByAPI', root: 'http://skinsystem.ely.by/textures/' },
          { name: 'LittleSkin', type: 'CustomSkinAPI', root: 'https://littleskin.cn/csl/' },
          { name: 'MyCustomSkinSite', type: 'CustomSkinAPI', root: 'https://skins.example.com/csl/' }
        ]
      }, null, 2),
      'utf8'
    );
    engine.configureCrackSkinSupport(legacyDir);
    const migratedCfg = JSON.parse(fs.readFileSync(path.join(legacyCslDir, 'CustomSkinLoader.json'), 'utf8'));
    assert.deepEqual(
      migratedCfg.loadlist.map((e) => e.name),
      ['LocalSkin', 'Mojang', 'TLauncher', 'ElyBy', 'LittleSkin', 'MyCustomSkinSite'],
      'Existing CustomSkinLoader.json must inject TLauncher right after Mojang while preserving custom user entries'
    );

    // 22c. syncActive3DSkinIntoGame never enables or writes AetherSkinSync.zip on Fabric (even with empty mods/) or Multiplayer
    const dummyPng = Buffer.alloc(128, 0);
    dummyPng[0] = 0x89; dummyPng[1] = 0x50; dummyPng[2] = 0x4e; dummyPng[3] = 0x47;
    dummyPng[4] = 0x0d; dummyPng[5] = 0x0a; dummyPng[6] = 0x1a; dummyPng[7] = 0x0a;
    const dummySkinUrl = `data:image/png;base64,${dummyPng.toString('base64')}`;

    const fabricDir = path.join(tmpRoot, 'fabric-empty-mods');
    fs.mkdirSync(path.join(fabricDir, 'mods'), { recursive: true });
    fs.writeFileSync(
      path.join(fabricDir, 'options.txt'),
      'lang:vi_vn\nresourcePacks:["vanilla","file/AetherSkinSync.zip"]\nincompatibleResourcePacks:["file/AetherSkinSync.zip"]\n',
      'utf8'
    );
    engine.syncActive3DSkinIntoGame(fabricDir, 'hi0bel', dummySkinUrl, '1.21.11', 'fabric', { isMultiplayer: false });
    assert.equal(
      fs.existsSync(path.join(fabricDir, 'resourcepacks', 'AetherSkinSync.zip')),
      false,
      'Modded loader (Fabric) must never create AetherSkinSync.zip even when mods/ lacks CustomSkinLoader'
    );
    const fabricOpts = fs.readFileSync(path.join(fabricDir, 'options.txt'), 'utf8');
    assert.equal(fabricOpts.includes('AetherSkinSync.zip'), false, 'Fabric launch must detach file/AetherSkinSync.zip from options.txt');

    const vanillaMpDir = path.join(tmpRoot, 'vanilla-mp');
    fs.mkdirSync(vanillaMpDir, { recursive: true });
    fs.writeFileSync(path.join(vanillaMpDir, 'options.txt'), 'resourcePacks:["vanilla","file/AetherSkinSync.zip"]\n', 'utf8');
    engine.syncActive3DSkinIntoGame(vanillaMpDir, 'hi0bel', dummySkinUrl, '1.21.11', 'vanilla', { isMultiplayer: true });
    assert.equal(
      fs.existsSync(path.join(vanillaMpDir, 'resourcepacks', 'AetherSkinSync.zip')),
      false,
      'Vanilla Multiplayer launch must never create AetherSkinSync.zip'
    );
    assert.equal(
      fs.readFileSync(path.join(vanillaMpDir, 'options.txt'), 'utf8').includes('AetherSkinSync.zip'),
      false,
      'Vanilla Multiplayer launch must detach file/AetherSkinSync.zip from options.txt'
    );

    const vanillaSpDir = path.join(tmpRoot, 'vanilla-sp');
    fs.mkdirSync(vanillaSpDir, { recursive: true });
    fs.writeFileSync(path.join(vanillaSpDir, 'options.txt'), 'resourcePacks:["vanilla"]\n', 'utf8');
    engine.syncActive3DSkinIntoGame(vanillaSpDir, 'hi0bel', dummySkinUrl, '1.21.11', 'vanilla', { isMultiplayer: false });
    assert.equal(
      fs.existsSync(path.join(vanillaSpDir, 'resourcepacks', 'AetherSkinSync.zip')),
      true,
      'Pure Vanilla singleplayer must keep writing AetherSkinSync.zip'
    );
    assert.ok(
      fs.readFileSync(path.join(vanillaSpDir, 'options.txt'), 'utf8').includes('file/AetherSkinSync.zip'),
      'Pure Vanilla singleplayer must enable file/AetherSkinSync.zip in options.txt'
    );

    // 22d. ensureCustomSkinLoaderMod fast-paths when CSL/skin mod is present and respects .disabled
    const cslPresentDir = path.join(tmpRoot, 'csl-present');
    fs.mkdirSync(path.join(cslPresentDir, 'mods'), { recursive: true });
    fs.writeFileSync(path.join(cslPresentDir, 'mods', 'CustomSkinLoader_Universal-15.1.jar'), 'jar');
    const presRes1 = await engine.ensureCustomSkinLoaderMod(cslPresentDir, '1.21.11', 'fabric');
    assert.deepEqual(presRes1, { ok: true, status: 'present' });

    const tlPresentDir = path.join(tmpRoot, 'tl-present');
    fs.mkdirSync(path.join(tlPresentDir, 'mods'), { recursive: true });
    fs.writeFileSync(path.join(tlPresentDir, 'mods', 'tl_skin_cape_fabric_1.21.11.jar'), 'jar');
    const presRes2 = await engine.ensureCustomSkinLoaderMod(tlPresentDir, '1.21.11', 'fabric');
    assert.deepEqual(presRes2, { ok: true, status: 'present' });

    const cslDisabledDir = path.join(tmpRoot, 'csl-disabled');
    fs.mkdirSync(path.join(cslDisabledDir, 'mods'), { recursive: true });
    fs.writeFileSync(path.join(cslDisabledDir, 'mods', 'CustomSkinLoader_Universal-15.1.jar.disabled'), 'jar');
    const disRes = await engine.ensureCustomSkinLoaderMod(cslDisabledDir, '1.21.11', 'fabric');
    assert.deepEqual(disRes, { ok: false, status: 'user-disabled' });

    // 22e. Offline hermetic check of resolveOnlineSkinByUsername provider chain + PNG validation
    const mockResolved = await engine.resolveOnlineSkinByUsername('NaSkibidi', {
      providers: [
        async () => null,
        async () => ({ ok: true, buffer: dummyPng, model: 'slim', source: 'tlauncher', url: 'https://auth.tlauncher.org/skin/fileservice/skins/skin_naskibidi.png' })
      ]
    });
    assert.equal(mockResolved.ok, true);
    assert.equal(mockResolved.source, 'tlauncher');
    assert.equal(mockResolved.model, 'slim');
    assert.ok(mockResolved.dataUrl.startsWith('data:image/png;base64,'));

    const mockMissing = await engine.resolveOnlineSkinByUsername('Nobody123', {
      providers: [async () => null, async () => ({ ok: true, buffer: Buffer.from('not-png'), model: 'default', source: 'bad' })]
    });
    assert.deepEqual(mockMissing, { ok: false, source: 'none' });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  // 22f. Static wiring across main.js, renderer.js, and launcher-engine.js
  const fetchSkinBlock = mainSrc.slice(mainSrc.indexOf("ipcMain.handle('skin:fetch-base64'"), mainSrc.indexOf("ipcMain.handle('skin:upload-local'"));
  assert.ok(fetchSkinBlock.includes('resolveOnlineSkinByUsername'), 'skin:fetch-base64 IPC must use resolveOnlineSkinByUsername');
  assert.equal(fetchSkinBlock.includes('mc-heads.net'), false, 'skin:fetch-base64 IPC must not blindly fall back to mc-heads.net placeholders');

  const loadSkinBlock = rendererSrc.slice(rendererSrc.indexOf('async function loadCharacterSkin('), rendererSrc.indexOf('function preserveOutgoingSkinInCloset('));
  assert.ok(loadSkinBlock.includes('res.model'), 'loadCharacterSkin in renderer.js must sync res.model (slim/default)');

  assert.ok(engineSrc.includes('await ensureCustomSkinLoaderMod(gameDirectory, mcVersion, effectiveLoaderType'), 'launchGame must auto-ensure CustomSkinLoader on modded loaders');
});

test('23. v42.9.3 PRO UI/UX Pro Max: WCAG AA Contrast, Reduced Motion, Keyboard/IME, ARIA Modals & Monochrome SVGs', () => {
  const css = fs.readFileSync(path.join(REPO_ROOT, 'src', 'ui', 'horizon-glass.css'), 'utf8');
  const html = fs.readFileSync(path.join(REPO_ROOT, 'src', 'ui', 'index.html'), 'utf8');
  const rendererSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'ui', 'renderer.js'), 'utf8');
  const storeSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'ui', 'store-features.js'), 'utf8');
  const glassJs = fs.readFileSync(path.join(REPO_ROOT, 'src', 'ui', 'horizon-glass.js'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'main.js'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ota-manifest.json'), 'utf8'));

  // 23a. CSS contrast tokens, reduced-motion, focus rings, single-row filters, 24px+ touch targets & monochrome SVG rules
  assert.ok(css.includes('--accent-ink: var(--accent-soft);'), 'Dark themes must define high-contrast --accent-ink');
  assert.ok(css.includes('--accent-ink: #9d174d;'), 'Sakura theme must define AA --accent-ink');
  assert.ok(css.includes('--accent-ink: #1d4ed8;'), 'Prism theme must define AA --accent-ink');
  assert.ok(css.includes('@media (prefers-reduced-motion: reduce)'), 'CSS must honor prefers-reduced-motion');
  assert.ok(css.includes(':focus-visible') && css.includes(':focus-within'), 'CSS must provide keyboard focus-visible and focus-within outlines');
  assert.ok(/\.hzl-settings-nav-btn\.active[^}]*#ffffff/.test(css), 'Active settings nav button must have solid #ffffff foreground highlight');
  assert.ok(/#tab-play\s+\.version-selectors-row\s+\.vtype-group[^}]*flex-wrap:\s*nowrap/.test(css), 'Version type selector pills must stay on a single row');
  assert.ok(/\.hzl-nav-scroll-btn[^}]*width:\s*24px/.test(css), 'Top nav scroll arrows must be >= 24px wide');
  assert.ok(/\.bw-ui-ico[^}]*width:\s*14px/.test(css), 'Monochrome SVG icon class .bw-ui-ico must size 14px');
  assert.ok(/#topNotifBadge[^}]*#dc2626/.test(css), 'Top notification badge must use high-contrast red/white pill');

  // 23b. HTML ARIA labels, explicit img dimensions, dialog roles, monochrome SVG icons & copy fixes
  const iconButtonIds = [
    'btnThemePicker', 'btnMin', 'btnMax', 'btnClose', 'btnSideAddInstance',
    'btnQuickPlaySettings', 'btnGoModStore', 'btnHzlOpenMcFolder', 'btnHeroTurboSmooth',
    'btnExpandSkinStudio', 'btnRefreshRegCaptcha', 'btnRefreshOtpCaptcha', 'btnRefreshWorlds',
    'btnFontScalePicker', 'btnTopNotifications'
  ];
  for (const id of iconButtonIds) {
    const tagMatch = html.match(new RegExp(`<button\\b[^>]*\\bid="${id}"[^>]*>`, 'i'));
    assert.ok(tagMatch && /\baria-label="/i.test(tagMatch[0]), `Icon button #${id} must define aria-label`);
  }
  const accentBtns = html.match(/<button\b[^>]*class="[^"]*\baccent-dot-btn\b[^"]*"[^>]*data-accent-pick="#[^"]+"[^>]*>/gi) || [];
  assert.equal(accentBtns.length, 6, 'Must have 6 accent color dot buttons');
  for (const tag of accentBtns) {
    assert.ok(/\baria-label="/i.test(tag), 'Every accent color dot button must have aria-label');
  }
  const settingsBtnMatch = html.match(/<button\b[^>]*class="[^"]*\bhzl-settings-nav-btn\b[^"]*"[^>]*>/i);
  assert.ok(settingsBtnMatch && /\baria-label="/i.test(settingsBtnMatch[0]), 'Sidebar settings button must have aria-label');
  assert.ok(/<label[^>]*\bfor="usernameInput"/i.test(html), 'Offline username input must be associated via label[for="usernameInput"]');

  const imgTags = html.match(/<img\b[^>]*>/gi) || [];
  assert.ok(imgTags.length >= 20, 'Expected >= 20 <img> tags in index.html');
  for (const imgTag of imgTags) {
    assert.ok(/\bwidth="/i.test(imgTag) && /\bheight="/i.test(imgTag), `<img> missing width/height: ${imgTag}`);
  }

  assert.equal(html.includes('Auto AppCDS'), false, 'Stale Auto AppCDS copy must be removed from index.html');
  assert.ok(html.includes('Shared CDS (<code>-Xshare:auto</code>)'), 'Accurate Shared CDS (-Xshare:auto) label must be present');
  assert.ok(
    /(?:id="topNotifBadge"[^>]*class="[^"]*\bhidden\b|class="[^"]*\bhidden\b[^"]*"[^>]*id="topNotifBadge")/i.test(html),
    '#topNotifBadge must start hidden'
  );

  for (const modalId of [
    'userConfirmModal',
    'packHubModal',
    'crashDoctorModal',
    'screenshotsGalleryModal',
    'launcherMigrateModal',
    'deepSmoothStudioModal',
    'localServerStudioModal',
    'visualBoostStudioModal'
  ]) {
    const start = html.indexOf(`id="${modalId}"`);
    assert.ok(start !== -1, `Missing #${modalId}`);
    const chunk = html.slice(start, start + 350);
    assert.ok(/\brole="dialog"/i.test(chunk) && /\baria-modal="true"/i.test(chunk), `#${modalId} card must declare role="dialog" and aria-modal="true"`);
  }
  const svgIcons = html.match(/<svg\b[^>]*class="[^"]*\bbw-ui-ico\b[^"]*"/gi) || [];
  assert.ok(svgIcons.length >= 15, `Expected >= 15 monochrome .bw-ui-ico SVGs, found ${svgIcons.length}`);

  // 23c. JS reduced motion, accessible toast, IME Enter guards, SVG label preservation & trailing dash fix
  assert.ok(rendererSrc.includes("matchMedia?.('(prefers-reduced-motion: reduce)')"), 'init3DSkinViewer must respect prefers-reduced-motion');
  assert.ok(rendererSrc.includes("toast.setAttribute('aria-live'") && rendererSrc.includes("toast.setAttribute('aria-atomic', 'true')"), 'Toasts must declare aria-live/aria-atomic');
  assert.ok(rendererSrc.includes('function setBtnControlLabel('), 'renderer.js must use setBtnControlLabel helper to preserve SVG icons');
  assert.ok(rendererSrc.includes('e.isComposing || e.keyCode === 229'), 'renderer.js must guard Enter keydowns against Vietnamese IME composition');
  assert.ok(storeSrc.includes('e.isComposing || e.keyCode === 229'), 'store-features.js must guard Enter keydowns against Vietnamese IME composition');
  assert.ok(glassJs.includes('e.isComposing || e.keyCode === 229'), 'horizon-glass.js must guard Enter keydowns against Vietnamese IME composition');
  assert.ok(storeSrc.includes('btnFriendSkin.innerHTML = origHtml'), 'Friend Skin Sync button must restore SVG markup cleanly');
  assert.ok(storeSrc.includes("${parts.length ? ` — ${parts.map((p) => escapeHtml(p)).join(' • ')}` : ''}"), 'Modpack meta subtitle must omit trailing em-dash when empty');

  // 23d. Duplicate PNG removal, version bump & LF line endings
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'src', 'ui', 'minecraft-logo.png')), false, 'Duplicate src/ui/minecraft-logo.png must be deleted');
  assert.equal(mainSrc.includes('src/ui/minecraft-logo.png'), false, 'CRITICAL_OTA_UI_FILES must not reference deleted minecraft-logo.png');
  assert.equal(Boolean(manifest.files['src/ui/minecraft-logo.png']), false, 'ota-manifest.json must not include deleted minecraft-logo.png');
  const toSemverTuple = (v) => String(v || '').split('.').map((n) => parseInt(n, 10) || 0);
  const cmpSemver = (a, b) => {
    const pa = toSemverTuple(a);
    const pb = toSemverTuple(b);
    for (let i = 0; i < 3; i++) {
      if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
    }
    return 0;
  };
  assert.ok(cmpSemver(pkg.version, '42.9.3') >= 0, 'package.json must be >= 42.9.3');
  assert.equal(manifest.version, pkg.version, 'ota-manifest.json must stay synced with package.json');

  for (const rel of [
    'src/ui/horizon-glass.css',
    'src/ui/index.html',
    'src/ui/renderer.js',
    'src/ui/store-features.js',
    'src/ui/horizon-glass.js',
    'src/main.js',
    'ota-manifest.json'
  ]) {
    const raw = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.equal(raw.includes('\r\n'), false, `${rel} must use pure LF line endings`);
  }
});

test('24. Reliability, Retry HTTP, Atomic Cache Repair, Honest Crash Doctor 3.0 & Launch Lifecycle Guards', async () => {
  const http = require('node:http');
  const AdmZip = require('adm-zip');
  const Handler = require('minecraft-launcher-core/components/handler');
  const engine = require('../src/launcher-engine');

  // 24a. Real local HTTP server tests for fetchJson & downloadFile (retry, http redirect, atomic write, corrupt ZIP/truncation guard)
  let jsonAttempts = 0;
  let zipAttempts = 0;
  const goodZip = new AdmZip();
  goodZip.addFile('META-INF/MANIFEST.MF', Buffer.from('Manifest-Version: 1.0\n', 'utf8'));
  const goodZipBuf = goodZip.toBuffer();

  const server = http.createServer((req, res) => {
    if (req.url === '/flaky-json') {
      jsonAttempts++;
      if (jsonAttempts === 1) {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        return res.end('Service Unavailable');
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, attempts: jsonAttempts }));
    }
    if (req.url === '/redirect-json') {
      res.writeHead(302, { Location: '/final-json' });
      return res.end();
    }
    if (req.url === '/final-json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ redirected: true }));
    }
    if (req.url === '/flaky-jar') {
      zipAttempts++;
      if (zipAttempts === 1) {
        res.writeHead(502, { 'Content-Type': 'text/plain' });
        return res.end('Bad Gateway');
      }
      res.writeHead(200, { 'Content-Type': 'application/java-archive', 'Content-Length': String(goodZipBuf.length) });
      return res.end(goodZipBuf);
    }
    if (req.url === '/html-as-jar') {
      const html = Buffer.from('<!DOCTYPE html><html><body>503 Error</body></html>', 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Length': String(html.length) });
      return res.end(html);
    }
    if (req.url === '/big-html-as-jar') {
      const html = Buffer.from('<!DOCTYPE html><html><body>' + 'X'.repeat(6000) + '</body></html>', 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Length': String(html.length) });
      return res.end(html);
    }
    if (req.url === '/corrupt-bin-jar') {
      const junk = Buffer.alloc(5000, 0x42);
      res.writeHead(200, { 'Content-Type': 'application/java-archive', 'Content-Length': String(junk.length) });
      return res.end(junk);
    }
    if (req.url === '/invalid-json') {
      const badJson = Buffer.from('{"broken": [1, 2,', 'utf8');
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(badJson.length) });
      return res.end(badJson);
    }
    if (req.url === '/asset-index.json') {
      const idx = JSON.stringify({ objects: { 'minecraft/lang/vi_vn.json': { hash: 'aabbccdd11223344', size: 12 } } });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(idx)) });
      return res.end(idx);
    }
    if (req.url.startsWith('/res/')) {
      const payload = Buffer.from('asset-bytes!', 'utf8');
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.length) });
      return res.end(payload);
    }
    if (req.url === '/truncated-jar') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '5000' });
      res.write(goodZipBuf.subarray(0, 16));
      return req.socket.destroy();
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-reliability-'));

  try {
    const flakyRes = await engine.fetchJson(`${baseUrl}/flaky-json`);
    assert.deepEqual(flakyRes, { ok: true, attempts: 2 }, 'fetchJson must retry 503 and succeed on attempt 2');

    const redirRes = await engine.fetchJson(`${baseUrl}/redirect-json`);
    assert.deepEqual(redirRes, { redirected: true }, 'fetchJson must follow http:// redirects cleanly');

    const okJarPath = path.join(tmpDir, 'ok.jar');
    await engine.downloadFile(`${baseUrl}/flaky-jar`, okJarPath);
    assert.equal(engine.isQuickFileNotCorrupt(okJarPath), true, 'downloadFile must retry 502 and write valid JAR');
    assert.equal(
      fs.readdirSync(tmpDir).some((f) => f.includes('.part.')),
      false,
      'downloadFile must leave zero .part temp files after atomic rename'
    );

    const htmlJarPath = path.join(tmpDir, 'bad-html.jar');
    await assert.rejects(
      () => engine.downloadFile(`${baseUrl}/html-as-jar`, htmlJarPath),
      /integrity/i,
      'downloadFile must reject HTML disguised as a .jar'
    );
    assert.equal(fs.existsSync(htmlJarPath), false, 'Rejected HTML-as-JAR must never be committed to destPath');

    // Regression: >4KB HTML error page, 5KB corrupt binary JAR, and invalid JSON must ALL be caught on .part file using destPath extension!
    const bigHtmlJarPath = path.join(tmpDir, 'big-html.jar');
    await assert.rejects(
      () => engine.downloadFile(`${baseUrl}/big-html-as-jar`, bigHtmlJarPath),
      /integrity/i,
      'downloadFile must reject >4KB Cloudflare HTML error page disguised as .jar'
    );
    assert.equal(fs.existsSync(bigHtmlJarPath), false);

    const corruptBinJarPath = path.join(tmpDir, 'corrupt-bin.jar');
    await assert.rejects(
      () => engine.downloadFile(`${baseUrl}/corrupt-bin-jar`, corruptBinJarPath),
      /integrity/i,
      'downloadFile must reject 5KB non-ZIP binary disguised as .jar'
    );
    assert.equal(fs.existsSync(corruptBinJarPath), false);

    const badJsonPath = path.join(tmpDir, 'corrupt-ver.json');
    await assert.rejects(
      () => engine.downloadFile(`${baseUrl}/invalid-json`, badJsonPath),
      /integrity/i,
      'downloadFile must reject invalid/truncated .json on .part before atomic rename'
    );
    assert.equal(fs.existsSync(badJsonPath), false);

    // Regression: MCLC Handler.prototype.getAssets must self-heal a corrupt cached asset index JSON
    const { Client } = require('minecraft-launcher-core');
    const assetsHealRoot = path.join(tmpDir, 'assets-heal-mc');
    fs.mkdirSync(path.join(assetsHealRoot, 'assets', 'indexes'), { recursive: true });
    fs.writeFileSync(path.join(assetsHealRoot, 'assets', 'indexes', '1.21.11.json'), '{truncated', 'utf8');
    const mockClient = new Client();
    mockClient.options = { root: assetsHealRoot, version: { number: '1.21.11' }, overrides: { url: { resource: `${baseUrl}/res` } } };
    const mockHandler = new Handler(mockClient);
    mockHandler.version = { id: '1.21.11', assetIndex: { url: `${baseUrl}/asset-index.json` } };
    mockHandler.isLegacy = () => false;
    await mockHandler.getAssets();
    assert.equal(engine.isQuickFileNotCorrupt(path.join(assetsHealRoot, 'assets', 'indexes', '1.21.11.json')), true, 'getAssets must self-heal corrupt cached asset index JSON');
    assert.equal(fs.existsSync(path.join(assetsHealRoot, 'assets', 'objects', 'aa', 'aabbccdd11223344')), true, 'getAssets must download asset objects cleanly');

    // Existing valid jar must stay intact if an update download truncates mid-stream
    await assert.rejects(
      () => engine.downloadFile(`${baseUrl}/truncated-jar`, okJarPath),
      'Truncated download must reject'
    );
    assert.equal(engine.isQuickFileNotCorrupt(okJarPath), true, 'Atomic .part download must never corrupt existing destination JAR');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // 24b. repairLaunchCache cleans corrupt cache/jars/mods while preserving valid files and saves
  try {
    const repairRoot = path.join(tmpDir, 'repair-mc');
    const verOkDir = path.join(repairRoot, 'versions', '1.21.11');
    const verBadDir = path.join(repairRoot, 'versions', 'fabric-loader-0.20.1-1.21.11');
    const libDir = path.join(repairRoot, 'libraries', 'org', 'example');
    const modsDir = path.join(repairRoot, 'mods');
    const saveDir = path.join(repairRoot, 'saves', 'MyWorld');
    fs.mkdirSync(verOkDir, { recursive: true });
    fs.mkdirSync(verBadDir, { recursive: true });
    fs.mkdirSync(libDir, { recursive: true });
    fs.mkdirSync(modsDir, { recursive: true });
    fs.mkdirSync(saveDir, { recursive: true });

    fs.writeFileSync(path.join(verOkDir, '1.21.11.jar'), goodZipBuf);
    fs.writeFileSync(path.join(verOkDir, '1.21.11.json'), JSON.stringify({ id: '1.21.11', mainClass: 'net.minecraft.client.main.Main' }));
    fs.writeFileSync(path.join(verBadDir, 'fabric-loader-0.20.1-1.21.11.json'), '{truncated');
    fs.writeFileSync(path.join(libDir, 'valid.jar'), goodZipBuf);
    fs.writeFileSync(path.join(libDir, 'corrupt-zero.jar'), Buffer.alloc(0));
    fs.writeFileSync(path.join(libDir, 'corrupt-html.jar'), '<html>503</html>');
    fs.writeFileSync(path.join(libDir, 'leftover.jar.part.999'), 'partial');
    fs.writeFileSync(path.join(modsDir, 'good-mod.jar'), goodZipBuf);
    fs.writeFileSync(path.join(modsDir, 'broken-mod.jar'), Buffer.alloc(0));
    fs.writeFileSync(path.join(saveDir, 'level.dat'), 'precious-world');

    const rep = engine.repairLaunchCache({ gameDir: repairRoot, mcVersion: '1.21.11', loaderType: 'fabric' });
    assert.equal(rep.ok, true);
    assert.equal(rep.totalFixed, 5, 'Should clean 1 corrupt version JSON + 3 corrupt/part libs + quarantine 1 corrupt mod');
    assert.equal(fs.existsSync(path.join(verBadDir, 'fabric-loader-0.20.1-1.21.11.json')), false);
    assert.equal(fs.existsSync(path.join(libDir, 'corrupt-zero.jar')), false);
    assert.equal(fs.existsSync(path.join(libDir, 'corrupt-html.jar')), false);
    assert.equal(fs.existsSync(path.join(libDir, 'leftover.jar.part.999')), false);
    assert.equal(fs.existsSync(path.join(modsDir, 'broken-mod.jar')), false);
    assert.equal(fs.existsSync(path.join(modsDir, 'broken-mod.jar.disabled')), true);
    // Valid files & saves remain untouched
    assert.equal(fs.existsSync(path.join(verOkDir, '1.21.11.jar')), true);
    assert.equal(fs.existsSync(path.join(verOkDir, '1.21.11.json')), true);
    assert.equal(fs.existsSync(path.join(libDir, 'valid.jar')), true);
    assert.equal(fs.existsSync(path.join(modsDir, 'good-mod.jar')), true);
    assert.equal(fs.readFileSync(path.join(saveDir, 'level.dat'), 'utf8'), 'precious-world');

    // 24c. Hardened MCLC Handler.prototype.checkSum rejects corrupt/HTML jars even under fastSkipEnabled
    const fakeHtmlLib = path.join(tmpDir, 'mclc-bad.jar');
    fs.writeFileSync(fakeHtmlLib, '<!DOCTYPE html><html>error</html>');
    const badCheck = await Handler.prototype.checkSum('deadbeef', fakeHtmlLib);
    assert.equal(badCheck, false, 'checkSum must reject HTML error file masquerading as .jar');
    assert.equal(fs.existsSync(fakeHtmlLib), false, 'checkSum must remove corrupt jar so MCLC re-downloads cleanly');
    const goodCheck = await Handler.prototype.checkSum('deadbeef', path.join(libDir, 'valid.jar'));
    assert.equal(goodCheck, true, 'checkSum fast-path must accept valid PKZIP jar');

    // 24d. toggleLocalAddon handles pre-existing .disabled destination and missing files cleanly on Windows
    const togRoot = path.join(tmpDir, 'toggle-mc');
    fs.mkdirSync(path.join(togRoot, 'mods'), { recursive: true });
    fs.writeFileSync(path.join(togRoot, 'mods', 'dup.jar'), goodZipBuf);
    fs.writeFileSync(path.join(togRoot, 'mods', 'dup.jar.disabled'), goodZipBuf);
    const t1 = engine.toggleLocalAddon(togRoot, 'mods', 'dup.jar');
    assert.equal(t1.ok, true);
    assert.equal(t1.enabled, false);
    const tIdem = engine.toggleLocalAddon(togRoot, 'mods', 'dup.jar');
    assert.equal(tIdem.ok, true);
    assert.equal(tIdem.alreadyInState, true);
    const tMissing = engine.toggleLocalAddon(togRoot, 'mods', 'nonexistent.jar');
    assert.equal(tMissing.ok, false);
    assert.ok(tMissing.error, 'Missing addon toggle must return descriptive error');

    // 24e. Crash Doctor 3.0: LAUNCH_ERR, System Details exclusion, stale latest.log exclusion, NTSTATUS & low RAM
    const cdRoot = path.join(tmpDir, 'crash-doctor-3');
    fs.mkdirSync(path.join(cdRoot, 'mods'), { recursive: true });
    fs.mkdirSync(path.join(cdRoot, 'crash-reports'), { recursive: true });
    fs.mkdirSync(path.join(cdRoot, 'logs'), { recursive: true });

    const brokenZip = new AdmZip();
    brokenZip.addFile('fabric.mod.json', Buffer.from(JSON.stringify({ schemaVersion: 1, id: 'brokenmod', version: '1.0.0', depends: { minecraft: '>=1.21.11' } })));
    brokenZip.writeZip(path.join(cdRoot, 'mods', 'brokenmod-1.21.11.jar'));

    const innocentZip = new AdmZip();
    innocentZip.addFile('fabric.mod.json', Buffer.from(JSON.stringify({ schemaVersion: 1, id: 'appleskin', version: '3.0.8', depends: { minecraft: '>=1.21.11' } })));
    innocentZip.writeZip(path.join(cdRoot, 'mods', 'appleskin-fabric-mc1.21.11-3.0.8.jar'));

    // LAUNCH_ERR with network failure must NEVER report green info "không phát hiện xung đột"
    // AND must NOT be polluted by a recent crash-report from an earlier game session!
    fs.writeFileSync(
      path.join(cdRoot, 'crash-reports', 'crash-prev-session.txt'),
      '---- Minecraft Crash Report ----\njava.lang.OutOfMemoryError: Java heap space\n',
      'utf8'
    );
    const resNetLaunch = engine.analyzeMinecraftCrash({
      gameDir: cdRoot,
      mcVersion: '1.21.11',
      loaderType: 'fabric',
      exitCode: 'LAUNCH_ERR',
      launchError: 'Download failed HTTP 503: https://libraries.minecraft.net/foo.jar'
    });
    assert.equal(resNetLaunch.isLaunchError, true);
    assert.equal(resNetLaunch.hasCrash, true);
    assert.equal(resNetLaunch.exitCode, -1);
    assert.ok(resNetLaunch.causes.some((c) => c.severity === 'high' && /mạng/i.test(c.title)));
    assert.equal(
      resNetLaunch.causes.some((c) => /Tràn bộ nhớ RAM/i.test(c.title)),
      false,
      'LAUNCH_ERR must never be polluted by crash-reports from a previous JVM session'
    );
    assert.equal(
      resNetLaunch.actions.some((a) => !a.optional && a.type === 'install-mod' && a.slug === 'fabric-api'),
      false,
      'Generic Fabric API suggestion on a pure network LAUNCH_ERR must be marked optional'
    );

    // Regression: Hand-dropped mod with valid mcDepSpec >=1.21.1 and filename mc1.21.1 must NOT be falsely flagged on 1.21.11
    const compatRoot = path.join(tmpDir, 'compat-spec-mc');
    fs.mkdirSync(path.join(compatRoot, 'mods'), { recursive: true });
    const balmZip = new AdmZip();
    balmZip.addFile('fabric.mod.json', Buffer.from(JSON.stringify({ schemaVersion: 1, id: 'balm', version: '21.1.2', depends: { minecraft: '>=1.21.1' } })));
    balmZip.writeZip(path.join(compatRoot, 'mods', 'balm-fabric-mc1.21.1-21.1.2.jar'));
    const resCompatSpec = engine.analyzeMinecraftCrash({ gameDir: compatRoot, mcVersion: '1.21.11', loaderType: 'fabric', exitCode: 0 });
    assert.equal(
      resCompatSpec.actions.some((a) => a.type === 'disable-mod' && a.fileName === 'balm-fabric-mc1.21.1-21.1.2.jar'),
      false,
      'Valid non-wildcard mcDepSpec mod must never be falsely flagged incompatible by filename tag'
    );

    // Regression: launchMinecraft with broken Java (checkJava -> run:false) must NOT emit premature onClose(1)
    const badJavaRoot = path.join(tmpDir, 'bad-java-launch');
    fs.mkdirSync(path.join(badJavaRoot, 'versions', '1.21.11'), { recursive: true });
    const fakeJavaBin = path.join(tmpDir, 'broken-java.cmd');
    fs.writeFileSync(fakeJavaBin, '@echo off\r\nexit /b 1\r\n', 'utf8');
    const prematureCloses = [];
    await assert.rejects(
      () => engine.launchMinecraft({
        authMode: 'offline', username: 'TestPlayer', mcVersion: '1.21.11', loaderType: 'vanilla',
        ramGB: 2, javaPath: fakeJavaBin, gameDir: badJavaRoot,
        smartRamCoach: false, deepSmoothEngine: false, gentleSmoothMode: false, crackSkinSync: false
      }, {
        onClose: (c) => prematureCloses.push(c)
      }),
      /Không thể khởi chạy tiến trình Minecraft/
    );
    assert.deepEqual(prematureCloses, [], 'Pre-spawn checkJava failure must throw cleanly without emitting premature onClose(1)');

    // LAUNCH_ERR with corrupt JSON must propose repair-cache action
    const resCorruptLaunch = engine.analyzeMinecraftCrash({
      gameDir: cdRoot,
      mcVersion: '1.21.11',
      loaderType: 'fabric',
      exitCode: 'LAUNCH_ERR',
      launchError: 'Unexpected end of JSON input while reading version manifest'
    });
    assert.ok(resCorruptLaunch.actions.some((a) => a.type === 'repair-cache'), 'Corrupt JSON launch error must propose repair-cache');

    // Crash report with System Details listing innocent mod must NOT accuse appleskin
    fs.writeFileSync(
      path.join(cdRoot, 'crash-reports', 'crash-now.txt'),
      [
        '---- Minecraft Crash Report ----',
        'Description: Initializing game',
        "java.lang.RuntimeException: Could not execute entrypoint stage 'main' due to errors, provided by 'brokenmod'!",
        'Caused by: java.lang.IllegalStateException: Boom',
        '',
        '-- System Details --',
        'Details:',
        '\tFabric Mods:',
        '\t\tappleskin: AppleSkin 3.0.8 (appleskin-fabric-mc1.21.11-3.0.8)',
        '\t\tbrokenmod: BrokenMod 1.0.0'
      ].join('\n'),
      'utf8'
    );
    // Also plant a 2-day-old stale latest.log with OutOfMemoryError — must be ignored!
    const staleLog = path.join(cdRoot, 'logs', 'latest.log');
    fs.writeFileSync(staleLog, 'java.lang.OutOfMemoryError: Java heap space\n', 'utf8');
    const twoDaysAgo = new Date(Date.now() - 48 * 3600 * 1000);
    fs.utimesSync(staleLog, twoDaysAgo, twoDaysAgo);

    const resSysDetails = engine.analyzeMinecraftCrash({
      gameDir: cdRoot,
      mcVersion: '1.21.11',
      loaderType: 'fabric',
      ramGB: 4,
      exitCode: 4294967295
    });
    assert.ok(
      resSysDetails.actions.some((a) => a.type === 'disable-mod' && a.reason === 'crash-culprit' && a.fileName === 'brokenmod-1.21.11.jar'),
      'Must accuse brokenmod as crash-culprit'
    );
    assert.equal(
      resSysDetails.actions.some((a) => a.fileName === 'appleskin-fabric-mc1.21.11-3.0.8.jar'),
      false,
      'Must NEVER falsely accuse innocent mods listed under -- System Details --'
    );
    assert.equal(
      resSysDetails.causes.some((c) => /Tràn bộ nhớ RAM/i.test(c.title)),
      false,
      'Must NEVER blame a 2-day-old stale latest.log for today crash'
    );

    // Windows NTSTATUS 0xC0000005 (3221225477 -> -1073741819) must be classified as GPU/Native crash
    const ntRoot = path.join(tmpDir, 'ntstatus-mc');
    fs.mkdirSync(path.join(ntRoot, 'mods'), { recursive: true });
    const resNt = engine.analyzeMinecraftCrash({
      gameDir: ntRoot,
      mcVersion: '1.21.11',
      loaderType: 'fabric',
      exitCode: 3221225477
    });
    assert.equal(resNt.exitCode, -1073741819);
    assert.ok(resNt.causes.some((c) => c.severity === 'high' && c.title.includes('0xC0000005')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 24f. Wiring & resilience invariants across main.js, preload.js, renderer.js, store-features.js, horizon-glass.js, microsoft-auth.js
  const mainSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/main.js'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/preload.js'), 'utf8');
  const rendererSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/renderer.js'), 'utf8');
  const storeSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/store-features.js'), 'utf8');
  const glassSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/horizon-glass.js'), 'utf8');
  const authSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/microsoft-auth.js'), 'utf8');
  const engineSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/launcher-engine.js'), 'utf8');

  assert.equal(mainSrc.includes('mainWindow?.webContents.send('), false, 'main.js must use safe sendToRenderer() instead of unguarded mainWindow?.webContents.send');
  assert.ok(mainSrc.includes("ipcMain.handle('crash:repair-cache'"), 'main.js must register crash:repair-cache IPC');
  assert.ok(mainSrc.includes('function writeFileAtomicMain('), 'main.js must persist config atomically');
  assert.ok(mainSrc.includes('isCancelled: () => myLaunchSeq !== activeLaunchSeq'), 'mc:launch must support cancellation when force-kill is pressed');
  assert.ok(preloadSrc.includes('repairLaunchCache:'), 'preload.js must expose repairLaunchCache');
  assert.ok(rendererSrc.includes('let _loaderBuildSeq = 0;'), 'renderer.js must guard refreshLoaderBuilds against async races');
  assert.ok(rendererSrc.includes('window.__bwGlobalErrorGuardsBound'), 'renderer.js must register global error/rejection guards');
  assert.ok(rendererSrc.includes('launchError: errStr'), 'reportLaunchErrorUI must pass launchError to Crash Doctor');
  assert.ok(storeSrc.includes('let _agreementModalChain = Promise.resolve()'), 'askUserAgreement must queue concurrent dialogs sequentially');
  assert.ok(storeSrc.includes('const failedNotes = []'), 'executeAutoHealAll must track failures honestly');
  assert.ok(storeSrc.includes('shouldRunFullModSync'), 'executeAutoHealAll must not blindly run full mod sync on unrelated targeted crashes');
  assert.ok(glassSrc.includes('notchRafPending') && glassSrc.includes('arrowRafPending'), 'horizon-glass.js ResizeObservers must defer work via rAF');
  assert.ok(authSrc.includes('new AbortController()'), 'microsoft-auth.js Supabase RPC calls must enforce AbortController timeout');
  assert.ok(engineSrc.includes('gracefulStopping = true') && engineSrc.includes('25000'), 'launchMinecraft must treat normal Stopping! shutdown cleanly with 25s watchdog');
  assert.ok(engineSrc.includes('isQuickFileNotCorrupt(partPath, destPath)'), 'downloadFileOnce must pass destPath extension hint into isQuickFileNotCorrupt');
  assert.ok(engineSrc.includes('function killTrackedProcess('), 'launcher-engine must kill late-cancelled child processes locally without clobbering globals');
  assert.ok(mainSrc.includes('function downloadWithProgressOnce('), 'main.js auto-updater downloadWithProgress must retry transient errors');
  assert.ok(rendererSrc.includes('state._uiLaunchSeq') && rendererSrc.includes('state._launchConfirmOpen'), 'renderer.js must guard cancel-relaunch race and double-click confirm dialog');
  assert.ok(storeSrc.includes('const checkedNotes = []') && storeSrc.includes('completedFixKeys'), 'store-features.js must distinguish no-op checks from real fixes and avoid redundant retries');
});

test('25. v42.9.4 PRO Abortable Mid-Download Cancel, Forge/NeoForge Mock HTTP Loader Pipeline, Crash Doctor State & IPC Guards', async () => {
  const http = require('node:http');
  const AdmZip = require('adm-zip');
  const { Client } = require('minecraft-launcher-core');
  const Handler = require('minecraft-launcher-core/components/handler');
  const engine = require('../src/launcher-engine');

  const goodZip = new AdmZip();
  goodZip.addFile('META-INF/MANIFEST.MF', Buffer.from('Manifest-Version: 1.0\n', 'utf8'));
  const goodZipBuf = goodZip.toBuffer();

  // Build >22KB valid ZIP for downloadFirstAvailable size threshold test
  const bigInstallerZip = new AdmZip();
  bigInstallerZip.addFile('META-INF/MANIFEST.MF', Buffer.from('Manifest-Version: 1.0\n', 'utf8'));
  bigInstallerZip.addFile('payload.bin', crypto.randomBytes(24 * 1024));
  const bigInstallerBuf = bigInstallerZip.toBuffer();

  let slowJarSocketClosed = false;
  let slowClientReqStarted = null;
  let slowClientSocketClosed = false;
  let forgeRetryCount = 0;
  let poolRequests = 0;
  const openServerSockets = new Set();

  const server = http.createServer((req, res) => {
    if (req.url === '/slow-jar') {
      res.writeHead(200, { 'Content-Type': 'application/java-archive', 'Content-Length': '5000000' });
      res.write(goodZipBuf.subarray(0, 16));
      req.on('close', () => { slowJarSocketClosed = true; });
      res.on('close', () => { slowJarSocketClosed = true; });
      return;
    }
    if (req.url === '/slow-json') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '50000' });
      res.write('{"partial":');
      return;
    }
    if (req.url === '/slow-client.jar') {
      res.writeHead(200, { 'Content-Type': 'application/java-archive', 'Content-Length': '5000000' });
      res.write(goodZipBuf.subarray(0, 16));
      req.on('close', () => { slowClientSocketClosed = true; });
      res.on('close', () => { slowClientSocketClosed = true; });
      if (typeof slowClientReqStarted === 'function') {
        const fn = slowClientReqStarted;
        slowClientReqStarted = null;
        setTimeout(fn, 15);
      }
      return;
    }
    if (req.url === '/good-jar') {
      res.writeHead(200, { 'Content-Type': 'application/java-archive', 'Content-Length': String(goodZipBuf.length) });
      return res.end(goodZipBuf);
    }
    if (req.url === '/html-asset') {
      const html = Buffer.from('<!DOCTYPE html><html><body>Cloudflare 502</body></html>', 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Length': String(html.length) });
      return res.end(html);
    }
    if (req.url === '/installer-404.jar') {
      res.writeHead(404);
      return res.end('Not found');
    }
    if (req.url === '/installer-ok.jar') {
      res.writeHead(200, { 'Content-Type': 'application/java-archive', 'Content-Length': String(bigInstallerBuf.length) });
      return res.end(bigInstallerBuf);
    }
    if (req.url.startsWith('/pool-item/')) {
      poolRequests++;
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '50000' });
      res.write('chunk');
      return;
    }
    if (req.url.startsWith('/fw/') || req.url.startsWith('/maven/')) {
      if (req.url.includes('bus-8.0.1.jar')) {
        forgeRetryCount++;
        if (forgeRetryCount === 1) {
          res.writeHead(503, { 'Content-Type': 'text/plain' });
          return res.end('Transient Maven 503');
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/java-archive', 'Content-Length': String(goodZipBuf.length) });
      return res.end(goodZipBuf);
    }
    res.writeHead(404);
    res.end('Not found');
  });
  server.on('connection', (sock) => {
    openServerSockets.add(sock);
    sock.on('close', () => openServerSockets.delete(sock));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-v4294-'));

  try {
    // 25a-1. Mid-download AbortController aborts downloadFile promptly, closes socket, and leaves zero .part files
    const abortJarDest = path.join(tmpDir, 'aborted-midstream.jar');
    const dlCtrl = new AbortController();
    const t0 = performance.now();
    const dlPromise = engine.downloadFile(`${baseUrl}/slow-jar`, abortJarDest, { signal: dlCtrl.signal });
    setTimeout(() => dlCtrl.abort(), 50);
    await assert.rejects(
      () => dlPromise,
      (err) => err && (err.code === 'LAUNCH_CANCELLED' || err.name === 'AbortError'),
      'Aborted downloadFile must reject with LAUNCH_CANCELLED / AbortError'
    );
    const abortElapsed = performance.now() - t0;
    assert.ok(abortElapsed < 1500, `downloadFile abort must finish promptly (<1500ms), took ${abortElapsed.toFixed(0)}ms`);
    assert.equal(fs.existsSync(abortJarDest), false, 'Aborted download must never write destination file');
    assert.equal(
      fs.readdirSync(tmpDir).some((f) => f.includes('.part.')),
      false,
      'Aborted download must clean up .part temp files'
    );
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(slowJarSocketClosed, true, 'Aborting downloadFile must actively destroy the HTTP socket');

    // 25a-2. fetchJson aborts promptly on AbortSignal
    const jsonCtrl = new AbortController();
    const tJson0 = performance.now();
    const jsonPromise = engine.fetchJson(`${baseUrl}/slow-json`, { signal: jsonCtrl.signal });
    setTimeout(() => jsonCtrl.abort(), 40);
    await assert.rejects(
      () => jsonPromise,
      (err) => err && (err.code === 'LAUNCH_CANCELLED' || err.name === 'AbortError'),
      'Aborted fetchJson must reject with LAUNCH_CANCELLED / AbortError'
    );
    assert.ok((performance.now() - tJson0) < 1500, 'fetchJson abort must settle promptly');

    // 25a-3. runPool stops scheduling queued items immediately when aborted
    const poolCtrl = new AbortController();
    const poolItems = Array.from({ length: 16 }, (_, i) => i);
    const poolPromise = engine.runPool(poolItems, 2, async (i) => {
      const p = path.join(tmpDir, `pool-${i}.bin`);
      if (i === 0) setTimeout(() => poolCtrl.abort(), 45);
      await engine.downloadFile(`${baseUrl}/pool-item/${i}`, p, { signal: poolCtrl.signal });
    }, { signal: poolCtrl.signal });
    await assert.rejects(
      () => poolPromise,
      (err) => err && (err.code === 'LAUNCH_CANCELLED' || err.name === 'AbortError'),
      'runPool must reject immediately when signal aborts'
    );
    assert.ok(poolRequests <= 4, `Aborted runPool must not schedule remaining queued items (saw ${poolRequests} requests)`);

    // 25a-4. Full launchMinecraft mid-download cancel via forceKillMinecraft aborts MCLC getJar immediately & allows immediate relaunch
    const cancelMcRoot = path.join(tmpDir, 'cancel-launch-mc');
    const cancelVerDir = path.join(cancelMcRoot, 'versions', '1.21.11');
    fs.mkdirSync(cancelVerDir, { recursive: true });
    fs.writeFileSync(
      path.join(cancelVerDir, '1.21.11.json'),
      JSON.stringify({
        id: '1.21.11',
        type: 'release',
        mainClass: 'net.minecraft.client.main.Main',
        javaVersion: { majorVersion: 21 },
        downloads: { client: { url: `${baseUrl}/slow-client.jar`, size: 5000000 } },
        assetIndex: { id: '1.21.11', url: `${baseUrl}/slow-json` },
        libraries: [],
        arguments: { game: [], jvm: [] }
      }, null, 2),
      'utf8'
    );
    const jreHome = path.join(cancelMcRoot, 'runtimes', 'jre-21', 'jdk-21.0.12-jre');
    const jreBinDir = path.join(jreHome, 'bin');
    fs.mkdirSync(jreBinDir, { recursive: true });
    fs.writeFileSync(path.join(jreHome, 'release'), 'JAVA_VERSION="21.0.12"\n', 'utf8');
    const mockJavaBin = path.join(jreBinDir, process.platform === 'win32' ? 'javaw.exe' : 'java');
    fs.writeFileSync(mockJavaBin, 'mock-java-bin', 'utf8');

    let userCancelled = false;
    let cancelStartTs = 0;
    slowClientReqStarted = () => {
      cancelStartTs = performance.now();
      userCancelled = true;
      engine.forceKillMinecraft({ onlyTracked: true, markManual: true });
    };
    const savedCheckJava = Handler.prototype.checkJava;
    Handler.prototype.checkJava = async () => ({ run: true });
    try {
      await assert.rejects(
        () => engine.launchMinecraft({
          authMode: 'offline',
          username: 'CancelTester',
          mcVersion: '1.21.11',
          loaderType: 'vanilla',
          ramGB: 2,
          javaPath: mockJavaBin,
          gameDir: cancelMcRoot,
          smartRamCoach: false,
          deepSmoothEngine: false,
          gentleSmoothMode: false,
          crackSkinSync: false
        }, {
          isCancelled: () => userCancelled
        }),
        (err) => err && err.code === 'LAUNCH_CANCELLED',
        'forceKillMinecraft during active MCLC client.jar download must immediately abort launchMinecraft with LAUNCH_CANCELLED'
      );
    } finally {
      Handler.prototype.checkJava = savedCheckJava;
    }
    const cancelDelta = cancelStartTs ? (performance.now() - cancelStartTs) : 0;
    assert.ok(cancelDelta < 1500, `Cancel-during-download must unwind promptly (<1500ms), took ${cancelDelta.toFixed(0)}ms`);
    assert.equal(fs.existsSync(path.join(cancelVerDir, '1.21.11.jar')), false, 'Cancelled MCLC getJar must not commit partial client.jar');
    assert.equal(
      fs.readdirSync(cancelVerDir).some((f) => f.includes('.part.')),
      false,
      'Cancelled MCLC getJar must leave zero .part files'
    );
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(slowClientSocketClosed, true, 'forceKillMinecraft must destroy active MCLC download socket');

    // Immediate post-cancel download (simulating immediate Relaunch) must succeed cleanly with zero stale abort state
    const relaunchJar = path.join(tmpDir, 'relaunch-ok.jar');
    await engine.downloadFile(`${baseUrl}/good-jar`, relaunchJar);
    assert.equal(engine.isQuickFileNotCorrupt(relaunchJar), true, 'Fresh download immediately after Cancel must succeed cleanly');

    // 25a-5. Late-spawn cancel right as launcher.launch returns a live child process must kill it (zero orphan JVM leak!)
    const { spawn } = require('node:child_process');
    const origClientLaunch = Client.prototype.launch;
    let lateSpawnedPid = 0;
    let lateCancelled = false;
    Client.prototype.launch = async function () {
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
        windowsHide: true,
        detached: true,
        stdio: 'ignore'
      });
      lateSpawnedPid = child.pid;
      lateCancelled = true;
      engine.forceKillMinecraft({ onlyTracked: true, markManual: true });
      return child;
    };
    try {
      await assert.rejects(
        () => engine.launchMinecraft({
          authMode: 'offline',
          username: 'LateCancelTester',
          mcVersion: '1.21.11',
          loaderType: 'vanilla',
          ramGB: 2,
          javaPath: mockJavaBin,
          gameDir: cancelMcRoot,
          smartRamCoach: false,
          deepSmoothEngine: false,
          gentleSmoothMode: false,
          crackSkinSync: false
        }, {
          isCancelled: () => lateCancelled
        }),
        (err) => err && err.code === 'LAUNCH_CANCELLED',
        'Late-spawn cancel must reject with LAUNCH_CANCELLED'
      );
    } finally {
      Client.prototype.launch = origClientLaunch;
    }
    await new Promise((r) => setTimeout(r, 150));
    let lateStillAlive = false;
    try {
      if (lateSpawnedPid > 0) {
        process.kill(lateSpawnedPid, 0);
        lateStillAlive = true;
      }
    } catch (_) {}
    if (lateStillAlive) {
      try { process.kill(lateSpawnedPid, 'SIGKILL'); } catch (_) {}
    }
    assert.equal(lateStillAlive, false, 'Late-spawned process must be terminated on Cancel with zero orphan leak');

    // 25a-6. extractArchiveOffThread must honor AbortSignal (aborted signal rejects cleanly & extracts 0 files)
    const abortZipPath = path.join(tmpDir, 'abort-extract.zip');
    fs.writeFileSync(abortZipPath, bigInstallerBuf);
    const abortExtractOut = path.join(tmpDir, 'abort-extract-out');
    const extractCtrl = new AbortController();
    extractCtrl.abort();
    await assert.rejects(
      () => engine.extractArchiveOffThread(abortZipPath, abortExtractOut, { signal: extractCtrl.signal }),
      (err) => err && (err.code === 'LAUNCH_CANCELLED' || err.name === 'AbortError'),
      'extractArchiveOffThread must reject immediately when signal is aborted'
    );
    assert.equal(fs.existsSync(path.join(abortExtractOut, 'payload.bin')), false, 'Aborted extraction must not unpack files');

    // 25a-7. Extensionless asset downloads must also reject HTTP 200 HTML error pages before atomic commit
    const htmlAssetDest = path.join(tmpDir, 'aabbccdd11223344');
    await assert.rejects(
      () => engine.downloadFile(`${baseUrl}/html-asset`, htmlAssetDest),
      /integrity/i,
      'downloadFile must reject HTML error page saved to extensionless asset object'
    );
    assert.equal(fs.existsSync(htmlAssetDest), false, 'HTML error page must never be committed to extensionless asset path');

    // 25a-8. downloadVerified must abort mid-stream promptly and leave zero .part files
    const dvCtrl = new AbortController();
    const dvDest = path.join(tmpDir, 'dv-aborted.bin');
    const tDv0 = performance.now();
    const dvPromise = engine.downloadVerified([`${baseUrl}/slow-jar`], dvDest, {}, 1, { signal: dvCtrl.signal });
    setTimeout(() => dvCtrl.abort(), 60);
    await assert.rejects(
      () => dvPromise,
      (err) => err && (err.code === 'LAUNCH_CANCELLED' || err.name === 'AbortError'),
      'downloadVerified must reject promptly on AbortSignal'
    );
    assert.ok((performance.now() - tDv0) < 2000, 'downloadVerified abort must finish promptly');
    assert.equal(fs.existsSync(dvDest), false, 'Aborted downloadVerified must not commit destination file');
    assert.equal(
      fs.readdirSync(tmpDir).some((f) => f.startsWith('dv-aborted.bin.part')),
      false,
      'Aborted downloadVerified must clean up unique .part file'
    );

    // 25b. Forge & NeoForge mock HTTP download + getForgedWrapped + downloadToDirectory + installLegacyForgeFromInstaller
    const installerDest = path.join(tmpDir, 'dl-first-installer.jar');
    const chosenUrl = await engine.downloadFirstAvailable(
      [`${baseUrl}/installer-404.jar`, `${baseUrl}/installer-ok.jar`],
      installerDest
    );
    assert.equal(chosenUrl, `${baseUrl}/installer-ok.jar`, 'downloadFirstAvailable must fall back past 404 to valid installer');
    assert.equal(engine.isQuickFileNotCorrupt(installerDest), true);

    // NeoForge / Modern Forge wrapped installer + getClasses / downloadToDirectory against local mock HTTP
    const neoRoot = path.join(tmpDir, 'neoforge-mc');
    const neoInstallerPath = path.join(neoRoot, 'forge-installers', 'neoforge-21.1.99-installer.jar');
    fs.mkdirSync(path.dirname(neoInstallerPath), { recursive: true });
    const neoZip = new AdmZip();
    neoZip.addFile('version.json', Buffer.from(JSON.stringify({
      id: 'neoforge-21.1.99',
      inheritsFrom: '1.21.1',
      mainClass: 'cpw.mods.bootstraplauncher.BootstrapLauncher',
      libraries: [
        {
          name: 'net.neoforged:neoforge:21.1.99',
          downloads: {
            artifact: {
              path: 'net/neoforged/neoforge/21.1.99/neoforge-21.1.99.jar',
              url: `${baseUrl}/maven/net/neoforged/neoforge/21.1.99/neoforge-21.1.99.jar`,
              sha1: 'deadbeef'
            }
          }
        },
        {
          name: 'net.neoforged:bus:8.0.1',
          url: `${baseUrl}/maven/`
        },
        {
          name: 'net.neoforged:generated-client:21.1.99',
          downloads: {
            artifact: {
              path: 'net/neoforged/generated-client/21.1.99/generated-client-21.1.99.jar',
              url: '',
              sha1: '00000000'
            }
          }
        }
      ]
    }), 'utf8'));
    neoZip.addFile('install_profile.json', Buffer.from(JSON.stringify({
      libraries: [
        {
          name: 'net.neoforged:installertools:2.1.2',
          downloads: {
            artifact: {
              path: 'net/neoforged/installertools/2.1.2/installertools-2.1.2.jar',
              url: `${baseUrl}/maven/net/neoforged/installertools/2.1.2/installertools-2.1.2.jar`,
              sha1: 'cafebabe'
            }
          }
        }
      ]
    }), 'utf8'));
    neoZip.writeZip(neoInstallerPath);

    // Plant a corrupt HTML jar at neoforge-21.1.99.jar to prove self-healing & plant valid local-only generated jar to prove preservation
    const corruptNeoLib = path.join(neoRoot, 'libraries', 'net', 'neoforged', 'neoforge', '21.1.99', 'neoforge-21.1.99.jar');
    fs.mkdirSync(path.dirname(corruptNeoLib), { recursive: true });
    fs.writeFileSync(corruptNeoLib, '<!DOCTYPE html><html><body>503 Maven Down</body></html>', 'utf8');

    const localOnlyLib = path.join(neoRoot, 'libraries', 'net', 'neoforged', 'generated-client', '21.1.99', 'generated-client-21.1.99.jar');
    fs.mkdirSync(path.dirname(localOnlyLib), { recursive: true });
    fs.writeFileSync(localOnlyLib, goodZipBuf);

    // prepareCustomLoaderJson must reuse valid cached NeoForge installer without hitting remote Maven
    const neoPrep = await engine.prepareCustomLoaderJson(neoRoot, '1.21.1', 'neoforge', '21.1.99');
    assert.deepEqual(neoPrep, { type: 'forgeJar', installerJar: neoInstallerPath });

    const neoClient = new Client();
    neoClient.options = {
      root: neoRoot,
      forge: neoInstallerPath,
      mcPath: path.join(neoRoot, 'versions', '1.21.1', '1.21.1.jar'),
      version: { number: '1.21.1' },
      overrides: {
        url: { mavenForge: `${baseUrl}/maven/`, defaultRepoForge: `${baseUrl}/maven/`, fallbackMaven: `${baseUrl}/maven/` },
        fw: { baseUrl: `${baseUrl}/fw/`, version: '1.6.0', sh1: 'deadbeef', size: goodZipBuf.length }
      }
    };
    const neoHandler = new Handler(neoClient);
    neoHandler.version = {
      id: '1.21.1',
      libraries: [
        {
          name: 'com.mojang:logging:1.2.7',
          downloads: {
            artifact: {
              path: 'com/mojang/logging/1.2.7/logging-1.2.7.jar',
              url: `${baseUrl}/maven/com/mojang/logging/1.2.7/logging-1.2.7.jar`,
              sha1: '11223344'
            }
          }
        }
      ]
    };
    const modifyJson = await neoHandler.getForgedWrapped();
    assert.ok(modifyJson && modifyJson.mainClass === 'io.github.zekerzhayard.forgewrapper.installer.Main', 'getForgedWrapped must produce ForgeWrapper modifyJson');
    assert.ok(Array.isArray(modifyJson.mavenFiles) && modifyJson.mavenFiles.length >= 1, 'getForgedWrapped must collect installer mavenFiles');

    const resolvedClassLibs = await neoHandler.getClasses(modifyJson);
    assert.ok(resolvedClassLibs.length >= 4, `Expected >= 4 Forge/NeoForge/Vanilla classpath libs, got ${resolvedClassLibs.length}`);
    assert.equal(forgeRetryCount, 2, 'downloadToDirectory must retry transient 503 on NeoForge Maven library');
    assert.equal(engine.isQuickFileNotCorrupt(corruptNeoLib), true, 'downloadToDirectory must self-heal corrupt HTML cached NeoForge jar');
    assert.equal(engine.isQuickFileNotCorrupt(localOnlyLib), true, 'downloadToDirectory must preserve local-only generated Forge jar');
    assert.equal(
      engine.isQuickFileNotCorrupt(path.join(neoRoot, 'libraries', 'net', 'neoforged', 'installertools', '2.1.2', 'installertools-2.1.2.jar')),
      true,
      'getClasses must download installer mavenFiles cleanly'
    );
    assert.equal(
      engine.isQuickFileNotCorrupt(path.join(neoRoot, 'libraries', 'io', 'github', 'zekerzhayard', 'ForgeWrapper', '1.6.0', 'ForgeWrapper-1.6.0.jar')),
      true,
      'getClasses must download ForgeWrapper jar cleanly'
    );

    // Legacy Forge 1.12.2 installer extraction & Maven URL normalization
    const legacyForgeRoot = path.join(tmpDir, 'legacy-forge-mc');
    const legacyInstallerJar = path.join(legacyForgeRoot, 'forge-installers', 'forge-1.12.2-14.23.5.2847-installer.jar');
    fs.mkdirSync(path.dirname(legacyInstallerJar), { recursive: true });
    const legZip = new AdmZip();
    legZip.addFile('forge-universal.jar', goodZipBuf);
    legZip.addFile('install_profile.json', Buffer.from(JSON.stringify({
      install: {
        path: 'net.minecraftforge:forge:1.12.2-14.23.5.2847',
        filePath: 'forge-universal.jar'
      },
      versionInfo: {
        id: '1.12.2-forge1.12.2-14.23.5.2847',
        inheritsFrom: '1.12.2',
        mainClass: 'net.minecraft.launchwrapper.Launch',
        libraries: [
          { name: 'net.minecraftforge:forge:1.12.2-14.23.5.2847' },
          { name: 'org.ow2.asm:asm-all:5.2', url: 'http://files.minecraftforge.net/maven/' }
        ]
      }
    }), 'utf8'));
    legZip.writeZip(legacyInstallerJar);
    const legacyCustomId = engine.installLegacyForgeFromInstaller(legacyForgeRoot, legacyInstallerJar);
    assert.equal(legacyCustomId, '1.12.2-forge1.12.2-14.23.5.2847');
    const legacyJson = JSON.parse(fs.readFileSync(path.join(legacyForgeRoot, 'versions', legacyCustomId, `${legacyCustomId}.json`), 'utf8'));
    assert.equal(legacyJson.libraries[1].url, 'https://maven.minecraftforge.net/', 'Legacy Forge Maven URL must be upgraded to https://maven.minecraftforge.net/');
  } finally {
    for (const sock of openServerSockets) {
      try { sock.destroy(); } catch (_) {}
    }
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 25c. Round 2 Crash Doctor state tracking, IPC guards, userData icon cache & v42.9.4 PRO release invariants
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const pkgLock = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package-lock.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ota-manifest.json'), 'utf8'));
  const mainSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/main.js'), 'utf8');
  const engineSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/launcher-engine.js'), 'utf8');
  const rendererSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/renderer.js'), 'utf8');
  const storeSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/store-features.js'), 'utf8');
  const html = fs.readFileSync(path.join(REPO_ROOT, 'src/ui/index.html'), 'utf8');
  const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
  const docsHtml = fs.readFileSync(path.join(REPO_ROOT, 'docs/index.html'), 'utf8');

  assert.equal(pkgLock.version, pkg.version, 'package-lock.json must match package.json version');
  assert.equal(pkgLock.packages?.['']?.version, pkg.version, 'package-lock.json root package must match package.json version');
  assert.equal(manifest.version, pkg.version, 'ota-manifest.json must match package.json version');
  assert.equal(pkg.build?.asar, false, 'package.json must preserve asar: false');
  assert.equal(pkg.overrides?.tar, '^8.1.2', 'package.json must preserve overrides.tar ^8.1.2');
  assert.ok(html.includes('v42.9.4 PRO'), 'src/ui/index.html must include v42.9.4 PRO changelog');
  assert.ok(html.includes(`[BlockWay Launcher v${pkg.version} PRO]`), 'src/ui/index.html console output must match current version');
  assert.ok(rendererSrc.includes(`res?.currentVersion || '${pkg.version}'`), 'src/ui/renderer.js fallback must match current version');
  assert.ok(mainSrc.includes(`BlockWay-Launcher/${pkg.version}`) && mainSrc.includes(`BlockWay-Updater/${pkg.version}`), 'src/main.js User-Agents must match current version');
  assert.ok(engineSrc.includes(`BlockWay-Launcher/${pkg.version}`), 'src/launcher-engine.js User-Agents must match current version');
  assert.equal(/BlockWay-Launcher\/(40\.0|41\.6)\b/.test(engineSrc), false, 'src/launcher-engine.js must not retain stale 40.0/41.6 User-Agent strings');
  assert.ok(readme.includes(`BlockWay Launcher v${pkg.version} PRO`) && readme.includes('## ✨ Điểm mới trong `v42.9.4 PRO`'), 'README.md must match current version & document v42.9.4 PRO');
  assert.ok(docsHtml.includes(`BlockWay Launcher v${pkg.version} PRO`), 'docs/index.html must reflect current version');

  // Crash Doctor individual vs 1-Click deduplication, busy lock & honest checkedOnlyNoOp status
  assert.ok(storeSrc.includes('const priorAppliedFixNotes = [];'), 'Crash Doctor must track priorAppliedFixNotes across retries & individual fixes');
  assert.ok(storeSrc.includes('recordCompletedFix(fixKey,'), 'Individual crash fix handlers must record completed actions in completedFixKeys');
  assert.ok(storeSrc.includes('pushDoctorBusy()') && storeSrc.includes('popDoctorBusy()'), 'Crash Doctor must serialize individual & 1-Click clicks via busy lock');
  assert.equal(
    /if\s*\(checkedOnlyNoOp\)\s*\{[\s\S]{0,600}setDoctorStatus\([^;]*,\s*true\)/.test(storeSrc),
    false,
    'checkedOnlyNoOp must never pass isErr=true to setDoctorStatus'
  );

  // Guarded background IPC calls across renderer.js & store-features.js
  assert.ok(/try\s*\{\s*Promise\.resolve\(window\.aetherAPI\?\.setUiScale\?\.\(s\)\)\.catch/.test(rendererSrc), 'ui:set-scale must be safely guarded');
  assert.ok(/try\s*\{\s*Promise\.resolve\(window\.aetherAPI\?\.saveConfig\?\.\(/.test(rendererSrc), 'saveConfig must be safely guarded');
  assert.ok(/try\s*\{\s*uuid = await window\.aetherAPI\?\.getCrackUuid\?\.\(/.test(rendererSrc), 'getCrackUuid must be wrapped in try/catch');
  assert.ok(/try\s*\{\s*res = await window\.aetherAPI\?\.fetchSkinBase64\?\.\(clean\)/.test(rendererSrc), 'skin:fetch-base64 must be wrapped in try/catch');
  assert.ok(/try\s*\{\s*res = await window\.aetherAPI\?\.getInstalledVersions\?\.\(state\.gameDir\)/.test(rendererSrc), 'mc:installed-versions must be wrapped in try/catch');
  assert.ok(/try\s*\{\s*res = await window\.aetherAPI\?\.listWorldBackups\?\.\(state\.gameDir\)/.test(storeSrc), 'worlds:backups-list must be wrapped in try/catch');
  assert.ok(/try\s*\{\s*res = await window\.aetherAPI\.inspectLocalServer/.test(storeSrc), 'localServer:inspect must be wrapped in try/catch');

  // main.js forceKillMinecraft guard, AbortController propagation & userData .ico cache
  assert.ok(mainSrc.includes("if (typeof forceKillMinecraft === 'function')"), 'mc:force-kill must guard lazy-loaded forceKillMinecraft');
  assert.ok(mainSrc.includes('signal: launchAbortController.signal'), 'mc:launch must propagate per-launch AbortSignal');
  assert.equal(
    mainSrc.includes("path.join(uiDir, 'app-icon-blockway-v322.ico')") || mainSrc.includes("path.join(__dirname, 'ui', 'app-icon-blockway-v322.ico')"),
    false,
    'src/main.js must write cached .ico into app.getPath(userData), never inside src/ui/'
  );
  assert.ok(mainSrc.includes("path.join(userDataDir, 'app-icon-blockway-v322.ico')"), 'Cached .ico must reside in app.getPath(userData)');
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'src', 'ui', 'app-icon-blockway-v322.ico')), false, 'No untracked .ico file may exist in src/ui/');
});

test('26. v42.9.5 PRO Lightweight Assets, Lazy Tab Hydration, Single-Pass Modal Blur & OTA Slimming', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ota-manifest.json'), 'utf8'));
  const mainSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'main.js'), 'utf8');
  const glassCss = fs.readFileSync(path.join(REPO_ROOT, 'src', 'ui', 'horizon-glass.css'), 'utf8');
  const html = fs.readFileSync(path.join(REPO_ROOT, 'src', 'ui', 'index.html'), 'utf8');
  const rendererSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'ui', 'renderer.js'), 'utf8');
  const storeSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'ui', 'store-features.js'), 'utf8');

  assert.equal(pkg.version, '42.9.5', 'package.json must be bumped to 42.9.5');
  assert.equal(manifest.version, '42.9.5', 'ota-manifest.json must be bumped to 42.9.5');

  // 26a. Compressed UI assets and zero stale image references in src/
  const heroWebpPath = path.join(REPO_ROOT, 'src', 'ui', 'app-banner-hero.webp');
  const heroPngPath = path.join(REPO_ROOT, 'src', 'ui', 'app-banner-hero.png');
  assert.equal(fs.existsSync(heroWebpPath), true, 'app-banner-hero.webp must exist');
  assert.equal(fs.existsSync(heroPngPath), false, 'app-banner-hero.png must be deleted');
  assert.ok(fs.statSync(heroWebpPath).size < 200 * 1024, 'app-banner-hero.webp must be < 200 KB');

  const logoPath = path.join(REPO_ROOT, 'src', 'ui', 'app-logo.png');
  assert.equal(fs.existsSync(logoPath), true, 'app-logo.png must exist');
  assert.ok(fs.statSync(logoPath).size < 200 * 1024, 'app-logo.png must be < 200 KB');

  const wrDir = path.join(REPO_ROOT, 'src', 'ui', 'worlds-real');
  const wrFiles = fs.readdirSync(wrDir);
  const wrJpgs = wrFiles.filter((f) => /\.jpg$/i.test(f));
  const wrWebps = wrFiles.filter((f) => /\.webp$/i.test(f));
  assert.equal(wrJpgs.length, 0, 'worlds-real/ must contain 0 .jpg files');
  assert.equal(wrWebps.length, 8, 'worlds-real/ must contain 8 .webp files');
  const wrTotalBytes = wrWebps.reduce((s, f) => s + fs.statSync(path.join(wrDir, f)).size, 0);
  assert.ok(wrTotalBytes < 750 * 1024, `worlds-real/*.webp total (${wrTotalBytes}) must be < 750 KB`);

  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'src', 'ui', 'app-banner.png')), false, 'app-banner.png must be moved out of src/ui/');
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'docs', 'app-banner.png')), true, 'docs/app-banner.png must exist for README.md');
  assert.equal(Boolean(manifest.files['src/ui/app-banner.png']), false, 'ota-manifest.json must omit README app-banner.png');
  assert.equal(mainSrc.includes('src/ui/app-banner.png'), false, 'src/main.js must not include README app-banner.png in OTA lists');

  const srcTextFiles = [];
  (function collect(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) collect(full);
      else if (/\.(js|html|css|json)$/i.test(ent.name)) srcTextFiles.push(full);
    }
  })(path.join(REPO_ROOT, 'src'));
  for (const fp of srcTextFiles) {
    const content = fs.readFileSync(fp, 'utf8');
    assert.equal(
      /app-banner-hero\.png|worlds-real\/[^'")\s]+\.jpg/i.test(content),
      false,
      `Leftover stale image reference in ${path.relative(REPO_ROOT, fp)}`
    );
  }

  // 26b. Deferred startup hydration & reduced hardware polling
  assert.equal(/setTimeout\([^)]*refreshHorizonRustModStudio/.test(storeSrc), false, 'Eager refreshHorizonRustModStudio startup timer must be removed');
  assert.equal(/setTimeout\([^)]*refreshSmartRamCoachUI/.test(storeSrc), false, 'Eager refreshSmartRamCoachUI startup timer must be removed');
  assert.equal(/setTimeout\([^)]*refreshPvpModeUI/.test(storeSrc), false, 'Eager refreshPvpModeUI startup timer must be removed');
  assert.equal(/setTimeout\([^)]*refreshLocalServerStudioModalUI/.test(storeSrc), false, 'Eager refreshLocalServerStudioModalUI startup timer must be removed');
  assert.ok(rendererSrc.includes('state._rustStudioHydrated') && rendererSrc.includes('refreshLocalServerStudioModalUI'), 'renderer.js switchMainTab must lazily hydrate Rust Studio & Local Server Studio');

  const sysIntervalMatch = rendererSrc.match(/setInterval\(async \(\) => \{[\s\S]*?getSystemInfo\(\)[\s\S]*?\},\s*(\d+)\)/);
  assert.ok(sysIntervalMatch && Number(sysIntervalMatch[1]) === 30000, 'getSystemInfo polling interval must be 30000ms');

  // 26c. Single-pass modal blur, list card containment & async image decoding
  assert.ok(
    /\.modal-backdrop\s*\{[^}]*backdrop-filter:\s*none\s*!important/s.test(glassCss),
    '.modal-backdrop must disable double blur via backdrop-filter: none !important'
  );
  assert.ok(glassCss.includes('contain: layout style;'), 'horizon-glass.css must declare contain: layout style for list cards');
  const imgTags = html.match(/<img\b[^>]*>/gi) || [];
  assert.ok(imgTags.length >= 20);
  for (const tag of imgTags) {
    assert.ok(/\bdecoding="async"/i.test(tag), `<img> must include decoding="async": ${tag}`);
  }

  // 26d. Pure LF line endings on all modified text files
  for (const rel of [
    'package.json', 'package-lock.json', 'ota-manifest.json', 'README.md', 'docs/index.html',
    'src/main.js', 'src/launcher-engine.js', 'src/world-creator.js',
    'src/ui/index.html', 'src/ui/layout-v33.css', 'src/ui/horizon-glass.css',
    'src/ui/renderer.js', 'src/ui/store-features.js', 'test/smoke.test.js'
  ]) {
    const raw = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.equal(raw.includes('\r\n'), false, `${rel} must use pure LF line endings`);
  }
});



