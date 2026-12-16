function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
if (typeof window !== 'undefined' && typeof window.escapeHtml !== 'function') {
  window.escapeHtml = escapeHtml;
}
if (typeof window !== 'undefined' && !window.__bwGlobalErrorGuardsBound) {
  window.__bwGlobalErrorGuardsBound = true;
  window.addEventListener('error', (ev) => {
    const msg = String(ev?.message || ev?.error?.message || '');
    if (/ResizeObserver loop/i.test(msg)) {
      ev.preventDefault?.();
      return;
    }
    if (msg && typeof appendLog === 'function') {
      appendLog(`[UI Error] ${msg}`, 'error');
    }
  });
  window.addEventListener('unhandledrejection', (ev) => {
    const msg = String(ev?.reason?.message || ev?.reason || '');
    if (/ResizeObserver loop/i.test(msg)) {
      ev.preventDefault?.();
      return;
    }
    if (msg && typeof appendLog === 'function') {
      appendLog(`[UI Async Error] ${msg}`, 'error');
    }
  });
}
function sanitizeCssBgUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return 'app-banner-hero.webp';
  if (/^(data:image\/|file:\/\/|https:\/\/)/i.test(s) || /^[A-Za-z0-9._/-]+$/.test(s)) {
    return s.replace(/["'()\\\r\n]/g, (ch) => `%${ch.charCodeAt(0).toString(16).padStart(2, '0')}`);
  }
  return 'app-banner-hero.webp';
}

function setBtnControlLabel(el, text) {
  if (!el) return;
  const lbl = el.querySelector('.bw-btn-lbl');
  if (lbl) lbl.textContent = text;
  else el.textContent = text;
}

const DEFAULT_FEATURED_SERVERS = [
  // 🇻🇳 MÁY CHỦ VIỆT NAM NỔI BẬT (OFFLINE / LOCAL & MICROSOFT)
  { name: 'KingMC Network (Việt Nam • BoxPvP / Skyblock)', ip: 'play.kingmc.vn', cat: 'vn' },
  { name: 'LuckyVN Network (Việt Nam • Sinh Tồn / Skyblock)', ip: 'mc.luckyvn.com', cat: 'vn' },
  { name: 'GrassMine VN (Việt Nam • Towny / Sinh Tồn)', ip: 'grassmine.vn', cat: 'vn' },
  { name: 'MineFC Việt Nam (Cụm Server Lâu Đời)', ip: 'minefc.com', cat: 'vn' },
  { name: 'SuperMC Network (Việt Nam • RPG / Skyblock)', ip: 'supermc.vn', cat: 'vn' },
  { name: 'AEMine Việt Nam (Sinh Tồn / BoxPvP / Lifesteal)', ip: 'aemine.vn', cat: 'vn' },
  { name: '3FMC Network (Việt Nam • Sinh Tồn / Skyblock)', ip: 'play.3fmc.com', cat: 'vn' },
  // 🔓 MÁY CHỦ QUỐC TẾ HỖ TRỢ OFFLINE / LOCAL
  { name: 'MineBerry Network (Offline • BedWars / Survival)', ip: 'play.mineberry.org', cat: 'crack' },
  { name: 'PikaNetwork (Offline • BedWars / SkyWars / PvP)', ip: 'play.pika-network.net', cat: 'crack' },
  { name: 'JartexNetwork (Offline • Minigames / Factions)', ip: 'play.jartexnetwork.com', cat: 'crack' },
  { name: 'ExtremeCraft (Offline • Skyblock / Survival / PvP)', ip: 'play.extremecraft.net', cat: 'crack' },
  { name: 'Gamster Network (Offline • BedWars / Practice PvP)', ip: 'play.gamster.org', cat: 'crack' },
  { name: 'BlocksMC Quốc Tế (Offline • BedWars / SkyWars)', ip: 'mc.blocksmc.com', cat: 'crack' },
  { name: 'Mineland Network (Offline • Creative / Minigames)', ip: 'play.mineland.net', cat: 'crack' },
  // 👑 MÁY CHỦ QUỐC TẾ BẢN QUYỀN (MICROSOFT PREMIUM)
  { name: 'Hypixel Official (Bản Quyền • Số 1 Thế Giới)', ip: 'mc.hypixel.net', cat: 'premium' },
  { name: 'DonutSMP Official (Bản Quyền • Hardcore Lifesteal)', ip: 'donutsmp.net', cat: 'premium' },
  { name: 'WynnCraft MMORPG (Bản Quyền • Thế Giới Nhập Vai)', ip: 'play.wynncraft.com', cat: 'premium' },
  { name: '2B2T Official (Bản Quyền • Server Anarchy Cổ Nhất)', ip: '2b2t.org', cat: 'premium' }
];

const state = {
  theme: 'horizon', uiV42HorizonGlassMigrated: false, authMode: 'crack', username: 'StevePlayer',
  savedAccounts: ['StevePlayer', 'Dream', 'Technoblade'],
  crackSkinSync: true, msProfile: null, cloudProfile: null, customDbUrl: '', selectedVersion: '1.21.4',
  versionFilter: 'release', selectedCore: 'fabric', selectedLoaderVersion: '',
  ramGB: 3, totalMemGB: 8, freeMemGB: 4, javaPath: 'java', gameDir: '', serverIp: '',
  fastSkipHash: true, aikarFlags: true, hideLauncherOnPlay: true, cpuCores: 8,
  versions: [], installedVersions: [], skinModel: 'default', selectedSkinPreset: '', cachedSkinDataUrl: '', customAvatarDataUrl: '', capeType: 'mojang', backEquipment: 'cape', stageStars: true,
  activeModStoreType: 'mod', activeLocalFolder: 'mods', serverCategoryFilter: 'all',
  favoriteServers: [...DEFAULT_FEATURED_SERVERS],
  winResolution: '1280x720', uiScale: 1.0, accentColor: '', uiDensity: 'normal', uiSidebarMode: 'full', uiCornerMode: 'normal',
  outerLayerVisible: true, stageBgMode: 'stars', serverPingCache: {}, acceptedEula: false, skipLaunchConfirm: false, isLaunching: false,
  activeLaunchContext: null, lastLaunchContext: null,
  autoBackupWorlds: true, discordRpcEnabled: false, autoViLang: true, potatoGraphicsPreset: false, smartRamCoach: true, gentleSmoothMode: true,
  deepSmoothEngine: true, deepSmoothProfile: 'balanced', deepSmoothLayers: ['vanilla_io', 'optifine', 'sodium', 'modernfix', 'culling_hud', 'jvm_lowlatency'],
  autoCreateFirstWorld: true, modTargetInstanceDir: '', pendingQuickWorldFolder: '', pendingQuickWorldTitle: '',
  playtimeStats: { totalSeconds: 0, sessionsCount: 0, byInstance: {}, byVersion: {} }
};

function formatPlaytimeVi(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (s <= 0) return 'Chưa chơi';
  if (s < 60) return '< 1 phút';
  const totalMin = Math.floor(s / 60);
  if (totalMin < 60) return `${totalMin} phút`;
  const hrs = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return mins > 0 ? `${hrs} giờ ${mins} phút` : `${hrs} giờ`;
}
window.formatPlaytimeVi = formatPlaytimeVi;

function updatePlaytimeUI(stats) {
  if (stats && typeof stats === 'object') {
    state.playtimeStats = stats;
  }
  const totalSec = Number(state.playtimeStats?.totalSeconds) || Number(state.playtimeTotalSec) || 0;
  const pill = document.getElementById('bannerPlaytimePill');
  if (pill) {
    pill.textContent = `⏱️ Đã chơi: ${formatPlaytimeVi(totalSec)}`;
  }
}
window.updatePlaytimeUI = updatePlaytimeUI;

function syncAutoBackupAndDiscordUI() {
  const autoOn = state.autoBackupWorlds !== false;
  const discOn = state.discordRpcEnabled !== false;
  const chkAutoWorld = document.getElementById('autoCreateFirstWorldCheck');
  if (chkAutoWorld) chkAutoWorld.checked = state.autoCreateFirstWorld !== false;
  const chkAuto = document.getElementById('autoBackupWorldsCheck');
  if (chkAuto) chkAuto.checked = autoOn;
  const btnAuto = document.getElementById('btnToggleAutoBackupWorlds');
  if (btnAuto) {
    btnAuto.classList.toggle('is-ok', autoOn);
    const hasSvg = Boolean(btnAuto.querySelector('.bw-btn-lbl'));
    setBtnControlLabel(btnAuto, hasSvg ? (autoOn ? 'Tự sao lưu: BẬT' : 'Tự sao lưu: TẮT') : (autoOn ? '🛡️ Tự sao lưu: BẬT' : '🛡️ Tự sao lưu: TẮT'));
  }
  const chkDisc = document.getElementById('discordRpcCheck');
  if (chkDisc) chkDisc.checked = discOn;
  const chkVi = document.getElementById('autoViLangCheck');
  if (chkVi) chkVi.checked = state.autoViLang !== false;
  const chkPotato = document.getElementById('potatoGraphicsCheck');
  if (chkPotato) chkPotato.checked = Boolean(state.potatoGraphicsPreset);
  const chkCoach = document.getElementById('smartRamCoachCheck');
  if (chkCoach) chkCoach.checked = state.smartRamCoach !== false;
  const chkGentle = document.getElementById('gentleSmoothCheck');
  if (chkGentle) chkGentle.checked = state.gentleSmoothMode !== false;
  const chkDeepSmooth = document.getElementById('deepSmoothEngineCheck');
  if (chkDeepSmooth) chkDeepSmooth.checked = state.deepSmoothEngine !== false;
  updateSettingsCheckedCountBadge();
  if (typeof window.refreshDeepSmoothBadgesUI === 'function') {
    window.refreshDeepSmoothBadgesUI();
  }
}
window.syncAutoBackupAndDiscordUI = syncAutoBackupAndDiscordUI;

function updateSettingsCheckedCountBadge() {
  const inputs = Array.from(document.querySelectorAll('#tab-settings .settings-opt-list input[type="checkbox"]'));
  if (inputs.length) {
    const checkedCount = inputs.filter((inp) => inp.checked).length;
    const badge = document.getElementById('settingsCheckedCountBadge');
    if (badge) badge.textContent = `${checkedCount}/${inputs.length} đang bật`;
    inputs.forEach((inp) => {
      inp.closest('.settings-opt-item')?.classList.toggle('is-checked', Boolean(inp.checked));
    });
  }
  document.querySelectorAll('.booster-check-pill input[type="checkbox"]').forEach((inp) => {
    inp.closest('.booster-check-pill')?.classList.toggle('is-checked', Boolean(inp.checked));
  });
}
window.updateSettingsCheckedCountBadge = updateSettingsCheckedCountBadge;

function applyUiScaleToUI(scale, notify = false) {
  const s = Math.max(0.85, Math.min(1.35, Math.round((Number(scale) || 1.0) * 100) / 100));
  state.uiScale = s;
  const pct = Math.round(s * 100);
  const topBadge = document.getElementById('topScaleBadge');
  if (topBadge) topBadge.textContent = `${pct}%`;
  const setBadge = document.getElementById('settingsUiScaleBadge');
  if (setBadge) setBadge.textContent = `Cỡ chữ: ${pct}%`;
  document.querySelectorAll('[data-uiscale]').forEach((btn) => {
    const bv = Math.round((Number(btn.dataset.uiscale) || 1) * 100);
    btn.classList.toggle('active', Math.abs(bv - pct) <= 2);
  });
  try {
    Promise.resolve(window.aetherAPI?.setUiScale?.(s)).catch(() => {});
  } catch (_) {}
  if (notify) {
    saveCurrentConfig();
    if (typeof showAetherNotification === 'function') {
      showAetherNotification(`🔎 Đã chỉnh cỡ chữ & tỉ lệ hiển thị giao diện: ${pct}%!`, 'success', 2800);
    }
  }
}
window.applyUiScaleToUI = applyUiScaleToUI;

function applyUiCustomizationToDOM() {
  const root = document.documentElement;
  if (!root) return;
  if (state.theme) root.setAttribute('data-theme', state.theme);
  const density = ['compact', 'normal', 'spacious'].includes(state.uiDensity) ? state.uiDensity : 'normal';
  const sidebarMode = state.uiSidebarMode === 'rail' ? 'rail' : 'full';
  const cornerMode = ['round', 'normal', 'sharp'].includes(state.uiCornerMode) ? state.uiCornerMode : 'normal';
  state.uiDensity = density;
  state.uiSidebarMode = sidebarMode;
  state.uiCornerMode = cornerMode;
  root.setAttribute('data-ui-density', density);
  root.setAttribute('data-ui-sidebar', sidebarMode);
  root.setAttribute('data-ui-corners', cornerMode);

  const customVars = [
    '--accent', '--accent-strong', '--accent-glow', '--accent-border',
    '--bw-card-strong', '--bw-nav-grad', '--bw-nav-border', '--bw-nav-shadow'
  ];
  const hex = String(state.accentColor || '').trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(hex)) {
    state.accentColor = hex;
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    const dr = Math.max(0, Math.round(r * 0.82));
    const dg = Math.max(0, Math.round(g * 0.82));
    const db = Math.max(0, Math.round(b * 0.82));
    const lr = Math.min(255, Math.round(r + (255 - r) * 0.28));
    const lg = Math.min(255, Math.round(g + (255 - g) * 0.28));
    const lb = Math.min(255, Math.round(b + (255 - b) * 0.28));
    const darkHex = `#${[dr, dg, db].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
    const lightHex = `#${[lr, lg, lb].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
    root.style.setProperty('--accent', hex);
    root.style.setProperty('--accent-strong', darkHex);
    root.style.setProperty('--accent-glow', `rgba(${r}, ${g}, ${b}, 0.20)`);
    root.style.setProperty('--accent-border', `rgba(${r}, ${g}, ${b}, 0.52)`);
    root.style.setProperty('--bw-card-strong', `rgba(${r}, ${g}, ${b}, 0.38)`);
    root.style.setProperty('--bw-nav-grad', `linear-gradient(90deg, ${darkHex} 0%, ${hex} 58%, ${lightHex} 100%)`);
    root.style.setProperty('--bw-nav-border', `rgba(${r}, ${g}, ${b}, 0.58)`);
    root.style.setProperty('--bw-nav-shadow', `0 6px 16px rgba(${r}, ${g}, ${b}, 0.28)`);
  } else {
    state.accentColor = '';
    customVars.forEach((v) => root.style.removeProperty(v));
  }

  document.querySelectorAll('.ts-chip').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.themePick === state.theme);
  });
  let matchedPresetAccent = false;
  document.querySelectorAll('[data-accent-pick]').forEach((btn) => {
    const val = String(btn.dataset.accentPick || '').toLowerCase();
    const isAct = val === state.accentColor;
    if (isAct && val) matchedPresetAccent = true;
    btn.classList.toggle('active', isAct);
  });
  const customInp = document.getElementById('customAccentColorInput');
  if (customInp) {
    if (state.accentColor) customInp.value = state.accentColor;
    customInp.closest('.accent-custom-picker')?.classList.toggle('active', Boolean(state.accentColor && !matchedPresetAccent));
  }
  document.querySelectorAll('[data-uidensity]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.uidensity === density);
  });
  document.querySelectorAll('[data-uisidebar]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.uisidebar === sidebarMode);
  });
  document.querySelectorAll('[data-uicorners]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.uicorners === cornerMode);
  });
}
window.applyUiCustomizationToDOM = applyUiCustomizationToDOM;

// Pre-paint synchronous boot snapshot (zero flash of wrong theme / StevePlayer / 1.21.4 on startup)
(function applyBootSnapshotSync() {
  try {
    document.querySelectorAll('.wp-chip').forEach((wp) => {
      if (wp.dataset.wp) wp.style.setProperty('--wp-thumb', `url('${wp.dataset.wp}')`);
    });
    const raw = localStorage.getItem('bw_boot_snapshot_v1');
    if (!raw) return;
    const snap = JSON.parse(raw);
    if (!snap || typeof snap !== 'object') return;
    Object.assign(state, snap);
    if (!snap.uiV42HorizonGlassMigrated) state.theme = 'horizon';
    if (state.selectedCore === 'blockway-rust') state.selectedCore = 'horizon';
    state.activeLaunchContext = null;
    state.isLaunching = false;
    state.pendingQuickWorldFolder = '';
    state.pendingQuickWorldTitle = '';
    applyUiCustomizationToDOM();
  } catch (_) {}
})();

function syncFeaturedServersIntoState() {
  const deadIps = new Set(['play.luckyvn.com', 'mc.herobrine.org', 'herobrine.org', 'play.pikachu.vn', 'play.simpmc.vn']);
  if (typeof state.serverIp !== 'string' || state.serverIp.includes('[object')) state.serverIp = '';
  if (state.serverIp === 'play.luckyvn.com') state.serverIp = 'mc.luckyvn.com';
  const current = Array.isArray(state.favoriteServers) ? state.favoriteServers : [];
  const cleanedUserCustom = current.filter((s) => {
    const ipLower = String(s?.ip || '').toLowerCase().trim();
    if (!ipLower || deadIps.has(ipLower)) return false;
    return !DEFAULT_FEATURED_SERVERS.some((d) => d.ip.toLowerCase() === ipLower);
  });
  state.favoriteServers = [
    ...cleanedUserCustom.map((s) => ({ ...s, cat: s.cat || 'vn' })),
    ...DEFAULT_FEATURED_SERVERS
  ];
}
const POPULAR_VERSIONS = ['26.3', '26.2', '1.21.11', '1.21.4', '1.20.1', '1.16.5'];
let skinViewer = null, currentSkinDataUrl = null;

function syncSkinPresetButtons(activeName) {
  const target = (activeName || state.selectedSkinPreset || state.username || '').toLowerCase();
  document.querySelectorAll('#skinPresetBar .skin-preset-chip').forEach((chip) => {
    const p = (chip.dataset.skinpreset || '').toLowerCase();
    chip.classList.toggle('active', p === target || (p === 'mhf_steve' && target === 'steveplayer'));
  });
}

function update3DNameTag(_nameStr) {
  if (!skinViewer) return;
  skinViewer.nameTag = null;
}

async function applyCapeToViewer(capeType) {
  state.capeType = capeType || 'none';
  if (state.capeType === 'none' && state.backEquipment === 'elytra') {
    state.backEquipment = 'cape';
  }
  document.querySelectorAll('#capeSelectorBar .cape-chip').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.cape === state.capeType);
  });
  const btnElytra = document.getElementById('btnToggleElytra');
  if (btnElytra) btnElytra.classList.toggle('active', state.backEquipment === 'elytra');
  if (!skinViewer) return;
  const effectiveType = (state.backEquipment === 'elytra' && state.capeType === 'none') ? 'mojang' : state.capeType;
  const capeUrl = effectiveType === 'custom' ? (state.customCapeDataUrl || null) : buildCapeDataUrl(effectiveType);
  try {
    if (capeUrl) {
      await skinViewer.loadCape(capeUrl, { backEquipment: state.backEquipment || 'cape' });
      if (state.backEquipment === 'elytra' && skinViewer.playerObject?.elytra) {
        skinViewer.playerObject.elytra.leftWing.rotation.z = 0.44;
        skinViewer.playerObject.elytra.leftWing.rotation.y = 0.14;
        skinViewer.playerObject.elytra.updateRightWing();
      }
    } else {
      skinViewer.loadCape(null);
    }
    skinViewer.renderPaused = false;
    skinViewer.render();
    setTimeout(() => {
      const wrap = document.getElementById('webglStageWrap');
      if (skinViewer && !skinViewer.autoRotate && !wrap?.matches(':hover')) {
        skinViewer.render();
        skinViewer.renderPaused = true;
      }
    }, 2200);
  } catch (_) {}
}

function getActiveSkinOwnerName() {
  if (state.authMode === 'microsoft' && state.msProfile?.name) return state.msProfile.name;
  if (state.authMode === 'aether' && state.cloudProfile?.mcUsername) return state.cloudProfile.mcUsername;
  return state.username || 'StevePlayer';
}

function resizeAndFrame3DSkinViewer(resetCamera = false) {
  const stageWrap = document.getElementById('webglStageWrap');
  if (!skinViewer || !stageWrap || !stageWrap.clientWidth || !stageWrap.clientHeight) return;
  const w = Math.max(180, Math.round(stageWrap.clientWidth - 8));
  const h = Math.max(144, Math.round(stageWrap.clientHeight - 8));
  skinViewer.setSize(w, h);
  const inSkinTab = Boolean(stageWrap.closest('#tab-skin'));
  const targetZoom = inSkinTab ? 0.88 : 0.82;
  skinViewer.fov = 50;
  skinViewer.zoom = targetZoom;
  if (resetCamera) {
    skinViewer.camera.position.set(-14, 11, 42);
    skinViewer.adjustCameraDistance();
  }
  skinViewer.render();
}

function init3DSkinViewer() {
  const canvas = document.getElementById('skinViewerCanvas');
  if (!canvas || !window.skinview3d) return;
  const initialSkin = state.cachedSkinDataUrl || createFallbackSteveSkinDataUrl();
  currentSkinDataUrl = initialSkin;
  skinViewer = new window.skinview3d.SkinViewer({
    canvas,
    width: 265,
    height: 330,
    skin: initialSkin,
    pixelRatio: Math.min(window.devicePixelRatio || 1, 1.5),
    preserveDrawingBuffer: true
  });
  // Crisp 3D directional lighting so cube faces have clear depth shading and bright whites
  if (skinViewer.globalLight) skinViewer.globalLight.intensity = 2.6;
  if (skinViewer.cameraLight) {
    skinViewer.cameraLight.intensity = 1.95;
    skinViewer.cameraLight.position.set(12, 24, 38);
  }
  if (skinViewer.controls) {
    skinViewer.controls.enableZoom = false;
    skinViewer.controls.enablePan = false;
    skinViewer.controls.enableRotate = true;
  }
  skinViewer.fov = 50;
  skinViewer.camera.position.set(-14, 11, 42);
  skinViewer.zoom = 0.86;
  skinViewer.adjustCameraDistance();
  const reducedMotionQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  const prefersReducedMotion = () => Boolean(reducedMotionQuery?.matches);
  skinViewer.autoRotate = false;
  skinViewer.autoRotateSpeed = 0.45;
  skinViewer.animation = new window.skinview3d.WalkingAnimation();
  skinViewer.animation.speed = 0.85;
  if (prefersReducedMotion()) {
    skinViewer.animation.paused = true;
    skinViewer.render();
  }
  const setupBatterySkinPause = (batt) => {
    const applyState = () => {
      if (!skinViewer?.animation) return;
      const hovered = canvas.matches(':hover');
      const onBattery = batt ? !batt.charging : false;
      skinViewer.animation.paused = prefersReducedMotion() || (onBattery && !hovered);
      skinViewer.render();
    };
    applyState();
    batt?.addEventListener?.('chargingchange', applyState);
    canvas.addEventListener('mouseenter', () => {
      if (skinViewer?.animation) {
        skinViewer.animation.paused = false;
        skinViewer.render();
      }
    });
    canvas.addEventListener('mouseleave', applyState);
  };
  if (typeof navigator !== 'undefined' && typeof navigator.getBattery === 'function') {
    navigator.getBattery().then(setupBatterySkinPause).catch(() => {});
  }
  update3DNameTag(state.username);
  applyCapeToViewer(state.capeType);
  if (typeof convertSkinTo64x64DataUrl === 'function') {
    convertSkinTo64x64DataUrl(initialSkin).then((normUrl) => {
      currentSkinDataUrl = normUrl;
      state.cachedSkinDataUrl = normUrl;
      skinViewer?.loadSkin(normUrl, { model: state.skinModel }).then(() => skinViewer?.render()).catch(() => {});
      draw2DAvatarFace(normUrl);
    });
  } else {
    draw2DAvatarFace(initialSkin);
  }
  const stageWrap = canvas.parentElement;
  if (stageWrap && window.ResizeObserver) {
    const ro = new ResizeObserver(() => resizeAndFrame3DSkinViewer(false));
    ro.observe(stageWrap);
  }
  resizeAndFrame3DSkinViewer(true);
  setTimeout(() => {
    const stageEl = document.getElementById('webglStageWrap');
    if (skinViewer && !skinViewer.autoRotate && !stageEl?.matches(':hover')) {
      skinViewer.render();
      skinViewer.renderPaused = true;
    }
  }, 1200);
}

async function loadCharacterSkin(username) {
  const clean = (username || 'StevePlayer').trim() || 'StevePlayer';
  preserveOutgoingSkinInCloset();
  syncSkinPresetButtons(clean);
  update3DNameTag(state.authMode === 'microsoft' && state.msProfile?.name ? state.msProfile.name : state.username);
  let res = null;
  try {
    res = await window.aetherAPI?.fetchSkinBase64?.(clean);
  } catch (_) {
    res = { ok: false };
  }
  if (res?.ok && res.dataUrl && (res.model === 'slim' || res.model === 'default')) {
    state.skinModel = res.model;
    document.querySelectorAll('.wt-model-btn').forEach((b) => b.classList.toggle('active', b.dataset.model === state.skinModel));
  }
  const rawSkinUrl = res?.ok && res.dataUrl ? res.dataUrl : createFallbackSteveSkinDataUrl();
  const normalized64Url = typeof convertSkinTo64x64DataUrl === 'function'
    ? await convertSkinTo64x64DataUrl(rawSkinUrl)
    : rawSkinUrl;
  currentSkinDataUrl = normalized64Url;
  state.cachedSkinDataUrl = normalized64Url;
  saveCurrentConfig();
  if (skinViewer) {
    try {
      await skinViewer.loadSkin(normalized64Url, { model: state.skinModel });
      await applyCapeToViewer(state.capeType);
      skinViewer.render();
    } catch (_) {}
  }
  draw2DAvatarFace(normalized64Url);
  if (res?.ok && res.dataUrl) rememberSkinInCloset(normalized64Url, clean);
}

// Preserve active skin into closet BEFORE overwriting so users never lose an earlier skin
function preserveOutgoingSkinInCloset(fallbackLabel = 'Skin trước đó') {
  if (!currentSkinDataUrl || !/^data:image\/png/i.test(String(currentSkinDataUrl))) return;
  const list = Array.isArray(state.skinCloset) ? state.skinCloset : [];
  if (list.some((s) => s && s.dataUrl === currentSkinDataUrl)) return;
  state.skinCloset = [
    { dataUrl: currentSkinDataUrl, name: String(fallbackLabel || 'Skin trước đó').slice(0, 40), model: state.skinModel || 'default', at: Date.now() - 1 },
    ...list
  ].slice(0, 12);
}

