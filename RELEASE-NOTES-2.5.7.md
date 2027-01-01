# Yume Haze Zapret 2.5.7

## Fix: Неправильная иконка приложения в EXE

**Суть:** Иконка приложения в Windows-EXE была default Electron-иконкой, а не Yume Haze Zapret.

**Причина:** `signAndEditExecutable: false` в конфиге electron-builder отключает редактирование PE-ресурсов EXE (необходимо для сборки на Linux без wine/signtool). Result: electron-builder пропускает встройку иконки, оставляя default Electron icon.

**Решение:**
- Добавлен post-build скрипт `scripts/patch-exe-icon.py`
- Скрипт вручную заменяет иконку в PE-ресурсах EXE на `res/icon.ico`
- Иконка встроена для всех размеров: 16×16, 32×32, 48×48, 64×64, 128×128, 256×256
- NSIS-инсталлятор уже имел правильную иконку

**Проверка:**
- win-unpacked EXE: иконка совпадает с `icon.png` (avg_diff 0.00)
- NSIS installer: иконка совпадает с `icon.png` (avg_diff 0.00)
