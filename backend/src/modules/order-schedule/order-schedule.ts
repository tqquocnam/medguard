import { randomInt } from "node:crypto";

export type Duration = { min: number; max: number };
export type Settings = {
  examMinutes: number;
  defaultDuration: Duration;
  durations: Record<string, Duration>;
};
export type Visit = {
  id: string;
  visitCode: string;
  patientCode: string | null;
  name: string | null;
  workDate: string;
  arrival: string;
  departure: string;
};
export type Order = {
  visitId: string;
  kind: "exam" | "service" | "drug";
  code: string;
  name: string;
  doctor: string;
  performer: string;
  machine: string;
  originalOrder: string | null;
  originalStart: string | null;
  originalResult: string | null;
};
export type Slot = {
  kind: Order["kind"] | "indication";
  code: string;
  name: string;
  doctor: string;
  staff: string;
  machine: string;
  start: number;
  end: number;
  originalOrder: string | null;
  originalStart: string | null;
  originalResult: string | null;
};
export type ScheduledVisit = Visit & { slots: Slot[]; reason?: string; originalDeparture?: string };
export type Shift = { staffId: string; codes: string[]; start: string; end: string };

export const minuteLabel = (minute: number) =>
  [Math.floor(minute / 60), minute % 60].map((value) => String(value).padStart(2, "0")).join(":");

export const batchedLabCodes = new Set([
  "22.0120.1370", // Tổng phân tích tế bào máu ngoại vi
  "23.0003.1494", // Acid uric
  "23.0019.1493", // ALT
  "23.0020.1493", // AST
  "23.0041.1506", // Cholesterol toàn phần
  "23.0051.1494", // Creatinin
  "23.0058.1487", // Điện giải đồ
  "23.0075.1494", // Glucose
  "23.0077.1518", // GGT
  "23.0083.1523", // HbA1c
  "23.0084.1506", // HDL-C
  "23.0158.1506", // Triglycerid
  "23.0166.1494", // Urê máu
]);

// These tests also have a turnaround interval in the iCheck sample,
// but are scheduled separately from the blood chemistry batch.
const separateLabCodes = new Set([
  "23.0206.1596", // Tổng phân tích nước tiểu
  "24.0296.1717", // Toxocara
  "24.0183.1637", // Dengue NS1Ag
  "24.0187.1637", // Dengue IgM/IgG
]);

export function isLabTurnaround(code: string): boolean {
  return batchedLabCodes.has(code) || separateLabCodes.has(code);
}

const ECG_CODE = "21.0014.1778";

const staffCode = (value: string) => value.replace(/\s+/g, "").toLowerCase();
const staffCodes = (value: string) => value.split(/[;|,]+/).map(staffCode).filter(Boolean);

function minutes(value: string) {
  const [hour, minute] = value.split(":").map(Number);
  return hour * 60 + minute;
}

function importedMinute(value: string | null) {
  const raw = value?.trim() ?? "";
  const compact = raw.match(/^\d{8}(\d{2})(\d{2})/);
  if (compact) return Number(compact[1]) * 60 + Number(compact[2]);
  const clock = raw.match(/^(\d{1,2}):(\d{2})/);
  return clock ? Number(clock[1]) * 60 + Number(clock[2]) : null;
}

function importedDuration(order: Order) {
  const start = importedMinute(order.originalStart);
  const end = importedMinute(order.originalResult);
  return start !== null && end !== null && end >= start ? end - start : null;
}

export function findOrderingExam(
  exams: Slot[], order: Pick<Order, "doctor" | "originalOrder">, staffByCode?: ReadonlyMap<string, string>,
) {
  const identity = (code: string) => staffByCode?.get(code) ?? code;
  const codes = new Set(staffCodes(order.doctor).map(identity));
  const matching = exams.filter(({ staff }) => staffCodes(staff).some((code) => codes.has(identity(code))));
  const orderedAt = importedMinute(order.originalOrder);
  let selected: Slot | undefined;
  let latest = -1;
  for (const exam of matching) {
    const minute = importedMinute(exam.originalOrder ?? exam.originalStart);
    if (orderedAt !== null && minute !== null && minute <= orderedAt && minute > latest) {
      latest = minute;
      selected = exam;
    }
  }
  return selected ?? matching[0];
}

