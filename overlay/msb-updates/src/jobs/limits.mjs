// Пределы машины, проектов и копий. Числа только из записи конфига.
// Вход: запись чисел. Выход: да или нет, либо пара границ. Проверка: tests/jobs.test.mjs.

export function withinProjectLimit(count, tariff) {
  if (tariff?.projects_max == null) return true;
  return Number(count) <= Number(tariff.projects_max);
}

export function backupRetention(backups) {
  if (!backups) return null;
  const min = backups.keep_min ?? backups.keep;
  const max = backups.keep_max ?? backups.keep;
  const every = Number(backups.every_days);
  return {
    min: Number(min),
    max: Number(max),
    every_days: Number.isInteger(every) && every > 0 ? every : null,
  };
}

export function vmSize(numbers) {
  return {
    memoryMb: Number(numbers?.vm?.memory_mb),
    diskGb: Number(numbers?.vm?.disk_gb),
    hetznerType: numbers?.vm?.hetzner_type || '',
    digitaloceanSize: numbers?.vm?.digitalocean_size || '',
  };
}

export function tariffLimits(tariff) {
  if (!tariff) return null;
  return {
    file_max_mb: Number(tariff.file_max_mb),
    projects_max: tariff.projects_max == null ? null : Number(tariff.projects_max),
    bots_max: tariff.bots_max == null ? null : Number(tariff.bots_max),
    backups: backupRetention(tariff.backups),
  };
}
