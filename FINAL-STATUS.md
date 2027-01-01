# Yume Haze Zapret 2.5.2 — статус после исправления UAC

Дата проверки: 2027-01-01 (Linux-песочница).

## Изменено в постоянном elevated-режиме

- **«Всегда запускать от имени администратора»** теперь использует обычный Windows UAC через `Start-Process -Verb RunAs`.
- В этом пути удалены Task Scheduler, `schtasks`, ACL/DACL-проверки installation files и ограничение Program Files.
- Включение сохраняется только elevated-kопией после подтверждения UAC и проверки её прав. Отключение изменяет настройку без UAC.
- `WorkingDirectory` для UAC берётся из каталога EXE, а не из `app.asar`.
- Прямые deep-link команды проходят через `runDeepLink`; scheduled fallback `--persistent-start` удалён.
- Handoff откладывает single-instance lock до подключения новой копии. При ошибке UAC, handoff или lock исходное окно сохраняется; настройка откатывается только после фактического изменения.
- Автозапуск использует обычный login item Electron, без highest-privilege scheduled task.

## Проверено в доступной Linux-среде

- `npm run selftest` — **83/83**.
- `npm run test:elevation` — **16/16** (UAC-команда, сохранение/откат настройки, handoff и восстановление lock).
- `node scripts/spawn-test.js` — **23/23**.
- `npm run test:versions` — **16/16**.
- `npm run lint` — синтаксис **31 JavaScript-файла**, ошибок нет.
- `npm run typecheck` — успешно.
- `npm run test:smoke` — Linux Electron/Xvfb smoke успешно.
- `electron-builder --win nsis --x64` — сборка завершена с кодом 0.
- Содержимое собранного `app.asar` проверено: новые UAC-файлы присутствуют; вызовов Task Scheduler/`schtasks`/ACL в рабочем пути нет.
- Combined uninstaller содержит реальный `checkAppRunning` через `CHECK_APP_RUNNING`; NSIS-ошибка combined-mode ранее исправлена. Установщик на Windows не запускался.

## Текущий кандидат NSIS x64

- Файл: `release/YumeHazeZapret-2.5.2-x64-setup.exe`.
- Размер: **81 345 281 байт**.
- SHA-256: `155d5b1c4d9abe7fc6738b6a4a21ba41e67b159c2cc55c8c2b38f29b2b459569`.
- Authenticode подпись не выполнена: signing skipped, сертификат не настроен.
- Предыдущие EXE и source ZIP не являются результатом этой правки.

## Что ещё обязательно проверить на Windows

EXE нельзя считать финальным релизом до проверки на реальном Windows 10/11:

1. install, upgrade и uninstall, включая реальный process-check uninstaller;
2. обычный UAC при включении постоянного режима и при обычном запуске с включённой настройкой;
3. отмену UAC и ошибки elevated-kопии — исходное окно и прежняя настройка должны сохраниться;
4. handoff, single-instance lock и сохранение окна/состояния;
5. обычный запуск Zapret с UAC и работу WinDivert.

Linux smoke и кросс-сборка не доказывают работу Windows UAC, NSIS или WinDivert.
