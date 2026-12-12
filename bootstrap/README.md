# Bootstrap ядра MSB

Ставит **оркестратор** на новый Linux-сервер (systemd, passwordless sudo).

Ставится ядро целиком, включая CLI-провайдеры, вход — `index.js`.
Флаг `--with-ext` оставлен для старых команд и отдельно ничего не подключает.

При обновлении прежнего CLI overlay из снимка со встроенными провайдерами bootstrap сверяет активный `60-ext-entry.conf` с прежним шаблоном и путём запуска ядра. Совпавший файл получает в том же каталоге имя `60-ext-entry.conf.disabled-…`; следующие запуски службы идут через `bot/index.js`. При собственной настройке входа сверь `ExecStart` в выводе `systemctl cat msb-bot@default.service`.

Продуктовые проекты владельца и их секреты **не** ставятся.

## Быстрый старт

На целевом сервере (Ubuntu/Debian, root):

```bash
# 1. Скопировать этот репо на сервер, например в /opt/msb-src
# 2. Заполнить секреты ядра
cp /opt/msb-src/bootstrap/env/msb.env.example /root/msb.env
cp /opt/msb-src/bootstrap/env/bot.env.example /root/bot-default.env
$EDITOR /root/msb.env /root/bot-default.env

# 3. Установка ядра
sudo /opt/msb-src/bootstrap/install.sh \
  --source /opt/msb-src \
  --env-file /root/msb.env \
  --bot-env-file /root/bot-default.env \
  --bots default

# 4. Проверка
sudo /opt/msb-src/bootstrap/verify.sh
```

`--with-ext` можно передать: провайдеры уже в копируемом ядре, отдельный слой не ставится.

Сухой прогон:

```bash
sudo ./bootstrap/install.sh --dry-run
```

## Что ставится

См. [MANIFEST.txt](MANIFEST.txt). Кратко: `.msb` вместе с провайдерами в `bot/src` + `workspace-seed/` +
systemd ядра + `msb-engine` + узкий sudoers + bind workspace→`bots/<id>/cwd` + `npm ci` + Claude Code CLI.
Закрытый Jarvis OS и бандл ядра не ставятся; на живом боксе — `migrate-from-jarvis.sh`.

Обновления не затирают пользовательские файлы — [UPDATE-POLICY.md](UPDATE-POLICY.md).

Bind-записи общего workspace управляются [msb-fstab.py](../usr-local-lib/msb-fstab.py)
из установщика и обеих копий `bot-ctl.sh`. Распознаются прежний `bind,nofail`
и текущий вариант с коротким timeout; старые опции не переписываются автоматически.
Одинаковая запись повторно не добавляется, при удалении выбираются только известные
записи нужной пары source/target. Неизвестная запись с тем же target останавливает
операцию до mount, остановки бота или расходования токена. Обновление сохраняет
права, владельца и поддерживаемые xattr/ACL; ошибки записи не заменяют исходный
файл. Встроенная блокировка согласует процессы этого помощника; внешние редакторы,
не использующие её, не образуют общей атомарной транзакции. Проверки на временных
файлах: [test_fstab_compat.py](tests/test_fstab_compat.py).

## Секреты

Обязательные для «отвечает в Telegram»: `BOT_TOKEN` (per-bot), `ADMIN_ID`, `CLAUDE_CODE_OAUTH_TOKEN`.  
Для sync/puller: `SYNC_URL`, `SYNC_KEY`.  
Тулзы: `PROXYAPI_KEY`, `DEEPGRAM_API_KEY`, …

Установка **откажется**, если в env-файлах есть продуктовые префиксы (`PULT_*`, `SOCPUB_*`, …).
Код Пульта (`.msb/pult/`) ставится всегда; службы и `PULT_*` — только после включения в `/settings`.

## Не входит

- OpenClaw (`msb-oc-install`, `/home/openclaw`)
- VPS-backup на R2 (`msb-backup`)
- Любые `*-deploy` / `*-data` / `*-secrets` продуктов
