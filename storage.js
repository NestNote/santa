// Хранилище данных «Скажи Санте».
// На сервере (Render) — Postgres по DATABASE_URL: данные переживают деплои и перезапуски.
// Без DATABASE_URL — JSON-файл рядом с сервером (только для разработки на своём компьютере).
//
// Что хранится:
//   users    — аккаунты сотрудников (пароль — только хэш scrypt), баллы и страйки
//   sessions — токены входа (в базе лежит только хэш токена)
//   reports  — сигналы с фото
//   shared   — общий документ: Красный лист, свои магазины, миссии и их брони

const fs = require('fs');
const path = require('path');

const EMPTY_SHARED = { stopList: [], customStores: [], missionLocks: {}, customMissions: [] };

const USER_FIELDS = [
  'id', 'login', 'name', 'phone', 'email', 'passHash', 'division', 'role', 'favoriteStore',
  'points', 'strikes', 'legitStreak', 'hardMissions', 'isModerator', 'createdAt', 'updatedAt'
];

const isPendingReview = r => Boolean(r.aiVision && r.aiVision.manualReview && !r.review && r.status === 'approved');

// ---------------------------------------------------------------------------
// Файл (разработка)
// ---------------------------------------------------------------------------
class FileStore {
  constructor(file) {
    this.file = file;
    this.kind = 'file';
    this.data = { users: {}, sessions: {}, reports: [], shared: JSON.parse(JSON.stringify(EMPTY_SHARED)) };
  }

  async init() {
    try {
      if (fs.existsSync(this.file)) {
        const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        if (raw && raw.users) {
          this.data = Object.assign(this.data, raw);
        } else if (raw) {
          // Старый формат shared_db.json: переносим общий документ, старых «участников» без паролей не берём
          this.data.shared = {
            stopList: raw.stopList || [],
            customStores: raw.customStores || [],
            missionLocks: raw.missionLocks || {},
            customMissions: raw.customMissions || []
          };
        }
      }
    } catch (e) {
      console.error('Не удалось прочитать', this.file, e.message);
    }
  }

  save() {
    try {
      fs.writeFileSync(this.file, JSON.stringify(this.data), 'utf8');
    } catch (e) {
      console.error('Не удалось сохранить', this.file, e.message);
    }
  }

  async getUserById(id) { return this.data.users[id] || null; }
  async getUserByLogin(login) {
    return Object.values(this.data.users).find(u => u.login === login) || null;
  }
  async createUser(u) { this.data.users[u.id] = u; this.save(); return u; }
  // patch — объект с полями или функция (user) => новый user, как в Postgres
  async updateUser(id, patch) {
    const u = this.data.users[id];
    if (!u) return null;
    const next = typeof patch === 'function' ? patch(JSON.parse(JSON.stringify(u))) : Object.assign({}, u, patch);
    next.updatedAt = Date.now();
    this.data.users[id] = next;
    this.save();
    return next;
  }
  async deleteUser(id) {
    delete this.data.users[id];
    for (const [k, s] of Object.entries(this.data.sessions)) if (s.userId === id) delete this.data.sessions[k];
    this.save();
  }
  async listUsers() { return Object.values(this.data.users); }

  async createSession(tokenHash, userId, expiresAt) {
    this.data.sessions[tokenHash] = { userId, expiresAt };
    this.save();
  }
  async getSession(tokenHash) {
    const s = this.data.sessions[tokenHash];
    if (!s) return null;
    if (s.expiresAt < Date.now()) { delete this.data.sessions[tokenHash]; this.save(); return null; }
    return s;
  }
  async deleteSession(tokenHash) { delete this.data.sessions[tokenHash]; this.save(); }

  async addReport(r) {
    if (this.data.reports.some(x => x.id === r.id)) return false;
    this.data.reports.unshift(r);
    if (this.data.reports.length > 500) this.data.reports.length = 500;
    this.save();
    return true;
  }
  // field/value — необязательный фильтр по полю сигнала (status, signalType)
  async countReportsSince(userId, since, field, value) {
    return this.data.reports.filter(r => r.userId === userId && r.createdAt >= since && (!field || r[field] === value)).length;
  }

  // Сигналы, ждущие модератора: фото без подтверждения ИИ и без решения
  async listPendingReports(limit) {
    return this.data.reports.filter(isPendingReview).slice(0, limit);
  }
  async getReport(id) { return this.data.reports.find(r => r.id === id) || null; }
  async listReviewsForUser(userId, since) {
    return this.data.reports
      .filter(r => r.userId === userId && r.review && r.review.at >= since)
      .map(r => ({ id: r.id, status: r.status, review: r.review }));
  }
  async updateReport(id, patch) {
    const r = this.data.reports.find(x => x.id === id);
    if (!r) return null;
    Object.assign(r, patch);
    this.save();
    return r;
  }
  async deleteSessionsForUser(userId) {
    for (const [k, s] of Object.entries(this.data.sessions)) if (s.userId === userId) delete this.data.sessions[k];
    this.save();
  }

  async getShared() { return this.data.shared; }
  async setShared(doc) { this.data.shared = doc; this.save(); }
}

// ---------------------------------------------------------------------------
// Postgres (продакшен)
// ---------------------------------------------------------------------------
class PgStore {
  constructor(url) {
    const { Pool } = require('pg');
    const local = /localhost|127\.0\.0\.1/.test(url);
    this.pool = new Pool({ connectionString: url, ssl: local ? false : { rejectUnauthorized: false }, max: 5 });
    this.kind = 'postgres';
  }

