// ==========================================
// STICKER MAP — ПОЛНАЯ ЛОГИКА (v3.0 VPS + WEBP + КРЮ + SMARTCAPTCHA)
// ==========================================

const API_URL = (
  window.STICKERMAP_API_URL ||
  window.STICKERMAP_ACTION_URL ||
  (window.location.origin && window.location.origin.startsWith('http')
    ? `${window.location.origin}/api/action`
    : '/api/action')
);

const DEFAULT_CREW_COLOR = '#2ecc71';
const ADMIN_CREW_COLOR = '#e74c3c';
const HOTSPOT_COLOR = '#9b59b6';
const DEFAULT_AVATAR = 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80" viewBox="0 0 80 80"><rect width="80" height="80" rx="40" fill="%23252a34"/><circle cx="40" cy="30" r="14" fill="%239aa0a6"/><path d="M16 68c2-13 12-20 24-20s22 7 24 20" fill="%239aa0a6"/></svg>';

const CREW_PALETTE = [
  '#2ecc71', '#3498db', '#9b59b6', '#e67e22',
  '#f1c40f', '#1abc9c', '#ff6b81', '#00cec9',
  '#a29bfe', '#fd79a8', '#55efc4', '#74b9ff'
];

const TYPE_META = {
  sticker:  { label: 'Стикер',   badgeClass: 'badge-sticker' },
  graffiti: { label: 'Граффити', badgeClass: 'badge-graffiti' },
  tag:      { label: 'Тег',      badgeClass: 'badge-tag' }
};

const STATUS_META = {
  ok:      { label: 'На месте',     cls: 'status-ok' },
  damaged: { label: 'Повреждён',   cls: 'status-damaged' },
  gone:    { label: 'Сорван / Нет', cls: 'status-gone' }
};

function esc(str) {
  return String(str || '').replace(/[&<>"']/g, m => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[m]));
}

function getSafeImgSrc(url, fallback = DEFAULT_AVATAR) {
  const s = String(url || '').trim();
  if (!s) return fallback;
  if (s.startsWith('/uploads/') || s.startsWith('data:image/') || s.startsWith('blob:') || /^https?:\/\//i.test(s)) {
    return s;
  }
  return fallback;
}

function getThumbUrl(url) {
  const s = String(url || '').trim();
  if (s.startsWith('/uploads/spots/full/')) {
    return s.replace('/uploads/spots/full/', '/uploads/spots/thumb/');
  }
  return s;
}

function normalizeCrewName(name) {
  return String(name || '').trim();
}

function getCrewKey(name) {
  return normalizeCrewName(name).toLowerCase();
}

function isValidHex(c) {
  return typeof c === 'string' && /^#[0-9A-Fa-f]{6}$/.test(c.trim());
}

function hashColor(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) {
    h = (h * 31 + str.charCodeAt(i)) >>> 0;
  }
  return CREW_PALETTE[h % CREW_PALETTE.length];
}

function getCrewColor(crewName, fallbackColor = null) {
  const key = getCrewKey(crewName);
  if (!key) return isValidHex(fallbackColor) ? fallbackColor : DEFAULT_CREW_COLOR;
  if (key === 'admin' || key === 'админ') return ADMIN_CREW_COLOR;
  if (crewColorsCache[key] && isValidHex(crewColorsCache[key])) return crewColorsCache[key];
  if (isValidHex(fallbackColor)) return fallbackColor;
  return hashColor(key);
}

// ==========================================
// СОСТОЯНИЕ И КЭШ
// ==========================================
let map = null;
let spotsLayer = null;
let zonesLayer = null;
let draftMarker = null;
let pendingCoords = null;
let selectedSpotId = null;
let editingSpotId = null;
let currentUser = null;
let isAuthReady = false;
let isInitialSpotsLoaded = false;

let isAdmin = false;
let isModerator = false;
let isPremium = false;
let moderatorsList = [];
let premiumUsersList = [];

let spots = [];
let crewColorsCache = {};
let userProfile = {
  nickname: '',
  avatarUrl: '',
  zoneColor: DEFAULT_CREW_COLOR,
  crewType: 'solo',
  crewName: '',
  crewRank: '',
  crewMembers: [],
  crewCode: ''
};

let filterType = 'all';
let filterStatus = 'all';
let filterAuthorMode = 'all';
let filterCrewOnly = false;
let showZones = true;
let showSpots = true;
let isPickMode = false;
let isSelectMode = false;
let selectedIds = new Set();
let isLegendOpen = false;
let isModPanelOpen = false;
let isAdminPanelOpen = false;
let modTab = 'pending';
let newSpotPhotos = [];
let editSpotPhotos = [];
let lightboxPhotos = [];
let lightboxIndex = 0;
let smartCaptchaToken = '';

const spotPhotoCache = new Map();
const inFlightPhotoRequests = new Set();

function isPrivilegedUser() {
  return Boolean(isAdmin || isModerator);
}

// ==========================================
// БЕЗОПАСНЫЙ API КЛИЕНТ
// ==========================================
async function callSecureApi(action, payload = {}, requireAuth = true, extraHeaders = {}) {
  let idToken = '';
  if (currentUser && typeof currentUser.getIdToken === 'function') {
    idToken = await currentUser.getIdToken();
  } else if (requireAuth) {
    throw new Error('Требуется авторизация');
  }

  const headers = {
    'Content-Type': 'application/json',
    ...extraHeaders
  };
  if (idToken) {
    headers['Authorization'] = `Bearer ${idToken}`;
  }

  const resp = await fetch(API_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action, payload })
  });

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data.error) {
    throw new Error(data.error || `Ошибка сервера (${resp.status})`);
  }
  return data;
}

