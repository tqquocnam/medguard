import { minuteLabel, isLabTurnaround, type ScheduledVisit } from "./order-schedule.js";

type Reservation = { visit: ScheduledVisit; start: number; end: number };

export function checkDraftSchedule(visits: ScheduledVisit[]) {
  const issues = new Map<string, { id: string; visitCode: string; messages: Set<string> }>();
  const resources = new Map<string, Reservation[]>();
  function report(visit: ScheduledVisit, message: string) {
    const row = issues.get(visit.id) ?? { id: visit.id, visitCode: visit.visitCode, messages: new Set<string>() };
    row.messages.add(message);
    issues.set(visit.id, row);
  }

  for (const visit of visits) {
    if (visit.reason || !visit.slots.length) {
      report(visit, visit.reason || "Lượt khám chưa có lịch dự kiến.");
      continue;
    }

    const exams = visit.slots.filter(({ kind }) => kind === "exam").sort((a, b) => a.start - b.start);
    if (exams.length < 1 || exams.length > 2) report(visit, "Cần có một hoặc hai công khám.");
    if (exams.length === 2 && exams[1].start - exams[0].start < 5) {
      report(visit, "Hai công khám cách nhau dưới 5 phút.");
    }
    if (exams[0] && minuteLabel(exams[0].start) + ":00" <= visit.arrival) {
      report(visit, "Công khám phải bắt đầu sau giờ vào gốc.");
    }

    const labResults = new Set<number>();
    const lastClinicalEnd = Math.max(0, ...visit.slots
      .filter(({ kind }) => kind === "exam" || kind === "service").map(({ end }) => end));
    for (const slot of visit.slots) {
      const { kind, code, start, end, name } = slot;
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > 1439
        || minuteLabel(start) + ":00" < visit.arrival || minuteLabel(end) + ":00" > visit.departure) {
        report(visit, `${name}: giờ dự kiến ngoài khoảng giờ vào–ra gốc.`);
        continue;
      }
      if (kind === "drug" && start < lastClinicalEnd) report(visit, `${name}: kê thuốc trước khi hoàn tất khám hoặc cận lâm sàng.`);
      if (kind === "service" && exams[0]) {
        const doctorCodes = new Set((slot.doctor || "").split(/[;|,]+/)
          .map((value) => value.replace(/\s+/g, "").toLowerCase()).filter(Boolean));
        const orderingExam = exams.find((exam) => doctorCodes.size > 0
          && exam.staff.split(/[;|,]+/).some((value) =>
            doctorCodes.has(value.replace(/\s+/g, "").toLowerCase()),
          )) ?? exams[0];
        if (start < orderingExam.start) report(visit, `${name}: thực hiện trước khi bắt đầu công khám.`);
      }
      if (kind === "service" && code === "21.0014.1778" && end - start < 15) {
        report(visit, "Điện tim thường dưới 15 phút.");
      }
      if (kind === "service" && isLabTurnaround(code)) {
        if (labResults.has(end)) report(visit, `Trùng phút trả kết quả xét nghiệm ${minuteLabel(end)} trong cùng lượt.`);
        labResults.add(end);
        continue;
      }
      if (start === end || (kind !== "exam" && kind !== "service")) continue;
      const keys = new Set(slot.staff.split(/[;|,]+/).map((value) => value.replace(/\s+/g, "").toLowerCase())
        .filter(Boolean).map((value) => "nhân viên " + value));
      if (slot.machine) keys.add("máy " + slot.machine.trim().toLowerCase());
      for (const key of keys) {
        const dayKey = `${visit.workDate}/${key}`;
        const bookings = resources.get(dayKey) ?? [];
        bookings.push({ visit, start, end });
        resources.set(dayKey, bookings);
      }
    }
  }

  for (const [key, bookings] of resources) {
    bookings.sort((a, b) => a.start - b.start);
    let longest = bookings[0];
    for (const current of bookings.slice(1)) {
      if (current.start < longest.end) {
        const message = `Trùng khung ${key.slice(11)} lúc ${minuteLabel(current.start)}.`;
        report(longest.visit, message);
        report(current.visit, message);
      }
      if (current.end > longest.end) longest = current;
    }
  }

  return {
    total: visits.length,
    passed: visits.length - issues.size,
    issues: [...issues.values()].map(({ id, visitCode, messages }) => ({ id, visitCode, messages: [...messages] })),
  };
}