// v40.8 Skin closet: the last 12 skins you wore, one click to put back on
function rememberSkinInCloset(dataUrl, name = 'Skin') {
  if (!dataUrl || !/^data:image\/png/i.test(String(dataUrl))) return;
  const list = Array.isArray(state.skinCloset) ? state.skinCloset.filter((s) => s && s.dataUrl !== dataUrl) : [];
  list.unshift({ dataUrl, name: String(name || 'Skin').slice(0, 40), model: state.skinModel || 'classic', at: Date.now() });
  state.skinCloset = list.slice(0, 12);
  saveCurrentConfig();
  renderSkinCloset();
}

function skinFaceFromDataUrl(dataUrl) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const c = document.createElement('canvas');
        c.width = 64;
        c.height = 64;
        if (typeof window.renderSmartSkinFaceToCanvas === 'function') {
          window.renderSmartSkinFaceToCanvas(c, img);
        } else {
          const ctx = c.getContext('2d');
          ctx.imageSmoothingEnabled = false;
          ctx.drawImage(img, 8, 8, 8, 8, 0, 0, 64, 64);
          ctx.drawImage(img, 40, 8, 8, 8, 0, 0, 64, 64);
        }
        resolve(c.toDataURL('image/png'));
      } catch (_) { resolve(''); }
    };
    img.onerror = () => resolve('');
    img.src = dataUrl;
  });
}

async function renderSkinCloset() {
  const tray = document.getElementById('skinClosetTray');
  if (!tray) return;
  const list = Array.isArray(state.skinCloset) ? state.skinCloset : [];
  if (!list.length) {
    tray.innerHTML = '<span class="skin-closet-empty">Các skin bạn mặc sẽ tự lưu ở đây (tối đa 12) để đổi lại 1-Click.</span>';
    return;
  }
  const faces = await Promise.all(list.map((s) => skinFaceFromDataUrl(s.dataUrl)));
  tray.innerHTML = list.map((s, i) => {
    const active = s.dataUrl === currentSkinDataUrl;
    const safeName = escapeHtml(s.name || 'Skin');
    const safeFace = typeof faces[i] === 'string' && /^data:image\//i.test(faces[i]) ? escapeHtml(faces[i]) : '';
    return `<button type="button" class="skin-closet-item ${active ? 'active' : ''}" data-closetidx="${i}" title="Mặc lại: ${safeName}">
      ${safeFace ? `<img src="${safeFace}" alt="" />` : '👕'}
      <span>${safeName}</span>
    </button>`;
  }).join('');
  tray.querySelectorAll('[data-closetidx]').forEach((btn) => {
    btn.onclick = () => {
      const it = list[Number(btn.dataset.closetidx)];
      if (it && typeof window.applyExternalSkinDataUrl === 'function') window.applyExternalSkinDataUrl(it.dataUrl, it.name);
    };
  });
}

function syncCustomCapeChip() {
  const chip = document.querySelector('#capeSelectorBar .cape-chip[data-cape="custom"]');
  if (chip) chip.classList.toggle('hidden', !state.customCapeDataUrl);
  const btnRm = document.getElementById('btnRemoveCustomCape');
  if (btnRm) btnRm.classList.toggle('hidden', !state.customCapeDataUrl);
}

async function refreshCustomCapeFromDisk() {
  try {
    const name = (state.authMode === 'aether' && state.cloudProfile?.mcUsername) ? state.cloudProfile.mcUsername : state.username;
    const r = await window.aetherAPI.getLocalCape?.(state.gameDir, name);
    state.customCapeDataUrl = r?.ok ? (r.dataUrl || '') : '';
  } catch (_) {
    state.customCapeDataUrl = '';
  }
  syncCustomCapeChip();
  if (state.capeType === 'custom') applyCapeToViewer(state.customCapeDataUrl ? 'custom' : 'none');
}
window.refreshCustomCapeFromDisk = refreshCustomCapeFromDisk;

function setPose(poseName) {
  if (!skinViewer || !window.skinview3d) return;
  document.querySelectorAll('.pose-btn').forEach((b) => b.classList.toggle('active', b.dataset.pose === poseName));
  if (poseName === 'walk') skinViewer.animation = new window.skinview3d.WalkingAnimation();
  else if (poseName === 'run') skinViewer.animation = new window.skinview3d.RunningAnimation();
  else if (poseName === 'hit') skinViewer.animation = new window.skinview3d.HitAnimation();
  else if (poseName === 'fly') {
    if (state.backEquipment !== 'elytra') {
      state.backEquipment = 'elytra';
      if (state.capeType === 'none') state.capeType = 'diamond';
      applyCapeToViewer(state.capeType);
    }
    skinViewer.animation = new window.skinview3d.FlyingAnimation();
  }
  else if (poseName === 'wave') skinViewer.animation = new window.skinview3d.WaveAnimation();
  else skinViewer.animation = new window.skinview3d.IdleAnimation();
  skinViewer.renderPaused = false;
  skinViewer.render();
  setTimeout(() => {
    const wrap = document.getElementById('webglStageWrap');
    if (skinViewer && !skinViewer.autoRotate && !wrap?.matches(':hover')) {
      skinViewer.render();
      skinViewer.renderPaused = true;
    }
  }, 2500);
}

function setTheme(themeId) {
  state.theme = themeId || 'horizon';
  applyUiCustomizationToDOM();
  saveCurrentConfig();
}

let cachedWebGlGpuName = '';
function detectWebGlGpuName() {
  if (cachedWebGlGpuName) return cachedWebGlGpuName;
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl') || c.getContext('experimental-webgl');
    if (gl) {
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      const raw = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
      if (raw) {
        cachedWebGlGpuName = String(raw)
          .replace(/ANGLE \(([^,]+),\s*([^,(]+).*$/i, '$2')
          .replace(/Direct3D11.*$/i, '')
          .trim()
          .slice(0, 26);
      }
    }
  } catch (_) {}
  if (!cachedWebGlGpuName) cachedWebGlGpuName = 'WebGL 3D Hardware';
  return cachedWebGlGpuName;
}

function updateSystemTelemetryUI(info) {
  if (!info) return;
  if (info.totalMemGB) state.totalMemGB = info.totalMemGB;
  if (info.freeMemGB !== undefined) state.freeMemGB = info.freeMemGB;
  const totalMem = state.totalMemGB || 8;
  const freeMem = state.freeMemGB !== undefined ? state.freeMemGB : 4;
  const usedMemPct = Math.max(12, Math.min(96, Math.round(((totalMem - freeMem) / totalMem) * 100)));

  const ramBadge = document.getElementById('ramBadge');
  if (ramBadge) ramBadge.textContent = `RAM trống: ${freeMem}/${totalMem} GB`;
  const fillEl = document.getElementById('ramLiveBarFill');
  if (fillEl) fillEl.style.width = `${usedMemPct}%`;

  const ramCardUsage = document.getElementById('ramCardUsageText');
  if (ramCardUsage) ramCardUsage.textContent = `Đang cấp: ${state.ramGB} GB / ${totalMem} GB`;

  const sysRamVal = document.getElementById('sysRamVal');
  if (sysRamVal) sysRamVal.textContent = `${freeMem} GB / ${totalMem} GB`;
  const sysRamBar = document.getElementById('sysRamBar');
  if (sysRamBar) sysRamBar.style.width = `${Math.max(15, Math.min(95, Math.round((freeMem / totalMem) * 100)))}%`;

  const cpuPct = info.cpuLoadPct !== undefined ? info.cpuLoadPct : (state.cpuLoadPct || 16);
  state.cpuLoadPct = cpuPct;
  const sysCpuSub = document.getElementById('sysCpuSub');
  if (sysCpuSub) sysCpuSub.textContent = `${info.cpuCores || state.cpuCores || 8} Nhân`;
  const sysCpuVal = document.getElementById('sysCpuVal');
  if (sysCpuVal) sysCpuVal.textContent = `${cpuPct}%`;
  const sysCpuBar = document.getElementById('sysCpuBar');
  if (sysCpuBar) sysCpuBar.style.width = `${cpuPct}%`;

  const gpuName = detectWebGlGpuName();
  const sysGpuSub = document.getElementById('sysGpuSub');
  if (sysGpuSub) sysGpuSub.textContent = gpuName;
  const gpuActive = skinViewer && !skinViewer.renderPaused;
  const sysGpuVal = document.getElementById('sysGpuVal');
  if (sysGpuVal) sysGpuVal.textContent = gpuActive ? 'WebGL 3D' : 'Tiết kiệm (0%)';
  const sysGpuBar = document.getElementById('sysGpuBar');
  if (sysGpuBar) sysGpuBar.style.width = gpuActive ? '34%' : '12%';

  if (info.diskTotalGB) {
    state.diskTotalGB = info.diskTotalGB;
    state.diskUsedGB = info.diskUsedGB;
    const diskPct = Math.max(8, Math.min(98, Math.round((info.diskUsedGB / info.diskTotalGB) * 100)));
    const sysDiskVal = document.getElementById('sysDiskVal');
    if (sysDiskVal) sysDiskVal.textContent = `${info.diskUsedGB} GB / ${info.diskTotalGB} GB`;
    const sysDiskPct = document.getElementById('sysDiskPct');
    if (sysDiskPct) sysDiskPct.textContent = `${diskPct}%`;
    const sysDiskBar = document.getElementById('sysDiskBar');
    if (sysDiskBar) sysDiskBar.style.width = `${diskPct}%`;
  }
}

function switchMainTab(tabId) {
  const targetTab = tabId || 'home';
  document.querySelectorAll('.nav-item[data-tab]').forEach((n) => {
    n.classList.toggle('active', n.dataset.tab === targetTab);
  });
  document.querySelectorAll('.main-stage > .tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `tab-${targetTab}`);
  });
  const stage = document.querySelector('.main-stage');
  if (stage) stage.scrollTop = 0;

  // Mount shared Launch Bar & Loader/RAM cards into active tab slot (zero duplicate IDs)
  const sharedLaunch = document.getElementById('sharedLaunchBarWrap');
  const sharedLoaderRam = document.getElementById('sharedLoaderRamWrap');
  if (targetTab === 'play') {
    const playLaunchSlot = document.getElementById('playPageLaunchSlot');
    const playLoaderSlot = document.getElementById('playPageLoaderRamSlot');
    if (playLaunchSlot && sharedLaunch && sharedLaunch.parentElement !== playLaunchSlot) {
      playLaunchSlot.appendChild(sharedLaunch);
    }
    if (playLoaderSlot && sharedLoaderRam && sharedLoaderRam.parentElement !== playLoaderSlot) {
      playLoaderSlot.appendChild(sharedLoaderRam);
    }
  } else if (targetTab === 'home') {
    const homeLaunchSlot = document.getElementById('homeLaunchSlot');
    const homeLoaderSlot = document.getElementById('homeLoaderRamSlot');
    if (homeLaunchSlot && sharedLaunch && sharedLaunch.parentElement !== homeLaunchSlot) {
      homeLaunchSlot.appendChild(sharedLaunch);
    }
    if (homeLoaderSlot && sharedLoaderRam && sharedLoaderRam.parentElement !== homeLoaderSlot) {
      homeLoaderSlot.appendChild(sharedLoaderRam);
    }
  }

  // Mount shared 3D Skin Viewer card between Home right column and Skin tab
  const sharedSkin = document.getElementById('sharedSkinViewerCard');
  if (targetTab === 'skin') {
    const skinSlot = document.getElementById('skinPageStageSlot');
    if (skinSlot && sharedSkin && sharedSkin.parentElement !== skinSlot) {
      skinSlot.appendChild(sharedSkin);
    }
  } else if (targetTab === 'home') {
    const homeSkinSlot = document.getElementById('homeRightSkinSlot');
    if (homeSkinSlot && sharedSkin && sharedSkin.parentElement !== homeSkinSlot) {
      homeSkinSlot.appendChild(sharedSkin);
    }
  }

  // Resize WebGL 3D viewer after slot transition, or pause GPU rendering on non-3D tabs
  if ((targetTab === 'home' || targetTab === 'skin') && skinViewer) {
    setTimeout(() => {
      resizeAndFrame3DSkinViewer(true);
      skinViewer.renderPaused = false;
      skinViewer.render();
    }, 30);
  } else if (skinViewer) {
    skinViewer.renderPaused = true;
  }

  if (targetTab === 'mods' && typeof loadModrinthStore === 'function') {
    const triggerModTabLoad = () => {
      const tgt = typeof window.getModStoreTarget === 'function'
        ? window.getModStoreTarget()
        : { dir: state.gameDir, mcVersion: state.selectedVersion, core: state.selectedCore };
      const modKey = `${tgt.dir}|${tgt.mcVersion}|${tgt.core}|${tgt.isPack ? '' : (state.selectedLoaderVersion || '')}`;
      if (!state.modAccumulatedHits?.length || state._lastModStoreKey !== modKey) {
        state._lastModStoreKey = modKey;
        loadModrinthStore(false);
      } else if (typeof refreshLocalAddonsCount === 'function') {
        refreshLocalAddonsCount();
      }
    };
    if (typeof window.refreshModTargetSelector === 'function') {
      window.refreshModTargetSelector().then(triggerModTabLoad);
    } else {
      triggerModTabLoad();
    }
    if (!state._rustStudioHydrated) {
      state._rustStudioHydrated = true;
      window.refreshHorizonRustModStudio?.(true);
    }
  }
  if (targetTab === 'packs' && typeof onPackHubTabShown === 'function') onPackHubTabShown();
  if ((targetTab === 'worlds' || targetTab === 'home') && typeof renderLocalWorlds === 'function') renderLocalWorlds();
  if (targetTab === 'servers') {
    if (typeof renderFavoriteServers === 'function') renderFavoriteServers();
    if (typeof pingAllFavoriteServers === 'function') pingAllFavoriteServers();
    if (typeof window.syncServersWithGameDat === 'function') window.syncServersWithGameDat(true);
    if (typeof onCoopHubTabShown === 'function') onCoopHubTabShown();
    if (typeof window.refreshPvpAndReplayStates === 'function') window.refreshPvpAndReplayStates();
  }
  if (targetTab === 'skin') {
    if (typeof window.onSkinTabShown === 'function') window.onSkinTabShown();
  }
  if (targetTab === 'play') {
    if (typeof window.refreshSmartRamCoachUI === 'function') window.refreshSmartRamCoachUI();
  }
  if (targetTab === 'tools') {
    if (typeof renderLocalAddonsManager === 'function') renderLocalAddonsManager();
    if (typeof window.runDiskJunkScanUI === 'function') window.runDiskJunkScanUI(false);
    if (typeof window.refreshToolsKeyConflictBadge === 'function') window.refreshToolsKeyConflictBadge();
    if (typeof window.refreshPvpAndReplayStates === 'function') window.refreshPvpAndReplayStates();
    if (typeof window.refreshLocalServerStudioModalUI === 'function') window.refreshLocalServerStudioModalUI();
  }
}
window.switchMainTab = switchMainTab;

function isRustCoreName(coreName) {
  const c = String(coreName || '').toLowerCase().trim();
  return c === 'horizon' || c === 'blockway-rust';
}

function isRustHorizonVer(mcVer) {
  const v = String(mcVer || '').trim();
  if (!v) return false;
  if (/^([2-9]\d)\./.test(v)) return true;
  const parts = v.split('.').map((n) => parseInt(n, 10) || 0);
  if (parts[0] > 1) return true;
  if (parts[0] === 1 && parts[1] > 16) return true;
  if (parts[0] === 1 && parts[1] === 16 && (parts[2] || 0) >= 5) return true;
  return false;
}

function getRecommendedJavaBadge(mcVer) {
  if (isRustCoreName(state.selectedCore)) {
    return (isRustHorizonVer(mcVer) && state.selectedLoaderVersion !== 'horizon-hybrid-java')
      ? `🦀 Horizon Custom Rust (${mcVer || '1.21.11'} • GitHub Đa Bản • Vulkan / DX12)`
      : `⚡ Horizon Hybrid (${mcVer || '1.12.2'} • Tự nạp Sodium + Lithium / OptiFine + 6 tầng mượt)`;
  }
  if (!mcVer) return '☕ Dùng Java 21 khi vào Game';
  const parts = String(mcVer).split('.').map((n) => parseInt(n, 10));
  const major = parts[0] || 1, minor = parts[1] || 21, patch = parts[2] || 0;
  if (major >= 26) return '☕ Dùng Java 25 khi vào Game';
  if (minor > 20 || (minor === 20 && patch >= 5)) return '☕ Dùng Java 21 khi vào Game';
  if (minor >= 17) return '☕ Dùng Java 17 khi vào Game';
  return '☕ Dùng Java 8 khi vào Game';
}

function updateSummaryUI() {
  const ctx = state.activeLaunchContext;
  const rawCore = (ctx?.core || state.selectedCore || 'vanilla').toLowerCase();
  const effectiveCore = rawCore === 'blockway-rust' ? 'horizon' : rawCore;
  const ver = ctx?.mcVersion || state.selectedVersion;
  const effectiveLdrVer = ctx ? (ctx.loaderVersion || '') : state.selectedLoaderVersion;
  const isNativeHorizon263 = effectiveCore === 'horizon'
    && isRustHorizonVer(ver)
    && effectiveLdrVer !== 'horizon-hybrid-java';
  const coreUpper = effectiveCore === 'horizon'
    ? (isNativeHorizon263 ? 'RUST HORIZON' : 'HORIZON HYBRID')
    : effectiveCore.toUpperCase();
  const ramNum = ctx?.ramGB || state.ramGB;
  const ram = `${ramNum} GB`;
  let ldrTag = '';
  if (effectiveCore === 'horizon') {
    if (isNativeHorizon263) {
      ldrTag = effectiveLdrVer === 'horizon-dx12'
        ? ' (DirectX 12)'
        : (effectiveLdrVer === 'horizon-vulkan' ? ' (Vulkan)' : ' (Vulkan / DX12)');
    } else {
      ldrTag = effectiveLdrVer === 'horizon-hybrid-esports' ? ' (Esport PvP)' : ' (Tăng tốc đa bản)';
    }
  } else if (effectiveCore === 'optifine') {
    ldrTag = (!effectiveLdrVer || effectiveLdrVer === 'Auto-Shader-Zoom')
      ? ' (ưu tiên OptiFine gốc)'
      : ` (${effectiveLdrVer.replace(new RegExp(`^${ver.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[-_ ]?`, 'i'), '')})`;
  } else if (effectiveCore !== 'vanilla' && effectiveLdrVer) {
    ldrTag = ` ${effectiveLdrVer}`;
  }
  const sideVer = document.getElementById('sideVerText');
  if (sideVer) sideVer.textContent = ver;
  const sideCore = document.getElementById('sideCoreText');
  if (sideCore) sideCore.textContent = coreUpper;
  const sideRam = document.getElementById('sideRamText');
  if (sideRam) sideRam.textContent = ram;
  const dockTitle = document.getElementById('dockVersionTitle');
  const dockSub = document.getElementById('dockCoreSubtitle');
  if (dockSub) {
    dockSub.textContent = ctx
      ? `${coreUpper}${ldrTag} • ${ram} RAM • Gói Modpack riêng`
      : `${coreUpper}${ldrTag} • ${ram} RAM`;
  }

  const ramCardUsage = document.getElementById('ramCardUsageText');
  if (ramCardUsage) ramCardUsage.textContent = `Đang cấp: ${state.ramGB} GB / ${state.totalMemGB || 8} GB`;
  const ramSliderEl = document.getElementById('ramSlider');
  if (ramSliderEl) {
    const min = parseFloat(ramSliderEl.min) || 2;
    const max = parseFloat(ramSliderEl.max) || 16;
    const pct = Math.max(0, Math.min(100, ((state.ramGB - min) / Math.max(1, max - min)) * 100));
    ramSliderEl.style.setProperty('--ram-pct', `${pct}%`);
  }

  document.querySelectorAll('#ramPresetBar .ram-pill-btn[data-ram]').forEach((b) => {
    b.classList.toggle('active', parseInt(b.dataset.ram, 10) === state.ramGB);
  });

  // Sync core radio buttons to saved .minecraft profile
  document.querySelectorAll('.core-tab-btn').forEach((card) => {
    const isAct = card.dataset.core === state.selectedCore;
    card.classList.toggle('active', isAct);
    const radio = card.querySelector('input[type="radio"]');
    if (radio) radio.checked = isAct;
  });

  const dockMiniBadge = document.getElementById('dockCoreMiniBadge');
  const activeCoreImg = document.querySelector(`.core-tab-btn[data-core="${effectiveCore}"] img`);
  if (dockMiniBadge && activeCoreImg) {
    if (effectiveCore === 'vanilla') {
      dockMiniBadge.style.display = 'none';
    } else {
      dockMiniBadge.src = activeCoreImg.src;
      dockMiniBadge.style.display = 'block';
    }
  }
  const srvSuffix = state.serverIp ? ` • ${state.serverIp}` : '';
  const launchSub = document.getElementById('launchBtnSub');
  if (launchSub) {
    launchSub.textContent = ctx
      ? `MC ${ver} • ${coreUpper} • ${ctx.name}`
      : `${ver} • ${coreUpper}${srvSuffix}`;
  }
  const isInst = isVersionInstalledOnDisk(ver);
  const vBadge = document.getElementById('verReadyBadge');
  const vDesc = document.getElementById('verReadyDesc');
  if (vBadge) {
    vBadge.className = 'vrb-badge ' + (isInst ? 'ready' : 'cloud');
    vBadge.textContent = isInst ? ('✓ Đã cài sẵn trên máy (' + ver + ')') : ('☁ Chưa tải trên máy (' + ver + ')');
  }
  if (dockTitle) {
    dockTitle.textContent = ctx
      ? `📦 ${ctx.name} (MC ${ver})`
      : `Minecraft ${ver}${isInst ? ' (Đã tải)' : ''}`;
  }
  if (vDesc) {
    vDesc.textContent = isInst ? 'Sẵn sàng vào thẳng game ngay lập tức (< 1 giây)' : 'Sẵn sàng tải tự động từ máy chủ Mojang khi bấm CHƠI NGAY';
  }
  if (!state.isLaunching && (!state.launchPhase || state.launchPhase === 'idle')) {
    const stEl = document.getElementById('statusText');
    const stCoreLabel = effectiveCore === 'blockway-rust'
      ? 'BlockWay Rust'
      : (effectiveCore === 'horizon' ? (isNativeHorizon263 ? 'Rust Horizon' : 'Horizon') : coreUpper);
    if (stEl) stEl.textContent = `🟢 Sẵn sàng • MC ${ver} (${stCoreLabel} • ${ram})`;
  }
  const bannerPill = document.getElementById('bannerActivePill');
  if (bannerPill) {
    bannerPill.textContent = ctx
      ? `📦 MC ${ver} • ${coreUpper} • ${ram} RAM`
      : `${ver} • ${coreUpper} • ${ram} RAM`;
  }
  const bannerSub = document.getElementById('bannerSubStatus');
  if (bannerSub) {
    bannerSub.textContent = ctx
      ? `Đang chạy gói Modpack “${ctx.name}” (Minecraft ${ver} • ${coreUpper}) trong thư mục riêng an toàn.`
      : (isInst
        ? `Phiên bản Minecraft ${ver} (${coreUpper}) đã cài sẵn trên máy — Bấm CHƠI NGAY để vào thẳng game!`
        : `Phiên bản Minecraft ${ver} (${coreUpper}) sẵn sàng tải tự động từ Mojang khi bấm CHƠI NGAY.`);
  }
  const heroBanner = document.getElementById('heroBanner');
  if (heroBanner) {
    const wpUrl = state.customWallpaper || 'app-banner-hero.webp';
    heroBanner.style.backgroundImage = `url("${sanitizeCssBgUrl(wpUrl)}")`;
    heroBanner.classList.toggle('is-brand-wallpaper', wpUrl === 'app-banner-hero.webp');
    document.querySelectorAll('.wp-chip').forEach((w) => w.classList.toggle('active', w.dataset.wp === wpUrl));
  }
  const javaBadge = document.getElementById('javaReqBadge');
  if (javaBadge) javaBadge.textContent = getRecommendedJavaBadge(ver);
  const modTgt = typeof window.getModStoreTarget === 'function' ? window.getModStoreTarget() : null;
  const modVer = modTgt?.mcVersion || ver;
  const activeModCore = String(modTgt?.core || effectiveCore || 'fabric').toLowerCase();
  const isHorizonMode = activeModCore === 'horizon' && !modTgt?.isPack;
  const modCoreUpper = isHorizonMode ? 'NHÂN RUST HORIZON' : activeModCore.toUpperCase();
  const subDescEl = document.getElementById('modStoreSubDesc');
  if (subDescEl) {
    const safePackName = escapeHtml(modTgt?.inst?.name || 'Modpack');
    const safeModVer = escapeHtml(modVer);
    const safeCoreUpper = escapeHtml(modCoreUpper);
    if (modTgt?.isPack) {
      subDescEl.innerHTML = `Đang cài vào gói <strong id="modStoreVerLabel">${safePackName} • MC ${safeModVer}</strong> (${safeCoreUpper}) — tự động khớp phiên bản.`;
    } else if (isHorizonMode) {
      subDescEl.innerHTML = `Đang chọn <strong id="modStoreVerLabel">MC ${safeModVer} • Nhân Rust Horizon</strong> — tự bật tiện ích Rust gốc &amp; chuyển đổi Mod / Datapack 1 chạm.`;
    } else {
      subDescEl.innerHTML = `Đang chọn cấu hình <strong id="modStoreVerLabel">MC ${safeModVer} • ${safeCoreUpper}</strong> — tải 1 chạm, tự động kèm thư viện bắt buộc.`;
    }
  }
  document.getElementById('btnStoreFpsBoost')?.classList.toggle('hidden', isHorizonMode);
  document.getElementById('btnModsOptifineHub')?.classList.toggle('hidden', isHorizonMode);
  document.getElementById('btnHorizonPortJarHub')?.classList.toggle('hidden', !isHorizonMode);
  document.getElementById('btnHorizonHeaderPackPort')?.classList.toggle('hidden', !isHorizonMode);
  const modTgtBadge = document.getElementById('modTargetActiveBadge');
  if (modTgtBadge) {
    modTgtBadge.textContent = modTgt?.isPack
      ? `📦 ${modTgt.inst?.name || 'Modpack'} • MC ${modVer} • ${modCoreUpper}`
      : `🎯 MC ${modVer} • ${modCoreUpper}`;
  }
  const btnModAllVer = document.getElementById('btnToggleModAllVersions');
  if (btnModAllVer) {
    btnModAllVer.classList.toggle('active', !state.modAllVersions);
    btnModAllVer.textContent = state.modAllVersions
      ? `🌐 Mọi phiên bản MC (Lọc ${modVer})`
      : `🎯 Lọc chuẩn: ${modVer}`;
  }
  updatePlaytimeUI();
  if (typeof refreshLocalAddonsCount === 'function') refreshLocalAddonsCount();
  const playerName = (state.authMode === 'microsoft' && state.msProfile?.name)
    ? state.msProfile.name
    : ((state.authMode === 'aether' && state.cloudProfile?.mcUsername) ? state.cloudProfile.mcUsername : state.username);
  const sbName = document.getElementById('sidebarPlayerName');
  if (sbName) sbName.textContent = playerName;
  const sbBadge = document.getElementById('sidebarAuthBadge');
  if (sbBadge) {
    const badgeKind = (state.authMode === 'microsoft' && state.msProfile?.name)
      ? 'ms'
      : ((state.authMode === 'aether' && state.cloudProfile?.mcUsername) ? 'cloud' : 'offline');
    sbBadge.dataset.badge = badgeKind;
    sbBadge.textContent = badgeKind === 'ms' ? '👑 MICROSOFT' : (badgeKind === 'cloud' ? '🛡️ CLOUD' : '👤 OFFLINE');
  }
  if (typeof window.renderSidebarProfilePopover === 'function') window.renderSidebarProfilePopover();
  const modeLabel = state.authMode === 'microsoft' ? 'Microsoft' : (state.authMode === 'aether' ? 'BlockWay Cloud' : 'Offline');
  const dockAcc = document.getElementById('dockAccountText');
  if (dockAcc) dockAcc.textContent = `${playerName} (${modeLabel})`;

  // Sync Right Column Account Card (Cloud / Offline / Microsoft)
  const msCardName = document.getElementById('msCardProfileName');
  const msCardStatus = document.getElementById('msCardStatusText');
  const msCardBtn = document.getElementById('btnMsCardAction');
  const accCard = document.getElementById('homeAccountCard');
  const accTitle = document.getElementById('accCardTitle');
  const isMs = Boolean(state.authMode === 'microsoft' && state.msProfile?.name);
  const isCloud = Boolean(state.authMode === 'aether' && state.cloudProfile?.mcUsername);
  if (accCard) accCard.dataset.mode = state.authMode;
  if (accTitle) {
    accTitle.textContent = state.authMode === 'microsoft' ? 'Tài khoản Microsoft'
      : (state.authMode === 'aether' ? 'Tài khoản Cloud' : 'Tài khoản Offline');
  }
  document.querySelectorAll('#homeAuthModeSwitch .acc-mode-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.authmode === state.authMode);
  });
  if (msCardName) msCardName.textContent = playerName;
  if (msCardStatus) {
    let statusText = '● Offline · không cần MK';
    if (state.authMode === 'microsoft') statusText = isMs ? '● Đã đăng nhập bản quyền' : '● Chưa đăng nhập';
    if (state.authMode === 'aether') statusText = isCloud ? '● Đã đăng nhập · 24/7' : '● Chưa đăng nhập';
    msCardStatus.textContent = statusText;
    msCardStatus.classList.toggle('is-online', isMs || isCloud || state.authMode === 'crack');
    msCardStatus.classList.toggle('is-warn', (state.authMode === 'microsoft' && !isMs) || (state.authMode === 'aether' && !isCloud));
  }
  if (msCardBtn) {
    if (state.authMode === 'crack') msCardBtn.textContent = 'Đổi Skin';
    else msCardBtn.textContent = (isMs || isCloud) ? 'Quản lý' : 'Đăng nhập';
  }
  const quickName = document.getElementById('homeQuickUsername');
  if (quickName && document.activeElement !== quickName) quickName.value = state.username || '';

  // Sync Play Tab Account Summary Bar (#playAccountSummaryBar)
  const playAccName = document.getElementById('playAccSummaryName');
  const playAccBadge = document.getElementById('playAccSummaryBadge');
  const playAccMeta = document.getElementById('playAccSummaryMeta');
  if (playAccName) playAccName.textContent = playerName;
  if (playAccBadge) {
    playAccBadge.textContent = isMs ? '👑 MICROSOFT' : (isCloud ? '🛡️ CLOUD 24/7' : '👤 OFFLINE');
  }
  if (playAccMeta) {
    const modelStr = state.skinModel === 'slim' ? 'Slim 3px (Alex)' : 'Classic 4px (Steve)';
    const capeMap = { none: 'Không', mojang: 'Mojang', gold: 'Minecon', cherry: 'Anh Đào', diamond: 'BlockWay' };
    const capeStr = state.backEquipment === 'elytra' ? 'Cánh Elytra 3D' : `Cape ${capeMap[state.capeType] || 'Mojang'}`;
    const srvStr = state.serverIp ? ` • Vào thẳng: ${state.serverIp}` : '';
    playAccMeta.textContent = `Tay ${modelStr} • ${capeStr}${srvStr}`;
  }
  if (typeof window.refreshSmartRamCoachUI === 'function') window.refreshSmartRamCoachUI();
}

