const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

let sharp = null;
try {
  sharp = require('sharp');
} catch (e) {
  console.warn('[StickerMap] Модуль sharp не установлен — установите npm i sharp для WebP и превью 300x300');
}

const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'stickermap-df14d';
const YANDEX_SMARTCAPTCHA_SERVER_KEY = process.env.YANDEX_SMARTCAPTCHA_SERVER_KEY || '';
const UPLOADS_ROOT = process.env.UPLOADS_DIR || path.join(process.cwd(), 'uploads');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: false },
  max: 15,
  idleTimeoutMillis: 30000
});

const OWNER_EMAILS = (process.env.OWNER_EMAILS || '')
  .split(',')
  .map(e => e.trim().toLowerCase())
  .filter(Boolean);

const BLOCKED_EMAILS = new Set([
  'loloanbk@gmail.com'
]);

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map(o => o.trim())
  .filter(Boolean);

const MAX_BODY_BYTES = 12 * 1024 * 1024;
const PUBLIC_ACTIONS = new Set(['get_spots', 'get_spot_photos', 'verify_captcha']);

let cachedCerts = null;
let certsExpireAt = 0;

function secLog(event, data = {}) {
  console.log(`[SECURITY] ${event}`, JSON.stringify(data));
}

async function dbQuery(text, params = []) {
  if (!process.env.DATABASE_URL) {
    throw new Error('На сервере не задана переменная DATABASE_URL');
  }
  return pool.query(text, params);
}

async function verifySmartCaptcha(token, clientIp) {
  if (!YANDEX_SMARTCAPTCHA_SERVER_KEY) {
    console.warn('[SmartCaptcha] YANDEX_SMARTCAPTCHA_SERVER_KEY не задан в .env');
    return true;
  }
  if (!token || typeof token !== 'string') return false;

  const params = new URLSearchParams({
    secret: YANDEX_SMARTCAPTCHA_SERVER_KEY,
    token: token.trim(),
    ip: clientIp || ''
  });

  try {
    const response = await fetch('https://smartcaptcha.cloud.yandex.ru/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString()
    });
    if (!response.ok) return false;
    const data = await response.json();
    return data.status === 'ok';
  } catch (err) {
    console.error('[SmartCaptcha] Ошибка валидации:', err.message);
    return false;
  }
}

async function saveLocalWebpImage(dataUrlOrBuffer, folder = 'spots') {
  const safeFolder = folder === 'avatars' ? 'avatars' : 'spots';
  const now = new Date();
  const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const fullDir = path.join(UPLOADS_ROOT, safeFolder, 'full', ym);
  const thumbDir = path.join(UPLOADS_ROOT, safeFolder, 'thumb', ym);

  await fs.promises.mkdir(fullDir, { recursive: true });
  await fs.promises.mkdir(thumbDir, { recursive: true });

  let inputBuffer;
  if (Buffer.isBuffer(dataUrlOrBuffer)) {
    inputBuffer = dataUrlOrBuffer;
  } else if (typeof dataUrlOrBuffer === 'string' && dataUrlOrBuffer.startsWith('data:image/')) {
    const base64Part = dataUrlOrBuffer.split(',')[1];
    if (!base64Part) throw new Error('Некорректный формат изображения');
    inputBuffer = Buffer.from(base64Part, 'base64');
  } else {
    throw new Error('Ожидается изображение в формате data:image/*');
  }

  const fileId = `${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}.webp`;
  const fullFsPath = path.join(fullDir, fileId);
  const thumbFsPath = path.join(thumbDir, fileId);

  if (sharp) {
    await sharp(inputBuffer)
      .rotate()
      .resize({ width: 1440, height: 1440, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 82 })
      .toFile(fullFsPath);

    await sharp(inputBuffer)
      .rotate()
      .resize(300, 300, { fit: 'cover' })
      .webp({ quality: 76 })
      .toFile(thumbFsPath);
  } else {
    await fs.promises.writeFile(fullFsPath, inputBuffer);
    await fs.promises.writeFile(thumbFsPath, inputBuffer);
  }

  return {
    fullUrl: `/uploads/${safeFolder}/full/${ym}/${fileId}`,
    thumbUrl: `/uploads/${safeFolder}/thumb/${ym}/${fileId}`
  };
}

