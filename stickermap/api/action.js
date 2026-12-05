const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const nodemailer = require('nodemailer');

const sharp = require('sharp');

const UPLOADS_ROOT = path.resolve(process.env.UPLOADS_DIR || path.join(__dirname, '..', 'uploads'));
const MAX_IMAGE_BYTES = 12 * 1024 * 1024; // 12 MB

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
const BLOCKED_EMAILS = new Set(['loloanbk@gmail.com']);

const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.GMAIL_USER,
    pass: process.env.GMAIL_PASS
  }
});

function getJwtSecret() {
  if (!process.env.JWT_SECRET) {
    throw new Error('На сервере не задана переменная JWT_SECRET');
  }
  return process.env.JWT_SECRET;
}

function generateToken(user) {
  return jwt.sign({ uid: user.uid, email: user.email, version: user.token_version }, getJwtSecret(), { expiresIn: '30d' });
}

function verifyMyToken(token) {
  try {
    return jwt.verify(token, getJwtSecret());
  } catch (e) {
    return null;
  }
}

async function verifyAuthToken(authHeader) {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  const payload = verifyMyToken(token);
  if (!payload?.uid) return null;
  const { rows } = await dbQuery('SELECT uid, email, token_version FROM users WHERE uid = $1', [payload.uid]);
  const user = rows[0];
  if (!user || user.token_version !== (payload.version ?? 0)) return null;
  return user;
}

async function dbQuery(text, params = []) {
  if (!process.env.DATABASE_URL) throw new Error('На сервере не задана переменная DATABASE_URL');
  return pool.query(text, params);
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

  if (!inputBuffer.length || inputBuffer.length > MAX_IMAGE_BYTES) {
    throw new Error('Размер изображения превышает допустимый лимит (12 МБ)');
  }

  const fileId = `${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}.webp`;
  const fullFsPath = path.join(fullDir, fileId);
  const thumbFsPath = path.join(thumbDir, fileId);

  try {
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
  } catch (error) {
    await Promise.allSettled([fs.promises.unlink(fullFsPath), fs.promises.unlink(thumbFsPath)]);
    throw error;
  }

  return {
    fullUrl: `/uploads/${safeFolder}/full/${ym}/${fileId}`,
    thumbUrl: `/uploads/${safeFolder}/thumb/${ym}/${fileId}`
  };
}

async function deleteLocalImages(urls) {
  if (!Array.isArray(urls) || urls.length === 0) return;
  for (const rawUrl of urls) {
    if (typeof rawUrl !== 'string' || !/^\/uploads\/spots\/full\/\d{4}-\d{2}\/[a-z0-9]+_[a-f0-9]{12}\.webp$/.test(rawUrl)) continue;
    const { rows } = await dbQuery('SELECT 1 FROM stickers WHERE photos @> $1::jsonb LIMIT 1', [JSON.stringify([rawUrl])]).catch(error => {
      console.warn('Не удалось проверить ссылки на изображение:', error.message);
      return { rows: [true] };
    });
    if (rows.length) continue;
    const fullTarget = path.join(UPLOADS_ROOT, rawUrl.slice('/uploads/'.length));
    const thumbTarget = fullTarget.replace(`${path.sep}full${path.sep}`, `${path.sep}thumb${path.sep}`);
    await fs.promises.unlink(fullTarget).catch(() => {});
    if (thumbTarget !== fullTarget) await fs.promises.unlink(thumbTarget).catch(() => {});
  }
}

async function getUserRoles(email) {
  const clean = (email || '').trim().toLowerCase();
  if (!clean || BLOCKED_EMAILS.has(clean)) return { isOwner: false, isMod: false, isPremium: false };
  const isOwner = Boolean(OWNER_EMAILS.includes(clean));
  let rows = [];
  try {
    const res = await dbQuery('SELECT role FROM staff_roles WHERE email = $1', [clean]);
    rows = res.rows;
  } catch (e) {
    console.warn('[getUserRoles] staff_roles query failed:', e.message);
  }
  const rolesSet = new Set(rows.map(r => r.role));
  return { isOwner, isMod: isOwner || rolesSet.has('moderator'), isPremium: isOwner || rolesSet.has('premium') };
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
    new Set(rawMentions.map(m => sanitizeNickname(m)).filter(m => m && m !== 'Автор'))
  ).slice(0, 10);
}

