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
  staff: string;
  machine: string;
  start: number;
  end: number;
  originalOrder: string | null;
  originalStart: string | null;
  originalResult: string | null;
};
export type ScheduledVisit = Visit & { slots: Slot[]; reason?: string };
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

const staffCode = (value: string) => value.replace(/\s+/g, "").toLowerCase();

function minutes(value: string) {
  const [hour, minute] = value.split(":").map(Number);
  return hour * 60 + minute;
}

export function createSchedule(
  visits: Visit[],
  orders: Order[],
  shifts: Shift[],
  settings: Settings,
  draw = randomInt,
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
  return visits.map((visit) => {
    const items = ordersByVisit.get(visit.id) ?? [];
    const exams = items.filter((order) => order.kind === "exam");
    const slots: Slot[] = [];
    const pending: { key: string; start: number; end: number }[] = [];
    const deadline = minutes(visit.departure);
    let cursor = minutes(visit.arrival) + 1;

    function book(order: Order, staff: string, length: number, machines = [order.machine]) {
      const actors = [...new Set(staff.split(/[;|,]+/).map(staffCode).filter(Boolean))];
      const staffKeys = actors.map((actor) => staffByCode.get(actor));
      if (!actors.length || staffKeys.some((key) => !key)) {
        throw new Error(`Thiếu lịch trực: ${staff || order.name}`);
      }
      const schedules = staffKeys.map((key) => availability.get(key!)!);
      const machine = order.kind === "service" ? order.machine : "";
      const keys = new Set(staffKeys as string[]);
      if (order.kind === "service") {
        for (const code of machines.filter(Boolean)) keys.add("machine:" + code.toLowerCase());
      }

      for (let start = cursor; start + length <= deadline; start++) {
        const end = start + length;
        // A prescription is a timestamp. It may be recorded at the end
        // of a working interval, including when the visit ends there.
        let free = length > 0 || (
          schedules.every((schedule) => schedule[start] === 1 || schedule[start - 1] === 1)
          && [...keys].every((key) => !busy.get(key)?.[start])
        );
        for (let minute = start; minute < end && free; minute++) {
          free = schedules.every((schedule) => schedule[minute] === 1)
            && [...keys].every((key) => !busy.get(key)?.[minute]);
        }
        if (!free) continue;
        if (length > 0) {
          for (const key of keys) pending.push({ key, start, end });
        }
        const slot = { ...order, staff, machine, start, end };
        slots.push(slot);
        cursor = end;
        return slot;
      }
      throw new Error(`Không còn khung giờ cho ${order.name} trước giờ ra`);
    }

    try {
      if (exams.length < 1 || exams.length > 2) throw new Error("Cần có một hoặc hai công khám");
      let previousExam = -1;
      const examSlots = exams.map((order) => {
        if (previousExam >= 0) cursor = Math.max(cursor, previousExam + 5);
        const slot = book(order, order.doctor, settings.examMinutes);
        previousExam = slot.start;
        return slot;
      });

      function addIndication(order: Order) {
        // Use the most recent original exam of the ordering doctor when possible.
        const matching = examSlots.filter((exam) =>
          staffCode(exam.staff) === staffCode(order.doctor),
        );
        if (!matching.length) throw new Error(`Chưa ghép được bác sĩ chỉ định cho ${order.name}`);
        const exam = matching.slice().reverse().find((entry) =>
          entry.originalOrder && order.originalOrder && entry.originalOrder <= order.originalOrder,
        ) ?? matching[0];
        slots.push({ ...order, kind: "indication", staff: exam.staff, machine: "", start: exam.start, end: exam.start });
      }

      const durationFor = (order: Order) => Object.hasOwn(settings.durations, order.code)
        ? settings.durations[order.code]
        : settings.defaultDuration;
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
        if (group.length === 1) {
          const { min, max } = durationFor(first);
          book(first, first.performer, draw(min, max + 1));
          continue;
        }

        // Assign the tightest upper bounds first, keeping each result minute distinct.
        const sorted = group.map((order) => ({ order, ...durationFor(order) }));
        for (let i = sorted.length - 1; i > 0; i--) {
          const j = draw(0, i + 1);
          [sorted[i], sorted[j]] = [sorted[j], sorted[i]];
        }
        sorted.sort((a, b) => a.max - b.max);
        const earliest = new Map<Order, number>();
        const used = new Set<number>();
        for (const { order, min, max } of sorted) {
          let length = min;
          while (used.has(length)) length++;
          if (length > max) throw new Error("Không đủ phút trả kết quả khác nhau cho nhóm xét nghiệm máu");
          earliest.set(order, length);
          used.add(length);
        }

        const limit = Math.max(...used);
        const latest = Math.min(deadline - cursor, Math.max(...sorted.map(({ max }) => max)));
        const duration = latest >= limit ? draw(limit, latest + 1) : limit;
        const resultMinutes = new Map(earliest);
        used.clear();
        for (const { order, max } of sorted.slice().reverse()) {
          let length = Math.min(duration, max);
          while (length > earliest.get(order)! && (used.has(length) || [...earliest].some(
            ([other, reserved]) => other !== order && reserved === length,
          ))) length--;
          resultMinutes.set(order, length);
          used.add(length);
        }

        const longest = Math.max(...resultMinutes.values());
        const slot = book(first, first.performer, longest, group.map(({ machine }) => machine));
        slots.pop();
        for (const order of group) {
          slots.push({
            ...order, staff: order.performer, start: slot.start,
            end: slot.start + resultMinutes.get(order)!,
          });
        }
      }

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
        const day = busy.get(reservation.key) ?? new Uint8Array(1440);
        day.fill(1, reservation.start, reservation.end);
        busy.set(reservation.key, day);
      }
      return { ...visit, slots: slots.sort((a, b) => a.start - b.start) };
    } catch (error) {
      return { ...visit, slots: [], reason: (error as Error).message };
    }
  });
}
