// Production Xbox route contract; legacy bench/editor limits stay separate.
export const XBOX_ROUTE_LIMITS = Object.freeze({ coordinateMm: 100000, taughtMm: 200000, closureMm: 100000, points: 32, metricMm: 200000 });
export const XBOX_ROUTE_MAP_LIMITS = Object.freeze({ minRadius: .25, maxRadius: 200, maxCenter: 250 });
export function taughtRouteLengthMm(points) {
  return points.reduce((length, point, index) => index ? length + Math.hypot(point[0] - points[index - 1][0], point[1] - points[index - 1][1]) : 0, 0);
}
