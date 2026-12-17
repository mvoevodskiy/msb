(() => {
  const {t, page, locale, currency, plan, preview} = JSON.parse(document.querySelector('#flow').textContent);
  const details = document.querySelector('.ticket details');
  if (details && matchMedia('(max-width:850px)').matches) details.open = false;
  const cookie = document.querySelector('#cookie');
  cookie.querySelector('button').onclick = () => {
    cookie.hidden = true;
    try { localStorage.setItem('aide-cookie','1'); } catch { /* Dismissed for this page. */ }
  };
  try { cookie.hidden = localStorage.getItem('aide-cookie') === '1'; } catch { cookie.hidden = false; }
  const menu = document.querySelector('.language-picker');
  function close(event) { if (!menu.contains(event.target)) menu.open = false; }
  document.addEventListener('pointerdown', close);
  document.addEventListener('focusin', close);
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && menu.open) {
      menu.open = false;
      menu.querySelector('summary').focus();
    }
  });
  const params = new URLSearchParams(location.search);
  const sync = document.querySelector('#pay-sync');
  if (sync && !preview && !params.has('plan')) {
    let saved;
    try { saved = JSON.parse(sessionStorage.getItem('aide-checkout')); } catch { /* Use the bank return URL. */ }
    if (saved?.plan && saved.lang && saved.currency && (!params.has('id') || saved.id === params.get('id'))) {
      for (const key of ['plan','lang','currency']) if (!params.has(key)) params.set(key,saved[key]);
      location.replace(location.pathname + '?' + params);
      return;
    }
  }
  const setupDialog = document.querySelector('#setup-dialog');
  const setupSections = setupDialog ? [...setupDialog.querySelectorAll('.setup-panel')] : [];
  function showSetupStep(index) {
    setupSections.forEach((section,i) => { section.hidden = i !== index; });
    setupDialog.querySelectorAll('.setup-steps li').forEach((li,i) => {
      if (i === index) li.setAttribute('aria-current','step');
      else li.removeAttribute('aria-current');
    });
    setupSections[index]?.querySelector('h3')?.focus();
  }
  function openSetup() {
    if (!setupDialog || setupDialog.open) return;
    showSetupStep(0);
    setupDialog.showModal();
  }
  for (const button of document.querySelectorAll('[data-setup-open]')) button.onclick = openSetup;
  for (const button of document.querySelectorAll('[data-setup-step]')) {
    button.onclick = () => showSetupStep(Number(button.dataset.setupStep));
  }
  if (setupDialog) setupDialog.addEventListener('click', event => {
    if (event.target === setupDialog) setupDialog.close();
  });
  async function post(url, data) {
    const response = await fetch(url, {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(data)});
    if (!response.ok) throw Error();
    return response.json();
  }
  function bindBot(id) {
    const bot = document.querySelector('#crm-bot');
    if (bot && id) bot.href = bot.href.split('?')[0] + '?start=' + encodeURIComponent(id);
  }
  const businessForm = document.querySelector('#business-form');
  if (businessForm) {
    const submit = businessForm.querySelector('button[type=submit]');
    businessForm.onsubmit = async e => {
      e.preventDefault();
      if (preview || !submit || submit.disabled) return;
      const output = businessForm.querySelector('[role=status]');
      const data = new FormData(businessForm);
      submit.disabled = true;
      output.textContent = '…';
      try {
        const result = await post('/api/orders', {
          kind:'business', name:String(data.get('name') || '').trim(), contact:String(data.get('contact') || '').trim(),
          note:String(data.get('note') || '').trim(), offerAccepted:data.has('offer'), privacyAccepted:data.has('privacy'),
        });
        businessForm.reset();
        output.textContent = (t.businessSent || t.sent).replace('{id}', result.requestId);
      } catch { output.textContent = t.unavailable; }
      submit.disabled = false;
    };
    if (submit && !preview) submit.disabled = false;
  }
  const form = document.querySelector('#pay-form') || document.querySelector('#refund-form');
  if (form) {
    const submit = form.querySelector('button[type=submit]');
    form.onsubmit = async e => {
      e.preventDefault();
      if (preview || !submit || submit.disabled) return;
      const output = form.querySelector('[role=status]');
      const data = new FormData(form);
      const payment = page === 'checkout';
      submit.disabled = true;
      output.textContent = '…';
      try {
        const email = String(data.get('email') || '').trim();
        const telegram = String(data.get('telegram') || '').trim();
        const result = await post('/api/orders', {
          name:data.get('name'),
          ...(payment ? {kind:'payment',email,contact:email,telegram,currency,tariffId:plan,offerAccepted:data.has('offer'),privacyAccepted:data.has('privacy'),subscriptionAccepted:data.has('subscription')}
            : {kind:'appeal',email,contact:email,note:[data.get('topic'),data.get('note')].filter(Boolean).join('\n')})
        });
        if (payment) {
          try {
            sessionStorage.setItem('aide-checkout',JSON.stringify({plan,lang:locale,currency,id:result.installationId}));
            sessionStorage.setItem('aide-order',result.installationId);
          } catch { /* The CRM order exists. Its payment URL is sufficient to continue. */ }
          bindBot(result.installationId);
          if (result.paymentUrl) { location.assign(result.paymentUrl); return; }
        } else form.reset();
        output.textContent = (payment ? t.created : t.sent).replace('{id}',result.requestId);
      } catch { output.textContent = t.unavailable; }
      submit.disabled = false;
    };
    if (submit && !preview) submit.disabled = false;
  }
  const beginSetup = document.querySelector('#start-setup');
  if (beginSetup && !preview && currency !== 'RUB') beginSetup.hidden = false;
  if (sync && !preview && currency === 'RUB') {
    let id = params.get('id');
    if (!id) {
      try { id = sessionStorage.getItem('aide-order'); } catch { /* No cached order. */ }
    }
    const start = document.querySelector('#start-setup');
    if (start && id) {
      const link = new URL(start.getAttribute('href'), location.origin);
      link.searchParams.set('id', id);
      start.href = link.pathname + '?' + link.searchParams;
    }
    if (!id) { sync.textContent = t.missing; return; }
    try { sessionStorage.setItem('aide-order', id); } catch { /* The address keeps the order number. */ }
    bindBot(id);
    const hostForm = document.querySelector('#host-token');
    const readyBox = document.querySelector('#bot-ready');
    let polls = 0;
    let timer = 0;
    let botAccepted = '';
    const later = () => {
      if (polls >= 120 || typeof setTimeout !== 'function') return;
      polls += 1;
      clearTimeout(timer);
      timer = setTimeout(refresh, 15000);
    };
    const refresh = () => post('/api/orders/' + encodeURIComponent(id) + '/sync').then((result) => {
      const status = result.status;
      // Возврат из банка в другом браузере: тариф берём из заказа, а не из запасного full.
      if (!params.has('plan') && /^(start|full|max)$/.test(result.tariffId || '') && result.tariffId !== plan) {
        params.set('plan', result.tariffId);
        params.set('id', id);
        location.replace(location.pathname + '?' + params);
        return;
      }
      // Ссылка-приглашение: оплата уже учтена вне сайта, сначала анкета, потом обычные шаги настройки.
      const contactForm = document.querySelector('#invite-contact');
      if (status === 'awaiting_contact' || status === 'invite_expired') {
        if (contactForm) contactForm.hidden = status !== 'awaiting_contact';
        sync.textContent = status === 'awaiting_contact' ? '' : t.inviteExpired;
        if (contactForm && status === 'awaiting_contact' && !contactForm.onsubmit) contactForm.onsubmit = async event => {
          event.preventDefault();
          const output = contactForm.querySelector('#invite-status');
          const data = new FormData(contactForm);
          if (output) output.textContent = '…';
          try {
            await post('/api/orders/' + encodeURIComponent(id) + '/contact', {
              name: data.get('name'), email: String(data.get('email') || '').trim(), telegram: String(data.get('telegram') || '').trim(),
              offerAccepted: data.has('offer'), privacyAccepted: data.has('privacy'),
            });
            contactForm.hidden = true;
            sync.textContent = t.wait;
            refresh();
          } catch { if (output) output.textContent = t.unavailable; }
        };
        return;
      }
      if (contactForm) contactForm.hidden = true;
      const ready = status === 'ready';
      const broken = status === 'failed';
      const botLink = [result.startLink, result.botLink].find((value) => /^https:\/\/t\.me\/[A-Za-z0-9_]{5,64}(\?start=[A-Za-z0-9_-]{16,64})?$/.test(value || '')) || '';
      const showReady = () => {
        if (!readyBox) return;
        readyBox.hidden = !(ready && botLink);
        const open = readyBox.querySelector('#bot-start');
        if (open && botLink) open.href = botLink;
      };
      if (ready || broken) {
        showReady();
        const text = ready ? (result.startLink ? t.readyInfo : t.readyOwned) : t.setupFailed;
        if (page === 'success') {
          document.querySelector('h1').textContent = ready ? t.readyTitle : t.error;
          document.querySelector('.symbol').textContent = ready ? '✓' : '↻';
          const begin = document.querySelector('#start-setup');
          if (begin && ready) begin.hidden = true;
          else if (begin && broken) begin.hidden = false;
        }
        for (const node of document.querySelectorAll('#host-token, #ssh-offer, #bot-token')) node.hidden = true;
        sync.textContent = text;
        return;
      }
      const again = ['paid', 'creating', 'awaiting_admin', 'no_server', 'no_model'].includes(status) && !(result.missing || []).length;
      // Бот только что принят, а статус ещё не сменился: продолжаем опрос без перезагрузки.
      if (again || botAccepted) later();
      const missing = result.missing || [];
      const needServer = missing.includes('server') || status === 'awaiting_server' || status === 'awaiting_host_token' || status === 'hoster_error';
      const needBot = missing.includes('bot') || status === 'awaiting_bot_token' || status === 'no_bot';
      const held = status === 'paid' || needServer || needBot || status === 'creating' || status === 'awaiting_admin'
        || status === 'no_server' || status === 'no_model';
      const failed = status === 'payment_failed';
      const refunded = status === 'refunded';
      const note = {
        awaiting_server: t.hostWait, awaiting_host_token: t.hostWait, awaiting_bot_token: t.botWait,
        awaiting_admin: t.botWait, no_server: t.noServer, no_model: t.noModel, no_bot: t.noBot, hoster_error: t.hostBad,
        creating: t.installing,
      };
      if (result.blocker === 'ssh_probe_failed') note[status] = t.sshProbe;
      if (page === 'success') {
        document.querySelector('h1').textContent = held ? t.paid : refunded ? t.refunded : failed ? t.error : t.success;
        document.querySelector('.symbol').textContent = held ? '✓' : failed || refunded ? '↻' : '…';
        sync.textContent = held ? t.paidInfo : refunded ? t.refunded : failed ? t.failed : t.wait;
        // «Начать настройку» показываем только после подтверждения оплаты.
        const begin = document.querySelector('#start-setup');
        if (begin) begin.hidden = !held;
        return;
      }
      sync.textContent = held ? (note[status] || t.paidInfo) : refunded ? t.refunded : failed ? t.failed : t.wait;
      if (hostForm) {
        hostForm.hidden = !needServer;
        hostForm.onsubmit = async event => {
          event.preventDefault();
          const output = hostForm.querySelector('#host-token-status');
          const token = new FormData(hostForm).get('token');
          if (output) output.textContent = '…';
          try {
            const saved = await post('/api/orders/' + encodeURIComponent(id) + '/host-token', {token});
            if (saved.status === 'hoster_error') {
              if (output) output.textContent = t.hostBad;
              return;
            }
            hostForm.hidden = true;
            sync.textContent = t.hostQueued;
          } catch { if (output) output.textContent = t.unavailable; }
        };
      }
      const ssh = document.querySelector('#ssh-offer');
      if (ssh) {
        ssh.hidden = !needServer;
        const ipForm = ssh.querySelector('#ssh-host');
        if (ipForm && !ipForm.onsubmit) ipForm.onsubmit = async event => {
          event.preventDefault();
          const output = ssh.querySelector('#ssh-status');
          if (output) output.textContent = '…';
          try {
            await post('/api/orders/' + encodeURIComponent(id) + '/host-address', { host: new FormData(ipForm).get('host') });
            ssh.hidden = true;
            if (hostForm) hostForm.hidden = true;
            sync.textContent = t.hostQueued;
          } catch { if (output) output.textContent = t.unavailable; }
        };
        if (needServer) post('/api/orders/' + encodeURIComponent(id) + '/host-offer').then(offer => {
          const key = ssh.querySelector('#ssh-key');
          const command = ssh.querySelector('#ssh-command');
          if (key) key.textContent = offer.publicKey || '';
          if (command) command.textContent = offer.command || '';
        }).catch(() => {});
      }
      const botForm = document.querySelector('#bot-token');
      if (botForm) {
        // После принятого токена или «Оставьте бота нам» форма больше не показывается, пока идёт установка.
        botForm.hidden = botAccepted ? true : !needBot;
        const skip = botForm.querySelector('#bot-skip');
        if (skip) skip.hidden = (result.tariffId || plan) !== 'max';
        const lock = (on) => { for (const node of botForm.querySelectorAll('input, button')) node.disabled = on; };
        const accepted = (message) => {
          botAccepted = message;
          botForm.hidden = true;
          lock(true);
          sync.textContent = message;
          polls = 0;
          refresh();
        };
        botForm.onsubmit = async event => {
          event.preventDefault();
          if (botAccepted) return;
          const output = botForm.querySelector('#bot-status');
          if (output) output.textContent = '…';
          lock(true);
          try {
            await post('/api/orders/' + encodeURIComponent(id) + '/bot-token', { token: new FormData(botForm).get('token') });
            accepted(t.botQueued);
          } catch { lock(false); if (output) output.textContent = t.unavailable; }
        };
        if (skip) skip.onclick = async () => {
          if (botAccepted) return;
          const output = botForm.querySelector('#bot-status');
          if (output) output.textContent = '…';
          lock(true);
          try {
            const saved = await post('/api/orders/' + encodeURIComponent(id) + '/bot-token', { skip: true });
            if (saved.status === 'no_bot') {
              lock(false);
              if (output) output.textContent = t.noBot;
              return;
            }
            accepted(t.botSkipQueued || t.botQueued);
          } catch { lock(false); if (output) output.textContent = t.unavailable; }
        };
      }
      if (botAccepted && needBot) sync.textContent = botAccepted;
    }).catch(() => sync.textContent = t.unavailable);
    refresh();
  }
})();