// ==========================================
// ОПТИМИЗИРОВАННАЯ ЗАГРУЗКА ФОТО
// ==========================================
async function fetchSpotPhotosById(spotId) {
  if (!spotId) return [];
  if (spotPhotoCache.has(spotId)) return spotPhotoCache.get(spotId);

  const spot = spots.find(s => s.id === spotId);
  if (spot && Array.isArray(spot.photos) && spot.photos.length > 0) {
    spotPhotoCache.set(spotId, spot.photos);
    return spot.photos;
  }

  if (inFlightPhotoRequests.has(spotId)) return [];
  inFlightPhotoRequests.add(spotId);

  try {
    const data = await callSecureApi('get_spot_photos', { spotIds: [spotId] }, false);
    const item = (data.items || [])[0];
    const photos = item && Array.isArray(item.photos) ? item.photos : [];
    spotPhotoCache.set(spotId, photos);
    if (spot) spot.photos = photos;
    return photos;
  } catch (e) {
    console.warn('Ошибка загрузки фото точки:', e.message);
    return [];
  } finally {
    inFlightPhotoRequests.delete(spotId);
  }
}

async function loadVisiblePinPhotos() {
  if (!map || !spotsLayer) return;
  const bounds = map.getBounds();
  const visibleIds = [];

  spots.forEach(s => {
    if (!s.hasPhoto) return;
    if (spotPhotoCache.has(s.id) || (Array.isArray(s.photos) && s.photos.length > 0)) return;
    if (bounds && bounds.contains([s.lat, s.lng])) {
      visibleIds.push(s.id);
    }
  });

  const batch = visibleIds.slice(0, 24);
  if (batch.length === 0) return;

  try {
    const data = await callSecureApi('get_spot_photos', { spotIds: batch }, false);
    (data.items || []).forEach(item => {
      const photos = Array.isArray(item.photos) ? item.photos : [];
      spotPhotoCache.set(item.id, photos);
      const sp = spots.find(x => x.id === item.id);
      if (sp) sp.photos = photos;
    });
    renderSpots();
  } catch (e) {
    console.warn('Фоновая догрузка фото не удалась:', e.message);
  }
}

// ==========================================
// ИНИЦИАЛИЗАЦИЯ КАРТЫ
// ==========================================
function initMap() {
  if (typeof L === 'undefined') {
    console.error('Leaflet не загружен');
    return;
  }

  map = L.map('map', {
    center: [55.7558, 37.6173],
    zoom: 12,
    zoomControl: true,
    preferCanvas: true
  });

  L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
    attribution: '&copy; OpenStreetMap &copy; CARTO',
    subdomains: 'abcd',
    maxZoom: 19
  }).addTo(map);

  zonesLayer = L.layerGroup().addTo(map);
  spotsLayer = L.layerGroup().addTo(map);

  map.on('click', (e) => {
    if (isPickMode) {
      setPendingCoords(e.latlng.lat, e.latlng.lng);
      exitPickMode();
      openAddSpotModal();
    }
  });

  map.on('moveend zoomend', () => {
    renderZones();
    loadVisiblePinPhotos();
  });

  renderControlPanel();
  renderLegend();
  subscribeSpots();
}

// ==========================================
// ЗАГРУЗКА И СИНХРОНИЗАЦИЯ ТОЧЕК
// ==========================================
async function subscribeSpots() {
  try {
    const data = await callSecureApi('get_spots', {}, false);
    const list = Array.isArray(data.spots) ? data.spots : [];
    spots = list.map(row => {
      const existing = spots.find(s => s.id === row.id);
      const cachedPhotos = spotPhotoCache.get(row.id);
      const photos = Array.isArray(row.photos) && row.photos.length > 0
        ? row.photos
        : (cachedPhotos || (existing && existing.photos) || (row.coverPhoto ? [row.coverPhoto] : []));
      if (photos.length > 0) spotPhotoCache.set(row.id, photos);

      return {
        ...row,
        crewMentions: Array.isArray(row.crewMentions) ? row.crewMentions : [],
        photos
      };
    });

    isInitialSpotsLoaded = true;
    renderZones();
    renderSpots();
    renderModPanel();
    renderMySpotsManager();
    loadVisiblePinPhotos();
  } catch (err) {
    console.error('Ошибка загрузки точек:', err);
    isInitialSpotsLoaded = true;
    renderSpots();
  }
}

// ==========================================
// РАСЧЁТ ТЕРРИТОРИЙ И ЗОН (БОЛЕЕ ТОЧНЫЕ И АККУРАТНЫЕ)
// ==========================================
function getSpotRadiusMeters(spot) {
  if (spot.isHotspot) return 420;
  return spot.publishAs === 'crew' ? 240 : 180;
}

function getEffectiveZoneOwner(spot) {
  const crew = normalizeCrewName(spot.authorCrew);
  if (spot.publishAs === 'crew' && crew) {
    return {
      key: `crew:${getCrewKey(crew)}`,
      label: `Крю: ${crew}`,
      crewName: crew,
      color: getCrewColor(crew, spot.authorColor)
    };
  }
  const author = (spot.authorName || 'Автор').trim() || 'Автор';
  return {
    key: `solo:${spot.authorUid || author.toLowerCase()}`,
    label: author,
    crewName: '',
    color: isValidHex(spot.authorColor) ? spot.authorColor : DEFAULT_CREW_COLOR
  };
}

function isSpotPubliclyActive(spot) {
  if (spot.rejected) return false;
  if (Array.isArray(spot.reportedBy) && spot.reportedBy.length > 0) return false;
  if (spot.approved === false) return false;
  return true;
}

