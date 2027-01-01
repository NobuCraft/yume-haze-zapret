'use strict';
/* Локальные пресеты оформления. Никаких внешних шрифтов/картинок: CSP и
   preview в Arena остаются полностью автономными. */
(() => {
  const THEMES = {
    dream: {
      label: 'Ночная мечта', bg: '#08070f', bg2: '#0e0c18', panel: 'rgba(20,18,32,.72)',
      panel2: 'rgba(28,25,44,.6)', txt: '#ece9f7', muted: '#8f8aa8', dim: '#6b677f',
      line: 'rgba(185,162,255,.14)', line2: 'rgba(185,162,255,.26)', a1: '#b9a2ff', a2: '#ff9fcb'
    },
    neon: {
      label: 'Неон', bg: '#030b12', bg2: '#07131d', panel: 'rgba(5,25,34,.78)',
      panel2: 'rgba(8,35,43,.65)', txt: '#e5fff9', muted: '#83b9b5', dim: '#527b7c',
      line: 'rgba(80,255,214,.18)', line2: 'rgba(80,255,214,.38)', a1: '#5fffe0', a2: '#7cc4ff'
    },
    sunset: {
      label: 'Закат', bg: '#170b12', bg2: '#24101a', panel: 'rgba(48,22,34,.76)',
      panel2: 'rgba(65,29,39,.62)', txt: '#fff0e8', muted: '#c49a9e', dim: '#8e686e',
      line: 'rgba(255,176,133,.18)', line2: 'rgba(255,176,133,.36)', a1: '#ffcf7a', a2: '#ff8a7a'
    },
    mono: {
      label: 'Монохром', bg: '#0b0b0d', bg2: '#151517', panel: 'rgba(28,28,31,.78)',
      panel2: 'rgba(38,38,42,.64)', txt: '#f0f0f2', muted: '#a1a1aa', dim: '#71717a',
      line: 'rgba(228,228,235,.15)', line2: 'rgba(228,228,235,.32)', a1: '#dcdce6', a2: '#8f8fa3'
    },
    light: {
      label: 'Светлая', bg: '#f3f1f8', bg2: '#e9e5f2', panel: 'rgba(255,255,255,.82)',
      panel2: 'rgba(255,255,255,.66)', txt: '#29233a', muted: '#706a82', dim: '#918a9e',
      line: 'rgba(87,66,130,.16)', line2: 'rgba(87,66,130,.32)', a1: '#7559c9', a2: '#d56b9f'
    },
    midnight: {
      label: 'Полночь', bg: '#070a16', bg2: '#0d1224', panel: 'rgba(19,25,48,.74)',
      panel2: 'rgba(27,35,63,.62)', txt: '#e9edff', muted: '#9aa6ce', dim: '#68749c',
      line: 'rgba(125,151,255,.16)', line2: 'rgba(125,151,255,.32)', a1: '#8ea2ff', a2: '#6de1dc'
    },
    aurora: {
      label: 'Аврора', bg: '#071312', bg2: '#0d211f', panel: 'rgba(16,39,37,.76)',
      panel2: 'rgba(25,53,50,.62)', txt: '#e8fff8', muted: '#91bdb1', dim: '#62877d',
      line: 'rgba(111,238,200,.16)', line2: 'rgba(111,238,200,.32)', a1: '#64e5bf', a2: '#82bfff'
    },
    sakura: {
      label: 'Сакура', bg: '#180b15', bg2: '#25111f', panel: 'rgba(49,24,42,.76)',
      panel2: 'rgba(65,31,52,.62)', txt: '#fff0f7', muted: '#c39aad', dim: '#8c6b7b',
      line: 'rgba(255,145,197,.16)', line2: 'rgba(255,145,197,.34)', a1: '#ff8fbd', a2: '#ffc3df'
    },
    forest: {
      label: 'Лес', bg: '#09130d', bg2: '#102017', panel: 'rgba(22,43,29,.76)',
      panel2: 'rgba(31,56,39,.62)', txt: '#edfff0', muted: '#a0bea4', dim: '#708e75',
      line: 'rgba(141,219,145,.16)', line2: 'rgba(141,219,145,.34)', a1: '#8ddb91', a2: '#d5f28a'
    },
    paper: {
      label: 'Бумага', bg: '#f3f1f8', bg2: '#e8e6f1', panel: 'rgba(255,255,255,.86)',
      panel2: 'rgba(250,249,255,.72)', txt: '#282638', muted: '#68677b', dim: '#89889a',
      line: 'rgba(78,76,117,.16)', line2: 'rgba(78,76,117,.3)', a1: '#7285dd', a2: '#e195c4'
    },
    newyear: {
      label: 'Новогодняя сказка', bg: '#071811', bg2: '#0d251b', panel: 'rgba(17,44,31,.8)',
      panel2: 'rgba(27,59,41,.68)', txt: '#f3fff5', muted: '#a5c6ad', dim: '#73917b',
      line: 'rgba(225,189,109,.18)', line2: 'rgba(225,189,109,.38)', a1: '#e5bd6d', a2: '#ef7482'
    },
    custom: {
      label: 'Моя тема', bg: '#08070f', bg2: '#0e0c18', panel: 'rgba(20,18,32,.72)',
      panel2: 'rgba(28,25,44,.6)', txt: '#ece9f7', muted: '#8f8aa8', dim: '#6b677f',
      line: 'rgba(185,162,255,.14)', line2: 'rgba(185,162,255,.26)', a1: '#b9a2ff', a2: '#ff9fcb'
    }
  };
  const ACCENTS = [
    ['#b9a2ff', '#ff9fcb'], ['#7ee8c4', '#7cc4ff'], ['#ffcf7a', '#ff8a7a'],
    ['#dcdce6', '#8f8fa3'], ['#5fffe0', '#7cc4ff'], ['#f78fb3', '#c49aee'],
    ['#ff9fcb', '#b9a2ff'], ['#7cc4ff', '#5fe3b0']
  ];
  const MASCOTS = ['夢', '✦', '☾', '★', '◆', '❖'];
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

  function apply(settings) {
    const app = appSettings(settings), c = customization(settings);
    const theme = THEMES[c.theme] || THEMES.dream;
    const root = document.documentElement;
    const accent = Array.isArray(app.accent) && app.accent.length === 2 ? app.accent : [theme.a1, theme.a2];
    const vars = {
      '--bg': theme.bg, '--bg2': theme.bg2, '--panel': theme.panel, '--panel2': theme.panel2,
      '--txt': theme.txt, '--muted': theme.muted, '--dim': theme.dim,
      '--line': theme.line, '--line2': theme.line2, '--a1': accent[0], '--a2': accent[1],
      '--font': FONTS[c.font] || FONTS.system, '--mono': MONOS[c.font] || MONOS.system,
      '--r': c.radius === 'sharp' ? '5px' : c.radius === 'soft' ? '11px' : '16px'
    };
    for (const [key, value] of Object.entries(vars)) root.style.setProperty(key, value);
    root.dataset.theme = c.theme === 'paper' ? 'light' : (c.theme || 'dream');
    root.dataset.bg = c.background || 'nebula';
    root.dataset.density = c.density || 'cozy';
    root.dataset.radius = c.radius || 'round';
    root.dataset.font = c.font || 'system';
    root.dataset.fontScale = c.fontScale || 'normal';
    root.dataset.surface = c.surface || 'glass';
    root.dataset.blur = c.blur === false ? 'off' : 'on';
    root.dataset.sidebar = c.sidebar || (c.sidebarCompact ? 'icons' : 'full');
    root.dataset.motion = c.motion || 'normal';
    root.dataset.anim = app.animations === false ? 'off' : '';
    root.style.colorScheme = ['light', 'paper'].includes(c.theme) ? 'light' : 'dark';
    const mascot = c.mascot || '夢';
    document.querySelectorAll('.mini-logo, .brand .mark, .about-hero .mark').forEach(el => { el.textContent = mascot; });
  }

  function mount() {
    const box = document.getElementById('themePresets');
    if (!box || box.childElementCount) return;
    box.innerHTML = Object.entries(THEMES).filter(([id]) => id !== 'custom').map(([id, t]) => `
      <button class="theme-card" data-theme-preset="${id}" title="${t.label}">
        <span class="theme-preview" style="background:linear-gradient(135deg,${t.bg},${t.a1} 55%,${t.a2})"><i style="background:${t.panel};border-color:${t.line2}"></i></span>
        <b>${t.label}</b><small>${id === 'light' || id === 'paper' ? 'светлая панель' : id === 'mono' ? 'без лишнего цвета' : id === 'newyear' ? 'зимний праздничный образ' : 'готовый образ'}</small>
      </button>`).join('');
  }

  function sync(settings) {
    const app = appSettings(settings), c = customization(settings);
    document.querySelectorAll('[data-theme-preset]').forEach(b => b.classList.toggle('on', b.dataset.themePreset === c.theme));
    document.querySelectorAll('[data-custom-select]').forEach(el => { el.value = c[el.dataset.customSelect] || ''; });
    const accent = Array.isArray(app.accent) ? app.accent : [c.a1 || '#b9a2ff', c.a2 || '#ff9fcb'];
    document.querySelectorAll('[data-custom-color]').forEach(el => {
      el.value = accent[el.dataset.customColor === 'a1' ? 0 : 1] || '#b9a2ff';
    });
    document.querySelectorAll('[data-custom-mascot]').forEach(el => { el.value = c.mascot || '夢'; });
    const label = document.getElementById('customizationSummary');
    if (label) label.textContent = `${(THEMES[c.theme] || THEMES.dream).label} · ${c.surface || 'glass'} · ${c.density || 'cozy'} · ${c.sidebar || 'full'}`;
  }

  function randomPatch() {
    const ids = Object.keys(THEMES).filter(id => id !== 'custom');
    const theme = ids[Math.floor(Math.random() * ids.length)];
    const backgrounds = ['nebula', 'aurora', 'grid', 'stars', 'snow', 'none'];
    const fonts = Object.keys(FONTS), densities = ['cozy', 'compact', 'spacious'], radii = ['round', 'soft', 'sharp'];
    const surfaces = ['glass', 'solid'], fontScales = ['small', 'normal', 'large'];
    const sidebars = ['full', 'compact', 'icons'], motions = ['normal', 'slow', 'fast'];
    const accent = ACCENTS[Math.floor(Math.random() * ACCENTS.length)];
    return {
      accent: [...accent],
      customization: {
        theme,
        background: backgrounds[Math.floor(Math.random() * backgrounds.length)],
        font: fonts[Math.floor(Math.random() * fonts.length)],
        density: densities[Math.floor(Math.random() * densities.length)],
        radius: radii[Math.floor(Math.random() * radii.length)],
        surface: surfaces[Math.floor(Math.random() * surfaces.length)],
        fontScale: fontScales[Math.floor(Math.random() * fontScales.length)],
        sidebar: sidebars[Math.floor(Math.random() * sidebars.length)],
        mascot: MASCOTS[Math.floor(Math.random() * MASCOTS.length)],
        motion: motions[Math.floor(Math.random() * motions.length)]
      }
    };
  }

  window.YHCustomization = { THEMES, ACCENTS, MASCOTS, apply, mount, sync, randomPatch };
})();
