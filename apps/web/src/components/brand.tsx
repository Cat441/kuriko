import { useId, type CSSProperties } from "react";

/*
 * Kuriko's brand pieces, matching the marketing site (UseKuriko/kuriko-site). Everything animates
 * with CSS (globals.css), so it works without JavaScript and respects reduced motion.
 */

export const KURIKO_COLORS = { circle: "#ff2e88", triangle: "#ff8a00", square: "#2f5bff" } as const;

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");
const VIEWBOX = { square: "0 0 64 64", tight: "11 8.6 42 45.4" } as const;

/**
 * The mark: the three brand shapes after they've fallen into a stable pile. Keep the geometry in
 * sync with src/app/icon.svg and the site's kuriko-logo.tsx.
 */
export function KurikoMark({ className, animated = false, crop = "square" }: { className?: string; animated?: boolean; crop?: keyof typeof VIEWBOX }) {
  return (
    <svg viewBox={VIEWBOX[crop]} className={cx(animated && "kuriko-drop", className)} aria-hidden>
      <rect data-piece="square" x="30.5" y="31.59" width="22" height="22" rx="2.5" fill={KURIKO_COLORS.square} />
      <circle data-piece="circle" cx="20" cy="45.09" r="8.5" fill={KURIKO_COLORS.circle} />
      <path
        data-piece="triangle"
        d="M13.5 37.17 L38.48 26.91 L17.11 10.41 Z"
        fill={KURIKO_COLORS.triangle}
        stroke={KURIKO_COLORS.triangle}
        strokeWidth="2.4"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Mark plus lowercase wordmark. Scales with font size. */
export function KurikoLogo({ className, animated = false }: { className?: string; animated?: boolean }) {
  return (
    <span className={cx("inline-flex items-end gap-[0.24em] font-semibold tracking-[-0.04em]", className)} aria-label="Kuriko">
      {/* Nudged up so the pile's "ground" sits on the text baseline (measured against Geist). */}
      <KurikoMark animated={animated} crop="tight" className="relative -top-[0.135em] h-[1.12em] w-auto shrink-0" />
      <span className="leading-none" aria-hidden>
        kuriko
      </span>
    </span>
  );
}

/** A hand-drawn underline in the brand pink that draws itself in. */
export function ScribbleUnderline({ className, delay = "0.5s" }: { className?: string; delay?: string }) {
  return (
    <svg viewBox="0 0 300 24" preserveAspectRatio="none" className={className} fill="none" aria-hidden>
      <path
        className="kuriko-draw"
        style={{ "--d": delay } as CSSProperties}
        pathLength={1}
        d="M4 15 C 60 7, 120 6, 180 10 S 270 15, 296 8 M 30 19 C 100 13, 190 13, 262 17"
        stroke={KURIKO_COLORS.circle}
        strokeWidth="4"
        strokeLinecap="round"
      />
    </svg>
  );
}

// The three shapes, hand-drawn: a wobbly outline plus a zigzag "scribble" fill clipped to each.
function zigzag() {
  const pts: string[] = [];
  for (let i = 0; i < 22; i++) {
    const x = -30 + i * 8 + Math.sin(i * 1.7) * 1.5;
    const y = i % 2 === 0 ? -20 + Math.cos(i) * 4 : 140 + Math.sin(i) * 4;
    pts.push(`${i === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`);
  }
  return pts.join(" ");
}
const SCRIBBLE = zigzag();
const SHAPES = [
  { color: KURIKO_COLORS.circle, clip: <circle cx="60" cy="60" r="42" />, outline: "M60 17 C85 15 104 35 103 60 C102 86 82 104 58 103 C33 102 16 84 17 58 C18 34 36 19 66 19", angle: -35 },
  { color: KURIKO_COLORS.triangle, clip: <polygon points="60,14 108,100 12,98" />, outline: "M60 13 L109 101 L11 97 L58 15 L64 22", angle: 30 },
  { color: KURIKO_COLORS.square, clip: <rect x="16" y="16" width="88" height="88" />, outline: "M16 18 L104 15 L106 103 L14 105 L17 14 L22 13", angle: -60 },
];

export function ScribbleShapes({ className }: { className?: string }) {
  const id = useId();
  return (
    <svg viewBox="0 0 380 120" className={className} fill="none" aria-hidden>
      <defs>
        {SHAPES.map((s, i) => (
          <clipPath key={i} id={`${id}-${i}`}>
            {s.clip}
          </clipPath>
        ))}
      </defs>
      {SHAPES.map((s, i) => (
        <g key={i} transform={`translate(${i * 130} 0)`}>
          <g clipPath={`url(#${id}-${i})`}>
            <path
              className="kuriko-draw"
              style={{ "--d": `${0.2 + i * 0.15}s` } as CSSProperties}
              pathLength={1}
              d={SCRIBBLE}
              transform={`rotate(${s.angle} 60 60)`}
              stroke={s.color}
              strokeWidth="7"
              strokeLinecap="round"
              strokeLinejoin="round"
              opacity="0.95"
            />
          </g>
          <path
            className="kuriko-draw"
            style={{ "--d": `${i * 0.15}s` } as CSSProperties}
            pathLength={1}
            d={s.outline}
            stroke={s.color}
            strokeWidth="5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </g>
      ))}
    </svg>
  );
}

/** A headline whose words arrive one at a time, in the hand-drawn display face. */
export function WriteOn({ children, className, delay = "0.15s" }: { children: string; className?: string; delay?: string }) {
  const words = children.split(" ");
  return (
    <h1 className={cx("font-display", className)} aria-label={children}>
      {words.map((w, i) => (
        <span key={i} aria-hidden>
          <span className="kuriko-word" style={{ "--i": i, "--d": delay } as CSSProperties}>
            {w}
          </span>
          {i < words.length - 1 && " "}
        </span>
      ))}
    </h1>
  );
}
