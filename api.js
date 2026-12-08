// API «Скажи Санте»: аккаунты, сессии, сигналы и баллы.
// Главное правило: баллы и страйки считает сервер. Телефон присылает только
// сам сигнал, а сервер решает, сколько за него начислить.

const crypto = require('crypto');

const SESSION_DAYS = 90;
const MAX_REPORTS_PER_DAY = 30;
const RECALL_POINTS = 5;
const MAX_RECALLS_PER_DAY = 3;
// Цены как в приложении: обычный сигнал 1, критический 2; миссии 2/3/4 по сложности
const MAX_CLAIM_POINTS = 2;
const MISSION_POINTS = { simple: 2, medium: 3, hard: 4 };
const FAV_MISSION_POINTS = 2;
const AGENT_ROLE_RE = /спецагент/i;

// ---------------------------------------------------------------------------
// Пароли и токены
// ---------------------------------------------------------------------------
function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function verifyPassword(password, stored) {
  const [kind, saltHex, hashHex] = String(stored || '').split('$');
  if (kind !== 'scrypt' || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length);
  return crypto.timingSafeEqual(expected, actual);
}

const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');

// Логин — телефон (последние 9 цифр: +375 29… и 8 029… совпадут) или e-mail
function normalizeLogin(identifier) {
  const raw = String(identifier || '').trim();
  if (!raw) return null;
  if (raw.includes('@')) {
    const email = raw.toLowerCase();
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? `email:${email}` : null;
  }
  const digits = raw.replace(/\D/g, '');
  return digits.length >= 7 ? `tel:${digits.slice(-9)}` : null;
}

// ---------------------------------------------------------------------------
// Защита от перебора паролей: 10 попыток за 10 минут на IP + логин
// ---------------------------------------------------------------------------
const loginAttempts = new Map();
function tooManyAttempts(key) {
  const now = Date.now();
  const list = (loginAttempts.get(key) || []).filter(t => now - t < 10 * 60 * 1000);
  loginAttempts.set(key, list);
  return list.length >= 10;
}
function noteFailedAttempt(key) {
  const list = loginAttempts.get(key) || [];
  list.push(Date.now());
  loginAttempts.set(key, list);
}

// ---------------------------------------------------------------------------
// Представления пользователя
// ---------------------------------------------------------------------------
function sanctions(strikes) {
  return {
    claimTariffCut: strikes >= 3,
    missionsBanned: strikes >= 3,
    accountQuarantined: strikes >= 5
  };
}

// Для рейтинга: без телефона и e-mail
function publicUser(u) {
  return {
    id: u.id,
    name: u.name,
    division: u.division,
    role: u.role,
    favoriteStore: u.favoriteStore || '',
    points: u.points,
    strikes: u.strikes,
    hardMissions: u.hardMissions || 0,
    updatedAt: u.updatedAt
  };
}

// Для самого сотрудника
function meView(u) {
  return Object.assign(publicUser(u), {
    phone: u.phone || '',
    email: u.email || '',
    legitStreak: u.legitStreak || 0,
    isModerator: Boolean(u.isModerator)
  }, sanctions(u.strikes || 0));
}

