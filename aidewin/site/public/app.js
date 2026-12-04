(() => {
  'use strict';

  const plans = window.AIDE_PLANS || {
    start: { name: 'Старт', price: '2 500 ₽', summary: 'До 3 ботов · файлы до 20 МБ' },
    full: { name: 'Полный', price: '6 000 ₽', summary: 'До 7 ботов · файлы до 50 МБ' },
    max: { name: 'Максимум', price: '25 000 ₽', summary: 'Без лимита ботов · файлы до 500 МБ' }
  };

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const params = new URLSearchParams(location.search);
  if (plans[params.get('plan')]) sessionStorage.setItem('aide-plan', params.get('plan'));
  let plan = plans[sessionStorage.getItem('aide-plan')] ? sessionStorage.getItem('aide-plan') : 'full';

  function responsibility() {
    const host = window.AIDE_HOST || {};
    return plan === 'max' ? (host.maxHtml || '') : (host.sharedHtml || '');
  }

  function applyPlan() {
    const current = plans[plan];
    $$('[data-cx-plan-name]').forEach((node) => { node.textContent = current.name; });
    $$('[data-cx-plan-price]').forEach((node) => { node.textContent = current.price; });
    $$('[data-cx-plan-summary]').forEach((node) => { node.textContent = current.summary; });
    $$('[data-cx-plan-responsibility]').forEach((node) => { node.innerHTML = responsibility(); });
    const server = $('[data-cx-server]');
    const model = $('[data-cx-model]');
    const host = window.AIDE_HOST || {};
    if (server) server.innerHTML = plan === 'max' ? `Ведём мы · ${host.current || 'NetAngels'} включён в тариф` : `Ваш ${host.retired || ''} ${host.current || 'NetAngels'} из разрешённых`;
    if (model) model.textContent = plan === 'max' ? 'Обслуживаем доступ к модели' : 'Подключаете самостоятельно';
    $$('[data-keep-plan]').forEach((link) => {
      const url = new URL(link.getAttribute('href'), location.href);
      url.searchParams.set('plan', plan);
      const file = url.pathname.split('/').pop();
      link.href = file + url.search + url.hash;
    });
  }

  let lastTrigger = null;
  function openDialog(id, trigger) {
    const dialog = $(id);
    if (!dialog) return;
    lastTrigger = trigger || null;
    if (!dialog.open) dialog.showModal();
  }

  $$('dialog').forEach((dialog) => {
    dialog.addEventListener('close', () => {
      if (lastTrigger && lastTrigger.isConnected) lastTrigger.focus({ preventScroll: true });
    });
  });

  document.addEventListener('click', (event) => {
    const control = event.target.closest('button, a');
    if (!control) return;
    if (control.dataset.plan && plans[control.dataset.plan]) {
      plan = control.dataset.plan;
      sessionStorage.setItem('aide-plan', plan);
      applyPlan();
    }
    if (control.hasAttribute('data-compare')) {
      event.preventDefault();
      openDialog('#cx-comparison', control);
      return;
    }
    if (control.hasAttribute('data-contact-open')) {
      event.preventDefault();
      openDialog('#cx-contact', control);
      return;
    }
    if (control.hasAttribute('data-cx-close')) {
      control.closest('dialog').close();
      return;
    }
    if (control.hasAttribute('data-doc')) {
      event.preventDefault();
      const names = { offer: 'Оферта', privacy: 'Конфиденциальность', refund: 'Возвраты' };
      $('#cx-doc-title').textContent = names[control.dataset.doc] || 'Документы Aide';
      const box = $('#cx-doc-content');
      box.replaceChildren();
      const note = document.createElement('p');
      note.textContent = 'В архиве не было финального текста этого документа. Здесь показан раздел интерфейса; юридический документ нужно добавить перед публикацией.';
      box.append(note);
      if (control.dataset.doc === 'refund') {
        const terms = document.createElement('p');
        terms.textContent = 'Согласованные условия продукта: без пробного периода; возврат только с подтверждённым основанием. «Не понравилось» — не основание.';
        box.append(terms);
      }
      openDialog('#cx-docs', control);
    }
  });

  const cookie = $('#cookie');
  if (cookie && localStorage.getItem('aide-cookie') !== '1') cookie.hidden = false;
  $('#cookie-ok')?.addEventListener('click', () => {
    localStorage.setItem('aide-cookie', '1');
    cookie.hidden = true;
  });

  const contact = $('#cx-contact-form');
  if (contact) {
    contact.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!contact.reportValidity()) return;
      const data = new FormData(contact);
      const status = $('#cx-lead-status');
      status.textContent = 'Создаём заявку…';
      const payload = {
        kind: 'business',
        name: String(data.get('name') || ''),
        contact: String(data.get('contact') || ''),
        note: String(data.get('process') || ''),
        offerAccepted: true,
        privacyAccepted: true
      };
      try {
        const response = await fetch('/api/orders', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.message || 'Заявку не удалось создать.');
        status.textContent = 'Заявка №' + result.requestId + ' создана.';
      } catch (error) {
        status.textContent = error.message || 'Заявку не удалось создать.';
        return;
      }
      const body = 'Здравствуйте! Хочу обсудить Aide для бизнеса.\n\nИмя: ' + data.get('name') + '\nКонтакт: ' + data.get('contact') + '\n\nЗадача:\n' + data.get('process');
      $('#cx-draft-text').textContent = body;
      const support = window.AIDE_SUPPORT || {};
      $('#cx-mail-link').href = support.url || 'https://t.me/aide_assistantbot';
      contact.hidden = true;
      $('#cx-draft-result').hidden = false;
      $('#cx-mail-link').focus();
    });
    $('#cx-draft-edit').addEventListener('click', () => {
      $('#cx-draft-result').hidden = true;
      contact.hidden = false;
      contact.querySelector('input').focus();
    });
  }

  const dayForm = $('#sf-day-form');
  if (dayForm) {
    const timeline = $('#sf-timeline');
    const state = $('#sf-plan-state');
    const message = $('#sf-plan-message');
    const status = $('#sf-status');
    const copyArea = $('#sf-copy-area');
    let currentPlan = '';

    function choice(name) {
      return dayForm.querySelector('input[name="' + name + '"]:checked').value;
    }

    function renderPlan(announce) {
      const early = choice('reminder') === 'early';
      const move = choice('meeting') === 'move';
      const delegate = choice('proposal') === 'delegate';
      const reminder = early ? 795 : 830;
      const meeting = 810;
      const conflict = reminder >= meeting && reminder < meeting + 60;
      const events = [
        { time: reminder, title: 'Напоминание об оплате счёта', text: conflict ? 'Вы будете на встрече. До срока оплаты остаётся 10 минут.' : 'Оплатите самостоятельно до 14:00. Aide не совершает платёж.', alert: conflict },
        { time: meeting, title: 'Встреча · согласованный слот', text: move ? '13:30–14:30. Слот остаётся действующим, пока перенос на 15:00 не подтвердят участники.' : '13:30–14:30. Время встречи остаётся прежним.', alert: false },
        { time: 840, title: 'Срок оплаты счёта', text: 'До этого времени счёт должен быть оплачен вами.', alert: false },
        { time: delegate ? 885 : 960, title: delegate ? 'Проверить черновик предложения' : 'Подготовить предложение самостоятельно', text: delegate ? 'Aide помогает собрать основу из контекста. Проверка и отправка — ваши.' : '16:00–16:45 — ваш рабочий слот. Aide только возвращает задачу в фокус.', alert: false },
        { time: 1020, title: 'Срок готовности предложения', text: 'Финальные условия и отправку подтверждаете вы.', alert: false }
      ];
      if (move) events.push({ time: 900, title: 'Предложение переноса · ожидает согласования', text: 'Предлагаемый слот 15:00–16:00. Это вариант, а не вторая назначенная встреча.', alert: false });
      events.sort((a, b) => a.time - b.time);
      timeline.replaceChildren();
      const lines = ['Aide — демонстрационный план дня'];
      events.forEach((item) => {
        const hh = String(Math.floor(item.time / 60)).padStart(2, '0');
        const mm = String(item.time % 60).padStart(2, '0');
        const clock = hh + ':' + mm;
        const row = document.createElement('li');
        row.className = 'sf-time-row' + (item.alert ? ' sf-alert' : '');
        const time = document.createElement('time');
        time.dateTime = clock;
        time.textContent = clock;
        const node = document.createElement('span');
        node.className = 'sf-node';
        node.setAttribute('aria-hidden', 'true');
        const body = document.createElement('div');
        const title = document.createElement('strong');
        title.textContent = item.title;
        const text = document.createElement('p');
        text.textContent = item.text;
        body.append(title, text);
        row.append(time, node, body);
        timeline.append(row);
        lines.push(clock + ' — ' + item.title + '. ' + item.text);
      });
      const stateText = conflict ? 'Есть пересечение' : (move ? 'Нужно согласование' : 'Без пересечений');
      const explanation = conflict
        ? 'Напоминание в 13:50 попадает на действующую встречу. Выберите 13:15. Предложение переноса не освобождает время, пока его не подтвердят участники.'
        : (move
          ? 'Напоминание в 13:15 не пересекается с действующей встречей. Перенос на 15:00 пока только предложен — сначала согласуйте его с участниками.'
          : 'Напоминание придёт до встречи. Счёт остаётся под вашим контролем, а подготовка предложения имеет своё место в дне.');
      state.textContent = stateText;
      state.classList.toggle('sf-ok', !conflict);
      message.textContent = explanation;
      message.classList.toggle('sf-clear', !conflict);
      currentPlan = lines.join('\n') + '\n\n' + explanation + '\n\nЛокальная демонстрация. Напоминания не созданы, сообщения не отправлены.';
      copyArea.value = currentPlan;
      copyArea.hidden = true;
      if (announce) {
        status.textContent = stateText + '. ' + (move ? 'Перенос встречи требует подтверждения. ' : (conflict ? 'Напоминание попадает на встречу. ' : 'Напоминание до встречи. ')) + (delegate ? 'Черновик предложения — с помощью Aide.' : 'Предложение готовите вы.');
      }
    }

    dayForm.addEventListener('change', () => renderPlan(true));
    dayForm.addEventListener('submit', (event) => event.preventDefault());
    $('#sf-reset').addEventListener('click', () => {
      dayForm.reset();
      renderPlan(false);
      status.textContent = 'Исходный сценарий восстановлен: напоминание в 13:50 попадает на встречу.';
    });
    $('#sf-copy').addEventListener('click', async () => {
      try {
        if (!navigator.clipboard || !navigator.clipboard.writeText) throw new Error('clipboard unavailable');
        await navigator.clipboard.writeText(currentPlan);
        status.textContent = 'План скопирован. Это демонстрационный текст: никаких действий вне страницы не выполнено.';
      } catch (error) {
        copyArea.hidden = false;
        copyArea.focus();
        copyArea.select();
        status.textContent = 'План выделен ниже. Скопируйте его вручную из текстового поля.';
      }
    });
    renderPlan(false);
  }

  const processes = {
    sales: {
      label: 'продаж',
      name: 'Маршрут заявки',
      inTitle: 'Входящее от клиента',
      inText: 'Менеджер получает запрос и передаёт материалы в согласованный контур.',
      aiTitle: 'Ассистент готовит основу',
      aiText: 'Собирает вводные и черновик предложения, отмечает недостающие сведения.',
      humanTitle: 'Человек подтверждает',
      humanText: 'Менеджер проверяет условия и стоимость. Без этого предложение остаётся черновиком.',
      outTitle: 'Следующий шаг не теряется',
      outText: 'Фиксируется обещанный ответ и задача вернуться к клиенту в согласованное время.'
    },
    content: {
      label: 'подготовки контента',
      name: 'Маршрут публикации',
      inTitle: 'Идея, голосовое или материалы',
      inText: 'Автор передаёт тему, исходные факты и требования к будущей публикации.',
      aiTitle: 'Ассистент собирает черновик',
      aiText: 'Готовит структуру и текст с учётом заданных правил, выделяет места для проверки.',
      humanTitle: 'Редактор проверяет и утверждает',
      humanText: 'Факты, формулировки и право на публикацию проверяет человек. Автоматической отправки в этом примере нет.',
      outTitle: 'Материал передаётся дальше',
      outText: 'Утверждённый текст и задача на публикацию переходят к ответственному по согласованной схеме.'
    },
    team: {
      label: 'работы команды',
      name: 'Маршрут договорённости',
      inTitle: 'Итоги обсуждения',
      inText: 'Руководитель передаёт заметки или голосовое после встречи.',
      aiTitle: 'Ассистент выделяет задачи',
      aiText: 'Помогает собрать список действий, предполагаемых ответственных и сроков. Неясное выносит на уточнение.',
      humanTitle: 'Руководитель согласует',
      humanText: 'Проверяет договорённости и уточняет ответственность. Задачи не назначаются людям без заданных правил.',
      outTitle: 'Возвращение к сроку',
      outText: 'Напоминания и контроль следующего шага настраиваются в согласованном контуре.'
    }
  };

  $$('[data-sf-process]').forEach((button) => {
    button.addEventListener('click', () => {
      const data = processes[button.dataset.sfProcess];
      $$('[data-sf-process]').forEach((other) => other.setAttribute('aria-pressed', String(other === button)));
      $('#sf-process-name').textContent = data.name;
      $('#sf-process-in-title').textContent = data.inTitle;
      $('#sf-process-in').textContent = data.inText;
      $('#sf-process-ai-title').textContent = data.aiTitle;
      $('#sf-process-ai').textContent = data.aiText;
      $('#sf-process-human-title').textContent = data.humanTitle;
      $('#sf-process-human').textContent = data.humanText;
      $('#sf-process-out-title').textContent = data.outTitle;
      $('#sf-process-out').textContent = data.outText;
      $('#sf-biz-status').textContent = 'Открыт пример ' + data.label + '. На третьей станции решение подтверждает человек.';
    });
  });

  const panels = $$('[data-cx-step]');
  if (panels.length) {
    let step = 0;
    let token = false;
    const status = $('[data-cx-step-status]');
    function showStep(next, focus) {
      step = Math.max(0, Math.min(3, next));
      panels.forEach((panel) => { panel.hidden = Number(panel.dataset.cxStep) !== step; });
      $$('[data-cx-step-nav]').forEach((item) => {
        const index = Number(item.dataset.cxStepNav);
        item.dataset.done = String(index < step);
        if (index === step) item.setAttribute('aria-current', 'step');
        else item.removeAttribute('aria-current');
      });
      status.textContent = 'Шаг ' + (step + 1) + ' из 4';
      if (focus) $('[data-cx-step="' + step + '"] h2').focus({ preventScroll: true });
    }
    document.addEventListener('click', (event) => {
      const control = event.target.closest('button');
      if (!control) return;
      if (control.hasAttribute('data-cx-next')) showStep(step + 1, true);
      if (control.hasAttribute('data-cx-prev')) showStep(step - 1, true);
      if (control.hasAttribute('data-cx-restart')) {
        token = false;
        $('[data-cx-token]').textContent = 'Демо-значение пока не подставлено';
        $('[data-cx-token-next]').disabled = true;
        showStep(0, true);
      }
      if (control.hasAttribute('data-cx-fill-token')) {
        token = true;
        $('[data-cx-token]').textContent = 'DEMO_BOT:TOKEN_FOR_PREVIEW_ONLY';
        $('[data-cx-token-next]').disabled = false;
        status.textContent = 'Демо-бот выбран. Можно продолжить.';
      }
      if (control.hasAttribute('data-cx-token-next') && token) showStep(2, true);
    });
    showStep(0, false);
  }

  const refundForm = $('#refund-form');
  if (refundForm) {
    refundForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!refundForm.reportValidity()) return;
      const data = new FormData(refundForm);
      const status = $('#refund-status');
      const button = refundForm.querySelector('button');
      button.disabled = true;
      status.textContent = 'Отправляем обращение…';
      try {
        const response = await fetch('/api/orders', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            kind: 'appeal',
            name: String(data.get('name') || ''),
            contact: String(data.get('contact') || ''),
            note: [data.get('topic'), data.get('note')].filter(Boolean).join('\n')
          })
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.message || 'Обращение не удалось отправить.');
        status.textContent = 'Обращение №' + result.requestId + ' создано. Ответим на указанный контакт.';
        refundForm.reset();
      } catch (error) {
        status.textContent = error.message || 'Обращение не удалось отправить.';
      }
      button.disabled = false;
    });
  }

  const payForm = $('#pay-form');
  if (payForm) {
    payForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!payForm.reportValidity()) return;
      const data = new FormData(payForm);
      const status = $('#pay-status');
      const button = payForm.querySelector('button');
      button.disabled = true;
      status.textContent = 'Создаём заявку…';
      try {
        const response = await fetch('/api/orders', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            kind: 'payment',
            tariffId: plan,
            name: String(data.get('name') || ''),
            contact: String(data.get('contact') || ''),
            offerAccepted: data.get('offer') === 'on',
            privacyAccepted: data.get('privacy') === 'on',
            subscriptionAccepted: data.get('subscription') === 'on'
          })
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.message || 'Заявку не удалось создать.');
        sessionStorage.setItem('aide-order', result.installationId);
        const botLink = document.getElementById('crm-bot');
        if (botLink && result.installationId) botLink.href = 'https://t.me/aide_assistantbot?start=' + encodeURIComponent(result.installationId);
        if (result.paymentUrl) {
          location.href = result.paymentUrl;
          return;
        }
        status.textContent = 'Заявка №' + result.requestId + ' создана. Ссылка банка сейчас недоступна, статус: ' + result.status + '.';
      } catch (error) {
        status.textContent = error.message || 'Заявку не удалось создать.';
      }
      button.disabled = false;
    });
  }

  const syncBox = $('#pay-sync');
  if (syncBox) {
    const orderId = new URLSearchParams(location.search).get('id') || sessionStorage.getItem('aide-order') || '';
    const botLink = document.getElementById('crm-bot');
    if (botLink && orderId) botLink.href = 'https://t.me/aide_assistantbot?start=' + encodeURIComponent(orderId);
    const retry = $('#pay-retry');
    if (retry && orderId) retry.href = '/checkout?plan=' + plan;
    if (!orderId) {
      syncBox.textContent = 'Нет номера заявки. Вернитесь к тарифу и создайте заявку заново.';
    } else {
      fetch('/api/orders/' + encodeURIComponent(orderId) + '/sync', { method: 'POST' })
        .then((response) => response.json().then((body) => ({ ok: response.ok, body })))
        .then(({ ok, body }) => {
          if (!ok) throw new Error(body.message || 'Статус не получен.');
          if (body.status === 'paid') {
            syncBox.textContent = 'Оплата подтверждена. Статус заявки изменён, автоматическая установка поставлена в очередь.';
            const title = document.querySelector('h1');
            if (title && location.pathname === '/success') title.innerHTML = 'Оплата прошла.<br>Знакомимся с Aide.';
          } else if (body.status === 'payment_failed' || body.status === 'refunded') {
            syncBox.textContent = 'Банк не подтвердил оплату. Заявка остаётся в CRM, установка не запускается.';
          } else {
            syncBox.textContent = 'Заявка ждёт оплату. Когда банк подтвердит платёж, статус сменится и установка запустится.';
          }
        })
        .catch((error) => {
          syncBox.textContent = error.message || 'Статус не получен.';
        });
    }
  }

  applyPlan();
})();
