# JAR1 · пилот тем в личных чатах Telegram

База выпуска `805e9a052e88ec98afa021e78a938e9e96652286` обслуживает оба экземпляра, `default` и `mistrjarvis`. Три закреплённых входа подтверждают её состояние. Это `manifest.json` предыдущего stage, его успешный `proof.json` и `after-inventory.json`, снятый после установки. Инвентарь содержит 345 файлов бота. В предыдущем манифесте также закреплены `bot-ctl.sh`, 11 файлов engine и шесть системных файлов поддержки.

## Сборка

В локальном Git checkout задай полный `candidate_sha` и пути. `local_stage` и `archive` должны быть новыми. Выходной архив воспроизводится при повторной сборке из того же коммита. Код, регрессии и операторские инструменты берутся из этого коммита. Сборщик проверяет закрытый перечень разрешённых путей относительно установленной базы.

```sh
python3 -I -B tools/release/jar1-parity-2026-11-28/build.py \
  --repo "$PWD" --commit "$candidate_sha" --stage "$local_stage" --archive "$archive" \
  --prior-manifest "$prior_stage/manifest.json" --prior-proof "$prior_proof" \
  --prior-inventory "$prior_inventory"
```

Сохрани выданные `archive_sha256` и `manifest_sha256` у оператора. Для изолированной проверки положи архив на JAR1. В root shell привяжи `archive`, `archive_sha` и `manifest_sha` к проверенной сборке. `stage` должен находиться непосредственно под `/var/tmp`. Для нового запуска используй свободное имя. Весь stage принадлежит root. При ошибке прекрати эту последовательность.

```sh
set -eu
umask 022
printf '%s  %s\n' "$archive_sha" "$archive" | sha256sum --check --status
mkdir -m 0755 "$stage"
tar -xzf "$archive" --strip-components=1 --no-same-permissions --no-same-owner -C "$stage"
printf '%s  %s\n' "$manifest_sha" "$stage/manifest.json" | sha256sum --check --status
mkdir -m 0755 "$stage/source"
tar -xzf "$stage/source.tar.gz" --no-same-permissions --no-same-owner -C "$stage/source"
ln -s /home/client/.msb/bot/node_modules "$stage/source/.msb/bot/node_modules"
ln -s /home/client/.msb/bot/node_modules "$stage/source/overlay/bot/node_modules"
python3 -I -B "$stage/launcher.py" --stage "$stage" --manifest-sha "$manifest_sha"
```

Обе рабочие службы продолжают принимать сообщения, пока launcher проверяет пакет. Он скрывает пользовательский HOME и отключает внешнюю сеть в изоляции. Полный core получает до 900 секунд. Затем выполняются overlay, reference, проверка нативного Codex CLI 0.166.0 и release-тесты. У core сохраняется прежний согласованный перечень исключений. `proof.json` публикуется только после успешного прогона. Сохрани выданный `proof_sha256` в `proof_sha`.

## Одна остановка и проверка

В том же root shell задай новый абсолютный `backup` непосредственно под `/var/lib/msb-ops/releases`. Сначала выполни план. Проверь у обоих ботов отсутствие активного ответа и входящей очереди. Пульт и посторонние службы продолжают работать.

```sh
operator() {
  python3 -I -B "$stage/deploy.py" --stage "$stage" --manifest-sha "$manifest_sha" \
    --report-sha "$proof_sha" --backup "$backup" "$@"
}
operator --enable-topics
operator --apply --enable-topics --queue-confirmed
operator --status
```

При `--enable-topics` оператор во время этой остановки добавляет `privateTopicPilot: true` лишь в два профиля. Без этой опции `--apply` устанавливает только код. Перед остановкой оператор записывает точные копии обоих `state.json` в каталог `profiles` приватной root-копии. Он сверяет SHA-256, владельца, права и inode файлов настроек, env и нативной авторизации до и после смены флагов. В момент изменения профиля применяется атомарный обмен с проверкой исходного inode и хеша. Остальные байты JSON сохраняются. Учётные данные и сообщения отсутствуют в stdout.

Сначала обе службы получают startup guards. После подтверждённой остановки и повторной проверки кода и профилей оператор публикует код, применяет флаги и возвращает обе службы к их прежним polling-аккаунтам. `--status` сверяет установленный код, нативный runtime, флаги и идентичности обоих polling-процессов. В ответе `auth_env_match_snapshot` показывает совпадение защищённых файлов с первоначальным снимком. Для каждого бота также видны совпадение основной сессии и провайдера, наличие `privateTopics` и текущее состояние пилота. После явного переключения основной сессии её сравнение с исходной закономерно даст `false`. Интерактивный мастер и создание тем запускаются действием владельца в Telegram. Сохрани исходное состояние внешних настроек Telegram отдельно перед их ручным изменением.

## Откат на 805e9a0

Владельцу следует закончить текущие ответы в обоих ботах и проверить очереди. С прежними `stage`, `backup`, `manifest_sha` и `proof_sha` выполни в том же root shell следующие команды.

```sh
operator --rollback --queue-confirmed
operator --status
```

Ожидаемый `source_commit` после отката — `805e9a052e88ec98afa021e78a938e9e96652286`, `release` — `restored`, `polling` содержит оба экземпляра. Оператор возвращает исходные inode кода и исходное значение `privateTopicPilot` каждого профиля. Все остальные поля сохраняют актуальные значения, в том числе `privateTopics`, корневая основная сессия и её история. Снимок `state.json` в backup служит для сверки и аварийного разбора. Подмена текущего профиля этим снимком потеряла бы изменения после запуска пилота.

В Telegram сверь ранее записанные внешние настройки и верни изменённые параметры там, где операция сохраняет темы и переписку. Если интерфейс требует удаления истории, сохрани текущие данные и передай решение владельцу. Кодовый оператор не вызывает Telegram API. После неполного отката повтори `--rollback --queue-confirmed` с тем же backup. При обнаружении независимого изменения кода или неподтверждённой целостности профилей подробности остаются в защищённом backup для восстановления.
