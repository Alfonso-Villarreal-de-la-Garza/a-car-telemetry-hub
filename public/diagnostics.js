const uint32 = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
const int32 = value => Number.isInteger(value) && value >= -0x80000000 && value <= 0x7fffffff;
const mask = value => Number.isInteger(value) && value >= 0 && value <= 15;
const flag = value => value === 0 || value === 1;

export function parseDiagnostic(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (!["boot_id", "reset_flags", "event_seq", "event_ms", "faults"].every(key => uint32(value[key])) ||
      (value.age_ms !== undefined && !uint32(value.age_ms)) ||
      !flag(value.present) || !flag(value.recovery_ready) ||
      !Number.isInteger(value.source) || value.source < 0 || value.source > 6 ||
      !Number.isInteger(value.manual_reason) || value.manual_reason < 0 || value.manual_reason > 255 ||
      !["drivers", "bad_feedback", "no_response", "live_drivers", "current_valid"].every(key => mask(value[key]))) return null;
  for (const key of ["ref_milli", "rpm_milli", "duty_milli"]) {
    if (!Array.isArray(value[key]) || value[key].length !== 4) return null;
    if (!value[key].every(key === "duty_milli" ? item => Number.isInteger(item) && item >= 0 && item <= 1000 : int32)) return null;
  }
  if (value.present && value.source === 0) return null;
  if (!value.present && (value.event_ms !== 0 || value.source !== 0 || value.manual_reason !== 0 ||
      value.faults !== 0 || value.drivers !== 0 || value.bad_feedback !== 0 || value.no_response !== 0 ||
      [...value.ref_milli, ...value.rpm_milli, ...value.duty_milli].some(item => item !== 0))) return null;
  return { ...value, ref_milli: [...value.ref_milli], rpm_milli: [...value.rpm_milli], duty_milli: [...value.duty_milli] };
}

function crc16(text) {
  let crc = 0xffff;
  for (let index = 0; index < text.length; index++) {
    crc ^= text.charCodeAt(index) << 8;
    for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ ((crc & 0x8000) ? 0x1021 : 0)) & 0xffff;
  }
  return crc;
}

export function parseDiagnosticFrame(line) {
  if (typeof line !== "string" || line.length >= 320) return null;
  // lineReader removes LF but can leave CR from a serial CRLF boundary.
  const wire = line.replace(/\n$/, "").replace(/\r$/, "");
  const match = /^@([^*\r\n]+)\*([0-9a-fA-F]{4})$/.exec(wire);
  if (!match || crc16(match[1]) !== Number.parseInt(match[2], 16)) return null;
  const fields = match[1].split(",");
  if (fields.length !== 27 || fields[0] !== "D1" || !fields.slice(1).every((field, offset) => {
    const index = offset + 1;
    return (index >= 12 && index <= 19 ? /^-?\d+$/ : /^\d+$/).test(field);
  })) return null;
  const n = fields.map((field, index) => index ? Number(field) : field);
  return parseDiagnostic({ boot_id: n[1], reset_flags: n[2], event_seq: n[3], present: n[4],
    event_ms: n[5], source: n[6], manual_reason: n[7], faults: n[8], drivers: n[9],
    bad_feedback: n[10], no_response: n[11], ref_milli: n.slice(12, 16), rpm_milli: n.slice(16, 20),
    duty_milli: n.slice(20, 24), live_drivers: n[24], current_valid: n[25], recovery_ready: n[26] });
}

// Historical incidents are separate from current telemetry freshness or ARM state.
export class DiagnosticHistory {
  constructor(limit = 12) {
    this.limit = Number.isInteger(limit) && limit > 0 && limit <= 64 ? limit : 12;
    this.entries = [];
    this.current = null;
  }
  accept(value, source = "usb", observedAt = Date.now()) {
    const record = parseDiagnostic(value);
    if (!record) return false;
    this.current = record;
    if (!record.present) return false;
    const key = `${source}:${record.boot_id}:${record.event_seq}`;
    if (this.entries.some(entry => entry.key === key)) return false;
    this.entries.unshift({ key, source, observedAt, record: parseDiagnostic(record) });
    this.entries.length = Math.min(this.entries.length, this.limit);
    return true;
  }
  latest() {
    const entry = this.entries[0];
    return entry ? { ...entry, record: parseDiagnostic(entry.record) } : null;
  }
  export() { return this.entries.map(({ key, source, observedAt, record }) => ({ key, transport: source, observedAt, ...parseDiagnostic(record) })); }
}

const wheelNames = ["delantera izquierda", "delantera derecha", "trasera izquierda", "trasera derecha"];
export const diagnosticWheelNames = bits => wheelNames.filter((_, index) => bits & (1 << index)).join(", ");

const faultNames = [[1, "orden no válida"], [2, "realimentación inválida"], [4, "señal de falla del controlador de motor"],
  [8, "orden vencida"], [16, "inversión no segura"], [32, "periodo de muestreo fuera de rango"],
  [64, "error del regulador"], [128, "avance insuficiente"]];
const sourceNames = ["sin incidente", "supervisor de motores", "orden manual vencida", "enlace de control",
  "salida del motor", "fin del pulso de diagnóstico", "error interno"];

export function diagnosticCaption(value, manual = null) {
  const record = parseDiagnostic(value);
  if (!record) return { title: "Sin diagnóstico recibido", detail: "Esperando el registro del STM32", state: "waiting" };
  if (!record.present) return { title: "Sin incidente registrado en este arranque", detail: "Esto no confirma el estado de un arranque anterior.", state: "idle" };
  const faults = faultNames.filter(([bit]) => record.faults & bit).map(([, name]) => name);
  let detail = faults.length ? faults.join("; ") : sourceNames[record.source];
  if (record.no_response) detail += ` · sin avance: ${diagnosticWheelNames(record.no_response)}`;
  if (record.bad_feedback) detail += ` · lectura inválida: ${diagnosticWheelNames(record.bad_feedback)}`;
  const activeFault = manual ? manual.faults !== 0 : null;
  let action = "Registro histórico; no autoriza movimiento.";
  if (activeFault && record.live_drivers) action = `Señal de falla aún activa: ${diagnosticWheelNames(record.live_drivers)}.`;
  else if (activeFault && record.current_valid !== 15) action = `Falta lectura válida: ${diagnosticWheelNames(15 ^ record.current_valid)}.`;
  else if (activeFault && record.recovery_ready) action = "Para restablecer: palanca centrada, RB suelto y B mantenido un segundo. Después se requiere otro RB y A.";
  else if (activeFault) action = "Esperando reposo y señales de falla libres antes de permitir el restablecimiento.";
  return { title: `${activeFault ? "Parada" : "Último incidente"}: ${sourceNames[record.source]}`,
    detail: `${detail}. ${action}`, state: activeFault ? "error" : "history" };
}