let activeToastEl = null;
let activeToastTimer = null;
let activeBannerTimer = null;

function showAetherNotification(message, type = 'success', durationMs = 4500) {
  if (!message) return;
  const stEl = document.getElementById('statusText');
  if (stEl) stEl.textContent = message;

  // 1. Update inline banner inside #panelAether
  const banner = document.getElementById('aetherFeedbackBanner');
  if (banner) {
    banner.className = `aether-feedback-banner ${type}`;
    banner.textContent = '';
    const sp = document.createElement('span');
    sp.textContent = String(message);
    banner.appendChild(sp);
    if (activeBannerTimer) clearTimeout(activeBannerTimer);
    if (durationMs > 0) {
      activeBannerTimer = setTimeout(() => {
        banner.classList.add('hidden');
      }, durationMs + 1500);
    }
  }

  // 2. Show floating Toast notification at top-right of screen
  if (activeToastEl) {
    try { activeToastEl.remove(); } catch (_) {}
    activeToastEl = null;
  }
  if (activeToastTimer) clearTimeout(activeToastTimer);

  const toast = document.createElement('div');
  toast.className = `aether-toast-popup ${type}`;
  toast.setAttribute('role', type === 'error' ? 'alert' : 'status');
  toast.setAttribute('aria-live', type === 'error' ? 'assertive' : 'polite');
  toast.setAttribute('aria-atomic', 'true');
  const toastSp = document.createElement('span');
  toastSp.textContent = String(message);
  toast.appendChild(toastSp);
  document.body.appendChild(toast);
  activeToastEl = toast;

  if (durationMs > 0) {
    activeToastTimer = setTimeout(() => {
      try { toast.remove(); } catch (_) {}
      if (activeToastEl === toast) activeToastEl = null;
    }, durationMs);
  }
}

function syncCloudCosmeticsIfActive(notifyMsg = '') {
  if (state.authMode === 'aether' && state.cloudProfile?.accountId && window.aetherAPI?.cloudSyncCosmetics) {
    window.aetherAPI.cloudSyncCosmetics({
      accountId: state.cloudProfile.accountId,
      sessionToken: state.cloudProfile.sessionToken || '',
      skinModel: state.skinModel,
      capeType: state.capeType,
      skinPreset: state.selectedSkinPreset,
      skinDataUrl: currentSkinDataUrl || state.cachedSkinDataUrl || '',
      customDbUrl: state.customDbUrl
    }).then((res) => {
      if (res?.ok && res.profile) {
        state.cloudProfile = res.profile;
        saveCurrentConfig();
        if (notifyMsg) showAetherNotification(notifyMsg, 'success', 3500);
      }
    }).catch(() => {});
  } else if (notifyMsg) {
    showAetherNotification(notifyMsg, 'success', 3500);
  }
}

let _saveCfgTimer = null;
function saveCurrentConfig() {
  if (_saveCfgTimer) clearTimeout(_saveCfgTimer);
  _saveCfgTimer = setTimeout(() => {
    _saveCfgTimer = null;
    try {
      localStorage.setItem('bw_boot_snapshot_v1', JSON.stringify({
        theme: state.theme,
        authMode: state.authMode,
        username: state.username,
        msProfile: state.msProfile ? { name: state.msProfile.name, displayName: state.msProfile.displayName, uuid: state.msProfile.uuid } : null,
        cloudProfile: state.cloudProfile ? { mcUsername: state.cloudProfile.mcUsername, loginId: state.cloudProfile.loginId, uuid: state.cloudProfile.uuid } : null,
        selectedVersion: state.selectedVersion,
        selectedCore: state.selectedCore,
        selectedLoaderVersion: state.selectedLoaderVersion,
        ramGB: state.ramGB,
        totalMemGB: state.totalMemGB,
        freeMemGB: state.freeMemGB,
        cpuCores: state.cpuCores,
        cpuLoadPct: state.cpuLoadPct,
        diskTotalGB: state.diskTotalGB,
        diskUsedGB: state.diskUsedGB,
        skinModel: state.skinModel,
        selectedSkinPreset: state.selectedSkinPreset || '',
        capeType: state.capeType,
        cachedSkinDataUrl: state.cachedSkinDataUrl,
        customAvatarDataUrl: state.customAvatarDataUrl || '',
        autoBackupWorlds: state.autoBackupWorlds !== false,
        discordRpcEnabled: state.discordRpcEnabled !== false,
        autoViLang: state.autoViLang !== false,
        potatoGraphicsPreset: Boolean(state.potatoGraphicsPreset),
        smartRamCoach: state.smartRamCoach !== false,
        gentleSmoothMode: state.gentleSmoothMode !== false,
        deepSmoothEngine: state.deepSmoothEngine !== false,
        deepSmoothProfile: state.deepSmoothProfile || 'balanced',
        deepSmoothLayers: Array.isArray(state.deepSmoothLayers) ? state.deepSmoothLayers : null,
        autoCreateFirstWorld: state.autoCreateFirstWorld !== false,
        uiScale: Number(state.uiScale) || 1.0,
        accentColor: state.accentColor || '',
        uiDensity: state.uiDensity || 'normal',
        uiSidebarMode: state.uiSidebarMode || 'full',
        uiCornerMode: state.uiCornerMode || 'normal',
        customWallpaper: state.customWallpaper || '',
        uiV42HorizonGlassMigrated: Boolean(state.uiV42HorizonGlassMigrated),
        playtimeTotalSec: Number(state.playtimeStats?.totalSeconds) || 0,
        installedVersions: Array.isArray(state.installedVersions) ? state.installedVersions.slice(0, 40) : []
      }));
    } catch (_) {}
    try {
      Promise.resolve(window.aetherAPI?.saveConfig?.({
        theme: state.theme, authMode: state.authMode, username: state.username,
        savedAccounts: state.savedAccounts, crackSkinSync: state.crackSkinSync, msProfile: state.msProfile, cloudProfile: state.cloudProfile, customDbUrl: state.customDbUrl,
        selectedVersion: state.selectedVersion, selectedCore: state.selectedCore,
        selectedLoaderVersion: state.selectedLoaderVersion, ramGB: state.ramGB,
        javaPath: state.javaPath, gameDir: state.gameDir, serverIp: state.serverIp,
        fastSkipHash: state.fastSkipHash, aikarFlags: state.aikarFlags,
        hideLauncherOnPlay: state.hideLauncherOnPlay, skinModel: state.skinModel, selectedSkinPreset: state.selectedSkinPreset, cachedSkinDataUrl: state.cachedSkinDataUrl, customAvatarDataUrl: state.customAvatarDataUrl || '',
        capeType: state.capeType, winResolution: state.winResolution, uiScale: Number(state.uiScale) || 1.0,
        accentColor: state.accentColor || '', uiDensity: state.uiDensity || 'normal', uiSidebarMode: state.uiSidebarMode || 'full', uiCornerMode: state.uiCornerMode || 'normal',
        favoriteServers: state.favoriteServers, acceptedEula: state.acceptedEula, skipLaunchConfirm: state.skipLaunchConfirm,
        autoBackupWorlds: state.autoBackupWorlds !== false, discordRpcEnabled: state.discordRpcEnabled !== false,
        autoViLang: state.autoViLang !== false, potatoGraphicsPreset: Boolean(state.potatoGraphicsPreset),
        smartRamCoach: state.smartRamCoach !== false,
        gentleSmoothMode: state.gentleSmoothMode !== false,
        deepSmoothEngine: state.deepSmoothEngine !== false,
        deepSmoothProfile: state.deepSmoothProfile || 'balanced',
        deepSmoothLayers: Array.isArray(state.deepSmoothLayers) ? state.deepSmoothLayers : null,
        autoCreateFirstWorld: state.autoCreateFirstWorld !== false,
        uiV33ThemeMigrated: Boolean(state.uiV33ThemeMigrated),
        uiV42HorizonGlassMigrated: Boolean(state.uiV42HorizonGlassMigrated),
        customWallpaper: state.customWallpaper || '',
        customWpLabel: state.customWpLabel || '',
        skinCloset: Array.isArray(state.skinCloset) ? state.skinCloset.slice(0, 12) : [],
        pinnedServers: Array.isArray(state.pinnedServers) ? state.pinnedServers.slice(0, 50) : []
      })).catch(() => {});
    } catch (_) {}
  }, 120);
}

// v40.8: one place to change the home banner wallpaper (chips, screenshots "Làm Nền", reset) — persisted in config
function applyHeroWallpaper(url, label = '') {
  const wpUrl = url && String(url).trim() ? String(url).trim() : 'app-banner-hero.webp';
  state.customWallpaper = wpUrl === 'app-banner-hero.webp' ? '' : wpUrl;
  state.customWpLabel = label || '';
  const heroBanner = document.getElementById('heroBanner');
  if (heroBanner) {
    heroBanner.style.backgroundImage = `url("${sanitizeCssBgUrl(wpUrl)}")`;
    heroBanner.classList.toggle('is-brand-wallpaper', wpUrl === 'app-banner-hero.webp');
  }
  document.querySelectorAll('.wp-chip').forEach((w) => w.classList.toggle('active', w.dataset.wp === wpUrl));
  saveCurrentConfig();
}
window.applyHeroWallpaper = applyHeroWallpaper;

function isVersionInstalledOnDisk(verId) {
  if (isRustCoreName(state.selectedCore) && isRustHorizonVer(verId, state.selectedCore) && state.selectedLoaderVersion !== 'horizon-hybrid-java') {
    if (state.installedVersions.some((inst) => inst === '26.3' || inst.endsWith('-26.3') || inst.startsWith('26.3-'))) {
      return true;
    }
  }
  return state.installedVersions.some((inst) => inst === verId || inst.endsWith(`-${verId}`) || inst.startsWith(`${verId}-`));
}

async function refreshInstalledVersions() {
  let res = null;
  try {
    res = await window.aetherAPI?.getInstalledVersions?.(state.gameDir);
  } catch (_) {
    res = { ok: false, list: Array.isArray(state.installedVersions) ? state.installedVersions : [] };
  }
  state.installedVersions = res?.ok && Array.isArray(res.list)
    ? res.list
    : (Array.isArray(res?.list) ? res.list : []);
  const baseInstalled = state.installedVersions.filter((id) => !/^(fabric-loader|quilt-loader|legacy-fabric-loader|neoforge)-/i.test(id) && !id.toLowerCase().includes('-forge-'));
  const count = baseInstalled.length || state.installedVersions.length;
  const label = document.getElementById('installedCountLabel');
  if (label) label.textContent = count > 0 ? `✓ ${count} bản đã cài trong máy` : '☁ Sẵn sàng tải tự động';
  renderQuickVersionGrid();
}

function renderQuickVersionGrid() {
  const grid = document.getElementById('quickVersionGrid');
  if (!grid) return;
  grid.innerHTML = POPULAR_VERSIONS.map((v) => {
    const installed = isVersionInstalledOnDisk(v), active = state.selectedVersion === v ? 'active' : '';
    const safeV = escapeHtml(v);
    return `<button class="qver-chip ${active}" data-qver="${safeV}"><strong>${safeV}</strong><span class="qver-status ${installed ? 'ready' : 'cloud'}">${installed ? '✓ Đã cài' : '⬇ Tải về'}</span></button>`;
  }).join('');
  grid.querySelectorAll('.qver-chip').forEach((btn) => {
    btn.onclick = async () => {
      state.selectedVersion = btn.dataset.qver;
      const select = document.getElementById('versionSelect');
      if (select) select.value = state.selectedVersion;
      renderQuickVersionGrid(); await refreshLoaderBuilds(); updateSummaryUI(); saveCurrentConfig();
    };
  });
}

function renderSavedAccounts() {
  const bar = document.getElementById('savedAccountsBar');
  if (!bar) return;
  const esc = escapeHtml;
  bar.innerHTML = state.savedAccounts.map((acc) => {
    const active = acc.toLowerCase() === state.username.toLowerCase() ? 'active' : '';
    const safeAcc = esc(acc);
    return `<div class="acc-chip ${active}" data-acc="${safeAcc}"><span>👤 ${safeAcc}</span>${state.savedAccounts.length > 1 ? `<span class="acc-chip-del" data-delacc="${safeAcc}">×</span>` : ''}</div>`;
  }).join('');
  bar.querySelectorAll('.acc-chip').forEach((chip) => {
    chip.onclick = (e) => {
      const delTarget = e.target.getAttribute('data-delacc');
      if (delTarget) {
        e.stopPropagation();
        state.savedAccounts = state.savedAccounts.filter((a) => a !== delTarget);
        renderSavedAccounts(); saveCurrentConfig(); return;
      }
      const chosen = chip.dataset.acc;
      state.username = chosen; state.selectedSkinPreset = '';
      document.getElementById('usernameInput').value = chosen;
      loadCharacterSkin(chosen); updateCrackUuidPreview(chosen); renderSavedAccounts(); updateSummaryUI(); saveCurrentConfig();
    };
  });
}

async function updateCrackUuidPreview(name) {
  let uuid = '';
  try {
    uuid = await window.aetherAPI?.getCrackUuid?.(name || 'StevePlayer');
  } catch (_) {
    uuid = '';
  }
  const tag = document.getElementById('uuidPreviewTag');
  if (tag && typeof uuid === 'string' && uuid) tag.textContent = `UUID: ${uuid.slice(0, 8)}...`;
}

let _loaderBuildSeq = 0;
async function refreshLoaderBuilds() {
  const reqSeq = ++_loaderBuildSeq;
  const targetVer = state.selectedVersion;
  const targetCore = state.selectedCore;
  const loaderSelect = document.getElementById('loaderVersionSelect');
  if (!loaderSelect) return;
  if (targetCore === 'vanilla') {
    loaderSelect.innerHTML = '<option value="">Nguyên bản (Không dùng Loader)</option>';
    loaderSelect.disabled = true; state.selectedLoaderVersion = ''; return;
  }
  loaderSelect.disabled = false;
  loaderSelect.innerHTML = '<option value="">Đang tải danh sách build...</option>';
  let res = null;
  try {
    res = await window.aetherAPI.getLoaders(targetVer, targetCore, state.gameDir);
  } catch (err) {
    res = { ok: false, error: err?.message || 'Lỗi tải danh sách build' };
  }
  // Ignore stale out-of-order responses after rapid version/core switches
  if (reqSeq !== _loaderBuildSeq || state.selectedVersion !== targetVer || state.selectedCore !== targetCore) {
    return;
  }
  if (!res?.ok || !res.data || res.data.length === 0) {
    loaderSelect.innerHTML = '<option value="">Chưa hỗ trợ bản này</option>';
    state.selectedLoaderVersion = '';
    updateSummaryUI();
    return;
  }
  const keepExisting = state.selectedLoaderVersion && res.data.some((it) => it.version === state.selectedLoaderVersion);
  let chosenVer = keepExisting ? state.selectedLoaderVersion : res.data[0].version;
  if (!keepExisting && targetCore === 'optifine') {
    const standalone = res.data.find((it) => it.kind === 'standalone');
    if (standalone) chosenVer = standalone.version;
  }
  loaderSelect.innerHTML = res.data.map((item) => {
    const labelText = item.displayLabel || `${item.version} ${item.stable ? '(Ổn định)' : ''}`;
    const safeVal = escapeHtml(item.version);
    const safeLbl = escapeHtml(labelText);
    return `<option value="${safeVal}" ${item.version === chosenVer ? 'selected' : ''}>${safeLbl}</option>`;
  }).join('');
  state.selectedLoaderVersion = chosenVer;
  updateSummaryUI();
}

function renderVersionOptions() {
  const select = document.getElementById('versionSelect');
  if (!select) return;
  const filtered = state.versions.filter((v) => {
    if (state.versionFilter === 'release') return v.type === 'release';
    if (state.versionFilter === 'snapshot') return v.type === 'snapshot';
    return v.type === 'old_beta' || v.type === 'old_alpha';
  });
  const hasSelectedInFiltered = filtered.some((v) => v.id === state.selectedVersion);
  const selectedKnownOutside = !hasSelectedInFiltered && state.selectedVersion && (
    state.versions.some((v) => v.id === state.selectedVersion) || isVersionInstalledOnDisk(state.selectedVersion)
  );
  const displayList = selectedKnownOutside
    ? [{ id: state.selectedVersion, type: 'custom' }, ...filtered]
    : filtered;
  select.innerHTML = displayList.map((v) => {
    const safeId = escapeHtml(v.id);
    return `<option value="${safeId}" ${v.id === state.selectedVersion ? 'selected' : ''}>Minecraft ${safeId}${isVersionInstalledOnDisk(v.id) ? ' ✓ (Đã tải)' : ''}</option>`;
  }).join('');
  if (displayList.length > 0 && !displayList.some((v) => v.id === state.selectedVersion)) {
    state.selectedVersion = displayList[0].id; select.value = state.selectedVersion;
  } else if (state.selectedVersion) {
    select.value = state.selectedVersion;
  }
  renderFullVersionTable(); renderQuickVersionGrid(); updateSummaryUI();
}

function renderFullVersionTable(query = '') {
  const container = document.getElementById('fullVersionsList');
  if (!container) return;
  const rawGrassSrc = document.getElementById('dockGrassImg')?.src || '';
  const grassSrc = /^(file:|data:image\/|https:\/\/)/i.test(rawGrassSrc) ? escapeHtml(rawGrassSrc) : '';
  const q = query.trim().toLowerCase();
  const vf = state.fullVersionFilter || 'all';

  const filtered = state.versions.filter((v) => {
    if (q && !v.id.toLowerCase().includes(q)) return false;
    if (vf === 'installed') return isVersionInstalledOnDisk(v.id);
    if (vf === 'release') return v.type === 'release';
    if (vf === 'snapshot') return v.type === 'snapshot';
    return true;
  });

  const countBadge = document.getElementById('fullVerCountBadge');
  if (countBadge) countBadge.textContent = `${filtered.length} bản`;

  const list = filtered.slice(0, 150);
  if (!list.length) {
    container.innerHTML = `<div style="grid-column:1/-1;padding:32px;text-align:center;color:var(--text-muted);font-weight:700;">Không tìm thấy phiên bản nào khớp với bộ lọc hiện tại.</div>`;
    return;
  }

  container.innerHTML = list.map((v) => {
    const dateStr = escapeHtml(v.releaseTime ? new Date(v.releaseTime).toLocaleDateString('vi-VN') : 'Chính thức');
    const inst = isVersionInstalledOnDisk(v.id);
    const safeId = escapeHtml(v.id);
    const displayName = escapeHtml(v.id.length > 11 ? v.id : `Minecraft ${v.id}`);
    const badgeClass = inst ? 'installed' : (v.type === 'release' ? 'release' : 'snapshot');
    const badgeLabel = inst ? '✓ Đã cài' : (v.type === 'release' ? 'Release' : (v.type === 'snapshot' ? 'Snapshot' : 'Legacy'));
    return `<div class="ver-row-card ${v.id === state.selectedVersion ? 'active' : ''}" data-ver="${safeId}" title="Minecraft ${safeId} (${dateStr})">
      <div class="ver-card-left">
        ${grassSrc ? `<img src="${grassSrc}" class="ver-card-icon" draggable="false"/>` : ''}
        <div class="ver-card-text">
          <strong class="ver-card-name">${displayName}</strong>
          <div class="ver-card-date">${dateStr}</div>
        </div>
      </div>
      <span class="ver-type-badge ${badgeClass}">${badgeLabel}</span>
    </div>`;
  }).join('');
  container.querySelectorAll('.ver-row-card').forEach((card) => {
    card.onclick = async () => {
      state.selectedVersion = card.dataset.ver;
      renderVersionOptions(); await refreshLoaderBuilds(); saveCurrentConfig();
      document.querySelector('.nav-item[data-tab="play"]').click();
    };
  });
}

function setCore(coreName) {
  const prevCore = state.selectedCore;
  state.selectedCore = coreName;
  if (prevCore !== coreName) {
    // Clear stale loaderVersion from previous core so Fabric/Forge never receives 'horizon-auto' or 'Auto-Shader-Zoom'
    state.selectedLoaderVersion = '';
  }
  if (isRustCoreName(coreName) && !isRustHorizonVer(state.selectedVersion, coreName)) {
    state._prevPreHorizonVer = state.selectedVersion;
    state.selectedVersion = '1.21.11';
    const vs = document.getElementById('versionSelect');
    if (vs && [...vs.options].some((o) => o.value === '1.21.11')) {
      vs.value = '1.21.11';
    }
    renderQuickVersionGrid();
  } else if (isRustCoreName(prevCore) && !isRustCoreName(coreName) && coreName !== 'vanilla' && state.selectedVersion === '26.3') {
    const restoreVer = state._prevPreHorizonVer && state._prevPreHorizonVer !== '26.3' ? state._prevPreHorizonVer : '1.21.11';
    state.selectedVersion = restoreVer;
    const vs = document.getElementById('versionSelect');
    if (vs && [...vs.options].some((o) => o.value === restoreVer)) {
      vs.value = restoreVer;
    }
    renderQuickVersionGrid();
  }
  document.querySelectorAll('.core-tab-btn').forEach((btn) => btn.classList.toggle('active', btn.dataset.core === coreName));
  return refreshLoaderBuilds().then(() => {
    updateSummaryUI();
    saveCurrentConfig();
    if (document.getElementById('tab-mods')?.classList.contains('active') && typeof loadModrinthStore === 'function') {
      loadModrinthStore(false);
    }
  });
}
window.setCore = setCore;

async function selectMcVersionAndCore(mcVer, coreName) {
  if (mcVer && mcVer !== state.selectedVersion) {
    state.selectedVersion = mcVer;
    const sel = document.getElementById('versionSelect');
    if (sel) {
      if (![...sel.options].some((o) => o.value === mcVer)) {
        const opt = document.createElement('option');
        opt.value = mcVer;
        opt.textContent = `Minecraft ${mcVer}`;
        sel.prepend(opt);
      }
      sel.value = mcVer;
    }
    renderQuickVersionGrid();
  }
  if (coreName && coreName !== state.selectedCore) {
    state.selectedCore = coreName;
    state.selectedLoaderVersion = '';
    document.querySelectorAll('.core-tab-btn').forEach((btn) => btn.classList.toggle('active', btn.dataset.core === coreName));
  }
  await refreshLoaderBuilds();
  updateSummaryUI();
  saveCurrentConfig();
}
window.selectMcVersionAndCore = selectMcVersionAndCore;

