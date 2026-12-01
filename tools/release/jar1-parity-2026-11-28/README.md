# JAR1 · удаление сообщения со значением env-ключа

Code-only выпуск устанавливается поверх
`7998be4200b53bb7fb48d63ffcae7bfc346c6436`. Эту версию подтверждают три
закреплённых артефакта пилота. Это манифест, успешный `proof.json`
и `after-inventory.json`. Инвентарь содержит 352 файла бота, один
`bot-ctl.sh`, 11 файлов engine и шесть системных файлов поддержки.

Предыдущий выпуск описан в документации коммита `29c1df6`.
Транзакция установки и отката используется из него побайтно.
Профили и правила Telegram в этом выпуске сохраняются.

## Сборка и проверка

Из чистого checkout задай Git-ревизию выпуска и новые пути для stage и архива.

```sh
python3 -I -B tools/release/jar1-parity-2026-11-28/build.py \
  --repo "$PWD" --commit "$candidate_sha" --stage "$local_stage" --archive "$archive" \
  --prior-manifest "$prior_stage/manifest.json" --prior-proof "$prior_proof" \
  --prior-inventory "$prior_inventory"
```

Сверь `archive_sha256` и `manifest_sha256` на JAR1. Под root передай архив в
новый каталог непосредственно под `/var/tmp` и запусти штатный launcher.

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

Launcher проверяет ядро, overlay, эталонные проверки, нативный Codex 0.166.0
и операторские тесты в изолированных HOME и сети. Обе службы работают
во время проверки. Сохрани `proof_sha256` после успеха.

## Установка и откат

Задай новый `backup` непосредственно под `/var/lib/msb-ops/releases`.
Проверь отсутствие активного ответа и входящей очереди у обоих ботов.

```sh
operator() {
  python3 -I -B "$stage/deploy.py" --stage "$stage" --manifest-sha "$manifest_sha" \
    --report-sha "$proof_sha" --backup "$backup" "$@"
}
operator
operator --apply --queue-confirmed
operator --status
```

В этом выпуске используется установка файлов кода. Шаг включения тем
`--enable-topics` относится к первоначальному пилоту. Проверь обе polling-службы,
инвентарь, сохранённые сессии и наличие прежних тем. При отдельной приёмке
проверь удаление введённого значения с тестовыми данными.

Для возврата к `7998be4` дождись свободных очередей и вызови
`operator --rollback --queue-confirmed` с теми же входами. Затем вызови
`operator --status` и ожидай `release: restored`. Текущие файлы настройки,
сессии и история сохраняются.
