const padTime = (value, fallback) => {
  if (!value) return fallback;
  const parts = String(value).trim().split(':');
  if (parts.length === 1) return `${parts[0].padStart(2, '0')}:00:00`;
  if (parts.length === 2) return `${parts[0].padStart(2, '0')}:${parts[1].padStart(2, '0')}:00`;
  return `${parts[0].padStart(2, '0')}:${parts[1].padStart(2, '0')}:${parts[2].padStart(2, '0')}`;
};

const matchesDay = (days, target) => days.some(day => {
  const value = String(day).trim();
  return value === String(target) || (target === 7 && value === '0');
});

export function isScheduleActiveAt(sch, instant, timezone) {
  if (!sch?.days?.length || !Array.isArray(sch.days)) return false;
  const date = new Date(instant);
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  const dayIndexes = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
  const currentDay = dayIndexes[values.weekday];
  const current = `${values.hour}:${values.minute}:${values.second}`;
  const localDate = new Date(Date.UTC(Number(values.year), Number(values.month) - 1, Number(values.day)));
  const zonedInstantFor = (dayDate, time) => {
    const [hour, minute, second] = time.split(':').map(Number);
    const targetUtc = Date.UTC(dayDate.getUTCFullYear(), dayDate.getUTCMonth(), dayDate.getUTCDate(), hour, minute, second);
    let candidate = targetUtc;
    for (let i = 0; i < 3; i++) {
      const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(candidate)).map(x => [x.type, x.value]));
      const represented = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
      candidate += targetUtc - represented;
    }
    return candidate;
  };
  const start = padTime(sch.startTime, '00:00:00');
  const rawDuration = sch.durationMinutes;
  if (rawDuration !== undefined && rawDuration !== null && rawDuration !== '') {
    const duration = Number(rawDuration);
    if (duration !== 0 && (!Number.isInteger(duration) || duration < 1 || duration > 1440)) return false;
    if (duration > 0) {
      for (const offset of [0, 1]) {
        const day = new Date(localDate.valueOf() - offset * 86400000);
        const dayOfWeek = day.getUTCDay() || 7;
        if (!matchesDay(sch.days, dayOfWeek)) continue;
        const began = zonedInstantFor(day, start);
        if (date.valueOf() >= began && date.valueOf() < began + duration * 60000) return true;
      }
      return false;
    }
  }
  const end = padTime(sch.endTime, '23:59:59');
  if (start <= end) return matchesDay(sch.days, currentDay) && current >= start && current <= end;
  if (current >= start) return matchesDay(sch.days, currentDay);
  const yesterdayDay = new Date(localDate.valueOf() - 86400000);
  return current <= end && matchesDay(sch.days, yesterdayDay.getUTCDay() || 7);
}