const clip = (v, n) => String(v == null ? '' : v).slice(0, n).trim();
const isAgent = u => AGENT_ROLE_RE.test(u.role || '');

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------
function createApi(store, opts = {}) {
  const demoMode = Boolean(opts.demoMode);
  const visionResults = new Map(); // visionId -> { userId, result, at }

  async function authUser(req) {
    const header = String(req.headers.authorization || '');
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) return null;
    const session = await store.getSession(sha256(token));
    if (!session) return null;
    return store.getUserById(session.userId);
  }

  async function requireUser(req) {
    const u = await authUser(req);
    if (!u) throw new HttpError(401, 'Войдите в аккаунт');
    return u;
  }

  async function issueSession(user) {
    const token = crypto.randomBytes(32).toString('hex');
    await store.createSession(sha256(token), user.id, Date.now() + SESSION_DAYS * 86400 * 1000);
    return token;
  }

  async function sharedView() {
    const users = await store.listUsers();
    const participants = {};
    users.forEach(u => { participants[u.id] = publicUser(u); });
    const shared = await store.getShared();
    return Object.assign({ participants }, shared);
  }

  // --- Регистрация ---
  async function register(body, ip) {
    const password = String(body.password || '');
    if (password.length < 4) throw new HttpError(400, 'Пароль слишком короткий — минимум 4 символа');
    const phone = clip(body.phone, 40);
    const email = clip(body.email, 120).toLowerCase();
    const login = normalizeLogin(phone) || normalizeLogin(email);
    if (!login) throw new HttpError(400, 'Укажите телефон или e-mail — по нему вы будете входить с любого телефона');
    if (await store.getUserByLogin(login)) throw new HttpError(409, 'Такой аккаунт уже есть. Откройте вкладку «Вход»');

    // Перенос профиля, созданного до серверных аккаунтов: баллы берём один раз
    const m = body.migrateLocal || null;
    const now = Date.now();
    const user = {
      id: 'u_' + crypto.randomBytes(9).toString('hex'),
      login,
      name: clip(body.name, 80) || 'Сотрудник',
      phone,
      email,
      passHash: hashPassword(password),
      division: clip(body.division, 60) || 'Санта Ритейл',
      role: clip(body.role, 40) || 'Наблюдатель',
      favoriteStore: clip(body.favoriteStore, 200),
      points: m ? Math.max(-50, Math.min(1000, Math.round(Number(m.points) || 0))) : 0,
      strikes: m ? Math.max(0, Math.min(5, Math.round(Number(m.strikes) || 0))) : 0,
      legitStreak: 0,
      hardMissions: m ? Math.max(0, Math.min(100, Math.round(Number(m.hardMissions) || 0))) : 0,
      isModerator: false,
      createdAt: now,
      updatedAt: now,
      registeredFrom: ip ? sha256(ip).slice(0, 12) : ''
    };
    await store.createUser(user);
    const token = await issueSession(user);
    return { ok: true, token, me: meView(user) };
  }

  // --- Вход ---
  async function login(body, ip) {
    const loginKey = normalizeLogin(body.identifier);
    if (!loginKey) throw new HttpError(400, 'Введите телефон или e-mail, указанные при регистрации');
    const rateKey = `${ip}|${loginKey}`;
    if (tooManyAttempts(rateKey)) throw new HttpError(429, 'Слишком много попыток. Подождите 10 минут');
    const user = await store.getUserByLogin(loginKey);
    if (!user || !verifyPassword(String(body.password || ''), user.passHash)) {
      noteFailedAttempt(rateKey);
      throw new HttpError(401, user ? 'Пароль не подходит. Проверьте раскладку и Caps Lock' : 'Аккаунт не найден. Проверьте телефон или зарегистрируйтесь');
    }
    const token = await issueSession(user);
    return { ok: true, token, me: meView(user) };
  }

  async function logout(req) {
    const header = String(req.headers.authorization || '');
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (token) await store.deleteSession(sha256(token));
    return { ok: true };
  }

  // --- Профиль ---
  async function updateProfile(user, body) {
    if (body.phone !== undefined || body.email !== undefined) {
      const phone = body.phone !== undefined ? clip(body.phone, 40) : user.phone;
      const email = body.email !== undefined ? clip(body.email, 120).toLowerCase() : user.email;
      const newLogin = normalizeLogin(phone) || normalizeLogin(email);
      if (!newLogin) throw new HttpError(400, 'Нужен телефон или e-mail для входа');
      if (newLogin !== user.login && await store.getUserByLogin(newLogin)) {
        throw new HttpError(409, 'Этот телефон или e-mail уже занят другим аккаунтом');
      }
      body._login = newLogin;
      body._phone = phone;
      body._email = email;
    }
    if (body.newPassword !== undefined && String(body.newPassword).length > 0 && String(body.newPassword).length < 4) {
      throw new HttpError(400, 'Новый пароль слишком короткий — минимум 4 символа');
    }
    const updated = await store.updateUser(user.id, u => {
      if (body.name !== undefined) u.name = clip(body.name, 80) || u.name;
      if (body.division !== undefined) u.division = clip(body.division, 60) || u.division;
      if (body.role !== undefined) u.role = clip(body.role, 40) || u.role;
      if (body.favoriteStore !== undefined) u.favoriteStore = clip(body.favoriteStore, 200);
      if (body._login) { u.login = body._login; u.phone = body._phone; u.email = body._email; }
      if (body.newPassword) u.passHash = hashPassword(String(body.newPassword));
      return u;
    });
    return { ok: true, me: meView(updated) };
  }

  async function resetOwnScore(user) {
    const updated = await store.updateUser(user.id, u => Object.assign(u, { points: 0, strikes: 0, legitStreak: 0, hardMissions: 0 }));
    return { ok: true, me: meView(updated) };
  }

  async function resetStrikes(user) {
    if (!demoMode && !user.isModerator) throw new HttpError(403, 'Снять страйки может только модератор');
    const updated = await store.updateUser(user.id, u => Object.assign(u, { strikes: 0, legitStreak: 0 }));
    return { ok: true, me: meView(updated) };
  }

  async function deleteAccount(user) {
    await store.deleteUser(user.id);
    return { ok: true };
  }

  // --- Сигналы и баллы ---
  function rememberVision(userId, result) {
    const id = 'v_' + crypto.randomBytes(9).toString('hex');
    visionResults.set(id, { userId, result, at: Date.now() });
    // Держим не больше часа
    for (const [k, v] of visionResults) if (Date.now() - v.at > 3600 * 1000) visionResults.delete(k);
    return id;
  }

  async function submitReport(user, raw) {
    if (!raw || !raw.id) throw new HttpError(400, 'Пустой сигнал');
    const since = Date.now() - 86400 * 1000;
    if (await store.countReportsSince(user.id, since) >= MAX_REPORTS_PER_DAY) {
      throw new HttpError(429, `Не больше ${MAX_REPORTS_PER_DAY} сигналов в сутки`);
    }

    const kind = raw.status === 'rejected' ? 'false' : raw.status === 'recall' ? 'recall' : 'signal';
    if (kind === 'recall' && await store.countReportsSince(user.id, since, 'status', 'recall') >= MAX_RECALLS_PER_DAY) {
      throw new HttpError(429, `Перехват стоп-партии засчитывается не больше ${MAX_RECALLS_PER_DAY} раз в сутки`);
    }
    const strikesBefore = user.strikes || 0;
    if (kind === 'signal' && strikesBefore >= 5) {
      throw new HttpError(403, 'Аккаунт на карантине (5/5 страйков) — приём сигналов заморожен');
    }

    // ИИ-проверку фото берём только из записи сервера, а не со слов телефона
    let aiVision = null;
    const v = raw.visionId && visionResults.get(raw.visionId);
    if (v && v.userId === user.id && v.result && v.result.ok) {
      aiVision = { checked: true, verdict: v.result.verdict, confidence: v.result.confidence, seen: v.result.whatIsSeen, model: v.result.model };
    } else if (kind === 'signal' && (raw.photo || (Array.isArray(raw.mediaList) && raw.mediaList.length))) {
      aiVision = { checked: false, manualReview: true };
    }
    if (kind === 'signal' && aiVision && aiVision.checked && aiVision.verdict !== 'confirmed') {
      throw new HttpError(422, 'ИИ не увидел эту проблему на фото — переснимите');
    }

    // Сколько стоит сигнал — решает сервер по его типу
    const signalType = ['mission', 'fav_mission'].includes(raw.signalType) ? raw.signalType : 'claim';
    let basePoints = Math.max(0, Math.min(MAX_CLAIM_POINTS, Math.round(Number(raw.points) || 0)));
    let difficulty = null;
    let missionShared = null;
    if (kind === 'signal' && signalType === 'mission') {
      if (!isAgent(user)) throw new HttpError(403, 'Миссии доступны только Спецагентам');
      missionShared = await store.getShared();
      const lock = missionShared.missionLocks[String(raw.missionId || '')];
      if (!lock || lock.byUserId !== user.id || lock.status !== 'booked') {
        throw new HttpError(409, 'Сначала возьмите эту миссию — баллы даются за забронированную миссию');
      }
      difficulty = MISSION_POINTS[raw.difficulty] ? raw.difficulty : 'simple';
      basePoints = MISSION_POINTS[difficulty];
    } else if (kind === 'signal' && signalType === 'fav_mission') {
      if (await store.countReportsSince(user.id, since, 'signalType', 'fav_mission') >= 1) {
        throw new HttpError(429, 'Миссия в любимом магазине засчитывается раз в сутки');
      }
      basePoints = FAV_MISSION_POINTS;
    }

    let awarded = 0;
    let penalty = 0;
    let rehab = false;
    let tariffCut = false;
    const updated = await store.updateUser(user.id, u => {
      u.strikes = u.strikes || 0;
      u.legitStreak = u.legitStreak || 0;
      if (kind === 'false') {
        u.strikes = Math.min(5, u.strikes + 1);
        u.legitStreak = 0;
        penalty = [0, 1, 2, 2, 3][u.strikes - 1];
        u.points -= penalty; // баллы честно уходят в минус
      } else if (kind === 'recall') {
        awarded = RECALL_POINTS;
        u.points += awarded;
      } else {
        let pts = basePoints;
        if (u.strikes >= 3 && signalType === 'claim' && pts >= 2) { pts = 1; tariffCut = true; }
        awarded = pts;
        u.points += pts;
        if (difficulty === 'hard') u.hardMissions = (u.hardMissions || 0) + 1;
        // Реабилитация: 2 честных сигнала подряд снимают 1 страйк
        u.legitStreak += 1;
        if (u.strikes > 0 && u.legitStreak >= 2) {
          u.strikes -= 1;
          u.legitStreak = 0;
          rehab = true;
        }
      }
      return u;
    });

    const report = Object.assign({}, raw, {
      signalType: kind === 'signal' ? signalType : raw.signalType,
      userId: user.id,
      author: updated.name,
      createdAt: Date.now(),
      points: kind === 'false' ? -penalty : awarded,
      aiVision
    });
    delete report.visionId;
    await store.addReport(report);

    // Выполненная миссия закрывается на сервере
    if (missionShared) {
      missionShared.missionLocks[String(raw.missionId)] = { status: 'completed', byUserId: user.id, byUserName: updated.name, updatedAt: Date.now() };
      await store.setShared(missionShared);
    }

    return { awarded, penalty, rehab, tariffCut, strikes: updated.strikes, me: meView(updated), aiVision };
  }

  // --- Общий документ: Красный лист, магазины, миссии ---
  async function applySharedChanges(user, p) {
    const shared = await store.getShared();
    let changed = false;

    if (p.newStopItem && p.newStopItem.id) {
      if (!isAgent(user)) throw new HttpError(403, 'Добавлять в Красный лист могут только Спецагенты');
      if (!shared.stopList.some(b => b.id === p.newStopItem.id)) {
        shared.stopList.unshift(Object.assign({}, p.newStopItem, { addedBy: user.id }));
        changed = true;
      }
    }
    if (p.removeStopItemId) {
      if (!isAgent(user)) throw new HttpError(403, 'Убирать из Красного листа могут только Спецагенты');
      const before = shared.stopList.length;
      shared.stopList = shared.stopList.filter(b => b.id !== p.removeStopItemId);
      changed = changed || shared.stopList.length !== before;
    }
    // «Выполнено» ставит только сервер, когда принимает отчёт по миссии
    if (p.missionUpdate && p.missionUpdate.missionId && p.missionUpdate.status !== 'completed') {
      if (!isAgent(user)) throw new HttpError(403, 'Миссии доступны только Спецагентам');
      if ((user.strikes || 0) >= 3) throw new HttpError(403, 'Миссии заблокированы из-за страйков');
      const id = String(p.missionUpdate.missionId);
      const status = ['booked', 'available'].includes(p.missionUpdate.status) ? p.missionUpdate.status : null;
      const lock = shared.missionLocks[id];
      if (!status) throw new HttpError(400, 'Неизвестный статус миссии');
      if (lock && lock.byUserId !== user.id && lock.status !== 'available') {
        throw new HttpError(409, `Миссию уже взял ${lock.byUserName || 'другой сотрудник'}`);
      }
      shared.missionLocks[id] = { status, byUserId: user.id, byUserName: user.name, updatedAt: Date.now() };
      changed = true;
    }
    if (p.newCustomMission && p.newCustomMission.id) {
      if (!isAgent(user)) throw new HttpError(403, 'Создавать миссии могут только Спецагенты');
      if (!shared.customMissions.some(m => m.id === p.newCustomMission.id)) {
        shared.customMissions.unshift(Object.assign({}, p.newCustomMission, { createdBy: user.id }));
        changed = true;
      }
    }
    if (p.newCustomStore && p.newCustomStore.name) {
      if (!shared.customStores.some(s => s.name === p.newCustomStore.name)) {
        shared.customStores.unshift(p.newCustomStore);
        if (shared.customStores.length > 500) shared.customStores.length = 500;
        changed = true;
      }
    }
    if (changed) await store.setShared(shared);
  }

  // Синхронизация с телефона: профиль, сигнал, изменения общего документа
  async function sync(user, p) {
    let me = meView(user);
    let reportResult = null;
    if (p.participant) {
      const r = await updateProfile(user, {
        name: p.participant.name,
        division: p.participant.division,
        role: p.participant.role,
        favoriteStore: p.participant.favoriteStore
      });
      me = r.me;
      user = Object.assign(user, { role: me.role, name: me.name });
    }
    await applySharedChanges(user, p);
    if (p.newReport) {
      reportResult = await submitReport(user, p.newReport);
      me = reportResult.me;
    }
    return { ok: true, me, reportResult, db: await sharedView() };
  }

  return {
    HttpError,
    authUser,
    requireUser,
    register,
    login,
    logout,
    updateProfile,
    resetOwnScore,
    resetStrikes,
    deleteAccount,
    submitReport,
    sync,
    sharedView,
    meView,
    rememberVision
  };
}

module.exports = { createApi, normalizeLogin, hashPassword, verifyPassword, HttpError };
