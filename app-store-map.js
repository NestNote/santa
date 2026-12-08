// ============================================================================
// ВЫБОР МАГАЗИНА НА КАРТЕ ВНУТРИ ПРИЛОЖЕНИЯ
//
// Карта OpenStreetMap (библиотека Leaflet, лежит в vendor/leaflet).
//  • Синие точки — магазины и объекты «Санты» из нашей базы.
//  • Зелёные точки — любые магазины и кафе вокруг (OpenStreetMap Overpass),
//    подгружаются, когда карта приближена.
//  • Нажатие на точку → снизу карточка «Выбрать этот магазин».
//  • Нажатие на пустое место (при сильном приближении) → «Магазин здесь»
//    с адресом из Nominatim: для сельмагов, которых нет на карте.
// Ключи API не нужны.
// ============================================================================
(function () {
  const SANTA_COLOR = '#009FE3';
  const OSM_COLOR = '#059669';
  const BELARUS_CENTER = [53.7, 27.95];

  let leafletPromise = null;
  let map = null;
  let santaLayer = null;
  let osmLayer = null;
  let meMarker = null;
  let currentContext = 'switcher';
  let selected = null;
  let osmTimer = null;
  let osmAbort = null;
  const osmLoadedKeys = new Set();

  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function loadLeaflet() {
    if (window.L && window.L.map) return Promise.resolve(window.L);
    if (leafletPromise) return leafletPromise;
    leafletPromise = new Promise((resolve, reject) => {
      const css = document.createElement('link');
      css.rel = 'stylesheet';
      css.href = './vendor/leaflet/leaflet.css';
      document.head.appendChild(css);
      const js = document.createElement('script');
      js.src = './vendor/leaflet/leaflet.js';
      js.onload = () => resolve(window.L);
      js.onerror = () => { leafletPromise = null; reject(new Error('leaflet')); };
      document.head.appendChild(js);
    });
    return leafletPromise;
  }

  function buildModal() {
    let modal = document.getElementById('storeMapModal');
    if (modal) return modal;
    const host = (document.getElementById('storeSwitcherModal') || {}).parentElement || document.body;
    modal = document.createElement('div');
    modal.id = 'storeMapModal';
    modal.className = 'hidden absolute inset-0 z-[70] bg-white flex flex-col';
    modal.innerHTML = `
      <div class="shrink-0 bg-[#009FE3] text-white" style="padding-top: env(safe-area-inset-top, 0px)">
        <div class="flex items-center gap-2 px-3 py-2.5">
          <button type="button" onclick="closeStoreMap()" class="min-h-[44px] px-3 rounded-xl bg-white/20 hover:bg-white/30 font-bold text-sm flex items-center gap-1.5">
            <i class="fa-solid fa-arrow-left"></i><span>Назад</span>
          </button>
          <div class="flex-1 min-w-0">
            <div class="font-extrabold text-base leading-tight">Выберите магазин на карте</div>
            <div class="text-[11px] opacity-90 leading-tight">Нажмите на точку магазина</div>
          </div>
        </div>
        <div class="px-3 pb-2.5 flex gap-2">
          <input id="storeMapSearch" type="search" enterkeyhint="search" placeholder="Город или адрес, например: Гродно, Советская"
            class="flex-1 min-w-0 px-3 py-2.5 rounded-xl text-slate-900 text-sm focus:outline-none"
            onkeydown="if(event.key==='Enter'){event.preventDefault();storeMapSearchGo();}" />
          <button type="button" onclick="storeMapSearchGo()" class="min-h-[44px] px-3 rounded-xl bg-white text-[#009FE3] font-extrabold text-sm">
            <i class="fa-solid fa-magnifying-glass"></i>
          </button>
        </div>
      </div>
      <div class="relative flex-1 min-h-0">
        <div id="storeMapCanvas" class="absolute inset-0 bg-slate-100"></div>
        <button type="button" onclick="storeMapLocateMe()" class="absolute right-3 top-3 z-[500] min-h-[44px] px-3 rounded-xl bg-white shadow-lg border border-slate-200 text-emerald-700 font-extrabold text-sm flex items-center gap-1.5">
          <i class="fa-solid fa-location-crosshairs"></i><span>Где я</span>
        </button>
        <div class="absolute left-3 top-3 z-[500] px-2.5 py-1.5 rounded-xl bg-white/95 shadow border border-slate-200 text-[11px] font-bold text-slate-700 space-y-0.5">
          <div class="flex items-center gap-1.5"><span class="inline-block w-3 h-3 rounded-full" style="background:${SANTA_COLOR}"></span>Санта</div>
          <div class="flex items-center gap-1.5"><span class="inline-block w-3 h-3 rounded-full" style="background:${OSM_COLOR}"></span>Другие магазины</div>
        </div>
        <div id="storeMapStatus" class="hidden absolute left-1/2 -translate-x-1/2 bottom-3 z-[500] px-3 py-1.5 rounded-xl bg-slate-900/85 text-white text-xs font-bold"></div>
      </div>
      <div id="storeMapSheet" class="shrink-0 border-t border-slate-200 bg-white px-4 pt-3" style="padding-bottom: max(env(safe-area-inset-bottom, 0px), 14px)">
        <div id="storeMapSheetBody" class="text-sm text-slate-600">
          Приблизьте карту к своему магазину и нажмите на точку. Если магазина нет — приблизьте сильнее и нажмите на здание.
        </div>
      </div>
    `;
    host.appendChild(modal);
    return modal;
  }

  function setStatus(text) {
    const el = document.getElementById('storeMapStatus');
    if (!el) return;
    if (!text) { el.classList.add('hidden'); return; }
    el.textContent = text;
    el.classList.remove('hidden');
  }

  function dot(color, radius) {
    return { radius, color: '#ffffff', weight: 2, fillColor: color, fillOpacity: 1 };
  }

  function showSheet(item) {
    selected = item;
    const body = document.getElementById('storeMapSheetBody');
    if (!body) return;
    const badge = item.kind === 'santa'
      ? `<span class="px-1.5 py-0.5 rounded text-[10px] font-black uppercase text-white" style="background:${SANTA_COLOR}">${esc(item.chain || 'Санта')}</span>`
      : item.kind === 'here'
        ? `<span class="px-1.5 py-0.5 rounded text-[10px] font-black uppercase bg-slate-700 text-white">Точка на карте</span>`
        : `<span class="px-1.5 py-0.5 rounded text-[10px] font-black uppercase text-white" style="background:${OSM_COLOR}">${esc(item.chain || 'Магазин')}</span>`;
    body.innerHTML = `
      <div class="flex items-center gap-1.5 mb-1">${badge}${item.hours ? `<span class="text-[11px] font-semibold text-slate-400">${esc(item.hours)}</span>` : ''}</div>
      <div class="font-extrabold text-slate-900 text-[15px] leading-snug mb-3">${esc(item.name)}</div>
      <button type="button" onclick="storeMapConfirm()" class="w-full min-h-[52px] rounded-2xl bg-[#009FE3] hover:bg-[#0089c4] text-white font-extrabold text-base flex items-center justify-center gap-2 shadow-sm active:scale-[0.99] transition">
        <i class="fa-solid fa-check"></i><span>Выбрать этот магазин</span>
      </button>
    `;
  }

  function addSantaMarkers(L) {
    santaLayer = L.layerGroup().addTo(map);
    const pool = (typeof window.getCombinedStoresPool === 'function') ? window.getCombinedStoresPool() : (window.ALL_BELARUS_STORES || []);
    pool.forEach(s => {
      if (!isFinite(s.lat) || !isFinite(s.lng)) return;
      const m = L.circleMarker([s.lat, s.lng], dot(SANTA_COLOR, 10)).addTo(santaLayer);
      m.on('click', ev => {
        L.DomEvent.stopPropagation(ev);
        showSheet({ kind: 'santa', name: s.name, chain: s.format || s.chain, hours: s.hours, lat: s.lat, lng: s.lng });
      });
    });
  }

  // Магазины OpenStreetMap в видимой области (только при приближении, чтобы не грузить всю страну)
  function scheduleOsmLoad() {
    if (osmTimer) clearTimeout(osmTimer);
    osmTimer = setTimeout(loadOsmShops, 600);
  }

  // Карта делится на клетки 0.02° (~2 × 1.3 км). Каждая клетка грузится один раз
  // и хранится на телефоне неделю — меньше запросов к OpenStreetMap.
  const CELL = 0.02;
  const CELL_TTL = 7 * 24 * 3600 * 1000;
  const shownIds = new Set();

  function cellKey(i, j) { return `osmCell:${i}:${j}`; }

  function readCell(i, j) {
    try {
      const raw = localStorage.getItem(cellKey(i, j));
      if (!raw) return null;
      const c = JSON.parse(raw);
      if (!c || Date.now() - c.at > CELL_TTL) return null;
      return c.items;
    } catch (e) { return null; }
  }

  function writeCell(i, j, items) {
    try { localStorage.setItem(cellKey(i, j), JSON.stringify({ at: Date.now(), items })); } catch (e) {
      // Память переполнена — чистим старые клетки
      try { Object.keys(localStorage).filter(k => k.startsWith('osmCell:')).forEach(k => localStorage.removeItem(k)); } catch (e2) {}
    }
  }

  function parseOverpass(data) {
    const items = [];
    (data.elements || []).forEach(el => {
      const tags = el.tags || {};
      const lat = el.lat || (el.center && el.center.lat);
      const lng = el.lon || (el.center && el.center.lon);
      if (!lat || !lng) return;
      const title = tags.name || tags['name:ru'] || tags.brand ||
        (tags.shop === 'convenience' ? 'Магазин «Продукты»' : tags.shop === 'supermarket' ? 'Супермаркет' : tags.amenity ? 'Кафе' : 'Магазин');
      const street = tags['addr:street'] ? `, ${tags['addr:street']}${tags['addr:housenumber'] ? ', ' + tags['addr:housenumber'] : ''}` : '';
      const city = tags['addr:city'] || tags['addr:place'] || '';
      items.push({
        id: el.type[0] + el.id,
        n: `${title}${city ? ', ' + city : ''}${street}`,
        c: tags.brand || (tags.amenity ? 'Кафе' : 'Магазин'),
        h: tags.opening_hours || '',
        lat: +lat.toFixed(6),
        lng: +lng.toFixed(6)
      });
    });
    return items;
  }

  function drawItems(items) {
    const L = window.L;
    items.forEach(it => {
      if (shownIds.has(it.id)) return;
      shownIds.add(it.id);
      const m = L.circleMarker([it.lat, it.lng], dot(OSM_COLOR, 8)).addTo(osmLayer);
      m.on('click', ev => {
        L.DomEvent.stopPropagation(ev);
        showSheet({ kind: 'osm', name: it.n, chain: it.c, hours: it.h, lat: it.lat, lng: it.lng });
      });
    });
    santaLayer && santaLayer.eachLayer(l => l.bringToFront && l.bringToFront());
  }

  async function loadOsmShops() {
    if (!map) return;
    if (map.getZoom() < 15) {
      setStatus(map.getZoom() < 13 ? 'Приблизьте карту — покажем все магазины вокруг' : '');
      return;
    }
    const b = map.getBounds();
    const i0 = Math.floor(b.getSouth() / CELL), i1 = Math.floor(b.getNorth() / CELL);
    const j0 = Math.floor(b.getWest() / CELL), j1 = Math.floor(b.getEast() / CELL);
    const todo = [];
    for (let i = i0; i <= i1; i++) {
      for (let j = j0; j <= j1; j++) {
        if (osmLoadedKeys.has(cellKey(i, j))) continue;
        const cached = readCell(i, j);
        if (cached) { osmLoadedKeys.add(cellKey(i, j)); drawItems(cached); }
        else todo.push([i, j]);
      }
    }
    if (!todo.length) { setStatus(''); return; }
    if (osmAbort) osmAbort.abort();
    osmAbort = new AbortController();
    const signal = osmAbort.signal;
    setStatus('Ищем магазины вокруг…');
    let failed = false;
    for (const [i, j] of todo.slice(0, 6)) {
      const bbox = `${(i * CELL).toFixed(4)},${(j * CELL).toFixed(4)},${((i + 1) * CELL).toFixed(4)},${((j + 1) * CELL).toFixed(4)}`;
      const q = `[out:json][timeout:15];(node["shop"](${bbox});way["shop"](${bbox});node["amenity"~"^(cafe|restaurant|fast_food)$"](${bbox}););out center 400;`;
      try {
        const items = parseOverpass(await window.overpassFetch(q, signal));
        osmLoadedKeys.add(cellKey(i, j));
        writeCell(i, j, items);
        drawItems(items);
      } catch (e) {
        if (signal.aborted) return;
        failed = true;
        break; // все зеркала не ответили — дальше не ждём, идём в запасной вариант
      }
    }
    if (failed && !signal.aborted) {
      // Overpass перегружен — берём магазины из поиска Nominatim (меньше, но быстро)
      const got = await nominatimShops(b, signal);
      if (signal.aborted) return;
      if (got) todo.forEach(([i, j]) => osmLoadedKeys.add(cellKey(i, j)));
      setStatus(got ? '' : 'Магазины вокруг не загрузились. Можно нажать прямо на здание магазина');
      if (!got) setTimeout(() => setStatus(''), 4000);
      return;
    }
    setStatus('');
  }

  async function nominatimShops(b, signal) {
    const viewbox = [b.getWest(), b.getNorth(), b.getEast(), b.getSouth()].map(v => v.toFixed(5)).join(',');
    let total = 0;
    for (const word of ['супермаркет', 'продукты', 'магазин', 'кафе']) {
      if (signal.aborted) return total > 0;
      try {
        const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&accept-language=ru&addressdetails=1&limit=50&bounded=1&viewbox=${viewbox}&q=${encodeURIComponent(word)}`, { signal });
        if (r.ok) {
          const list = await r.json();
          const items = (list || []).filter(x => x.class === 'shop' || x.class === 'amenity').map(x => {
            const a = x.address || {};
            const city = a.city || a.town || a.village || '';
            const road = a.road ? `, ${a.road}${a.house_number ? ', ' + a.house_number : ''}` : '';
            const title = x.name || (x.class === 'amenity' ? 'Кафе' : 'Магазин');
            return { id: x.osm_type[0] + x.osm_id, n: `${title}${city ? ', ' + city : ''}${road}`, c: x.class === 'amenity' ? 'Кафе' : 'Магазин', h: '', lat: +x.lat, lng: +x.lon };
          });
          total += items.length;
          drawItems(items);
        }
      } catch (e) {
        if (signal.aborted) return total > 0;
      }
      await new Promise(res => setTimeout(res, 1100)); // правило Nominatim: не чаще 1 запроса в секунду
    }
    return total > 0;
  }

  // Нажатие на пустое место: «магазин здесь» по адресу (для сельмагов, которых нет на карте)
  async function onMapClick(ev) {
    if (map.getZoom() < 16) {
      setStatus('Приблизьте карту, чтобы отметить магазин точно');
      setTimeout(() => setStatus(''), 2200);
      return;
    }
    const { lat, lng } = ev.latlng;
    showSheet({ kind: 'here', name: 'Определяем адрес…', lat, lng });
    let name = `Магазин, ${lat.toFixed(5)}, ${lng.toFixed(5)}`;
    try {
      const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}&zoom=18&accept-language=ru`);
      if (r.ok) {
        const d = await r.json();
        const a = (d && d.address) || {};
        const loc = a.city || a.town || a.village || a.hamlet || a.county || '';
        const road = a.road ? `${a.road}${a.house_number ? ', ' + a.house_number : ''}` : '';
        const shopName = a.shop || (d && d.name) || 'Магазин';
        if (loc || road) name = [shopName, loc, road].filter(Boolean).join(', ');
      }
    } catch (e) {}
    if (selected && selected.kind === 'here' && selected.lat === lat && selected.lng === lng) {
      showSheet({ kind: 'here', name, lat, lng });
    }
  }

  function showMe(lat, lng, acc) {
    const L = window.L;
    if (!L || !map) return;
    if (meMarker) meMarker.remove();
    meMarker = L.layerGroup([
      L.circle([lat, lng], { radius: Math.min(acc || 30, 300), color: '#2563eb', weight: 1, fillOpacity: 0.12, interactive: false }),
      L.circleMarker([lat, lng], { radius: 7, color: '#fff', weight: 3, fillColor: '#2563eb', fillOpacity: 1, interactive: false })
    ]).addTo(map);
  }

  window.storeMapLocateMe = function () {
    if (!navigator.geolocation) { setStatus('Телефон не даёт геопозицию'); return; }
    setStatus('Определяем, где вы…');
    navigator.geolocation.getCurrentPosition(pos => {
      const { latitude, longitude, accuracy } = pos.coords;
      window.state.lastGpsLat = latitude;
      window.state.lastGpsLng = longitude;
      setStatus('');
      showMe(latitude, longitude, accuracy);
      map.setView([latitude, longitude], 17);
    }, err => {
      setStatus(err.code === 1 ? 'Разрешите геопозицию в настройках телефона' : 'Не удалось определить место');
      setTimeout(() => setStatus(''), 3000);
    }, { enableHighAccuracy: true, timeout: 8000, maximumAge: 15000 });
  };

  window.storeMapSearchGo = async function () {
    const inp = document.getElementById('storeMapSearch');
    const q = inp ? inp.value.trim() : '';
    if (!q || !map) return;
    if (inp) inp.blur();
    setStatus('Ищем…');
    try {
      const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&countrycodes=by&limit=1&accept-language=ru&q=${encodeURIComponent(q)}`);
      const d = r.ok ? await r.json() : [];
      if (d && d[0]) {
        const isPlace = d[0].class === 'place' || d[0].type === 'administrative';
        map.setView([parseFloat(d[0].lat), parseFloat(d[0].lon)], isPlace ? 15 : 17);
        setStatus('');
      } else {
        setStatus('Ничего не нашли. Попробуйте написать город');
        setTimeout(() => setStatus(''), 2500);
      }
    } catch (e) {
      setStatus('Нет связи с картой');
      setTimeout(() => setStatus(''), 2500);
    }
  };

  window.storeMapConfirm = function () {
    if (!selected || selected.name === 'Определяем адрес…') return;
    const item = selected;
    window.closeStoreMap();
    if (item.kind !== 'santa') {
      // Сохраняем как «свой магазин», чтобы он находился в поиске и у коллег
      const newStore = {
        chain: item.kind === 'here' ? 'Магазин РБ' : (item.chain || 'Магазин РБ'),
        badge: 'bg-emerald-100 text-emerald-800',
        region: 'Беларусь',
        city: 'С карты',
        name: item.name,
        lat: item.lat,
        lng: item.lng
      };
      if (!Array.isArray(window.state.customStores)) window.state.customStores = [];
      if (!window.state.customStores.some(s => s.name === item.name)) window.state.customStores.unshift(newStore);
      if (typeof syncWithServer === 'function') syncWithServer({ newCustomStore: newStore });
    }
    window.pickStoreFromSuggestion(currentContext, item.name, item.lat, item.lng);
  };

  window.closeStoreMap = function () {
    const modal = document.getElementById('storeMapModal');
    if (modal) modal.classList.add('hidden');
    if (osmAbort) osmAbort.abort();
    setStatus('');
  };

  window.openStoreMap = async function (context) {
    currentContext = context === 'onb' ? 'onb' : 'switcher';
    const modal = buildModal();
    modal.classList.remove('hidden');
    selected = null;
    const body = document.getElementById('storeMapSheetBody');
    if (body) body.textContent = 'Приблизьте карту к своему магазину и нажмите на точку. Если магазина нет — приблизьте сильнее и нажмите на здание.';
    let L;
    try {
      L = await loadLeaflet();
    } catch (e) {
      setStatus('Карта не загрузилась. Проверьте интернет');
      return;
    }
    const st = window.state || {};
    const hasGps = isFinite(st.lastGpsLat) && isFinite(st.lastGpsLng) && st.lastGpsLat && st.lastGpsLng;
    if (!map) {
      map = L.map('storeMapCanvas', { zoomControl: false, attributionControl: true, preferCanvas: true, renderer: L.canvas({ tolerance: 14 }) })
        .setView(hasGps ? [st.lastGpsLat, st.lastGpsLng] : BELARUS_CENTER, hasGps ? 16 : 7);
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '&copy; участники OpenStreetMap'
      }).addTo(map);
      map.attributionControl.setPrefix(false);
      L.control.zoom({ position: 'bottomright' }).addTo(map);
      osmLayer = L.layerGroup().addTo(map);
      addSantaMarkers(L);
      map.on('moveend', scheduleOsmLoad);
      map.on('click', onMapClick);
    } else if (hasGps) {
      map.setView([st.lastGpsLat, st.lastGpsLng], Math.max(map.getZoom(), 16));
    }
    // Модалка только что стала видимой — пересчитать размер карты
    setTimeout(() => { map.invalidateSize(); scheduleOsmLoad(); }, 60);
    if (!hasGps) setStatus('Нажмите «Где я» или найдите город в поиске');
  };
})();
