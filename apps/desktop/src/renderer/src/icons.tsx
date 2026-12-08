import type { JSX } from 'react';

/** Original line icons drawn for Bonnie on a 16×16 grid. */
const paths = {
  sidebar: 'M2.5 3.5h11a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1ZM6 3.5v9M3.3 6h1M3.3 8h1',
  back: 'M9.8 3.2 5 8l4.8 4.8',
  forward: 'M6.2 3.2 11 8l-4.8 4.8',
  reload: 'M13 8a5 5 0 1 1-1.6-3.7M13 2.6v2.6h-2.6',
  stop: 'M4 4l8 8M12 4l-8 8',
  plus: 'M8 3v10M3 8h10',
  close: 'M4.5 4.5l7 7M11.5 4.5l-7 7',
  overview: 'M2.5 2.5h4.5v4.5H2.5zM9 2.5h4.5v4.5H9zM2.5 9h4.5v4.5H2.5zM9 9h4.5v4.5H9z',
  share: 'M8 10V2.2M5.3 4.6 8 2l2.7 2.6M4.5 7.5h-1v6h9v-6h-1',
  lock: 'M4.5 7.5h7v5.5h-7zM6 7.5V5.6a2 2 0 0 1 4 0v1.9',
  warn: 'M8 2.5 14 13H2zM8 6.5v3M8 11.2v.3',
  search: 'M7 11.5a4.5 4.5 0 1 1 0-9 4.5 4.5 0 0 1 0 9ZM10.3 10.3 13.5 13.5',
  globe: 'M8 14A6 6 0 1 1 8 2a6 6 0 0 1 0 12ZM2 8h12M8 2c2 2 2 10 0 12M8 2c-2 2-2 10 0 12',
  star: 'm8 2.3 1.7 3.6 3.9.5-2.9 2.7.8 3.9L8 11.1 4.5 13l.8-3.9L2.4 6.4l3.9-.5z',
  bookmark: 'M4.5 2.5h7v11L8 10.8l-3.5 2.7z',
  history: 'M8 13.5A5.5 5.5 0 1 0 2.5 8M2.5 4.2V8h3.6M8 5v3.2l2.2 1.3',
  glasses: 'M1.8 9.5a2.4 2.4 0 1 0 4.8 0 2.4 2.4 0 0 0-4.8 0ZM9.4 9.5a2.4 2.4 0 1 0 4.8 0 2.4 2.4 0 0 0-4.8 0ZM6.6 9.2c.8-.7 2-.7 2.8 0M1.8 9.2 3 4.5M14.2 9.2 13 4.5',
  tabs: 'M2.5 5.5h11v7h-11zM4 5.5v-2h8v2',
  agent: 'M8 2.2v1.6M4 5h8a1.2 1.2 0 0 1 1.2 1.2v5A1.2 1.2 0 0 1 12 12.4H4a1.2 1.2 0 0 1-1.2-1.2v-5A1.2 1.2 0 0 1 4 5ZM6 8.2v1.2M10 8.2v1.2M1.4 8v2M14.6 8v2',
  menu: 'M3 5h10M3 8h10M3 11h10',
  download: 'M8 2.5v7.5M5 7.3 8 10.2l3-2.9M3 13h10',
  speaker: 'M2.5 6.3h2.2L8 3.5v9L4.7 9.7H2.5zM10.4 6a3 3 0 0 1 0 4M12 4.4a5.4 5.4 0 0 1 0 7.2',
  mute: 'M2.5 6.3h2.2L8 3.5v9L4.7 9.7H2.5zM10.5 6.2l3 3.6M13.5 6.2l-3 3.6',
  pin: 'M6 2.5h4l-.6 4 2.1 2.2H4.5l2.1-2.2zM8 8.7v4.8',
  chevronDown: 'M3.5 6 8 10.5 12.5 6',
  chevronRight: 'M6 3.5 10.5 8 6 12.5',
  minimize: 'M3.5 8h9',
  maximize: 'M3.5 3.5h9v9h-9z',
  shield: 'M8 2 13 4v4c0 3-2.2 5-5 6-2.8-1-5-3-5-6V4z',
  moon: 'M12.8 9.8A5.5 5.5 0 0 1 6.2 3.2 5.5 5.5 0 1 0 12.8 9.8Z',
  settings: 'M8 10.2a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4ZM8 1.8v1.7M8 12.5v1.7M1.8 8h1.7M12.5 8h1.7M3.6 3.6l1.2 1.2M11.2 11.2l1.2 1.2M3.6 12.4l1.2-1.2M11.2 4.8l1.2-1.2',
  eye: 'M1.5 8S4 3.8 8 3.8 14.5 8 14.5 8 12 12.2 8 12.2 1.5 8 1.5 8ZM8 9.8a1.8 1.8 0 1 0 0-3.6 1.8 1.8 0 0 0 0 3.6Z',
  play: 'M5 3.2 12.5 8 5 12.8z',
  pause: 'M5 3.5v9M11 3.5v9',
  trash: 'M3 4.5h10M6 4.5v-2h4v2M4.5 4.5l.6 9h5.8l.6-9',
  key: 'M10.2 7.8a3 3 0 1 0-2-2L2.5 11.5v2h2l1-1v-1.2h1.2l1-1V9z',
  puzzle: 'M6 2.5h3v2a1.2 1.2 0 1 0 2.4 0h2.1v3.4a1.4 1.4 0 1 0 0 2.6v3H9.6a1.3 1.3 0 1 0-2.6 0H2.5v-4a1.3 1.3 0 1 0 0-2.6V4.5H6z',
  check: 'm3 8.4 3.2 3.1L13 4.6',
  external: 'M9.5 2.5h4v4M13.5 2.5 8 8M11.5 9.5v4h-9v-9h4',
} as const;

export type IconName = keyof typeof paths;

export function Icon({ name, size = 16, filled = false }: { name: IconName; size?: number; filled?: boolean }): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth={1.3}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  );
}
