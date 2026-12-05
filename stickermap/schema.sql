CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE IF NOT EXISTS staff_roles (
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('moderator', 'premium')),
  PRIMARY KEY (email, role)
);

CREATE TABLE IF NOT EXISTS user_profiles (
  uid TEXT PRIMARY KEY,
  email TEXT DEFAULT '',
  nickname TEXT NOT NULL,
  nickname_lower TEXT UNIQUE NOT NULL,
  avatar_url TEXT DEFAULT '',
  zone_color TEXT DEFAULT '#2ecc71',
  crew_type TEXT DEFAULT 'solo',
  crew_name TEXT DEFAULT '',
  updated_at BIGINT DEFAULT 0
);

CREATE TABLE IF NOT EXISTS crews (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  invite_code TEXT NOT NULL,
  color TEXT DEFAULT '#2ecc71',
  owner_uid TEXT NOT NULL,
  created_at BIGINT DEFAULT 0
);

CREATE TABLE IF NOT EXISTS stickers (
  id TEXT PRIMARY KEY,
  "spotType" TEXT DEFAULT 'sticker',
  "publishAs" TEXT DEFAULT 'solo',
  title TEXT NOT NULL,
  status TEXT DEFAULT 'ok',
  note TEXT DEFAULT '',
  lat DOUBLE PRECISION NOT NULL,
  lng DOUBLE PRECISION NOT NULL,
  geom GEOGRAPHY(Point, 4326),
  photos JSONB DEFAULT '[]'::jsonb,
  "isHotspot" BOOLEAN DEFAULT FALSE,
  "isPremium" BOOLEAN DEFAULT FALSE,
  "createdAt" BIGINT NOT NULL,
  approved BOOLEAN DEFAULT FALSE,
  "approvedByLabel" TEXT DEFAULT '',
  rejected BOOLEAN DEFAULT FALSE,
  "reportedBy" JSONB DEFAULT '[]'::jsonb,
  likes JSONB DEFAULT '[]'::jsonb,
  "aliveVotes" INTEGER DEFAULT 0,
  "buffVotes" INTEGER DEFAULT 0,
  "authorUid" TEXT NOT NULL,
  "authorName" TEXT DEFAULT 'Автор',
  "authorAvatar" TEXT DEFAULT '',
  "authorColor" TEXT DEFAULT '#2ecc71',
  "authorCrew" TEXT DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_stickers_geom ON stickers USING GIST (geom);
CREATE INDEX IF NOT EXISTS idx_stickers_approved ON stickers (approved, rejected);
CREATE INDEX IF NOT EXISTS idx_stickers_author ON stickers ("authorUid");

CREATE OR REPLACE FUNCTION update_sticker_geom() RETURNS TRIGGER AS $$
BEGIN
  NEW.geom := ST_SetSRID(ST_MakePoint(NEW.lng, NEW.lat), 4326)::geography;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_sticker_geom ON stickers;
CREATE TRIGGER trg_sticker_geom
BEFORE INSERT OR UPDATE OF lat, lng ON stickers
FOR EACH ROW EXECUTE FUNCTION update_sticker_geom();

CREATE TABLE IF NOT EXISTS notifications (
  id SERIAL PRIMARY KEY,
  user_uid TEXT NOT NULL,
  spot_title TEXT NOT NULL,
  reason TEXT NOT NULL,
  is_read BOOLEAN DEFAULT FALSE,
  created_at BIGINT DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
);
CREATE INDEX IF NOT EXISTS idx_notifications_uid ON notifications (user_uid, is_read);