async function deleteLocalImages(urls) {
  if (!Array.isArray(urls) || urls.length === 0) return;
  for (const rawUrl of urls) {
    if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/uploads/')) continue;
    const rel = rawUrl.replace(/^\/uploads\//, '');
    const normalizedRel = path.normalize(rel).replace(/^(\.\.(\/|\\|$))+/, '');
    const fullTarget = path.join(UPLOADS_ROOT, normalizedRel);
    const thumbTarget = fullTarget.replace(`${path.sep}full${path.sep}`, `${path.sep}thumb${path.sep}`);
    await fs.promises.unlink(fullTarget).catch(() => {});
    if (thumbTarget !== fullTarget) {
      await fs.promises.unlink(thumbTarget).catch(() => {});
    }
  }
}

async function getGoogleCerts() {
  if (cachedCerts && Date.now() < certsExpireAt) return cachedCerts;
  const res = await fetch('https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com');
  if (!res.ok) throw new Error('Не удалось получить сертификаты авторизации');
  const cacheControl = res.headers.get('cache-control') || '';
  const match = cacheControl.match(/max-age=(\d+)/);
  const maxAge = match ? parseInt(match[1], 10) : 3600;
  cachedCerts = await res.json();
  certsExpireAt = Date.now() + maxAge * 1000;
  return cachedCerts;
}

async function verifyAuthToken(authHeader) {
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
    emailVerified: Boolean(payload.email_verified),
    token
  };
}

