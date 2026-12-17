// Workbench themes — pure data, no DOM. `vars` map CSS custom properties
// applied to documentElement; `term` is the xterm theme applied to every
// terminal (existing and future). Keys are a fixed enum — nothing here is
// derived from stored user data.

export const THEME_STORAGE_KEY = 'harbor.theme';
export const DEFAULT_THEME = 'dark';

const ANSI_DARK = {
  black: '#1c1c1c', red: '#e06c75', green: '#98c379', yellow: '#e5c07b',
  blue: '#61afef', magenta: '#c678dd', cyan: '#56b6c2', white: '#abb2bf',
  brightBlack: '#5c6370', brightRed: '#e06c75', brightGreen: '#98c379',
  brightYellow: '#e5c07b', brightBlue: '#61afef', brightMagenta: '#c678dd',
  brightCyan: '#56b6c2', brightWhite: '#ffffff',
};

export const THEMES = {
  dark: {
    name: 'Workbench Dark',
    vars: {
      bg: '#1c1c1c', dock: '#1e1e1e', bar: '#262626', bar2: '#303030',
      border: '#3b3b3b', text: '#c7c7c7', muted: '#a0a0a0',
      accent: '#39c5cf', 'accent-text': '#0c1414',
      blue: '#4da3ff', pink: '#ff5fa2', green: '#5fd75f',
      yellow: '#e5c07b', danger: '#ff6b6b',
      warn: '#ffb347', 'warn-bg': '#2a2113',
      'sel-bg': '#1c2a3a', 'sel-text': '#79c0ff',
      'input-bg': '#0d1117', 'input-border': '#30363d', 'input-text': '#e6edf3',
      'shadow': 'rgba(0,0,0,.5)',
      // Measured-workbench structure (dark): separators, tints, tab rule.
      'menu-line': '#424242', 'sep-left': '#282828', 'sep-right': '#404040',
      'tint-center': '#282833', 'tint-bottom': '#31313c',
      'accent-tab': '#007ad1', 'sel': '#333333',
      'titlebar': '#3e3d3c',
      'chrome': '#1c1c1c', 'sep-left2': '#292929',
      'line-bottom': '#3e3e3e', 'line-status': '#444444',
      'banner-line': '#2d2d2d',
      'sub-bg': '#1b1b1b', 'sub-tab': '#2d2d2d', 'sub-border': '#454545',
      'ns-bg': '#1f1f1f', 'ns-tab': '#343434', 'ns-active': '#292929',
      'ns-border': '#444444', 'ns-focus': '#007ac5',
      'ns-dlg-bg': '#1d1d1d', 'ns-head': '#2b2b2b', 'ns-navbg': '#232323',
      'ns-input': '#242424', 'ns-hover': '#2e2e2e',
    },
    term: {
      background: '#1c1c1c', foreground: '#c7c7c7',
      cursor: '#39c5cf', cursorAccent: '#1c1c1c',
      selectionBackground: '#3b4b5c',
      ...ANSI_DARK,
    },
  },
  light: {
    name: 'Harbor Light',
    vars: {
      bg: '#f4f4f4', dock: '#fafafa', bar: '#e9e9e9', bar2: '#dedede',
      border: '#c9c9c9', text: '#2b2b2b', muted: '#717171',
      accent: '#0e7c86', 'accent-text': '#ffffff',
      blue: '#1664c9', pink: '#b51f72', green: '#1d7a35',
      yellow: '#7a5c00', danger: '#bb2b2b',
      warn: '#7a5200', 'warn-bg': '#fdf0d0',
      'sel-bg': '#cfe3f2', 'sel-text': '#0b4d8f',
      'input-bg': '#ffffff', 'input-border': '#b9b9b9', 'input-text': '#222222',
      'shadow': 'rgba(0,0,0,.25)',
      'menu-line': '#c9c9c9', 'sep-left': '#c9c9c9', 'sep-right': '#bfbfbf',
      'tint-center': '#e4e4ec', 'tint-bottom': '#dcdce4',
      'accent-tab': '#0060b8', 'sel': '#d5d5d5',
      'titlebar': '#ececec',
      'chrome': '#f4f4f4', 'sep-left2': '#dcdcdc',
      'line-bottom': '#bfbfbf', 'line-status': '#b5b5b5',
      'banner-line': '#d5d5d5',
      'sub-bg': '#f4f4f4', 'sub-tab': '#dedede', 'sub-border': '#b5b5b5',
      'ns-bg': '#f9f9f9', 'ns-tab': '#e2e2e2', 'ns-active': '#ececec',
      'ns-border': '#c8c8c8', 'ns-focus': '#0060b8',
      'ns-dlg-bg': '#fbfbfb', 'ns-head': '#e6e6e6', 'ns-navbg': '#f0f0f0',
      'ns-input': '#ffffff', 'ns-hover': '#e8e8e8',
    },
    term: {
      background: '#fafafa', foreground: '#2b2b2b',
      cursor: '#0e7c86', cursorAccent: '#fafafa',
      selectionBackground: '#cfe3f2',
      black: '#2b2b2b', red: '#c0341d', green: '#1d7a35', yellow: '#7a5c00',
      blue: '#1664c9', magenta: '#8b2d8f', cyan: '#0e7c86', white: '#d9d9d9',
      brightBlack: '#717171', brightRed: '#d94530', brightGreen: '#249647',
      brightYellow: '#9a7200', brightBlue: '#1f78e8', brightMagenta: '#a838ad',
      brightCyan: '#129cb0', brightWhite: '#ffffff',
    },
  },
  contrast: {
    name: 'Harbor Contrast',
    vars: {
      bg: '#000000', dock: '#050505', bar: '#0d0d0d', bar2: '#161616',
      border: '#8a8a8a', text: '#ffffff', muted: '#c4c4c4',
      accent: '#ffd700', 'accent-text': '#000000',
      blue: '#6aa9ff', pink: '#ff7ad9', green: '#7dff7d',
      yellow: '#ffe27a', danger: '#ff7b7b',
      warn: '#ffd700', 'warn-bg': '#1a1400',
      'sel-bg': '#3a3300', 'sel-text': '#ffe27a',
      'input-bg': '#000000', 'input-border': '#8a8a8a', 'input-text': '#ffffff',
      'shadow': 'rgba(0,0,0,.7)',
      'menu-line': '#8a8a8a', 'sep-left': '#3a3a3a', 'sep-right': '#8a8a8a',
      'tint-center': '#101018', 'tint-bottom': '#141420',
      'accent-tab': '#00a2ff', 'sel': '#3a3a00',
      'titlebar': '#000000',
      'chrome': '#000000', 'sep-left2': '#2a2a2a',
      'line-bottom': '#8a8a8a', 'line-status': '#8a8a8a',
      'banner-line': '#5a5a5a',
      'sub-bg': '#000000', 'sub-tab': '#161616', 'sub-border': '#8a8a8a',
      'ns-bg': '#050505', 'ns-tab': '#202020', 'ns-active': '#141414',
      'ns-border': '#9a9a9a', 'ns-focus': '#ffd700',
      'ns-dlg-bg': '#000000', 'ns-head': '#141414', 'ns-navbg': '#0a0a0a',
      'ns-input': '#0d0d0d', 'ns-hover': '#1e1e1e',
    },
    term: {
      background: '#000000', foreground: '#ffffff',
      cursor: '#ffd700', cursorAccent: '#000000',
      selectionBackground: '#4a4200',
      black: '#000000', red: '#ff7b7b', green: '#7dff7d', yellow: '#ffe27a',
      blue: '#6aa9ff', magenta: '#ff7ad9', cyan: '#7ae8ff', white: '#ffffff',
      brightBlack: '#8a8a8a', brightRed: '#ff9d9d', brightGreen: '#a0ffa0',
      brightYellow: '#ffeda8', brightBlue: '#95c3ff', brightMagenta: '#ffa3e4',
      brightCyan: '#a3f0ff', brightWhite: '#ffffff',
    },
  },
};

// Only an exact enum key is accepted; anything malformed, missing, or
// hostile falls back to the default. Never throws.
export function resolveThemeKey(value) {
  return typeof value === 'string' && Object.hasOwn(THEMES, value) ? value : DEFAULT_THEME;
}
