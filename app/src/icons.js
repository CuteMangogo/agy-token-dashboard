/* icons.js — 内联 SVG 图标（16 格栅，1.6 描边，零外部请求） */

const wrap = (path, extra = '') =>
  `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"
     stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" ${extra}>${path}</svg>`;

export const icons = {
  logo: `<svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path d="M4 17.5V9.2L12 4l8 5.2v8.3" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="M9 17.5v-4.2h6v4.2" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>
  </svg>`,
  refresh: wrap('<path d="M14 8a6 6 0 1 1-1.8-4.3"/><path d="M14 2v3.4h-3.4"/>'),
  edit: wrap('<path d="M11.4 2.6 13.4 4.6 5.8 12.2l-2.6.6.6-2.6z"/>'),
  chart: wrap('<path d="M2.5 13.5h11"/><path d="M4.5 11V7"/><path d="M8 11V3.5"/><path d="M11.5 11V5.5"/>'),
  x: wrap('<path d="M4 4l8 8M12 4l-8 8"/>'),
  alert: wrap('<path d="M8 2.8 14 13H2z"/><path d="M8 6.6v3"/><path d="M8 11.3h.01"/>'),
  check: wrap('<path d="M3 8.4 6.3 11.7 13 5"/>'),
  clock: wrap('<circle cx="8" cy="8" r="5.6"/><path d="M8 5v3.2l2 1.3"/>'),
  calendar: wrap('<rect x="2.4" y="3.4" width="11.2" height="10.2" rx="1.8"/><path d="M2.4 6.6h11.2M5.6 2v2.2M10.4 2v2.2"/>'),
  coin: wrap('<circle cx="8" cy="8" r="5.6"/><path d="M8 5.2v5.6M6.3 6.6h3.4M6.3 9.4h3.4"/>'),
  brain: wrap('<path d="M6.2 3.2a2 2 0 0 0-2 2 2 2 0 0 0-.9 3.4A2.1 2.1 0 0 0 4.6 12a2 2 0 0 0 3.4.6V4.4a2 2 0 0 0-1.8-1.2z"/><path d="M9.8 3.2a2 2 0 0 1 2 2 2 2 0 0 1 .9 3.4A2.1 2.1 0 0 1 11.4 12a2 2 0 0 1-3.4.6"/>'),
  tools: wrap('<path d="M9.6 2.6a3 3 0 0 0 3.8 3.9l-6 6-2.6-2.6 6-6a3 3 0 0 0-1.2-1.3z"/><path d="M3.4 12.6l1.6-1.6"/>'),
  chat: wrap('<path d="M13.4 9.2a2 2 0 0 1-2 2H5.6L2.8 13.4V4a2 2 0 0 1 2-2h6.6a2 2 0 0 1 2 2z"/>'),
  terminal: wrap('<rect x="2.2" y="3.2" width="11.6" height="9.6" rx="1.8"/><path d="M5 7l1.8 1.6L5 10.2"/><path d="M8.6 10.4h2.6"/>'),
  database: wrap('<ellipse cx="8" cy="4.4" rx="5.2" ry="1.9"/><path d="M2.8 4.4v7.2c0 1 2.3 1.9 5.2 1.9s5.2-.9 5.2-2V4.4"/><path d="M2.8 8c0 1 2.3 1.9 5.2 1.9s5.2-.9 5.2-1.9"/>'),
  info: wrap('<circle cx="8" cy="8" r="5.6"/><path d="M8 7.4v3.4"/><path d="M8 5.2h.01"/>'),
  chevron: wrap('<path d="M6 4l4 4-4 4"/>'),
  down: wrap('<path d="M4 6l4 4 4-4"/>'),
  up: wrap('<path d="M4 10l4-4 4 4"/>'),
  spark: wrap('<path d="M8 2.4l1.5 3.6L13 7.5l-3.5 1.5L8 12.6 6.5 9 3 7.5l3.5-1.5z"/>'),
  filter: wrap('<path d="M2.6 3.4h10.8L9.2 8.3v4.3l-2.4 1V8.3z"/>'),
  external: wrap('<path d="M9.4 2.6h4v4"/><path d="M13.4 2.6 7.6 8.4"/><path d="M11.6 9.6v2.4a1.4 1.4 0 0 1-1.4 1.4H3.8a1.4 1.4 0 0 1-1.4-1.4V5.6a1.4 1.4 0 0 1 1.4-1.4H6"/>'),
};

export function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c =>
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;',
  );
}
