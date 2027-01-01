# Yume Haze Zapret 2.5.3

## Что изменено

- Перенесены hardcoded colors renderer в настраиваемую палитру; добавлены RGB-переменные и начальные значения для панелей, рамок и состояний.
- Сохранено разделение общих palette-переменных и accent-переменных кнопок.
- Исправлено quoting аргументов в Windows service `binPath` для путей и имён с пробелами.
- Сохранён прежний elevated-режим через стандартный Windows UAC.

## Артефакты

- Windows x64 NSIS installer: `release/YumeHazeZapret-2.5.3-x64-setup.exe`
- Source code: `release/yume-haze-zapret-2.5.3-src.zip`
- SHA-256 EXE: `56b5ba8aadf65f9937213e9bfb236ae5f565310f15f4156537ebcea0ba81ac7a`

## Проверки

- `selftest`: 83/83
- `lint`: 32 JavaScript files
- `typecheck`: успешно
- `zapret2-test.js`: все проверки
- `spawn-test.js`: 23/23
- `versions-test.js`: 16/16
- Electron/Xvfb UI-check: все 14 разделов

## Ограничения

- Authenticode signing skipped: сертификат не настроен.
- Реальные Windows install/upgrade/uninstall, UAC и WinDivert в этой Linux-среде не проверялись.
- Иконка `res/icon.png` не изменялась.
