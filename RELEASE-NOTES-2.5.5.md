# Yume Haze Zapret 2.5.5

## Что изменено

- **Исправлена ошибка «ZAPRET winws.exe завершился с кодом 87»** (exit code 87 / `ERROR_INVALID_PARAMETER`).
  - **Причина:** YouTube WS профиль в стратегии содержал `--lua-desync=wssize_fixer:wsize=1:scale=1`, но функция `wssize_fixer` не существует в Lua-скриптах Zapret 2.0.x. Движок (`winws2.exe`) печатал `desync function 'wssize_fixer' does not exist` и выходил с кодом 87.
  - **Исправление:** профиль теперь использует корректную цепочку, совпадающую с официальной Zapret 2.0.0:
    `--lua-desync=wssize_first_retry --lua-desync=wssize_compensate --in-range=x --lua-desync=wssize:wsize=1:scale=1`.
  - **Дополнительно:** в `--lua-init` добавлена загрузка `wssize-compensate.lua` (ранее загружался только `wssize-retry.lua`).
- Добавлена расшифровка exit code 87 в `EXIT_CODES` с подсказкой о несовместимости стратегии и движка.
- Добавлена обработка сообщения `desync function ... does not exist` из вывода движка — теперь показывается чёткая подсказка о переустановке Zapret.
- Лог-сообщения о запуске, остановке и ошибках используют реальное имя движка (`winws.exe` / `winws2.exe`) вместо закреплённого «winws.exe».

## Артефакты

- Windows x64 NSIS installer: `release/YumeHazeZapret-2.5.5-x64-setup.exe`
- Source code: `release/yume-haze-zapret-2.5.5-src.zip`
- SHA-256 EXE: `07b84a7c9a6a816a36d418ec98a593a32cbfada9483a27b2a4b37b37ad8fe2b5`

## Проверки

- Линт, typecheck, selftest — успешно.