function codeDigest(email, purpose, code) {
  return crypto.createHmac('sha256', getJwtSecret()).update(JSON.stringify([email, purpose, code])).digest('hex');
}

function validPassword(password) {
  return password.length >= 6 && Buffer.byteLength(password, 'utf8') <= 72;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

  try {
    const { action, payload = {} } = req.body || {};
    if (!action || typeof action !== 'string') {
      return res.status(400).json({ error: 'Не указано действие (action)' });
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return res.status(400).json({ error: 'Некорректные данные запроса' });
    }

    if (action === 'send_code') {
      const email = String(payload.email || '').trim().toLowerCase();
      if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Некорректный email' });
      if (BLOCKED_EMAILS.has(email)) return res.status(403).json({ error: 'Аккаунт заблокирован' });

      const purpose = payload.purpose === 'reset' ? 'reset' : 'register';
      const code = String(crypto.randomInt(100000, 1000000));
      const digest = codeDigest(email, purpose, code);
      const now = Date.now();
      const expires = now + 15 * 60 * 1000;
      const query = purpose === 'reset'
        ? `UPDATE users SET verification_code = $2, code_expires_at = $3,
             code_sent_at = $4, code_attempts = 0, code_purpose = $5
           WHERE email = $1 AND password_hash <> '' AND code_sent_at <= $6 RETURNING uid`
        : `INSERT INTO users (uid, email, password_hash, verification_code, code_expires_at, code_sent_at, code_purpose)
           VALUES ($1, $2, '', $3, $4, $5, $6)
           ON CONFLICT (email) DO UPDATE SET verification_code = $3, code_expires_at = $4,
             code_sent_at = $5, code_attempts = 0, code_purpose = $6
           WHERE users.password_hash = '' AND users.code_sent_at <= $7 RETURNING uid`;
      const args = [email, digest, expires, now, purpose, now - 60_000];
      const { rowCount } = await dbQuery(query, purpose === 'reset' ? args : [crypto.randomUUID(), ...args]);
      if (rowCount) {
        try {
          await transporter.sendMail({
            from: `"StickerMap" <${process.env.GMAIL_USER}>`,
            to: email,
            subject: 'Код подтверждения StickerMap',
            text: `Код подтверждения: ${code}. Он действует 15 минут.`
          });
        } catch (error) {
          await dbQuery('UPDATE users SET verification_code = NULL, code_sent_at = 0 WHERE email = $1 AND verification_code = $2', [email, digest]);
          throw error;
        }
      }
      return res.status(200).json({ ok: true, message: 'Код отправлен на почту' });
    }

    if (action === 'register' || action === 'reset_password') {
      const email = String(payload.email || '').trim().toLowerCase();
      const password = String(payload.password || '');
      const code = String(payload.code || '').trim();
      if (!email || !/^\d{6}$/.test(code) || !validPassword(password)) {
        return res.status(400).json({ error: 'Нужны email, шестизначный код и пароль от 6 символов до 72 байт' });
      }
      if (BLOCKED_EMAILS.has(email)) return res.status(403).json({ error: 'Аккаунт заблокирован' });

      const purpose = action === 'register' ? 'register' : 'reset';
      const { rows } = await dbQuery(
        `UPDATE users SET code_attempts = code_attempts + 1
         WHERE email = $1 AND code_purpose = $2 AND code_expires_at > $3 AND code_attempts < 5
         RETURNING uid, verification_code`,
        [email, purpose, Date.now()]
      );
      const user = rows[0];
      if (!user || user.verification_code !== codeDigest(email, purpose, code)) {
        return res.status(400).json({ error: 'Неверный или просроченный код' });
      }
      const hash = await bcrypt.hash(password, 10);
      const { rows: updated } = await dbQuery(
        `UPDATE users SET password_hash = $1, is_verified = TRUE,
           verification_code = NULL, code_purpose = '', token_version = token_version + 1
         WHERE uid = $2 AND verification_code = $3 AND code_purpose = $4 AND code_expires_at > $5
         RETURNING uid, email, token_version`,
        [hash, user.uid, user.verification_code, purpose, Date.now()]
      );
      if (!updated.length) return res.status(400).json({ error: 'Неверный или просроченный код' });
      const token = generateToken(updated[0]);
      return res.status(200).json({ ok: true, token, uid: user.uid, email });
    }

    if (action === 'login') {
      const email = String(payload.email || '').trim().toLowerCase();
      const password = String(payload.password || '');
      if (!email || !password) return res.status(400).json({ error: 'Введите email и пароль' });
      if (BLOCKED_EMAILS.has(email)) return res.status(403).json({ error: 'Аккаунт заблокирован' });

      const { rows } = await dbQuery(
        'SELECT uid, email, password_hash, token_version FROM users WHERE email = $1 LIMIT 1',
        [email]
      );
      const user = rows[0];
      if (!user || !user.password_hash) return res.status(401).json({ error: 'Неверный email или пароль' });
      const isValid = await bcrypt.compare(password, user.password_hash);
      if (!isValid) return res.status(401).json({ error: 'Неверный email или пароль' });
      const token = generateToken(user);
      return res.status(200).json({ ok: true, token, uid: user.uid, email });
    }

    const user = await verifyAuthToken(req.headers.authorization);
    const publicRead = action === 'get_spots' || action === 'get_spot_photos';
    if (!user && (!publicRead || req.headers.authorization)) return res.status(401).json({ error: 'Требуется авторизация' });
    if (user?.email && BLOCKED_EMAILS.has(user.email.trim().toLowerCase())) {
      return res.status(403).json({ error: 'Аккаунт заблокирован' });
    }

    const roles = await getUserRoles(user?.email);

    if (publicRead) {
      const visibility = `($1::boolean OR "authorUid" = $2 OR
        (approved IS TRUE AND rejected IS NOT TRUE AND jsonb_array_length(COALESCE("reportedBy", '[]'::jsonb)) < 3))`;
      const params = [roles.isMod, user?.uid || null];
      if (action === 'get_spots') {
        const { rows } = await dbQuery(
          `SELECT id, "spotType", "publishAs", title, status, note, lat, lng,
            jsonb_array_length(COALESCE(photos, '[]'::jsonb)) > 0 AS "hasPhoto",
            "isHotspot", "isPremium", "createdAt", approved, rejected, "approvedByLabel",
            "reportedBy", likes, "aliveVotes", "buffVotes", "authorUid", "authorName",
            "authorAvatar", "authorColor", "authorCrew", "crewMentions",
            (SELECT color FROM crews WHERE id = LOWER(stickers."authorCrew")) AS "crewColor",
            (SELECT vote FROM spot_status_votes WHERE spot_id = stickers.id AND user_uid = $2) AS "myVote"
           FROM stickers WHERE ${visibility} ORDER BY "createdAt" DESC`,
          params
        );
        return res.status(200).json({ spots: rows });
      }
      const ids = Array.isArray(payload.spotIds)
        ? [...new Set(payload.spotIds.filter(id => typeof id === 'string'))].slice(0, 120) : [];
      const { rows } = await dbQuery(
        `SELECT id, photos FROM stickers WHERE ${visibility} AND id = ANY($3::text[])`,
        [...params, ids]
      );
      return res.status(200).json({ items: rows });
    }

    if (action === 'get_my_roles') {
      if (roles.isOwner) {
        const { rows } = await dbQuery('SELECT email, role FROM staff_roles');
        const moderators = Array.from(
          new Set(
            rows
              .filter(r => r.role === 'moderator')
              .map(r => String(r.email || '').trim().toLowerCase())
              .filter(em => em && !BLOCKED_EMAILS.has(em))
          )
        );
        const premiumUsers = Array.from(
          new Set(
            rows
              .filter(r => r.role === 'premium')
              .map(r => String(r.email || '').trim().toLowerCase())
              .filter(em => em && !BLOCKED_EMAILS.has(em))
          )
        );
        return res.status(200).json({ ...roles, moderators, premiumUsers });
      }
      return res.status(200).json(roles);
    }

    if (action === 'manage_staff') {
      if (!roles.isOwner) return res.status(403).json({ error: 'Доступ запрещён' });
      let targetEmail = String(payload.email || '').trim().toLowerCase();
      const targetNick = String(payload.username || '').trim().toLowerCase();
      const role = payload.role === 'premium' ? 'premium' : 'moderator';
      if (!targetEmail && targetNick) {
        const { rows: uRows } = await dbQuery('SELECT email FROM user_profiles WHERE nickname_lower = $1 LIMIT 1', [targetNick]);
        if (uRows[0] && uRows[0].email) targetEmail = String(uRows[0].email).trim().toLowerCase();
      }
      if (!targetEmail || !targetEmail.includes('@')) {
        return res.status(400).json({ error: 'Пользователь не найден или некорректный email/ник' });
      }
      if (payload.mode === 'add') {
        await dbQuery('INSERT INTO staff_roles (email, role) VALUES ($1, $2) ON CONFLICT (email, role) DO NOTHING', [targetEmail, role]);
      } else {
        await dbQuery('DELETE FROM staff_roles WHERE email = $1 AND role = $2', [targetEmail, role]);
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
      let zoneColor = /^#[0-9A-Fa-f]{6}$/.test(raw.zoneColor || '') ? raw.zoneColor : '#2ecc71';
      const crewType = raw.crewType === 'crew' ? 'crew' : 'solo';
      const crewName = crewType === 'crew' ? String(raw.crewName || '').trim().slice(0, 24) : '';
      const avatarUrl = (typeof raw.avatarUrl === 'string' && (raw.avatarUrl.startsWith('/uploads/') || /^https?:\/\//i.test(raw.avatarUrl)))
        ? raw.avatarUrl
        : '';

      let crewRank = '';
      if (crewType === 'crew') {
        const { rows: crewRows } = await dbQuery(
          'SELECT owner_uid, color FROM crews JOIN crew_members ON crew_id = crews.id WHERE crews.id = $1 AND user_uid = $2',
          [crewName.toLowerCase(), user.uid]
        );
        if (!crewRows.length) return res.status(403).json({ error: 'Сначала вступи в крю по инвайт-коду' });
        const crew = crewRows[0];
        crewRank = crew.owner_uid === user.uid ? 'Главный' : 'Участник';
        zoneColor = crew.color;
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
      if (!crewName || !inviteCode) return res.status(400).json({ error: 'Укажи название крю и инвайт-код' });

      const crewId = crewName.toLowerCase();
      await dbQuery(
        `INSERT INTO crews (id, name, invite_code, color, owner_uid, created_at) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (id) DO NOTHING`,
        [crewId, crewName, inviteCode, chosenColor, user.uid, Date.now()]
      );
      const { rows } = await dbQuery('SELECT * FROM crews WHERE id = $1 LIMIT 1', [crewId]);
      const existing = rows[0] || null;

      if (existing) {
        const savedCode = String(existing.invite_code || '').trim();
        const ownerUid = String(existing.owner_uid || '').trim();
        const savedColor = existing.color || chosenColor;
        if (!roles.isOwner && (!savedCode || savedCode !== inviteCode)) {
          return res.status(403).json({ error: `Неверный инвайт-код для крю «${crewName}»` });
        }
        const isCreator = Boolean(ownerUid && ownerUid === user.uid);
        await dbQuery(
          'INSERT INTO crew_members (crew_id, user_uid) VALUES ($1, $2) ON CONFLICT DO NOTHING',
          [crewId, user.uid]
        );
        if (isCreator || roles.isOwner) {
          await dbQuery('UPDATE crews SET color = $1 WHERE id = $2', [chosenColor, crewId]);
          return res.status(200).json({ color: chosenColor, crewRank: isCreator ? 'Главный' : 'Участник' });
        }
        return res.status(200).json({ color: savedColor, crewRank: 'Участник' });
      }

      return res.status(409).json({ error: 'Не удалось сохранить крю, попробуй снова' });
    }

    if (action === 'create_spot' || action === 'create_privileged_spot') {
      const raw = payload.spot || {};
      const photos = sanitizePhotos(raw.photos);
      if (photos.length === 0) return res.status(400).json({ error: 'Нужно прикрепить хотя бы одно фото' });
      const lat = typeof raw.lat === 'number' ? raw.lat : NaN;
      const lng = typeof raw.lng === 'number' ? raw.lng : NaN;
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
            return res.status(429).json({ error: `Слишком часто! Подожди ещё ${Math.ceil((30000 - elapsed) / 1000)} сек.` });
          }
        }
      }
      const isAutoApproved = roles.isMod || roles.isPremium;
      const spotId = String(raw.id || `sp_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`);
      const spotType = ['sticker', 'graffiti', 'tag'].includes(raw.spotType) ? raw.spotType : 'sticker';
      const { rows: profiles } = await dbQuery(
        `SELECT p.*, c.name AS verified_crew FROM user_profiles p
         LEFT JOIN crew_members m ON m.user_uid = p.uid AND m.crew_id = LOWER(p.crew_name) AND p.crew_type = 'crew'
         LEFT JOIN crews c ON c.id = m.crew_id WHERE p.uid = $1`,
        [user.uid]
      );
      const profile = profiles[0];
      if (!profile) return res.status(400).json({ error: 'Сначала настрой профиль' });
      const authorCrew = profile.verified_crew || '';
      if (raw.publishAs === 'crew' && !authorCrew) return res.status(403).json({ error: 'Сначала вступи в крю' });
      const publishAs = raw.publishAs === 'crew' ? 'crew' : 'solo';
      const title = String(raw.title || 'Без названия').trim().slice(0, 60) || 'Без названия';
      const status = ['ok', 'damaged', 'gone'].includes(raw.status) ? raw.status : 'ok';
      const note = String(raw.note || '').trim().slice(0, 300);
      const isHotspot = roles.isOwner ? Boolean(raw.isHotspot) : false;
      const isPremium = roles.isPremium;
      const createdAt = Date.now();
      const authorName = sanitizeNickname(profile.nickname);
      const authorAvatar = profile.avatar_url || '';
      const authorColor = profile.zone_color || '#2ecc71';
      const crewMentions = (publishAs === 'crew' && authorCrew) ? sanitizeCrewMentions(raw.crewMentions) : [];

      const { rows: inserted } = await dbQuery(
        `INSERT INTO stickers (
          id, "spotType", "publishAs", title, status, note, lat, lng, photos,
          "isHotspot", "isPremium", "createdAt", approved, rejected, "reportedBy",
          likes, "aliveVotes", "buffVotes", "authorUid", "authorName",
          "authorAvatar", "authorColor", "authorCrew", "crewMentions"
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb,
          $10, $11, $12, $13, FALSE, '[]'::jsonb,
          '[]'::jsonb, 0, 0, $14, $15,
          $16, $17, $18, $19::jsonb
        ) RETURNING *`,
        [
          spotId, spotType, publishAs, title, status, note, lat, lng, JSON.stringify(photos),
          isHotspot, isPremium, createdAt, isAutoApproved, user.uid, authorName,
          authorAvatar, authorColor, authorCrew, JSON.stringify(crewMentions)
        ]
      );
      return res.status(200).json({ spot: inserted[0] });
    }

    if (action === 'edit_spot') {
      const spotId = String(payload.spotId || '').trim();
      const { rows } = await dbQuery('SELECT * FROM stickers WHERE id = $1 LIMIT 1', [spotId]);
      const existing = rows[0];
      if (!existing) return res.status(404).json({ error: 'Точка не найдена' });
      if (!roles.isMod && existing.authorUid !== user.uid) return res.status(403).json({ error: 'Нет прав на редактирование' });

      const u = payload.updates || {};
      const setClauses = [];
      const params = [];
      let idx = 1;
      let removedPhotos = [];

      if (u.title !== undefined) { setClauses.push(`title = $${idx++}`); params.push(String(u.title).trim().slice(0, 60) || 'Без названия'); }
      if (u.note !== undefined) { setClauses.push(`note = $${idx++}`); params.push(String(u.note).trim().slice(0, 300)); }
      if (['ok', 'damaged', 'gone'].includes(u.status)) { setClauses.push(`status = $${idx++}`); params.push(u.status); }
      if (['sticker', 'graffiti', 'tag'].includes(u.spotType)) { setClauses.push(`"spotType" = $${idx++}`); params.push(u.spotType); }
      if (u.publishAs === 'crew') {
        const { rowCount } = await dbQuery(
          'SELECT 1 FROM crew_members WHERE crew_id = LOWER($1) AND user_uid = $2',
          [existing.authorCrew || '', existing.authorUid]
        );
        if (!rowCount) return res.status(403).json({ error: 'У автора нет членства в этом крю' });
      }
      if (['solo', 'crew'].includes(u.publishAs)) { setClauses.push(`"publishAs" = $${idx++}`); params.push(u.publishAs); }
      if (Array.isArray(u.crewMentions)) {
        setClauses.push(`"crewMentions" = $${idx++}::jsonb`);
        params.push(JSON.stringify(sanitizeCrewMentions(u.crewMentions)));
      }
      if (Array.isArray(u.photos)) {
        const cleanPhotos = sanitizePhotos(u.photos);
        if (cleanPhotos.length > 0) {
          const prevPhotos = Array.isArray(existing.photos) ? existing.photos : [];
          removedPhotos = prevPhotos.filter(p => !cleanPhotos.includes(p));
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
        if (removedPhotos.length > 0) {
          await deleteLocalImages(removedPhotos);
        }
      }
      return res.status(200).json({ ok: true });
    }

    if (action === 'delete_spot') {
      const spotId = String(payload.spotId || '').trim();
      const { rows } = await dbQuery('SELECT id, "authorUid", photos FROM stickers WHERE id = $1 LIMIT 1', [spotId]);
      const target = rows[0];
      if (!target) return res.status(200).json({ ok: true });
      if (!roles.isMod && target.authorUid !== user.uid) return res.status(403).json({ error: 'Нет прав на удаление' });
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
      if (!roles.isOwner) return res.status(403).json({ error: 'Доступно только владельцу' });
      const ids = Array.from(new Set((payload.spotIds || []).map(String).filter(Boolean))).slice(0, 100);
      if (ids.length === 0) return res.status(200).json({ ok: true });
      const { rows: targetRows } = await dbQuery(
        'DELETE FROM stickers WHERE id = ANY($1::text[]) RETURNING id, photos',
        [ids]
      );
      const allUrls = targetRows.flatMap(r => Array.isArray(r.photos) ? r.photos : []);
      await deleteLocalImages(allUrls);
      return res.status(200).json({ ok: true });
    }

    if (action === 'delete_author_spots') {
      if (!roles.isOwner) return res.status(403).json({ error: 'Доступно только владельцу' });
      const authorName = String(payload.authorName || '').trim();
      const authorUid = String(payload.authorUid || '').trim();
      if (!authorName && !authorUid) return res.status(400).json({ error: 'Не указан автор' });
      const useUid = Boolean(authorUid && authorUid !== 'admin');
      const { rows: targetRows } = await dbQuery(
        useUid ? 'DELETE FROM stickers WHERE "authorUid" = $1 RETURNING id, photos' : 'DELETE FROM stickers WHERE "authorName" = $1 RETURNING id, photos',
        [useUid ? authorUid : authorName]
      );
      const allUrls = targetRows.flatMap(r => Array.isArray(r.photos) ? r.photos : []);
      await deleteLocalImages(allUrls);
      return res.status(200).json({ ok: true, deleted: targetRows.length });
    }

    if (action === 'approve_spot') {
      if (!roles.isMod) return res.status(403).json({ error: 'Нужны права модератора' });
      const spotId = String(payload.spotId || '').trim();
      const modLabel = String(payload.modLabel || 'Модератор').slice(0, 32);
      await dbQuery(
        `UPDATE stickers SET approved = TRUE, rejected = FALSE, "reportedBy" = '[]'::jsonb, "approvedByLabel" = $1 WHERE id = $2`,
        [modLabel, spotId]
      );
      return res.status(200).json({ ok: true, approvedByLabel: modLabel });
    }

    if (action === 'clear_reports') {
      if (!roles.isMod) return res.status(403).json({ error: 'Нужны права модератора' });
      const spotId = String(payload.spotId || '').trim();
      await dbQuery(`UPDATE stickers SET "reportedBy" = '[]'::jsonb WHERE id = $1`, [spotId]);
      return res.status(200).json({ ok: true });
    }

    if (action === 'reject_spot') {
      if (!roles.isMod) return res.status(403).json({ error: 'Нужны права модератора' });
      const spotId = String(payload.spotId || '').trim();
      const reason = String(payload.reason || 'Не соответствует правилам').slice(0, 200);
      const { rows } = await dbQuery('DELETE FROM stickers WHERE id = $1 RETURNING id, title, "authorUid", photos', [spotId]);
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
          `UPDATE stickers SET likes = CASE
          WHEN COALESCE(likes, '[]'::jsonb) @> to_jsonb($2::text) THEN COALESCE(likes, '[]'::jsonb) - $2::text
          ELSE COALESCE(likes, '[]'::jsonb) || to_jsonb($2::text)
        END WHERE id = $1 AND approved IS TRUE AND rejected IS NOT TRUE
          AND jsonb_array_length(COALESCE("reportedBy", '[]'::jsonb)) < 3 RETURNING likes`,
        [spotId, user.uid]
      );
      if (!rows.length) return res.status(404).json({ error: 'Точка недоступна' });
      return res.status(200).json({ likes: rows[0].likes });
    }

    if (action === 'report_spot') {
      const spotId = String(payload.spotId || '').trim();
      const { rows } = await dbQuery(
        `UPDATE stickers SET "reportedBy" = CASE
          WHEN COALESCE("reportedBy", '[]'::jsonb) @> to_jsonb($2::text) THEN COALESCE("reportedBy", '[]'::jsonb)
          ELSE COALESCE("reportedBy", '[]'::jsonb) || to_jsonb($2::text)
        END WHERE id = $1 AND approved IS TRUE AND rejected IS NOT TRUE
          AND jsonb_array_length(COALESCE("reportedBy", '[]'::jsonb)) < 3 RETURNING "reportedBy"`,
        [spotId, user.uid]
      );
      if (!rows.length) return res.status(404).json({ error: 'Точка недоступна' });
      const reportedBy = rows[0].reportedBy;
      return res.status(200).json({ reportedBy, hiddenForReview: reportedBy.length >= 3 });
    }

    if (action === 'vote_status') {
      const spotId = String(payload.spotId || '').trim();
      if (!['alive', 'buff'].includes(payload.vote)) return res.status(400).json({ error: 'Некорректный голос' });
      const isBuff = payload.vote === 'buff';
      const changes = isBuff
        ? `"buffVotes" = COALESCE("buffVotes", 0) + 1, status = CASE WHEN COALESCE("buffVotes", 0) + 1 >= 3 THEN 'gone' ELSE status END`
        : `"aliveVotes" = COALESCE("aliveVotes", 0) + 1, status = 'ok'`;
      const { rows } = await dbQuery(
        `WITH new_vote AS (
           INSERT INTO spot_status_votes (spot_id, user_uid, vote)
           SELECT id, $2, $3 FROM stickers WHERE id = $1 AND approved IS TRUE AND rejected IS NOT TRUE
             AND jsonb_array_length(COALESCE("reportedBy", '[]'::jsonb)) < 3
           ON CONFLICT DO NOTHING RETURNING spot_id
         )
         UPDATE stickers SET ${changes} FROM new_vote WHERE id = new_vote.spot_id
         RETURNING "aliveVotes", "buffVotes", status`,
        [spotId, user.uid, payload.vote]
      );
      if (!rows.length) return res.status(409).json({ error: 'Голос уже учтён или точка недоступна' });
      return res.status(200).json({ spot: rows[0] });
    }

    if (action === 'sync_profile_spots') {
      const u = payload.updates || {};
      const { rows } = await dbQuery(
        `SELECT p.*, c.name AS verified_crew FROM user_profiles p
         LEFT JOIN crew_members m ON m.user_uid = p.uid AND m.crew_id = LOWER(p.crew_name) AND p.crew_type = 'crew'
         LEFT JOIN crews c ON c.id = m.crew_id WHERE p.uid = $1`,
        [user.uid]
      );
      const prof = rows[0] || null;
      if (!prof) return res.status(404).json({ error: 'Профиль не найден' });
      const crewName = prof.verified_crew || '';
      const authorName = sanitizeNickname(prof.nickname);
      const authorColor = prof.zone_color || '#2ecc71';
      const authorAvatar = prof.avatar_url || '';

      await dbQuery(
        `UPDATE stickers SET "authorName" = $1, "authorCrew" = $2, "authorColor" = $3, "authorAvatar" = $4, "isPremium" = $5 WHERE "authorUid" = $6`,
        [authorName, crewName, authorColor, authorAvatar, roles.isPremium, user.uid]
      );
      return res.status(200).json({ ok: true });
    }

    if (action === 'get_notifications') {
      const { rows } = await dbQuery(
        `SELECT id, spot_title, reason FROM notifications WHERE user_uid = $1 AND is_read = FALSE ORDER BY created_at DESC LIMIT 20`,
        [user.uid]
      );
      return res.status(200).json({ notifications: rows });
    }

    if (action === 'dismiss_notifications') {
      const ids = Array.from(new Set((payload.ids || []).map(Number).filter(Number.isFinite))).slice(0, 50);
      if (ids.length === 0) return res.status(200).json({ ok: true });
      await dbQuery('UPDATE notifications SET is_read = TRUE WHERE id = ANY($1::int[]) AND user_uid = $2', [ids, user.uid]);
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ error: `Неизвестное действие: ${action}` });
  } catch (err) {
    console.error('API Error:', err);
    if (err.code === '23505' && err.constraint === 'user_profiles_nickname_lower_key') {
      return res.status(409).json({ error: 'Этот ник уже занят' });
    }
    return res.status(500).json({ error: 'Внутренняя ошибка сервера' });
  }
};
