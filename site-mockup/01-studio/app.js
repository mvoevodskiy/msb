(() => {
  'use strict';
  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => [...root.querySelectorAll(s)];
  const menu = $('.menu-button');
  const menuPanel = $('#mobile-menu');
  if (menu && menuPanel) {
    const closeMenu = () => {
      menu.setAttribute('aria-expanded', 'false');
      menu.setAttribute('aria-label', 'Открыть меню');
      menuPanel.hidden = true;
    };
    menu.addEventListener('click', () => {
      const open = menu.getAttribute('aria-expanded') !== 'true';
      menu.setAttribute('aria-expanded', String(open));
      menu.setAttribute('aria-label', open ? 'Закрыть меню' : 'Открыть меню');
      menuPanel.hidden = !open;
    });
    $$('a', menuPanel).forEach(a => a.addEventListener('click', closeMenu));
    document.addEventListener('keydown', e => { if (e.key === 'Escape') closeMenu(); });
  }

  const scenarios = [
    ['День без расползания задач', 'Собирает входящее, напоминает, готовит черновики. Вы решаете — бот держит мелочи.', 'Собери, что горит сегодня, и напомни про счёт до 14:00', 'Горит: 1) ответ поставщику 2) черновик КП. Напоминание на 13:45 поставлено.'],
    ['Несколько заказчиков — один пульт', 'Память по проектам, сроки, разбор голосовых в задачи.', 'Разбери голосовое после созвона. Какие задачи по клиенту?', 'Вытащил 4 задачи. Добавить в список «Клиенты»?'],
    ['Личный слой над операционкой', 'Сводки и контроль обещаний без замены всей CRM.', 'Собери мои договорённости по проекту за неделю.', 'В примере: подготовить черновик предложения и уточнить сроки у поставщика. Разделить по приоритетам?'],
    ['Семья, быт и работа в одном потоке', 'Напоминания, списки, память о договорённостях.', 'Напомни вечером про список покупок и собери бытовые задачи.', 'В примере: список покупок и домашние дела собраны вместе. Что добавить?'],
    ['Команда из нескольких ботов', 'Личное, продажи, контент — разные правила.', 'Хочу отдельно вести личные дела, продажи и контент.', 'Для каждой роли — свой бот и свои правила. Количество ботов зависит от тарифа.'],
    ['Догнать день вечером', 'Сводка: сделано, горит, перенести на утро.', 'Помоги подвести итоги дня. Что оставить на завтра?', 'В примере: черновик готов. Ответ поставщику ещё нужен. Перенести подготовку идей на утро?'],
    ['Инструмент растёт с вами', 'Без обязательного интегратора на каждую мелочь.', 'Будем вести новый проект отдельно. Что нужно настроить?', 'Определите правила проекта и роль ассистента. При необходимости добавьте отдельного бота в пределах тарифа.']
  ];
  const tabs = $$('.scenario-tab');
  function selectScenario(index, focus = false) {
    if (!tabs.length || !scenarios[index]) return;
    tabs.forEach((tab, i) => {
      tab.classList.toggle('active', i === index);
      tab.setAttribute('aria-selected', String(i === index));
      tab.tabIndex = i === index ? 0 : -1;
    });
    const [title, description, request, response] = scenarios[index];
    $('#scenario-title').textContent = title;
    $('#scenario-description').textContent = description;
    $('#scenario-request').textContent = request;
    $('#scenario-response').textContent = response;
    $('#scenario-panel').setAttribute('aria-labelledby', `tab-${index}`);
    if (focus) tabs[index].focus();
  }
  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => selectScenario(index));
    tab.addEventListener('keydown', e => {
      let next = index;
      if (e.key === 'ArrowDown' || e.key === 'ArrowRight') next = (index + 1) % tabs.length;
      else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = tabs.length - 1;
      else return;
      e.preventDefault(); selectScenario(next, true);
    });
  });

  const plans = {
    start: { name: 'Старт', price: '2 500 ₽' },
    full: { name: 'Полный', price: '6 000 ₽' },
    max: { name: 'Максимум', price: '25 000 ₽' }
  };
  const rawPlan = new URLSearchParams(location.search).get('plan');
  const planKey = Object.hasOwn(plans, rawPlan) ? rawPlan : 'full';
  const plan = plans[planKey];
  $$('[data-plan-name]').forEach(n => { n.textContent = plan.name; });
  $$('[data-plan-price]').forEach(n => { n.textContent = plan.price; });
  $$('[data-plan-link]').forEach(a => {
    const url = new URL(a.getAttribute('href'), location.href);
    url.searchParams.set('plan', planKey);
    a.setAttribute('href', `${url.pathname.split('/').pop()}?${url.searchParams}`);
  });
  if (planKey === 'max') {
    const next = $('[data-plan-next]');
    if (next) next.textContent = 'Дальше — мастер запуска. Бота можно создать за вас; сервер и доступ к модели ведём мы.';
    const setup = $('[data-setup-description]');
    if (setup) setup.textContent = 'На «Максимуме» сервер, доступ к модели, обновления и мониторинг ведём мы. Бота можно создать за вас.';
    const server = $('[data-server-summary]');
    if (server) server.textContent = 'Ведём мы · включён в тариф';
    const model = $('[data-model-summary]');
    if (model) model.textContent = 'Обслуживаем доступ к модели';
  }

  let step = 1;
  const stepPanels = $$('.wizard-step');
  function showStep(next) {
    step = Math.max(1, Math.min(4, next));
    stepPanels.forEach(panel => { panel.hidden = Number(panel.dataset.step) !== step; });
    $$('[data-progress]').forEach(item => {
      const n = Number(item.dataset.progress);
      item.classList.toggle('active', n === step);
      item.classList.toggle('done', n < step);
      if (n === step) item.setAttribute('aria-current', 'step');
      else item.removeAttribute('aria-current');
    });
    const heading = $(`.wizard-step[data-step="${step}"] h2`);
    if (heading) { heading.tabIndex = -1; heading.focus({ preventScroll: true }); }
  }
  $$('[data-next]').forEach(b => b.addEventListener('click', () => showStep(step + 1)));
  $$('[data-prev]').forEach(b => b.addEventListener('click', () => showStep(step - 1)));
  $$('[data-restart]').forEach(b => b.addEventListener('click', () => showStep(1)));

  const form = $('#business-form');
  if (form) form.addEventListener('submit', e => {
    e.preventDefault();
    if (!form.reportValidity()) return;
    const data = new FormData(form);
    const name = String(data.get('name') || '').trim();
    const contact = String(data.get('contact') || '').trim();
    const task = String(data.get('task') || '').trim();
    if (!name || !contact || !task) return;
    const body = `Здравствуйте! Хочу обсудить внедрение Aide.\n\nИмя: ${name}\nКонтакт: ${contact}\n\nЗадача:\n${task}`;
    $('#business-summary').textContent = `${name}\nКонтакт: ${contact}\n\n${task}`;
    $('#business-mail').href = `mailto:support@aide.win?subject=${encodeURIComponent('Внедрение Aide — задача бизнеса')}&body=${encodeURIComponent(body)}`;
    $('#business-result').hidden = false;
    $('#business-result').scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'nearest' });
  });

  const legal = {
    offer: ['Оферта', ['Это место для утверждённой оферты. В исходных материалах документ отмечен как черновик, поэтому текст договора здесь не подменяется вымышленным.', 'Перед запуском оплаты необходимо разместить согласованный документ и реквизиты: ИП Воеводский Михаил Сергеевич, ИНН и ОГРНИП.']],
    privacy: ['Конфиденциальность', ['Это демонстрационная страница. Утверждённая политика конфиденциальности ещё не включена в предоставленные материалы.', 'Форма обращения готовит письмо локально и не отправляет его автоматически. Мастер установки использует только демонстрационное значение: настоящий токен не вводите.']],
    refund: ['Возвраты', ['Условия из согласованного макета: пробного периода нет. Возврат — только при подтверждённом основании. «Не понравилось» — не основание.', 'Для обращения по конкретной ситуации напишите в поддержку. Полный согласованный документ о возвратах необходимо добавить перед публикацией.']]
  };
  const dialog = $('.legal-dialog');
  if (dialog) {
    let opener = null;
    $$('[data-legal]').forEach(button => button.addEventListener('click', () => {
      const entry = legal[button.dataset.legal];
      if (!entry) return;
      opener = button;
      $('#legal-title').textContent = entry[0];
      const body = $('#legal-body'); body.replaceChildren();
      entry[1].forEach(text => { const p = document.createElement('p'); p.textContent = text; body.append(p); });
      dialog.setAttribute('aria-labelledby', 'legal-title');
      dialog.showModal();
    }));
    $('.dialog-close', dialog).addEventListener('click', () => dialog.close());
    dialog.addEventListener('click', e => { if (e.target === dialog) { const r = dialog.getBoundingClientRect(); if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dialog.close(); } });
    dialog.addEventListener('close', () => opener && opener.focus());
  }
})();
