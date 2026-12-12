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
  const sections = document.querySelectorAll('.wizard section');
  for (const button of document.querySelectorAll('[data-step]')) {
    button.onclick = () => {
      const index = Number(button.dataset.step);
      sections.forEach((section,i) => section.hidden = i !== index);
      document.querySelectorAll('.wizard li').forEach((li,i) => {
        if (i === index) li.setAttribute('aria-current','step');
        else li.removeAttribute('aria-current');
      });
      sections[index].querySelector('h2').focus();
    };
  }
  async function post(url, data) {
    const response = await fetch(url, {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(data)});
    if (!response.ok) throw Error();
    return response.json();
  }
  function bindBot(id) {
    const bot = document.querySelector('#crm-bot');
    if (bot && id) bot.href = bot.href.split('?')[0] + '?start=' + encodeURIComponent(id);
  }
  const form = document.querySelector('form');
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
        const result = await post('/api/orders', {
          name:data.get('name'), contact:data.get('contact'),
          ...(payment ? {kind:'payment',currency,tariffId:plan,offerAccepted:data.has('offer'),privacyAccepted:data.has('privacy'),subscriptionAccepted:data.has('subscription')}
            : {kind:'appeal',note:[data.get('topic'),data.get('note')].filter(Boolean).join('\n')})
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
  if (sync && !preview && currency === 'RUB') {
    let id = params.get('id');
    if (!id) {
      try { id = sessionStorage.getItem('aide-order'); } catch { /* No cached order. */ }
    }
    if (!id) { sync.textContent = t.missing; return; }
    bindBot(id);
    post('/api/orders/' + encodeURIComponent(id) + '/sync').then(({status}) => {
      const paid = status === 'paid';
      const failed = status === 'payment_failed';
      const refunded = status === 'refunded';
      document.querySelector('h1').textContent = paid ? t.paid : refunded ? t.refunded : failed ? t.error : t.success;
      document.querySelector('.symbol').textContent = paid ? '✓' : failed || refunded ? '↻' : '…';
      sync.textContent = paid ? t.paidInfo : refunded ? t.refunded : failed ? t.failed : t.wait;
    }).catch(() => sync.textContent = t.unavailable);
  }
})();