function computeTerritoryZones(activeSpots) {
  if (typeof turf === 'undefined' || !Array.isArray(activeSpots) || activeSpots.length === 0) {
    return [];
  }

  const groups = new Map();
  activeSpots.forEach(spot => {
    const owner = getEffectiveZoneOwner(spot);
    const radiusKm = getSpotRadiusMeters(spot) / 1000;
    const circle = turf.circle([spot.lng, spot.lat], radiusKm, { steps: 48, units: 'kilometers' });

    if (!groups.has(owner.key)) {
      groups.set(owner.key, {
        ...owner,
        polygons: [circle],
        spotCount: 1,
        points: [[spot.lat, spot.lng]]
      });
    } else {
      const g = groups.get(owner.key);
      g.polygons.push(circle);
      g.spotCount += 1;
      g.points.push([spot.lat, spot.lng]);
    }
  });

  const built = [];
  for (const g of groups.values()) {
    let unionPoly = g.polygons[0];
    for (let i = 1; i < g.polygons.length; i++) {
      try {
        const merged = turf.union(turf.featureCollection([unionPoly, g.polygons[i]]));
        if (merged) unionPoly = merged;
      } catch (e) {
        // Игнорируем вырожденную геометрию при объединении
      }
    }
    if (unionPoly) {
      built.push({
        ...g,
        geometry: unionPoly
      });
    }
  }

  // Сортируем по числу точек: более крупные территории рисуем ниже
  built.sort((a, b) => a.spotCount - b.spotCount);
  return built;
}

function renderZones() {
  if (!zonesLayer || !map) return;
  zonesLayer.clearLayers();
  if (!showZones) return;

  const activeSpots = spots.filter(isSpotPubliclyActive);
  const zones = computeTerritoryZones(activeSpots);

  zones.forEach(zone => {
    const layer = L.geoJSON(zone.geometry, {
      interactive: true,
      style: {
        color: zone.color,
        weight: 2.2,
        opacity: 0.85,
        fillColor: zone.color,
        fillOpacity: 0.16
      }
    });

    layer.bindTooltip(
      `<div style="font-weight:700;color:${esc(zone.color)}">${esc(zone.label)}</div><div>Точек в зоне: ${zone.spotCount}</div>`,
      { sticky: true, direction: 'top' }
    );

    layer.addTo(zonesLayer);
  });
}

// ==========================================
// РЕНДЕР ТОЧЕК НА КАРТЕ
// ==========================================
function passesFilters(spot) {
  if (!isPrivilegedUser()) {
    if (!isSpotPubliclyActive(spot) && spot.authorUid !== (currentUser && currentUser.uid)) {
      return false;
    }
  }
  if (filterType !== 'all' && spot.spotType !== filterType) return false;
  if (filterStatus !== 'all' && spot.status !== filterStatus) return false;
  if (filterCrewOnly && spot.publishAs !== 'crew') return false;

  if (filterAuthorMode === 'mine' && currentUser) {
    if (spot.authorUid !== currentUser.uid) return false;
  } else if (filterAuthorMode === 'my_crew') {
    const myCrew = getCrewKey(userProfile.crewName);
    if (!myCrew || getCrewKey(spot.authorCrew) !== myCrew) return false;
  }

  return true;
}

function renderSpots() {
  if (!spotsLayer || !map) return;
  spotsLayer.clearLayers();
  if (!showSpots) return;

  const filtered = spots.filter(passesFilters);

  filtered.forEach(spot => {
    const color = spot.isHotspot
      ? HOTSPOT_COLOR
      : getCrewColor(spot.authorCrew, spot.authorColor);
    const isReported = Array.isArray(spot.reportedBy) && spot.reportedBy.length > 0;
    const isPending = spot.approved === false && !spot.rejected;
    const isSelected = selectedIds.has(spot.id);

    const iconHtml = `
      <div class="pin-wrap ${isReported ? 'pin-reported' : ''} ${isPending ? 'pin-pending' : ''} ${isSelected ? 'pin-selected' : ''}" style="--pin-color:${esc(color)}">
        <div class="pin-dot"></div>
      </div>
    `;

    const marker = L.marker([spot.lat, spot.lng], {
      icon: L.divIcon({
        className: 'custom-pin-icon',
        html: iconHtml,
        iconSize: [28, 28],
        iconAnchor: [14, 14]
      })
    });

    marker.on('click', async () => {
      if (isSelectMode) {
        toggleSelectSpot(spot.id);
        return;
      }
      selectedSpotId = spot.id;
      const photos = await fetchSpotPhotosById(spot.id);
      openSpotPopup(marker, { ...spot, photos });
    });

    marker.addTo(spotsLayer);
  });
}