async function getUserRoles(email) {
  const clean = (email || '').trim().toLowerCase();
  if (!clean || BLOCKED_EMAILS.has(clean)) {
    return { isOwner: false, isMod: false, isPremium: false };
  }
  const isOwner = Boolean(OWNER_EMAILS.includes(clean));

  let rows = [];
  try {
    const res = await dbQuery('SELECT role FROM staff_roles WHERE email = $1', [clean]);
    rows = res.rows;
  } catch (e) {
    console.warn('[getUserRoles] staff_roles query failed:', e.message);
  }

  const rolesSet = new Set(rows.map(r => r.role));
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
    .filter(p => typeof p === 'string' && (p.trim().startsWith('/uploads/') || /^https?:\/\//i.test(p.trim())))
    .map(p => p.trim())
    .slice(0, 5);
}

function sanitizeCrewMentions(rawMentions) {
  if (!Array.isArray(rawMentions)) return [];
  return Array.from(
    new Set(
      rawMentions
        .map(m => sanitizeNickname(m))
        .filter(m => m && m !== 'Автор')
    )
  ).slice(0, 10);
}

module.exports = async function handler(req, res) {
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
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

  const contentLength = Number(req.headers['content-length'] || 0);
  if (contentLength > MAX_BODY_BYTES) {
    secLog('body_too_large', { contentLength });
    return res.status(413).json({ error: 'Файл или запрос слишком большой (макс. 12 МБ)' });
  }

  try {
    const { action, payload = {} } = req.body || {};
    if (!action || typeof action !== 'string') {
      return res.status(400).json({ error: 'Не указано действие (action)' });
    }

    const clientIp = (req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const user = await verifyAuthToken(req.headers.authorization);

    if (PUBLIC_ACTIONS.has(action)) {
      if (action === 'verify_captcha') {
        const isHuman = await verifySmartCaptcha(payload.captchaToken, clientIp);
        if (!isHuman) {
          return res.status(400).json({ ok: false, error: 'Проверка Яндекс SmartCaptcha не пройдена' });
        }
        return res.status(200).json({ ok: true });
      }

      if (action === 'get_spots') {
        const roles = user ? await getUserRoles(user.email) : { isMod: false };
        const conditions = [];
        const params = [];
        let pIdx = 1;

        if (!roles.isMod) {
          if (user) {
            conditions.push(`((approved = TRUE AND rejected = FALSE AND jsonb_array_length(COALESCE("reportedBy", '[]'::jsonb)) = 0) OR "authorUid" = $${pIdx++})`);
            params.push(user.uid);
          } else {
            conditions.push(`(approved = TRUE AND rejected = FALSE AND jsonb_array_length(COALESCE("reportedBy", '[]'::jsonb)) = 0)`);
          }
        }

        const b = payload.bbox;
        if (b && Number.isFinite(Number(b.south)) && Number.isFinite(Number(b.north)) && Number.isFinite(Number(b.west)) && Number.isFinite(Number(b.east))) {
          conditions.push(`lat BETWEEN $${pIdx++} AND $${pIdx++} AND lng BETWEEN $${pIdx++} AND $${pIdx++}`);
          params.push(Number(b.south), Number(b.north), Number(b.west), Number(b.east));
        }

        const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
        const { rows } = await dbQuery(
          `SELECT id, "spotType", "publishAs", title, status, note, lat, lng,
                  "isHotspot", "isPremium", "createdAt", approved, "approvedByLabel",
                  rejected, "reportedBy", likes, "aliveVotes", "buffVotes",
                  "authorUid", "authorName", "authorAvatar", "authorColor", "authorCrew",
                  COALESCE("crewMentions", '[]'::jsonb) AS "crewMentions",
                  (jsonb_array_length(COALESCE(photos, '[]'::jsonb)) > 0) AS "hasPhoto",
                  CASE WHEN jsonb_array_length(COALESCE(photos, '[]'::jsonb)) > 0 THEN photos->0 ELSE NULL END AS "coverPhoto"
           FROM stickers
           ${whereClause}
           ORDER BY "createdAt" ASC`,
          params
        );
        return res.status(200).json({ spots: rows });
      }

      if (action === 'get_spot_photos') {
        const ids = Array.from(new Set((payload.spotIds || []).map(String).filter(Boolean))).slice(0, 150);
        if (ids.length === 0) return res.status(200).json({ items: [] });

        const { rows } = await dbQuery(
          'SELECT id, photos FROM stickers WHERE id = ANY($1::text[])',
          [ids]
        );
        return res.status(200).json({ items: rows });
      }
    }

    if (!user) {
      secLog('auth_failed', { action });
      return res.status(401).json({ error: 'Требуется авторизация' });
    }
    if (user.email && BLOCKED_EMAILS.has(user.email.trim().toLowerCase())) {
      secLog('blocked_user', { uid: user.uid, email: user.email, action });
      return res.status(403).json({ error: 'Аккаунт заблокирован' });
    }

    const roles = await getUserRoles(user.email);

    if ((roles.isOwner || roles.isMod) && !user.emailVerified) {
      secLog('unverified_privileged_access', { uid: user.uid, email: user.email, action });
      return res.status(403).json({ error: 'Подтвердите email, чтобы использовать привилегии' });
    }

    if (action === 'get_my_roles') {
      if (roles.isOwner) {
        const { rows } = await dbQuery('SELECT email, role FROM staff_roles');
        const moderators = Array.from(new Set(
          rows
            .filter(r => r.role === 'moderator')
            .map(r => String(r.email || '').trim().toLowerCase())
            .filter(em => em && !BLOCKED_EMAILS.has(em))
        ));
        const premiumUsers = Array.from(new Set(
          rows
            .filter(r => r.role === 'premium')
            .map(r => String(r.email || '').trim().toLowerCase())
            .filter(em => em && !BLOCKED_EMAILS.has(em))
        ));
        return res.status(200).json({ ...roles, moderators, premiumUsers });
      }
      return res.status(200).json(roles);
    }

    if (action === 'manage_staff') {
      if (!roles.isOwner) {
        secLog('manage_staff_denied', { uid: user.uid, email: user.email });
        return res.status(403).json({ error: 'Доступ запрещён' });
      }
      let targetEmail = String(payload.email || '').trim().toLowerCase();
      const targetNick = String(payload.username || '').trim().toLowerCase();
      const role = payload.role === 'premium' ? 'premium' : 'moderator';

      if (!targetEmail && targetNick) {
        const { rows: uRows } = await dbQuery(
          'SELECT email FROM user_profiles WHERE nickname_lower = $1 LIMIT 1',
          [targetNick]
        );
        if (uRows[0] && uRows[0].email) {
          targetEmail = String(uRows[0].email).trim().toLowerCase();
        }
      }

      if (!targetEmail || !targetEmail.includes('@')) {
        return res.status(400).json({ error: 'Пользователь не найден или некорректный email/ник' });
      }
      secLog('manage_staff', { by: user.email, target: targetEmail, role, mode: payload.mode });

      if (payload.mode === 'add') {
        await dbQuery(
          'INSERT INTO staff_roles (email, role) VALUES ($1, $2) ON CONFLICT (email, role) DO NOTHING',
          [targetEmail, role]
        );
      } else {
        await dbQuery(
          'DELETE FROM staff_roles WHERE email = $1 AND role = $2',
          [targetEmail, role]
        );
      }
      return res.status(200).json({ ok: true, email: targetEmail });
    }

    if (action === 'upload_image') {
      const folder = payload.folder === 'avatars' ? 'avatars' : 'spots';
      if (!payload.imageData || typeof payload.imageData !== 'string') {
        return res.status(400).json({ error: 'Не передано изображение' });
      }
      const saved = await saveLocalWebpImage(payload.imageData, folder);
      return res.status(200).json(saved);
    }

    if (action === 'get_profile') {
      const { rows } = await dbQuery('SELECT * FROM user_profiles WHERE uid = $1 LIMIT 1', [user.uid]);
      const row = rows[0] || null;
      if (!row) return res.status(200).json({ profile: null });

      let crewMembers = [];
      let crewRank = '';
      if (row.crew_type === 'crew' && row.crew_name) {
        const crewId = row.crew_name.trim().toLowerCase();
        const { rows: crewRows } = await dbQuery('SELECT owner_uid FROM crews WHERE id = $1 LIMIT 1', [crewId]);
        const ownerUid = crewRows[0]?.owner_uid || '';
        crewRank = (ownerUid && ownerUid === user.uid) ? 'Главный' : 'Участник';

        const { rows: memberRows } = await dbQuery(
          'SELECT uid, nickname, avatar_url FROM user_profiles WHERE LOWER(crew_name) = $1 AND crew_type = $2 ORDER BY nickname ASC',
          [crewId, 'crew']
        );
        crewMembers = memberRows.map(m => ({
          uid: m.uid,
          nickname: m.nickname,
          avatarUrl: m.avatar_url || '',
          rank: (ownerUid && m.uid === ownerUid) ? 'Главный' : 'Участник'
        }));
      }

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
          crewRank,
          crewMembers,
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
      const avatarUrl = (typeof raw.avatarUrl === 'string' && (raw.avatarUrl.startsWith('/uploads/') || /^https?:\/\//i.test(raw.avatarUrl)))
        ? raw.avatarUrl
        : '';

      if (!roles.isOwner) {
        const { rows: dupes } = await dbQuery(
          'SELECT uid FROM user_profiles WHERE LOWER(nickname) = $1 AND uid <> $2 LIMIT 1',
          [nickLower, user.uid]
        );
        if (dupes.length > 0) {
          return res.status(409).json({ error: `Ник «${nickname}» уже занят другим игроком!` });
        }
      }

      let crewRank = '';
      if (crewType === 'crew' && crewName) {
        const { rows: crewRows } = await dbQuery('SELECT owner_uid FROM crews WHERE id = $1 LIMIT 1', [crewName.toLowerCase()]);
        const ownerUid = crewRows[0]?.owner_uid || '';
        crewRank = (ownerUid && ownerUid === user.uid) ? 'Главный' : 'Участник';
      }

      const nowTs = Date.now();
      await dbQuery(
        `INSERT INTO user_profiles (uid, email, nickname, nickname_lower, avatar_url, zone_color, crew_type, crew_name, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (uid) DO UPDATE SET
           email = EXCLUDED.email,
           nickname = EXCLUDED.nickname,
           nickname_lower = EXCLUDED.nickname_lower,
           avatar_url = EXCLUDED.avatar_url,
           zone_color = EXCLUDED.zone_color,
           crew_type = EXCLUDED.crew_type,
           crew_name = EXCLUDED.crew_name,
           updated_at = EXCLUDED.updated_at`,
        [user.uid, user.email || '', nickname, nickLower, avatarUrl, zoneColor, crewType, crewName, nowTs]
      );

      let crewMembers = [];
      if (crewType === 'crew' && crewName) {
        const crewId = crewName.toLowerCase();
        const { rows: crewRows } = await dbQuery('SELECT owner_uid FROM crews WHERE id = $1 LIMIT 1', [crewId]);
        const ownerUid = crewRows[0]?.owner_uid || '';
        const { rows: memberRows } = await dbQuery(
          'SELECT uid, nickname, avatar_url FROM user_profiles WHERE LOWER(crew_name) = $1 AND crew_type = $2 ORDER BY nickname ASC',
          [crewId, 'crew']
        );
        crewMembers = memberRows.map(m => ({
          uid: m.uid,
          nickname: m.nickname,
          avatarUrl: m.avatar_url || '',
          rank: (ownerUid && m.uid === ownerUid) ? 'Главный' : 'Участник'
        }));
      }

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
          crewRank,
          crewMembers,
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
      const { rows } = await dbQuery('SELECT * FROM crews WHERE id = $1 LIMIT 1', [crewId]);
      const existing = rows[0] || null;

      if (existing) {
        const savedCode = String(existing.invite_code || '').trim();
        const ownerUid = String(existing.owner_uid || '').trim();
        const savedColor = existing.color || chosenColor;

        if (!roles.isOwner && (!savedCode || savedCode !== inviteCode)) {
          secLog('crew_bad_invite', { uid: user.uid, crew: crewId });
          return res.status(403).json({ error: `Неверный инвайт-код для крю «${crewName}»` });
        }

        const isCreator = Boolean(ownerUid && ownerUid === user.uid);
        if (isCreator || roles.isOwner) {
          await dbQuery('UPDATE crews SET color = $1 WHERE id = $2', [chosenColor, crewId]);
          return res.status(200).json({ color: chosenColor, crewRank: isCreator ? 'Главный' : 'Участник' });
        }
        return res.status(200).json({ color: savedColor, crewRank: 'Участник' });
      }

      await dbQuery(
        `INSERT INTO crews (id, name, invite_code, color, owner_uid, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [crewId, crewName, inviteCode, chosenColor, user.uid, Date.now()]
      );
      return res.status(200).json({ color: chosenColor, crewRank: 'Главный' });
    }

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
        const { rows: recent } = await dbQuery(
          'SELECT "createdAt" FROM stickers WHERE "authorUid" = $1 ORDER BY "createdAt" DESC LIMIT 1',
          [user.uid]
        );
        if (recent[0] && recent[0].createdAt) {
          const elapsed = Date.now() - Number(recent[0].createdAt);
          if (elapsed < 30000) {
            const waitSec = Math.ceil((30000 - elapsed) / 1000);
            return res.status(429).json({ error: `Слишком часто! Подожди ещё ${waitSec} сек.` });
          }
        }
      }

      const isAutoApproved = roles.isMod || roles.isPremium;
      const spotId = String(raw.id || `sp_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`);
      const spotType = ['sticker', 'graffiti', 'tag'].includes(raw.spotType) ? raw.spotType : 'sticker';
      const publishAs = raw.publishAs === 'crew' ? 'crew' : 'solo';
      const title = String(raw.title || 'Без названия').trim().slice(0, 60) || 'Без названия';
      const status = ['ok', 'damaged', 'gone'].includes(raw.status) ? raw.status : 'ok';
      const note = String(raw.note || '').trim().slice(0, 300);
      const isHotspot = roles.isOwner ? Boolean(raw.isHotspot) : false;
      const isPremium = roles.isPremium;
      const createdAt = Date.now();
      const authorName = sanitizeNickname(raw.authorName);
      const authorAvatar = (typeof raw.authorAvatar === 'string' && (raw.authorAvatar.startsWith('/uploads/') || /^https?:\/\//i.test(raw.authorAvatar)))
        ? raw.authorAvatar : '';
      const authorColor = /^#[0-9A-Fa-f]{6}$/.test(raw.authorColor || '') ? raw.authorColor : '#2ecc71';
      const authorCrew = String(raw.authorCrew || '').trim().slice(0, 24);
      const crewMentions = (publishAs === 'crew' && authorCrew)
        ? sanitizeCrewMentions(raw.crewMentions)
        : [];

      const { rows: inserted } = await dbQuery(
        `INSERT INTO stickers (
           id, "spotType", "publishAs", title, status, note, lat, lng, photos,
           "isHotspot", "isPremium", "createdAt", approved, rejected,
           "reportedBy", likes, "aliveVotes", "buffVotes",
           "authorUid", "authorName", "authorAvatar", "authorColor", "authorCrew", "crewMentions"
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb,
           $10, $11, $12, $13, FALSE,
           '[]'::jsonb, '[]'::jsonb, 0, 0,
           $14, $15, $16, $17, $18, $19::jsonb
         ) RETURNING *`,
        [
          spotId, spotType, publishAs, title, status, note, lat, lng, JSON.stringify(photos),
          isHotspot, isPremium, createdAt, isAutoApproved,
          user.uid, authorName, authorAvatar, authorColor, authorCrew, JSON.stringify(crewMentions)
        ]
      );

      return res.status(200).json({ spot: inserted[0] });
    }

    if (action === 'edit_spot') {
      const spotId = String(payload.spotId || '').trim();
      const { rows } = await dbQuery('SELECT * FROM stickers WHERE id = $1 LIMIT 1', [spotId]);
      const existing = rows[0];
      if (!existing) return res.status(404).json({ error: 'Точка не найдена' });
      if (!roles.isMod && existing.authorUid !== user.uid) {
        secLog('edit_spot_denied', { uid: user.uid, spotId, authorUid: existing.authorUid });
        return res.status(403).json({ error: 'Нет прав на редактирование' });
      }

      const u = payload.updates || {};
      const setClauses = [];
      const params = [];
      let idx = 1;

      if (u.title !== undefined) {
        setClauses.push(`title = $${idx++}`);
        params.push(String(u.title).trim().slice(0, 60) || 'Без названия');
      }
      if (u.note !== undefined) {
        setClauses.push(`note = $${idx++}`);
        params.push(String(u.note).trim().slice(0, 300));
      }
      if (['ok', 'damaged', 'gone'].includes(u.status)) {
        setClauses.push(`status = $${idx++}`);
        params.push(u.status);
      }
      if (['sticker', 'graffiti', 'tag'].includes(u.spotType)) {
        setClauses.push(`"spotType" = $${idx++}`);
        params.push(u.spotType);
      }
      if (['solo', 'crew'].includes(u.publishAs)) {
        setClauses.push(`"publishAs" = $${idx++}`);
        params.push(u.publishAs);
      }
      if (Array.isArray(u.crewMentions)) {
        setClauses.push(`"crewMentions" = $${idx++}::jsonb`);
        params.push(JSON.stringify(sanitizeCrewMentions(u.crewMentions)));
      }
      if (Array.isArray(u.photos)) {
        const cleanPhotos = sanitizePhotos(u.photos);
        if (cleanPhotos.length > 0) {
          setClauses.push(`photos = $${idx++}::jsonb`);
          params.push(JSON.stringify(cleanPhotos));
        }
      }
      if (roles.isOwner && typeof u.isHotspot === 'boolean') {
        setClauses.push(`"isHotspot" = $${idx++}`);
        params.push(u.isHotspot);
      }

      if (setClauses.length > 0) {
        params.push(spotId);
        await dbQuery(`UPDATE stickers SET ${setClauses.join(', ')} WHERE id = $${idx}`, params);
      }
      return res.status(200).json({ ok: true });
    }

    if (action === 'delete_spot') {
      const spotId = String(payload.spotId || '').trim();
      const { rows } = await dbQuery('SELECT id, "authorUid", photos FROM stickers WHERE id = $1 LIMIT 1', [spotId]);
      const target = rows[0];
      if (!target) return res.status(200).json({ ok: true });
      if (!roles.isMod && target.authorUid !== user.uid) {
        secLog('delete_spot_denied', { uid: user.uid, spotId, authorUid: target.authorUid });
        return res.status(403).json({ error: 'Нет прав на удаление' });
      }

      await dbQuery('DELETE FROM stickers WHERE id = $1', [spotId]);
      await deleteLocalImages(target.photos);
      return res.status(200).json({ ok: true });
    }

    if (action === 'bulk_delete_own') {
      const ids = Array.from(new Set((payload.spotIds || []).map(String).filter(Boolean))).slice(0, 100);
      if (ids.length === 0) return res.status(200).json({ ok: true });

      const { rows: ownedRows } = await dbQuery(
        'DELETE FROM stickers WHERE id = ANY($1::text[]) AND "authorUid" = $2 RETURNING id, photos',
        [ids, user.uid]
      );
      const allUrls = ownedRows.flatMap(r => Array.isArray(r.photos) ? r.photos : []);
      await deleteLocalImages(allUrls);
      return res.status(200).json({ ok: true, deleted: ownedRows.length });
    }

    if (action === 'bulk_delete') {
      if (!roles.isOwner) {
        secLog('bulk_delete_denied', { uid: user.uid, email: user.email });
        return res.status(403).json({ error: 'Доступно только владельцу' });
      }
      const ids = Array.from(new Set((payload.spotIds || []).map(String).filter(Boolean))).slice(0, 100);
      if (ids.length === 0) return res.status(200).json({ ok: true });

      const { rows: targetRows } = await dbQuery(
        'DELETE FROM stickers WHERE id = ANY($1::text[]) RETURNING id, photos',
        [ids]
      );
      const allUrls = targetRows.flatMap(r => Array.isArray(r.photos) ? r.photos : []);
      await deleteLocalImages(allUrls);
      secLog('bulk_delete', { by: user.email, count: targetRows.length });
      return res.status(200).json({ ok: true });
    }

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

      const useUid = Boolean(authorUid && authorUid !== 'admin');
      const { rows: targetRows } = await dbQuery(
        useUid
          ? 'DELETE FROM stickers WHERE "authorUid" = $1 RETURNING id, photos'
          : 'DELETE FROM stickers WHERE "authorName" = $1 RETURNING id, photos',
        [useUid ? authorUid : authorName]
      );
      const allUrls = targetRows.flatMap(r => Array.isArray(r.photos) ? r.photos : []);
      await deleteLocalImages(allUrls);
      secLog('delete_author_spots', { by: user.email, authorUid, authorName, deleted: targetRows.length });
      return res.status(200).json({ ok: true, deleted: targetRows.length });
    }

    if (action === 'approve_spot') {
      if (!roles.isMod) return res.status(403).json({ error: 'Нужны права модератора' });
      const spotId = String(payload.spotId || '').trim();
      const modLabel = String(payload.modLabel || 'Модератор').slice(0, 32);
      await dbQuery(
        `UPDATE stickers
         SET approved = TRUE, rejected = FALSE, "reportedBy" = '[]'::jsonb, "approvedByLabel" = $1
         WHERE id = $2`,
        [modLabel, spotId]
      );
      return res.status(200).json({ ok: true, approvedByLabel: modLabel });
    }

    if (action === 'clear_reports') {
      if (!roles.isMod) return res.status(403).json({ error: 'Нужны права модератора' });
      const spotId = String(payload.spotId || '').trim();
      await dbQuery(
        `UPDATE stickers
         SET approved = TRUE, rejected = FALSE, "reportedBy" = '[]'::jsonb
         WHERE id = $1`,
        [spotId]
      );
      return res.status(200).json({ ok: true });
    }

    if (action === 'reject_spot') {
      if (!roles.isMod) return res.status(403).json({ error: 'Нужны права модератора' });
      const spotId = String(payload.spotId || '').trim();
      const reason = String(payload.reason || 'Не соответствует правилам').slice(0, 200);
      const { rows } = await dbQuery(
        'DELETE FROM stickers WHERE id = $1 RETURNING id, title, "authorUid", photos',
        [spotId]
      );
      const target = rows[0];

      if (target) {
        if (target.authorUid && target.authorUid !== 'admin') {
          await dbQuery(
            'INSERT INTO notifications (user_uid, spot_title, reason, is_read) VALUES ($1, $2, $3, FALSE)',
            [target.authorUid, target.title || 'Без названия', reason]
          ).catch(e => console.warn('[reject_spot] notification failed:', e.message));
        }
        await deleteLocalImages(target.photos);
      }
      return res.status(200).json({ ok: true });
    }

    if (action === 'toggle_respect') {
      const spotId = String(payload.spotId || '').trim();
      const { rows } = await dbQuery(
        `UPDATE stickers
         SET likes = CASE
           WHEN COALESCE(likes, '[]'::jsonb) @> to_jsonb($2::text)
           THEN COALESCE(likes, '[]'::jsonb) - $2::text
           ELSE COALESCE(likes, '[]'::jsonb) || to_jsonb($2::text)
         END
         WHERE id = $1
         RETURNING likes`,
        [spotId, user.uid]
      );
      const likes = rows[0] ? rows[0].likes : [];
      return res.status(200).json({ likes });
    }

    if (action === 'report_spot') {
      const spotId = String(payload.spotId || '').trim();
      const { rows } = await dbQuery(
        `UPDATE stickers
         SET "reportedBy" = CASE
           WHEN COALESCE("reportedBy", '[]'::jsonb) @> to_jsonb($2::text)
           THEN COALESCE("reportedBy", '[]'::jsonb)
           ELSE COALESCE("reportedBy", '[]'::jsonb) || to_jsonb($2::text)
         END
         WHERE id = $1
         RETURNING "reportedBy"`,
        [spotId, user.uid]
      );
      const reportedBy = rows[0] ? rows[0].reportedBy : [];
      return res.status(200).json({ reportedBy, hiddenForReview: reportedBy.length > 0 });
    }

    if (action === 'vote_status') {
      const spotId = String(payload.spotId || '').trim();
      const isBuff = payload.vote === 'buff';
      const { rows } = await dbQuery(
        isBuff
          ? `UPDATE stickers
             SET "buffVotes" = COALESCE("buffVotes", 0) + 1,
                 status = CASE WHEN COALESCE("buffVotes", 0) + 1 >= 3 THEN 'gone' ELSE status END
             WHERE id = $1
             RETURNING "aliveVotes", "buffVotes", status`
          : `UPDATE stickers
             SET "aliveVotes" = COALESCE("aliveVotes", 0) + 1,
                 status = 'ok'
             WHERE id = $1
             RETURNING "aliveVotes", "buffVotes", status`,
        [spotId]
      );
      return res.status(200).json({ spot: rows[0] || null });
    }

    if (action === 'sync_profile_spots') {
      const u = payload.updates || {};
      const { rows } = await dbQuery('SELECT * FROM user_profiles WHERE uid = $1 LIMIT 1', [user.uid]);
      const prof = rows[0] || null;
      const crewName = prof ? String(prof.crew_name || '').trim().slice(0, 24) : '';
      const authorName = prof ? sanitizeNickname(prof.nickname) : sanitizeNickname(u.authorName);
      const authorColor = prof && /^#[0-9A-Fa-f]{6}$/.test(prof.zone_color || '')
        ? prof.zone_color
        : (/^#[0-9A-Fa-f]{6}$/.test(u.authorColor || '') ? u.authorColor : '#2ecc71');
      const authorAvatar = prof && typeof prof.avatar_url === 'string' && (prof.avatar_url.startsWith('/uploads/') || /^https?:\/\//i.test(prof.avatar_url))
        ? prof.avatar_url
        : (typeof u.authorAvatar === 'string' && (u.authorAvatar.startsWith('/uploads/') || /^https?:\/\//i.test(u.authorAvatar)) ? u.authorAvatar : '');

      await dbQuery(
        `UPDATE stickers
         SET "authorName" = $1, "authorCrew" = $2, "authorColor" = $3, "authorAvatar" = $4, "isPremium" = $5
         WHERE "authorUid" = $6`,
        [authorName, crewName, authorColor, authorAvatar, roles.isPremium, user.uid]
      );
      return res.status(200).json({ ok: true });
    }

    if (action === 'get_notifications') {
      const { rows } = await dbQuery(
        `SELECT id, spot_title, reason
         FROM notifications
         WHERE user_uid = $1 AND is_read = FALSE
         ORDER BY created_at DESC
         LIMIT 20`,
        [user.uid]
      );
      return res.status(200).json({ notifications: rows });
    }

    if (action === 'dismiss_notifications') {
      const ids = Array.from(new Set((payload.ids || []).map(Number).filter(Number.isFinite))).slice(0, 50);
      if (ids.length === 0) return res.status(200).json({ ok: true });
      await dbQuery(
        'UPDATE notifications SET is_read = TRUE WHERE id = ANY($1::int[]) AND user_uid = $2',
        [ids, user.uid]
      );
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ error: `Неизвестное действие: ${action}` });
  } catch (err) {
    console.error('API Error:', err);
    return res.status(500).json({ error: err.message || 'Внутренняя ошибка сервера' });
  }
};
