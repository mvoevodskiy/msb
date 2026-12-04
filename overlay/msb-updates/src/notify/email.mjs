// Почтовый транспорт. Без SMTP письма нет и оно не подменяется успехом.
// Проверка: tests/notify.test.mjs.

export function createEmailTransport({ smtpUrl = '', sendImpl = null }) {
  return {
    name: 'email',
    async send(event) {
      if (!smtpUrl || !sendImpl) return { status: 'unconfigured' };
      if (!event.email) return { status: 'skipped' };
      await sendImpl({ to: event.email, text: event.text || '' });
      return { status: 'sent' };
    },
  };
}