function openSpotPopup(marker, spot) {
  const typeMeta = TYPE_META[spot.spotType] || TYPE_META.sticker;
  const stMeta = STATUS_META[spot.status] || STATUS_META.ok;
  const photos = Array.isArray(spot.photos) && spot.photos.length > 0
    ? spot.photos
    : (spot.coverPhoto ? [spot.coverPhoto] : []);

  const hasReported = Array.isArray(spot.reportedBy) && currentUser && spot.reportedBy.includes(currentUser.uid);
  const hasLiked = Array.isArray(spot.likes) && currentUser && spot.likes.includes(currentUser.uid);
  const likesCount = Array.isArray(spot.likes) ? spot.likes.length : 0;

  const canEdit = Boolean(currentUser && (isPrivilegedUser() || spot.authorUid === currentUser.uid));
  const mentionsHtml = Array.isArray(spot.crewMentions) && spot.crewMentions.length > 0
    ? `<div class="popup-mentions">👥 Отмечены из крю: <b>${spot.crewMentions.map(m => '@' + esc(m)).join(', ')}</b></div>`
    : '';

  const modBadgeHtml = (isPrivilegedUser() && Array.isArray(spot.reportedBy) && spot.reportedBy.length > 0)
    ? `<div class="popup-mod-alert">⚠️ Скрыто после жалобы (${spot.reportedBy.length}) — требуется проверка модератора</div>`
    : (spot.approved === false
        ? `<div class="popup-mod-pending">⏳ Ожидает проверку модератора</div>`
        : '');

  const galleryHtml = photos.length > 0
    ? `<div class="popup-gallery">${photos.map((p, idx) => `
        <img src="${esc(getSafeImgSrc(getThumbUrl(p)))}" data-full="${esc(getSafeImgSrc(p))}" data-idx="${idx}" class="popup-photo-thumb" alt="фото" />
      `).join('')}</div>`
    : '';

  const html = `
    <div class="spot-popup">
      ${modBadgeHtml}
      <div class="popup-header">
        <img src="${esc(getSafeImgSrc(spot.authorAvatar))}" class="popup-avatar" alt="автор" />
        <div>
          <div class="popup-author">${esc(spot.authorName || 'Автор')}</div>
          <div class="popup-sub">${spot.publishAs === 'crew' && spot.authorCrew ? `Крю: ${esc(spot.authorCrew)}` : 'Соло'} • <span class="${stMeta.cls}">${esc(stMeta.label)}</span></div>
        </div>
        <span class="badge ${typeMeta.badgeClass}">${esc(typeMeta.label)}</span>
      </div>
      <div class="popup-title">${esc(spot.title || 'Без названия')}</div>
      ${spot.note ? `<div class="popup-note">${esc(spot.note)}</div>` : ''}
      ${mentionsHtml}
      ${galleryHtml}
      <div class="popup-actions">
        <button type="button" class="btn-mini ${hasLiked ? 'active' : ''}" onclick="toggleRespect('${esc(spot.id)}')">🔥 ${likesCount}</button>
        <button type="button" class="btn-mini" onclick="voteSpotStatus('${esc(spot.id)}', 'alive')">✅ Жив (${spot.aliveVotes || 0})</button>
        <button type="button" class="btn-mini" onclick="voteSpotStatus('${esc(spot.id)}', 'buff')">❌ Нет (${spot.buffVotes || 0})</button>
        <button type="button" class="btn-mini danger ${hasReported ? 'active' : ''}" onclick="reportSpot('${esc(spot.id)}')">🚩 Жалоба</button>
        ${canEdit ? `<button type="button" class="btn-mini" onclick="openEditSpotModal('${esc(spot.id)}')">✏️</button>` : ''}
      </div>
    </div>
  `;

  marker.bindPopup(html, { maxWidth: 320 }).openPopup();

  setTimeout(() => {
    const popupEl = document.querySelector('.leaflet-popup-content');
    if (!popupEl) return;
    popupEl.querySelectorAll('.popup-photo-thumb').forEach(img => {
      img.addEventListener('click', () => {
        const fullList = photos.map(u => getSafeImgSrc(u));
        const idx = Number(img.getAttribute('data-idx') || 0);
        openLightbox(fullList, idx);
      });
    });
  }, 20);
}

// ==========================================
// ДЕЙСТВИЯ С ТОЧКАМИ (ЖАЛОБЫ ПО 1 РЕПОРТУ, ЛАЙКИ, ГОЛОСА)
// ==========================================
async function toggleRespect(spotId) {
  if (!currentUser) return alert('Войди в аккаунт, чтобы ставить респект');
  try {
    const data = await callSecureApi('toggle_respect', { spotId });
    const sp = spots.find(s => s.id === spotId);
    if (sp) sp.likes = data.likes || [];
    renderSpots();
  } catch (e) {
    alert(e.message);
  }
}

async function reportSpot(spotId) {
  if (!currentUser) return alert('Войди в аккаунт, чтобы отправить жалобу');
  try {
    const data = await callSecureApi('report_spot', { spotId });
    const sp = spots.find(s => s.id === spotId);
    if (sp) sp.reportedBy = data.reportedBy || [];
    if (map) map.closePopup();
    renderZones();
    renderSpots();
    renderModPanel();
    renderMySpotsManager();
    alert('Жалоба отправлена! Точка скрыта с карты и передана модераторам на проверку.');
  } catch (e) {
    alert(e.message);
  }
}

async function voteSpotStatus(spotId, vote) {
  if (!currentUser) return alert('Войди в аккаунт, чтобы голосовать');
  try {
    const data = await callSecureApi('vote_status', { spotId, vote });
    if (data.spot) {
      const sp = spots.find(s => s.id === spotId);
      if (sp) {
        sp.aliveVotes = data.spot.aliveVotes;
        sp.buffVotes = data.spot.buffVotes;
        sp.status = data.spot.status;
      }
    }
    renderSpots();
  } catch (e) {
    alert(e.message);
  }
}

// ==========================================
// ДОБАВЛЕНИЕ И РЕДАКТИРОВАНИЕ ТОЧЕК (С ОТМЕТКАМИ КРЮ)
// ==========================================
function enterPickMode() {
  if (!currentUser) return alert('Сначала войди в аккаунт');
  isPickMode = true;
  if (map && map.getContainer) {
    map.getContainer().style.cursor = 'crosshair';
  }
  alert('Кликни по карте, чтобы выбрать место для работы');
}

function exitPickMode() {
  isPickMode = false;
  if (map && map.getContainer) {
    map.getContainer().style.cursor = '';
  }
}

function setPendingCoords(lat, lng) {
  pendingCoords = { lat, lng };
  const latInp = document.getElementById('spotLat');
  const lngInp = document.getElementById('spotLng');
  if (latInp) latInp.value = lat.toFixed(6);
  if (lngInp) lngInp.value = lng.toFixed(6);

  if (draftMarker && map) {
    map.removeLayer(draftMarker);
  }
  if (map) {
    draftMarker = L.circleMarker([lat, lng], {
      radius: 8,
      color: '#ffffff',
      weight: 2,
      fillColor: userProfile.zoneColor || DEFAULT_CREW_COLOR,
      fillOpacity: 0.9
    }).addTo(map);
  }
}

