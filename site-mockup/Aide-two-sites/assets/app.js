(function () {
  'use strict';

  const all = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const one = (selector, root = document) => root.querySelector(selector);
  document.documentElement.classList.add('js');

  // Navigation remains ordinary links. The menu only changes its mobile presentation.
  all('[data-menu-toggle]').forEach((toggle) => {
    if (toggle.dataset.menuBound === 'true') return;
    const menu = document.getElementById(toggle.getAttribute('aria-controls')) || one('[data-mobile-menu]');
    if (!menu) return;
    toggle.dataset.menuBound = 'true';
    let opened = toggle.getAttribute('aria-expanded') === 'true';
    const mobile = () => getComputedStyle(toggle).display !== 'none';
    const render = () => {
      const shown = opened || !mobile();
      toggle.setAttribute('aria-expanded', String(opened));
      menu.classList.toggle('is-open', opened);
      menu.dataset.open = String(opened);
      menu.inert = !shown;
      if (shown) menu.removeAttribute('aria-hidden');
      else menu.setAttribute('aria-hidden', 'true');
      document.body.classList.toggle('menu-open', opened && mobile());
    };
    const close = (restoreFocus) => {
      opened = false;
      render();
      if (restoreFocus) toggle.focus();
    };
    toggle.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      opened = toggle.getAttribute('aria-expanded') !== 'true';
      render();
    });
    menu.addEventListener('click', (event) => { if (event.target.closest('a')) close(false); });
    document.addEventListener('pointerdown', (event) => {
      if (!opened) return;
      const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
      if (path.includes(toggle) || path.includes(menu) || toggle.contains(event.target) || menu.contains(event.target)) return;
      close(false);
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && opened) { event.preventDefault(); close(true); }
    });
    window.addEventListener('resize', () => { if (!mobile()) opened = false; render(); }, { passive: true });
    render();
  });

  const examples = {
    personal: {
      title: 'Личный',
      text: 'Быт, напоминания и разбор дня. Отдельный бот с вашими правилами.',
      user: 'Встреча в пятницу в 11:00. Напомни за час.',
      assistant: 'Пятница, 10:00 — вернуться к встрече. В 11:00 сама встреча. Нужен ещё список того, что подготовить?'
    },
    sales: {
      title: 'Продажи',
      text: 'Черновики и контроль договорённостей. Финальные условия и отправка остаются под вашим контролем.',
      user: 'Что мы обещали клиенту по предложению?',
      assistant: 'Черновик предложения — к четвергу. В контексте два варианта и поэтапная оплата. Подготовим основу, а условия вы проверите перед отправкой.'
    },
    content: {
      title: 'Контент',
      text: 'Идеи, черновики и рабочий ритм. Публикации — в рамках заданных вами правил.',
      user: 'Вернёмся к идее поста, которую обсуждали вчера.',
      assistant: 'Сохранили тему и три основных тезиса. Можно продолжить со структуры, затем проверить факты и подготовить черновик.'
    }
  };
  const roleAliases = { sphere: 'personal', cube: 'sales', disks: 'content', private: 'personal', work: 'sales' };
  all('[data-role]').forEach((button) => {
    button.addEventListener('click', () => {
      const scope = button.closest('[data-role-scope]') || document;
      const key = roleAliases[button.dataset.role] || button.dataset.role;
      const example = examples[key];
      if (!example) return;
      all('[data-role]', scope).forEach((item) => {
        const selected = item === button;
        item.setAttribute('aria-pressed', String(selected));
        item.classList.toggle('is-active', selected);
      });
      all('[data-role-demo]', scope).forEach((panel) => { panel.hidden = false; panel.dataset.activeRole = key; });
      all('[data-role-title]', scope).forEach((item) => {
        if (!item.hasAttribute('data-role-fixed-title')) item.textContent = example.title;
      });
      all('[data-role-text]', scope).forEach((item) => { item.textContent = example.text; });
      all('[data-role-user]', scope).forEach((item) => { item.textContent = example.user; });
      all('[data-role-assistant]', scope).forEach((item) => { item.textContent = example.assistant; });
      all('[data-role-status]', scope).forEach((item) => {
        item.textContent = 'Открыт сценарный пример: «' + example.title + '». Реальные напоминания и сообщения не создаются.';
      });
    });
  });

  // A voice sample is spoken only after the visitor presses the control.
  // No microphone access, recording, AI request, or simulated audio playback.
  let speakingButton = null;
  let currentUtterance = null;
  if ('speechSynthesis' in window) window.speechSynthesis.getVoices();
  function voiceParts(button) {
    const scope = button.closest('[data-voice-group]') || button.parentElement;
    return {
      status: one('[data-voice-status]', scope) || one('[data-voice-status]'),
      label: one('[data-voice-label]', button),
      transcript: button.dataset.voiceText || 'Собери, что горит сегодня, и напомни про счёт до четырнадцати часов.'
    };
  }
  function finishVoice(button, text) {
    const parts = voiceParts(button);
    button.setAttribute('aria-pressed', 'false');
    button.classList.remove('is-playing');
    button.setAttribute('aria-label', 'Слушать голосовой пример');
    if (parts.label) parts.label.textContent = button.dataset.originalVoiceLabel || 'Слушать пример';
    if (parts.status && text) parts.status.textContent = text;
    if (speakingButton === button) speakingButton = null;
    currentUtterance = null;
  }
  all('[data-voice-demo]').forEach((button) => {
    const initial = voiceParts(button);
    if (initial.label) button.dataset.originalVoiceLabel = initial.label.textContent.trim();
    button.setAttribute('aria-pressed', 'false');
    button.setAttribute('aria-label', 'Слушать голосовой пример');
    button.addEventListener('click', () => {
      const parts = voiceParts(button);
      if (speakingButton === button) {
        if ('speechSynthesis' in window) window.speechSynthesis.cancel();
        finishVoice(button, 'Пример остановлен. Текст: «' + parts.transcript + '»');
        return;
      }
      if (speakingButton) {
        const previous = speakingButton;
        if ('speechSynthesis' in window) window.speechSynthesis.cancel();
        finishVoice(previous, 'Воспроизведение остановлено.');
      }
      if (!('speechSynthesis' in window) || !('SpeechSynthesisUtterance' in window)) {
        if (parts.status) parts.status.textContent = 'Озвучивание недоступно в этом браузере. Текст примера: «' + parts.transcript + '»';
        return;
      }
      const voice = window.speechSynthesis.getVoices().find((item) => /^ru([_-]|$)/i.test(item.lang));
      if (!voice) {
        if (parts.status) parts.status.textContent = 'Русский голос сейчас недоступен в этом браузере. Текст примера: «' + parts.transcript + '»';
        return;
      }
      const utterance = new SpeechSynthesisUtterance(parts.transcript);
      utterance.voice = voice;
      utterance.lang = 'ru-RU';
      utterance.rate = 0.95;
      currentUtterance = utterance;
      speakingButton = button;
      button.setAttribute('aria-pressed', 'true');
      button.classList.add('is-playing');
      button.setAttribute('aria-label', 'Остановить голосовой пример');
      if (parts.label) parts.label.textContent = 'Остановить пример';
      if (parts.status) parts.status.textContent = 'Голосовой пример. Текст: «' + parts.transcript + '»';
      utterance.onend = () => {
        if (currentUtterance === utterance) finishVoice(button, 'Пример завершён. Это заранее подготовленная реплика, не запись вашего голоса.');
      };
      utterance.onerror = (event) => {
        if (currentUtterance !== utterance) return;
        const cancelled = event.error === 'canceled' || event.error === 'interrupted';
        finishVoice(button, cancelled ? 'Пример остановлен.' : 'Браузер не смог озвучить пример. Текст: «' + parts.transcript + '»');
      };
      try { window.speechSynthesis.speak(utterance); }
      catch (_) { finishVoice(button, 'Текст примера: «' + parts.transcript + '»'); }
    });
  });
  window.addEventListener('pagehide', () => { if (speakingButton && 'speechSynthesis' in window) window.speechSynthesis.cancel(); });

  // Optional conventional tabs, isolated by their nearest tab list.
  const tabLists = new Set(all('[data-tab]').map((tab) => tab.closest('[data-tab-list], [role="tablist"]') || tab.parentElement));
  tabLists.forEach((list, groupIndex) => {
    const tabs = all('[data-tab]', list);
    if (!tabs.length) return;
    list.setAttribute('role', 'tablist');
    const activate = (active, moveFocus) => {
      tabs.forEach((tab, index) => {
        const selected = tab === active;
        const panel = all('[data-tab-panel]').find((item) => item.dataset.tabPanel === tab.dataset.tab);
        tab.setAttribute('role', 'tab');
        tab.setAttribute('aria-selected', String(selected));
        tab.tabIndex = selected ? 0 : -1;
        tab.classList.toggle('is-active', selected);
        if (!tab.id) tab.id = 'aide-tab-' + groupIndex + '-' + index;
        if (panel) {
          if (!panel.id) panel.id = 'aide-panel-' + groupIndex + '-' + index;
          tab.setAttribute('aria-controls', panel.id);
          panel.setAttribute('aria-labelledby', tab.id);
          panel.setAttribute('role', 'tabpanel');
          panel.hidden = !selected;
        }
      });
      if (moveFocus) active.focus();
    };
    tabs.forEach((tab, index) => {
      tab.addEventListener('click', () => activate(tab, false));
      tab.addEventListener('keydown', (event) => {
        let next = index;
        if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
        else if (event.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = tabs.length - 1;
        else return;
        event.preventDefault();
        activate(tabs[next], true);
      });
    });
    activate(tabs.find((tab) => tab.getAttribute('aria-selected') === 'true') || tabs[0], false);
  });

  function mailLink(subject, body) {
    return 'mailto:support@aide.win?subject=' + encodeURIComponent(subject) + '&body=' + encodeURIComponent(body);
  }
  all('[data-business-form]').forEach((form) => {
    const scope = form.closest('[data-business-scope]') || document;
    const result = one('[data-business-result]', scope);
    const draft = one('[data-business-draft]', scope);
    const mail = one('[data-business-mail]', scope);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!form.reportValidity()) return;
      const data = new FormData(form);
      const values = {};
      for (const name of ['name', 'contact', 'process']) {
        values[name] = String(data.get(name) || '').trim();
        const input = form.elements.namedItem(name);
        if (input && !values[name]) {
          input.setCustomValidity('Заполните это поле.');
          input.reportValidity();
          input.addEventListener('input', () => input.setCustomValidity(''), { once: true });
          return;
        }
      }
      const body = 'Здравствуйте! Хочу обсудить Aide для бизнеса.\n\nИмя: ' + values.name + '\nКонтакт: ' + values.contact + '\n\nПроцесс и задача:\n' + values.process + '\n\nОриентир из условий: установка от 100 000 ₽, сопровождение от 20 000 ₽/мес. Прошу уточнить состав работ, интеграции и смету.';
      if (draft) draft.textContent = body;
      if (mail) mail.href = mailLink('Aide — задача для бизнеса', body);
      if (result) {
        result.hidden = false;
        result.tabIndex = -1;
        result.focus({ preventScroll: true });
        result.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'nearest' });
      }
    });
    form.addEventListener('input', () => { if (result) result.hidden = true; });
    all('button[type="submit"]', form).forEach((button) => { button.disabled = false; });
  });

  const plans = {
    start: { name: 'Старт', price: '2 500 ₽', bots: 'До 3 ботов', file: 'Файл до 20 МБ', features: ['Установка и обновления', 'Голос без урезания', 'Базовый набор провайдеров', 'Без расширений', 'Поддержка с увеличенным сроком', 'Без внешних бэкапов'] },
    full: { name: 'Полный', price: '6 000 ₽', bots: 'До 7 ботов', file: 'Файл до 50 МБ', features: ['Расширения и полный функционал', 'Ответ поддержки ≤ 1 суток', 'Баги и вопросы «как настроить»', 'Бэкапы каждые 5 дней — 3 копии', 'Доработки обсуждаются отдельно'] },
    max: { name: 'Максимум', price: '25 000 ₽', bots: 'Без лимита ботов', file: 'Файл до 500 МБ', features: ['Сервер включён', 'Обслуживаем доступ к модели', 'Расширения', 'Ежедневные бэкапы', 'Мониторинг и обновления', 'Можно создать бота за вас', 'Кастом под бизнес — отдельно'] }
  };
  const urlParams = new URLSearchParams(location.search);
  let selectedPlan = Object.prototype.hasOwnProperty.call(plans, urlParams.get('plan')) ? urlParams.get('plan') : 'full';
  function planBody() {
    const plan = plans[selectedPlan];
    return 'Тариф «' + plan.name + '» — ' + plan.price + '/мес.\n' + plan.bots + '; ' + plan.file.toLowerCase() + '.\n' +
      (selectedPlan === 'max' ? 'Сервер, доступ к модели, обновления и мониторинг ведёт команда Aide.' : 'Сервер Serveroid.com из разрешённых и доступ к модели обеспечивает заказчик.') +
      '\nБез пробного периода. Возврат — при подтверждённом основании, по окончательным условиям договора.';
  }
  function syncPlan() {
    const plan = plans[selectedPlan];
    const responsibility = selectedPlan === 'max'
      ? 'На «Максимуме» мы ведём сервер, доступ к модели, обновления и мониторинг. Бота можно создать за вас.'
      : 'На «Старте» и «Полном» сервер Serveroid.com из разрешённых и доступ к модели обеспечиваете вы.';
    all('[data-plan-name]').forEach((item) => { item.textContent = plan.name; });
    all('[data-plan-price]').forEach((item) => { item.textContent = plan.price; });
    all('[data-plan-bots]').forEach((item) => { item.textContent = plan.bots; });
    all('[data-plan-file]').forEach((item) => { item.textContent = plan.file; });
    all('[data-plan-responsibility]').forEach((item) => { item.textContent = responsibility; });
    all('[data-plan-features]').forEach((list) => {
      list.replaceChildren(...plan.features.map((text) => { const item = document.createElement('li'); item.textContent = text; return item; }));
    });
    all('[data-plan-scope]').forEach((item) => { item.hidden = (item.dataset.planScope === 'managed') !== (selectedPlan === 'max'); });
    all('[data-plan-link]').forEach((link) => {
      const target = link.dataset.planLink || link.getAttribute('href').split('?')[0];
      link.href = target + '?plan=' + selectedPlan;
    });
    all('[data-order-mail]').forEach((link) => {
      link.href = mailLink('Aide — запуск тарифа «' + plan.name + '»', 'Здравствуйте! Хочу обсудить запуск Aide.\n\n' + planBody() + '\n\nПрошу прислать окончательные условия, документы и инструкцию для оформления. Оплату через этот HTML я не выполнял.');
    });
    const help = one('[name="bot-method"][value="help"]');
    if (help) {
      help.disabled = selectedPlan !== 'max';
      if (help.disabled && help.checked) one('[name="bot-method"][value="self"]').checked = true;
    }
    all('[data-selected-plan]').forEach((select) => { select.value = selectedPlan; });
  }
  syncPlan();

  const onboarding = one('[data-onboarding]');
  if (!onboarding) return;
  let step = 0;
  const sections = all('[data-onboarding-step]', onboarding);
  const indicators = all('[data-step-indicator]', onboarding);
  const stepStatus = one('[data-step-status]', onboarding);
  const checklist = one('[data-preparation-summary]', onboarding);
  let preparationText = '';
  const isChecked = (name) => Boolean(one('[name="' + name + '"]', onboarding)?.checked);
  const buildSummary = () => {
    const plan = plans[selectedPlan];
    const method = one('[name="bot-method"]:checked', onboarding)?.value || 'self';
    const rows = [
      ['Тариф', plan.name + ' · ' + plan.price + '/мес'],
      ['Бот', method === 'help' ? 'Запросить помощь с созданием бота' : isChecked('bot-ready') ? 'Бот уже создан; токен здесь не передавался' : 'Создам бота самостоятельно'],
      ['Сервер', selectedPlan === 'max' ? 'Ведёт команда Aide' : isChecked('server-ready') ? 'Serveroid подготовлен; допустимость нужно подтвердить' : 'Нужно подобрать разрешённый Serveroid'],
      ['Модель', selectedPlan === 'max' ? 'Доступ обслуживает команда Aide' : isChecked('model-ready') ? 'Доступ подготовлен; ключ здесь не передавался' : 'Доступ к модели нужно подготовить']
    ];
    if (checklist) checklist.replaceChildren(...rows.map(([name, value]) => {
      const row = document.createElement('div');
      const term = document.createElement('dt'); term.textContent = name;
      const description = document.createElement('dd'); description.textContent = value;
      row.append(term, description); return row;
    }));
    preparationText = 'Подготовка к запуску Aide\n\n' + rows.map(([name, value]) => name + ': ' + value).join('\n') + '\n\n' + planBody() + '\n\nЭто план подготовки. Оплата, подключение сервера и создание бота через эту страницу не выполнялись.';
    const body = 'Здравствуйте! Хочу обсудить запуск Aide.\n\n' + preparationText + '\n\nПрошу прислать окончательную оферту, информацию об обработке данных и инструкцию для оформления. Токены и ключи готов передать только в согласованном защищённом процессе.';
    const order = one('[data-preparation-mail]', onboarding);
    if (order) order.href = mailLink('Aide — подготовка тарифа «' + plan.name + '»', body);
  };
  const showStep = (value, focus) => {
    step = Math.min(Math.max(value, 0), sections.length - 1);
    sections.forEach((section, index) => { section.hidden = index !== step; });
    indicators.forEach((item, index) => {
      item.classList.toggle('is-done', index < step);
      if (index === step) item.setAttribute('aria-current', 'step');
      else item.removeAttribute('aria-current');
    });
    if (stepStatus) stepStatus.textContent = 'Шаг ' + (step + 1) + ' из ' + sections.length;
    if (step === sections.length - 1) buildSummary();
    if (focus) {
      const title = one('h2', sections[step]);
      if (title) { title.tabIndex = -1; title.focus({ preventScroll: true }); }
      sections[step].scrollIntoView({ behavior: 'auto', block: 'start' });
    }
  };
  all('[data-selected-plan]', onboarding).forEach((select) => {
    select.addEventListener('change', () => {
      if (!plans[select.value]) return;
      selectedPlan = select.value;
      syncPlan();
      try {
        const params = new URLSearchParams(location.search);
        params.set('plan', selectedPlan);
        history.replaceState(null, '', location.pathname + '?' + params.toString());
      } catch (_) { /* file: URLs may restrict history changes; the selected plan still works. */ }
      if (stepStatus) stepStatus.textContent = 'Выбран тариф «' + plans[selectedPlan].name + '» — ' + plans[selectedPlan].price + ' в месяц.';
    });
  });
  all('[data-step-next]', onboarding).forEach((button) => button.addEventListener('click', () => showStep(step + 1, true)));
  all('[data-step-prev]', onboarding).forEach((button) => button.addEventListener('click', () => showStep(step - 1, true)));
  all('[data-preparation-reset]', onboarding).forEach((button) => button.addEventListener('click', () => {
    all('input[type="checkbox"]', onboarding).forEach((input) => { input.checked = false; });
    const self = one('[name="bot-method"][value="self"]', onboarding);
    if (self) self.checked = true;
    const fallback = one('[data-preparation-copy-fallback]', onboarding);
    if (fallback) fallback.hidden = true;
    showStep(0, true);
  }));
  all('[data-preparation-copy]', onboarding).forEach((button) => button.addEventListener('click', async () => {
    buildSummary();
    const status = one('[data-preparation-status]', onboarding);
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(preparationText);
      if (status) status.textContent = 'План подготовки скопирован. Никаких заявок не отправлено.';
    } catch (_) {
      const fallback = one('[data-preparation-copy-fallback]', onboarding);
      if (fallback) { fallback.hidden = false; fallback.value = preparationText; fallback.focus(); fallback.select(); }
      if (status) status.textContent = 'Выделен текст плана. Скопируйте его вручную.';
    }
  }));
  showStep(0, false);
})();
