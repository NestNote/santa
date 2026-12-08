// Help for first-time users: the "How it works" card on the home screen
// and the "?" guide that explains every section in plain words.
(function () {
  const HIDE_KEY = 'santa_how_it_works_hidden';

  // Each entry opens an existing screen; nothing here replaces app functions.
  const SECTIONS = [
    {
      icon: 'fa-plus', color: 'bg-[#009FE3] text-white',
      title: 'Сообщить о проблеме',
      text: 'Выберите раздел (магазин, молочка, ресторан…), найдите проблему в списке, сделайте фото и отправьте.',
      action: () => window.openDivisionPicker()
    },
    {
      icon: 'fa-camera', color: 'bg-amber-50 text-amber-500',
      title: 'Быстрое фото',
      text: 'Не знаете, как назвать проблему? Просто сфотографируйте — система разберётся сама.',
      action: () => window.openExpressReportModal()
    },
    {
      icon: 'fa-barcode', color: 'bg-sky-50 text-[#009FE3]',
      title: 'Сканер',
      text: 'Наведите камеру на штрихкод товара — увидите, всё ли с ним в порядке, и сможете сообщить о проблеме.',
      action: () => window.switchMainTab('scanner')
    },
    {
      icon: 'fa-location-dot', color: 'bg-rose-50 text-rose-500',
      title: 'Магазин',
      text: 'Вверху главного экрана указан ваш магазин. Если вы в другом — нажмите «Сменить».',
      action: () => window.openStoreSwitcherModal()
    },
    {
      icon: 'fa-crosshairs', color: 'bg-emerald-50 text-emerald-600',
      title: 'Миссии',
      text: 'Задания с проверкой магазина за дополнительные баллы. Возьмите задание — оно закрепится за вами. Доступны только в режиме «Спецагент Санты».',
      action: () => window.switchMainTab('missions')
    },
    {
      icon: 'fa-triangle-exclamation', color: 'bg-rose-50 text-rose-600',
      title: 'Красный лист',
      text: 'Список бракованных партий товара. Если увидите такой товар на полке — сообщите.',
      action: () => window.switchMainTab('stoplist')
    },
    {
      icon: 'fa-trophy', color: 'bg-amber-50 text-amber-500',
      title: 'Рейтинг и призы',
      text: 'Ваше место среди участников и приз месяца. Чем больше подтверждённых сигналов — тем выше место.',
      action: () => window.switchMainTab('leaderboard')
    },
    {
      icon: 'fa-repeat', color: 'bg-slate-100 text-slate-600',
      title: 'Режим: Наблюдатель или Спецагент',
      text: 'Наблюдатель отправляет сигналы, проверяет товары сканером и смотрит Красный лист. Спецагент Санты может всё то же, а ещё берёт миссии и добавляет товары в Красный лист. Режим меняется нажатием на значок под названием приложения или в Настройках.',
      action: null
    },
    {
      icon: 'fa-gear', color: 'bg-slate-100 text-slate-600',
      title: 'Настройки',
      text: 'Имя, любимый магазин, звук и другие параметры.',
      action: () => window.switchMainTab('settings')
    }
  ];

  function renderGuide() {
    const list = document.getElementById('helpGuideList');
    if (!list || list.dataset.rendered) return;
    list.dataset.rendered = '1';
    SECTIONS.forEach((s, i) => {
      const row = document.createElement('div');
      row.className = 'flex items-start gap-3 p-3 rounded-2xl border border-slate-100 bg-white';
      row.innerHTML =
        `<span class="w-10 h-10 rounded-2xl ${s.color} flex items-center justify-center shrink-0"><i class="fa-solid ${s.icon}"></i></span>` +
        `<span class="min-w-0 flex-1">` +
          `<span data-hg="title" class="block text-[14px] font-black text-slate-900 leading-tight"></span>` +
          `<span data-hg="text" class="block text-[13px] text-slate-600 font-medium leading-snug mt-1"></span>` +
        `</span>`;
      row.querySelector('[data-hg="title"]').textContent = s.title;
      row.querySelector('[data-hg="text"]').textContent = s.text;
      if (s.action) {
        const btn = document.createElement('button');
        btn.className = 'shrink-0 self-center px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-[12px] font-bold active:scale-95 transition';
        btn.textContent = 'Открыть';
        btn.setAttribute('aria-label', 'Открыть: ' + s.title);
        btn.onclick = () => { window.closeHelpGuide(); try { s.action(); } catch (e) {} };
        row.appendChild(btn);
      }
      list.appendChild(row);
    });
  }

  window.openHelpGuide = function () {
    renderGuide();
    const modal = document.getElementById('helpGuideModal');
    if (modal) modal.classList.remove('hidden');
  };

  window.closeHelpGuide = function () {
    const modal = document.getElementById('helpGuideModal');
    if (modal) modal.classList.add('hidden');
  };

  window.dismissHowItWorks = function () {
    const card = document.getElementById('howItWorksCard');
    if (card) card.classList.add('hidden');
    try { localStorage.setItem(HIDE_KEY, '1'); } catch (e) {}
  };

  // "Сообщить о проблеме": ask where the problem is before opening a checklist.
  // The list is copied from the home screen's division buttons, so both stay in sync.
  window.openDivisionPicker = function () {
    const list = document.getElementById('divisionPickerList');
    const source = document.getElementById('brandTabsGrid');
    if (!list || !source) {
      window.openBrandClaimsPage((window.state && window.state.activeBrand) || 'santa');
      return;
    }
    list.innerHTML = '';
    source.querySelectorAll('button[id^="brandBtn-"]').forEach(btn => {
      const key = btn.id.replace('brandBtn-', '');
      const clone = btn.cloneNode(true);
      clone.removeAttribute('id');
      clone.removeAttribute('onclick');
      clone.classList.remove('brand-tab-btn');
      clone.addEventListener('click', () => {
        window.closeDivisionPicker();
        window.openBrandClaimsPage(key);
      });
      list.appendChild(clone);
    });
    document.getElementById('divisionPickerModal').classList.remove('hidden');
  };

  window.closeDivisionPicker = function () {
    const modal = document.getElementById('divisionPickerModal');
    if (modal) modal.classList.add('hidden');
  };

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') { window.closeHelpGuide(); window.closeDivisionPicker(); }
  });

  window.addEventListener('DOMContentLoaded', () => {
    let hidden = false;
    try { hidden = localStorage.getItem(HIDE_KEY) === '1'; } catch (e) {}
    const card = document.getElementById('howItWorksCard');
    if (card && !hidden) card.classList.remove('hidden');
  });
})();