function renderCrewMentionsSelector(containerId, selectedList = []) {
  const box = document.getElementById(containerId);
  if (!box) return;

  const publishAsEl = document.getElementById(containerId === 'editCrewMentionsBox' ? 'editSpotPublishAs' : 'spotPublishAs');
  const isCrewPublish = publishAsEl ? publishAsEl.value === 'crew' : (userProfile.crewType === 'crew');
  const members = Array.isArray(userProfile.crewMembers) ? userProfile.crewMembers : [];

  if (!userProfile.crewName || !isCrewPublish) {
    box.style.display = 'none';
    box.innerHTML = '';
    return;
  }

  box.style.display = 'block';
  const selectedSet = new Set(selectedList.map(x => String(x).toLowerCase()));

  const chipsHtml = members
    .filter(m => m.nickname && m.nickname !== userProfile.nickname)
    .map(m => {
      const checked = selectedSet.has(String(m.nickname).toLowerCase()) ? 'checked' : '';
      return `
        <label class="crew-mention-chip">
          <input type="checkbox" class="crew-mention-cb" value="${esc(m.nickname)}" ${checked} />
          <span>@${esc(m.nickname)}</span>
          <small>(${esc(m.rank || 'Участник')})</small>
        </label>
      `;
    }).join('');

  box.innerHTML = `
    <div class="field-label">Отметить участников крю «${esc(userProfile.crewName)}»:</div>
    <div class="crew-mentions-list">${chipsHtml || '<span class="muted">Пока нет других участников в крю</span>'}</div>
    <input type="text" class="input crew-mention-custom" placeholder="Или впиши ники через запятую..." value="${esc(selectedList.join(', '))}" />
  `;
}

function collectCrewMentions(containerId) {
  const box = document.getElementById(containerId);
  if (!box) return [];
  const chosen = [];
  box.querySelectorAll('.crew-mention-cb:checked').forEach(cb => chosen.push(cb.value));
  const customInp = box.querySelector('.crew-mention-custom');
  if (customInp && customInp.value.trim()) {
    customInp.value.split(',').forEach(part => {
      const clean = part.replace(/^@+/, '').trim();
      if (clean) chosen.push(clean);
    });
  }
  return Array.from(new Set(chosen)).slice(0, 10);
}

function openAddSpotModal() {
  if (!currentUser) return alert('Сначала войди в аккаунт');
  newSpotPhotos = [];
  const modal = document.getElementById('addSpotModal');
  if (!modal) return;
  modal.style.display = 'flex';

  const pubSelect = document.getElementById('spotPublishAs');
  if (pubSelect) {
    pubSelect.value = userProfile.crewType === 'crew' && userProfile.crewName ? 'crew' : 'solo';
    pubSelect.onchange = () => renderCrewMentionsSelector('addCrewMentionsBox', collectCrewMentions('addCrewMentionsBox'));
  }

  renderCrewMentionsSelector('addCrewMentionsBox', []);
  renderPhotoPreviews('newSpotPhotoPreviews', newSpotPhotos, idx => {
    newSpotPhotos.splice(idx, 1);
    renderPhotoPreviews('newSpotPhotoPreviews', newSpotPhotos, null);
  });
}

function renderPhotoPreviews(containerId, list, onRemove) {
  const el = document.getElementById(containerId);
  if (!el) return;
  el.innerHTML = list.map((src, i) => `
    <div class="photo-thumb-item">
      <img src="${esc(getSafeImgSrc(src))}" alt="preview" />
      ${onRemove ? `<button type="button" class="photo-remove-btn" data-remove-idx="${i}">×</button>` : ''}
    </div>
  `).join('');

  if (onRemove) {
    el.querySelectorAll('.photo-remove-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.getAttribute('data-remove-idx'));
        onRemove(idx);
      });
    });
  }
}

async function handleSpotPhotoFiles(files, targetArray, previewId) {
  for (const file of Array.from(files || [])) {
    if (targetArray.length >= 5) break;
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    const uploaded = await callSecureApi('upload_image', {
      folder: 'spots',
      imageData: dataUrl
    });
    targetArray.push(uploaded.fullUrl || uploaded.thumbUrl);
  }
  renderPhotoPreviews(previewId, targetArray, idx => {
    targetArray.splice(idx, 1);
    renderPhotoPreviews(previewId, targetArray, null);
  });
}

async function submitNewSpot(e) {
  if (e && e.preventDefault) e.preventDefault();
  if (!currentUser) return alert('Войди в аккаунт');

  const lat = Number(document.getElementById('spotLat')?.value ?? pendingCoords?.lat);
  const lng = Number(document.getElementById('spotLng')?.value ?? pendingCoords?.lng);
  const title = (document.getElementById('spotTitle')?.value || '').trim();
  const note = (document.getElementById('spotNote')?.value || '').trim();
  const spotType = document.getElementById('spotType')?.value || 'sticker';
  const status = document.getElementById('spotStatus')?.value || 'ok';
  const publishAs = document.getElementById('spotPublishAs')?.value || (userProfile.crewName ? 'crew' : 'solo');
  const crewMentions = publishAs === 'crew' ? collectCrewMentions('addCrewMentionsBox') : [];

  try {
    const res = await callSecureApi('create_spot', {
      spot: {
        lat,
        lng,
        title,
        note,
        spotType,
        status,
        publishAs,
        crewMentions,
        photos: newSpotPhotos,
        authorName: userProfile.nickname || currentUser.email || 'Автор',
        authorAvatar: userProfile.avatarUrl || '',
        authorColor: getCrewColor(userProfile.crewName, userProfile.zoneColor),
        authorCrew: publishAs === 'crew' ? userProfile.crewName : ''
      }
    });

    if (res.spot) {
      spots.push(res.spot);
      if (Array.isArray(res.spot.photos)) {
        spotPhotoCache.set(res.spot.id, res.spot.photos);
      }
    }

    const modal = document.getElementById('addSpotModal');
    if (modal) modal.style.display = 'none';
    if (draftMarker && map) {
      map.removeLayer(draftMarker);
      draftMarker = null;
    }

    renderZones();
    renderSpots();
    renderModPanel();
    renderMySpotsManager();
    alert('Точка отправлена!');
  } catch (err) {
    alert(err.message);
  }
}

