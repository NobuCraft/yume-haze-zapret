'use strict';
/* Локальные пресеты и палитра оформления. Внешние ресурсы не нужны:
   CSP и preview в Arena остаются полностью автономными. */
(() => {
  const THEMES = {
    dream: {
      label: 'Ночная мечта', note: 'тёмный пресет',
      palette: { bg: '#08070f', bg2: '#0e0c18', panel: '#141220', txt: '#ece9f7', muted: '#8f8aa8', line: '#b9a2ff' },
      a1: '#b9a2ff', a2: '#ff9fcb'
    },
    mono: {
      label: 'Монохром', note: 'без лишнего цвета',
      palette: { bg: '#0b0b0d', bg2: '#151517', panel: '#1c1c1f', txt: '#f0f0f2', muted: '#a1a1aa', line: '#dcdce6' },
      a1: '#dcdce6', a2: '#8f8fa3'
    },
    white: {
      label: 'Белая', note: 'светлая панель',
      palette: { bg: '#ffffff', bg2: '#f3f3f6', panel: '#ffffff', txt: '#24242c', muted: '#6f6f7a', line: '#7770a0' },
      a1: '#7559c9', a2: '#d56b9f'
    },
    black: {
      label: 'Чёрная', note: 'глубокий чёрный',
      palette: { bg: '#000000', bg2: '#050505', panel: '#0a0a0a', txt: '#f5f5f5', muted: '#a0a0a8', line: '#dcdce6' },
      a1: '#ffffff', a2: '#b9b9c4'
    },
    /* custom не показывается как пресет: это отдельная палитра программы. */
    custom: {
      label: 'Своя палитра', note: 'своя палитра',
      palette: { bg: '#08070f', bg2: '#0e0c18', panel: '#141220', txt: '#ece9f7', muted: '#8f8aa8', line: '#b9a2ff' },
      a1: '#b9a2ff', a2: '#ff9fcb'
    }
  };
  const VISIBLE_THEMES = ['dream', 'mono', 'white', 'black'];
  const PALETTE_FIELDS = ['bg', 'bg2', 'panel', 'txt', 'muted', 'line'];
  const BACKGROUNDS = ['grid', 'stars', 'snow', 'none', 'photo'];
  const ACCENTS = [
    ['#b9a2ff', '#ff9fcb'], ['#7ee8c4', '#7cc4ff'], ['#ffcf7a', '#ff8a7a'],
    ['#dcdce6', '#8f8fa3'], ['#5fffe0', '#7cc4ff'], ['#f78fb3', '#c49aee'],
    ['#ff9fcb', '#b9a2ff'], ['#7cc4ff', '#5fe3b0'], ['#ffffff', '#dcdce6'],
    ['#000000', '#555560']
  ];
  const PALETTE_SWATCHES = ['#ffffff', '#000000', '#b9a2ff', '#7ee8c4', '#ffcf7a', '#dcdce6'];
  const FONTS = {
    system: '"Segoe UI Variable Display","Segoe UI",Inter,system-ui,-apple-system,sans-serif',
    rounded: '"Segoe UI Variable Display","Arial Rounded MT Bold","Trebuchet MS",system-ui,sans-serif',
    mono: '"Cascadia Mono",Consolas,"JetBrains Mono",ui-monospace,monospace',
    serif: 'Georgia,"Times New Roman",serif'
  };
  const MONOS = {
    system: '"Cascadia Mono",Consolas,"JetBrains Mono",ui-monospace,monospace',
    rounded: '"Trebuchet MS",Consolas,ui-monospace,monospace',
    mono: '"Cascadia Mono",Consolas,"JetBrains Mono",ui-monospace,monospace',
    serif: 'Georgia,"Times New Roman",serif'
  };

  function appSettings(settings) { return settings && settings.app || {}; }
  function customization(settings) { return appSettings(settings).customization || {}; }
  function copyPalette(p) {
    const out = {};
    for (const key of PALETTE_FIELDS) out[key] = p && p[key] || THEMES.dream.palette[key];
    return out;
  }
  function paletteForTheme(id) { return copyPalette((THEMES[id] || THEMES.dream).palette); }
  function hex(value) {
    const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(value || ''));
    if (!m) return null;
    let h = m[1].toLowerCase();
    if (h.length === 3) h = h.split('').map(c => c + c).join('');
    return '#' + h;
  }
  function rgbTriplet(value) {
    const h = hex(value) || THEMES.dream.palette.line;
    const n = parseInt(h.slice(1), 16);
    return `${(n >> 16) & 255},${(n >> 8) & 255},${n & 255}`;
  }
  function rgba(value, alpha) {
    return `rgba(${rgbTriplet(value)},${alpha})`;
  }
  function accentText(value) {
    const h = hex(value) || '#b9a2ff';
    const n = parseInt(h.slice(1), 16);
    const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
    return (r * 299 + g * 587 + b * 114) / 1000 > 155 ? '#151022' : '#ffffff';
  }
  function isLight(value) {
    const h = hex(value) || THEMES.dream.palette.bg;
    const n = parseInt(h.slice(1), 16);
    const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
    return (r * 299 + g * 587 + b * 114) / 1000 > 155;
  }
  function resolvePalette(c) {
    const id = THEMES[c.theme] ? c.theme : 'dream';
    const base = id === 'custom' ? THEMES.custom.palette : THEMES[id].palette;
    const saved = c.palette && typeof c.palette === 'object' && !Array.isArray(c.palette) ? c.palette : {};
    const out = copyPalette(id === 'custom' ? { ...base, ...saved } : base);
    for (const key of PALETTE_FIELDS) {
      const value = hex(out[key]);
      if (value) out[key] = value;
    }
    return out;
  }

  function apply(settings, photoDataUrl) {
    const app = appSettings(settings), c = customization(settings);
    const theme = THEMES[c.theme] || THEMES.dream;
    const palette = resolvePalette(c);
    const root = document.documentElement;
    const accent = Array.isArray(app.accent) && app.accent.length === 2 && app.accent.every(hex)
      ? app.accent.map(hex) : [theme.a1, theme.a2];
    const opaque = c.blur === false;
    const vars = {
      '--bg': palette.bg, '--bg2': palette.bg2,
      '--panel': rgba(palette.panel, opaque ? 1 : .82),
      '--panel2': rgba(palette.panel, opaque ? 1 : .68),
      '--panel-solid': palette.panel, '--panel2-solid': palette.panel,
      '--txt': palette.txt, '--muted': palette.muted, '--dim': palette.muted,
      '--txt-rgb': rgbTriplet(palette.txt), '--muted-rgb': rgbTriplet(palette.muted),
      '--bg-rgb': rgbTriplet(palette.bg), '--bg2-rgb': rgbTriplet(palette.bg2), '--panel-rgb': rgbTriplet(palette.panel),
      '--line': rgba(palette.line, .16), '--line2': rgba(palette.line, .34),
      '--line-rgb': rgbTriplet(palette.line), '--line-color': palette.line,
      /* a1/a2 — цвета общего интерфейса; button-a1/a2 — только кнопки. */
      '--a1': palette.line, '--a2': palette.muted,
      '--a1-rgb': rgbTriplet(palette.line), '--a2-rgb': rgbTriplet(palette.muted),
      '--button-a1': accent[0], '--button-a2': accent[1],
      '--button-a1-rgb': rgbTriplet(accent[0]), '--button-a2-rgb': rgbTriplet(accent[1]),
      '--accent-text': accentText(accent[0]), '--palette-text': accentText(palette.line),
      '--font': FONTS[c.font] || FONTS.system, '--mono': MONOS[c.font] || MONOS.system,
      '--r': '16px',
      '--photo': photoDataUrl ? `url("${photoDataUrl}")` : 'none'
    };
    for (const [key, value] of Object.entries(vars)) root.style.setProperty(key, value);
    const requestedTheme = THEMES[c.theme] ? c.theme : 'dream';
    // Для собственной палитры используем светлую или тёмную схему по фону,
    // иначе белая палитра остаётся с тёмными полями модальных окон.
    root.dataset.theme = requestedTheme === 'custom' ? (isLight(palette.bg) ? 'white' : 'dream') : requestedTheme;
    root.dataset.preset = requestedTheme;
    root.dataset.bg = BACKGROUNDS.includes(c.background) ? c.background : 'grid';
    root.dataset.photo = photoDataUrl ? 'on' : 'off';
    root.dataset.density = 'compact';
    root.dataset.radius = 'round';
    root.dataset.surface = opaque ? 'solid' : 'glass';
    root.dataset.blur = opaque ? 'off' : 'on';
    /* Остальные данные сохраняются для совместимости со старыми settings.json,
       но соответствующие элементы больше не показываются в кастомизаторе. */
    root.dataset.font = c.font || 'system';
    root.dataset.fontScale = c.fontScale || 'normal';
    root.dataset.sidebar = c.sidebar || (c.sidebarCompact ? 'icons' : 'full');
    root.dataset.motion = c.motion || 'normal';
    root.dataset.anim = app.animations === false ? 'off' : '';
    root.style.colorScheme = isLight(palette.bg) ? 'light' : 'dark';
  }

  function mount() {
    const box = document.getElementById('themePresets');
    if (!box || box.childElementCount) return;
    box.innerHTML = VISIBLE_THEMES.map(id => {
      const t = THEMES[id], p = t.palette;
      return `
      <button class="theme-card" data-theme-preset="${id}" title="${t.label}">
        <span class="theme-preview" style="background:linear-gradient(135deg,${p.bg},${p.line} 55%,${p.txt})"><i style="background:${p.panel};border-color:${p.line}"></i></span>
        <b>${t.label}</b><small>${t.note}</small>
      </button>`;
    }).join('');
  }

  function sync(settings) {
    const app = appSettings(settings), c = customization(settings);
    document.querySelectorAll('[data-theme-preset]').forEach(b => b.classList.toggle('on', b.dataset.themePreset === c.theme));
    document.querySelectorAll('[data-custom-select]').forEach(el => { el.value = c[el.dataset.customSelect] || ''; });
    const accent = Array.isArray(app.accent) ? app.accent : [c.a1 || '#b9a2ff', c.a2 || '#ff9fcb'];
    document.querySelectorAll('[data-custom-color]').forEach(el => {
      el.value = hex(accent[el.dataset.customColor === 'a1' ? 0 : 1]) || '#b9a2ff';
    });
    const palette = resolvePalette(c);
    document.querySelectorAll('[data-palette-color]').forEach(el => {
      el.value = palette[el.dataset.paletteColor] || THEMES.dream.palette[el.dataset.paletteColor];
    });
    const label = document.getElementById('customizationSummary');
    if (label) label.textContent = `${(THEMES[c.theme] || THEMES.dream).label} · компактная · круглые углы`;
  }

  function randomPatch() {
    const id = VISIBLE_THEMES[Math.floor(Math.random() * VISIBLE_THEMES.length)];
    const theme = THEMES[id];
    const backgrounds = ['grid', 'stars', 'snow', 'none'];
    const accent = ACCENTS[Math.floor(Math.random() * ACCENTS.length)];
    return {
      accent: [...accent],
      customization: {
        theme: id, palette: paletteForTheme(id),
        background: backgrounds[Math.floor(Math.random() * backgrounds.length)],
        density: 'compact', radius: 'round', blur: true
      }
    };
  }

  window.YHCustomization = {
    THEMES, VISIBLE_THEMES, PALETTE_FIELDS, BACKGROUNDS, ACCENTS, PALETTE_SWATCHES,
    apply, mount, sync, randomPatch, paletteForTheme, resolvePalette
  };
})();
