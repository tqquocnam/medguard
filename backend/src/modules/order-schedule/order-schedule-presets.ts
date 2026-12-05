import { batchedLabCodes, type Duration, type Settings } from "./order-schedule.js";

// Minute ranges observed in the iCheck export for 30/11/2026.
const ranges: Record<string, readonly [number, number]> = {
  "02.0112.0004": [5, 5],
  "18.0001.0001": [2, 2],
  "18.0015.0001": [2, 2],
  "18.0018.0001": [2, 2],
  "18.0043.0001": [2, 2],
  "18.0044.0001": [2, 2],
  "18.0045.0004": [5, 5],
  "18.0052.0004": [5, 5],
  "18.0054.0001": [2, 2],
  "18.0072.0028": [1, 1],
  "18.0086.0029": [2, 2],
  "18.0091.0029": [2, 2],
  "18.0104.0029": [2, 2],
  "18.0107.0029": [2, 2],
  "18.0112.0029": [2, 2],
  "18.0115.0029": [2, 2],
  "18.0119.0028": [1, 1],
  "03.18": [5, 5],
  "15.28": [5, 5],
  // The iCheck rows are point timestamps. XML3 in the MedGuard export
  // shows 2–3 minutes from performance to result for this service.
  "20.0013.2048": [2, 3],
  "21.0014.1778": [15, 15],
  "23.0206.1596": [14, 19],
  "23.0244.1544": [14, 19],
  "24.0183.1637": [14, 19],
  "24.0187.1637": [14, 18],
  "24.0296.1717": [14, 19],
};

export function automaticSettings(): Settings {
  const durations: Record<string, Duration> = Object.fromEntries(
    Object.entries(ranges).map(([code, [min, max]]) => [code, { min, max }]),
  );
  // The sample used 14–19 minutes. Extend the window so a full batch
  // can have distinct result minutes as required by this scheduler.
  for (const code of batchedLabCodes) {
    durations[code] = { min: 14, max: 14 + batchedLabCodes.size - 1 };
  }
  return { examMinutes: 5, defaultDuration: { min: 5, max: 10 }, durations };
}