async function openEditSpotModal(spotId) {
  const spot = spots.find(s => s.id === spotId);
  if (!spot) return;
  editingSpotId = spotId;
  const photos = await fetchSpotPhotosById(spotId);
  editSpotPhotos = [...photos];

  const modal = document.getElementById('editSpotModal');
  if (!modal) return;
  modal.style.display = 'flex';

  const tInp = document.getElementById('editSpotTitle');
  const nInp = document.getElementById('editSpotNote');
  const stSel = document.getElementById('editSpotStatus');
  const tySel = document.getElementById('editSpotType');
  const pubSel = document.getElementById('editSpotPublishAs');

  if (tInp) tInp.value = spot.title || '';
  if (nInp) nInp.value = spot.note || '';
  if (stSel) stSel.value = spot.status || 'ok';
  if (tySel) tySel.value = spot.spotType || 'sticker';
  if (pubSel) {
    pubSel.value = spot.publishAs || 'solo';
    pubSel.onchange = () => renderCrewMentionsSelector('editCrewMentionsBox', collectCrewMentions('editCrewMentionsBox'));
  }

  renderCrewMentionsSelector('editCrewMentionsBox', spot.crewMentions || []);
  renderPhotoPreviews('editSpotPhotoPreviews', editSpotPhotos, idx => {
    editSpotPhotos.splice(idx, 1);
    renderPhotoPreviews('editSpotPhotoPreviews', editSpotPhotos, null);
  });
}

async function submitEditSpot(e) {
  if (e && e.preventDefault) e.preventDefault();
  if (!editingSpotId) return;

  const updates = {
    title: (document.getElementById('editSpotTitle')?.value || '').trim(),
    note: (document.getElementById('editSpotNote')?.value || '').trim(),
    status: document.getElementById('editSpotStatus')?.value || 'ok',
    spotType: document.getElementById('editSpotType')?.value || 'sticker',
    publishAs: document.getElementById('editSpotPublishAs')?.value || 'solo',
    crewMentions: collectCrewMentions('editCrewMentionsBox')
  };
  if (editSpotPhotos.length > 0) {
    updates.photos = editSpotPhotos;
  }

  try {
    await callSecureApi('edit_spot', { spotId: editingSpotId, updates });
    const sp = spots.find(s => s.id === editingSpotId);
    if (sp) Object.assign(sp, updates);
    const modal = document.getElementById('editSpotModal');
    if (modal) modal.style.display = 'none';
    renderZones();
    renderSpots();
    renderMySpotsManager();
  } catch (err) {
    alert(err.message);
  }
}

// ==========================================
// ПРОФИЛЬ, КРЮ (ГЛАВНЫЙ / УЧАСТНИК) И СТАТУСЫ РАБОТ
// ==========================================
function getSpotModerationStatusBadge(spot) {
  if (spot.rejected) {
    return { text: 'Отклонено', cls: 'mod-status-rejected' };
  }
  if (Array.isArray(spot.reportedBy) && spot.reportedBy.length > 0) {
    return { text: 'Скрыто после жалобы — на проверке модератора', cls: 'mod-status-reported' };
  }
  if (spot.approved === false) {
    return { text: 'На проверке модератора', cls: 'mod-status-pending' };
  }
  return { text: 'Опубликовано', cls: 'mod-status-approved' };
}

function renderMySpotsManager() {
  const container = document.getElementById('mySpotsList');
  if (!container) return;

  if (!currentUser) {
    container.innerHTML = '<div class="muted">Войди в аккаунт, чтобы увидеть свои работы.</div>';
    return;
  }

  const mine = spots.filter(s => s.authorUid === currentUser.uid);
  if (mine.length === 0) {
    container.innerHTML = '<div class="muted">У тебя пока нет добавленных работ.</div>';
    return;
  }

  container.innerHTML = mine.map(s => {
    const modBadge = getSpotModerationStatusBadge(s);
    const mentionsText = Array.isArray(s.crewMentions) && s.crewMentions.length > 0
      ? `<div class="my-spot-mentions">Отмечены: ${s.crewMentions.map(m => '@' + esc(m)).join(', ')}</div>`
      : '';

    return `
      <div class="my-spot-card">
        <div class="my-spot-top">
          <b>${esc(s.title || 'Без названия')}</b>
          <span class="mod-pill ${modBadge.cls}">${esc(modBadge.text)}</span>
        </div>
        ${mentionsText}
        <div class="my-spot-actions">
          <button type="button" class="btn-mini" onclick="focusSpotOnMap('${esc(s.id)}')">На карте</button>
          <button type="button" class="btn-mini" onclick="openEditSpotModal('${esc(s.id)}')">Изменить</button>
          <button type="button" class="btn-mini danger" onclick="deleteOwnSpot('${esc(s.id)}')">Удалить</button>
        </div>
      </div>
    `;
  }).join('');
}

function focusSpotOnMap(spotId) {
  const sp = spots.find(s => s.id === spotId);
  if (!sp || !map) return;
  const profileModal = document.getElementById('profileModal');
  if (profileModal) profileModal.style.display = 'none';
  map.setView([sp.lat, sp.lng], 16);
}

async function deleteOwnSpot(spotId) {
  if (!confirm('Удалить эту работу?')) return;
  try {
    await callSecureApi('delete_spot', { spotId });
    spots = spots.filter(s => s.id !== spotId);
    renderZones();
    renderSpots();
    renderMySpotsManager();
  } catch (e) {
    alert(e.message);
  }
}

