// Кабинет модератора «Скажи Санте».
// Вход общий с приложением: берём токен, который приложение сохранило после входа.

const TOKEN = (() => { try { return localStorage.getItem('santa_auth_token') || ''; } catch (e) { return ''; } })();
const BASE = (() => {
  try { return (localStorage.getItem('santa_render_backend_url') || '').replace(/\/+$/, ''); } catch (e) { return ''; }
})();

let queueItems = [];
let userItems = [];

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// В src картинки пускаем только встроенные фото и ссылки своего сайта
const safeImg = url => (/^data:image\/(jpeg|png|webp);base64,/.test(url) || /^\.?\//.test(url)) ? url : '';

async function api(method, path, body) {
  try {
    const res = await fetch(BASE + path, {
      method,
      headers: Object.assign({ 'Content-Type': 'application/json' }, TOKEN ? { Authorization: 'Bearer ' + TOKEN } : {}),
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.ok === false) return { ok: false, status: res.status, error: (data && data.error) || 'Сервер не ответил' };
    return Object.assign({}, data, { ok: true });
  } catch (e) {
    return { ok: false, status: 0, error: 'Нет связи с сервером' };
  }
}

function toast(text, kind) {
  const el = document.getElementById('toast');
  el.textContent = text;
  el.className = `fixed bottom-4 left-1/2 -translate-x-1/2 max-w-sm w-[90%] p-3 rounded-2xl shadow-lg text-sm font-bold text-white ${kind === 'error' ? 'bg-rose-600' : 'bg-emerald-600'}`;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => el.classList.add('hidden'), 3500);
}

function showNotice(html) {
  const el = document.getElementById('notice');
  el.innerHTML = html;
  el.classList.remove('hidden');
  document.getElementById('tabQueue').classList.add('hidden');
  document.getElementById('tabUsers').classList.add('hidden');
}

window.showTab = function (name) {
  const isQueue = name === 'queue';
  document.getElementById('tabQueue').classList.toggle('hidden', !isQueue);
  document.getElementById('tabUsers').classList.toggle('hidden', isQueue);
  document.getElementById('tabQueueBtn').className = `flex-1 min-h-[44px] px-2 py-2.5 rounded-xl text-sm font-extrabold whitespace-nowrap ${isQueue ? 'bg-white text-[#009FE3]' : 'bg-white/20 text-white'}`;
  document.getElementById('tabUsersBtn').className = `flex-1 min-h-[44px] px-2 py-2.5 rounded-xl text-sm font-extrabold whitespace-nowrap ${!isQueue ? 'bg-white text-[#009FE3]' : 'bg-white/20 text-white'}`;
  if (!isQueue) loadUsers();
};

// ---------------------------------------------------------------------------
// Очередь сигналов
// ---------------------------------------------------------------------------
function reportPhotos(r) {
  const list = Array.isArray(r.mediaList) && r.mediaList.length
    ? r.mediaList.filter(m => m.type === 'photo').map(m => m.url)
    : (r.photo ? [r.photo] : []);
  return list.map(safeImg).filter(Boolean).slice(0, 3);
}

function renderQueue() {
  document.getElementById('queueCount').textContent = queueItems.length;
  const box = document.getElementById('queueList');
  if (queueItems.length === 0) {
    box.innerHTML = `<div class="p-6 rounded-2xl bg-white border border-slate-200 text-center text-sm text-slate-500">
      <i class="fa-solid fa-circle-check text-emerald-500 text-2xl mb-2"></i><div>Всё проверено. Новых сигналов нет.</div></div>`;
    return;
  }
  box.innerHTML = queueItems.map(r => {
    const pts = Math.max(0, Number(r.points) || 0);
    const when = r.createdAt ? new Date(r.createdAt).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : r.time;
    const photos = reportPhotos(r);
    return `
      <article class="p-3 rounded-2xl bg-white border border-slate-200 shadow-sm space-y-2" data-id="${esc(r.id)}">
        <div class="flex items-start justify-between gap-2">
          <div>
            <div class="text-sm font-extrabold">${esc(r.title)}</div>
            <div class="text-[11px] text-slate-500">${esc(r.brand)} • ${esc(r.store)} • ${esc(when)}</div>
            <div class="text-[11px] text-slate-500">Автор: <b class="text-slate-700">${esc(r.author)}</b></div>
          </div>
          <span class="shrink-0 px-2 py-1 rounded-lg bg-emerald-100 text-emerald-800 text-xs font-black">+${pts} б.</span>
        </div>
        ${photos.length ? `<div class="grid grid-cols-${Math.min(3, photos.length)} gap-2">${photos.map(src => `
          <a href="${src}" target="_blank" rel="noopener"><img src="${src}" alt="Фото сигнала" class="w-full h-48 object-cover rounded-xl bg-slate-100" /></a>`).join('')}</div>`
          : '<div class="text-xs text-slate-400">Фото нет (возможно, видео)</div>'}
        ${r.comment ? `<div class="text-xs p-2 rounded-xl bg-slate-50 border border-slate-100">«${esc(r.comment)}»</div>` : ''}
        <input type="text" maxlength="300" placeholder="Комментарий для сотрудника (необязательно)"
          class="review-comment w-full px-3 py-2 rounded-xl bg-[#F4F5F7] text-xs focus:outline-none focus:ring-2 focus:ring-[#009FE3]" />
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <button onclick="review('${esc(r.id)}', 'approve')" class="py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-extrabold">
            ✓ Всё верно
          </button>
          <button onclick="review('${esc(r.id)}', 'reject')" class="py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-white text-xs font-extrabold">
            Не подтвердилось (−${pts} б.)
          </button>
          <button onclick="review('${esc(r.id)}', 'false')" class="py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-extrabold">
            Ложный сигнал (−${pts} б. + страйк)
          </button>
        </div>
      </article>`;
  }).join('');
}

async function loadQueue() {
  const r = await api('GET', '/api/mod/queue');
  if (!r.ok) return handleAccessError(r);
  const next = r.items || [];
  const sameIds = next.map(x => x.id).join() === queueItems.map(x => x.id).join();
  queueItems = next;
  if (!sameIds || !document.querySelector('#queueList article, #queueList div')) renderQueue();
  else document.getElementById('queueCount').textContent = queueItems.length;
}

window.review = async function (id, decision) {
  const card = document.querySelector(`article[data-id="${CSS.escape(id)}"]`);
  const comment = card ? card.querySelector('.review-comment').value : '';
  if (decision === 'false' && !confirm('Отметить как ложный? Сотрудник получит страйк, баллы за сигнал снимутся.')) return;
  card && card.querySelectorAll('button').forEach(b => { b.disabled = true; b.classList.add('opacity-50'); });
  const r = await api('POST', '/api/mod/review', { reportId: id, decision, comment });
  if (!r.ok) {
    toast(r.error, 'error');
    card && card.querySelectorAll('button').forEach(b => { b.disabled = false; b.classList.remove('opacity-50'); });
    return;
  }
  toast({ approve: 'Подтверждено', reject: 'Баллы сняты', false: 'Отмечен ложным, страйк поставлен' }[decision]);
  queueItems = queueItems.filter(x => x.id !== id);
  renderQueue();
};

// ---------------------------------------------------------------------------
// Сотрудники
// ---------------------------------------------------------------------------
window.renderUsers = function () {
  const q = (document.getElementById('userSearch').value || '').toLowerCase().trim();
  const list = userItems.filter(u => !q || [u.name, u.phone, u.email].some(v => String(v || '').toLowerCase().includes(q)));
  const box = document.getElementById('userList');
  if (list.length === 0) {
    box.innerHTML = '<div class="p-4 rounded-2xl bg-white border border-slate-200 text-sm text-slate-500 text-center">Никого не нашли</div>';
    return;
  }
  box.innerHTML = list.map(u => `
    <div class="p-3 rounded-2xl bg-white border border-slate-200 flex flex-wrap items-center gap-2">
      <div class="flex-1 min-w-[180px]">
        <div class="text-sm font-extrabold">${esc(u.name)} ${u.isModerator ? '<span class="ml-1 px-1.5 rounded bg-sky-100 text-sky-800 text-[10px]">модератор</span>' : ''}</div>
        <div class="text-[11px] text-slate-500">${esc(u.role)} • ${esc(u.division)}</div>
        <div class="text-[11px] text-slate-500">${esc(u.phone || '')}${u.phone && u.email ? ' • ' : ''}${esc(u.email || '')}</div>
      </div>
      <div class="text-xs font-bold text-slate-700">${u.points} б.</div>
      <div class="text-xs font-bold ${u.strikes ? 'text-rose-600' : 'text-slate-400'}">${u.strikes}/5 страйков</div>
      <div class="flex gap-1.5">
        ${u.strikes ? `<button onclick="resetStrikes('${esc(u.id)}')" class="px-2.5 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-xs font-bold">Снять страйки</button>` : ''}
        <button onclick="resetPassword('${esc(u.id)}')" class="px-2.5 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-xs font-bold">Сбросить пароль</button>
      </div>
    </div>`).join('');
};

async function loadUsers() {
  const r = await api('GET', '/api/mod/users');
  if (!r.ok) return handleAccessError(r);
  userItems = r.items || [];
  window.renderUsers();
}

window.resetStrikes = async function (id) {
  const r = await api('POST', `/api/mod/users/${encodeURIComponent(id)}/reset-strikes`);
  if (!r.ok) return toast(r.error, 'error');
  toast('Страйки сняты');
  loadUsers();
};

window.resetPassword = async function (id) {
  const u = userItems.find(x => x.id === id);
  if (!confirm(`Сбросить пароль сотрудника ${u ? u.name : ''}? Он выйдет на всех телефонах и войдёт с временным паролем.`)) return;
  const r = await api('POST', `/api/mod/users/${encodeURIComponent(id)}/reset-password`);
  if (!r.ok) return toast(r.error, 'error');
  alert(`Временный пароль для ${r.name}: ${r.tempPassword}\n\nПередайте его сотруднику лично. После входа пусть сменит пароль в профиле.`);
};

// ---------------------------------------------------------------------------
function handleAccessError(r) {
  if (r.status === 401) {
    showNotice('Сначала войдите в приложение под своим аккаунтом. <a href="./" class="text-[#009FE3] font-bold underline">Открыть приложение</a>');
  } else if (r.status === 403) {
    showNotice('Кабинет доступен только модераторам. Попросите администратора добавить ваш телефон или почту в список модераторов.');
  } else {
    toast(r.error, 'error');
  }
}

(async function init() {
  if (!TOKEN) {
    showNotice('Сначала войдите в приложение под своим аккаунтом. <a href="./" class="text-[#009FE3] font-bold underline">Открыть приложение</a>');
    return;
  }
  const me = await api('GET', '/api/me');
  if (!me.ok) return handleAccessError(me);
  document.getElementById('modName').textContent = me.me.name;
  if (!me.me.isModerator) return handleAccessError({ status: 403 });
  loadQueue();
  setInterval(loadQueue, 30000);
})();
