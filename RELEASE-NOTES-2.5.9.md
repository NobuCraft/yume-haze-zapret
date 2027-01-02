# Yume Haze Zapret 2.5.9

## Fix: Ошибка обновления isDirectory на null (второй раз — fs.cpSync)

**Суть:** Ошибка `Cannot read properties of null (reading 'isDirectory')` снова возникала на 92% (этап backup).

**Причина:** `fs.cpSync()` — встроенная Node.js функция — сама вызывает `isDirectory()` на элементах `readdirSync(withFileTypes)` без проверки на null. Патч в findFiles/copyDirSync/copyDir не влиял на `fs.cpSync`.

**Решение:** Замена `fs.cpSync(installDir, dir, { recursive: true })` на `copyDirSync(installDir, dir)` в `createBackup()` — патченную функцию с null-проверкой.