function renderCrewInfoBlock() {
  const el = document.getElementById('crewInfoBox');
  if (!el) return;

  if (userProfile.crewType !== 'crew' || !userProfile.crewName) {
    el.innerHTML = '<div class="muted">Режим: Соло (без крю)</div>';
    return;
  }

  const rankLabel = userProfile.crewRank === 'Главный' ? 'Главный (Создатель крю)' : 'Участник';
  const members = Array.isArray(userProfile.crewMembers) ? userProfile.crewMembers : [];
  const listHtml = members.map(m => `
    <li class="crew-member-row">
      <span>${esc(m.nickname)}</span>
      <span class="crew-rank-tag ${m.rank === 'Главный' ? 'rank-leader' : 'rank-member'}">${esc(m.rank || 'Участник')}</span>
    </li>
  `).join('');

  el.innerHTML = `
    <div class="crew-header-line">
      <b>Крю: ${esc(userProfile.crewName)}</b>
      <span class="crew-rank-tag ${userProfile.crewRank === 'Главный' ? 'rank-leader' : 'rank-member'}">${esc(rankLabel)}</span>
    </div>
    <ul class="crew-members-list">${listHtml || '<li class="muted">Список участников обновится после сохранения</li>'}</ul>
  `;
}

async function saveProfileHandler(e) {
  if (e && e.preventDefault) e.preventDefault();
  if (!currentUser) return alert('Войди в аккаунт');

  const nickInp = document.getElementById('profileNickname');
  const colorInp = document.getElementById('profileColor');
  const crewTypeSel = document.getElementById('profileCrewType');
  const crewNameInp = document.getElementById('profileCrewName');
  const crewCodeInp = document.getElementById('profileCrewCode');

  const nickname = (nickInp?.value || '').trim() || 'Автор';
  const zoneColor = isValidHex(colorInp?.value) ? colorInp.value : DEFAULT_CREW_COLOR;
  const crewType = crewTypeSel?.value === 'crew' ? 'crew' : 'solo';
  const crewName = crewType === 'crew' ? (crewNameInp?.value || '').trim() : '';
  const crewCode = (crewCodeInp?.value || '').trim();

  try {
    let crewColor = zoneColor;
    if (crewType === 'crew' && crewName && crewCode) {
      const crewRes = await callSecureApi('save_crew', {
        crewName,
        inviteCode: crewCode,
        color: zoneColor
      });
      if (crewRes.color) crewColor = crewRes.color;
      crewColorsCache[getCrewKey(crewName)] = crewColor;
    }

    const profRes = await callSecureApi('save_profile', {
      profile: {
        nickname,
        avatarUrl: userProfile.avatarUrl || '',
        zoneColor: crewColor,
        crewType,
        crewName
      }
    });

    if (profRes.profile) {
      userProfile = {
        ...userProfile,
        ...profRes.profile
      };
    }

    await callSecureApi('sync_profile_spots', {
      updates: {
        authorName: userProfile.nickname,
        authorColor: userProfile.zoneColor,
        authorAvatar: userProfile.avatarUrl
      }
    });

    renderCrewInfoBlock();
    await subscribeSpots();
    alert('Профиль сохранён!');
  } catch (err) {
    alert(err.message);
  }
}

async function loadUserProfile() {
  if (!currentUser) return;
  try {
    const res = await callSecureApi('get_profile', {});
    if (res.profile) {
      userProfile = {
        ...userProfile,
        ...res.profile
      };
      if (userProfile.crewName && isValidHex(userProfile.zoneColor)) {
        crewColorsCache[getCrewKey(userProfile.crewName)] = userProfile.zoneColor;
      }
    }

    const nickInp = document.getElementById('profileNickname');
    const colorInp = document.getElementById('profileColor');
    const crewTypeSel = document.getElementById('profileCrewType');
    const crewNameInp = document.getElementById('profileCrewName');

    if (nickInp) nickInp.value = userProfile.nickname || '';
    if (colorInp) colorInp.value = userProfile.zoneColor || DEFAULT_CREW_COLOR;
    if (crewTypeSel) crewTypeSel.value = userProfile.crewType || 'solo';
    if (crewNameInp) crewNameInp.value = userProfile.crewName || '';

    renderCrewInfoBlock();
    renderMySpotsManager();
  } catch (e) {
    console.warn('Ошибка загрузки профиля:', e.message);
  }
}

// ==========================================
// МОДЕРАЦИЯ И ПАНЕЛЬ ФИЛЬТРОВ
// ==========================================
function renderModPanel() {
  const panel = document.getElementById('modPanelContent');
  if (!panel || !isPrivilegedUser()) return;

  const reportedSpots = spots.filter(s => Array.isArray(s.reportedBy) && s.reportedBy.length > 0 && !s.rejected);
  const pendingSpots = spots.filter(s => s.approved === false && !s.rejected);
  const queue = modTab === 'reported' ? reportedSpots : pendingSpots;

  if (queue.length === 0) {
    panel.innerHTML = `<div class="muted">В разделе «${modTab === 'reported' ? 'Жалобы' : 'На проверке'}» пока пусто.</div>`;
    return;
  }

  panel.innerHTML = queue.map(s => `
    <div class="mod-card">
      <div><b>${esc(s.title || 'Без названия')}</b> — ${esc(s.authorName || 'Автор')}</div>
      <div class="muted">Жалоб: ${(s.reportedBy || []).length} • Тип: ${esc(s.spotType)}</div>
      <div class="mod-card-actions">
        <button type="button" class="btn-mini" onclick="focusSpotOnMap('${esc(s.id)}')">Найти</button>
        <button type="button" class="btn-mini" onclick="approveModSpot('${esc(s.id)}')">Одобрить</button>
        <button type="button" class="btn-mini danger" onclick="rejectModSpot('${esc(s.id)}')">Отклонить</button>
      </div>
    </div>
  `).join('');
}

async function approveModSpot(spotId) {
  try {
    await callSecureApi('approve_spot', { spotId, modLabel: isAdmin ? 'Владелец' : 'Модератор' });
    await subscribeSpots();
  } catch (e) {
    alert(e.message);
  }
}

