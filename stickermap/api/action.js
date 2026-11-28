const crypto = require('crypto');

const FIREBASE_PROJECT_ID = 'stickermap-df14d';
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://akoecseeheeafmgmrshv.supabase.co';
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const CLOUDINARY_CLOUD_NAME = 'akuq6jfv';
const CLOUDINARY_API_KEY = process.env.CLOUDINARY_API_KEY || '';
const CLOUDINARY_API_SECRET = process.env.CLOUDINARY_API_SECRET || '';

// #9: owner-email только из env, без хардкода
const OWNER_EMAILS = (process.env.OWNER_EMAILS || '')
  .split(',')
  .map(e => e.trim().toLowerCase())
  .filter(Boolean);

const BLOCKED_EMAILS = new Set([
  'loloanbk@gmail.com'
]);

// #6: CORS-whitelist
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map(o => o.trim())
  .filter(Boolean);

// #5: whitelist папок Cloudinary
const ALLOWED_FOLDERS = new Set([
  'stickermap/spots',
  'stickermap/avatars'
]);

// #7: лимит тела запроса
const MAX_BODY_BYTES = 100 * 1024; // 100 КБ

let cachedCerts = null;
let certsExpireAt = 0;

// #8: security-лог
function secLog(event, data = {}) {
  console.log(`[SECURITY] ${event}`, JSON.stringify(data));
}

async function getGoogleCerts() {
  if (cachedCerts && Date.now() < certsExpireAt) return cachedCerts;
  const res = await fetch('https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com');
  if (!res.ok) throw new Error('Не удалось получить сертификаты Firebase');
  const cacheControl = res.headers.get('cache-control') || '';
  const match = cacheControl.match(/max-age=(\d+)/);
  const maxAge = match ? parseInt(match[1], 10) : 3600;
  cachedCerts = await res.json();
  certsExpireAt = Date.now() + maxAge * 1000;
  return cachedCerts;
}

async function verifyFirebaseToken(authHeader) {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  const now = Math.floor(Date.now() / 1000);

  if (
    header.alg !== 'RS256' ||
    payload.aud !== FIREBASE_PROJECT_ID ||
    payload.iss !== `https://securetoken.google.com/${FIREBASE_PROJECT_ID}` ||
    typeof payload.sub !== 'string' ||
    !payload.sub ||
    payload.exp <= now
  ) {
    return null;
  }

  const certs = await getGoogleCerts();
  const cert = certs[header.kid];
  if (!cert) return null;

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${parts[0]}.${parts[1]}`);
  const isValid = verifier.verify(cert, parts[2], 'base64url');
  if (!isValid) return null;

  return {
    uid: payload.sub,
    email: (payload.email || '').trim().toLowerCase(),
    // #4: прокидываем флаг дальше
    emailVerified: Boolean(payload.email_verified),
    token
  };
}

async function sbRequest(path, options = {}) {
  if (!SUPABASE_SERVICE_KEY) {
    throw new Error('На сервере не задан SUPABASE_SERVICE_ROLE_KEY');
  }
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method: options.method || 'GET',
    headers: {
      apikey: SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
      'Content-Type': 'application/json',
      ...(options.prefer ? { Prefer: options.prefer } : {})
    },
    body: options.body ? JSON.stringify(options.body) : undefined
  });

  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    throw new Error((data && (data.message || data.error)) || `Supabase HTTP ${res.status}`);
  }
  return data;
}

async function sbRpc(fnName, args = {}) {
  if (!SUPABASE_SERVICE_KEY) {
    throw new Error('На сервере не задан SUPABASE_SERVICE_ROLE_KEY');
  }
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fnName}`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(args)
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    throw new Error((data && (data.message || data.error)) || `Supabase RPC HTTP ${res.status}`);
  }
  return data;
}