export function createAutomaticSchedule(
  visits: Visit[],
  orders: Order[],
  shifts: Shift[],
  settings: Settings,
  draw: (min: number, max: number) => number = randomInt,
): ScheduledVisit[] {
  const count = (schedule: ScheduledVisit[]) => schedule.filter((visit) => !visit.reason).length;
  let best = createSchedule(visits, orders, shifts, settings, draw);
  let bestOrder = visits;
  let bestCount = count(best);
  let bestOrders = orders;
  if (bestCount === visits.length) return best;

  const deadlineFirst = [...visits].sort((a, b) =>
    minutes(a.departure) - minutes(b.departure) || minutes(a.arrival) - minutes(b.arrival),
  );
  const compactDraw = (min: number, _max: number) => min;

  // Only accept an improvement to the complete schedule. Each attempt
  // reserves resources from scratch with the same deadlines and shifts.
  function tryOrder(
    orderedVisits: Visit[], durationDraw = compactDraw, candidateOrders = bestOrders,
    preferOriginalServiceStart = true,
  ) {
    const candidate = createSchedule(
      orderedVisits, candidateOrders, shifts, settings, durationDraw, [], undefined, preferOriginalServiceStart,
    );
    const candidateCount = count(candidate);
    if (candidateCount <= bestCount) return;
    best = candidate;
    bestOrder = orderedVisits;
    bestOrders = candidateOrders;
    bestCount = candidateCount;
  }

  tryOrder(deadlineFirst, draw);
  if (bestCount < visits.length) tryOrder(deadlineFirst);
  if (bestCount < visits.length) tryOrder(visits);

  if (bestCount < visits.length) {
    const ecgFirst = [...orders.filter(({ kind, code }) => kind === "service" && code === ECG_CODE),
      ...orders.filter(({ kind, code }) => kind !== "service" || code !== ECG_CODE)];
    const sourceEcgStarts = new Map<string, number>();
    for (const order of ecgFirst) {
      if (order.kind !== "service" || order.code !== ECG_CODE) continue;
      const start = importedMinute(order.originalStart);
      if (start !== null) sourceEcgStarts.set(order.visitId, Math.min(start, sourceEcgStarts.get(order.visitId) ?? start));
    }
    const sourceFirst = [...deadlineFirst].sort((a, b) =>
      (sourceEcgStarts.get(a.id) ?? 1440) - (sourceEcgStarts.get(b.id) ?? 1440),
    );
    tryOrder(sourceFirst, compactDraw, ecgFirst);
    if (bestCount < visits.length) tryOrder(deadlineFirst, compactDraw, ecgFirst, false);
    if (bestCount < visits.length) tryOrder(visits, compactDraw, ecgFirst, false);
  }

  const unresolved = new Set(best.filter(({ reason }) => reason).map(({ id }) => id));
  const retryVisits = deadlineFirst.filter(({ id }) => unresolved.has(id)).slice(0, 6);
  for (const visit of retryVisits) {
    if (bestCount === visits.length) break;
    if (!best.some((entry) => entry.id === visit.id && entry.reason)) continue;
    const prioritized = [visit, ...bestOrder.filter(({ id }) => id !== visit.id)];
    const visitOrders = bestOrders.filter(({ visitId }) => visitId === visit.id);
    const failureReason = best.find((entry) => entry.id === visit.id)?.reason ?? "";
    const failedService = visitOrders.find((order) =>
      order.kind === "service" && failureReason.includes(order.name),
    );
    const promoteFailedService = (candidateOrders: Order[]) => {
      if (!failedService) return candidateOrders;
      const visitServices = candidateOrders.filter((order) =>
        order.visitId === visit.id && order.kind === "service",
      );
      if (!visitServices.includes(failedService)) return candidateOrders;
      const reordered = [failedService, ...visitServices.filter((order) => order !== failedService)];
      let index = 0;
      return candidateOrders.map((order) =>
        order.visitId === visit.id && order.kind === "service" ? reordered[index++] : order,
      );
    };
    if (failedService) {
      tryOrder(prioritized, compactDraw, promoteFailedService(bestOrders));
    }
    const ecgOrders = visitOrders.filter(({ kind, code }) => kind === "service" && code === ECG_CODE);
    const echoOrders = visitOrders.filter(({ kind, code }) => kind === "service" && code === "18.0052.0004");
    const preferredOrders = ecgOrders.length && echoOrders.length
      ? [[...ecgOrders, ...echoOrders], [...echoOrders, ...ecgOrders], ecgOrders]
      : [ecgOrders];
    for (const preferred of preferredOrders) {
      if (bestCount === visits.length || !preferred.length) break;
      const moved = new Set(preferred);
      tryOrder(prioritized, compactDraw, [...preferred, ...bestOrders.filter((order) => !moved.has(order))]);
    }
    function ecgLastOrders(echoFirst: boolean) {
      const other = bestOrders.filter((order) => !ecgOrders.includes(order)
        && (!echoFirst || !echoOrders.includes(order)));
      return [...(echoFirst ? echoOrders : []), ...other, ...ecgOrders];
    }

    if (bestCount < visits.length && ecgOrders.length && echoOrders.length) {
      tryOrder(prioritized, compactDraw, ecgLastOrders(false));
      if (bestCount < visits.length) tryOrder(prioritized, compactDraw, ecgLastOrders(true));
    }
    if (bestCount < visits.length) tryOrder(prioritized);
    if (!best.some((entry) => entry.id === visit.id && entry.reason)) continue;

    const doctors = new Set(visitOrders.filter(({ kind }) => kind === "exam")
      .flatMap(({ doctor }) => staffCodes(doctor)));
    const firstMinute = minutes(visit.arrival) + 1;
    const deadline = minutes(visit.departure);
    const targetStaff = new Set(visitOrders
      .filter(({ kind }) => kind === "service")
      .flatMap(({ performer }) => staffCodes(performer)));
    const targetMachines = new Set(visitOrders
      .filter(({ kind }) => kind === "service")
      .map(({ machine }) => machine.trim().toLowerCase())
      .filter(Boolean));
    const sharesProcedureResource = (entry: ScheduledVisit) => entry.slots.some((slot) =>
      slot.kind === "service" && !isLabTurnaround(slot.code)
      && (staffCodes(slot.staff).some((code) => targetStaff.has(code))
        || (!!slot.machine && targetMachines.has(slot.machine.trim().toLowerCase()))),
    );
    const blockers = best.filter((entry) => !entry.reason && entry.slots.some((slot) => {
      if (slot.start >= deadline || slot.end <= firstMinute) return false;
      if (slot.kind === "exam") {
        return staffCodes(slot.staff).some((code) => doctors.has(code));
      }
      if (slot.kind !== "service" || isLabTurnaround(slot.code)) return false;
      return staffCodes(slot.staff).some((code) => targetStaff.has(code))
        || (!!slot.machine && targetMachines.has(slot.machine.trim().toLowerCase()));
    })).sort((a, b) => {
      const resourcePriority = Number(sharesProcedureResource(b)) - Number(sharesProcedureResource(a));
      if (resourcePriority) return resourcePriority;
      const slack = (entry: ScheduledVisit) => minutes(entry.departure) - Math.max(...entry.slots.map(({ end }) => end));
      return slack(b) - slack(a);
    });

    // Keep the rest of the accepted plan fixed while testing a local move.
    const firstExam = (entry: ScheduledVisit) => entry.slots.find((slot) =>
      slot.kind === "exam" && slot.start < deadline && slot.end > firstMinute
      && staffCodes(slot.staff).some((code) => doctors.has(code)),
    )?.start;

    function tryLocalMove(displaced: ScheduledVisit[]) {
      const displacedIds = new Set(displaced.map(({ id }) => id));
      const fixed = best.filter((entry) => !entry.reason && !displacedIds.has(entry.id));
      const ordersToTry = failedService
        ? [bestOrders, promoteFailedService(bestOrders)]
        : [bestOrders];
      if (ecgOrders.length && echoOrders.length) {
        const moved = new Set([...ecgOrders, ...echoOrders]);
        ordersToTry.push(
          ecgLastOrders(false), ecgLastOrders(true),
          [...echoOrders, ...ecgOrders, ...bestOrders.filter((order) => !moved.has(order))],
          [...ecgOrders, ...echoOrders, ...bestOrders.filter((order) => !moved.has(order))],
        );
      }

      const byDeadline = [...displaced].sort((a, b) => minutes(a.departure) - minutes(b.departure));
      const starts = new Set([firstMinute, ...displaced.map((entry) => firstExam(entry) ?? firstMinute)]);
      for (const candidateOrders of ordersToTry) {
        for (const start of starts) {
          const moved = createSchedule(
            [visit, ...byDeadline], candidateOrders, shifts, settings, compactDraw, fixed,
            new Map([[visit.id, start]]),
          );
          if (moved.some(({ reason }) => reason)) continue;
          const replacements = new Map(moved.map((entry) => [entry.id, entry]));
          best = best.map((entry) => replacements.get(entry.id) ?? entry);
          bestOrders = candidateOrders;
          bestCount++;
          return true;
        }
      }
      return false;
    }

    // Free the original exam and ECG windows together. Moving just one booking
    // can leave the first exam too late even when the ECG machine is free.
    if (ecgOrders.length && failedService?.code === ECG_CODE) {
      const sourceWindows = visitOrders.flatMap((order) => {
        if (order.kind !== "exam" && order.code !== ECG_CODE) return [];
        const start = importedMinute(order.originalStart ?? order.originalOrder);
        const duration = order.kind === "exam" ? (importedDuration(order) ?? settings.examMinutes) : 15;
        if (start === null || start < firstMinute || start + duration > deadline) return [];
        return [{
          start,
          end: start + Math.max(1, duration),
          staff: new Set(staffCodes(order.kind === "exam" ? order.doctor : order.performer)),
          machine: order.kind === "exam" ? "" : order.machine.trim().toLowerCase(),
        }];
      });
      const sourceBlockers = best.filter((entry) => !entry.reason && entry.slots.some((slot) =>
        (slot.kind === "exam" || (slot.kind === "service" && !isLabTurnaround(slot.code)))
        && sourceWindows.some((window) => slot.start < window.end && slot.end > window.start
          && (staffCodes(slot.staff).some((code) => window.staff.has(code))
            || (window.machine && window.machine === slot.machine.trim().toLowerCase()))),
      ));
      if (sourceBlockers.length <= 8 && tryLocalMove(sourceBlockers)) continue;
    }

    if (blockers.slice(0, 12).some((blocker) => tryLocalMove([blocker]))) continue;
    if (unresolved.size > 3) continue;

    // With only a few visits remaining, try moving combinations of bookings
    // that use the same clinician or machine. The blockers need not be next
    // to each other in time: a booking farther down the queue can be the one
    // that makes a replacement slot available for an earlier blocker.
    const chronological = [...blockers].sort((a, b) => (firstExam(a) ?? deadline) - (firstExam(b) ?? deadline));
    const pairCandidates = chronological.slice(0, 18);
    const pairs: ScheduledVisit[][] = pairCandidates.flatMap((entry, index) =>
      pairCandidates.slice(index + 1).map((next) => [entry, next]),
    );
    if (pairs.some(tryLocalMove) || bestCount !== visits.length - 1) continue;

    // A tight gap can be occupied by more than two visits on a shared
    // resource. For the final unresolved visit, also test small triples.
    const resourceCandidates = blockers.filter(sharesProcedureResource).slice(0, 8);
    const triples: ScheduledVisit[][] = [];
    for (let first = 0; first < resourceCandidates.length; first++) {
      for (let second = first + 1; second < resourceCandidates.length; second++) {
        for (let third = second + 1; third < resourceCandidates.length; third++) {
          triples.push([resourceCandidates[first], resourceCandidates[second], resourceCandidates[third]]);
        }
      }
    }
    if (triples.some(tryLocalMove) || bestCount !== visits.length - 1) continue;

    // A morning slot can depend on moving a later booking farther down
    // the same clinician's queue. Only widen the search for the final visit.
    const fartherPairs = chronological.slice(0, 6).flatMap((entry, index) =>
      chronological.slice(index + 3, 24).map((next) => [entry, next]),
    );
    fartherPairs.some(tryLocalMove);

  }

  const byId = new Map(best.map((visit) => [visit.id, visit]));
  return visits.map((visit) => byId.get(visit.id)!);
}

