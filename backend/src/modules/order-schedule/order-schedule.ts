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

    function book(order: Order, staff: string, length: number) {
      const actors = [...new Set(staff.split(/[;|,]+/).map(staffCode).filter(Boolean))];
      const staffKeys = actors.map((actor) => staffByCode.get(actor));
      if (!actors.length || staffKeys.some((key) => !key)) {
        throw new Error(`Thiếu lịch trực: ${staff || order.name}`);
      }
      const schedules = staffKeys.map((key) => availability.get(key!)!);
      const machine = order.kind === "service" ? order.machine : "";
      const keys = new Set(staffKeys as string[]);
      if (machine) keys.add("machine:" + machine.toLowerCase());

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

      for (const order of items.filter((item) => item.kind === "service")) {
        // Use the most recent original exam of the ordering doctor when possible.
        const matching = examSlots.filter((exam) =>
          staffCode(exam.staff) === staffCode(order.doctor),
        );
        if (!matching.length) throw new Error(`Chưa ghép được bác sĩ chỉ định cho ${order.name}`);
        const exam = matching.slice().reverse().find((entry) =>
          entry.originalOrder && order.originalOrder && entry.originalOrder <= order.originalOrder,
        ) ?? matching[0];
        const { min, max } = Object.hasOwn(settings.durations, order.code)
          ? settings.durations[order.code]
          : settings.defaultDuration;
        slots.push({ ...order, kind: "indication", staff: exam.staff, machine: "", start: exam.start, end: exam.start });
        book(order, order.performer, draw(min, max + 1));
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