async function getUserRoles(email) {
  const clean = (email || '').trim().toLowerCase();
  if (!clean || BLOCKED_EMAILS.has(clean)) {
    return { isOwner: false, isMod: false, isPremium: false };
  }
  const isOwner = Boolean(OWNER_EMAILS.includes(clean));

  let rows = [];
  try {
    rows = await sbRequest(`staff_roles?email=eq.${encodeURIComponent(clean)}&select=role`);
  } catch (e) {
    console.warn('[getUserRoles] staff_roles query failed:', e.message);
    rows = [];
  }

  const rolesSet = new Set((rows || []).map(r => r.role));
  return {
    isOwner,
    isMod: isOwner || rolesSet.has('moderator'),
    isPremium: isOwner || rolesSet.has('premium')
  };
}

function sanitizeNickname(raw) {
  const cleaned = String(raw || 'Автор')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/t\.me\/\S+/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 24);
  return cleaned || 'Автор';
}

function sanitizePhotos(photos) {
  if (!Array.isArray(photos)) return [];
  return photos
    .filter(p => typeof p === 'string' && p.trim().startsWith(`https://res.cloudinary.com/${CLOUDINARY_CLOUD_NAME}/`))
    .map(p => p.trim())
    .slice(0, 5);
}

function cloudinaryPublicId(url) {
  const s = String(url);
  let m = s.match(/\/upload\/(?:[^/]+\/)*v\d+\/(.+)\.[a-zA-Z0-9]+$/);
  if (m) return decodeURIComponent(m[1]);
  m = s.match(/\/upload\/(.+)\.[a-zA-Z0-9]+$/);
  if (m) return decodeURIComponent(m[1]);
  return null;
}

async function deleteCloudinaryImages(urls) {
  if (!CLOUDINARY_API_KEY || !CLOUDINARY_API_SECRET || !Array.isArray(urls) || urls.length === 0) return;

  const uniqueUrls = Array.from(new Set(urls.filter(Boolean)));
  const tasks = uniqueUrls.map((url) => {
    const publicId = cloudinaryPublicId(url);
    if (!publicId) {
      console.warn('[deleteCloudinaryImages] cannot parse public_id from URL:', url);
      return Promise.resolve();
    }
    const timestamp = Math.floor(Date.now() / 1000);
    const sigStr = `public_id=${publicId}&timestamp=${timestamp}${CLOUDINARY_API_SECRET}`;
    const signature = crypto.createHash('sha1').update(sigStr).digest('hex');

    const form = new URLSearchParams();
    form.append('public_id', publicId);
    form.append('timestamp', String(timestamp));
    form.append('api_key', CLOUDINARY_API_KEY);
    form.append('signature', signature);

    return fetch(`https://api.cloudinary.com/v1_1/${CLOUDINARY_CLOUD_NAME}/image/destroy`, {
      method: 'POST',
      body: form
    }).then(async r => {
      if (!r.ok) {
        const t = await r.text().catch(() => '');
        console.warn('[deleteCloudinaryImages] destroy failed:', publicId, r.status, t);
      }
    }).catch(e => {
      console.warn('[deleteCloudinaryImages] network error:', publicId, e.message);
    });
  });

  await Promise.allSettled(tasks);
}

function buildInFilter(ids) {
  return ids
    .map(id => `"${String(id).replace(/"/g, '')}"`)
    .join(',');
}

