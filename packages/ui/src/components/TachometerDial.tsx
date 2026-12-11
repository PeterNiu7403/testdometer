import { useI18n } from '../i18n/useLocale';
import type { RunHealthTone } from '../lib/format';

interface TachometerDialProps {
  progress: number; // 0..100
  tone: RunHealthTone;
  isRunning?: boolean;
  size?: 'xs' | 'sm' | 'md' | 'lg';
  showReadout?: boolean;
  className?: string;
}

const SIZE_PX: Record<NonNullable<TachometerDialProps['size']>, number> = {
  xs: 28,
  sm: 36,
  md: 48,
  lg: 96,
};

const TONE_COLOR: Record<RunHealthTone, string> = {
  idle: 'var(--td-text-muted)',
  running: 'var(--td-sky)',
  warning: 'var(--td-amber)',
  idle_grace: 'var(--td-amber)',
  failed: 'var(--td-crimson)',
  aborted: 'var(--td-amber)',
  passed: 'var(--td-emerald)',
};

function polarToCartesian(cx: number, cy: number, r: number, angleDeg: number) {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return {
    x: cx + r * Math.cos(rad),
    y: cy + r * Math.sin(rad),
  };
}

function describeArc(cx: number, cy: number, r: number, startAngle: number, endAngle: number) {
  const start = polarToCartesian(cx, cy, r, startAngle);
  const end = polarToCartesian(cx, cy, r, endAngle);
  const largeArcFlag = endAngle - startAngle <= 180 ? '0' : '1';
  return `M ${start.x.toFixed(2)} ${start.y.toFixed(2)} A ${r} ${r} 0 ${largeArcFlag} 1 ${end.x.toFixed(2)} ${end.y.toFixed(2)}`;
}

// 240-degree sweep from -120deg (bottom-left) to +120deg (bottom-right) relative to 12 o'clock
const START_ANGLE = -120;
const SWEEP_DEG = 240;
const END_ANGLE = START_ANGLE + SWEEP_DEG;

export function TachometerDial({
  progress,
  tone,
  isRunning = false,
  size = 'sm',
  showReadout = false,
  className = '',
}: TachometerDialProps) {
  const { t } = useI18n();
  const px = SIZE_PX[size];
  const clamped = Math.max(0, Math.min(100, Number.isFinite(progress) ? progress : 0));
  const accent = TONE_COLOR[tone];

  const cx = 50;
  const cy = 52;
  const radius = 36;
  const arcLength = (2 * Math.PI * radius * SWEEP_DEG) / 360;
  const dashOffset = arcLength * (1 - clamped / 100);
  const needleAngle = START_ANGLE + (clamped / 100) * SWEEP_DEG;

  const trackPath = describeArc(cx, cy, radius, START_ANGLE, END_ANGLE);
  const tickCount = size === 'lg' ? 12 : 8;
  const ticks = Array.from({ length: tickCount + 1 }, (_, i) => {
    const angle = START_ANGLE + (i / tickCount) * SWEEP_DEG;
    const isMajor = i % (size === 'lg' ? 3 : 2) === 0;
    const outer = polarToCartesian(cx, cy, radius + 5, angle);
    const inner = polarToCartesian(cx, cy, radius + (isMajor ? 0.5 : 2.5), angle);
    return { outer, inner, isMajor, index: i };
  });

  return (
    <div
      className={`relative inline-flex shrink-0 items-center justify-center ${className}`}
      style={{ width: px, height: px }}
      aria-label={t('tacho.aria', { pct: clamped })}
    >
      <svg
        viewBox="0 0 100 100"
        width={px}
        height={px}
        className="overflow-visible"
        role="img"
        aria-hidden="true"
      >
        {/* Subtle delicate outer ring glow when running (keeps dial crisp open-arc at 0%) */}
        {isRunning && (
          <circle
            cx={cx}
            cy={cy}
            r={radius + 1.5}
            fill="none"
            stroke={accent}
            strokeWidth="1.5"
            strokeOpacity="0.28"
            className="animate-tacho-breathe"
          />
        )}

        {/* Outer calibrated ticks */}
        {ticks.map((tick) => (
          <line
            key={tick.index}
            x1={tick.inner.x}
            y1={tick.inner.y}
            x2={tick.outer.x}
            y2={tick.outer.y}
            stroke="currentColor"
            strokeOpacity={tick.isMajor ? 0.34 : 0.16}
            strokeWidth={tick.isMajor ? 2.2 : 1.4}
            strokeLinecap="round"
          />
        ))}

        {/* Track arc */}
        <path
          d={trackPath}
          fill="none"
          stroke="currentColor"
          strokeOpacity="0.14"
          strokeWidth={size === 'xs' ? 8 : 6.5}
          strokeLinecap="round"
        />

        {/* Active progress arc */}
        <path
          d={trackPath}
          fill="none"
          stroke={accent}
          strokeWidth={size === 'xs' ? 8 : 6.5}
          strokeLinecap="round"
          strokeDasharray={arcLength}
          strokeDashoffset={dashOffset}
          style={{
            transition: 'stroke-dashoffset 420ms cubic-bezier(0.22, 1, 0.36, 1), stroke 260ms ease',
          }}
        />

        {/* Precision needle */}
        <g
          transform={`rotate(${needleAngle.toFixed(1)} ${cx} ${cy})`}
          style={{
            transition: 'transform 420ms cubic-bezier(0.22, 1, 0.36, 1)',
          }}
        >
          <line
            x1={cx}
            y1={cy + 4}
            x2={cx}
            y2={cy - 27}
            stroke={accent}
            strokeWidth={size === 'xs' ? 4 : 3.2}
            strokeLinecap="round"
          />
        </g>

        {/* Center pivot cap */}
        <circle cx={cx} cy={cy} r={size === 'xs' ? 6 : 5} fill="var(--td-text)" />
        <circle cx={cx} cy={cy} r={size === 'xs' ? 2.5 : 2} fill="var(--td-panel)" />

        {/* Optional digital readout at bottom aperture for large dials */}
        {showReadout && (
          <text
            x={cx}
            y={86}
            textAnchor="middle"
            fill="var(--td-text-secondary)"
            fontSize="14"
            fontWeight="600"
            fontFamily="var(--td-font-mono)"
            className="tabular-nums"
          >
            {clamped}%
          </text>
        )}
      </svg>
    </div>
  );
}
