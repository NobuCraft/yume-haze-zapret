# Yume Haze Zapret 2.5.8

## Fix: Ошибка обновления — Cannot read properties of null (reading 'isDirectory')

**Суть:** При обновлении через updater приложение выдавало ошибку `Cannot read properties of null (reading 'isDirectory')` и завершало обновление.

**Причина:** На Windows `fs.readdirSync(dir, { withFileTypes: true })` может вернуть null-элементы (junctions, сетевые пути, race-условия). Функции `findFiles`, `copyDirSync` и `copyDir` не проверяли элемент на null перед вызовоом `it.isDirectory()`.

**Решение:** Добавлена проверка `if (!it) continue` во всех трёх функциях, работающих с `readdirSync(withFileTypes)`.
