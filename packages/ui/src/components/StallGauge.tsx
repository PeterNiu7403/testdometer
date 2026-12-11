import { computeStallRatio, type ActiveSuite } from '@testdometer/protocol';
import { useI18n } from '../i18n/useLocale';
import { formatIdleSec } from '../lib/format';

interface StallGaugeProps {
  suite: ActiveSuite;
  nowMs: number;
  compact?: boolean;
}

export function StallGauge({ suite, nowMs, compact = false }: StallGaugeProps) {
  const { t } = useI18n();
  const assessment = computeStallRatio(suite, nowMs);
  const size = compact ? 26 : 34;
  const stroke = compact ? 2.6 : 3;
  const r = (size - stroke * 2) / 2;
  const circumference = 2 * Math.PI * r;

  // Fill ratio based on timeoutSec (or warnSec if no timeout configured, or 60s baseline)
  const effectiveRatio =
    assessment.timeoutSec || assessment.warnSec
      ? Math.max(0.05, Math.min(1, assessment.ratio))
      : Math.max(0.05, Math.min(1, assessment.idleSec / 60));

  const dashOffset = circumference * (1 - effectiveRatio);

  const isCritical =
    assessment.level === 'stalled' ||
    (assessment.timeoutSec !== null && assessment.ratio >= 0.8);
  const isWarning = !isCritical && assessment.level === 'warning';

  const strokeColor = isCritical
    ? 'var(--td-crimson)'
    : isWarning
      ? 'var(--td-amber)'
      : 'var(--td-emerald)';

  const textClass = isCritical
    ? 'text-rose-600 dark:text-rose-400'
    : isWarning
      ? 'text-amber-700 dark:text-amber-400'
      : 'td-text-muted';

  const tooltip = [
    t('stall.tooltipIdle', { time: formatIdleSec(assessment.idleSec) }),
    assessment.warnSec ? t('stall.tooltipWarn', { sec: assessment.warnSec }) : null,
    assessment.timeoutSec ? t('stall.tooltipTimeout', { sec: assessment.timeoutSec }) : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div
      className="relative inline-flex shrink-0 items-center justify-center"
      style={{ width: size, height: size }}
      title={tooltip}
      aria-label={tooltip}
    >
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${size} ${size}`}
        className={`-rotate-90 ${isCritical ? 'animate-pulse' : ''}`}
      >
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke="currentColor"
          strokeOpacity="0.14"
          strokeWidth={stroke}
        />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke={strokeColor}
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          style={{
            transition: 'stroke-dashoffset 350ms linear, stroke 240ms ease',
          }}
        />
      </svg>
      <span
        className={`pointer-events-none absolute font-mono tabular-nums leading-none ${
          compact ? 'text-[8px]' : 'text-[9px]'
        } font-semibold ${textClass}`}
      >
        {Math.min(999, Math.round(assessment.idleSec))}s
      </span>
    </div>
  );
}