function setAuthModeUI(mode) {
  state.authMode = mode;
  document.getElementById('tabBtnAether')?.classList.toggle('active', mode === 'aether');
  document.getElementById('tabBtnCrack')?.classList.toggle('active', mode === 'crack');
  document.getElementById('tabBtnMicrosoft')?.classList.toggle('active', mode === 'microsoft');
  document.getElementById('panelAether')?.classList.toggle('hidden', mode !== 'aether');
  document.getElementById('panelCrack')?.classList.toggle('hidden', mode !== 'crack');
  document.getElementById('panelMicrosoft')?.classList.toggle('hidden', mode !== 'microsoft');
  if (mode === 'microsoft' && state.msProfile?.name) {
    document.getElementById('msNotLoggedBox').classList.add('hidden');
    document.getElementById('msLoggedBox').classList.remove('hidden');
    document.getElementById('msProfileName').textContent = `✓ ${state.msProfile.displayName || state.msProfile.name}`;
    const uuidTag = document.getElementById('uuidPreviewTag');
    if (uuidTag && state.msProfile.uuid) uuidTag.textContent = `UUID: ${state.msProfile.uuid.slice(0, 8)}...`;
    update3DNameTag(state.msProfile.name);
    loadCharacterSkin(state.msProfile.name);
  } else if (mode === 'microsoft') {
    document.getElementById('msNotLoggedBox').classList.remove('hidden');
    document.getElementById('msLoggedBox').classList.add('hidden');
    loadCharacterSkin(state.selectedSkinPreset || state.username || 'StevePlayer');
  } else if (mode === 'aether' && state.cloudProfile?.mcUsername) {
    document.getElementById('aetherNotLoggedBox')?.classList.add('hidden');
    document.getElementById('aetherLoggedBox')?.classList.remove('hidden');
    const nameLbl = document.getElementById('aetherMcNameLabel');
    if (nameLbl) nameLbl.textContent = `🛡️ ${state.cloudProfile.mcUsername}`;
    const idLbl = document.getElementById('aetherLoginIdLabel');
    if (idLbl) idLbl.textContent = `${state.cloudProfile.loginId} • Cloud 24/7`;
    const uuidTag = document.getElementById('uuidPreviewTag');
    if (uuidTag && state.cloudProfile.uuid) uuidTag.textContent = `UUID: ${state.cloudProfile.uuid.slice(0, 8)}...`;
    update3DNameTag(state.cloudProfile.mcUsername);
    const cloudSkinUrl = (state.cloudProfile.skinDataUrl && state.cloudProfile.skinDataUrl.startsWith('data:image/png;base64,'))
      ? state.cloudProfile.skinDataUrl
      : ((state.cachedSkinDataUrl && state.cachedSkinDataUrl.startsWith('data:image/png;base64,')) ? state.cachedSkinDataUrl : '');
    if (cloudSkinUrl) {
      currentSkinDataUrl = cloudSkinUrl;
      state.cachedSkinDataUrl = cloudSkinUrl;
      if (skinViewer) {
        skinViewer.loadSkin(cloudSkinUrl, { model: state.skinModel }).then(() => skinViewer.render()).catch(() => {});
      }
      draw2DAvatarFace(cloudSkinUrl);
    } else {
      loadCharacterSkin(state.cloudProfile.skinPreset || state.selectedSkinPreset || state.cloudProfile.mcUsername);
    }
  } else if (mode === 'aether') {
    document.getElementById('aetherNotLoggedBox')?.classList.remove('hidden');
    document.getElementById('aetherLoggedBox')?.classList.add('hidden');
    const uuidTag = document.getElementById('uuidPreviewTag');
    if (uuidTag) uuidTag.textContent = 'Cloud DB 24/7';
    loadCharacterSkin(state.selectedSkinPreset || state.username || 'StevePlayer');
  } else {
    updateCrackUuidPreview(state.username);
    update3DNameTag(state.username);
    loadCharacterSkin(state.selectedSkinPreset || state.username || 'StevePlayer');
  }
  updateSummaryUI(); saveCurrentConfig();
}

function setServerIpEverywhere(ip) {
  const cleanIp = typeof ip === 'string' ? ip.trim() : '';
  state.serverIp = cleanIp.includes('[object') ? '' : cleanIp;
  const qInput = document.getElementById('quickServerInput'), sInput = document.getElementById('serverIpInput');
  if (qInput) qInput.value = state.serverIp;
  if (sInput) sInput.value = state.serverIp;
  document.querySelectorAll('.srv-pill').forEach((p) => p.classList.toggle('active', p.dataset.srv === state.serverIp));
  if (typeof renderFavoriteServers === 'function') renderFavoriteServers();
  updateSummaryUI(); saveCurrentConfig();
}

function syncBoosterCheckboxes() {
  [['homeAikarCheck', 'aikarFlagsCheck', 'aikarFlags'], ['homeHibernateCheck', 'hideLauncherCheck', 'hideLauncherOnPlay'], ['homeFastSkipCheck', 'fastSkipCheck', 'fastSkipHash']].forEach(([hId, sId, key]) => {
    const hEl = document.getElementById(hId), sEl = document.getElementById(sId);
    if (hEl) hEl.checked = Boolean(state[key]);
    if (sEl) sEl.checked = Boolean(state[key]);
  });
  const advText = document.getElementById('advPerfSummaryText');
  if (advText) {
    const count = [state.aikarFlags, state.hideLauncherOnPlay, state.fastSkipHash].filter(Boolean).length;
    advText.textContent = count > 0 ? `✓ Đang bật ${count}/3 tối ưu` : 'Chế độ tiêu chuẩn';
  }
  updateSettingsCheckedCountBadge();
}

function setLaunchUiState(phase, statusMsg) {
  const wrapEl = document.getElementById('sharedLaunchBarWrap');
  const btnLaunch = document.getElementById('btnLaunch');
  const launchBtnText = document.getElementById('launchBtnText');
  const btnKill = document.getElementById('btnForceKill');
  const statusEl = document.getElementById('statusText');
  const pctEl = document.getElementById('progressPercent');
  const barEl = document.getElementById('progressBar');
  const trackEl = document.getElementById('dockProgressTrack');

  state.launchPhase = phase;
  if (phase === 'idle') {
    state.isLaunching = false;
    wrapEl?.classList.remove('is-launching');
    if (state.activeLaunchContext) {
      state.activeLaunchContext = null;
      updateSummaryUI();
    }
    if (btnLaunch) {
      btnLaunch.disabled = false;
      btnLaunch.classList.remove('is-starting', 'is-playing');
    }
    if (launchBtnText) launchBtnText.textContent = 'Chơi ngay';
    if (btnKill) btnKill.classList.add('hidden');
    if (trackEl) trackEl.classList.add('hidden');
    if (pctEl) pctEl.classList.add('hidden');
    const finalMsg = statusMsg || '🟢 Trạng thái: Sẵn sàng vào game';
    const isErr = /^(❌|⚠️?|lỗi\b)/i.test(String(finalMsg).trim());
    wrapEl?.classList.toggle('has-status-error', isErr);
    if (statusEl) {
      statusEl.textContent = finalMsg;
      statusEl.title = finalMsg;
      statusEl.classList.toggle('is-error', isErr);
    }
  } else if (phase === 'starting') {
    state.isLaunching = true;
    wrapEl?.classList.add('is-launching');
    wrapEl?.classList.remove('has-status-error');
    if (statusEl) statusEl.classList.remove('is-error');
    if (btnLaunch) {
      btnLaunch.disabled = true;
      btnLaunch.classList.add('is-starting');
      btnLaunch.classList.remove('is-playing');
    }
    if (launchBtnText) launchBtnText.textContent = '⏳ Đang mở...';
    if (btnKill) {
      btnKill.classList.remove('hidden');
      const sp = btnKill.querySelector('span');
      if (sp) sp.textContent = '✕ HỦY MỞ';
    }
    if (trackEl) trackEl.classList.remove('hidden');
    if (pctEl) {
      pctEl.classList.remove('hidden');
      pctEl.textContent = '0%';
    }
    if (barEl) barEl.style.width = '6%';
    if (statusMsg && statusEl) statusEl.textContent = statusMsg;
  } else if (phase === 'playing') {
    state.isLaunching = true;
    wrapEl?.classList.add('is-launching');
    wrapEl?.classList.remove('has-status-error');
    if (btnLaunch) {
      btnLaunch.disabled = true;
      btnLaunch.classList.remove('is-starting');
      btnLaunch.classList.add('is-playing');
    }
    if (launchBtnText) launchBtnText.textContent = '🎮 Đang chơi';
    if (btnKill) {
      btnKill.classList.remove('hidden');
      const sp = btnKill.querySelector('span');
      if (sp) sp.textContent = '⏹ DỪNG GAME';
    }
    if (trackEl) trackEl.classList.add('hidden');
    if (pctEl) pctEl.classList.add('hidden');
    if (statusEl) {
      statusEl.classList.remove('is-error');
      statusEl.textContent = statusMsg || '🟢 Đang chơi Minecraft — Ngủ đông 0% GPU';
    }
  }
}

async function reportLaunchErrorUI(rawError, contextTitle = '') {
  const errStr = String(rawError?.message || rawError || 'Lỗi không xác định khi khởi chạy Minecraft').trim();
  const fullStatus = `❌ Lỗi khởi động: ${errStr}`;
  setLaunchUiState('idle', fullStatus);
  appendLog(fullStatus, 'error');
  showAetherNotification(fullStatus, 'error', 7500);
  if (typeof window.pushTopNotification === 'function') {
    window.pushTopNotification(`❌ Lỗi khởi động${contextTitle ? ' (' + contextTitle + ')' : ''}: ${errStr}`);
  }
  const ask = await askUserAgreement({
    title: `⚠️ Báo Cáo Lỗi Khởi Động Game${contextTitle ? ` — ${contextTitle}` : ''}`,
    message:
      `Quá trình khởi động gặp sự cố và đã dừng lại để bảo vệ dữ liệu của bạn:\n\n` +
      `• Chi tiết lỗi: ${errStr}\n` +
      `• Cấu hình đang chọn: Minecraft ${state.selectedVersion} (${String(state.selectedCore || 'vanilla').toUpperCase()} • ${state.ramGB} GB RAM)\n\n` +
      `Bạn có muốn mở Bác Sĩ Chẩn Đoán & Tự Sửa Lỗi 1-Click để kiểm tra và tự động khắc phục ngay không?`,
    agreeText: '🩺 Mở Bác Sĩ Tự Sửa Lỗi',
    cancelText: 'Đóng'
  });
  if (ask?.agreed && typeof window.openCrashDoctorModal === 'function') {
    window.openCrashDoctorModal({ exitCode: 'LAUNCH_ERR', launchError: errStr, autoHealOnOpen: false });
  }
}
window.reportLaunchErrorUI = reportLaunchErrorUI;

function appendLog(line, type = 'normal') {
  const out = document.getElementById('consoleOutput');
  if (!out) return;
  let resolvedType = type;
  if (resolvedType === 'normal' && /\b(error|exception|fatal|warn|warning|crash)\b|lỗi|⚠/i.test(String(line || ''))) {
    resolvedType = 'error';
  }
  const div = document.createElement('div');
  div.className = `log-entry ${resolvedType}`;
  div.textContent = line;
  out.appendChild(div);
  // Keep the console light: cap DOM to the last 600 lines and avoid synchronous reflow when hidden
  while (out.childElementCount > 600) out.removeChild(out.firstElementChild);
  const drawer = document.getElementById('consoleDrawer');
  if (!document.hidden && drawer && !drawer.classList.contains('hidden')) {
    out.scrollTop = out.scrollHeight;
  }
}


let lastNotifiedUpdateVersion = '';

