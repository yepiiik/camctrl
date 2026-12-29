export const TOTAL_LAPS = 1;
export const DEFAULT_RACE_SEED = 'RALLY-01';
export const IDLE_RPM = 950;
export const REDLINE_RPM = 7800;
export const LIMITER_RPM = 8150;
export const CLUTCH_SHIFT_THRESHOLD = 0.45;

// Gear indices: -1 = R, 0 = N, 1..6 = forward gears
export const GEAR_TOP_SPEED_KMH: Readonly<Record<number, number>> = {
  [-1]: 38,
  [0]: 0,
  [1]: 56,
  [2]: 94,
  [3]: 136,
  [4]: 178,
  [5]: 220,
  [6]: 264,
};
