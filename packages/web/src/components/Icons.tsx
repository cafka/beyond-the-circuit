/*
 * Icon paths and circuit illustration adapted from Inside the Circuit (board-library/index.html),
 * https://github.com/cafka/inside-the-circuit-demo — MIT License.
 */
import type { ReactNode } from "react";

export type IconName = "chip" | "camera" | "arrow" | "book" | "grid" | "back" | "home" | "close" | "plus" | "info" | "flask";

const PATHS: Record<IconName, ReactNode> = {
  chip: (
    <>
      <rect x="5" y="5" width="14" height="14" rx="3" />
      <rect x="9" y="9" width="6" height="6" rx="1" />
      <path d="M9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3" />
    </>
  ),
  camera: (
    <>
      <path d="M8 5 9.5 3h5L16 5h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z" />
      <circle cx="12" cy="13" r="4" />
    </>
  ),
  arrow: <path d="M4 12h16m-6-6 6 6-6 6" />,
  book: <path d="M12 5C8 2 3 3 2 4v16c3-2 7-1 10 1 3-2 7-3 10-1V4c-3-2-7-1-10 1Zm0 0v16" />,
  grid: (
    <>
      <rect x="3" y="3" width="7" height="7" rx="1.5" />
      <rect x="14" y="3" width="7" height="7" rx="1.5" />
      <rect x="3" y="14" width="7" height="7" rx="1.5" />
      <rect x="14" y="14" width="7" height="7" rx="1.5" />
    </>
  ),
  back: <path d="M20 12H4m6-6-6 6 6 6" />,
  home: <path d="m3 10 9-7 9 7M5 9v12h5v-7h4v7h5V9" />,
  close: <path d="m6 6 12 12M6 18 18 6" />,
  plus: <path d="M5 12h14M12 5v14" />,
  info: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v6m0-10v.1" />
    </>
  ),
  /** Interactive book (experiments) available for this board. */
  flask: (
    <>
      <path d="M9 3h6M10 3v6.2L4.6 18.4A2 2 0 0 0 6.3 21.5h11.4a2 2 0 0 0 1.7-3.1L14 9.2V3" />
      <path d="M7.2 15h9.6" />
    </>
  ),
};

export function Icon({ name, small = false }: { name: IconName; small?: boolean }) {
  return (
    <svg className={small ? "icon small" : "icon"} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      {PATHS[name]}
    </svg>
  );
}

/** Decorative circuit illustration used on the home composition. */
export function CircuitArt() {
  return (
    <svg viewBox="0 0 640 360" fill="none" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="btc-trace-gradient" x1="70" y1="80" x2="540" y2="300" gradientUnits="userSpaceOnUse">
          <stop stopColor="#3c76e6" />
          <stop offset=".55" stopColor="#397cbd" />
          <stop offset="1" stopColor="#45aa88" />
        </linearGradient>
        <radialGradient id="btc-chip-glow">
          <stop stopColor="#b6d4f8" stopOpacity=".7" />
          <stop offset="1" stopColor="#c4e5de" stopOpacity="0" />
        </radialGradient>
      </defs>
      <circle cx="328" cy="176" r="177" fill="url(#btc-chip-glow)" />
      <g stroke="url(#btc-trace-gradient)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
        <path d="M15 104h118l56 56h60M60 67h120l55 55h34M8 221h105l56-36h80M56 275h108l62-62h26M120 320h67l76-76v-22M310 20v68m-35-35v35m70-50v50M391 140h76l56-56h96M391 173h116l37-37h83M393 205h58l61 61h112M373 238l58 58h118M310 267v73m35-73v42m-70-42v57" />
      </g>
      <g fill="#f0c75c">
        <circle cx="60" cy="67" r="7" />
        <circle cx="619" cy="84" r="6" />
        <circle cx="310" cy="340" r="7" />
      </g>
      <g fill="#4aa58c">
        <circle cx="15" cy="104" r="5" />
        <circle cx="56" cy="275" r="6" />
        <circle cx="624" cy="266" r="5" />
        <circle cx="345" cy="38" r="5" />
      </g>
      <g transform="translate(247 94)">
        <rect x="-9" y="-9" width="151" height="177" rx="36" fill="#e6eef8" stroke="#bfd1eb" />
        <rect width="133" height="159" rx="28" fill="#f5f8fd" stroke="#a6c0e2" />
        <rect x="25" y="37" width="83" height="83" rx="20" fill="#2a61ba" />
        <path d="M53 25v12m27-12v12M53 120v14m27-14v14M12 63h13M12 91h13m83-28h13m-13 28h13" stroke="#568ccf" strokeWidth="4" strokeLinecap="round" />
        <rect x="46" y="58" width="41" height="41" rx="10" stroke="#e0edff" strokeWidth="3" />
        <path d="m59 78 6 6 11-13" stroke="#f2cf68" strokeWidth="3" strokeLinecap="round" />
      </g>
      <g fill="#6f9cc9" opacity=".4">
        <circle cx="152" cy="51" r="2" />
        <circle cx="485" cy="328" r="3" />
        <circle cx="546" cy="52" r="2" />
        <circle cx="97" cy="155" r="3" />
      </g>
    </svg>
  );
}
