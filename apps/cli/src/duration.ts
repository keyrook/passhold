/**
 * Human-friendly duration parsing for CLI flags (`--expires`, `--session`).
 * Accepts `<n>m` (minutes), `<n>h` (hours), `<n>d` (days), and optionally
 * `<n>s` (seconds).
 */
import { CliError } from './reference.js';

const UNIT_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

export interface DurationBounds {
  minMs?: number;
  maxMs?: number;
  /** Flag label for error messages, e.g. `--expires`. */
  flag?: string;
}

/** Parses a compact duration string like `15m`, `1h`, `24h`, `7d` into milliseconds. */
export function parseDurationMs(raw: string, bounds: DurationBounds = {}): number {
  const label = bounds.flag ?? '--expires';
  const match = /^\s*(\d+)\s*([smhd])\s*$/i.exec(raw);
  if (!match) {
    throw new CliError(`${label} must be a duration such as 15m, 1h, 24h, or 7d.`);
  }
  const amount = Number(match[1]);
  const unit = match[2]!.toLowerCase();
  const ms = amount * UNIT_MS[unit]!;
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new CliError(`${label} must be greater than zero.`);
  }
  if (bounds.minMs !== undefined && ms < bounds.minMs) {
    throw new CliError(`${label} is too short (minimum ${formatDurationShort(bounds.minMs)}).`);
  }
  if (bounds.maxMs !== undefined && ms > bounds.maxMs) {
    throw new CliError(`${label} is too long (maximum ${formatDurationShort(bounds.maxMs)}).`);
  }
  return ms;
}

/** Formats milliseconds as a compact human label (`15m`, `1h`, `7d`). */
export function formatDurationShort(ms: number): string {
  if (ms % 86_400_000 === 0) return `${ms / 86_400_000}d`;
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  return `${Math.round(ms / 1_000)}s`;
}
