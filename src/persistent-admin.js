'use strict';
/* Persistence for the optional always-elevated preference.
 *
 * Elevation itself is performed by the normal Windows UAC relaunch in main.js.
 * This module only reads and writes the application preference; it does not
 * create operating-system tasks or inspect installation-file permissions.
 */

function supportError(isWindows = process.platform === 'win32') {
  return isWindows ? '' : 'Постоянный запуск с правами доступен только в Windows.';
}

/**
 * Save alwaysAdmin and verify the in-memory value.  If saving fails, make a
 * best-effort attempt to restore the previous value in the current process.
 * The caller can then safely keep the original window and configuration.
 */
function savePersistentAdmin(enabled, { config, isWindows = process.platform === 'win32' } = {}) {
  const value = Boolean(enabled);
  if (value && !isWindows) {
    return { ok: false, error: supportError(false) };
  }
  if (!config || typeof config.patch !== 'function' || typeof config.get !== 'function') {
    return { ok: false, error: 'Настройки приложения недоступны.' };
  }

  let previous;
  try {
    previous = Boolean(config.get().app.alwaysAdmin);
  } catch (e) {
    return { ok: false, error: `Не удалось прочитать настройку: ${e.message}` };
  }

  try {
    config.patch({ app: { alwaysAdmin: value } });
    if (Boolean(config.get().app.alwaysAdmin) !== value) {
      throw new Error('настройка не сохранилась');
    }
    return { ok: true, enabled: value, previous };
  } catch (e) {
    let rollbackError = '';
    try {
      config.patch({ app: { alwaysAdmin: previous } });
      if (Boolean(config.get().app.alwaysAdmin) !== previous) {
        throw new Error('значение не восстановлено');
      }
    } catch (rollback) {
      rollbackError = rollback.message;
    }
    const suffix = rollbackError ? ` Откат настройки также не удался: ${rollbackError}` : '';
    return { ok: false, error: `Не удалось сохранить настройку: ${e.message}${suffix}` };
  }
}

module.exports = { supportError, savePersistentAdmin };