module.exports = async function handler(req, res) {
  // #6: CORS — проверяем origin, но не блокируем same-origin / без Origin
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.length > 0 && !ALLOWED_ORIGINS.includes(origin)) {
    secLog('cors_rejected', { origin });
    return res.status(403).json({ error: 'Forbidden origin' });
  }
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  }
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  // #7: лимит размера тела
  const contentLength = Number(req.headers['content-length'] || 0);
  if (contentLength > MAX_BODY_BYTES) {
    secLog('body_too_large', { contentLength });
    return res.status(413).json({ error: 'Тело запроса слишком большое' });
  }

  try {
    const { action, payload = {} } = req.body || {};
    if (!action || typeof action !== 'string') {
      return res.status(400).json({ error: 'Не указано действие (action)' });
    }

    const user = await verifyFirebaseToken(req.headers.authorization);
    if (!user) {
      secLog('auth_failed', { action });
      return res.status(401).json({ error: 'Требуется авторизация' });
    }
    if (user.email && BLOCKED_EMAILS.has(user.email.trim().toLowerCase())) {
      secLog('blocked_user', { uid: user.uid, email: user.email, action });
      return res.status(403).json({ error: 'Аккаунт заблокирован' });
    }

    const roles = await getUserRoles(user.email);

    // #4: owner/staff требуют подтверждённый email
    if ((roles.isOwner || roles.isMod) && !user.emailVerified) {
      secLog('unverified_privileged_access', { uid: user.uid, email: user.email, action, isOwner: roles.isOwner, isMod: roles.isMod });
      return res.status(403).json({ error: 'Подтвердите email, чтобы использовать привилегии' });
    }

    // 1. Получение ролей
    if (action === 'get_my_roles') {
      if (roles.isOwner) {
        const allStaff = await sbRequest('staff_roles?select=email,role').catch((e) => {
          console.warn('[get_my_roles] staff_roles failed:', e.message);
          return [];
        });
        const moderators = Array.from(new Set(
          (allStaff || [])
            .filter(r => r.role === 'moderator')
            .map(r => String(r.email || '').trim().toLowerCase())
            .filter(em => em && !BLOCKED_EMAILS.has(em))
        ));
        const premiumUsers = Array.from(new Set(
          (allStaff || [])
            .filter(r => r.role === 'premium')
            .map(r => String(r.email || '').trim().toLowerCase())
            .filter(em => em && !BLOCKED_EMAILS.has(em))
        ));
        return res.status(200).json({ ...roles, moderators, premiumUsers });
      }
      return res.status(200).json(roles);
    }

    // 2. Управление модераторами и Premium
    if (action === 'manage_staff') {
      if (!roles.isOwner) {
        secLog('manage_staff_denied', { uid: user.uid, email: user.email });
        return res.status(403).json({ error: 'Доступ запрещён' });
      }
      const targetEmail = String(payload.email || '').trim().toLowerCase();
      const role = payload.role === 'premium' ? 'premium' : 'moderator';
      if (!targetEmail || !targetEmail.includes('@')) {
        return res.status(400).json({ error: 'Некорректный email' });
      }
      secLog('manage_staff', { by: user.email, target: targetEmail, role, mode: payload.mode });

      if (payload.mode === 'add') {
        await sbRequest('staff_roles', {
          method: 'POST',
          prefer: 'resolution=merge-duplicates',
          body: { email: targetEmail, role }
        });
      } else {
        await sbRequest(
          `staff_roles?email=eq.${encodeURIComponent(targetEmail)}&role=eq.${encodeURIComponent(role)}`,
          { method: 'DELETE' }
        );
      }
      return res.status(200).json({ ok: true });
    }

    // 3. Подпись загрузки в Cloudinary
    if (action === 'get_upload_signature') {
      if (!CLOUDINARY_API_KEY || !CLOUDINARY_API_SECRET) {
        return res.status(200).json({ unsigned: true });
      }
      const folder = String(payload.folder || 'stickermap/spots').replace(/[^a-zA-Z0-9/_-]/g, '');
      // #5: whitelist папок
      if (!ALLOWED_FOLDERS.has(folder)) {
        secLog('upload_folder_rejected', { uid: user.uid, folder });
        return res.status(400).json({ error: 'Недопустимая папка' });
      }
      const timestamp = Math.floor(Date.now() / 1000);
      const params = {
        folder,
        timestamp,
        upload_preset: 'stickermap'
      };
      const toSign = Object.keys(params)
        .sort()
        .map(k => `${k}=${params[k]}`)
        .join('&') + CLOUDINARY_API_SECRET;
      const signature = crypto.createHash('sha1').update(toSign).digest('hex');
      return res.status(200).json({
        signature,
        timestamp,
        apiKey: CLOUDINARY_API_KEY,
        uploadPreset: 'stickermap'
      });
    }

    // 4. Профили
    if (action === 'get_profile') {
      const rows = await sbRequest(`user_profiles?uid=eq.${encodeURIComponent(user.uid)}&select=*`).catch((e) => {
        console.warn('[get_profile] failed:', e.message);
        return [];
      });
      const row = Array.isArray(rows) ? rows[0] : null;
      if (!row) return res.status(200).json({ profile: null });
      return res.status(200).json({
        profile: {
          uid: row.uid,
          email: row.email || user.email || '',
          nickname: row.nickname || 'Автор',
          nicknameLower: (row.nickname || 'автор').toLowerCase(),
          avatarUrl: row.avatar_url || '',
          zoneColor: row.zone_color || '#2ecc71',
          crewType: row.crew_type || 'solo',
          crewName: row.crew_name || '',
          crewCode: '',
          updatedAt: Number(row.updated_at || 0)
        }
      });
    }

    if (action === 'save_profile') {
      const raw = payload.profile || {};
      const nickname = sanitizeNickname(raw.nickname);
      const nickLower = nickname.toLowerCase();
      const zoneColor = /^#[0-9A-Fa-f]{6}$/.test(raw.zoneColor || '') ? raw.zoneColor : '#2ecc71';
      const crewType = raw.crewType === 'crew' ? 'crew' : 'solo';
      const crewName = crewType === 'crew' ? String(raw.crewName || '').trim().slice(0, 24) : '';
      const avatarUrl = (typeof raw.avatarUrl === 'string' && raw.avatarUrl.startsWith(`https://res.cloudinary.com/${CLOUDINARY_CLOUD_NAME}/`))
        ? raw.avatarUrl
        : '';

      if (!roles.isOwner) {
        const dupes = await sbRequest(
          `user_profiles?nickname_lower=eq.${encodeURIComponent(nickLower)}&uid=neq.${encodeURIComponent(user.uid)}&select=uid`
        ).catch((e) => {
          console.warn('[save_profile] dup check failed:', e.message);
          return [];
        });
        if (Array.isArray(dupes) && dupes.length > 0) {
          return res.status(409).json({ error: `Ник «${nickname}» уже занят другим игроком!` });
        }
      }

      const nowTs = Date.now();
      await sbRequest('user_profiles', {
        method: 'POST',
        prefer: 'resolution=merge-duplicates',
        body: {
          uid: user.uid,
          email: user.email || '',
          nickname,
          nickname_lower: nickLower,
          avatar_url: avatarUrl,
          zone_color: zoneColor,
          crew_type: crewType,
          crew_name: crewName,
          updated_at: nowTs
        }
      });

      return res.status(200).json({
        profile: {
          uid: user.uid,
          email: user.email || '',
          nickname,
          nicknameLower: nickLower,
          avatarUrl,
          zoneColor,
          crewType,
          crewName,
          crewCode: '',
          updatedAt: nowTs
        }
      });
    }

    if (action === 'save_crew') {
      const crewName = String(payload.crewName || '').trim().slice(0, 24);
      const inviteCode = String(payload.inviteCode || '').trim().slice(0, 32);
      const chosenColor = /^#[0-9A-Fa-f]{6}$/.test(payload.color || '') ? payload.color : '#2ecc71';
      if (!crewName || !inviteCode) {
        return res.status(400).json({ error: 'Укажи название крю и инвайт-код' });
      }

      const crewId = crewName.toLowerCase();
      const existingRows = await sbRequest(`crews?id=eq.${encodeURIComponent(crewId)}&select=*`);
      const existing = Array.isArray(existingRows) ? existingRows[0] : null;

      if (existing) {
        const savedCode = String(existing.invite_code || '').trim();
        const ownerUid = String(existing.owner_uid || '').trim();
        const savedColor = existing.color || chosenColor;

        if (!roles.isOwner) {
          if (!savedCode || savedCode !== inviteCode) {
            secLog('crew_bad_invite', { uid: user.uid, crew: crewId });
            return res.status(403).json({ error: `Неверный инвайт-код для крю «${crewName}»` });
          }
        }

        if ((ownerUid && ownerUid === user.uid) || roles.isOwner) {
          await sbRequest(`crews?id=eq.${encodeURIComponent(crewId)}`, {
            method: 'PATCH',
            body: { color: chosenColor }
          });
          return res.status(200).json({ color: chosenColor });
        }
        return res.status(200).json({ color: savedColor });
      }

      await sbRequest('crews', {
        method: 'POST',
        prefer: 'resolution=merge-duplicates',
        body: {
          id: crewId,
          name: crewName,
          invite_code: inviteCode,
          color: chosenColor,
          owner_uid: user.uid,
          created_at: Date.now()
        }
      });
      return res.status(200).json({ color: chosenColor });
    }

    // 5. Создание точки
    if (action === 'create_spot' || action === 'create_privileged_spot') {
      const raw = payload.spot || {};
      const photos = sanitizePhotos(raw.photos);
      if (photos.length === 0) {
        return res.status(400).json({ error: 'Нужно прикрепить хотя бы одно фото' });
      }

      const lat = Number(raw.lat);
      const lng = Number(raw.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
        return res.status(400).json({ error: 'Некорректные координаты' });
      }
      if (!roles.isOwner && Math.abs(lat) < 0.001 && Math.abs(lng) < 0.001) {
        return res.status(400).json({ error: 'Некорректная точка на карте' });
      }

      if (!roles.isMod) {
        const recent = await sbRequest(
          `stickers?authorUid=eq.${encodeURIComponent(user.uid)}&order=createdAt.desc&limit=1&select=createdAt`
        ).catch((e) => {
          console.warn('[create_spot] antispam query failed (check column name):', e.message);
          return [];
        });
        if (Array.isArray(recent) && recent[0] && recent[0].createdAt) {
          const elapsed = Date.now() - Number(recent[0].createdAt);
          if (elapsed < 30000) {
            const waitSec = Math.ceil((30000 - elapsed) / 1000);
            return res.status(429).json({ error: `Слишком часто! Подожди ещё ${waitSec} сек.` });
          }
        }
      }

      const isAutoApproved = roles.isMod || roles.isPremium;
      const spotRecord = {
        id: String(raw.id || `sp_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`),
        spotType: ['sticker', 'graffiti', 'tag'].includes(raw.spotType) ? raw.spotType : 'sticker',
        publishAs: raw.publishAs === 'crew' ? 'crew' : 'solo',
        title: String(raw.title || 'Без названия').trim().slice(0, 60),
        status: ['ok', 'damaged', 'gone'].includes(raw.status) ? raw.status : 'ok',
        note: String(raw.note || '').trim().slice(0, 300),
        lat,
        lng,
        photos,
        isHotspot: roles.isOwner ? Boolean(raw.isHotspot) : false,
        isPremium: roles.isPremium,
        createdAt: Date.now(),
        approved: isAutoApproved,
        rejected: false,
        reportedBy: [],
        likes: [],
        aliveVotes: 0,
        buffVotes: 0,
        authorUid: user.uid,
        authorName: sanitizeNickname(raw.authorName),
        authorAvatar: typeof raw.authorAvatar === 'string' && raw.authorAvatar.startsWith(`https://res.cloudinary.com/${CLOUDINARY_CLOUD_NAME}/`) ? raw.authorAvatar : '',
        authorColor: /^#[0-9A-Fa-f]{6}$/.test(raw.authorColor || '') ? raw.authorColor : '#2ecc71',
        authorCrew: String(raw.authorCrew || '').trim().slice(0, 24)
      };

      const inserted = await sbRequest('stickers', {
        method: 'POST',
        prefer: 'return=representation',
        body: spotRecord
      });

      return res.status(200).json({ spot: Array.isArray(inserted) ? inserted[0] : spotRecord });
    }

    // 6. Редактирование точки
    if (action === 'edit_spot') {
      const spotId = String(payload.spotId || '').trim();
      const existingRows = await sbRequest(`stickers?id=eq.${encodeURIComponent(spotId)}&select=*`);
      const existing = existingRows && existingRows[0];
      if (!existing) return res.status(404).json({ error: 'Точка не найдена' });
      if (!roles.isMod && existing.authorUid !== user.uid) {
        secLog('edit_spot_denied', { uid: user.uid, spotId, authorUid: existing.authorUid });
        return res.status(403).json({ error: 'Нет прав на редактирование' });
      }

      const u = payload.updates || {};
      const patch = {};
      if (u.title !== undefined) patch.title = String(u.title).trim().slice(0, 60) || 'Без названия';
      if (u.note !== undefined) patch.note = String(u.note).trim().slice(0, 300);
      if (['ok', 'damaged', 'gone'].includes(u.status)) patch.status = u.status;
      if (['sticker', 'graffiti', 'tag'].includes(u.spotType)) patch.spotType = u.spotType;
      if (['solo', 'crew'].includes(u.publishAs)) patch.publishAs = u.publishAs;
      if (Array.isArray(u.photos)) {
        const cleanPhotos = sanitizePhotos(u.photos);
        if (cleanPhotos.length > 0) patch.photos = cleanPhotos;
      }
      if (roles.isOwner && typeof u.isHotspot === 'boolean') {
        patch.isHotspot = u.isHotspot;
      }

      await sbRequest(`stickers?id=eq.${encodeURIComponent(spotId)}`, {
        method: 'PATCH',
        body: patch
      });
      return res.status(200).json({ ok: true });
    }

    // 7. Удаление одной точки
    if (action === 'delete_spot') {
      const spotId = String(payload.spotId || '').trim();
      const rows = await sbRequest(`stickers?id=eq.${encodeURIComponent(spotId)}&select=id,authorUid,photos`);
      const target = rows && rows[0];
      if (!target) return res.status(200).json({ ok: true });
      if (!roles.isMod && target.authorUid !== user.uid) {
        secLog('delete_spot_denied', { uid: user.uid, spotId, authorUid: target.authorUid });
        return res.status(403).json({ error: 'Нет прав на удаление' });
      }

      await sbRequest(`stickers?id=eq.${encodeURIComponent(spotId)}`, { method: 'DELETE' });
      await deleteCloudinaryImages(target.photos);
      return res.status(200).json({ ok: true });
    }

    // 8. Массовое удаление своих работ
    if (action === 'bulk_delete_own') {
      const ids = Array.from(new Set((payload.spotIds || []).map(String).filter(Boolean))).slice(0, 100);
      if (ids.length === 0) return res.status(200).json({ ok: true });

      const inFilter = buildInFilter(ids);
      const ownedRows = await sbRequest(
        `stickers?id=in.(${inFilter})&authorUid=eq.${encodeURIComponent(user.uid)}&select=id,photos`
      );
      if (!ownedRows || ownedRows.length === 0) return res.status(200).json({ ok: true });

      const allUrls = ownedRows.flatMap(r => Array.isArray(r.photos) ? r.photos : []);
      const ownedFilter = buildInFilter(ownedRows.map(r => r.id));
      await sbRequest(
        `stickers?id=in.(${ownedFilter})&authorUid=eq.${encodeURIComponent(user.uid)}`,
        { method: 'DELETE' }
      );
      await deleteCloudinaryImages(allUrls);
      return res.status(200).json({ ok: true, deleted: ownedRows.length });
    }

    // 9. Массовое удаление на карте
    if (action === 'bulk_delete') {
      if (!roles.isOwner) {
        secLog('bulk_delete_denied', { uid: user.uid, email: user.email });
        return res.status(403).json({ error: 'Доступно только владельцу' });
      }
      const ids = Array.from(new Set((payload.spotIds || []).map(String).filter(Boolean))).slice(0, 100);
      if (ids.length === 0) return res.status(200).json({ ok: true });

      const inFilter = buildInFilter(ids);
      const targetRows = await sbRequest(`stickers?id=in.(${inFilter})&select=id,photos`);
      const allUrls = (targetRows || []).flatMap(r => Array.isArray(r.photos) ? r.photos : []);

      await sbRequest(`stickers?id=in.(${inFilter})`, { method: 'DELETE' });
      await deleteCloudinaryImages(allUrls);
      secLog('bulk_delete', { by: user.email, count: ids.length });
      return res.status(200).json({ ok: true });
    }

    // 9.1. Снос всех постов автора
    if (action === 'delete_author_spots') {
      if (!roles.isOwner) {
        secLog('delete_author_spots_denied', { uid: user.uid, email: user.email });
        return res.status(403).json({ error: 'Доступно только владельцу' });
      }
      const authorName = String(payload.authorName || '').trim();
      const authorUid = String(payload.authorUid || '').trim();
      if (!authorName && !authorUid) {
        return res.status(400).json({ error: 'Не указан автор' });
      }

      const filterQuery = (authorUid && authorUid !== 'admin')
        ? `authorUid=eq.${encodeURIComponent(authorUid)}`
        : `authorName=eq.${encodeURIComponent(authorName)}`;

      const targetRows = await sbRequest(`stickers?${filterQuery}&select=id,photos&limit=2000`);
      const allUrls = (targetRows || []).flatMap(r => Array.isArray(r.photos) ? r.photos : []);

      await sbRequest(`stickers?${filterQuery}`, { method: 'DELETE' });
      await deleteCloudinaryImages(allUrls);
      secLog('delete_author_spots', { by: user.email, authorUid, authorName, deleted: (targetRows || []).length });
      return res.status(200).json({ ok: true, deleted: (targetRows || []).length });
    }

    // 10. Модерация
    if (action === 'approve_spot') {
      if (!roles.isMod) return res.status(403).json({ error: 'Нужны права модератора' });
      const spotId = String(payload.spotId || '').trim();
      const modLabel = String(payload.modLabel || 'Модератор').slice(0, 32);
      await sbRequest(`stickers?id=eq.${encodeURIComponent(spotId)}`, {
        method: 'PATCH',
        body: { approved: true, rejected: false, reportedBy: [], approvedByLabel: modLabel }
      });
      return res.status(200).json({ ok: true, approvedByLabel: modLabel });
    }

    if (action === 'clear_reports') {
      if (!roles.isMod) return res.status(403).json({ error: 'Нужны права модератора' });
      const spotId = String(payload.spotId || '').trim();
      await sbRequest(`stickers?id=eq.${encodeURIComponent(spotId)}`, {
        method: 'PATCH',
        body: { approved: true, rejected: false, reportedBy: [] }
      });
      return res.status(200).json({ ok: true });
    }

    if (action === 'reject_spot') {
      if (!roles.isMod) return res.status(403).json({ error: 'Нужны права модератора' });
      const spotId = String(payload.spotId || '').trim();
      const reason = String(payload.reason || 'Не соответствует правилам').slice(0, 200);
      const rows = await sbRequest(`stickers?id=eq.${encodeURIComponent(spotId)}&select=id,title,authorUid,photos`);
      const target = rows && rows[0];

      if (target) {
        if (target.authorUid && target.authorUid !== 'admin') {
          await sbRequest('notifications', {
            method: 'POST',
            body: {
              user_uid: target.authorUid,
              spot_title: target.title || 'Без названия',
              reason,
              is_read: false
            }
          }).catch((e) => console.warn('[reject_spot] notification failed:', e.message));
        }
        await sbRequest(`stickers?id=eq.${encodeURIComponent(spotId)}`, { method: 'DELETE' });
        await deleteCloudinaryImages(target.photos);
      }
      return res.status(200).json({ ok: true });
    }

    // 11. Респекты, жалобы, голоса — через RPC
    if (action === 'toggle_respect') {
      const spotId = String(payload.spotId || '').trim();
      const likes = await sbRpc('toggle_spot_respect', { p_spot_id: spotId, p_uid: user.uid });
      return res.status(200).json({ likes });
    }

    if (action === 'report_spot') {
      const spotId = String(payload.spotId || '').trim();

      const spotId = String(payload.spotId || '').trim();
      const reportedBy = await sbRpc('report_spot', { p_spot_id: spotId, p_uid: user.uid });
      return res.status(200).json({ reportedBy });
    }

    if (action === 'vote_status') {
      const spotId = String(payload.spotId || '').trim();
      const vote = payload.vote === 'buff' ? 'buff' : 'alive';
      const result = await sbRpc('vote_spot_status', {
        p_spot_id: spotId,
        p_uid: user.uid,
        p_vote: vote
      });
      return res.status(200).json({ spot: result });
    }

    // 12. Синхронизация профиля на точках
    if (action === 'sync_profile_spots') {
      const u = payload.updates || {};
      const profileRows = await sbRequest(`user_profiles?uid=eq.${encodeURIComponent(user.uid)}&select=*`).catch((e) => {
        console.warn('[sync_profile_spots] profile fetch failed:', e.message);
        return [];
      });
      const prof = Array.isArray(profileRows) ? profileRows[0] : null;
      const crewName = prof ? String(prof.crew_name || '').trim().slice(0, 24) : '';
      const authorName = prof ? sanitizeNickname(prof.nickname) : sanitizeNickname(u.authorName);
      const authorColor = prof && /^#[0-9A-Fa-f]{6}$/.test(prof.zone_color || '')
        ? prof.zone_color
        : (/^#[0-9A-Fa-f]{6}$/.test(u.authorColor || '') ? u.authorColor : '#2ecc71');
      const authorAvatar = prof && typeof prof.avatar_url === 'string' && prof.avatar_url.startsWith(`https://res.cloudinary.com/${CLOUDINARY_CLOUD_NAME}/`)
        ? prof.avatar_url
        : (typeof u.authorAvatar === 'string' && u.authorAvatar.startsWith(`https://res.cloudinary.com/${CLOUDINARY_CLOUD_NAME}/`) ? u.authorAvatar : '');

      const patch = {
        authorName,
        authorCrew: crewName,
        authorColor,
        authorAvatar,
        isPremium: roles.isPremium
      };
      await sbRequest(`stickers?authorUid=eq.${encodeURIComponent(user.uid)}`, {
        method: 'PATCH',
        body: patch
      });
      return res.status(200).json({ ok: true });
    }

    if (action === 'dismiss_notifications') {
      const ids = Array.from(new Set((payload.ids || []).map(String).filter(Boolean))).slice(0, 50);
      if (ids.length === 0) return res.status(200).json({ ok: true });
      const inFilter = buildInFilter(ids);
      await sbRequest(
        `notifications?id=in.(${inFilter})&user_uid=eq.${encodeURIComponent(user.uid)}`,
        { method: 'PATCH', body: { is_read: true } }
      );
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ error: `Неизвестное действие: ${action}` });
  } catch (err) {
    console.error('API Error:', err);
    return res.status(500).json({ error: err.message || 'Внутренняя ошибка сервера' });
  }
};