async function checkAndPromptLauncherUpdate(manualClick = false) {
  const updBtnText = document.getElementById('updateBtnText');
  const topUpdBtn = document.getElementById('btnTitlebarCheckUpdate');
  const topUpdVer = document.getElementById('titlebarUpdateVer');
  if (manualClick) {
    if (updBtnText) updBtnText.textContent = '⏳ Đang kiểm tra...';
    if (topUpdVer) topUpdVer.textContent = '⏳ Đang kiểm tra...';
  }
  let res = null;
  try {
    res = await window.aetherAPI.checkForUpdate();
  } catch (err) {
    res = { ok: false, error: err?.message || 'Lỗi mạng' };
  }
  if (!res?.ok) {
    if (manualClick) {
      if (updBtnText) {
        updBtnText.textContent = '⚠ Lỗi mạng';
        setTimeout(() => (updBtnText.textContent = '🔄 Cập nhật'), 2000);
      }
      if (topUpdVer) {
        topUpdVer.textContent = '⚠ Lỗi mạng';
        setTimeout(() => (topUpdVer.textContent = `v${res?.currentVersion || '42.9.5'}`), 2000);
      }
    }
    return;
  }

  if (!res.hasUpdate) {
    if (updBtnText) updBtnText.textContent = `✓ v${res.currentVersion}`;
    if (topUpdBtn) topUpdBtn.classList.remove('has-update');
    if (topUpdVer) topUpdVer.textContent = `✓ v${res.currentVersion}`;
    if (manualClick) {
      await askUserAgreement({
        title: '✓ Launcher Đã Ở Phiên Bản Mới Nhất',
        message: `Bạn đang sử dụng phiên bản mới nhất của BlockWay Launcher (v${res.currentVersion}). Khi nào có bản mới trên GitHub, Launcher sẽ tự động phát hiện và thông báo để bạn nhấn cập nhật!`,
        agreeText: 'Đã hiểu',
        cancelText: 'Đóng'
      });
    }
    return;
  }

  if (updBtnText) updBtnText.textContent = `🚀 Cập nhật v${res.latestVersion}!`;
  if (topUpdBtn) topUpdBtn.classList.add('has-update');
  if (topUpdVer) topUpdVer.textContent = `🚀 Lên v${res.latestVersion}!`;
  const isNewDetectedVer = lastNotifiedUpdateVersion !== res.latestVersion;
  if (isNewDetectedVer && typeof window.pushTopNotification === 'function') {
    window.pushTopNotification(`🚀 Phát hiện bản cập nhật BlockWay Launcher v${res.latestVersion} (đang dùng v${res.currentVersion}). Bấm để cập nhật!`);
  }
  // If detected via periodic background check and user already dismissed this exact version in the current session, don't interrupt again unless manualClick
  if (!manualClick && !isNewDetectedVer) return;
  lastNotifiedUpdateVersion = res.latestVersion;

  const isRepairOnly = Boolean(res.repairMissingAssets && res.latestVersion === res.currentVersion);
  const ask = await askUserAgreement({
    title: isRepairOnly
      ? `🛠️ Khôi Phục Tệp Giao Diện Horizon Glass (v${res.latestVersion})`
      : `🚀 Có Bản Cập Nhật Launcher Mới (v${res.latestVersion})!`,
    message: isRepairOnly
      ? `Phát hiện một số tệp giao diện bị thiếu sau khi nâng cấp từ phiên bản cũ. Bấm "Cập Nhật Ngay" để Launcher tự tải bù đầy đủ và khôi phục giao diện đẹp mượt ngay lập tức!`
      : `Phát hiện phiên bản mới v${res.latestVersion} trên GitHub Cloud (bản hiện tại: v${res.currentVersion}). Bấm "Cập Nhật Ngay" để Launcher tải về, tự tắt bản cũ và mở bản mới lên ngay lập tức!`,
    agreeText: isRepairOnly ? '⚡ Khôi Phục Ngay' : '⚡ Cập Nhật Ngay (Tự tắt & Mở mới)',
    cancelText: 'Để sau'
  });

  if (!ask.agreed) return;

  const modal = document.getElementById('userConfirmModal');
  const titleEl = document.getElementById('modalTitleText');
  const bodyEl = document.getElementById('modalBodyText');
  const btnAgree = document.getElementById('btnModalAgree');
  const btnCancel = document.getElementById('btnModalCancel');

  modal.classList.remove('hidden');
  titleEl.textContent = `⏳ Đang Tải Bản Cập Nhật v${res.latestVersion}...`;
  bodyEl.textContent = 'Đang tải gói nâng cấp từ GitHub Cloud (0%)... Sau khi tải xong Launcher sẽ tự tắt và mở lại bản mới!';
  btnAgree.disabled = true;
  btnAgree.textContent = 'Đang cập nhật...';
  btnCancel.classList.add('hidden');

  // v40.8: register the progress listener only once (re-clicking "Cập nhật" used to stack listeners)
  window.__bwUpdateProgressUI = { bodyEl, btnAgree };
  if (!window.__bwUpdateProgressBound) {
    window.__bwUpdateProgressBound = true;
    window.aetherAPI.onUpdateProgress((pct) => {
      const ui = window.__bwUpdateProgressUI;
      if (!ui) return;
      ui.bodyEl.textContent = `Đang tải gói nâng cấp từ GitHub Cloud (${pct}%)... Vui lòng đợi vài giây!`;
      ui.btnAgree.textContent = `Đang tải ${pct}%...`;
    });
  }

  let instRes = null;
  try {
    instRes = await window.aetherAPI.installUpdateNow(res.downloadUrl, res.latestVersion);
  } catch (err) {
    instRes = { ok: false, error: err?.message || 'Lỗi tải bản cập nhật' };
  }
  if (!instRes?.ok) {
    btnAgree.disabled = false;
    btnCancel.classList.remove('hidden');
    bodyEl.textContent = `Lỗi khi tải bản cập nhật: ${instRes?.error || 'Không xác định'}`;
    btnAgree.textContent = 'Đóng';
    btnAgree.onclick = () => modal.classList.add('hidden');
  }
}
window.addEventListener('DOMContentLoaded', async () => {
  // 1. Synchronous pre-paint pass: apply cached theme, wallpaper thumbnails, summary & telemetry immediately
  document.querySelectorAll('.wp-chip').forEach((wp) => {
    if (wp.dataset.wp) wp.style.setProperty('--wp-thumb', `url('${wp.dataset.wp}')`);
  });
  if (state.theme) document.documentElement.setAttribute('data-theme', state.theme);
  updateSummaryUI();
  updateSystemTelemetryUI(state);

  // 2. Start system info scan in parallel, but await fast config read (~1ms) FIRST so UI never flashes StevePlayer/dark theme
  const sysPromise = Promise.resolve(window.aetherAPI?.getSystemInfo?.()).catch(() => null);
  let saved = null;
  try {
    saved = await window.aetherAPI?.getConfig?.();
  } catch (_) {
    saved = null;
  }
  const hadSavedGameDir = Boolean(saved?.gameDir);
  if (saved) {
    Object.assign(state, saved);
    if (state.selectedCore === 'blockway-rust') state.selectedCore = 'horizon';
    if (!saved.uiV33ThemeMigrated) state.theme = 'horizon';
    if (!saved.uiV42HorizonGlassMigrated) {
      state.theme = 'horizon';
      state.uiV42HorizonGlassMigrated = true;
    }
    state.uiV33ThemeMigrated = true;
    if (!Array.isArray(state.savedAccounts) || !state.savedAccounts.length) state.savedAccounts = [state.username || 'StevePlayer'];
    if (state.msProfile && state.msProfile.isOfficialLicense === false) {
      state.msProfile = null;
      state.authMode = 'crack';
    }
  }
  syncFeaturedServersIntoState();

  const usernameInputHydrate = document.getElementById('usernameInput');
  if (usernameInputHydrate) usernameInputHydrate.value = state.username;
  const ramSliderHydrate = document.getElementById('ramSlider');
  if (ramSliderHydrate) ramSliderHydrate.value = state.ramGB;
  const ramValueDisplayHydrate = document.getElementById('ramValueDisplay');
  if (ramValueDisplayHydrate) ramValueDisplayHydrate.textContent = `${state.ramGB} GB`;
  const javaPathHydrate = document.getElementById('javaPathInput');
  if (state.javaPath && javaPathHydrate) javaPathHydrate.value = state.javaPath;
  const gameDirHydrate = document.getElementById('gameDirInput');
  if (state.gameDir && gameDirHydrate) gameDirHydrate.value = state.gameDir;
  const crackSkinHydrate = document.getElementById('crackSkinSyncToggle');
  if (crackSkinHydrate) crackSkinHydrate.checked = state.crackSkinSync !== false;

  setTheme(state.theme || 'horizon');
  applyUiScaleToUI(state.uiScale || 1.0, false);
  syncBoosterCheckboxes();
  syncAutoBackupAndDiscordUI();
  window.aetherAPI.onMsProfileRefreshed?.((fresh) => {
    if (fresh && fresh.accessToken) {
      state.msProfile = fresh;
    }
  });
  const refreshSidebarRustStatusBadge = async () => {
    const verEl = document.getElementById('sidebarRustVer');
    if (!verEl || typeof window.aetherAPI?.getHorizonStatus !== 'function') return;
    try {
      const st = await window.aetherAPI.getHorizonStatus(state.gameDir);
      if (st?.engineInstalled) {
        const shortHash = String(st.buildCommit || '').trim().slice(0, 7);
        verEl.textContent = shortHash ? `#${shortHash} ✓` : (st.isPrepared ? '✓ Sẵn sàng' : 'Đã cài');
      } else {
        verEl.textContent = 'Chưa tải';
      }
    } catch (_) {
      verEl.textContent = 'Sẵn sàng';
    }
  };
  const btnSidebarRust = document.getElementById('btnSidebarRustStatus');
  if (btnSidebarRust) {
    btnSidebarRust.onclick = async () => {
      const verEl = document.getElementById('sidebarRustVer');
      if (verEl) verEl.textContent = '⏳ Kiểm tra...';
      showAetherNotification('🦀 Đang kiểm tra & nâng cấp Nhân BlockWay Rust từ GitHub...', 'info', 4000);
      try {
        const upRes = await window.aetherAPI.upgradeHorizonEngine(state.gameDir, true);
        if (upRes?.ok) {
          const shortHash = String(upRes.commit || upRes.status?.buildCommit || '').trim().slice(0, 7);
          if (verEl && shortHash) verEl.textContent = `#${shortHash} ✓`;
          showAetherNotification(upRes.message || '🦀 Nhân BlockWay Rust đã ở bản mới nhất!', 'success', 5500);
          await refreshLoaderBuilds();
          updateSummaryUI();
        } else {
          showAetherNotification(upRes?.message || upRes?.error || '⏳ Chưa có bản Nhân Rust mới hơn.', 'info', 5000);
          await refreshSidebarRustStatusBadge();
        }
      } catch (err) {
        showAetherNotification(`⚠ Lỗi kiểm tra Nhân Rust: ${err.message || err}`, 'error', 5000);
        await refreshSidebarRustStatusBadge();
      }
    };
  }
  window.aetherAPI.onHorizonUpgraded?.((info) => {
    const verEl = document.getElementById('sidebarRustVer');
    const shortHash = String(info?.shortCommit || info?.commit || '').trim().slice(0, 7);
    if (verEl && shortHash) verEl.textContent = `#${shortHash} ✓`;
    if (shortHash) {
      showAetherNotification(`🦀 Đã tự động cập nhật ngầm Nhân BlockWay Rust lên bản #${shortHash}!`, 'success', 5500);
    }
  });
  setTimeout(() => { refreshSidebarRustStatusBadge(); }, 600);
  setTimeout(() => {
    if (
      state.msProfile?.isOfficialLicense
      && state.msProfile?.refreshToken
      && !(Number(state.msProfile.expiresAt) > Date.now() + 15 * 60 * 1000)
    ) {
      window.aetherAPI.refreshMicrosoft?.(state.msProfile.refreshToken, state.msProfile)
        ?.then((r) => {
          if (r?.ok && r.profile) state.msProfile = r.profile;
        })
        ?.catch(() => {});
    }
  }, 900);
  updatePlaytimeUI();
  window.aetherAPI.getPlaytimeStats?.().then((r) => {
    if (r?.ok && r.stats) updatePlaytimeUI(r.stats);
  }).catch(() => {});
  window.aetherAPI.onPlaytimeUpdated?.((stats) => {
    updatePlaytimeUI(stats);
    if (document.getElementById('tab-packs')?.classList.contains('active') && typeof refreshPackInstances === 'function') {
      refreshPackInstances();
    }
  });
  window.aetherAPI.onWorldsAutoBackedUp?.((data) => {
    const list = data?.backedUp || [];
    if (list.length) {
      const names = list.map((w) => w.worldName).join(', ');
      if (typeof showAetherNotification === 'function') {
        showAetherNotification(`🛡️ Đã tự động sao lưu ngầm: ${names} (giữ tối đa 3 bản gần nhất)!`, 'success', 5500);
      }
      if (typeof refreshWorldBackupsUI === 'function') refreshWorldBackupsUI(false);
    }
  });
  setServerIpEverywhere(state.serverIp);
  renderSavedAccounts();
  renderFavoriteServers();
  updateCrackUuidPreview(state.username);
  if (typeof renderLocalWorlds === 'function') renderLocalWorlds();

  requestAnimationFrame(() => {
    setTimeout(() => {
      init3DSkinViewer();
      applyCapeToViewer(state.capeType || 'mojang');
    }, 80);
  });

  document.querySelectorAll('.wt-model-btn').forEach((b) => b.classList.toggle('active', b.dataset.model === state.skinModel));
  document.querySelectorAll('.core-tab-btn').forEach((btn) => btn.classList.toggle('active', btn.dataset.core === state.selectedCore));
  setAuthModeUI(state.authMode);
  refreshLoaderBuilds();

  // 3. Apply hardware telemetry once getSystemInfo() completes in background (non-blocking)
  sysPromise.then((sys) => {
    if (!sys) return;
    state.cpuCores = sys.cpuCores || 8;
    state.totalMemGB = sys.totalMemGB || 8;
    state.freeMemGB = sys.freeMemGB || 4;
    if (!state.gameDir) state.gameDir = sys.defaultGameDir;
    if ((!state.javaPath || state.javaPath === 'java') && sys.detectedJava && sys.detectedJava !== 'java') {
      state.javaPath = sys.detectedJava;
    } else if (!state.javaPath) {
      state.javaPath = sys.detectedJava || 'java';
    }
    const cpuB = document.getElementById('cpuBadge');
    if (cpuB) cpuB.textContent = `${sys.cpuCores} Nhân CPU`;
    const ramSlider = document.getElementById('ramSlider');
    if (ramSlider) ramSlider.max = Math.max(4, sys.totalMemGB);
    const javaPathAfterSys = document.getElementById('javaPathInput');
    if (javaPathAfterSys) javaPathAfterSys.value = state.javaPath;
    const gameDirAfterSys = document.getElementById('gameDirInput');
    if (gameDirAfterSys) gameDirAfterSys.value = state.gameDir;
    updateSystemTelemetryUI(sys);
    if (!hadSavedGameDir && typeof renderLocalWorlds === 'function') renderLocalWorlds();
    saveCurrentConfig();
  }).catch(() => {});

  document.querySelectorAll('#serverCategoryBar [data-srvcat]').forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll('#serverCategoryBar [data-srvcat]').forEach((b) => b.classList.toggle('active', b === btn));
      state.serverCategoryFilter = btn.dataset.srvcat || 'all';
      renderFavoriteServers();
    };
  });

  document.getElementById('btnMin').onclick = () => window.aetherAPI.minimize();
  document.getElementById('btnMax').onclick = () => window.aetherAPI.maximize();
  document.getElementById('btnClose').onclick = () => window.aetherAPI.close();

  const runRamTrim = async (btnEl, textEl) => {
    if (textEl) textEl.textContent = 'Đang dọn...';
    const res = await window.aetherAPI.trimRamNow();
    if (res.ok) {
      const freshSys = await window.aetherAPI.getSystemInfo();
      updateSystemTelemetryUI({ ...freshSys, freeMemGB: res.freeMemGB });
      if (textEl) {
        textEl.textContent = '✓ Đã dọn!';
        setTimeout(() => (textEl.textContent = '⚡ Dọn'), 1500);
      }
      showAetherNotification(`⚡ Đã giải phóng bộ nhớ RAM! RAM trống hiện tại: ${res.freeMemGB}/${state.totalMemGB} GB`, 'success', 3000);
    }
  };

  window.runLauncherRamTrim = runRamTrim;
  const btnTrim = document.getElementById('btnTrimRam');
  if (btnTrim) btnTrim.onclick = () => runRamTrim(btnTrim, document.getElementById('ramBoostText'));
  const btnSysOpt = document.getElementById('btnSysOptimize');
  if (btnSysOpt) {
    btnSysOpt.onclick = () => {
      if (typeof window.openDeepSmoothStudioModal === 'function') {
        window.openDeepSmoothStudioModal();
      } else {
        runRamTrim(btnSysOpt, null);
      }
    };
  }

  document.querySelectorAll('.ts-chip').forEach((chip) => { chip.onclick = () => setTheme(chip.dataset.themePick); });
  document.querySelectorAll('[data-accent-pick]').forEach((btn) => {
    btn.onclick = () => {
      state.accentColor = String(btn.dataset.accentPick || '').toLowerCase();
      applyUiCustomizationToDOM();
      saveCurrentConfig();
    };
  });
  const customAccentInp = document.getElementById('customAccentColorInput');
  if (customAccentInp) {
    customAccentInp.oninput = () => {
      state.accentColor = String(customAccentInp.value || '').toLowerCase();
      applyUiCustomizationToDOM();
    };
    customAccentInp.onchange = () => saveCurrentConfig();
  }
  document.querySelectorAll('[data-uidensity]').forEach((btn) => {
    btn.onclick = () => {
      state.uiDensity = btn.dataset.uidensity || 'normal';
      applyUiCustomizationToDOM();
      saveCurrentConfig();
    };
  });
  document.querySelectorAll('[data-uisidebar]').forEach((btn) => {
    btn.onclick = () => {
      state.uiSidebarMode = btn.dataset.uisidebar || 'full';
      applyUiCustomizationToDOM();
      saveCurrentConfig();
    };
  });
  document.querySelectorAll('[data-uicorners]').forEach((btn) => {
    btn.onclick = () => {
      state.uiCornerMode = btn.dataset.uicorners || 'normal';
      applyUiCustomizationToDOM();
      saveCurrentConfig();
    };
  });
  const btnResetUiStudio = document.getElementById('btnResetUiStudioDefaults');
  if (btnResetUiStudio) {
    btnResetUiStudio.onclick = () => {
      state.theme = 'horizon';
      state.accentColor = '';
      state.uiDensity = 'normal';
      state.uiSidebarMode = 'full';
      state.uiCornerMode = 'normal';
      applyUiCustomizationToDOM();
      applyUiScaleToUI(1.0, false);
      saveCurrentConfig();
      showAetherNotification('🎨 Đã khôi phục giao diện, màu nhấn, bố cục và cỡ chữ về mặc định!', 'success', 3200);
    };
  }
  const btnOpenUiStudio = document.getElementById('btnOpenUiStudioSettings');
  if (btnOpenUiStudio) {
    btnOpenUiStudio.onclick = () => {
      document.getElementById('themePickerPopover')?.classList.add('hidden');
      switchMainTab('settings');
      setTimeout(() => {
        document.getElementById('uiCustomizationStudioCard')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 80);
    };
  }
  document.querySelectorAll('.nav-item[data-tab]').forEach((nav) => {
    nav.onclick = () => switchMainTab(nav.dataset.tab);
  });

  // 5 Quick Action Cards on Home
  const qaMap = {
    qaCreateWorld: 'worlds',
    qaJoinServer: 'servers',
    qaAddModPack: 'mods',
    qaGameSettings: 'settings',
    qaUsefulTools: 'tools'
  };
  Object.entries(qaMap).forEach(([id, tab]) => {
    const el = document.getElementById(id);
    if (el) el.onclick = () => switchMainTab(tab);
  });

  // Navigation shortcuts across Home, Sidebar & Right Column
  const btnQuickPlayCfg = document.getElementById('btnQuickPlaySettings');
  if (btnQuickPlayCfg) btnQuickPlayCfg.onclick = () => switchMainTab('play');
  const btnGoSkin = document.getElementById('btnGoSkinStudio');
  if (btnGoSkin) btnGoSkin.onclick = () => switchMainTab('skin');
  const btnExpSkin = document.getElementById('btnExpandSkinStudio');
  if (btnExpSkin) btnExpSkin.onclick = () => switchMainTab('skin');
  const openAccMgr = () => {
    closeSidebarProfilePopover();
    switchMainTab('play');
    setTimeout(() => {
      document.querySelector('#tab-play .auth-switcher-row')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 80);
  };
  const sbProf = document.getElementById('sidebarProfileCard');
  const sbPopover = document.getElementById('sidebarProfilePopover');

  function syncCustomAvatarUI() {
    const hasCustom = Boolean(state.customAvatarDataUrl && /^data:image\//i.test(state.customAvatarDataUrl));
    document.getElementById('btnPopoverResetAvatar')?.classList.toggle('hidden', !hasCustom);
    document.getElementById('btnTabSkinResetAvatar')?.classList.toggle('hidden', !hasCustom);
  }
  window.syncCustomAvatarUI = syncCustomAvatarUI;

  async function handleUploadCustomAvatar() {
    if (typeof window.aetherAPI?.uploadCustomAvatar !== 'function') return;
    const res = await window.aetherAPI.uploadCustomAvatar();
    if (res?.ok && res.dataUrl) {
      state.customAvatarDataUrl = res.dataUrl;
      syncCustomAvatarUI();
      saveCurrentConfig();
      draw2DAvatarFace(currentSkinDataUrl || state.cachedSkinDataUrl);
      renderSidebarProfilePopover();
      showAetherNotification('🖼️ Đã cập nhật ảnh đại diện (Avatar) riêng cho hồ sơ! (Skin 3D trong game vẫn giữ nguyên)', 'success', 4200);
    } else if (res && !res.canceled && res.error) {
      showAetherNotification(`⚠️ ${res.error}`, 'error', 4200);
    }
  }
  window.handleUploadCustomAvatar = handleUploadCustomAvatar;

  function handleResetCustomAvatar() {
    state.customAvatarDataUrl = '';
    syncCustomAvatarUI();
    saveCurrentConfig();
    draw2DAvatarFace(currentSkinDataUrl || state.cachedSkinDataUrl, { forceSkin: true });
    renderSidebarProfilePopover();
    showAetherNotification('✓ Đã khôi phục Avatar hồ sơ theo khuôn mặt Skin 3D hiện tại!', 'success', 3400);
  }
  window.handleResetCustomAvatar = handleResetCustomAvatar;

  async function handleReloadDefaultSkin() {
    preserveOutgoingSkinInCloset('Skin trước khi khôi phục');
    state.selectedSkinPreset = '';
    document.querySelectorAll('#skinPresetBar .skin-preset-chip').forEach((c) => c.classList.remove('active'));
    const targetName = (state.authMode === 'microsoft' && state.msProfile?.name)
      ? state.msProfile.name
      : ((state.authMode === 'aether' && state.cloudProfile?.mcUsername) ? state.cloudProfile.mcUsername : (state.username || 'StevePlayer'));
    await loadCharacterSkin(targetName);
    syncCloudCosmeticsIfActive(`✨ Đã khôi phục Skin 3D chuẩn cho nhân vật "${targetName}"!`);
  }
  window.handleReloadDefaultSkin = handleReloadDefaultSkin;

  function closeSidebarProfilePopover() {
    if (!sbPopover) return;
    sbPopover.classList.add('hidden');
    sbProf?.classList.remove('is-open');
    sbProf?.setAttribute('aria-expanded', 'false');
  }
  window.closeSidebarProfilePopover = closeSidebarProfilePopover;

  function renderSidebarProfilePopover() {
    if (!sbPopover) return;
    const esc = escapeHtml;
    const isMs = Boolean(state.authMode === 'microsoft' && state.msProfile?.name);
    const isCloud = Boolean(state.authMode === 'aether' && state.cloudProfile?.mcUsername);
    const activePlayer = isMs ? state.msProfile.name : (isCloud ? state.cloudProfile.mcUsername : (state.username || 'StevePlayer'));
    const badgeKind = isMs ? 'ms' : (isCloud ? 'cloud' : 'offline');

    const popName = document.getElementById('popoverPlayerName');
    if (popName) popName.textContent = activePlayer;
    const popPill = document.getElementById('popoverAuthPill');
    if (popPill) {
      popPill.dataset.badge = badgeKind;
      popPill.textContent = badgeKind === 'ms' ? '👑 MICROSOFT' : (badgeKind === 'cloud' ? '🛡️ CLOUD' : '👤 OFFLINE');
    }
    const popSub = document.getElementById('popoverSubStatus');
    if (popSub) {
      if (state.authMode === 'microsoft') {
        popSub.textContent = isMs ? `Bản quyền chính hãng • ${state.msProfile.displayName || state.msProfile.name}` : 'Chưa đăng nhập Microsoft — bấm Quản lý để kết nối';
      } else if (state.authMode === 'aether') {
        popSub.textContent = isCloud ? `${state.cloudProfile.loginId || 'Cloud 24/7'} • Đã đồng bộ đám mây` : 'Chưa đăng nhập Cloud — bấm Quản lý để đăng nhập';
      } else {
        popSub.textContent = state.customAvatarDataUrl ? 'Chế độ Offline • Đang dùng ảnh Avatar riêng' : 'Chế độ Offline • Chơi ngay không cần mật khẩu';
      }
    }

    document.querySelectorAll('#popoverModeSwitch .spp-mode-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.popmode === state.authMode);
    });

    const btnLogout = document.getElementById('btnPopoverLogout');
    if (btnLogout) {
      btnLogout.classList.toggle('hidden', !(isCloud || isMs));
    }

    syncCustomAvatarUI();

    const listEl = document.getElementById('popoverAccountsList');
    if (listEl) {
      const rows = [];
      if (state.cloudProfile?.mcUsername) {
        const activeCls = state.authMode === 'aether' ? 'active' : '';
        rows.push(`<div class="spp-acc-row ${activeCls}" data-switch-kind="aether" title="Chuyển sang tài khoản Cloud: ${esc(state.cloudProfile.mcUsername)}">
          <span class="spp-acc-icon is-cloud">🛡️</span>
          <div class="spp-acc-info">
            <strong>${esc(state.cloudProfile.mcUsername)}</strong>
            <small>Cloud 24/7 • ${esc(state.cloudProfile.loginId || 'Đã đăng nhập')}</small>
          </div>
          ${state.authMode === 'aether' ? '<span class="spp-acc-check">✓ Đang dùng</span>' : '<span class="spp-acc-use">Chọn</span>'}
        </div>`);
      }
      if (state.msProfile?.name) {
        const activeCls = state.authMode === 'microsoft' ? 'active' : '';
        rows.push(`<div class="spp-acc-row ${activeCls}" data-switch-kind="microsoft" title="Chuyển sang tài khoản Microsoft: ${esc(state.msProfile.name)}">
          <span class="spp-acc-icon is-ms">👑</span>
          <div class="spp-acc-info">
            <strong>${esc(state.msProfile.name)}</strong>
            <small>Bản quyền Microsoft</small>
          </div>
          ${state.authMode === 'microsoft' ? '<span class="spp-acc-check">✓ Đang dùng</span>' : '<span class="spp-acc-use">Chọn</span>'}
        </div>`);
      }
      const savedOffline = Array.isArray(state.savedAccounts) ? state.savedAccounts : [];
      savedOffline.forEach((acc) => {
        const isCurrent = state.authMode === 'crack' && acc.toLowerCase() === String(state.username || '').toLowerCase();
        const safeAcc = esc(acc);
        rows.push(`<div class="spp-acc-row ${isCurrent ? 'active' : ''}" data-switch-kind="crack" data-accname="${safeAcc}" title="Chuyển sang nhân vật Offline: ${safeAcc}">
          <span class="spp-acc-icon is-offline">👤</span>
          <div class="spp-acc-info">
            <strong>${safeAcc}</strong>
            <small>Nhân vật Offline</small>
          </div>
          <div class="spp-acc-right">
            ${isCurrent ? '<span class="spp-acc-check">✓ Đang dùng</span>' : '<span class="spp-acc-use">Chọn</span>'}
            ${savedOffline.length > 1 ? `<button type="button" class="spp-acc-del" data-deloffline="${safeAcc}" title="Xóa khỏi danh sách lưu">×</button>` : ''}
          </div>
        </div>`);
      });
      listEl.innerHTML = rows.join('');

      listEl.querySelectorAll('.spp-acc-row').forEach((row) => {
        row.onclick = (ev) => {
          const delTarget = ev.target?.closest?.('[data-deloffline]')?.getAttribute('data-deloffline');
          if (delTarget) {
            ev.stopPropagation();
            state.savedAccounts = (state.savedAccounts || []).filter((a) => a !== delTarget);
            renderSavedAccounts();
            renderSidebarProfilePopover();
            saveCurrentConfig();
            return;
          }
          const kind = row.getAttribute('data-switch-kind');
          if (kind === 'aether') {
            setAuthModeUI('aether');
            showAetherNotification(`🛡️ Đã chuyển sang tài khoản Cloud "${state.cloudProfile?.mcUsername}"!`, 'success', 2800);
          } else if (kind === 'microsoft') {
            setAuthModeUI('microsoft');
            showAetherNotification(`👑 Đã chuyển sang tài khoản Microsoft "${state.msProfile?.name}"!`, 'success', 2800);
          } else if (kind === 'crack') {
            const chosen = row.getAttribute('data-accname') || 'StevePlayer';
            state.username = chosen;
            state.selectedSkinPreset = '';
            const uInp = document.getElementById('usernameInput');
            if (uInp) uInp.value = chosen;
            setAuthModeUI('crack');
            renderSavedAccounts();
            showAetherNotification(`👤 Đã chuyển nhanh sang nhân vật Offline "${chosen}"!`, 'success', 2800);
          }
          renderSidebarProfilePopover();
        };
      });
    }
  }
  window.renderSidebarProfilePopover = renderSidebarProfilePopover;

  function toggleSidebarProfilePopover(forceState) {
    if (!sbProf || !sbPopover) {
      openAccMgr();
      return;
    }
    const willOpen = typeof forceState === 'boolean' ? forceState : sbPopover.classList.contains('hidden');
    if (!willOpen) {
      closeSidebarProfilePopover();
      return;
    }
    const rect = sbProf.getBoundingClientRect();
    const popW = Math.min(340, Math.max(296, sbPopover.offsetWidth || 320));
    const maxLeft = Math.max(12, (window.innerWidth || 1280) - popW - 14);
    const preferredLeft = rect.left > (window.innerWidth || 1280) * 0.45
      ? Math.round(rect.right - popW)
      : Math.round(rect.left);
    sbPopover.style.left = `${Math.max(12, Math.min(maxLeft, preferredLeft))}px`;
    sbPopover.style.top = `${Math.round(rect.bottom + 8)}px`;
    renderSidebarProfilePopover();
    sbPopover.classList.remove('hidden');
    sbProf.classList.add('is-open');
    sbProf.setAttribute('aria-expanded', 'true');
    draw2DAvatarFace(currentSkinDataUrl || state.cachedSkinDataUrl);
  }

  if (sbProf) {
    sbProf.onclick = (e) => {
      e.stopPropagation();
      toggleSidebarProfilePopover();
    };
    sbProf.onkeydown = (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        toggleSidebarProfilePopover();
      } else if (e.key === 'Escape') {
        closeSidebarProfilePopover();
      }
    };
  }
  if (sbPopover) {
    sbPopover.addEventListener('click', (e) => e.stopPropagation());
    document.addEventListener('click', (e) => {
      if (!sbPopover.classList.contains('hidden') && !sbPopover.contains(e.target) && !sbProf?.contains(e.target)) {
        closeSidebarProfilePopover();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !sbPopover.classList.contains('hidden')) {
        closeSidebarProfilePopover();
      }
    });
    document.getElementById('btnPopoverAvatarClick')?.addEventListener('click', handleUploadCustomAvatar);
    document.getElementById('btnPopoverUploadAvatar')?.addEventListener('click', handleUploadCustomAvatar);
    document.getElementById('btnPopoverResetAvatar')?.addEventListener('click', handleResetCustomAvatar);
    document.getElementById('btnPopoverReloadSkin')?.addEventListener('click', handleReloadDefaultSkin);
    document.getElementById('btnPopoverOpenSkin')?.addEventListener('click', () => {
      closeSidebarProfilePopover();
      switchMainTab('skin');
    });
    document.getElementById('btnPopoverManageAcc')?.addEventListener('click', openAccMgr);
    document.getElementById('btnPopoverLogout')?.addEventListener('click', () => {
      if (state.authMode === 'aether' && state.cloudProfile) {
        document.getElementById('btnAetherLogout')?.click();
      } else if (state.authMode === 'microsoft' && state.msProfile) {
        document.getElementById('btnMsLogout')?.click();
      } else if (state.cloudProfile) {
        document.getElementById('btnAetherLogout')?.click();
      } else if (state.msProfile) {
        document.getElementById('btnMsLogout')?.click();
      }
      renderSidebarProfilePopover();
    });
    document.querySelectorAll('#popoverModeSwitch .spp-mode-btn').forEach((btn) => {
      btn.onclick = () => {
        const m = btn.dataset.popmode || 'crack';
        setAuthModeUI(m);
        renderSidebarProfilePopover();
        if ((m === 'aether' && !state.cloudProfile?.mcUsername) || (m === 'microsoft' && !state.msProfile?.name)) {
          openAccMgr();
        }
      };
    });
    const quickOffInp = document.getElementById('popoverQuickOfflineInput');
    const btnQuickOffAdd = document.getElementById('btnPopoverAddOffline');
    const submitQuickOffline = () => {
      const val = (quickOffInp?.value || '').trim().replace(/[^a-zA-Z0-9_]/g, '');
      if (val.length < 3 || val.length > 16) {
        showAetherNotification('⚠️ Tên nhân vật cần từ 3–16 ký tự chữ/số/gạch dưới.', 'error', 3200);
        return;
      }
      if (!Array.isArray(state.savedAccounts)) state.savedAccounts = [];
      if (!state.savedAccounts.some((a) => a.toLowerCase() === val.toLowerCase())) {
        state.savedAccounts.unshift(val);
      }
      state.username = val;
      state.selectedSkinPreset = '';
      const uInp = document.getElementById('usernameInput');
      if (uInp) uInp.value = val;
      if (quickOffInp) quickOffInp.value = '';
      setAuthModeUI('crack');
      renderSavedAccounts();
      renderSidebarProfilePopover();
      saveCurrentConfig();
      showAetherNotification(`✓ Đã thêm & chuyển sang nhân vật Offline "${val}"!`, 'success', 3000);
    };
    if (btnQuickOffAdd) btnQuickOffAdd.onclick = submitQuickOffline;
    if (quickOffInp) quickOffInp.onkeydown = (e) => { if (!e.isComposing && e.keyCode !== 229 && e.key === 'Enter') submitQuickOffline(); };
  }

  const btnGoAcc = document.getElementById('btnGoAccountManager');
  if (btnGoAcc) btnGoAcc.onclick = openAccMgr;

  // Home account card: switch Cloud / Offline / Microsoft via the real auth tab buttons
  const authTabMap = { aether: 'tabBtnAether', crack: 'tabBtnCrack', microsoft: 'tabBtnMicrosoft' };
  document.querySelectorAll('#homeAuthModeSwitch .acc-mode-btn').forEach((b) => {
    b.onclick = () => document.getElementById(authTabMap[b.dataset.authmode])?.click();
  });
  const btnMsAct = document.getElementById('btnMsCardAction');
  if (btnMsAct) {
    btnMsAct.onclick = () => {
      const isMsLogged = state.authMode === 'microsoft' && state.msProfile?.name;
      if (state.authMode === 'microsoft' && !isMsLogged) {
        document.getElementById('btnMsLogin')?.click();
      } else if (state.authMode === 'crack') {
        switchMainTab('skin');
      } else {
        openAccMgr();
      }
    };
  }
  const homeQuickName = document.getElementById('homeQuickUsername');
  const realNameInput = document.getElementById('usernameInput');
  if (homeQuickName && realNameInput) {
    homeQuickName.oninput = () => {
      realNameInput.value = homeQuickName.value;
      realNameInput.dispatchEvent(new Event('input'));
    };
    homeQuickName.onkeydown = (e) => { if (!e.isComposing && e.keyCode !== 229 && e.key === 'Enter') document.getElementById('btnHomeSaveName')?.click(); };
  }
  const btnHomeSaveName = document.getElementById('btnHomeSaveName');
  if (btnHomeSaveName) {
    btnHomeSaveName.onclick = () => {
      const name = (homeQuickName?.value || '').trim();
      if (name.length < 3) {
        showAetherNotification('⚠️ Tên nhân vật Offline cần từ 3–16 ký tự.', 'error', 3000);
        return;
      }
      document.getElementById('btnSaveAccount')?.click();
      showAetherNotification(`✓ Đã lưu tên Offline "${name}" vào danh sách tài khoản.`, 'success', 2800);
    };
  }

  const btnLearnMore = document.getElementById('btnSidebarLearnMore');
  if (btnLearnMore) btnLearnMore.onclick = () => switchMainTab('mods');
  const btnViewAllW = document.getElementById('btnHomeViewAllWorlds');
  if (btnViewAllW) btnViewAllW.onclick = () => switchMainTab('worlds');
  const btnWorldsNew = document.getElementById('btnWorldsCreateNew');
  if (btnWorldsNew) {
    btnWorldsNew.onclick = () => {
      if (typeof window.openQuickWorldModal === 'function') {
        window.openQuickWorldModal(null);
      } else {
        switchMainTab('home');
        document.getElementById('btnLaunch')?.click();
      }
    };
  }

  // Titlebar Search Input (#globalSearchInput)
  const globalSearch = document.getElementById('globalSearchInput');
  if (globalSearch) {
    globalSearch.onkeydown = (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') {
        const q = globalSearch.value.trim();
        if (!q) return;
        if (/^1\.\d+/.test(q)) {
          switchMainTab('play');
          const verInp = document.getElementById('versionSearchInput');
          if (verInp) {
            verInp.value = q;
            renderFullVersionTable(q);
          }
        } else {
          switchMainTab('mods');
          const modInp = document.getElementById('modSearchInput');
          if (modInp) modInp.value = q;
          if (typeof loadModrinthStore === 'function') loadModrinthStore(false);
        }
      }
    };
  }

  // Titlebar Notification Popover (real data: launcher update check + launch status)
  const btnNotif = document.getElementById('btnTopNotifications');
  const notifPop = document.getElementById('topNotifPopover');
  const notifBadge = document.getElementById('topNotifBadge');
  const notifList = document.getElementById('topNotifList');
  const setNotifCount = (n) => {
    if (!notifBadge) return;
    notifBadge.textContent = String(n);
    notifBadge.style.display = n > 0 ? '' : 'none';
  };
  setNotifCount(0);
  window.pushTopNotification = (text) => {
    if (!notifList || !text) return;
    const item = document.createElement('div');
    item.className = 'notif-pop-item';
    item.textContent = text;
    notifList.prepend(item);
    while (notifList.children.length > 8) notifList.lastElementChild.remove();
    if (notifPop && notifPop.classList.contains('hidden')) {
      setNotifCount((parseInt(notifBadge?.textContent || '0', 10) || 0) + 1);
    }
  };
  if (btnNotif && notifPop) {
    btnNotif.onclick = (e) => {
      e.stopPropagation();
      notifPop.classList.toggle('hidden');
      if (!notifPop.classList.contains('hidden')) setNotifCount(0);
    };
    document.addEventListener('click', (e) => {
      if (!notifPop.classList.contains('hidden') && !notifPop.contains(e.target) && !btnNotif.contains(e.target)) {
        notifPop.classList.add('hidden');
      }
    });
  }
  const btnNotifUpd = document.getElementById('btnNotifCheckUpdate');
  // Titlebar quick theme picker (swatches are .ts-chip, so setTheme() keeps them in sync with Settings)
  const btnThemePick = document.getElementById('btnThemePicker');
  const themePop = document.getElementById('themePickerPopover');
  const btnScalePick = document.getElementById('btnFontScalePicker');
  const scalePop = document.getElementById('fontScalePopover');
  if (btnThemePick && themePop) {
    btnThemePick.onclick = (e) => {
      e.stopPropagation();
      notifPop?.classList.add('hidden');
      scalePop?.classList.add('hidden');
      themePop.classList.toggle('hidden');
    };
    document.addEventListener('click', (e) => {
      if (!themePop.classList.contains('hidden') && !themePop.contains(e.target) && !btnThemePick.contains(e.target)) {
        themePop.classList.add('hidden');
      }
    });
  }
  if (btnScalePick && scalePop) {
    btnScalePick.onclick = (e) => {
      e.stopPropagation();
      notifPop?.classList.add('hidden');
      themePop?.classList.add('hidden');
      scalePop.classList.toggle('hidden');
    };
    document.addEventListener('click', (e) => {
      if (!scalePop.classList.contains('hidden') && !scalePop.contains(e.target) && !btnScalePick.contains(e.target)) {
        scalePop.classList.add('hidden');
      }
    });
  }
  document.querySelectorAll('[data-uiscale]').forEach((btn) => {
    btn.onclick = () => {
      const val = Number(btn.dataset.uiscale) || 1.0;
      applyUiScaleToUI(val, true);
      scalePop?.classList.add('hidden');
    };
  });
  window.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const steps = [0.9, 1.0, 1.08, 1.15, 1.25];
    const cur = Number(state.uiScale) || 1.0;
    if (e.key === '=' || e.key === '+') {
      e.preventDefault();
      const next = steps.find((v) => v > cur + 0.015) || 1.25;
      applyUiScaleToUI(next, true);
    } else if (e.key === '-' || e.key === '_') {
      e.preventDefault();
      const prev = [...steps].reverse().find((v) => v < cur - 0.015) || 0.9;
      applyUiScaleToUI(prev, true);
    } else if (e.key === '0') {
      e.preventDefault();
      applyUiScaleToUI(1.0, true);
    }
  });
  if (btnNotifUpd) {
    btnNotifUpd.onclick = () => {
      if (notifPop) notifPop.classList.add('hidden');
      checkAndPromptLauncherUpdate(true);
    };
  }

  const btnGoModStore = document.getElementById('btnGoModStore');
  if (btnGoModStore) btnGoModStore.onclick = () => switchMainTab('mods');
  const btnBanWorlds = document.getElementById('btnBannerWorlds');
  if (btnBanWorlds) btnBanWorlds.onclick = () => switchMainTab('worlds');
  document.querySelectorAll('#ramPresetBar .ram-pill-btn[data-ram]').forEach((btn) => {
    btn.classList.toggle('active', parseInt(btn.dataset.ram, 10) === state.ramGB);
    btn.onclick = () => {
      state.ramGB = parseInt(btn.dataset.ram, 10);
      ramSlider.value = state.ramGB;
      document.getElementById('ramValueDisplay').textContent = `${state.ramGB} GB`;
      document.querySelectorAll('#ramPresetBar .ram-pill-btn').forEach((b) => b.classList.toggle('active', b === btn));
      document.getElementById('btnRamAuto')?.classList.remove('active');
      updateSummaryUI();
      saveCurrentConfig();
    };
  });
  const btnRamAuto = document.getElementById('btnRamAuto');
  if (btnRamAuto) {
    btnRamAuto.onclick = () => {
      if (typeof window.applySmartRamCoachRecommendation === 'function') {
        window.applySmartRamCoachRecommendation(true);
        return;
      }
      const autoRam = Math.min(8, Math.max(3, Math.round((state.totalMemGB || 8) * 0.45)));
      state.ramGB = autoRam;
      ramSlider.value = state.ramGB;
      document.getElementById('ramValueDisplay').textContent = `${state.ramGB} GB`;
      updateSummaryUI();
      btnRamAuto.classList.add('active');
      showAetherNotification(`⚙️ Tự động chọn ${autoRam} GB RAM (≈45% của ${state.totalMemGB} GB trên máy).`, 'info', 2800);
      saveCurrentConfig();
    };
  }
  const btnBanShots = document.getElementById('btnBannerScreenshots');
  if (btnBanShots) {
    btnBanShots.onclick = () => {
      if (typeof window.openScreenshotsGalleryModal === 'function') {
        window.openScreenshotsGalleryModal();
      } else {
        window.aetherAPI.openSubFolder(state.gameDir, 'screenshots');
      }
    };
  }
  const btnOpenMig = document.getElementById('btnOpenMigrateModal');
  if (btnOpenMig && typeof openLauncherMigrateModal === 'function') btnOpenMig.onclick = () => openLauncherMigrateModal();
  const btnQuickVerDir = document.getElementById('btnQuickOpenVersions');
  if (btnQuickVerDir) btnQuickVerDir.onclick = () => window.aetherAPI.openSubFolder(state.gameDir, 'versions');

    const btnElytra = document.getElementById('btnToggleElytra');
  if (btnElytra) {
    btnElytra.onclick = async () => {
      state.backEquipment = state.backEquipment === 'elytra' ? 'cape' : 'elytra';
      if (state.backEquipment === 'elytra' && state.capeType === 'none') state.capeType = 'mojang';
      if (skinViewer?.playerObject) {
        skinViewer.playerObject.rotation.y = state.backEquipment === 'elytra' ? Math.PI * 0.78 : 0;
      }
      await applyCapeToViewer(state.capeType);
      document.getElementById('statusText').textContent = state.backEquipment === 'elytra'
        ? '✓ Đã đeo Cánh cứng Elytra 3D (Xoay lưng 3/4 để xem trọn bộ cánh)!'
        : '✓ Đã chuyển sang chế độ Áo choàng (Cape 3D).';
    };
  }
  let idleGpuTimer = null;
  const scheduleIdleGpuPause = (delayMs = 2200) => {
    if (idleGpuTimer) clearTimeout(idleGpuTimer);
    idleGpuTimer = setTimeout(() => {
      if (skinViewer && !skinViewer.autoRotate && !stageElForGpu?.matches(':hover')) {
        skinViewer.render();
        skinViewer.renderPaused = true;
      }
    }, delayMs);
  };
  const stageElForGpu = document.getElementById('webglStageWrap');
  if (stageElForGpu) {
    stageElForGpu.addEventListener('mouseenter', () => {
      if (idleGpuTimer) clearTimeout(idleGpuTimer);
      if (skinViewer) skinViewer.renderPaused = false;
    });
    stageElForGpu.addEventListener('mouseleave', () => {
      if (skinViewer && !skinViewer.autoRotate) {
        skinViewer.render();
        skinViewer.renderPaused = true;
      }
    });
  }
  window.addEventListener('blur', () => {
    if (skinViewer) {
      skinViewer.render();
      skinViewer.renderPaused = true;
    }
  });
  window.addEventListener('focus', () => {
    if (state.launchPhase !== 'playing') {
      document.documentElement.classList.remove('is-gameplay-hibernated');
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (skinViewer && document.hidden) {
      skinViewer.renderPaused = true;
    }
  });
  scheduleIdleGpuPause(2500);
  const btnStageFx = document.getElementById('btnStageBgFx');
  const stageWrapEl = document.getElementById('webglStageWrap');
  if (btnStageFx && stageWrapEl) {
    const modes = [
      { id: 'stars', cls: 'stage-bg-stars', label: 'Sao Đêm' },
      { id: 'aurora', cls: 'stage-bg-aurora', label: 'Cực Quang' },
      { id: 'daylight', cls: 'stage-bg-daylight', label: 'Ban Ngày' }
    ];
    btnStageFx.onclick = () => {
      const idx = modes.findIndex((m) => m.id === (state.stageBgMode || 'stars'));
      const next = modes[(idx + 1) % modes.length];
      state.stageBgMode = next.id;
      stageWrapEl.classList.remove('stage-bg-stars', 'stage-bg-aurora', 'stage-bg-daylight');
      stageWrapEl.classList.add(next.cls);
      setBtnControlLabel(btnStageFx, next.label);
    };
  }
  const btnOuter = document.getElementById('btnToggleOuterLayer');
  if (btnOuter) {
    btnOuter.onclick = () => {
      state.outerLayerVisible = !state.outerLayerVisible;
      btnOuter.classList.toggle('active', state.outerLayerVisible);
      setBtnControlLabel(btnOuter, state.outerLayerVisible ? 'Lớp Áo 3D: BẬT' : 'Lớp Áo 3D: TẮT');
      if (skinViewer?.playerObject?.skin) {
        skinViewer.playerObject.skin.setOuterLayerVisible(state.outerLayerVisible);
        skinViewer.render();
      }
    };
  }
  document.querySelectorAll('#winResolutionBar .res-pill-btn').forEach((btn) => {
    const isAct = btn.dataset.res === (state.winResolution || '1280x720');
    btn.classList.toggle('active', isAct);
    if (isAct) {
      const resBadge = document.getElementById('settingsResBadge');
      if (resBadge) resBadge.textContent = btn.textContent;
    }
    btn.onclick = () => {
      state.winResolution = btn.dataset.res;
      document.querySelectorAll('#winResolutionBar .res-pill-btn').forEach((b) => b.classList.toggle('active', b === btn));
      const resBadge = document.getElementById('settingsResBadge');
      if (resBadge) resBadge.textContent = btn.textContent;
      saveCurrentConfig();
    };
  });
  const btnPingAll = document.getElementById('btnPingAllServers');
  if (btnPingAll) btnPingAll.onclick = () => { if (typeof pingAllFavoriteServers === 'function') pingAllFavoriteServers(); };
  const btnSyncSrvDat = document.getElementById('btnSyncServersDat');
  if (btnSyncSrvDat) btnSyncSrvDat.onclick = () => { if (typeof window.syncServersWithGameDat === 'function') window.syncServersWithGameDat(false); };
  document.querySelectorAll('#modQuickCategoryBar .mqt-chip').forEach((chip) => {
    chip.onclick = () => {
      document.querySelectorAll('#modQuickCategoryBar .mqt-chip').forEach((c) => c.classList.toggle('active', c === chip));
      const targetType = chip.dataset.mtype || 'mod';
      state.activeModStoreType = targetType;
      state.modCategory = chip.dataset.mcat || '';
      document.querySelectorAll('.mtype-btn[data-ptype]').forEach((b) => b.classList.toggle('active', b.dataset.ptype === targetType));
      const searchIn = document.getElementById('modSearchInput');
      if (searchIn) searchIn.value = chip.dataset.mquery || '';
      loadModrinthStore(false);
    };
  });
  const btnMoreModCats = document.getElementById('btnToggleMoreModCats');
  const moreCatsDrawer = document.getElementById('modMoreCatsDrawer');
  if (btnMoreModCats && moreCatsDrawer) {
    btnMoreModCats.onclick = () => {
      const isHidden = moreCatsDrawer.classList.toggle('hidden');
      btnMoreModCats.classList.toggle('active', !isHidden);
      btnMoreModCats.textContent = isHidden ? '+ Bộ lọc khác (10) ▾' : '▲ Thu gọn bộ lọc';
    };
  }
  document.querySelectorAll('#fullVerFilterBar [data-vfilter]').forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll('#fullVerFilterBar [data-vfilter]').forEach((b) => b.classList.toggle('active', b === btn));
      state.fullVersionFilter = btn.dataset.vfilter || 'all';
      renderFullVersionTable(document.getElementById('versionSearchInput')?.value || '');
    };
  });
  document.querySelectorAll('#modSortBar [data-msort]').forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll('#modSortBar [data-msort]').forEach((b) => b.classList.toggle('active', b === btn));
      state.modSortBy = btn.dataset.msort || 'downloads';
      loadModrinthStore(false);
    };
  });
  const btnModAllVer = document.getElementById('btnToggleModAllVersions');
  if (btnModAllVer) {
    btnModAllVer.onclick = () => {
      state.modAllVersions = !state.modAllVersions;
      updateSummaryUI();
      loadModrinthStore(false);
    };
  }
  setInterval(async () => {
    if (document.hidden || state.launchPhase === 'playing') return;
    const activeId = document.querySelector('.main-stage > .tab-panel.active')?.id || '';
    if (activeId !== 'tab-home' && activeId !== 'tab-play' && activeId !== 'tab-settings') return;
    try {
      const info = await window.aetherAPI.getSystemInfo();
      if (info && info.totalMemGB) {
        updateSystemTelemetryUI(info);
      }
    } catch (_) {}
  }, 30000);
  const btnRot = document.getElementById('btnToggleRotate');
  if (btnRot) {
    btnRot.onclick = () => {
      if (!skinViewer) return;
      skinViewer.autoRotate = !skinViewer.autoRotate;
      if (skinViewer.autoRotate) skinViewer.renderPaused = false;
      btnRot.classList.toggle('active', skinViewer.autoRotate);
      scheduleIdleGpuPause(2500);
    };
  }
  const btnCam = document.getElementById('btnResetCam');
  if (btnCam) {
    btnCam.onclick = () => {
      if (!skinViewer) return;
      if (skinViewer.playerObject) skinViewer.playerObject.rotation.y = 0;
      skinViewer.renderPaused = false;
      resizeAndFrame3DSkinViewer(true);
      scheduleIdleGpuPause(2000);
    };
  }
  document.querySelectorAll('#skinPresetBar .skin-preset-chip').forEach((chip) => {
    chip.onclick = async () => {
      document.querySelectorAll('#skinPresetBar .skin-preset-chip').forEach((c) => c.classList.toggle('active', c === chip));
      state.selectedSkinPreset = chip.dataset.skinpreset;
      await loadCharacterSkin(chip.dataset.skinpreset);
      saveCurrentConfig();
      syncCloudCosmeticsIfActive(`👕 Đã áp dụng Skin 3D (${chip.textContent}) & đồng bộ lên tài khoản Cloud!`);
    };
  });

  document.querySelectorAll('.wp-chip').forEach((wp) => {
    // Show each wallpaper as a small thumbnail swatch (label kept for tooltip / active matching)
    wp.style.setProperty('--wp-thumb', `url('${wp.dataset.wp}')`);
    wp.title = `Hình nền: ${wp.textContent.trim()}`;
    wp.onclick = () => {
      applyHeroWallpaper(wp.dataset.wp, wp.textContent.trim());
    };
  });

  document.querySelectorAll('.pose-btn').forEach((btn) => { btn.onclick = () => setPose(btn.dataset.pose); });
  document.querySelectorAll('.wt-model-btn').forEach((btn) => {
    btn.onclick = () => {
      state.skinModel = btn.dataset.model;
      document.querySelectorAll('.wt-model-btn').forEach((b) => b.classList.toggle('active', b === btn));
      if (skinViewer && currentSkinDataUrl) skinViewer.loadSkin(currentSkinDataUrl, { model: state.skinModel });
      saveCurrentConfig();
      syncCloudCosmeticsIfActive(`✓ Đã chuyển kiểu tay sang ${state.skinModel === 'slim' ? 'Slim 3px (Alex)' : 'Classic 4px (Steve)'}!`);
    };
  });
  document.querySelectorAll('#capeSelectorBar .cape-chip').forEach((chip) => {
    chip.onclick = () => {
      applyCapeToViewer(chip.dataset.cape);
      saveCurrentConfig();
      syncCloudCosmeticsIfActive(`🦸 Đã cập nhật Áo choàng (${chip.textContent}) cho nhân vật!`);
    };
  });

  async function applyUploadedLocalSkinDataUrl(rawDataUrl, skinLabel = 'Skin tải lên', customSuccessMsg = '') {
    if (!rawDataUrl) return;
    preserveOutgoingSkinInCloset();
    const normUrl = typeof convertSkinTo64x64DataUrl === 'function'
      ? await convertSkinTo64x64DataUrl(rawDataUrl)
      : rawDataUrl;
    currentSkinDataUrl = normUrl;
    state.cachedSkinDataUrl = normUrl;
    state.selectedSkinPreset = '';
    document.querySelectorAll('#skinPresetBar .skin-preset-chip').forEach((c) => c.classList.remove('active'));
    saveCurrentConfig();
    if (skinViewer) {
      try {
        skinViewer.renderPaused = false;
        await skinViewer.loadSkin(normUrl, { model: state.skinModel });
        skinViewer.render();
        scheduleIdleGpuPause(2500);
      } catch (_) {}
    }
    draw2DAvatarFace(normUrl);
    rememberSkinInCloset(normUrl, skinLabel);
    if (state.authMode === 'aether' && state.cloudProfile?.accountId) {
      syncCloudCosmeticsIfActive(customSuccessMsg || '🎉 Đã tải ảnh Skin (.PNG) lên nhân vật 3D & lưu lên BlockWay Cloud!');
    } else if (typeof showAetherNotification === 'function') {
      showAetherNotification(customSuccessMsg || '🎉 Đã tải & mặc ảnh Skin (.PNG) từ máy lên nhân vật 3D!', 'success', 4200);
    }
  }

  window.applyExternalSkinDataUrl = async (rawDataUrl, skinLabel = 'Skin 3D') => {
    await applyUploadedLocalSkinDataUrl(rawDataUrl, skinLabel, `👕 Đã mặc mẫu "${skinLabel}" lên nhân vật 3D!`);
  };

  document.getElementById('btnUploadSkinPng').onclick = async () => {
    const res = await window.aetherAPI.uploadLocalSkin(state.gameDir, getActiveSkinOwnerName());
    if (res?.ok && res.dataUrl) {
      await applyUploadedLocalSkinDataUrl(res.dataUrl, 'Skin từ máy');
    } else if (res && !res.canceled && res.error && typeof showAetherNotification === 'function') {
      showAetherNotification(`⚠️ ${res.error}`, 'error', 4500);
    }
  };

  const stageDropTarget = document.getElementById('webglStageWrap');
  if (stageDropTarget && stageDropTarget.dataset.hzlDropBound !== '1') {
    stageDropTarget.dataset.hzlDropBound = '1';
    stageDropTarget.addEventListener('dragover', (ev) => {
      ev.preventDefault();
      stageDropTarget.classList.add('is-dragover');
    });
    stageDropTarget.addEventListener('dragleave', (ev) => {
      if (!stageDropTarget.contains(ev.relatedTarget)) {
        stageDropTarget.classList.remove('is-dragover');
      }
    });
    stageDropTarget.addEventListener('drop', (ev) => {
      ev.preventDefault();
      stageDropTarget.classList.remove('is-dragover');
      const file = [...(ev.dataTransfer?.files || [])].find(
        (f) => f && (f.type === 'image/png' || /\.png$/i.test(f.name || ''))
      );
      if (!file) {
        if (typeof showAetherNotification === 'function') {
          showAetherNotification('⚠️ Vui lòng thả file ảnh Skin định dạng .PNG (64×64 hoặc 64×32).', 'error', 4000);
        }
        return;
      }
      const reader = new FileReader();
      reader.onload = async () => {
        const dataUrl = String(reader.result || '');
        if (!/^data:image\/png;base64,/i.test(dataUrl)) return;
        let finalUrl = dataUrl;
        if (typeof window.aetherAPI?.saveLocalSkinDataUrl === 'function') {
          const saveRes = await window.aetherAPI.saveLocalSkinDataUrl(state.gameDir, getActiveSkinOwnerName(), dataUrl);
          if (!saveRes?.ok) {
            if (typeof showAetherNotification === 'function') {
              showAetherNotification(`⚠️ ${saveRes?.error || 'Không lưu được file Skin PNG.'}`, 'error', 4500);
            }
            return;
          }
          if (saveRes.dataUrl) finalUrl = saveRes.dataUrl;
        }
        const shortLabel = (file.name || 'Skin thả vào').replace(/\.png$/i, '').slice(0, 32) || 'Skin thả vào';
        await applyUploadedLocalSkinDataUrl(finalUrl, shortLabel, `🎉 Đã mặc Skin "${shortLabel}.png" vừa kéo thả!`);
      };
      reader.readAsDataURL(file);
    });
  }
  document.getElementById('btnTabSkinUploadAvatar')?.addEventListener('click', handleUploadCustomAvatar);
  document.getElementById('btnTabSkinResetAvatar')?.addEventListener('click', handleResetCustomAvatar);
  document.getElementById('btnTabSkinReloadDefault')?.addEventListener('click', handleReloadDefaultSkin);
  syncCustomAvatarUI();

  // v40.8: custom cape upload / remove (shown in-game via CustomSkinLoader LocalSkin/capes)
  const capeOwnerName = () => getActiveSkinOwnerName();
  const btnUploadCape = document.getElementById('btnUploadCapePng');
  if (btnUploadCape) {
    btnUploadCape.onclick = async () => {
      const res = await window.aetherAPI.uploadLocalCape?.(state.gameDir, capeOwnerName());
      if (res?.ok && res.dataUrl) {
        state.customCapeDataUrl = res.dataUrl;
        syncCustomCapeChip();
        await applyCapeToViewer('custom');
        saveCurrentConfig();
        showAetherNotification('🦸 Đã lưu Áo choàng riêng! Bật "🤝 Đồng Bộ Để Bạn Bè Thấy Đúng Skin" để thấy áo choàng trong game (Offline / LAN).', 'success', 5000);
      } else if (res && !res.canceled) {
        showAetherNotification(`⚠️ ${res.error || 'Không lưu được áo choàng.'}`, 'error', 5000);
      }
    };
  }
  const btnRemoveCape = document.getElementById('btnRemoveCustomCape');
  if (btnRemoveCape) {
    btnRemoveCape.onclick = async () => {
      await window.aetherAPI.removeLocalCape?.(state.gameDir, capeOwnerName());
      state.customCapeDataUrl = '';
      syncCustomCapeChip();
      if (state.capeType === 'custom') await applyCapeToViewer('none');
      saveCurrentConfig();
      showAetherNotification('🗑️ Đã gỡ Áo choàng riêng.', 'success', 3000);
    };
  }
  refreshCustomCapeFromDisk();
  renderSkinCloset();

  document.querySelectorAll('.core-tab-btn').forEach((btn) => { btn.onclick = () => setCore(btn.dataset.core); });
  document.querySelectorAll('.vtype-btn[data-vtype]').forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll('.vtype-btn[data-vtype]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active'); state.versionFilter = btn.dataset.vtype;
      renderVersionOptions(); refreshLoaderBuilds();
    };
  });

  document.getElementById('versionSelect').onchange = async (e) => {
    state.selectedVersion = e.target.value;
    renderQuickVersionGrid();
    await refreshLoaderBuilds(); updateSummaryUI(); saveCurrentConfig();
    if (isRustCoreName(state.selectedCore) && !isRustHorizonVer(state.selectedVersion)) {
      showAetherNotification(
        `⚡ Bản ${state.selectedVersion} (< 1.16.5) chạy chế độ Horizon Hybrid. Toàn bộ 29 bản từ 1.16.5 → 1.21.11 → 26.3 chạy trực tiếp bằng Nhân Horizon Rust đã tuỳ biến trên GitHub của chúng ta!`,
        'info',
        5500
      );
    }
  };
  document.getElementById('loaderVersionSelect').onchange = async (e) => {
    const val = e.target.value;
    if (val === 'horizon-port-jars') {
      const fallbackVal = state.selectedLoaderVersion && !['horizon-upgrade-core', 'horizon-port-jars'].includes(state.selectedLoaderVersion)
        ? state.selectedLoaderVersion
        : 'horizon-auto';
      if ([...selEl.options].some((o) => o.value === fallbackVal)) selEl.value = fallbackVal;
      if (typeof switchMainTab === 'function') switchMainTab('mods');
      if (typeof window.openHorizonRustModStudio === 'function') {
        await window.openHorizonRustModStudio(false);
      }
      return;
    }
    if (val === 'horizon-upgrade-core') {
      const selEl = e.target;
      const fallbackVal = state.selectedLoaderVersion && state.selectedLoaderVersion !== 'horizon-upgrade-core'
        ? state.selectedLoaderVersion
        : 'horizon-auto';
      if ([...selEl.options].some((o) => o.value === fallbackVal)) selEl.value = fallbackVal;
      showAetherNotification('🦀 Đang kiểm tra & nâng cấp Nhân BlockWay Rust mới nhất từ GitHub...', 'info', 4500);
      try {
        const upRes = await window.aetherAPI.upgradeHorizonEngine(state.gameDir, true);
        if (upRes?.ok) {
          showAetherNotification(
            upRes.message || '🦀 Đã đồng bộ Nhân BlockWay Rust mới nhất từ GitHub!',
            'success',
            6000
          );
          await refreshLoaderBuilds();
          updateSummaryUI();
        } else {
          showAetherNotification(
            upRes?.message || upRes?.error || '⏳ GitHub Actions đang biên dịch bản mới, vui lòng thử lại sau ít phút!',
            'info',
            6000
          );
        }
      } catch (err) {
        showAetherNotification(`⚠ Lỗi nâng cấp Nhân Rust: ${err.message || err}`, 'error', 5500);
      }
      return;
    }
    if (val === 'horizon-switch-26.3' || val === 'horizon-switch-1.21.11') {
      const nextVer = val === 'horizon-switch-1.21.11' ? '1.21.11' : '26.3';
      state.selectedVersion = nextVer;
      const vs = document.getElementById('versionSelect');
      if (vs) {
        if (![...vs.options].some((o) => o.value === nextVer)) {
          const opt = document.createElement('option');
          opt.value = nextVer;
          opt.textContent = `Minecraft ${nextVer}`;
          vs.prepend(opt);
        }
        vs.value = nextVer;
      }
      renderQuickVersionGrid();
      await refreshLoaderBuilds();
      updateSummaryUI();
      saveCurrentConfig();
      return;
    }
    state.selectedLoaderVersion = val;
    updateSummaryUI();
    saveCurrentConfig();
  };
  document.getElementById('versionSearchInput').oninput = (e) => renderFullVersionTable(e.target.value);

  const bFps1 = document.getElementById('btnOneClickFpsBoost'); if (bFps1) bFps1.onclick = (e) => runOneClickFpsBoost(e.currentTarget);
  const bFps2 = document.getElementById('btnStoreFpsBoost'); if (bFps2) bFps2.onclick = (e) => runOneClickFpsBoost(e.currentTarget);

  // v40.8: scope to Mod-store type tabs only — Worlds/Packs sub-tabs share the .mtype-btn class
  document.querySelectorAll('.mtype-btn[data-ptype]').forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll('.mtype-btn[data-ptype]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.activeModStoreType = btn.dataset.ptype;
      state.modCategory = '';
      const searchIn = document.getElementById('modSearchInput');
      if (searchIn) searchIn.value = '';
      document.querySelectorAll('#modQuickCategoryBar .mqt-chip').forEach((c, idx) => c.classList.toggle('active', idx === 0 && state.activeModStoreType === 'mod'));
      loadModrinthStore(false);
    };
  });
  document.getElementById('btnSearchModrinth').onclick = () => loadModrinthStore(false);
  document.getElementById('modSearchInput').onkeydown = (e) => { if (!e.isComposing && e.keyCode !== 229 && e.key === 'Enter') loadModrinthStore(false); };
  document.getElementById('modSearchInput').oninput = () => {
    if (state.activeModStoreType === 'installed' && typeof renderLocalAddonsManager === 'function') {
      renderLocalAddonsManager();
    }
  };
  const worldSearchInp = document.getElementById('worldSearchInput');
  if (worldSearchInp) {
    worldSearchInp.oninput = () => {
      if (typeof renderLocalWorlds === 'function') renderLocalWorlds();
    };
  }
  const srvSearchInp = document.getElementById('serverSearchInput');
  if (srvSearchInp) {
    srvSearchInp.oninput = () => {
      if (typeof renderFavoriteServers === 'function') renderFavoriteServers();
    };
  }
  const btnPlayQuickSkin = document.getElementById('btnPlayQuickSkin');
  if (btnPlayQuickSkin) btnPlayQuickSkin.onclick = () => switchMainTab('skin');
  const btnPlayQuickServer = document.getElementById('btnPlayQuickServer');
  if (btnPlayQuickServer) btnPlayQuickServer.onclick = () => switchMainTab('servers');
  document.querySelectorAll('[data-localfolder]').forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll('[data-localfolder]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active'); state.activeLocalFolder = btn.dataset.localfolder; renderLocalAddonsManager();
    };
  });
  const btnOpenModsFolder = document.getElementById('btnOpenModsFolder');
  if (btnOpenModsFolder) {
    btnOpenModsFolder.onclick = () => {
      const folderMap = { mod: 'mods', shader: 'shaderpacks', resourcepack: 'resourcepacks', 'rust-studio': 'horizon-mods', installed: state.activeLocalFolder };
      const targetDir = (typeof window.getModStoreTarget === 'function' ? window.getModStoreTarget().dir : '') || state.gameDir;
      window.aetherAPI.openSubFolder(targetDir, folderMap[state.activeModStoreType] || 'mods');
    };
  }

  const autoCreateWorldCheck = document.getElementById('autoCreateFirstWorldCheck');
  if (autoCreateWorldCheck) {
    autoCreateWorldCheck.onchange = (e) => {
      state.autoCreateFirstWorld = Boolean(e.target.checked);
      saveCurrentConfig();
      if (typeof showAetherNotification === 'function') {
        showAetherNotification(
          state.autoCreateFirstWorld
            ? '🌍 Đã bật: Gói Modpack chưa có thế giới sẽ tự tạo sẵn & vào thẳng khi bấm Chơi!'
            : '⏸ Đã tắt tự tạo thế giới — bấm Chơi sẽ mở Menu chính như bình thường.',
          'info',
          3500
        );
      }
    };
  }

  const autoBackupCheck = document.getElementById('autoBackupWorldsCheck');
  if (autoBackupCheck) {
    autoBackupCheck.onchange = (e) => {
      state.autoBackupWorlds = Boolean(e.target.checked);
      syncAutoBackupAndDiscordUI();
      saveCurrentConfig();
      if (typeof showAetherNotification === 'function') {
        showAetherNotification(
          state.autoBackupWorlds
            ? '🛡️ Đã bật Tự động sao lưu thế giới ngầm khi thoát game (giữ 3 bản gần nhất)!'
            : '⏸ Đã tạm tắt Tự động sao lưu thế giới khi thoát game.',
          'info',
          3500
        );
      }
    };
  }
  const btnToggleAutoBackup = document.getElementById('btnToggleAutoBackupWorlds');
  if (btnToggleAutoBackup) {
    btnToggleAutoBackup.onclick = () => {
      state.autoBackupWorlds = state.autoBackupWorlds === false;
      syncAutoBackupAndDiscordUI();
      saveCurrentConfig();
      if (typeof showAetherNotification === 'function') {
        showAetherNotification(
          state.autoBackupWorlds
            ? '🛡️ Đã bật Tự động sao lưu thế giới ngầm khi thoát game (giữ 3 bản gần nhất)!'
            : '⏸ Đã tạm tắt Tự động sao lưu thế giới khi thoát game.',
          'info',
          3500
        );
      }
    };
  }
  const discordCheck = document.getElementById('discordRpcCheck');
  if (discordCheck) {
    discordCheck.onchange = (e) => {
      state.discordRpcEnabled = Boolean(e.target.checked);
      syncAutoBackupAndDiscordUI();
      saveCurrentConfig();
      window.aetherAPI.setDiscordRpcEnabled?.(state.discordRpcEnabled);
      if (typeof showAetherNotification === 'function') {
        showAetherNotification(
          state.discordRpcEnabled
            ? '💬 Đã bật Discord Rich Presence — tự hiển thị phiên bản / Modpack / Server đang chơi trên Discord!'
            : '⏸ Đã tắt hiển thị trạng thái Discord Rich Presence.',
          'info',
          3500
        );
      }
    };
  }
  const autoViCheck = document.getElementById('autoViLangCheck');
  if (autoViCheck) {
    autoViCheck.onchange = (e) => {
      state.autoViLang = Boolean(e.target.checked);
      syncAutoBackupAndDiscordUI();
      saveCurrentConfig();
      if (typeof showAetherNotification === 'function') {
        showAetherNotification(
          state.autoViLang
            ? '🌐 Đã bật Tự động chuyển ngôn ngữ trong Minecraft sang Tiếng Việt (vi_vn)!'
            : '⏸ Đã tắt tự động đổi ngôn ngữ Tiếng Việt khi mở game.',
          'info',
          3500
        );
      }
    };
  }
  const potatoCheck = document.getElementById('potatoGraphicsCheck');
  if (potatoCheck) {
    potatoCheck.onchange = (e) => {
      state.potatoGraphicsPreset = Boolean(e.target.checked);
      if (state.potatoGraphicsPreset) {
        state.gentleSmoothMode = false;
      }
      syncAutoBackupAndDiscordUI();
      saveCurrentConfig();
      if (typeof showAetherNotification === 'function') {
        showAetherNotification(
          state.potatoGraphicsPreset
            ? '🚀 Đã bật Chế độ Siêu Mượt Máy Yếu (bung trần 120 FPS, tắt VSync & tự tắt Khóa FPS Mượt Êm)!'
            : '⏸ Đã tắt chế độ tự tối ưu options.txt 120 FPS cho máy yếu.',
          'info',
          3800
        );
      }
    };
  }
  const smartRamCoachCheck = document.getElementById('smartRamCoachCheck');
  const gentleSmoothCheck = document.getElementById('gentleSmoothCheck');
  if (gentleSmoothCheck) {
    gentleSmoothCheck.onchange = (e) => {
      state.gentleSmoothMode = Boolean(e.target.checked);
      if (state.gentleSmoothMode) {
        state.potatoGraphicsPreset = false;
      }
      syncAutoBackupAndDiscordUI();
      saveCurrentConfig();
      if (typeof showAetherNotification === 'function') {
        showAetherNotification(
          state.gentleSmoothMode
            ? '🍃 Đã bật Mượt Êm: khóa FPS theo màn hình & giảm tải nền — máy mát, quạt êm mà vẫn mượt!'
            : '↩️ Đã tắt Mượt Êm: lần mở game tới sẽ tự khôi phục thiết lập đồ họa gốc của bạn.',
          'info',
          3800
        );
      }
    };
  }
  const deepSmoothCheck = document.getElementById('deepSmoothEngineCheck');
  if (deepSmoothCheck) {
    deepSmoothCheck.onchange = (e) => {
      state.deepSmoothEngine = Boolean(e.target.checked);
      syncAutoBackupAndDiscordUI();
      saveCurrentConfig();
      if (typeof showAetherNotification === 'function') {
        showAetherNotification(
          state.deepSmoothEngine
            ? '⚡ Đã bật Turbo Smooth Core™: tự động tối ưu 6 tầng tệp cấu hình game mỗi khi bấm Chơi!'
            : '⏸ Đã tạm tắt tự động tối ưu 6 tầng khi bấm Chơi (bạn vẫn có thể bấm Can Thiệp hoặc Hoàn Tác thủ công trong Studio).',
          'info',
          3800
        );
      }
    };
  }
  const btnSetOpenDs = document.getElementById('btnSettingsOpenDeepSmooth');
  if (btnSetOpenDs) {
    btnSetOpenDs.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (typeof window.openDeepSmoothStudioModal === 'function') {
        window.openDeepSmoothStudioModal();
      }
    };
  }
  const btnCheckRec = document.getElementById('btnSettingsCheckRecommended');
  if (btnCheckRec) {
    btnCheckRec.onclick = () => {
      state.deepSmoothEngine = true;
      state.deepSmoothProfile = 'balanced';
      state.hideLauncherOnPlay = true;
      state.fastSkipHash = true;
      state.aikarFlags = true;
      state.smartRamCoach = true;
      state.crackSkinSync = true;
      state.autoBackupWorlds = true;
      state.autoCreateFirstWorld = true;
      state.discordRpcEnabled = false;
      state.autoViLang = true;
      state.gentleSmoothMode = true;
      state.potatoGraphicsPreset = false;
      const crackToggle = document.getElementById('crackSkinSyncToggle');
      if (crackToggle) crackToggle.checked = true;
      window.aetherAPI.setDiscordRpcEnabled?.(false);
      syncBoosterCheckboxes();
      syncAutoBackupAndDiscordUI();
      saveCurrentConfig();
      if (typeof showAetherNotification === 'function') {
        showAetherNotification('✨ Đã bật trọn bộ 11/12 tuỳ chọn Mượt Êm khuyên dùng (kèm Turbo Smooth Core™ 6 tầng)!', 'success', 3600);
      }
    };
  }
  if (smartRamCoachCheck) {
    smartRamCoachCheck.onchange = (e) => {
      state.smartRamCoach = Boolean(e.target.checked);
      syncAutoBackupAndDiscordUI();
      saveCurrentConfig();
      if (typeof window.refreshSmartRamCoachUI === 'function') window.refreshSmartRamCoachUI();
      if (typeof showAetherNotification === 'function') {
        showAetherNotification(
          state.smartRamCoach
            ? '📊 Đã bật Cố Vấn RAM Tự Động & Chống Giật Khựng (Generational ZGC / G1GC)!'
            : '⏸ Đã tắt Cố vấn RAM & JVM tự động.',
          'info',
          3600
        );
      }
    };
  }

  // v40.4 PRO: Smart Disk Cleaner in #tab-tools
  const chkCleanDisMods = document.getElementById('chkCleanDisabledMods');
  const btnScanJunk = document.getElementById('btnScanDiskJunk');
  const btnRunClean = document.getElementById('btnRunDiskClean');
  const renderDiskScanSummary = (scanRes) => {
    const badgeEl = document.getElementById('diskJunkBadge');
    const boxEl = document.getElementById('diskCleanerSummaryBox');
    if (!scanRes?.ok) return;
    const totalMB = Number(scanRes.totalMB) || 0;
    const totalCount = Number(scanRes.totalCount) || 0;
    const b = scanRes.breakdown || {};
    if (badgeEl) {
      badgeEl.textContent = totalCount > 0 ? `${totalMB} MB (${totalCount} tệp)` : '✓ Ổ cứng sạch sẽ';
    }
    if (boxEl) {
      if (totalCount === 0) {
        boxEl.innerHTML = '✨ Thư mục Minecraft của bạn hiện đang <strong>sạch hoàn toàn (0 MB rác)</strong> — toàn bộ Thế giới (Saves) và Mod đang bật được bảo vệ an toàn 100%.';
      } else {
        const parts = [];
        if (b.logsCount > 0) parts.push(`Nhật ký cũ: <strong>${b.logsMB} MB</strong> (${b.logsCount})`);
        if (b.crashCount > 0) parts.push(`Báo cáo Crash cũ: <strong>${b.crashMB} MB</strong> (${b.crashCount})`);
        if (b.cacheCount > 0) parts.push(`Bộ đệm tạm: <strong>${b.cacheMB} MB</strong> (${b.cacheCount})`);
        if (b.disabledModsCount > 0) parts.push(`Mod tạm cất (.disabled): <strong>${b.disabledModsMB} MB</strong> (${b.disabledModsCount})`);
        boxEl.innerHTML = `🔍 Phát hiện <strong>${totalMB} MB</strong> rác an toàn có thể giải phóng (${totalCount} tệp) — ${parts.join(' • ')}.`;
      }
    }
  };
  window.runDiskJunkScanUI = async (notify = false) => {
    if (!window.aetherAPI?.scanDiskJunk) return;
    const includeDisabledMods = Boolean(chkCleanDisMods?.checked);
    if (btnScanJunk && notify) {
      btnScanJunk.disabled = true;
      btnScanJunk.textContent = '⏳ Đang quét...';
    }
    const res = await window.aetherAPI.scanDiskJunk({
      gameDir: state.gameDir,
      includeDisabledMods
    });
    if (btnScanJunk && notify) {
      btnScanJunk.disabled = false;
      btnScanJunk.textContent = '🔍 Quét Dung Lượng Rác';
    }
    renderDiskScanSummary(res);
    if (notify && res?.ok && typeof showAetherNotification === 'function') {
      showAetherNotification(
        res.totalCount > 0
          ? `🔍 Quét hoàn tất: phát hiện ${res.totalMB} MB (${res.totalCount} tệp rác) có thể dọn an toàn!`
          : '✨ Thư mục .minecraft sạch bong, không có tệp rác dư thừa!',
        'info',
        3500
      );
    }
  };
  if (chkCleanDisMods) {
    chkCleanDisMods.onchange = () => window.runDiskJunkScanUI(false);
  }
  if (btnScanJunk) {
    btnScanJunk.onclick = () => window.runDiskJunkScanUI(true);
  }
  if (btnRunClean) {
    btnRunClean.onclick = async () => {
      if (!window.aetherAPI?.cleanDiskJunk) return;
      const includeDisabledMods = Boolean(chkCleanDisMods?.checked);
      btnRunClean.disabled = true;
      btnRunClean.textContent = '⏳ Đang dọn rác...';
      const res = await window.aetherAPI.cleanDiskJunk({
        gameDir: state.gameDir,
        includeDisabledMods
      });
      btnRunClean.disabled = false;
      btnRunClean.textContent = '🧹 Dọn Sạch Rác Ngay';
      await window.runDiskJunkScanUI(false);
      if (includeDisabledMods && typeof refreshLocalAddonsCount === 'function') {
        refreshLocalAddonsCount();
      }
      if (res?.ok && typeof showAetherNotification === 'function') {
        showAetherNotification(
          res.deletedItems > 0
            ? `🧹 Đã dọn sạch ${res.deletedItems} mục rác, giải phóng ${res.freedMB} MB ổ cứng (an toàn 100% Thế giới & Mod)!`
            : '✨ Ổ cứng đã sạch sẵn, không có tệp rác nào cần xóa!',
          'success',
          4500
        );
      }
    };
  }

  if (document.getElementById('btnAddServer')) document.getElementById('btnAddServer').onclick = () => {
    const nameEl = document.getElementById('newServerNameInput'), ipEl = document.getElementById('newServerIpInput');
    const name = nameEl.value.trim() || 'Minecraft Server', ip = ipEl.value.trim();
    if (!ip) return;
    state.favoriteServers.unshift({ name, ip }); nameEl.value = ''; ipEl.value = '';
    renderFavoriteServers(); saveCurrentConfig();
  };
  const btnOpenScreenshots = document.getElementById('btnOpenScreenshots');
  if (btnOpenScreenshots) {
    btnOpenScreenshots.onclick = () => {
      if (typeof window.openScreenshotsGalleryModal === 'function') {
        window.openScreenshotsGalleryModal();
      } else {
        window.aetherAPI.openSubFolder(state.gameDir, 'screenshots');
      }
    };
  }
  if (document.getElementById('btnOpenSavesFolder')) document.getElementById('btnOpenSavesFolder').onclick = () => window.aetherAPI.openSubFolder(state.gameDir, 'saves');
  const btnRefreshWorlds = document.getElementById('btnRefreshWorlds');
  if (btnRefreshWorlds) btnRefreshWorlds.onclick = () => renderLocalWorlds();

  ramSlider.oninput = (e) => {
    state.ramGB = parseInt(e.target.value, 10);
    document.getElementById('ramValueDisplay').textContent = `${state.ramGB} GB`;
    updateSummaryUI(); saveCurrentConfig();
  };

  const tabBtnAether = document.getElementById('tabBtnAether');
  if (tabBtnAether) tabBtnAether.onclick = () => setAuthModeUI('aether');
  document.getElementById('tabBtnCrack').onclick = () => setAuthModeUI('crack');
  document.getElementById('tabBtnMicrosoft').onclick = () => setAuthModeUI('microsoft');
  document.getElementById('usernameInput').oninput = (e) => {
    state.username = e.target.value.trim() || 'StevePlayer';
    update3DNameTag(state.username); updateCrackUuidPreview(state.username); updateSummaryUI(); saveCurrentConfig();
  };
  document.getElementById('btnReloadSkin').onclick = () => { state.selectedSkinPreset = ''; saveCurrentConfig(); loadCharacterSkin(state.username); renderSavedAccounts(); };
  document.getElementById('btnSaveAccount').onclick = () => {
    const clean = (state.username || 'StevePlayer').trim();
    if (clean && !state.savedAccounts.includes(clean)) { state.savedAccounts.push(clean); renderSavedAccounts(); saveCurrentConfig(); }
  };

  const applyCloudProfileToUI = (profile, msg) => {
    state.cloudProfile = profile;
    if (profile.skinModel) {
      state.skinModel = profile.skinModel;
      document.querySelectorAll('.wt-model-btn').forEach((b) => b.classList.toggle('active', b.dataset.model === state.skinModel));
    }
    if (profile.capeType) applyCapeToViewer(profile.capeType);
    if (profile.skinPreset !== undefined) state.selectedSkinPreset = profile.skinPreset;
    setAuthModeUI('aether');
    saveCurrentConfig();
    if (msg) showAetherNotification(msg, 'success', 5000);
  };

  const subTabLogin = document.getElementById('subTabAetherLogin');
  const subTabReg = document.getElementById('subTabAetherRegister');
  const subTabForgot = document.getElementById('subTabAetherForgot');
  const viewLogin = document.getElementById('aetherViewLogin');
  const viewReg = document.getElementById('aetherViewRegister');
  const viewForgot = document.getElementById('aetherViewForgot');

  let regCaptchaAns = 11;
  let otpCaptchaAns = 8;

  const refreshRegCaptcha = () => {
    const a = Math.floor(2 + Math.random() * 9);
    const b = Math.floor(1 + Math.random() * 9);
    regCaptchaAns = a + b;
    const qEl = document.getElementById('aetherRegCaptchaQ');
    const inpEl = document.getElementById('aetherRegCaptchaInp');
    if (qEl) qEl.textContent = `🛡️ Chống Bot: ${a} + ${b} = ?`;
    if (inpEl) inpEl.value = '';
  };

  const refreshOtpCaptcha = () => {
    const a = Math.floor(2 + Math.random() * 9);
    const b = Math.floor(1 + Math.random() * 9);
    otpCaptchaAns = a + b;
    const qEl = document.getElementById('aetherOtpCaptchaQ');
    const inpEl = document.getElementById('aetherOtpCaptchaInp');
    if (qEl) qEl.textContent = `🛡️ Chống Bot: ${a} + ${b} = ?`;
    if (inpEl) inpEl.value = '';
  };

  refreshRegCaptcha();
  refreshOtpCaptcha();
  document.getElementById('btnRefreshRegCaptcha')?.addEventListener('click', refreshRegCaptcha);
  document.getElementById('btnRefreshOtpCaptcha')?.addEventListener('click', refreshOtpCaptcha);

  const switchAetherSubView = (mode) => {
    subTabLogin?.classList.toggle('active', mode === 'login');
    subTabReg?.classList.toggle('active', mode === 'register');
    subTabForgot?.classList.toggle('active', mode === 'forgot');
    viewLogin?.classList.toggle('hidden', mode !== 'login');
    viewReg?.classList.toggle('hidden', mode !== 'register');
    viewForgot?.classList.toggle('hidden', mode !== 'forgot');
    if (mode === 'register') refreshRegCaptcha();
    if (mode === 'forgot') refreshOtpCaptcha();
  };

  if (subTabLogin) subTabLogin.onclick = () => switchAetherSubView('login');
  if (subTabReg) subTabReg.onclick = () => switchAetherSubView('register');
  if (subTabForgot) subTabForgot.onclick = () => switchAetherSubView('forgot');

  const btnAetherLogin = document.getElementById('btnAetherLogin');
  if (btnAetherLogin) {
    btnAetherLogin.onclick = async () => {
      const loginId = document.getElementById('aetherLoginIdInput')?.value.trim() || '';
      const password = document.getElementById('aetherPasswordInput')?.value || '';
      btnAetherLogin.disabled = true;
      btnAetherLogin.textContent = '⏳ Đang kiểm tra bảo mật...';
      showAetherNotification('☁️ Đang xác thực tài khoản trên Supabase Server 24/7...', 'info', 2500);
      const res = await window.aetherAPI.cloudLogin({ loginId, password, customDbUrl: state.customDbUrl });
      btnAetherLogin.disabled = false;
      btnAetherLogin.textContent = '🔑 Đăng Nhập Vào BlockWay Cloud';
      if (res?.ok && res.profile) {
        applyCloudProfileToUI(res.profile, `✅ Đăng nhập thành công! Nhân vật: ${res.profile.mcUsername} (${res.profile.loginId})`);
      } else if (res?.error) {
        showAetherNotification(`⚠️ ${res.error}`, 'error', 5500);
      }
    };
  }

  const btnAetherReg = document.getElementById('btnAetherRegister');
  if (btnAetherReg) {
    btnAetherReg.onclick = async () => {
      const loginId = document.getElementById('aetherRegEmailInput')?.value.trim() || '';
      const customMcName = document.getElementById('aetherRegMcNameInput')?.value.trim() || '';
      const password = document.getElementById('aetherRegPassInput')?.value || '';
      const capVal = parseInt(document.getElementById('aetherRegCaptchaInp')?.value.trim() || '', 10);

      if (!loginId || password.length < 8) {
        showAetherNotification('⚠️ Vui lòng nhập đầy đủ Email và Mật khẩu (≥8 ký tự)!', 'error', 4500);
        return;
      }
      if (capVal !== regCaptchaAns) {
        refreshRegCaptcha();
        showAetherNotification('⚠️ Sai kết quả phép tính Chống Bot Spam! Đã đổi câu hỏi mới, vui lòng nhập lại.', 'error', 4500);
        return;
      }

      const fallbackMc = loginId.split('@')[0].replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 16);
      btnAetherReg.disabled = true;
      btnAetherReg.textContent = '⏳ Đang tạo tài khoản Cloud...';
      showAetherNotification('☁️ Đang tạo tài khoản mới trên Supabase PostgreSQL 24/7...', 'info', 2500);
      const res = await window.aetherAPI.cloudRegister({
        loginId,
        password,
        mcUsername: customMcName.length >= 3 ? customMcName : (fallbackMc.length >= 3 ? fallbackMc : 'BlockWayPlayer'),
        skinModel: state.skinModel,
        capeType: state.capeType,
        skinPreset: state.selectedSkinPreset,
        skinDataUrl: currentSkinDataUrl || state.cachedSkinDataUrl || '',
        customDbUrl: state.customDbUrl
      });
      btnAetherReg.disabled = false;
      btnAetherReg.textContent = '✨ Xác Nhận Tạo Tài Khoản Mới';
      refreshRegCaptcha();
      if (res?.ok && res.profile) {
        applyCloudProfileToUI(res.profile, `🎉 Tạo tài khoản BlockWay Cloud thành công! Nhân vật: "${res.profile.mcUsername}"`);
      } else if (res?.error) {
        showAetherNotification(`⚠️ ${res.error}`, 'error', 5500);
      }
    };
  }

  let otpCooldownTimer = null;
  const startOtpButtonCooldown = (btn, seconds = 60) => {
    let rem = seconds;
    if (otpCooldownTimer) clearInterval(otpCooldownTimer);
    btn.disabled = true;
    btn.textContent = `⏳ Chống Spam: Gửi lại sau ${rem}s...`;
    otpCooldownTimer = setInterval(() => {
      rem -= 1;
      if (rem <= 0) {
        clearInterval(otpCooldownTimer);
        otpCooldownTimer = null;
        btn.disabled = false;
        btn.textContent = '📨 Bước 1: Gửi Lại Mã OTP 6 Số Về Gmail';
      } else {
        btn.textContent = `⏳ Chống Spam: Gửi lại sau ${rem}s...`;
      }
    }, 1000);
  };

  const btnRequestOtp = document.getElementById('btnAetherRequestOtp');
  if (btnRequestOtp) {
    btnRequestOtp.onclick = async () => {
      const loginId = document.getElementById('aetherForgotEmailInput')?.value.trim() || '';
      const capVal = parseInt(document.getElementById('aetherOtpCaptchaInp')?.value.trim() || '', 10);
      if (!loginId) {
        showAetherNotification('⚠️ Vui lòng nhập Email Gmail đã đăng ký vào ô bên trên!', 'error', 5000);
        document.getElementById('aetherForgotEmailInput')?.focus();
        return;
      }
      if (capVal !== otpCaptchaAns) {
        refreshOtpCaptcha();
        showAetherNotification('⚠️ Sai kết quả phép tính Chống Bot Spam! Đã đổi câu hỏi mới, vui lòng nhập lại.', 'error', 4500);
        return;
      }
      btnRequestOtp.disabled = true;
      btnRequestOtp.textContent = '📨 Đang gửi Email qua Supabase...';
      showAetherNotification(`📨 Đang gửi thư xác thực từ Supabase về hộp thư Gmail của "${loginId}"...`, 'info', 3500);
      const res = await window.aetherAPI.cloudRequestOtp({
        loginId,
        customDbUrl: state.customDbUrl
      });
      refreshOtpCaptcha();
      if (res?.ok) {
        startOtpButtonCooldown(btnRequestOtp, 60);
        showAetherNotification(`📨 Đã gửi Email khôi phục về hộp thư Gmail "${res.loginId}"! Hãy mở Gmail của bạn để lấy Mã OTP 6 số.`, 'success', 8000);
        document.getElementById('aetherOtpInput')?.focus();
      } else if (res?.error) {
        btnRequestOtp.disabled = false;
        btnRequestOtp.textContent = '📨 Bước 1: Gửi Mã OTP 6 Số Về Hộp Thư Gmail';
        showAetherNotification(`⚠️ ${res.error}`, 'error', 6000);
      }
    };
  }

  const btnConfirmReset = document.getElementById('btnAetherConfirmReset');
  if (btnConfirmReset) {
    btnConfirmReset.onclick = async () => {
      const loginId = document.getElementById('aetherForgotEmailInput')?.value.trim() || '';
      const otpCode = document.getElementById('aetherOtpInput')?.value.trim() || '';
      const newPassword = document.getElementById('aetherResetNewPassInput')?.value || '';
      btnConfirmReset.disabled = true;
      btnConfirmReset.textContent = '⏳ Đang kiểm tra OTP...';
      const res = await window.aetherAPI.cloudResetPassword({
        loginId,
        otpCode,
        newPassword,
        customDbUrl: state.customDbUrl
      });
      btnConfirmReset.disabled = false;
      btnConfirmReset.textContent = '✓ Bước 2: Xác Nhận Đặt Lại Mật Khẩu';
      if (res?.ok && res.profile) {
        switchAetherSubView('login');
        applyCloudProfileToUI(res.profile, `✅ Đã xác thực OTP & đặt lại mật khẩu mới thành công cho "${res.profile.mcUsername}"!`);
      } else if (res?.error) {
        showAetherNotification(`⚠️ ${res.error}`, 'error', 5500);
      }
    };
  }

  const btnToggleRename = document.getElementById('btnAetherToggleRename');
  const renameRow = document.getElementById('aetherRenameRow');
  const changePassRow = document.getElementById('aetherChangePassRow');
  if (btnToggleRename && renameRow) {
    btnToggleRename.onclick = () => {
      changePassRow?.classList.add('hidden');
      const isHidden = renameRow.classList.toggle('hidden');
      if (!isHidden) {
        const inp = document.getElementById('aetherNewNameInput');
        if (inp) {
          inp.value = state.cloudProfile?.mcUsername || '';
          inp.focus();
        }
      }
    };
  }

  const btnTogglePass = document.getElementById('btnAetherTogglePass');
  if (btnTogglePass && changePassRow) {
    btnTogglePass.onclick = () => {
      renameRow?.classList.add('hidden');
      const isHidden = changePassRow.classList.toggle('hidden');
      if (!isHidden) {
        const oldInp = document.getElementById('aetherOldPassInput');
        const newInp = document.getElementById('aetherLoggedNewPassInput');
        if (oldInp) {
          oldInp.value = '';
          oldInp.focus();
        }
        if (newInp) newInp.value = '';
      }
    };
  }

  const btnSavePass = document.getElementById('btnAetherSavePass');
  if (btnSavePass) {
    btnSavePass.onclick = async () => {
      if (!state.cloudProfile?.accountId) return;
      const oldPassword = document.getElementById('aetherOldPassInput')?.value || '';
      const newPassword = document.getElementById('aetherLoggedNewPassInput')?.value || '';
      btnSavePass.disabled = true;
      btnSavePass.textContent = 'Đang lưu...';
      const res = await window.aetherAPI.cloudChangePassword({
        accountId: state.cloudProfile.accountId,
        sessionToken: state.cloudProfile.sessionToken || '',
        oldPassword,
        newPassword,
        customDbUrl: state.customDbUrl
      });
      btnSavePass.disabled = false;
      btnSavePass.textContent = 'Lưu MK';
      if (res?.ok && res.profile) {
        state.cloudProfile = res.profile;
        saveCurrentConfig();
        changePassRow?.classList.add('hidden');
        showAetherNotification(`✅ Đã xác minh mật khẩu cũ & đổi mật khẩu mới thành công cho "${res.profile.loginId}"!`, 'success', 5500);
      } else if (res?.error) {
        showAetherNotification(res.error, 'error', 5500);
      }
    };
  }

  const btnSaveName = document.getElementById('btnAetherSaveName');
  if (btnSaveName) {
    btnSaveName.onclick = async () => {
      if (!state.cloudProfile?.accountId) return;
      const newMcUsername = document.getElementById('aetherNewNameInput')?.value.trim() || '';
      btnSaveName.disabled = true;
      btnSaveName.textContent = 'Đang lưu...';
      const res = await window.aetherAPI.cloudChangeUsername({
        accountId: state.cloudProfile.accountId,
        sessionToken: state.cloudProfile.sessionToken || '',
        newMcUsername,
        customDbUrl: state.customDbUrl
      });
      btnSaveName.disabled = false;
      btnSaveName.textContent = 'Lưu Tên';
      if (res?.ok && res.profile) {
        renameRow?.classList.add('hidden');
        applyCloudProfileToUI(res.profile, `✅ Đã đổi tên nhân vật trên Cloud Database 24/7 thành "${res.profile.mcUsername}"!`);
      } else if (res?.error) {
        showAetherNotification(res.error, 'error', 5500);
      }
    };
  }

  const btnAetherLogout = document.getElementById('btnAetherLogout');
  if (btnAetherLogout) {
    btnAetherLogout.onclick = () => {
      state.cloudProfile = null;
      renameRow?.classList.add('hidden');
      changePassRow?.classList.add('hidden');
      setAuthModeUI('aether');
      saveCurrentConfig();
      showAetherNotification('👋 Đã đăng xuất khỏi tài khoản BlockWay Cloud.', 'info', 3500);
    };
  }

  document.getElementById('btnMsLogin').onclick = async () => {
    const btn = document.getElementById('btnMsLogin');
    const stEl = document.getElementById('statusText');
    btn.disabled = true;
    btn.querySelector('span').textContent = '🌐 Đang kiểm tra Bản Quyền trên Trình duyệt...';
    if (stEl) stEl.textContent = '🌐 Đã mở trình duyệt Web — Hãy chọn tài khoản Microsoft có Bản Quyền Minecraft của bạn!';
    const res = await window.aetherAPI.loginMicrosoft();
    btn.disabled = false;
    btn.querySelector('span').textContent = 'Đồng Bộ Tài Khoản Microsoft (Trình Duyệt)';
    if (res?.ok && res.profile) {
      state.msProfile = res.profile;
      setAuthModeUI('microsoft');
      saveCurrentConfig();
      if (stEl) stEl.textContent = `✓ Đã xác thực Bản Quyền Microsoft: ${res.profile.displayName || res.profile.name}!`;
    } else if (res?.error) {
      if (stEl) stEl.textContent = `⚠ ${res.error}`;
      const ask = await askUserAgreement({
        title: '⚠️ Tài Khoản Chưa Sở Hữu Bản Quyền Minecraft: Java Edition!',
        message: res.error,
        agreeText: '⚡ Chuyển sang chế độ Offline (tên nhân vật local)',
        cancelText: 'Đóng'
      });
      if (ask?.agreed) {
        setAuthModeUI('crack');
        saveCurrentConfig();
      }
    }
  };
  document.getElementById('btnMsLogout').onclick = () => {
    state.msProfile = null;
    setAuthModeUI('microsoft');
    saveCurrentConfig();
    const stEl = document.getElementById('statusText');
    if (stEl) stEl.textContent = 'Đã đăng xuất tài khoản Microsoft.';
  };

  document.querySelectorAll('.srv-pill').forEach((pill) => { pill.onclick = () => setServerIpEverywhere(pill.dataset.srv); });
  if (document.getElementById('quickServerInput')) document.getElementById('quickServerInput').oninput = (e) => setServerIpEverywhere(e.target.value);
  if (document.getElementById('serverIpInput')) document.getElementById('serverIpInput').oninput = (e) => setServerIpEverywhere(e.target.value);

  const bindTogglePair = (homeId, setId, key) => {
    const hEl = document.getElementById(homeId), sEl = document.getElementById(setId);
    if (hEl) hEl.onchange = (e) => { state[key] = e.target.checked; if (sEl) sEl.checked = e.target.checked; syncBoosterCheckboxes(); saveCurrentConfig(); };
    if (sEl) sEl.onchange = (e) => { state[key] = e.target.checked; if (hEl) hEl.checked = e.target.checked; syncBoosterCheckboxes(); saveCurrentConfig(); };
  };
  bindTogglePair('homeAikarCheck', 'aikarFlagsCheck', 'aikarFlags');
  bindTogglePair('homeHibernateCheck', 'hideLauncherCheck', 'hideLauncherOnPlay');
  bindTogglePair('homeFastSkipCheck', 'fastSkipCheck', 'fastSkipHash');

  const btnToggleAdv = document.getElementById('btnToggleAdvRam');
  const advRamBody = document.getElementById('homeAdvRamBody');
  const advToggleText = document.getElementById('advToggleBtnText');
  if (btnToggleAdv && advRamBody) {
    btnToggleAdv.onclick = () => {
      const isHidden = advRamBody.classList.toggle('hidden');
      btnToggleAdv.classList.toggle('active', !isHidden);
      if (advToggleText) {
        advToggleText.textContent = isHidden ? '⚙️ Chỉnh RAM & Tối ưu ▾' : '▲ Thu gọn cấu hình';
      }
    };
  }

  document.querySelectorAll('#wardrobeTabNav .wtab-btn').forEach((btn) => {
    btn.onclick = () => {
      const targetTab = btn.dataset.wtab;
      document.querySelectorAll('#wardrobeTabNav .wtab-btn').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.wardrobe-toolbar .wtab-panel').forEach((panel) => {
        const match = panel.id === `wtab-${targetTab}`;
        panel.classList.toggle('active', match);
        panel.classList.toggle('hidden', !match);
      });
    };
  });

  const javaPathInput = document.getElementById('javaPathInput');
  if (javaPathInput) javaPathInput.oninput = (e) => { state.javaPath = e.target.value.trim() || 'java'; saveCurrentConfig(); };
  const gameDirInput = document.getElementById('gameDirInput');
  if (gameDirInput) gameDirInput.oninput = (e) => { state.gameDir = e.target.value.trim(); saveCurrentConfig(); };
  const crackSkinSyncToggle = document.getElementById('crackSkinSyncToggle');
  if (crackSkinSyncToggle) crackSkinSyncToggle.onchange = (e) => { state.crackSkinSync = e.target.checked; updateSettingsCheckedCountBadge(); saveCurrentConfig(); };
  const btnOpenDir = document.getElementById('btnOpenDir');
  if (btnOpenDir) btnOpenDir.onclick = () => window.aetherAPI.openGameDir(state.gameDir);
  const btnClearConsole = document.getElementById('btnClearConsole');
  if (btnClearConsole) btnClearConsole.onclick = () => { const out = document.getElementById('consoleOutput'); if (out) out.innerHTML = ''; };
  document.querySelectorAll('#consoleFilterBar [data-logfilter]').forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll('#consoleFilterBar [data-logfilter]').forEach((b) => b.classList.toggle('active', b === btn));
      const mode = btn.dataset.logfilter || 'all';
      const out = document.getElementById('consoleOutput');
      if (out) out.classList.toggle('filter-errors-only', mode === 'error');
    };
  });
  const btnCopyCon = document.getElementById('btnCopyConsole');
  if (btnCopyCon) {
    btnCopyCon.onclick = () => {
      const text = document.getElementById('consoleOutput')?.innerText || '';
      navigator.clipboard?.writeText(text);
      btnCopyCon.textContent = '✓ Đã sao chép!';
      setTimeout(() => (btnCopyCon.textContent = '📋 Sao chép Log'), 1500);
    };
  }
  const btnAutoJava = document.getElementById('btnAutoDetectJava');
  if (btnAutoJava) {
    btnAutoJava.onclick = async () => {
      const info = await window.aetherAPI.getSystemInfo();
      if (info?.detectedJava) {
        state.javaPath = info.detectedJava;
        const javaAfterDetect = document.getElementById('javaPathInput');
        if (javaAfterDetect) javaAfterDetect.value = state.javaPath;
        saveCurrentConfig();
        btnAutoJava.textContent = '✓ Đã tìm thấy Java!';
        setTimeout(() => (btnAutoJava.textContent = '🔍 Tự Dò Java'), 1600);
      }
    };
  }
  const btnOpenDirSet = document.getElementById('btnOpenGameDirSettings');
  if (btnOpenDirSet) btnOpenDirSet.onclick = () => window.aetherAPI.openGameDir(state.gameDir);
  const btnCopyJava = document.getElementById('btnCopyJavaPath');
  if (btnCopyJava) {
    btnCopyJava.onclick = () => {
      navigator.clipboard?.writeText(state.javaPath || '');
      btnCopyJava.textContent = '✓ Đã chép';
      setTimeout(() => (btnCopyJava.textContent = '📋 Sao chép'), 1400);
    };
  }
  const btnCopyGDir = document.getElementById('btnCopyGameDir');
  if (btnCopyGDir) {
    btnCopyGDir.onclick = () => {
      navigator.clipboard?.writeText(state.gameDir || '');
      btnCopyGDir.textContent = '✓ Đã chép';
      setTimeout(() => (btnCopyGDir.textContent = '📋 Sao chép'), 1400);
    };
  }
  document.querySelectorAll('[data-opensub]').forEach((btn) => {
    btn.onclick = () => window.aetherAPI.openSubFolder(state.gameDir, btn.dataset.opensub);
  });
  const btnSetMig = document.getElementById('btnSettingsMigrate');
  if (btnSetMig && typeof openLauncherMigrateModal === 'function') {
    btnSetMig.onclick = () => openLauncherMigrateModal();
  }
  const btnWorldsMig = document.getElementById('btnWorldsMigrateOld');
  if (btnWorldsMig && typeof openLauncherMigrateModal === 'function') {
    btnWorldsMig.onclick = () => openLauncherMigrateModal();
  }
  const btnSnap3D = document.getElementById('btnSnap3DSkin');
  if (btnSnap3D) {
    btnSnap3D.onclick = () => {
      if (!skinViewer) return;
      skinViewer.render();
      const canvas = document.getElementById('skinViewerCanvas');
      if (!canvas) return;
      const a = document.createElement('a');
      a.href = canvas.toDataURL('image/png');
      a.download = `BlockWay-3D-${state.username || 'Skin'}.png`;
      a.click();
      document.getElementById('statusText').textContent = '📸 Đã chụp & tải xuống ảnh Nhân Vật 3D (.PNG nền trong suốt)!';
    };
  }

  document.getElementById('btnForceKill').onclick = async () => {
    state._uiLaunchSeq = (state._uiLaunchSeq || 0) + 1;
    state._manualForceKilled = true;
    try {
      await window.aetherAPI.forceKillGame();
    } catch (_) {}
    setLaunchUiState('idle', 'Đã dừng Minecraft & giải phóng RAM!');
  };

  document.getElementById('btnLaunch').onclick = async () => {
    const quickWorldFolder = state.pendingQuickWorldFolder || '';
    const quickWorldTitle = state.pendingQuickWorldTitle || quickWorldFolder || '';
    // v40.8: "⚡ Vào Thẳng" server join for this launch only (does not stick to the Play button)
    const oneShotServer = quickWorldFolder ? '' : (state.pendingOneShotServer || '');
    state.pendingQuickWorldFolder = '';
    state.pendingQuickWorldTitle = '';
    state.pendingOneShotServer = '';
    if (state.isLaunching || state._launchConfirmOpen) return;
    state._manualForceKilled = false;
    if (state.authMode === 'microsoft' && !state.msProfile) {
      document.getElementById('statusText').textContent = '⚠ Vui lòng đăng nhập tài khoản Microsoft Bản Quyền trước!'; return;
    }
    if (state.authMode === 'aether' && !state.cloudProfile) {
      document.getElementById('statusText').textContent = '⚠ Vui lòng Đăng nhập hoặc Tạo tài khoản BlockWay Cloud trước!'; return;
    }
    if (state.selectedCore === 'blockway-rust') state.selectedCore = 'horizon';
    const isHorizon = state.selectedCore === 'horizon';
    if (isHorizon && (state.selectedLoaderVersion === 'horizon-switch-26.3' || state.selectedLoaderVersion === 'horizon-switch-1.21.11')) {
      const targetSw = state.selectedLoaderVersion === 'horizon-switch-1.21.11' ? '1.21.11' : '26.3';
      state.selectedVersion = targetSw;
      const vs = document.getElementById('versionSelect');
      if (vs) vs.value = targetSw;
    }
    if (state.selectedLoaderVersion === 'horizon-upgrade-core') {
      state.selectedLoaderVersion = 'horizon-auto';
    }
    const isNativeHorizon263 = isHorizon && isRustHorizonVer(state.selectedVersion) && state.selectedLoaderVersion !== 'horizon-hybrid-java';
    const isInstalled = isVersionInstalledOnDisk(state.selectedVersion);
    if (!isInstalled || (!state.skipLaunchConfirm && !quickWorldFolder)) {
      const coreDisplay = isNativeHorizon263
        ? '🦀 HORIZON CUSTOM RUST ENGINE (GitHub Đa Bản • Vulkan / DX12)'
        : (isHorizon ? `⚡ HORIZON HYBRID TURBO (${state.selectedVersion})` : state.selectedCore.toUpperCase());
      state._launchConfirmOpen = true;
      let ask;
      try {
        ask = await askUserAgreement({
          title: isNativeHorizon263
            ? `🦀 Xác Nhận Khởi Chạy Minecraft ${state.selectedVersion} (Horizon Custom Rust)`
            : (isHorizon
              ? `⚡ Xác Nhận Khởi Chạy Minecraft ${state.selectedVersion} (Horizon Hybrid Turbo)`
              : (isInstalled ? '🚀 Xác Nhận Khởi Chạy Minecraft (Java)' : '📥 Xác Nhận Tải & Khởi Chạy Minecraft')),
          message: isNativeHorizon263
            ? `Bạn có đồng ý khởi chạy Minecraft ${state.selectedVersion} bằng ${coreDisplay} (100% mã nguồn Rust tuỳ biến biên dịch từ GitHub riêng • Mở dưới 1 giây • ~250 MB RAM • Lọc đúng kho đồ & lệnh theo từng phiên bản • Tự nâng cấp OTA từ GitHub) ngay bây giờ không?`
            : (isHorizon
              ? `Bạn có đồng ý khởi chạy Minecraft ${state.selectedVersion} bằng ${coreDisplay} (Tự động nạp bộ lõi tăng tốc Sodium + Lithium + EntityCulling / OptiFine + 6 tầng mượt Deep Smooth) ngay bây giờ không?`
              : (isInstalled
                ? `Bạn có đồng ý khởi chạy Minecraft ${state.selectedVersion} (${coreDisplay}) với ${state.ramGB} GB RAM ngay bây giờ không?`
                : `Phiên bản Minecraft ${state.selectedVersion} (${coreDisplay}) chưa có trên máy. Bạn có đồng ý tải về và khởi chạy${quickWorldTitle ? ` để vào thẳng thế giới “${quickWorldTitle}”` : ''} không?`)),
          showDontAsk: isInstalled,
          agreeText: isNativeHorizon263 ? '🦀 Chạy Horizon Rust Ngay' : (isHorizon ? '⚡ Chạy Horizon Hybrid Ngay' : '✓ Đồng Ý Chạy Game'),
          cancelText: '✕ Hủy bỏ'
        });
      } finally {
        state._launchConfirmOpen = false;
      }
      if (!ask?.agreed || state.isLaunching) return;
      if (ask.dontAskAgain) {
        state.skipLaunchConfirm = true;
        saveCurrentConfig();
      }
    }
    const myUiLaunchSeq = (state._uiLaunchSeq || 0) + 1;
    state._uiLaunchSeq = myUiLaunchSeq;
    const launchServerIp = quickWorldFolder ? '' : (oneShotServer || state.serverIp);
    state.activeLaunchContext = null;
    state.lastLaunchContext = {
      isPack: false,
      mcVersion: state.selectedVersion,
      loaderType: state.selectedCore,
      ramGB: state.ramGB,
      gameDir: state.gameDir,
      serverIp: launchServerIp,
      worldFolderName: quickWorldFolder || '',
      worldTitle: quickWorldTitle || ''
    };
    updateSummaryUI();
    setLaunchUiState(
      'starting',
      isNativeHorizon263
        ? `🦀 Đang khởi tạo Engine Horizon Rust (MC ${state.selectedVersion} • Vulkan / DirectX 12)...`
        : (isHorizon
          ? `⚡ Đang khởi tạo Horizon Hybrid Turbo (MC ${state.selectedVersion})...`
          : (quickWorldFolder
            ? `⚡ Đang vào thẳng thế giới “${quickWorldTitle}” (MC ${state.selectedVersion} • ${state.selectedCore.toUpperCase()})...`
            : (oneShotServer
              ? `⚡ Đang vào thẳng Server ${oneShotServer} (MC ${state.selectedVersion} • ${state.selectedCore.toUpperCase()})...`
              : `Đang khởi tạo Minecraft ${state.selectedVersion} (${state.selectedCore.toUpperCase()})...`)))
    );

    try {
      const rawActiveSkin = currentSkinDataUrl || state.cachedSkinDataUrl || createFallbackSteveSkinDataUrl();
      let finalSkinDataUrl = rawActiveSkin;
      if (typeof convertSkinTo64x64DataUrl === 'function') {
        if (state._memoSkinRaw === rawActiveSkin && state._memoSkin64) {
          finalSkinDataUrl = state._memoSkin64;
        } else {
          finalSkinDataUrl = await convertSkinTo64x64DataUrl(rawActiveSkin);
          state._memoSkinRaw = rawActiveSkin;
          state._memoSkin64 = finalSkinDataUrl;
        }
      }
      if (myUiLaunchSeq !== state._uiLaunchSeq) return;

      const res = await window.aetherAPI.launchGame({
        authMode: state.authMode, username: state.username, crackSkinSync: state.crackSkinSync,
        msProfile: state.msProfile, cloudProfile: state.cloudProfile, mcVersion: state.selectedVersion, loaderType: state.selectedCore,
        loaderVersion: state.selectedLoaderVersion, ramGB: state.ramGB, javaPath: state.javaPath,
        gameDir: state.gameDir, useAikarFlags: state.aikarFlags, fastSkipHash: state.fastSkipHash,
        hideLauncherOnPlay: state.hideLauncherOnPlay, serverIp: launchServerIp,
        worldFolderName: quickWorldFolder || '', autoBackupWorlds: state.autoBackupWorlds !== false,
        autoViLang: state.autoViLang !== false, potatoGraphicsPreset: Boolean(state.potatoGraphicsPreset),
        smartRamCoach: state.smartRamCoach !== false,
        gentleSmoothMode: state.gentleSmoothMode !== false,
        deepSmoothEngine: state.deepSmoothEngine !== false,
        deepSmoothProfile: state.deepSmoothProfile || 'balanced',
        deepSmoothLayers: Array.isArray(state.deepSmoothLayers) ? state.deepSmoothLayers : null,
        cpuCores: state.cpuCores, skinDataUrl: finalSkinDataUrl, skinModel: state.skinModel, winResolution: state.winResolution
      });

      if (myUiLaunchSeq !== state._uiLaunchSeq) return;
      if (res?.canceled || state._manualForceKilled) {
        state._manualForceKilled = false;
        setLaunchUiState('idle', 'Đã hủy khởi động Minecraft!');
      } else if (!res?.ok) {
        await reportLaunchErrorUI(res?.error || 'Không thể khởi động Minecraft', `MC ${state.selectedVersion}`);
      }
    } catch (launchErr) {
      if (myUiLaunchSeq !== state._uiLaunchSeq) return;
      if (state._manualForceKilled) {
        state._manualForceKilled = false;
        setLaunchUiState('idle', 'Đã hủy khởi động Minecraft!');
      } else {
        await reportLaunchErrorUI(launchErr, `MC ${state.selectedVersion}`);
      }
    }
  };

  await refreshInstalledVersions();
  if (!state.acceptedEula) {
    const eulaAsk = await askUserAgreement({
      title: '🛡️ Điều Khoản Sử Dụng & Cài Đặt BlockWay Launcher',
      message: 'Trước khi bắt đầu sử dụng Launcher và tải tài nguyên Minecraft, vui lòng đọc và xác nhận bạn đồng ý với các điều khoản dưới đây:',
      showEula: true,
      agreeText: '✓ Tôi Đồng Ý & Sử Dụng',
      cancelText: '✕ Không Đồng Ý (Thoát)'
    });
    if (!eulaAsk.agreed) {
      window.aetherAPI.close();
      return;
    }
    state.acceptedEula = true;
    saveCurrentConfig();
  }
  await refreshLocalAddonsCount();
  const btnUpd = document.getElementById('btnCheckUpdate'); if (btnUpd) btnUpd.onclick = () => checkAndPromptLauncherUpdate(true);
  const btnTopUpd = document.getElementById('btnTitlebarCheckUpdate'); if (btnTopUpd) btnTopUpd.onclick = () => checkAndPromptLauncherUpdate(true);
  const btnWeb = document.getElementById('btnOpenOfficialWebsite');
  if (btnWeb) btnWeb.onclick = () => window.aetherAPI.openExternal('https://buiduchuy2010qn-prog.github.io/blockway-launcher/');
  const btnRepo = document.getElementById('btnOpenGitHubRepo');
  if (btnRepo) btnRepo.onclick = () => window.aetherAPI.openExternal('https://github.com/buiduchuy2010qn-prog/blockway-launcher');
  setTimeout(() => checkAndPromptLauncherUpdate(false), 1200);
  // Tự động kiểm tra định kỳ mỗi 30 phút khi không trong game để phát hiện bản mới và hiện thông báo cho người dùng bấm cập nhật
  setInterval(() => {
    if (!state.isLaunching && state.launchPhase !== 'playing') {
      checkAndPromptLauncherUpdate(false);
    }
  }, 30 * 60 * 1000);
  let verRes = null;
  try {
    verRes = await window.aetherAPI.getVersions();
  } catch (_) {
    verRes = { ok: false };
  }
  if (verRes?.ok && verRes.data?.versions?.length) {
    state.versions = verRes.data.versions;
    renderVersionOptions(); await refreshLoaderBuilds();
  } else {
    // Offline fallback: build selectable version list from locally installed versions + saved version
    const localIds = new Set();
    if (state.selectedVersion) localIds.add(state.selectedVersion);
    for (const instId of (state.installedVersions || [])) {
      const m = String(instId).match(/(?:^|-)(\d+\.\d+(?:\.\d+)?)$/);
      if (m && m[1]) localIds.add(m[1]);
    }
    state.versions = Array.from(localIds).map((id) => ({ id, type: 'release', releaseTime: '' }));
    if (state.versions.length > 0) {
      renderVersionOptions(); await refreshLoaderBuilds();
    }
  }

  window.aetherAPI.onProgress((p) => {
    if (state.launchPhase === 'playing') return;
    document.getElementById('dockProgressTrack')?.classList.remove('hidden');
    document.getElementById('progressPercent')?.classList.remove('hidden');
    document.getElementById('progressPercent').textContent = `${p.percent}%`;
    document.getElementById('progressBar').style.width = `${p.percent}%`;
    if (!String(p.type || '').startsWith('horizon-')) {
      document.getElementById('statusText').textContent = `Đang tải (${p.type}): ${p.task}/${p.total}`;
    }
  });
  window.aetherAPI.onStatus((st) => {
    if (state.launchPhase !== 'playing') {
      document.getElementById('statusText').textContent = st;
      if (!String(st || '').includes('%')) {
        document.getElementById('progressPercent')?.classList.add('hidden');
      }
    }
    appendLog(st, 'info');
  });
  window.aetherAPI.onLog((line) => {
    appendLog(line);
    if (state.launchPhase === 'starting' && (line.includes('LWJGL') || line.includes('OpenAL initialized') || line.includes('Sound engine started') || line.includes('Created: ') || line.includes('Setting user:'))) {
      if (skinViewer) skinViewer.renderPaused = true;
      document.documentElement.classList.add('is-gameplay-hibernated');
      setLaunchUiState('playing', '🟢 Đang chơi Minecraft — Ngủ đông 0% GPU');
    }
  });
  window.aetherAPI.onGameReady(() => {
    if (skinViewer) skinViewer.renderPaused = true;
    document.documentElement.classList.add('is-gameplay-hibernated');
    setLaunchUiState('playing', '🟢 Đang chơi Minecraft — Ngủ đông 0% GPU');
  });
  window.aetherAPI.onClose(async (code) => {
    document.documentElement.classList.remove('is-gameplay-hibernated');
    if (skinViewer) skinViewer.renderPaused = false;
    state.activeLaunchContext = null;
    await refreshInstalledVersions();
    updateSummaryUI();
    if (typeof renderLocalWorlds === 'function') renderLocalWorlds();
    const isNormalExit = code === 0 || code === null || code === undefined || state._manualForceKilled;
    const exitMsg = isNormalExit
      ? 'Đã thoát Minecraft mượt mà (Mã: 0)'
      : `Minecraft đã đóng bất thường (Mã: ${code}) — Bác Sĩ Crash đang kiểm tra...`;
    setLaunchUiState('idle', exitMsg);
    if (typeof window.pushTopNotification === 'function') window.pushTopNotification(`🎮 ${exitMsg}`);
    if (!isNormalExit && typeof window.openCrashDoctorModal === 'function') {
      window.openCrashDoctorModal(code, false);
    }
    state._manualForceKilled = false;
  });
});