async function rejectModSpot(spotId) {
  const reason = prompt('Причина отклонения:', 'Не соответствует правилам') || 'Не соответствует правилам';
  try {
    await callSecureApi('reject_spot', { spotId, reason });
    await subscribeSpots();
  } catch (e) {
    alert(e.message);
  }
}

function renderControlPanel() {
  const el = document.getElementById('controlPanel');
  if (!el) return;
  el.innerHTML = `
    <div class="ctrl-row">
      <button type="button" class="btn-ctrl" onclick="enterPickMode()">+ Добавить точку</button>
      <button type="button" class="btn-ctrl ${showZones ? 'active' : ''}" onclick="showZones = !showZones; renderZones(); renderControlPanel();">Зоны</button>
      <button type="button" class="btn-ctrl ${showSpots ? 'active' : ''}" onclick="showSpots = !showSpots; renderSpots(); renderControlPanel();">Точки</button>
      <button type="button" class="btn-ctrl ${filterCrewOnly ? 'active' : ''}" onclick="filterCrewOnly = !filterCrewOnly; renderSpots(); renderControlPanel();">Только крю</button>
    </div>
  `;
}

function renderLegend() {
  const el = document.getElementById('mapLegend');
  if (!el) return;
  el.innerHTML = `
    <div class="legend-title">Зоны и точки</div>
    <div class="legend-item"><span class="dot" style="background:${DEFAULT_CREW_COLOR}"></span> Соло / Крю</div>
    <div class="legend-item"><span class="dot" style="background:${HOTSPOT_COLOR}"></span> Хотспот</div>
    <div class="legend-item"><span class="dot" style="background:${ADMIN_CREW_COLOR}"></span> Админ / Жалоба</div>
  `;
}

// ==========================================
// ЛАЙТБОКС И ЯНДЕКС SMARTCAPTCHA
// ==========================================
function openLightbox(photos, idx = 0) {
  if (!Array.isArray(photos) || photos.length === 0) return;
  lightboxPhotos = photos;
  lightboxIndex = Math.max(0, Math.min(idx, photos.length - 1));
  const lb = document.getElementById('lightboxModal');
  const img = document.getElementById('lightboxImg');
  if (lb && img) {
    img.src = getSafeImgSrc(lightboxPhotos[lightboxIndex]);
    lb.style.display = 'flex';
  }
}

function closeLightbox() {
  const lb = document.getElementById('lightboxModal');
  if (lb) lb.style.display = 'none';
}

window.onSmartCaptchaSuccess = function(token) {
  smartCaptchaToken = token || '';
};

async function verifyRegistrationCaptcha() {
  if (!smartCaptchaToken) return true;
  const res = await callSecureApi('verify_captcha', { captchaToken: smartCaptchaToken }, false);
  return Boolean(res.ok);
}

// ==========================================
// АВТОРИЗАЦИЯ (FIREBASE + ЗАГРУЗКА РОЛЕЙ И ПРОФИЛЯ)
// ==========================================
async function refreshRolesAndProfile() {
  if (!currentUser) {
    isAdmin = false;
    isModerator = false;
    isPremium = false;
    return;
  }

  try {
    const rolesRes = await callSecureApi('get_my_roles', {});
    isAdmin = Boolean(rolesRes.isOwner);
    isModerator = Boolean(rolesRes.isMod);
    isPremium = Boolean(rolesRes.isPremium);
    if (Array.isArray(rolesRes.moderators)) moderatorsList = rolesRes.moderators;
    if (Array.isArray(rolesRes.premiumUsers)) premiumUsersList = rolesRes.premiumUsers;
  } catch (e) {
    console.warn('Ошибка получения ролей:', e.message);
  }

  await loadUserProfile();
  renderControlPanel();
  renderZones();
  renderSpots();
  renderModPanel();
}

function initAuthListener() {
  if (typeof firebase === 'undefined' || !firebase.auth) {
    isAuthReady = true;
    return;
  }

  firebase.auth().onAuthStateChanged(async (user) => {
    currentUser = user || null;
    isAuthReady = true;

    const authBtn = document.getElementById('authStatusBtn');
    if (authBtn) {
      authBtn.textContent = currentUser ? (userProfile.nickname || currentUser.email || 'Профиль') : 'Войти';
    }

    if (currentUser) {
      await refreshRolesAndProfile();
    } else {
      isAdmin = false;
      isModerator = false;
      isPremium = false;
      userProfile = {
        nickname: '',
        avatarUrl: '',
        zoneColor: DEFAULT_CREW_COLOR,
        crewType: 'solo',
        crewName: '',
        crewRank: '',
        crewMembers: [],
        crewCode: ''
      };
      renderMySpotsManager();
      renderZones();
      renderSpots();
    }
  });
}

document.addEventListener('DOMContentLoaded', () => {
  initMap();
  initAuthListener();

  const addForm = document.getElementById('addSpotForm');
  if (addForm) addForm.addEventListener('submit', submitNewSpot);

  const editForm = document.getElementById('editSpotForm');
  if (editForm) editForm.addEventListener('submit', submitEditSpot);

  const profileForm = document.getElementById('profileForm');
  if (profileForm) profileForm.addEventListener('submit', saveProfileHandler);

  const newPhotosInp = document.getElementById('spotPhotosInput');
  if (newPhotosInp) {
    newPhotosInp.addEventListener('change', async (e) => {
      await handleSpotPhotoFiles(e.target.files, newSpotPhotos, 'newSpotPhotoPreviews');
    });
  }

  const editPhotosInp = document.getElementById('editSpotPhotosInput');
  if (editPhotosInp) {
    editPhotosInp.addEventListener('change', async (e) => {
      await handleSpotPhotoFiles(e.target.files, editSpotPhotos, 'editSpotPhotoPreviews');
    });
  }
});
