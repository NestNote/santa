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
    passkeys: Array.isArray(u.passkeys) ? u.passkeys.length : 0,
    isModerator: Boolean(u.isModerator)
  }, sanctions(u.strikes || 0));
}

const clip = (v, n) => String(v == null ? '' : v).slice(0, n).trim();
const isAgent = u => AGENT_ROLE_RE.test(u.role || '');

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// Страйк за ложный сигнал: 1-й — предупреждение, дальше штраф 1/2/2/3 балла, 5-й — карантин.
// Баллы честно уходят в минус. Возвращает размер штрафа.
function applyStrike(u) {
  u.strikes = Math.min(5, (u.strikes || 0) + 1);
  u.legitStreak = 0;
  const penalty = [0, 1, 2, 2, 3][u.strikes - 1];
  u.points = (u.points || 0) - penalty;
  return penalty;
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------
function createApi(store, opts = {}) {
  const demoMode = Boolean(opts.demoMode);
  const visionResults = new Map(); // visionId -> { userId, result, at }

  // Модераторы: телефоны или e-mail из MODERATOR_LOGINS (через запятую).
  // В демо-режиме без этого списка модератором считается каждый — чтобы проверить кабинет локально.
  const moderatorLogins = new Set(String(opts.moderatorLogins || '').split(',').map(normalizeLogin).filter(Boolean));
  // Модератор — если в MODERATOR_LOGINS есть его телефон ИЛИ почта (логин — только одно из них).
  const isMod = u => Boolean(u && (
    u.isModerator ||
    [u.login, normalizeLogin(u.phone), normalizeLogin(u.email)].some(k => k && moderatorLogins.has(k)) ||
    (demoMode && moderatorLogins.size === 0)
  ));
  const viewMe = u => Object.assign(meView(u), { isModerator: isMod(u) });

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
    return { ok: true, token, me: viewMe(user) };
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
    return { ok: true, token, me: viewMe(user) };
  }

  // --- Face ID / Touch ID / отпечаток: ключи доступа (WebAuthn passkeys) ---
  // Телефон хранит закрытый ключ и выпускает подпись только после проверки лица
  // или пальца. Сервер хранит открытый ключ и проверяет подпись — пароль не нужен.
  const webauthn = require('@simplewebauthn/server');
  const passkeyChallenges = new Map(); // key -> { challenge, userId?, at }
  const CHALLENGE_TTL = 5 * 60 * 1000;
  const MAX_PASSKEYS = 10;

  function putChallenge(key, data) {
    const now = Date.now();
    for (const [k, v] of passkeyChallenges) if (now - v.at > CHALLENGE_TTL) passkeyChallenges.delete(k);
    passkeyChallenges.set(key, Object.assign({ at: now }, data));
  }
  function takeChallenge(key) {
    const v = passkeyChallenges.get(key);
    passkeyChallenges.delete(key);
    if (!v || Date.now() - v.at > CHALLENGE_TTL) throw new HttpError(400, 'Время на подтверждение вышло. Нажмите кнопку ещё раз');
    return v;
  }
  function requireRp(rp) {
    if (!rp || !rp.rpID || !rp.origin) throw new HttpError(400, 'Face ID работает только по защищённой ссылке https');
    return rp;
  }
  const passkeyList = u => (Array.isArray(u.passkeys) ? u.passkeys : []);

  async function passkeyRegisterOptions(user, rp) {
    requireRp(rp);
    const options = await webauthn.generateRegistrationOptions({
      rpName: 'Скажи Санте',
      rpID: rp.rpID,
      userID: Buffer.from(user.id, 'utf8'),
      userName: user.phone || user.email || user.name,
      userDisplayName: user.name || 'Сотрудник',
      attestationType: 'none',
      excludeCredentials: passkeyList(user).map(p => ({ id: p.id, transports: p.transports })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      timeout: 120000
    });
    putChallenge('reg:' + user.id, { challenge: options.challenge, userId: user.id });
    return { ok: true, options };
  }

  async function passkeyRegisterVerify(user, body, rp) {
    requireRp(rp);
    const { challenge } = takeChallenge('reg:' + user.id);
    let result;
    try {
      result = await webauthn.verifyRegistrationResponse({
        response: body.response,
        expectedChallenge: challenge,
        expectedOrigin: rp.origin,
        expectedRPID: rp.rpID,
        requireUserVerification: true
      });
    } catch (e) {
      throw new HttpError(400, 'Телефон не подтвердил Face ID. Попробуйте ещё раз');
    }
    if (!result.verified || !result.registrationInfo) throw new HttpError(400, 'Face ID не подтверждён');
    const c = result.registrationInfo.credential;
    const entry = {
      id: c.id,
      publicKey: Buffer.from(c.publicKey).toString('base64url'),
      counter: c.counter || 0,
      transports: Array.isArray(c.transports) ? c.transports.slice(0, 6) : [],
      deviceType: result.registrationInfo.credentialDeviceType,
      device: clip(body.device, 60),
      createdAt: Date.now(),
      lastUsedAt: 0
    };
    const updated = await store.updateUser(user.id, u => {
      const list = passkeyList(u).filter(p => p.id !== entry.id);
      list.push(entry);
      u.passkeys = list.slice(-MAX_PASSKEYS);
      return u;
    });
    return { ok: true, passkeys: passkeyList(updated).length };
  }

  // Вход: телефон сам предлагает сохранённый ключ, сотрудник смотрит в камеру — и всё
  async function passkeyLoginOptions(rp) {
    requireRp(rp);
    const options = await webauthn.generateAuthenticationOptions({
      rpID: rp.rpID,
      userVerification: 'required',
      timeout: 120000
    });
    const challengeId = crypto.randomBytes(16).toString('hex');
    putChallenge('auth:' + challengeId, { challenge: options.challenge });
    return { ok: true, options, challengeId };
  }

  async function passkeyLoginVerify(body, rp, ip) {
    requireRp(rp);
    const response = body.response || {};
    const rateKey = `${ip}|passkey`;
    if (tooManyAttempts(rateKey)) throw new HttpError(429, 'Слишком много попыток. Подождите 10 минут');
    const { challenge } = takeChallenge('auth:' + String(body.challengeId || ''));
    let userId = '';
    try { userId = Buffer.from(String(response.response && response.response.userHandle || ''), 'base64url').toString('utf8'); } catch (e) {}
    const user = userId ? await store.getUserById(userId) : null;
    const pk = user && passkeyList(user).find(p => p.id === response.id);
    if (!user || !pk) {
      noteFailedAttempt(rateKey);
      throw new HttpError(401, 'Этот Face ID не привязан к аккаунту. Войдите по паролю и включите Face ID в Настройках');
    }
    let result;
    try {
      result = await webauthn.verifyAuthenticationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: rp.origin,
        expectedRPID: rp.rpID,
        credential: {
          id: pk.id,
          publicKey: Buffer.from(pk.publicKey, 'base64url'),
          counter: pk.counter || 0,
          transports: pk.transports
        },
        requireUserVerification: true
      });
    } catch (e) {
      noteFailedAttempt(rateKey);
      throw new HttpError(401, 'Face ID не подтверждён. Попробуйте ещё раз или войдите по паролю');
    }
    if (!result.verified) {
      noteFailedAttempt(rateKey);
      throw new HttpError(401, 'Face ID не подтверждён');
    }
    const fresh = await store.updateUser(user.id, u => {
      const p = passkeyList(u).find(x => x.id === pk.id);
      if (p) { p.counter = result.authenticationInfo.newCounter; p.lastUsedAt = Date.now(); }
      return u;
    });
    const token = await issueSession(fresh || user);
    return { ok: true, token, me: viewMe(fresh || user) };
  }

  async function passkeyRemoveAll(user) {
    await store.updateUser(user.id, u => { u.passkeys = []; return u; });
    return { ok: true, passkeys: 0 };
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
    return { ok: true, me: viewMe(updated) };
  }

  async function resetOwnScore(user) {
    const updated = await store.updateUser(user.id, u => Object.assign(u, { points: 0, strikes: 0, legitStreak: 0, hardMissions: 0 }));
    return { ok: true, me: viewMe(updated) };
  }

  async function resetStrikes(user) {
    if (!demoMode && !isMod(user)) throw new HttpError(403, 'Снять страйки может только модератор');
    const updated = await store.updateUser(user.id, u => Object.assign(u, { strikes: 0, legitStreak: 0 }));
    return { ok: true, me: viewMe(updated) };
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
        penalty = applyStrike(u);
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

    return { awarded, penalty, rehab, tariffCut, strikes: updated.strikes, me: viewMe(updated), aiVision };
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
    let me = viewMe(user);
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

  // ---------------------------------------------------------------------------
  // Кабинет модератора
  // ---------------------------------------------------------------------------
  async function requireModerator(req) {
    const u = await requireUser(req);
    if (!isMod(u)) throw new HttpError(403, 'Кабинет доступен только модераторам');
    return u;
  }

  // Очередь: сигналы с фото, которые ИИ не смог проверить
  async function moderationQueue() {
    const items = await store.listPendingReports(50);
    return { ok: true, items };
  }

  // decision: approve — всё верно; reject — проблема не подтвердилась (баллы снимаются);
  // false — ложный сигнал (баллы снимаются и ставится страйк по обычным правилам)
  async function reviewReport(moderator, body) {
    const decision = body.decision;
    if (!['approve', 'reject', 'false'].includes(decision)) throw new HttpError(400, 'Неизвестное решение');
    const report = await store.getReport(String(body.reportId || ''));
    if (!report) throw new HttpError(404, 'Сигнал не найден');
    if (report.review) throw new HttpError(409, 'По этому сигналу уже есть решение');
    if (report.userId === moderator.id && !demoMode) throw new HttpError(403, 'Свои сигналы проверяет другой модератор');

    let penalty = 0;
    const returned = decision === 'approve' ? 0 : Math.max(0, Number(report.points) || 0);
    if (decision !== 'approve') {
      await store.updateUser(report.userId, u => {
        u.points = (u.points || 0) - returned;
        if (decision === 'false') penalty = applyStrike(u);
        return u;
      });
    }
    const review = {
      decision,
      by: moderator.name,
      byId: moderator.id,
      at: Date.now(),
      comment: clip(body.comment, 300),
      pointsTaken: returned + penalty
    };
    const patch = { review };
    if (decision !== 'approve') patch.status = 'rejected';
    const updated = await store.updateReport(report.id, patch);
    return { ok: true, report: updated };
  }

  // Список сотрудников для модератора (с контактами — чтобы связаться)
  async function moderatorUsers() {
    const users = await store.listUsers();
    const items = users.map(u => Object.assign(publicUser(u), {
      phone: u.phone || '',
      email: u.email || '',
      isModerator: isMod(u),
      createdAt: u.createdAt
    })).sort((a, b) => String(a.name).localeCompare(String(b.name), 'ru'));
    return { ok: true, items };
  }

  // Временный пароль: сотрудник входит с ним и меняет в профиле. Старые сессии закрываются.
  async function moderatorResetPassword(userId) {
    const temp = String(crypto.randomInt(100000, 1000000));
    const updated = await store.updateUser(userId, u => Object.assign(u, { passHash: hashPassword(temp) }));
    if (!updated) throw new HttpError(404, 'Сотрудник не найден');
    await store.deleteSessionsForUser(userId);
    return { ok: true, tempPassword: temp, name: updated.name };
  }

  async function moderatorResetStrikes(userId) {
    const updated = await store.updateUser(userId, u => Object.assign(u, { strikes: 0, legitStreak: 0 }));
    if (!updated) throw new HttpError(404, 'Сотрудник не найден');
    return { ok: true, user: publicUser(updated) };
  }

  // Решения модератора по своим сигналам за неделю — телефон обновит по ним историю
  async function myReviews(user) {
    return store.listReviewsForUser(user.id, Date.now() - 7 * 86400 * 1000);
  }

  return {
    myReviews,
    requireModerator,
    moderationQueue,
    reviewReport,
    moderatorUsers,
    moderatorResetPassword,
    moderatorResetStrikes,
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
    meView: viewMe,
    rememberVision,
    passkeyRegisterOptions,
    passkeyRegisterVerify,
    passkeyLoginOptions,
    passkeyLoginVerify,
    passkeyRemoveAll
  };
}

module.exports = { createApi, normalizeLogin, hashPassword, verifyPassword, HttpError };