export function createSchedule(
  visits: Visit[],
  orders: Order[],
  shifts: Shift[],
  settings: Settings,
  draw: (min: number, max: number) => number = randomInt,
  fixedVisits: ScheduledVisit[] = [],
  earliestExam = new Map<string, number>(),
  preferOriginalServiceStart = true,
): ScheduledVisit[] {
  const ordersByVisit = new Map<string, Order[]>();
  for (const order of orders) {
    const items = ordersByVisit.get(order.visitId) ?? [];
    items.push(order);
    ordersByVisit.set(order.visitId, items);
  }

  const staffByCode = new Map<string, string>();
  const availability = new Map<string, Uint8Array>();
  for (const shift of shifts) {
    const key = "staff:" + shift.staffId;
    const day = availability.get(key) ?? new Uint8Array(1440);
    day.fill(1, minutes(shift.start), minutes(shift.end));
    availability.set(key, day);
    for (const code of shift.codes) staffByCode.set(staffCode(code), key);
  }

  const busy = new Map<string, Uint8Array>();
  const bookingEnds = new Map<string, Set<number>>();
  function reserve(key: string, start: number, end: number) {
    const day = busy.get(key) ?? new Uint8Array(1440);
    day.fill(1, start, end);
    busy.set(key, day);
    const ends = bookingEnds.get(key) ?? new Set<number>();
    ends.add(end);
    bookingEnds.set(key, ends);
  }

  for (const visit of fixedVisits) {
    for (const slot of visit.slots) {
      if (slot.start === slot.end || (slot.kind === "service"
        && isLabTurnaround(slot.code))) continue;
      for (const code of staffCodes(slot.staff)) {
        const key = staffByCode.get(code);
        if (key) reserve(key, slot.start, slot.end);
      }
      if (slot.machine) reserve("machine:" + slot.machine.toLowerCase(), slot.start, slot.end);
    }
  }

  return visits.map((visit) => {
    const items = ordersByVisit.get(visit.id) ?? [];
    const exams = items.filter((order) => order.kind === "exam").sort((a, b) =>
      (importedMinute(a.originalOrder) ?? 1440) - (importedMinute(b.originalOrder) ?? 1440),
    );
    const slots: Slot[] = [];
    const pending: { key: string; start: number; end: number }[] = [];
    const pendingLabResults: { keys: string[]; minute: number }[] = [];
    const hasPendingBooking = (key: string, minute: number) =>
      pending.some((reservation) => reservation.key === key
        && reservation.start <= minute && minute < reservation.end);
    const deadline = minutes(visit.departure);
    let cursor = Math.max(minutes(visit.arrival) + 1, earliestExam.get(visit.id) ?? 0);
    let lastClinicalEnd = cursor;

    function assignedStaff(order: Order, staff: string): string[] {
      const actors = [...new Set(staffCodes(staff))];
      const keys = actors.map((actor) => staffByCode.get(actor));
      if (!actors.length || keys.some((key) => !key)) {
        throw new Error(`Thiếu lịch trực: ${staff || order.name}`);
      }
      return keys as string[];
    }

    function book(order: Order, staff: string, length: number, from = cursor) {
      const staffKeys = assignedStaff(order, staff);
      const schedules = staffKeys.map((key) => availability.get(key!)!);
      const machine = order.kind === "service" ? order.machine : "";
      const machineKey = machine ? "machine:" + machine.toLowerCase() : null;
      const keys = machineKey ? [...staffKeys, machineKey] : staffKeys;
      const isOnShift = (minute: number) => schedules.every((schedule) => schedule[minute] === 1);
      const isFree = (key: string, minute: number) => !busy.get(key)?.[minute]
        && !hasPendingBooking(key, minute)
        && !pendingLabResults.some((result) => result.minute === minute && result.keys.includes(key));

      // Start the exam at the earliest available minute to leave room for its services.
      const originalStart = preferOriginalServiceStart && order.kind === "service"
        ? importedMinute(order.originalStart)
        : null;
      const latestStart = deadline - length;
      const preferredStart = originalStart !== null && originalStart >= from && originalStart <= latestStart
        ? originalStart
        : null;
      const candidateStarts = Array.from({ length: Math.max(0, latestStart - from + 1) }, (_, offset) => from + offset);
      if (preferredStart !== null && preferredStart !== from) {
        candidateStarts.splice(preferredStart - from, 1);
        candidateStarts.unshift(preferredStart);
      }

      for (const start of candidateStarts) {
        const end = start + length;
        // A prescription is a timestamp. It may be recorded at the end
        // of a working interval, including when the visit ends there.
        let free = length > 0 || (
          schedules.every((schedule) => schedule[start] === 1 || schedule[start - 1] === 1)
          && keys.every((key) => !busy.get(key)?.[start] || bookingEnds.get(key)?.has(start))
        );
        for (let minute = start; minute < end && free; minute++) {
          free = isOnShift(minute) && keys.every((key) => isFree(key, minute));
        }
        if (!free) continue;
        if (length > 0) {
          for (const key of keys) pending.push({ key, start, end });
        }
        const slot = { ...order, staff, machine, start, end };
        slots.push(slot);
        if (order.kind !== "service") cursor = end;
        return slot;
      }
      function longestRun(canUse: (minute: number) => boolean) {
        let longest = 0;
        let consecutive = 0;
        for (let minute = from; minute < deadline; minute++) {
          consecutive = canUse(minute) ? consecutive + 1 : 0;
          longest = Math.max(longest, consecutive);
        }
        return longest;
      }

      const window = `${minuteLabel(from)}–${minuteLabel(deadline)}`;
      if (length > 0 && from >= deadline) {
        throw new Error(
          `${order.name} cần ${length} phút. Bước trước kết thúc lúc ${minuteLabel(cursor)}, `
          + `không còn thời gian trước giờ ra ${minuteLabel(deadline)}.`,
        );
      }
      if (length === 0) {
        throw new Error(`Không còn mốc ghi ${order.name} trong ${window} (nhân viên ${staff})`);
      }

      const shiftRun = longestRun(isOnShift);
      const staffRun = longestRun((minute) =>
        isOnShift(minute) && staffKeys.every((key) => isFree(key, minute)),
      );
      const jointRun = machineKey
        ? longestRun((minute) => isOnShift(minute) && keys.every((key) => isFree(key, minute)))
        : staffRun;
      throw new Error(
        `${order.name} cần ${length} phút liên tục trong ${window}. `
        + `Ca trực ${shiftRun} phút, nhân viên ${staff} trống ${staffRun} phút`
        + (machine ? `, trống đồng thời với máy ${machine} ${jointRun} phút.` : "."),
      );
    }

    try {
      if (exams.length < 1 || exams.length > 2) throw new Error("Cần có một hoặc hai công khám");
      let previousExam = -1;
      const examSlots = exams.map((order) => {
        if (previousExam >= 0) cursor = Math.max(cursor, previousExam + 5);
        const actualDuration = importedDuration(order);
        const slot = book(order, order.doctor, actualDuration ?? settings.examMinutes);
        previousExam = slot.start;
        return slot;
      });
      function indicationTime(order: Order) {
        const exam = findOrderingExam(examSlots, order, staffByCode);
        if (exam) return { staff: exam.staff, minute: exam.start };

        // A different clinician can order a service independently of the exam.
        const raw = order.originalOrder?.trim() ?? "";
        const minute = importedMinute(raw);
        if (!/^\d{12}(?:\d{2})?$/.test(raw) || raw.slice(0, 8) !== visit.workDate.replaceAll("-", "")
          || Number(raw.slice(8, 10)) >= 24 || Number(raw.slice(10, 12)) >= 60
          || minute === null || minuteLabel(minute) + ":00" < visit.arrival || minute >= deadline) {
          throw new Error(`Giờ y lệnh gốc không hợp lệ cho ${order.name} (bác sĩ ${order.doctor || "thiếu mã"}).`);
        }
        if (assignedStaff(order, order.doctor).some((key) => availability.get(key)?.[minute] !== 1)) {
          throw new Error(`Bác sĩ chỉ định ${order.doctor} ngoài ca trực lúc ${minuteLabel(minute)}.`);
        }
        return { staff: order.doctor, minute };
      }

      function serviceReady(order: Order) {
        return indicationTime(order).minute + 1;
      }

      function addIndication(order: Order) {
        const { staff, minute } = indicationTime(order);
        slots.push({ ...order, kind: "indication", staff, machine: "", start: minute, end: minute });
      }

      function durationFor(order: Order) {
        const range = Object.hasOwn(settings.durations, order.code)
          ? settings.durations[order.code]
          : settings.defaultDuration;
        return order.code === ECG_CODE
          ? { min: Math.max(15, range.min), max: Math.max(15, range.max) }
          : range;
      }
      const groups = new Map<string, Order[]>();
      for (const [index, order] of items.entries()) {
        if (order.kind !== "service") continue;
        const performer = staffCode(order.performer);
        const key = batchedLabCodes.has(order.code) && performer ? `lab:${performer}` : `service:${index}`;
        const group = groups.get(key) ?? [];
        group.push(order);
        groups.set(key, group);
      }

      for (const group of groups.values()) {
        for (const order of group) addIndication(order);
        const [first] = group;
        if (!isLabTurnaround(first.code)) {
          const { min, max } = durationFor(first);
          const actualLength = importedDuration(first);
          const preferredLength = actualLength !== null && actualLength > 0 ? actualLength : null;
          const lengths = [...new Set([
            ...(preferredLength !== null && preferredLength >= min && preferredLength <= max
              ? [preferredLength]
              : []),
            ...Array.from({ length: Math.max(0, max - min + 1) }, (_, offset) => max - offset),
          ])];
          let slot: Slot | null = null;
          let lastError: unknown;
          for (const length of lengths) {
            try {
              slot = book(first, first.performer, length, serviceReady(first));
              break;
            } catch (error) {
              lastError = error;
            }
          }
          if (!slot) throw lastError ?? new Error(`Không xếp được ${first.name}`);
          lastClinicalEnd = Math.max(lastClinicalEnd, slot.end);
          continue;
        }

        const timedOrders = group.map((order) => ({ order, ...durationFor(order) }));
        const keys = assignedStaff(first, first.performer);
        const schedules = keys.map((key) => availability.get(key)!);
        const resultKeys = [...new Set([
          ...keys,
          ...group.filter(({ machine }) => machine).map(({ machine }) => "machine:" + machine.toLowerCase()),
        ])];

        const minDuration = Math.max(...timedOrders.map(({ min }) => min));
        const maxSharedDuration = Math.min(...timedOrders.map(({ max }) => max));
        const groupCursor = Math.max(...group.map(serviceReady));
        const canReturnResult = (minute: number) =>
          schedules.every((schedule) => schedule[minute] === 1 || schedule[minute - 1] === 1)
          && resultKeys.every((key) => !busy.get(key)?.[minute] && !hasPendingBooking(key, minute));

        let scheduled = false;
        for (let start = groupCursor; start + minDuration <= deadline && !scheduled; start++) {
          if (schedules.some((schedule) => schedule[start] !== 1)) continue;
          function findResult(min: number, max: number) {
            const earliest = start + min;
            const latest = Math.min(start + max, deadline);
            const previous = pendingLabResults.find(({ minute }) =>
              minute >= earliest && minute <= latest && canReturnResult(minute));
            if (previous) return previous.minute;
            for (let minute = earliest; minute <= latest; minute++) {
              if (canReturnResult(minute)) return minute;
            }
            return undefined;
          }

          const sharedMinute = findResult(minDuration, maxSharedDuration);
          const results = timedOrders.map(({ min, max }) => sharedMinute ?? findResult(min, max));
          if (results.some((minute) => minute === undefined)) continue;
          const resultMinutes = results.filter((minute): minute is number => minute !== undefined);

          for (const [index, { order }] of timedOrders.entries()) {
            slots.push({ ...order, staff: order.performer, start, end: resultMinutes[index] });
          }
          for (const minute of new Set(resultMinutes)) {
            pendingLabResults.push({ keys: resultKeys, minute });
          }
          lastClinicalEnd = Math.max(lastClinicalEnd, ...resultMinutes);
          // The patient can proceed to another independent service while results are pending.
          scheduled = true;
        }
        if (!scheduled) throw new Error(`Không tìm được giờ trả kết quả cho ${first.name} trước giờ ra`);
      }

      cursor = Math.max(cursor, lastClinicalEnd);
      // Drugs ordered by the same doctor are displayed at a shared minute.
      const drugTimes = new Map<string, Slot>();
      for (const order of items.filter((item) => item.kind === "drug")) {
        const code = staffCode(order.doctor);
        const existing = drugTimes.get(code);
        if (existing) {
          slots.push({ ...existing, ...order, machine: "" });
        } else {
          drugTimes.set(code, book(order, order.doctor, 0));
        }
      }

      for (const reservation of pending) {
        reserve(reservation.key, reservation.start, reservation.end);
      }
      return { ...visit, slots: slots.sort((a, b) => a.start - b.start) };
    } catch (error) {
      return { ...visit, slots: [], reason: (error as Error).message };
    }
  });
}
