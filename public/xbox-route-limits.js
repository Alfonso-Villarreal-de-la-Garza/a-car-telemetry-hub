// Production Xbox route contract; legacy bench/editor limits stay separate.
export const XBOX_ROUTE_LIMITS = Object.freeze({ coordinateMm: 100000, taughtMm: 200000, closureMm: 100000, points: 32, metricMm: 400000 });
export const XBOX_ROUTE_MAP_LIMITS = Object.freeze({ minRadius: .25, maxRadius: 200, maxCenter: 250 });
// N1 is observational and has no policy/owner field. Legacy command bounds
// stay independent, including PATH_CFG's 120 mm/s maximum.
export const NAVIGATION_RPM_MILLI_MAX = 264000;
export function taughtRouteLengthMm(points) {
  return points.reduce((length, point, index) => index ? length + Math.hypot(point[0] - points[index - 1][0], point[1] - points[index - 1][1]) : 0, 0);
}
