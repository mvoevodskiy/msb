/** Таблицы установок Портала. Не хранят номер карты и токен бота.
 * Вызывает register этого расширения. В обычную установку CRM не входит.
 * Проверка: tests/portal-desk.test.mjs. */
export function migratePortal(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS portal_customers (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS portal_installations (
    id TEXT PRIMARY KEY,
    customer_id INTEGER NOT NULL REFERENCES portal_customers(id),
    tariff_id TEXT NOT NULL DEFAULT '',
    period_end TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    blocker TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS portal_journal (
    id INTEGER PRIMARY KEY,
    installation_id TEXT,
    job_type TEXT NOT NULL,
    job_id TEXT NOT NULL DEFAULT '',
    actor TEXT NOT NULL,
    card_payment INTEGER NOT NULL DEFAULT 0 CHECK(card_payment IN (0,1)),
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS portal_payment_requests (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    body TEXT NOT NULL,
    actor TEXT NOT NULL,
    created_at TEXT NOT NULL
  );`);
  // Ссылки-приглашения для оплаты вне сайта. Токен хранится только хешем (sha256), в открытом виде его видит один создатель.
  db.exec(`CREATE TABLE IF NOT EXISTS portal_invites (
    id INTEGER PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    installation_id TEXT NOT NULL,
    tariff_id TEXT NOT NULL,
    reserve_ref TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    form_until TEXT,
    completed_at TEXT,
    revoked_at TEXT
  );`);
  const columns = db.prepare('PRAGMA table_info(portal_installations)').all();
  if (!columns.some((column) => column.name === 'blocker')) {
    db.exec("ALTER TABLE portal_installations ADD COLUMN blocker TEXT NOT NULL DEFAULT ''");
  }
  if (!columns.some((column) => column.name === 'reserve_ref')) {
    // Код брони сервера из ссылки с сайта (r-…): едет в Портал при оплате и при подтверждении внешней оплаты.
    db.exec("ALTER TABLE portal_installations ADD COLUMN reserve_ref TEXT NOT NULL DEFAULT ''");
  }
  const customers = db.prepare('PRAGMA table_info(portal_customers)').all();
  if (!customers.some((column) => column.name === 'email')) {
    db.exec("ALTER TABLE portal_customers ADD COLUMN email TEXT NOT NULL DEFAULT ''");
  }
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS portal_customers_email ON portal_customers(email) WHERE email <> ''");
  // Карточка клиента и архив (docs/crm-clients-installations-scenarios.md, 7.1). Только добавление колонок, без удаления.
  addColumns(db, 'portal_customers', {
    telegram: "TEXT NOT NULL DEFAULT ''",
    phone: "TEXT NOT NULL DEFAULT ''",
    note: "TEXT NOT NULL DEFAULT ''",
    is_test: 'INTEGER NOT NULL DEFAULT 0',
    archived_at: 'TEXT',
    archived_by: 'TEXT',
    archive_reason: "TEXT NOT NULL DEFAULT ''",
    merged_into: 'INTEGER',
  });
  addColumns(db, 'portal_installations', {
    archived_at: 'TEXT',
    archived_by: 'TEXT',
    archive_reason: "TEXT NOT NULL DEFAULT ''",
    closed_reason: "TEXT NOT NULL DEFAULT ''",
  });
  addColumns(db, 'portal_journal', {
    customer_id: 'INTEGER',
    detail: "TEXT NOT NULL DEFAULT ''",
  });
  db.exec(`CREATE TABLE IF NOT EXISTS portal_notes (
    id INTEGER PRIMARY KEY,
    customer_id INTEGER,
    installation_id TEXT,
    body TEXT NOT NULL,
    author TEXT NOT NULL,
    created_at TEXT NOT NULL,
    deleted_at TEXT
  );
  CREATE INDEX IF NOT EXISTS portal_journal_installation ON portal_journal(installation_id, id);
  CREATE INDEX IF NOT EXISTS portal_journal_customer ON portal_journal(customer_id, id);
  CREATE INDEX IF NOT EXISTS portal_installations_customer ON portal_installations(customer_id);
  CREATE INDEX IF NOT EXISTS portal_notes_customer ON portal_notes(customer_id, id);
  CREATE INDEX IF NOT EXISTS portal_notes_installation ON portal_notes(installation_id, id);`);
  // Старые записи журнала получают клиента по установке (один раз, только пустые).
  db.exec(`UPDATE portal_journal SET customer_id=(SELECT customer_id FROM portal_installations i WHERE i.id=portal_journal.installation_id)
    WHERE customer_id IS NULL AND installation_id IS NOT NULL`);
}

function addColumns(db, table, wanted) {
  const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name));
  for (const [name, type] of Object.entries(wanted)) {
    if (!have.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
}
