// HTTP-проверка служб, которые живут не как systemd на этом сервере
// (сайт infosecurity на другой машине, внешний URL и т. п.).

export interface HttpCheckOpts {
  url: string;
  expectStatus: number;
  timeoutMs: number;
  fetchFn?: typeof fetch;
}

export interface HttpHealth {
  loaded: boolean;
  state: string;
  since: string | null;
  restarts: number;
  memMb: number | null;
  cpuCores: number | null;
  /** Кратко для отладки/sourceErrors; в снимок не кладём. */
  detail: string;
}

/**
 * GET по URL: совпал ожидаемый статус → active, иначе failed.
 * Сеть/таймаут → failed (loaded=true: проверку выполнить удалось осознать как провал).
 */
export async function httpHealth(opts: HttpCheckOpts): Promise<HttpHealth> {
  const fetchFn = opts.fetchFn ?? fetch;
  const empty = { since: null as string | null, restarts: 0, memMb: null as number | null, cpuCores: null as number | null };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs);
  try {
    const res = await fetchFn(opts.url, {
      method: 'GET',
      redirect: 'manual',
      signal: ctrl.signal,
      headers: { Accept: '*/*', 'User-Agent': 'pult-collector/1' },
    });
    if (res.status === opts.expectStatus) {
      return { loaded: true, state: 'active', detail: `HTTP ${res.status}`, ...empty };
    }
    return { loaded: true, state: 'failed', detail: `HTTP ${res.status}, ждали ${opts.expectStatus}`, ...empty };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const short = /abort|TimeoutError/i.test(msg) ? `нет ответа за ${opts.timeoutMs} мс` : msg.slice(0, 160);
    return { loaded: true, state: 'failed', detail: short, ...empty };
  } finally {
    clearTimeout(timer);
  }
}