  async init() {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        login TEXT UNIQUE NOT NULL,
        data JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at BIGINT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS reports (
        id TEXT PRIMARY KEY,
        user_id TEXT,
        created_at BIGINT NOT NULL,
        data JSONB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS reports_user_time ON reports (user_id, created_at);
      CREATE TABLE IF NOT EXISTS shared (
        id INT PRIMARY KEY,
        doc JSONB NOT NULL
      );
    `);
    await this.pool.query(
      `INSERT INTO shared (id, doc) VALUES (1, $1) ON CONFLICT (id) DO NOTHING`,
      [JSON.stringify(EMPTY_SHARED)]
    );
  }

  async getUserById(id) {
    const r = await this.pool.query('SELECT data FROM users WHERE id = $1', [id]);
    return r.rows[0] ? r.rows[0].data : null;
  }
  async getUserByLogin(login) {
    const r = await this.pool.query('SELECT data FROM users WHERE login = $1', [login]);
    return r.rows[0] ? r.rows[0].data : null;
  }
  async createUser(u) {
    await this.pool.query('INSERT INTO users (id, login, data) VALUES ($1, $2, $3)', [u.id, u.login, JSON.stringify(u)]);
    return u;
  }
  async updateUser(id, patch) {
    // Атомарно: читаем и пишем в одной транзакции с блокировкой строки
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const r = await client.query('SELECT data FROM users WHERE id = $1 FOR UPDATE', [id]);
      if (!r.rows[0]) { await client.query('ROLLBACK'); return null; }
      const next = typeof patch === 'function' ? patch(r.rows[0].data) : Object.assign({}, r.rows[0].data, patch);
      next.updatedAt = Date.now();
      await client.query('UPDATE users SET data = $2, login = $3 WHERE id = $1', [id, JSON.stringify(next), next.login]);
      await client.query('COMMIT');
      return next;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }
  async deleteUser(id) { await this.pool.query('DELETE FROM users WHERE id = $1', [id]); }
  async listUsers() {
    const r = await this.pool.query('SELECT data FROM users');
    return r.rows.map(x => x.data);
  }

  async createSession(tokenHash, userId, expiresAt) {
    await this.pool.query('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)', [tokenHash, userId, expiresAt]);
  }
  async getSession(tokenHash) {
    const r = await this.pool.query('SELECT user_id, expires_at FROM sessions WHERE token_hash = $1', [tokenHash]);
    const row = r.rows[0];
    if (!row) return null;
    if (Number(row.expires_at) < Date.now()) { await this.deleteSession(tokenHash); return null; }
    return { userId: row.user_id, expiresAt: Number(row.expires_at) };
  }
  async deleteSession(tokenHash) { await this.pool.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]); }

  async addReport(rep) {
    const r = await this.pool.query(
      'INSERT INTO reports (id, user_id, created_at, data) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING',
      [rep.id, rep.userId, rep.createdAt, JSON.stringify(rep)]
    );
    return r.rowCount > 0;
  }
  async countReportsSince(userId, since, field, value) {
    const allowed = { status: 'status', signalType: 'signalType' };
    const r = field && allowed[field]
      ? await this.pool.query(`SELECT count(*)::int AS n FROM reports WHERE user_id = $1 AND created_at >= $2 AND data->>'${allowed[field]}' = $3`, [userId, since, value])
      : await this.pool.query('SELECT count(*)::int AS n FROM reports WHERE user_id = $1 AND created_at >= $2', [userId, since]);
    return r.rows[0].n;
  }

  async listPendingReports(limit) {
    const r = await this.pool.query(
      `SELECT data FROM reports
        WHERE data->'aiVision'->>'manualReview' = 'true' AND data->>'review' IS NULL AND data->>'status' = 'approved'
        ORDER BY created_at DESC LIMIT $1`,
      [limit]
    );
    return r.rows.map(x => x.data);
  }
  async getReport(id) {
    const r = await this.pool.query('SELECT data FROM reports WHERE id = $1', [id]);
    return r.rows[0] ? r.rows[0].data : null;
  }
  async listReviewsForUser(userId, since) {
    const r = await this.pool.query(
      `SELECT id, data->>'status' AS status, data->'review' AS review FROM reports
        WHERE user_id = $1 AND data ? 'review' AND (data->'review'->>'at')::bigint >= $2
        ORDER BY created_at DESC LIMIT 50`,
      [userId, since]
    );
    return r.rows.map(x => ({ id: x.id, status: x.status, review: x.review }));
  }
  async updateReport(id, patch) {
    const r = await this.pool.query('UPDATE reports SET data = data || $2::jsonb WHERE id = $1 RETURNING data', [id, JSON.stringify(patch)]);
    return r.rows[0] ? r.rows[0].data : null;
  }
  async deleteSessionsForUser(userId) { await this.pool.query('DELETE FROM sessions WHERE user_id = $1', [userId]); }

  async getShared() {
    const r = await this.pool.query('SELECT doc FROM shared WHERE id = 1');
    return Object.assign(JSON.parse(JSON.stringify(EMPTY_SHARED)), r.rows[0] ? r.rows[0].doc : {});
  }
  async setShared(doc) { await this.pool.query('UPDATE shared SET doc = $1 WHERE id = 1', [JSON.stringify(doc)]); }
}

function createStore(baseDir) {
  if (process.env.DATABASE_URL) return new PgStore(process.env.DATABASE_URL);
  return new FileStore(path.join(baseDir, 'shared_db.json'));
}

module.exports = { createStore, USER_FIELDS, EMPTY_SHARED };
