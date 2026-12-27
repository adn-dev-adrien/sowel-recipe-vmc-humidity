// ============================================================
// VMC Humidity Control — external Sowel recipe
//
// Extracts humidity from the rooms the ventilation actually serves.
//
//   Start the VMC when ANY supervised room rises above `humidityMax`,
//   run until EVERY room is back under its effective minimum,
//   unless the outdoor air is too wet for ventilation to help.
//
// The outdoor guard is the interesting part. Relative humidity is not
// comparable between two air masses at different temperatures: 90 %RH at
// 5 °C outdoors becomes ~34 %RH once that air is warmed to 20 °C indoors —
// it dries the house hard. Conversely 70 %RH at 25 °C outdoors becomes
// ~85 %RH at 22 °C indoors — ventilating would ADD moisture.
//
// So the recipe converts the outdoor reading to the humidity it would have
// at the indoor temperature (Magnus formula) and treats that as the floor
// no amount of ventilation can beat:
//
//     floor = RH_ext × Psat(T_ext) / Psat(T_int)
//
// The margin is a start condition, not a stop one: a cycle begins only when
// the room sits at least `outdoorMargin` points above the floor, then runs
// until it reaches the floor (or the configured target, whichever is higher).
// Without that hysteresis the floor's own drift — a couple of points as the
// evening cools — starts and stops the ventilation on a fraction of a point,
// less than the sensors can measure. Without an outdoor temperature the
// recipe falls back to the raw RH comparison; without an outdoor sensor at
// all it is a plain max/min hysteresis.
//
// A shower is the one event those thresholds answer too late: by the time
// the room crosses `humidityMax` the vapour has been on the walls for a
// quarter of an hour. It is named by the correlation — humidity climbing
// WITH the room's own temperature — and then answered on its own terms: the
// ventilation runs until the room is back to the humidity it had before the
// shower, and the quiet window does not hold that one back.
//
// Orders are sent on TRANSITIONS only — a manual change in between is never
// overridden until the next transition.
// ============================================================

import { createShowerDetector, psat, type ShowerHit } from "./shower-detector.js";

// ============================================================
// Types (mirrored from Sowel core — recipe packages don't import core)
// ============================================================

interface DataBindingLite {
  alias: string;
  category?: string;
  value?: unknown;
  lastUpdated?: string | null;
}

interface OrderBindingLite {
  alias: string;
  category?: string;
  type?: string;
}

interface EquipmentLite {
  name: string;
  type?: string;
  /** Zone the equipment sits in. Used to name a room in the journal: probes
   *  are routinely called "Température", zones are called "Salle de bain". */
  zoneId?: string;
  dataBindings: DataBindingLite[];
  orderBindings: OrderBindingLite[];
}

interface RecipeContext {
  eventBus: {
    onType(type: string, handler: (event: Record<string, unknown>) => void): () => void;
  };
  equipmentManager: {
    getByIdWithDetails(id: string): EquipmentLite | null;
  };
  zoneManager: {
    getById(id: string): { id: string; name: string } | null;
  };
  logger: {
    info(obj: Record<string, unknown>, msg?: string): void;
    warn(obj: Record<string, unknown>, msg?: string): void;
    error(obj: Record<string, unknown>, msg?: string): void;
    debug(obj: Record<string, unknown>, msg?: string): void;
  };
  state: {
    get(key: string): unknown;
    set(key: string, value: unknown): void;
    delete(key: string): void;
    clear(): void;
  };
  log: (message: string, level?: "info" | "warn" | "error") => void;
  helpers: {
    parseDuration(value: unknown): number;
    formatDuration(ms: number): string;
  };
  dispatchOrder(
    equipmentId: string,
    alias: string,
    value: unknown,
  ): Promise<{ success: boolean; error?: string }>;
}

interface RecipeSlotDef {
  id: string;
  name: string;
  description: string;
  type:
    | "zone"
    | "equipment"
    | "number"
    | "duration"
    | "time"
    | "boolean"
    | "text"
    | "data-key"
    | "select";
  required: boolean;
  list?: boolean;
  defaultValue?: unknown;
  options?: { value: string; label: string }[];
  hiddenWhen?: { slot: string; equals: string | string[] };
  constraints?: {
    equipmentType?: string | string[];
    min?: number;
    max?: number;
    crossZone?: boolean;
    includeDescendants?: boolean;
  };
  group?: string;
}

interface RecipeSlotI18n {
  name: string;
  description: string;
  options?: Record<string, string>;
}

interface RecipeLangPack {
  name: string;
  description: string;
  slots?: Record<string, RecipeSlotI18n>;
  groups?: Record<string, string>;
}

interface RecipeInstanceHandle {
  stop(): void;
}

interface RecipeDefinition {
  id: string;
  name: string;
  description: string;
  slots: RecipeSlotDef[];
  i18n?: Record<string, RecipeLangPack>;
  validate(params: Record<string, unknown>, ctx: RecipeContext): void;
  createInstance(params: Record<string, unknown>, ctx: RecipeContext): RecipeInstanceHandle;
}

// ============================================================
// Constants
// ============================================================

/** Re-evaluate on a clock too: min/max run times and quiet hours are time-driven. */
const CLOCK_MS = 30_000;
/** After a max-run cut, stay off this long before considering a new cycle. */
const COOLDOWN_AFTER_MAX_RUN_MS = 60 * 60_000;
/** A humidity reading older than this is ignored (dead sensor must not pin the VMC on). */
const STALE_READING_MS = 60 * 60_000;
/** Fallback indoor temperature when no probe reports one (only used for the floor). */
const ASSUMED_INDOOR_TEMP = 20;
/** Detections further apart than this belong to two different bursts (PIR blind time). */
const MOTION_BURST_GAP_MS = 3 * 60_000;
/** Pause after an occupancy run hit its cap — stray detections must not loop. */
const MOTION_BLOCK_MS = 30 * 60_000;
/** A relay state that disagrees with our last order is only believed after this
 *  long — a Zigbee round trip and a slow report are not a human. */
const MANUAL_CONFIRM_MS = 60_000;
/** Never re-send the silence order more often than this, whatever fights back. */
const QUIET_ENFORCE_GAP_MS = 5 * 60_000;
/** Someone cutting the ventilation by hand is an instruction: stand down. */
const MANUAL_OVERRIDE_BLOCK_MS = 60 * 60_000;

/** How close to its pre-shower level a room must come back before the drying
 *  cycle ends. Exactly is asymptotic: the last point costs longer than the
 *  first three. */
const SHOWER_RECOVERY_PTS = 1;

/**
 * Where a drying cycle stops: whichever comes FIRST between the level the room
 * held before the shower and the configured target — plus the hard cap on the
 * run time. A bathroom that sat at 46 % has no reason to be dragged back there
 * once it is under the 50 % its owner called acceptable, and one that sat at
 * 58 % has no reason to be chased down to 50 % it never held.
 */
export function showerTarget(baseline: number, humidityMin: number): number {
  return Math.round(Math.max(baseline + SHOWER_RECOVERY_PTS, humidityMin) * 10) / 10;
}

/**
 * Every bathroom answers a shower differently.
 *
 * Volume, extraction, whether the door was open, and above all where the probe
 * hangs — over the door or beside the shower — decide whether the same shower
 * shows up as four points of relative humidity or twenty-five. One bar for
 * every room is therefore either deaf in the large one or jumpy in the small
 * one, and no default can be right for both.
 *
 * So the configured value is a *starting* bar, and each room then fits its own
 * on what its showers actually do to it: the bar sits at a third of the
 * amplitude the room reaches, which puts the trigger part-way up the ramp
 * rather than at the peak. Bounded on both sides — a bar under 3 points would
 * be inside the weather (the worst measured drift is 1.5 points over a
 * window), and one over 15 could not be cleared by an ordinary shower.
 */
const SHOWER_BAR_RATIO = 0.35;
const SHOWER_BAR_MIN = 3;
const SHOWER_BAR_MAX = 15;
/** How many past showers a room's bar is fitted on. */
const SHOWER_AMPLITUDE_KEEP = 5;
/** One shower is an anecdote. The starting bar holds until there are two. */
const SHOWER_AMPLITUDE_MIN = 2;

export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/** The humidity bar for one room, fitted on the showers it has shown. */
export function showerBar(amplitudes: number[], configured: number): number {
  if (amplitudes.length < SHOWER_AMPLITUDE_MIN) return configured;
  const fitted = median(amplitudes) * SHOWER_BAR_RATIO;
  return Math.round(Math.max(SHOWER_BAR_MIN, Math.min(SHOWER_BAR_MAX, fitted)) * 10) / 10;
}

const SENSOR_TYPES = ["sensor", "weather", "thermostat", "heater", "camera"];
const VMC_TYPES = ["switch", "appliance", "vmc"];
const MOTION_TYPES = ["sensor", "camera"];

// ============================================================
// Pure helpers (exported for tests)
// ============================================================

// The Magnus formula lives in the detector module, which has to stay
// copy-portable: one implementation for the package, re-exported here because
// the psychrometric floor below and this recipe's tests both use it.
export { psat };

/**
 * Outdoor relative humidity expressed at the indoor temperature — the lowest
 * indoor RH ventilation can possibly reach. Returns null when the outdoor
 * humidity is unknown; falls back to the raw outdoor RH when either
 * temperature is missing (no conversion possible).
 */
export function ventilationFloor(
  rhOutdoor: number | null,
  tempOutdoor: number | null,
  tempIndoor: number | null,
): number | null {
  if (rhOutdoor === null || !Number.isFinite(rhOutdoor)) return null;
  if (
    tempOutdoor === null ||
    tempIndoor === null ||
    !Number.isFinite(tempOutdoor) ||
    !Number.isFinite(tempIndoor)
  ) {
    return clampRh(rhOutdoor);
  }
  return clampRh((rhOutdoor * psat(tempOutdoor)) / psat(tempIndoor));
}

function clampRh(v: number): number {
  return Math.max(0, Math.min(100, v));
}

/** Minutes-of-day for an "HH:MM" string. NaN when malformed. */
export function hmToMinutes(timeStr: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(timeStr);
  if (!m) return NaN;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return NaN;
  return h * 60 + min;
}

/** Whether `nowMin` falls in the [start, end) window, wrapping past midnight. */
export function inWindow(nowMin: number, startMin: number, endMin: number): boolean {
  if (Number.isNaN(startMin) || Number.isNaN(endMin)) return false;
  if (startMin === endMin) return false;
  return startMin < endMin
    ? nowMin >= startMin && nowMin < endMin
    : nowMin >= startMin || nowMin < endMin;
}

/** Minutes from `fromMin` to the next `targetMin`, wrapping past midnight. */
export function minutesUntil(fromMin: number, targetMin: number): number {
  return (targetMin - fromMin + 1440) % 1440;
}

const round1 = (v: number): number => Math.round(v * 10) / 10;

/** Whether a relay/switch reading means "closed". Integrations report
 *  booleans, "ON"/"OFF" strings or 0/1 depending on the device. */
export function isSwitchOn(value: unknown): boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value > 0;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    if (v === "on" || v === "true" || v === "1") return true;
    if (v === "off" || v === "false" || v === "0") return false;
  }
  return null;
}

/**
 * Whether a motion/occupancy reading means "someone is there". Integrations
 * report booleans, strings ("ON", "true", "detected") or 0/1 depending on the
 * device, and a momentary detector may re-send the same truthy value.
 */
export function isMotionDetected(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value > 0;
  if (typeof value === "string") {
    const s = value.trim().toLowerCase();
    return s === "true" || s === "on" || s === "1" || s === "detected" || s === "occupied";
  }
  return false;
}

/**
 * Whether a flag param is on. Flags moved from `boolean` to `select` in 0.3.0
 * (the grouped recipe form has no checkbox renderer and showed a raw "false"),
 * so instances written before that still carry real booleans.
 */
export function flagOn(value: unknown): boolean {
  return value === true || value === "on" || value === "true";
}

/**
 * Shower detection is on unless it is explicitly turned off: instances written
 * before it existed carry no flag at all and get the behaviour.
 */
export function isShowerEnabled(params: Record<string, unknown>): boolean {
  return params.showerMode === undefined || flagOn(params.showerMode);
}

/**
 * Two-speed mode. Instances predating the explicit flag are recognised by
 * their high-speed equipment, so an existing configuration keeps working.
 */
export function isTwoSpeed(params: Record<string, unknown>): boolean {
  if (params.twoSpeed !== undefined) return flagOn(params.twoSpeed);
  return typeof params.vmcBoost === "string" && params.vmcBoost !== "";
}

// ============================================================
// Slots
// ============================================================

function buildSlots(): RecipeSlotDef[] {
  return [
    { id: "zone", name: "Zone", description: "Zone of the ventilation", type: "zone", required: true },
    // ── Ventilation ───────────────────────────────────────────
    // Slot counts per group are deliberate: the recipe form lays a group out
    // as `n <= 3 ? n : 2` columns, so a group must show 2, 3, 4 or 6 fields to
    // fill its rows. Booleans are `select`s because the grouped layout has no
    // checkbox renderer — it falls back to a text input showing "false".
    {
      id: "vmc",
      name: "Ventilation",
      description: "On/off equipment to drive",
      type: "equipment",
      required: true,
      constraints: { equipmentType: VMC_TYPES, crossZone: true },
      group: "vmc",
    },
    {
      id: "twoSpeed",
      name: "Two speeds",
      description: "Adds a high speed",
      type: "select",
      required: false,
      defaultValue: "off",
      options: [
        { value: "off", label: "No" },
        { value: "on", label: "Yes" },
      ],
      group: "vmc",
    },
    {
      id: "vmcBoost",
      name: "High speed",
      description: "Equipment of the second speed",
      type: "equipment",
      required: false,
      constraints: { equipmentType: VMC_TYPES, crossZone: true },
      hiddenWhen: { slot: "twoSpeed", equals: "off" },
      group: "vmc",
    },
    {
      id: "alwaysOn",
      name: "Low speed on",
      description: "Only the high speed is driven",
      type: "select",
      required: false,
      defaultValue: "off",
      options: [
        { value: "off", label: "No" },
        { value: "on", label: "Yes" },
      ],
      hiddenWhen: { slot: "twoSpeed", equals: "off" },
      group: "vmc",
    },

    {
      id: "sensors",
      name: "Humidity sensors",
      description: "Rooms the ventilation serves",
      type: "equipment",
      required: true,
      list: true,
      constraints: { equipmentType: SENSOR_TYPES, crossZone: true, includeDescendants: true },
      group: "sensors",
    },

    // ── Thresholds ────────────────────────────────────────────
    {
      id: "humidityMax",
      name: "Max humidity",
      description: "Starts above (%)",
      type: "number",
      required: false,
      defaultValue: 60,
      constraints: { min: 40, max: 90 },
      group: "thresholds",
    },
    {
      id: "humidityMin",
      name: "Target",
      description: "Stops below (%)",
      type: "number",
      required: false,
      defaultValue: 50,
      constraints: { min: 30, max: 80 },
      group: "thresholds",
    },
    {
      id: "boostDelta",
      name: "Boost margin",
      description: "Points over the max",
      type: "number",
      required: false,
      defaultValue: 5,
      constraints: { min: 0, max: 30 },
      hiddenWhen: { slot: "twoSpeed", equals: "off" },
      group: "thresholds",
    },

    // ── Outdoor air ───────────────────────────────────────────
    {
      id: "outdoorSensor",
      name: "Outdoor sensor",
      description: "Humidity, ideally temperature",
      type: "equipment",
      required: false,
      constraints: { equipmentType: ["weather", "sensor", "weather_forecast"], crossZone: true },
      group: "outdoor",
    },
    {
      id: "outdoorMargin",
      name: "Drying margin",
      description: "Minimum gain (points)",
      type: "number",
      required: false,
      defaultValue: 3,
      constraints: { min: 0, max: 15 },
      group: "outdoor",
    },

    // ── Occupancy ─────────────────────────────────────────────
    {
      id: "motionSensors",
      name: "Motion sensors",
      description: "Ventilate the toilets on use",
      type: "equipment",
      required: false,
      list: true,
      constraints: { equipmentType: MOTION_TYPES, crossZone: true, includeDescendants: true },
      group: "motion",
    },
    {
      id: "motionConfirm",
      name: "Confirmation",
      description: "Sustained motion",
      type: "duration",
      required: false,
      defaultValue: "1m",
      group: "motion",
    },
    {
      id: "motionRunAfter",
      name: "Extra run",
      description: "After last detection",
      type: "duration",
      required: false,
      defaultValue: "15m",
      group: "motion",
    },
    {
      id: "motionMaxRun",
      name: "Presence max",
      description: "Then a 30 min pause",
      type: "duration",
      required: false,
      defaultValue: "45m",
      group: "motion",
    },

    // ── Shower ────────────────────────────────────────────────
    {
      id: "showerMode",
      name: "Shower",
      description: "Extract on a shower",
      type: "select",
      required: false,
      defaultValue: "on",
      options: [
        { value: "on", label: "Yes" },
        { value: "off", label: "No" },
      ],
      group: "shower",
    },
    {
      id: "showerRise",
      name: "Shower rise",
      description: "Points, then learned",
      type: "number",
      required: false,
      defaultValue: 4,
      constraints: { min: 2, max: 15 },
      group: "shower",
    },
    {
      id: "showerMaxRun",
      name: "Shower max",
      description: "Cap of one cycle",
      type: "duration",
      required: false,
      defaultValue: "45m",
      // Deliberately not hidden when the detection is off: the group would
      // drop to a single field and leave a hole in the grid row.
      group: "shower",
    },

    // ── Guards ────────────────────────────────────────────────
    {
      id: "minRun",
      name: "Minimum run",
      description: "Anti short-cycling",
      type: "duration",
      required: false,
      defaultValue: "15m",
      group: "limits",
    },
    {
      id: "maxRun",
      name: "Maximum run",
      description: "Forced stop, 1 h off",
      type: "duration",
      required: false,
      defaultValue: "3h",
      group: "limits",
    },
    {
      id: "quietMode",
      name: "Quiet hours",
      description: "Nightly block",
      type: "select",
      required: false,
      defaultValue: "off",
      options: [
        { value: "off", label: "No" },
        { value: "on", label: "Yes" },
      ],
      group: "limits",
    },
    {
      id: "quietStart",
      name: "Quiet from",
      description: "Start of the window",
      type: "time",
      required: false,
      defaultValue: "22:00",
      hiddenWhen: { slot: "quietMode", equals: "off" },
      group: "limits",
    },
    {
      id: "quietEnd",
      name: "Quiet until",
      description: "End of the window",
      type: "time",
      required: false,
      defaultValue: "07:00",
      hiddenWhen: { slot: "quietMode", equals: "off" },
      group: "limits",
    },
    {
      id: "quietScope",
      name: "Quiet scope",
      description: "All or humidity",
      type: "select",
      required: false,
      defaultValue: "all",
      options: [
        { value: "all", label: "Everything" },
        { value: "humidity", label: "Humidity only" },
      ],
      hiddenWhen: { slot: "quietMode", equals: "off" },
      group: "limits",
    },
  ];
}

// ============================================================
// i18n
// ============================================================

const I18N_FR: RecipeLangPack = {
  name: "VMC hygro-pilotée",
  description:
    "Démarre la VMC quand une pièce dépasse l'humidité maximale et la maintient jusqu'à ce que toutes soient sous la cible. Tient compte de l'air extérieur : ventiler n'assèche que si l'air du dehors, réchauffé à la température intérieure, est plus sec. Détecte les douches — l'humidité qui monte en même temps que la température — et ventile jusqu'à ce que la pièce retrouve son taux d'avant la douche, même en plage silencieuse. Peut aussi extraire sur détection de présence (WC). À utiliser seule sur une VMC — une autre recette sur le même équipement entrerait en conflit.",
  slots: {
    zone: { name: "Zone", description: "Zone de la VMC" },
    sensors: { name: "Sondes d'humidité", description: "Pièces desservies par la VMC" },

    vmc: { name: "VMC", description: "Équipement on/off à piloter" },
    twoSpeed: {
      name: "2 vitesses",
      description: "Ajoute une grande vitesse",
      options: { off: "Non", on: "Oui" },
    },
    vmcBoost: { name: "Grande vitesse", description: "Équipement de la 2ᵉ vitesse" },
    alwaysOn: {
      name: "PV permanente",
      description: "Seule la grande vitesse tourne",
      options: { off: "Non", on: "Oui" },
    },

    humidityMax: { name: "Humidité maxi", description: "Démarrage (%)" },
    humidityMin: { name: "Cible", description: "Arrêt (%)" },
    boostDelta: { name: "Marge boost", description: "Points au-dessus" },

    outdoorSensor: { name: "Capteur extérieur", description: "Humidité + température" },
    outdoorMargin: { name: "Marge d'assèchement", description: "Gain minimal utile (points)" },

    motionSensors: { name: "Détecteurs", description: "Extraction sur passage aux WC" },
    motionConfirm: { name: "Confirmation", description: "Mouvement soutenu" },
    motionRunAfter: { name: "Prolongation", description: "Après la détection" },
    motionMaxRun: { name: "Maxi présence", description: "Puis 30 min de pause" },

    showerMode: {
      name: "Douche",
      description: "Sur douche détectée",
      options: { on: "Oui", off: "Non" },
    },
    showerRise: { name: "Seuil douche", description: "Points, puis appris" },
    showerMaxRun: { name: "Maxi séchage", description: "Plafond du cycle" },

    minRun: { name: "Marche mini", description: "Anti court-cycle" },
    maxRun: { name: "Marche maxi", description: "Arrêt forcé + repos" },
    quietMode: {
      name: "Silence",
      description: "Interdit la nuit",
      options: { off: "Non", on: "Oui" },
    },
    quietStart: { name: "Silence de", description: "Début de la plage" },
    quietEnd: { name: "Silence à", description: "Fin de la plage" },
    quietScope: {
      name: "Portée",
      description: "Tout ou humidité",
      options: { all: "Tout", humidity: "Humidité seulement" },
    },
  },
  groups: {
    sensors: "Pièces supervisées",
    vmc: "VMC",
    thresholds: "Seuils d'humidité",
    outdoor: "Air extérieur",
    motion: "Présence (WC)",
    shower: "Douche",
    limits: "Garde-fous",
  },
};

// ============================================================
// Binding resolution
// ============================================================

/** On or off: the current name, then the one before Sowel 1.109.0. */
const ON_OFF_CATEGORIES = ["on_off_state", "light_state"];

function findAlias(
  eq: EquipmentLite | null,
  categories: string[],
  aliasHints: string[],
): string | null {
  if (!eq) return null;
  for (const c of categories) {
    const b = eq.dataBindings.find((d) => d.category === c);
    if (b) return b.alias;
  }
  for (const a of aliasHints) {
    const b = eq.dataBindings.find((d) => d.alias === a);
    if (b) return b.alias;
  }
  return null;
}

/** Power order alias of an on/off equipment, or null when it exposes none. */
export function findPowerOrderAlias(eq: EquipmentLite | null): string | null {
  if (!eq) return null;
  const byCategory = eq.orderBindings.find((o) => o.category === "toggle_power");
  if (byCategory) return byCategory.alias;
  const byAlias = eq.orderBindings.find(
    (o) => o.alias === "state" || o.alias === "power" || o.alias === "switch",
  );
  if (byAlias) return byAlias.alias;
  const boolean = eq.orderBindings.find((o) => o.type === "boolean");
  return boolean ? boolean.alias : null;
}

const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

function bindingValue(eq: EquipmentLite | null, alias: string | null): number | null {
  if (!eq || !alias) return null;
  return num(eq.dataBindings.find((b) => b.alias === alias)?.value);
}

function bindingUpdatedAt(eq: EquipmentLite | null, alias: string | null): number {
  if (!eq || !alias) return 0;
  const raw = eq.dataBindings.find((b) => b.alias === alias)?.lastUpdated;
  if (typeof raw !== "string") return 0;
  const t = Date.parse(raw);
  return Number.isNaN(t) ? 0 : t;
}

// ============================================================
// Recipe definition
// ============================================================

export function createRecipe(): RecipeDefinition {
  return {
    id: "vmc-humidity",
    name: "VMC Humidity Control",
    description:
      "Starts the ventilation when a room rises above the maximum humidity and keeps it running until every room is back under the target. Accounts for outdoor air: ventilating only dries when the outside air, warmed to the indoor temperature, is drier. Detects showers — humidity climbing together with the temperature — and ventilates until the room is back to its pre-shower level, quiet window included. Optional motion sensors also extract on use (toilets). Use it alone on a ventilation — another recipe on the same equipment would fight it.",

    slots: buildSlots(),

    i18n: { fr: I18N_FR },

    // ============================================================
    // Validation
    // ============================================================

    validate(params: Record<string, unknown>, ctx: RecipeContext): void {
      if (typeof params.zone !== "string" || !params.zone) {
        throw new Error("zone parameter is required");
      }
      if (!ctx.zoneManager.getById(params.zone)) {
        throw new Error("Zone not found");
      }

      const sensorIds = Array.isArray(params.sensors)
        ? (params.sensors as unknown[]).filter((s): s is string => typeof s === "string")
        : typeof params.sensors === "string" && params.sensors
          ? [params.sensors]
          : [];
      if (sensorIds.length === 0) {
        throw new Error("At least one humidity sensor is required");
      }
      for (const id of sensorIds) {
        const eq = ctx.equipmentManager.getByIdWithDetails(id);
        if (!eq) throw new Error(`Sensor equipment not found: ${id}`);
        if (!findAlias(eq, ["humidity"], ["humidity", "humidity_1"])) {
          throw new Error(`Sensor "${eq.name}" does not report humidity`);
        }
      }

      if (typeof params.vmc !== "string" || !params.vmc) {
        throw new Error("vmc parameter is required");
      }
      const vmcEq = ctx.equipmentManager.getByIdWithDetails(params.vmc);
      if (!vmcEq) throw new Error("Ventilation equipment not found");
      // A native `vmc` equipment (spec 153) is driven through its `speed` order
      // (off/v1/v2), which the core decomposes with its own safety interlock;
      // it needs no separate high-speed equipment and ignores the two-speed
      // slots below.
      const nativeVmc = vmcEq.type === "vmc";
      if (!nativeVmc && !findPowerOrderAlias(vmcEq)) {
        throw new Error(`Ventilation "${vmcEq.name}" exposes no on/off order`);
      }

      const twoSpeed = !nativeVmc && isTwoSpeed(params);
      const boostId = twoSpeed && typeof params.vmcBoost === "string" ? params.vmcBoost : "";
      if (twoSpeed && !boostId) {
        throw new Error("A two-speed unit needs its high-speed equipment");
      }
      if (boostId) {
        const boostEq = ctx.equipmentManager.getByIdWithDetails(boostId);
        if (!boostEq) throw new Error("High-speed equipment not found");
        if (!findPowerOrderAlias(boostEq)) {
          throw new Error(`High-speed "${boostEq.name}" exposes no on/off order`);
        }
        if (boostId === params.vmc) {
          throw new Error("High-speed equipment must differ from the ventilation equipment");
        }
      }
      // `alwaysOn` is deliberately NOT checked here. The form hides a slot but
      // keeps its value, so switching back to a single-speed unit leaves
      // "permanent low speed" set to yes behind the scenes. A hidden field
      // must never be able to block a save: the value is simply ignored,
      // exactly as createInstance ignores it without a high-speed equipment.

      if (typeof params.outdoorSensor === "string" && params.outdoorSensor) {
        const outEq = ctx.equipmentManager.getByIdWithDetails(params.outdoorSensor);
        if (!outEq) throw new Error("Outdoor equipment not found");
        if (!findAlias(outEq, ["humidity_outdoor", "humidity"], ["humidity"])) {
          throw new Error(`Outdoor equipment "${outEq.name}" does not report humidity`);
        }
      }

      const max = Number(params.humidityMax ?? 60);
      const min = Number(params.humidityMin ?? 50);
      if (!Number.isFinite(max) || !Number.isFinite(min)) {
        throw new Error("Humidity thresholds must be numbers");
      }
      if (min >= max) {
        throw new Error("Target humidity must be lower than the maximum humidity");
      }

      const minRun = ctx.helpers.parseDuration(params.minRun ?? "15m");
      const maxRun = ctx.helpers.parseDuration(params.maxRun ?? "3h");
      if (!(maxRun > 0) || !(minRun >= 0)) {
        throw new Error("Run durations must be positive (e.g. 15m, 3h)");
      }
      if (minRun >= maxRun) {
        throw new Error("Minimum run time must be shorter than the maximum run time");
      }

      if (params.quietMode === "on") {
        if (Number.isNaN(hmToMinutes(String(params.quietStart ?? "22:00")))) {
          throw new Error("Quiet start must be HH:MM");
        }
        if (Number.isNaN(hmToMinutes(String(params.quietEnd ?? "07:00")))) {
          throw new Error("Quiet end must be HH:MM");
        }
      }

      const motionIds = Array.isArray(params.motionSensors)
        ? (params.motionSensors as unknown[]).filter((s): s is string => typeof s === "string")
        : typeof params.motionSensors === "string" && params.motionSensors
          ? [params.motionSensors]
          : [];
      for (const id of motionIds) {
        const eq = ctx.equipmentManager.getByIdWithDetails(id);
        if (!eq) throw new Error(`Motion equipment not found: ${id}`);
        if (!findAlias(eq, ["motion", "camera_detection"], ["motion", "occupancy"])) {
          throw new Error(`Sensor "${eq.name}" reports no motion`);
        }
      }
      if (motionIds.length > 0) {
        const confirm = ctx.helpers.parseDuration(params.motionConfirm ?? "1m");
        const after = ctx.helpers.parseDuration(params.motionRunAfter ?? "15m");
        const motionMax = ctx.helpers.parseDuration(params.motionMaxRun ?? "45m");
        if (!(after > 0) || !(motionMax > 0)) {
          throw new Error("Occupancy durations must be positive (e.g. 15m, 45m)");
        }
        if (confirm >= motionMax) {
          throw new Error("Occupancy confirmation must be shorter than the occupancy maximum");
        }
      }

      if (isShowerEnabled(params)) {
        const showerMax = ctx.helpers.parseDuration(params.showerMaxRun ?? "45m");
        if (!(showerMax > 0)) {
          throw new Error("Shower drying cap must be positive (e.g. 1h)");
        }
        const rise = Number(params.showerRise ?? 4);
        if (!Number.isFinite(rise) || rise < 2) {
          throw new Error("Shower rise must be at least 2 points of humidity");
        }
      }
    },

    // ============================================================
    // Instance
    // ============================================================

    createInstance(params: Record<string, unknown>, ctx: RecipeContext): RecipeInstanceHandle {
      // ── Params ──────────────────────────────────────────────
      const sensorIds = Array.isArray(params.sensors)
        ? (params.sensors as unknown[]).filter((s): s is string => typeof s === "string")
        : typeof params.sensors === "string" && params.sensors
          ? [params.sensors]
          : [];
      const vmcId = params.vmc as string;
      // Spec 153 — a native `vmc` equipment is a single 2-speed unit driven by
      // a `speed` order; it never uses a separate boost equipment or the
      // permanent-low-speed trick.
      const nativeVmc = ctx.equipmentManager.getByIdWithDetails(vmcId)?.type === "vmc";
      const boostId =
        !nativeVmc && isTwoSpeed(params) && typeof params.vmcBoost === "string" && params.vmcBoost
          ? params.vmcBoost
          : null;
      const alwaysOn = !nativeVmc && flagOn(params.alwaysOn) && boostId !== null;
      const humidityMax = Number(params.humidityMax ?? 60);
      const humidityMin = Number(params.humidityMin ?? 50);
      const boostDelta = Number(params.boostDelta ?? 5);
      const outdoorId =
        typeof params.outdoorSensor === "string" && params.outdoorSensor
          ? params.outdoorSensor
          : null;
      const outdoorMargin = Number(params.outdoorMargin ?? 3);
      const minRunMs = ctx.helpers.parseDuration(params.minRun ?? "15m");
      const maxRunMs = ctx.helpers.parseDuration(params.maxRun ?? "3h");
      const quietEnabled = params.quietMode === "on";
      const quietStartMin = hmToMinutes(String(params.quietStart ?? "22:00"));
      const quietEndMin = hmToMinutes(String(params.quietEnd ?? "07:00"));
      const quietScope = params.quietScope === "humidity" ? "humidity" : "all";
      const motionIds = Array.isArray(params.motionSensors)
        ? (params.motionSensors as unknown[]).filter((s): s is string => typeof s === "string")
        : typeof params.motionSensors === "string" && params.motionSensors
          ? [params.motionSensors]
          : [];
      const motionConfirmMs = ctx.helpers.parseDuration(params.motionConfirm ?? "1m");
      const motionRunAfterMs = ctx.helpers.parseDuration(params.motionRunAfter ?? "15m");
      const motionMaxRunMs = ctx.helpers.parseDuration(params.motionMaxRun ?? "45m");
      const showerEnabled = isShowerEnabled(params);
      const showerMaxRunMs = ctx.helpers.parseDuration(params.showerMaxRun ?? "45m");
      const showerRisePts = Number(params.showerRise ?? 4);

      // ── Resolve equipments and aliases once ─────────────────
      const vmcEq = ctx.equipmentManager.getByIdWithDetails(vmcId);
      const boostEq = boostId ? ctx.equipmentManager.getByIdWithDetails(boostId) : null;
      const outdoorEq = outdoorId ? ctx.equipmentManager.getByIdWithDetails(outdoorId) : null;

      // Native VMC: the single logical `speed` order (off/v1/v2). Legacy: the
      // on/off relay power order.
      const vmcOrderAlias = nativeVmc ? "speed" : (findPowerOrderAlias(vmcEq) ?? "state");
      // What the relay actually reports, so the recipe can tell its own orders
      // from someone else's — and notice when its model of the world is stale.
      const vmcStateAlias = findAlias(vmcEq, ON_OFF_CATEGORIES, ["state", "power", "switch"]);
      const boostStateAlias = boostEq
        ? findAlias(boostEq, ON_OFF_CATEGORIES, ["state", "power", "switch"])
        : null;
      const boostOrderAlias = boostEq ? (findPowerOrderAlias(boostEq) ?? "state") : null;

      const outdoorHumAlias = findAlias(outdoorEq, ["humidity_outdoor", "humidity"], ["humidity"]);
      const outdoorTempAlias = findAlias(
        outdoorEq,
        ["temperature_outdoor", "temperature"],
        ["temperature"],
      );

      interface Room {
        id: string;
        name: string;
        humAlias: string;
        tempAlias: string | null;
        humidity: number | null;
        humidityAt: number;
        temperature: number | null;
      }

      const rooms: Room[] = [];
      for (const id of sensorIds) {
        const eq = ctx.equipmentManager.getByIdWithDetails(id);
        if (!eq) {
          ctx.log(`Capteur introuvable (${id.slice(0, 8)}), ignoré`, "warn");
          continue;
        }
        const humAlias = findAlias(eq, ["humidity"], ["humidity", "humidity_1"]);
        if (!humAlias) {
          ctx.log(`Capteur "${eq.name}" sans humidité, ignoré`, "warn");
          continue;
        }
        const tempAlias = findAlias(eq, ["temperature"], ["temperature"]);
        // A journal has to name the room, not the probe. Zigbee sensors all
        // arrive called "Température", so every line read "Température à
        // 60.1 %" whichever bathroom it was. The zone carries the real name.
        const zoneName = eq.zoneId ? (ctx.zoneManager.getById(eq.zoneId)?.name ?? null) : null;
        rooms.push({
          id,
          name: zoneName ?? eq.name,
          humAlias,
          tempAlias,
          humidity: bindingValue(eq, humAlias),
          humidityAt: bindingUpdatedAt(eq, humAlias) || Date.now(),
          temperature: bindingValue(eq, tempAlias),
        });
      }

      // Two probes can still land on one label — the same zone, or no zone at
      // all and the Zigbee default name on both. Renaming in place while
      // filtering on the names being renamed got this wrong twice over: the
      // first twin was renamed, which hid the second from its own filter and
      // left it untouched, and a probe with no zone had the equipment name on
      // both sides of the parenthesis, so a pair read
      // "Température (Température), Température".
      //
      // Decide once per group instead, and only with something that
      // discriminates: the equipment names when they are all distinct and add
      // anything to the label, the id prefix otherwise — the same prefix the
      // "capteur introuvable" warnings above quote.
      const byLabel = new Map<string, Room[]>();
      for (const r of rooms) {
        const group = byLabel.get(r.name);
        if (group) group.push(r);
        else byLabel.set(r.name, [r]);
      }
      for (const [label, group] of byLabel) {
        if (group.length < 2) continue;
        const names = group.map((r) => ctx.equipmentManager.getByIdWithDetails(r.id)?.name ?? "");
        const namesDiscriminate =
          names.every((n) => n !== "" && n !== label) && new Set(names).size === group.length;
        group.forEach((r, i) => {
          r.name = namesDiscriminate ? `${label} (${names[i]})` : `${label} (${r.id.slice(0, 8)})`;
        });
      }

      let outdoorHumidity = bindingValue(outdoorEq, outdoorHumAlias);
      let outdoorTemp = bindingValue(outdoorEq, outdoorTempAlias);

      interface MotionSensor {
        id: string;
        name: string;
        alias: string;
        /** Start of the current burst of detections (null when idle). */
        firstAt: number | null;
        /** Last detection of the current burst. */
        lastAt: number | null;
      }

      const motionSensors: MotionSensor[] = [];
      for (const id of motionIds) {
        const eq = ctx.equipmentManager.getByIdWithDetails(id);
        if (!eq) {
          ctx.log(`Détecteur introuvable (${id.slice(0, 8)}), ignoré`, "warn");
          continue;
        }
        const alias = findAlias(eq, ["motion", "camera_detection"], ["motion", "occupancy"]);
        if (!alias) {
          ctx.log(`Détecteur "${eq.name}" sans donnée de mouvement, ignoré`, "warn");
          continue;
        }
        const zoneName = eq.zoneId ? (ctx.zoneManager.getById(eq.zoneId)?.name ?? null) : null;
        motionSensors.push({ id, name: zoneName ?? eq.name, alias, firstAt: null, lastAt: null });
      }

      // ── Runtime state ───────────────────────────────────────
      let running = false; // humidity-driven cycle
      let runStartedAt = 0;
      let motionRunning = false; // occupancy-driven cycle
      let motionRunStartedAt = 0;
      // Restored from the persisted state so a restart (recipe update, param
      // edit) remembers what this recipe switched on — otherwise a VMC turned
      // on by the previous run would never be turned off again. null = the
      // recipe has never driven this output, so it must not force it off.
      const restoreBool = (key: string): boolean | null => {
        const v = ctx.state.get(key);
        return typeof v === "boolean" ? v : null;
      };
      /**
       * Stand-down deadlines outlive the instance. A recipe update restarts
       * every instance, and an in-memory latch would hand back a ventilation
       * the recipe had just decided to leave alone for an hour — the "the VMC
       * comes on right after an update" report.
       */
      const restoreTime = (key: string): number => {
        const v = ctx.state.get(key);
        return typeof v === "number" && Number.isFinite(v) ? v : 0;
      };
      let blockedUntil = restoreTime("blockedUntil");
      let motionBlockedUntil = restoreTime("motionBlockedUntil");
      const setBlockedUntil = (at: number) => {
        blockedUntil = at;
        putState("blockedUntil", at);
      };
      const setMotionBlockedUntil = (at: number) => {
        motionBlockedUntil = at;
        putState("motionBlockedUntil", at);
      };

      let mainOn: boolean | null = restoreBool("vmcOn");
      let vmcObserved: boolean | null = null;
      let boostObserved: boolean | null = null;
      /** True once the relay has reported the state we ordered. Silence is not
       *  evidence: a binding that never agrees says nothing about who acted. */
      let vmcAgreed = false;
      let mismatchSince: number | null = null;
      let lastQuietEnforceAt = 0;
      let boostOn: boolean | null = restoreBool("boostOn");
      // Native VMC: the last speed the recipe commanded (off/v1/v2). null = never
      // driven, so a restart must not force an OFF onto a unit running by hand.
      let lastSpeed: string | null =
        typeof ctx.state.get("vmcSpeed") === "string" ? (ctx.state.get("vmcSpeed") as string) : null;
      let highDemand = false; // high-speed hysteresis of the humidity cycle
      let stopped = false;
      const lastSeen = new Map<string, unknown>();

      // evaluate() runs every 30 s; each ctx.state.set writes to SQLite and
      // pushes a WebSocket update, so only write what actually changed.
      const stateCache = new Map<string, unknown>();
      const putState = (key: string, value: unknown) => {
        if (stateCache.has(key) && stateCache.get(key) === value) return;
        stateCache.set(key, value);
        ctx.state.set(key, value);
      };

      const setStatus = (status: string, detail: string) => {
        putState("status", status);
        putState("reason", detail);
      };

      const sendOrder = (equipmentId: string, alias: string, value: boolean, what: string) => {
        ctx.dispatchOrder(equipmentId, alias, value)
          .then((res) => {
            if (res && res.success === false) {
              ctx.log(`Échec ordre ${what} : ${res.error ?? "erreur"}`, "error");
            }
          })
          .catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            ctx.log(`Échec ordre ${what} : ${msg}`, "error");
          });
      };

      /** Native VMC: dispatch the `speed` order (off/v1/v2). The core enforces
       *  the break-before-make relay interlock, so the recipe just names a speed. */
      const sendSpeed = (target: string) => {
        ctx.dispatchOrder(vmcId, "speed", target)
          .then((res) => {
            if (res && res.success === false) {
              ctx.log(`Échec ordre vitesse : ${res.error ?? "erreur"}`, "error");
            }
          })
          .catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            ctx.log(`Échec ordre vitesse : ${msg}`, "error");
          });
      };

      /**
       * Native VMC output: one `speed` order per transition. Mirrors setMain's
       * startup silence (a fresh instance must not force an OFF onto a unit
       * running by hand) and its "already there" short-circuit.
       */
      const applyNativeSpeed = (extraction: boolean, high: boolean, why: string): boolean => {
        const target = !extraction ? "off" : high ? "v2" : "v1";
        if (lastSpeed === target) return false;
        const firstAssert = lastSpeed === null;
        lastSpeed = target;
        mainOn = extraction;
        boostOn = extraction && high;
        putState("vmcOn", extraction);
        putState("boostOn", extraction && high);
        putState("vmcSpeed", target);
        if (firstAssert && target === "off") return true;
        const label = target === "off" ? "arrêt" : target === "v2" ? "grande vitesse" : "petite vitesse";
        ctx.log(`VMC → ${label} — ${why}`);
        sendSpeed(target);
        return true;
      };

      // An instance is restarted on every recipe update or param edit. Coming
      // up with nothing to do must stay silent: forcing an OFF at startup
      // would fight whoever switched the VMC on by hand.
      const setMain = (on: boolean, why: string): boolean => {
        if (mainOn === on) return false;
        const firstAssert = mainOn === null;
        mainOn = on;
        putState("vmcOn", on);
        vmcAgreed = false; // wait for the relay to confirm this one
        if (firstAssert && !on) return true;
        // The relay is already there — usually after a restart, where the
        // recipe re-decides from scratch while the ventilation never stopped.
        // Sending the order anyway produces no state change, and the core's
        // delivery confirmation (spec 141) rightly reports an order nothing
        // answered.
        if (vmcObserved === on) {
          vmcAgreed = true;
          ctx.log(`VMC déjà ${on ? "en marche" : "à l'arrêt"} — ${why}`);
          return true;
        }
        ctx.log(`VMC ${on ? "ON" : "OFF"} — ${why}`);
        sendOrder(vmcId, vmcOrderAlias, on, "VMC");
        return true;
      };

      const setBoost = (on: boolean, why: string): boolean => {
        if (!boostId || !boostOrderAlias || boostOn === on) return false;
        const firstAssert = boostOn === null;
        boostOn = on;
        putState("boostOn", on);
        if (firstAssert && !on) return true;
        if (boostObserved === on) {
          ctx.log(`Grande vitesse déjà ${on ? "en marche" : "à l'arrêt"} — ${why}`);
          return true;
        }
        ctx.log(`Grande vitesse ${on ? "ON" : "OFF"} — ${why}`);
        sendOrder(boostId, boostOrderAlias, on, "grande vitesse");
        return true;
      };

      /**
       * Single place where the two cycles (humidity, occupancy) become orders.
       *
       * With a permanent low speed the main equipment is never switched off,
       * so extraction can only mean the high speed — otherwise the recipe
       * would "run" without changing anything.
       */
      const applyOutputs = (extraction: boolean, high: boolean, why: string): boolean => {
        if (nativeVmc) return applyNativeSpeed(extraction, high, why);
        if (alwaysOn) {
          setMain(true, "petite vitesse permanente");
          return setBoost(extraction, why);
        }
        const changed = setMain(extraction, why);
        const boostChanged = boostId ? setBoost(extraction && high, why) : false;
        return changed || boostChanged;
      };

      /**
       * Re-read every binding from the equipment manager.
       *
       * Events alone are not enough: `equipment.data.changed` only fires when
       * the value actually CHANGES, so a room sitting at a stable 65 % emits
       * nothing for hours. Freshness must come from the binding's own
       * `lastUpdated`, which the core refreshes on every device report.
       */
      const refreshReadings = (now: number) => {
        for (const r of rooms) {
          const eq = ctx.equipmentManager.getByIdWithDetails(r.id);
          if (!eq) continue; // equipment gone: keep the last value, staleness will catch it
          const value = bindingValue(eq, r.humAlias);
          if (value !== null) {
            r.humidity = value;
            r.humidityAt = bindingUpdatedAt(eq, r.humAlias) || r.humidityAt || now;
          }
          if (r.tempAlias) {
            const t = bindingValue(eq, r.tempAlias);
            if (t !== null) r.temperature = t;
          }
        }
        if (outdoorId) {
          const eq = ctx.equipmentManager.getByIdWithDetails(outdoorId);
          if (eq) {
            const hum = bindingValue(eq, outdoorHumAlias);
            if (hum !== null) outdoorHumidity = hum;
            const t = bindingValue(eq, outdoorTempAlias);
            if (t !== null) outdoorTemp = t;
          }
        }
        if (vmcStateAlias) {
          const eq = ctx.equipmentManager.getByIdWithDetails(vmcId);
          const raw = eq?.dataBindings.find((b) => b.alias === vmcStateAlias)?.value;
          vmcObserved = isSwitchOn(raw);
        }
        if (boostId && boostStateAlias) {
          const eq = ctx.equipmentManager.getByIdWithDetails(boostId);
          const raw = eq?.dataBindings.find((b) => b.alias === boostStateAlias)?.value;
          boostObserved = isSwitchOn(raw);
        }
        // A PIR that holds `occupancy = true` emits no further event: read the
        // level too, so an ongoing presence keeps refreshing the burst.
        for (const m of motionSensors) {
          const eq = ctx.equipmentManager.getByIdWithDetails(m.id);
          if (!eq) continue;
          const raw = eq.dataBindings.find((b) => b.alias === m.alias)?.value;
          if (isMotionDetected(raw)) noteMotion(m, now);
        }
      };

      /**
       * Record a detection, growing the current burst or opening a new one.
       *
       * Bursts are what tells a real visit from a stray detection: someone in
       * the room keeps the sensor firing, a passer-by seen through an open
       * door produces one short burst and nothing more.
       */
      const noteMotion = (m: MotionSensor, now: number) => {
        if (m.lastAt !== null && now - m.lastAt > MOTION_BURST_GAP_MS) {
          m.firstAt = now; // the previous burst is over — this is a new one
        } else if (m.firstAt === null) {
          m.firstAt = now;
        }
        m.lastAt = now;
      };

      /** Occupancy is confirmed once a burst has lasted `motionConfirm`. */
      const motionState = (now: number) => {
        let lastAt = 0;
        let confirmedBy: string | null = null;
        for (const m of motionSensors) {
          if (m.lastAt === null || m.firstAt === null) continue;
          if (m.lastAt > lastAt) lastAt = m.lastAt;
          if (m.lastAt - m.firstAt >= motionConfirmMs && now - m.lastAt <= motionRunAfterMs) {
            confirmedBy = m.name;
          }
        }
        return { lastAt, confirmedBy };
      };

      // ── Shower detection ────────────────────────────────────
      // The detector itself lives in `shower-detector.ts`: it knows nothing of
      // Sowel, so it can be copied as-is into any other recipe that needs the
      // same signal. What stays here is the policy — what a shower is worth.
      const showerDetector = createShowerDetector();

      interface ShowerCycle {
        /** Kept here rather than read back from the equipment: the log has to
         *  name the room even if its sensor disappears mid-cycle. */
        name: string;
        /** Humidity the room must come back to — its level before the shower. */
        target: number;
        startedAt: number;
        /** Where the room stood before the shower, and the highest it reached:
         *  their difference is what this room's bar is fitted on. */
        baseline: number;
        peak: number;
      }
      /** One entry per room still drying out. */
      const showerCycles = new Map<string, ShowerCycle>();

      /**
       * A drying cycle outlives the instance, like the stand-down deadlines
       * above: a recipe update in the middle of a shower would otherwise leave
       * a saturated bathroom with nothing running.
       */
      const restoreShowerCycles = () => {
        const raw = ctx.state.get("showerCycles");
        if (typeof raw !== "string" || !raw) return;
        try {
          const parsed: unknown = JSON.parse(raw);
          if (!Array.isArray(parsed)) return;
          for (const entry of parsed) {
            if (!Array.isArray(entry) || entry.length !== 2) continue;
            const [id, cycle] = entry as [unknown, Partial<ShowerCycle>];
            if (typeof id !== "string" || !cycle) continue;
            if (typeof cycle.target !== "number" || typeof cycle.startedAt !== "number") continue;
            showerCycles.set(id, {
              name: typeof cycle.name === "string" ? cycle.name : id.slice(0, 8),
              target: cycle.target,
              startedAt: cycle.startedAt,
              // Cycles written before the fit existed carry neither, and the
              // target is what they knew about the room's own level.
              baseline: typeof cycle.baseline === "number" ? cycle.baseline : cycle.target,
              peak: typeof cycle.peak === "number" ? cycle.peak : cycle.target,
            });
          }
        } catch {
          // A state entry we cannot read is not worth a crash — the worst case
          // is a bathroom that falls back to the plain humidity thresholds.
        }
      };
      restoreShowerCycles();

      const saveShowerCycles = () => {
        putState("showerCycles", JSON.stringify([...showerCycles.entries()]));
      };

      /**
       * What a shower does to each room, in points of relative humidity —
       * the only thing that can tell a large bathroom with the probe over the
       * door from a small one with the probe beside the shower.
       */
      const showerAmplitudes = new Map<string, number[]>();
      const restoreAmplitudes = () => {
        const raw = ctx.state.get("showerAmplitudes");
        if (typeof raw !== "string" || !raw) return;
        try {
          const parsed: unknown = JSON.parse(raw);
          if (!Array.isArray(parsed)) return;
          for (const entry of parsed) {
            if (!Array.isArray(entry) || entry.length !== 2) continue;
            const [id, values] = entry as [unknown, unknown];
            if (typeof id !== "string" || !Array.isArray(values)) continue;
            const kept = values.filter((v): v is number => typeof v === "number" && v > 0);
            if (kept.length > 0) showerAmplitudes.set(id, kept.slice(-SHOWER_AMPLITUDE_KEEP));
          }
        } catch {
          // Unreadable history: the rooms simply start from the configured bar.
        }
      };
      restoreAmplitudes();

      /** This room's bar — the configured one until the room has shown two. */
      const barFor = (id: string): number =>
        showerBar(showerAmplitudes.get(id) ?? [], showerRisePts);

      /** Fold a finished cycle into the room's history, and say so if the bar
       *  it will use next time actually moved. */
      const recordAmplitude = (id: string, name: string, amplitude: number) => {
        if (!(amplitude > 0)) return;
        const before = barFor(id);
        const values = showerAmplitudes.get(id) ?? [];
        values.push(round1(amplitude));
        showerAmplitudes.set(id, values.slice(-SHOWER_AMPLITUDE_KEEP));
        putState("showerAmplitudes", JSON.stringify([...showerAmplitudes.entries()]));
        const after = barFor(id);
        if (Math.abs(after - before) >= 0.5) {
          ctx.log(
            `${name} : seuil de détection ${before} → ${after} pts — les douches y font ${round1(median(showerAmplitudes.get(id) ?? []))} pts`,
          );
        }
      };

      /** Feed every fresh room to the detector, and collect what it names. */
      const pollShowers = (now: number): Array<{ room: Room; hit: ShowerHit }> => {
        const hits: Array<{ room: Room; hit: ShowerHit }> = [];
        for (const r of rooms) {
          if (r.humidity === null || now - r.humidityAt > STALE_READING_MS) continue;
          const hit = showerDetector.sample(
            r.id,
            { at: now, humidity: r.humidity, temperature: r.temperature },
            { risePts: barFor(r.id) },
          );
          if (hit !== null) hits.push({ room: r, hit });
        }
        return hits;
      };

      const fmt = (ms: number) => ctx.helpers.formatDuration(ms);
      const quietText = `${String(params.quietStart ?? "22:00")}–${String(params.quietEnd ?? "07:00")}`;

      /**
       * Why the ventilation is about to change state, in the words a human
       * reads in the journal.
       *
       * Collected rather than logged on the spot: a cycle starting and the
       * relay switching on are one event, and writing both produced the
       * duplicated pair the journal was full of —
       *   `Extraction humidité — Température à 60.1 % (plancher 42.5 %…)`
       *   `VMC ON — Extraction en cours — Température à 60.1 % (plancher…)`
       * At the end of the tick these become a single `VMC ON — <cause>` when
       * the output moved, and stand on their own when it did not (the
       * humidity cycle ending while a visit keeps the ventilation running).
       */
      let causes: string[] = [];
      const because = (cause: string) => causes.push(cause);

      const startHumidityRun = (why: string) => {
        running = true;
        runStartedAt = Date.now();
        putState("running", true);
        because(why);
      };

      const stopHumidityRun = (why: string) => {
        running = false;
        highDemand = false;
        putState("running", false);
        because(why);
      };

      // ── Core evaluation ─────────────────────────────────────
      const evaluate = () => {
        if (stopped) return;
        const now = Date.now();
        const d = new Date(now);
        const nowMin = d.getHours() * 60 + d.getMinutes();
        causes = [];

        refreshReadings(now);

        const quiet = quietEnabled && inWindow(nowMin, quietStartMin, quietEndMin);

        // ══ Occupancy cycle (toilets) ═════════════════════════
        const { lastAt: lastMotionAt, confirmedBy } = motionState(now);
        const quietBlocksMotion = quiet && quietScope === "all";

        if (motionRunning) {
          if (quietBlocksMotion) {
            motionRunning = false;
            because(`Fin de la présence — plage silencieuse (${quietText})`);
          } else if (now - motionRunStartedAt >= motionMaxRunMs) {
            // Sustained detections for that long are not a toilet visit —
            // most likely an open door watching a busy hallway.
            motionRunning = false;
            setMotionBlockedUntil(now + MOTION_BLOCK_MS);
            because(
              `Fin de la présence — ${fmt(motionMaxRunMs)} de détections d'affilée, ce n'est plus un passage (porte ouverte ?), pause ${fmt(MOTION_BLOCK_MS)}`,
            );
          } else if (lastMotionAt === 0 || now - lastMotionAt > motionRunAfterMs) {
            motionRunning = false;
            because(`Fin de la présence — ${fmt(motionRunAfterMs)} sans détection`);
          }
        } else if (!quietBlocksMotion && now >= motionBlockedUntil && confirmedBy !== null) {
          motionRunning = true;
          motionRunStartedAt = now;
          because(`Présence confirmée — ${confirmedBy}`);
        }
        putState("motionRunning", motionRunning);

        // ══ Shower cycle (bathrooms) ══════════════════════════
        // A shower is answered on its own terms. Not "run until 50 %" — a
        // bathroom that sat at 46 % before someone showered is not dry at 50 %
        // — but "run until the room is back where it was". And it is the one
        // demand the quiet window does not hold back: a bathroom left
        // saturated at 23:00 is still wet at 07:00, and the extra minutes cost
        // less noise than a night of condensation costs in mould.
        if (showerEnabled) {
          for (const { room, hit } of pollShowers(now)) {
            const rh = room.humidity as number;
            const floor = ventilationFloor(
              outdoorHumidity,
              outdoorTemp,
              room.temperature ?? ASSUMED_INDOOR_TEMP,
            );
            const gained = round1(hit.gain);
            const existing = showerCycles.get(room.id);
            if (floor !== null && rh <= floor) {
              // The outdoor drying margin is deliberately NOT applied here: a
              // shower is a known event, not a marginal call. What does still
              // apply is the physics — air wetter than the room adds water,
              // and no amount of run time fixes that.
              ctx.log(
                `Douche détectée (${room.name}, +${gained} pts) — rien à extraire, l'air extérieur est plus humide (plancher ${round1(floor)} %)`,
              );
            } else if (existing !== undefined) {
              // A second shower in the same room: the level to come back to is
              // still the one before anybody ran the water, so the target
              // stands — but the cap gets its full time again.
              existing.startedAt = now;
              ctx.log(
                `Nouvelle douche ${room.name} — +${gained} pts d'eau : séchage prolongé, toujours jusqu'à ${existing.target} %`,
              );
            } else if (now < blockedUntil) {
              // Someone cut the ventilation by hand, or the maximum run time
              // just forced it off. Both are instructions; say what was
              // skipped rather than arguing with them in silence.
              ctx.log(
                `Douche détectée (${room.name}, +${gained} pts) — VMC au repos jusqu'à ${new Date(blockedUntil).toLocaleTimeString("fr-FR")}, pas de séchage`,
                "warn",
              );
            } else {
              const target = showerTarget(hit.baseline, humidityMin);
              showerCycles.set(room.id, {
                name: room.name,
                target,
                startedAt: now,
                baseline: hit.baseline,
                peak: rh,
              });
              because(
                `Douche ${room.name} — ${round1(rh)} %, +${gained} pts d'eau (seuil ${round1(hit.risePts)}) : séchage jusqu'à ${target} %`,
              );
            }
          }

          for (const [id, cycle] of [...showerCycles]) {
            const room = rooms.find((r) => r.id === id);
            const rh = room?.humidity ?? null;
            if (room === undefined || rh === null || now - room.humidityAt > STALE_READING_MS) {
              showerCycles.delete(id);
              because(`Fin du séchage ${cycle.name} — la sonde ne remonte plus rien`);
              continue;
            }
            // The room keeps climbing for a while after the water stops: the
            // amplitude is only known once the cycle is over.
            if (rh > cycle.peak) cycle.peak = rh;
            const floor = ventilationFloor(
              outdoorHumidity,
              outdoorTemp,
              room.temperature ?? ASSUMED_INDOOR_TEMP,
            );
            if (rh <= cycle.target) {
              showerCycles.delete(id);
              because(
                `Fin du séchage ${cycle.name} — ${round1(rh)} % en ${fmt(now - cycle.startedAt)}, ${
                  cycle.target > cycle.baseline + SHOWER_RECOVERY_PTS
                    ? `sous la cible ${humidityMin} %`
                    : `revenue à son niveau d'avant la douche (${round1(cycle.baseline)} %)`
                }`,
              );
              recordAmplitude(id, cycle.name, cycle.peak - cycle.baseline);
            } else if (floor !== null && rh <= floor) {
              showerCycles.delete(id);
              because(
                `Fin du séchage ${cycle.name} — bloqué à ${round1(rh)} %, l'air extérieur ne peut pas faire mieux (plancher ${round1(floor)} %)`,
              );
              recordAmplitude(id, cycle.name, cycle.peak - cycle.baseline);
            } else if (now - cycle.startedAt >= showerMaxRunMs) {
              showerCycles.delete(id);
              because(
                `Fin du séchage ${cycle.name} — ${fmt(showerMaxRunMs)} de marche sans revenir à ${round1(cycle.target)} % (encore ${round1(rh)} %)`,
              );
              // Deliberately not folded in: a cycle that never came back says
              // nothing about the amplitude of a shower in that room, and
              // would drag the bar towards a number nothing measured.
            }
          }
        } else if (showerCycles.size > 0) {
          // The option was turned off under a running cycle.
          for (const id of showerCycles.keys()) showerDetector.forget(id);
          showerCycles.clear();
        }

        const showerRunning = showerCycles.size > 0;
        // The vapour is on the walls: give a shower the high speed for as long
        // as the room is still over the maximum, then the low one to finish.
        let showerHigh = false;
        for (const id of showerCycles.keys()) {
          const room = rooms.find((r) => r.id === id);
          if (room === undefined || room.humidity === null) continue;
          if (room.humidity >= humidityMax) showerHigh = true;
        }
        const showerDetail = showerRunning
          ? `Séchage après douche — ${[...showerCycles.values()]
              .map((c) => `${c.name} → ${c.target} %`)
              .join(", ")}`
          : "";
        putState("showerRunning", showerRunning);
        saveShowerCycles();

        // ══ Humidity cycle ════════════════════════════════════
        let status = "idle";
        let detail = "";

        const fresh = rooms.filter(
          (r) => r.humidity !== null && now - r.humidityAt <= STALE_READING_MS,
        );

        if (running && now - runStartedAt >= maxRunMs) {
          // The maximum run time is a hard cap: it outranks every other rule,
          // including the no-data path below.
          setBlockedUntil(now + COOLDOWN_AFTER_MAX_RUN_MS);
          stopHumidityRun(
            `Durée maxi ${fmt(maxRunMs)} atteinte — repos forcé ${fmt(COOLDOWN_AFTER_MAX_RUN_MS)}`,
          );
          status = "cooldown";
          detail = "Durée maximale atteinte, repos forcé";
        } else if (fresh.length === 0) {
          if (running && now - runStartedAt >= minRunMs) {
            stopHumidityRun("Aucune sonde ne remonte d'humidité récente");
          }
          status = "no_data";
          detail = "Aucune sonde ne remonte d'humidité récente";
        } else {
          // Indoor reference temperature for the psychrometric conversion:
          // the room's own probe when it has one, else the average of the
          // others, else a conventional 20 °C.
          const temps = fresh.map((r) => r.temperature).filter((t): t is number => t !== null);
          const avgTemp =
            temps.length > 0 ? temps.reduce((a, b) => a + b, 0) / temps.length : ASSUMED_INDOOR_TEMP;

          let worstName = "";
          let worstHumidity = -Infinity;
          let worstFloor: number | null = null;
          let demand = false; // a room is above the max AND ventilating would dry it
          let hold = false; // a room is above its effective target AND still gains
          let boostDemand = false;
          let boostHold = false;
          let blockedByOutdoor = false;
          let triggerName = "";
          let triggerHumidity = 0;
          let triggerFloor: number | null = null;
          let triggerGain = -Infinity;

          for (const r of fresh) {
            const rh = r.humidity as number;
            const tInt = r.temperature ?? avgTemp;
            const floor = ventilationFloor(outdoorHumidity, outdoorTemp, tInt);
            // The target to chase is the floor itself: the margin is what a
            // cycle must be worth to *begin*, not where it must stop.
            const effectiveMin = floor === null ? humidityMin : Math.max(humidityMin, floor);
            // Hysteresis on usefulness, not just on humidity. The drying
            // margin is what a cycle must be *worth* to begin: the outdoor
            // floor drifts by a couple of points as the evening cools, so a
            // single threshold makes the recipe start and stop on a fraction
            // of a point — less than these sensors can even measure. Once
            // running, it keeps going until there is nothing left to gain.
            const gain = floor === null ? Infinity : rh - floor;
            // An outdoor sensor that is configured but has not reported yet is
            // not the same as having none: the guard is unknown, not absent,
            // so a cycle waits rather than starting unchecked.
            const outdoorUnknown = outdoorId !== null && outdoorHumidity === null;
            const worthStarting = !outdoorUnknown && gain > outdoorMargin;
            const worthContinuing = gain > 0;

            if (rh > worstHumidity) {
              worstHumidity = rh;
              worstName = r.name;
              worstFloor = floor;
            }
            if (!worthContinuing) {
              if (rh >= humidityMax) blockedByOutdoor = true;
              continue;
            }
            if (rh >= humidityMax && !worthStarting) blockedByOutdoor = true;
            if (rh >= humidityMax && worthStarting) {
              demand = true;
              // The room that justifies the cycle is not always the wettest
              // one: a warm laundry room at 59 % clears the margin easily
              // while a cool bathroom at 61 % does not, because the floor is
              // computed against each room's own temperature. Keep the one
              // with the most to gain — it is the one the log must name.
              if (gain > triggerGain) {
                triggerGain = gain;
                triggerName = r.name;
                triggerHumidity = rh;
                triggerFloor = floor;
              }
            }
            if (rh > effectiveMin) hold = true;
            if (rh >= humidityMax + boostDelta) boostDemand = true;
            if (rh >= humidityMax) boostHold = true;
          }

          putState("maxHumidity", round1(worstHumidity));
          putState("maxHumidityRoom", worstName);
          putState("outdoorFloor", worstFloor === null ? null : round1(worstFloor));

          // The log has to carry the numbers the decision was made on. Without
          // the floor and the gain, a start can only be second-guessed by
          // replaying InfluxDB against the sensors' own sampling — which is
          // exactly what made 2026-08-21 11:11 unexplainable after the fact.
          const worst =
            worstFloor === null
              ? `${worstName} à ${round1(worstHumidity)} %`
              : `${worstName} à ${round1(worstHumidity)} % (plancher ${round1(worstFloor)} %, gain ${round1(worstHumidity - worstFloor)} pts)`;
          const floorText = worstFloor === null ? "?" : String(round1(worstFloor));

          if (running) {
            const elapsed = now - runStartedAt;
            // The quiet window outranks the minimum run time: anti
            // short-cycling protects the motor, silence is a promise made to
            // whoever sleeps next door. A cycle worth starting at 21:59 is
            // worth those nine minutes — it just ends at 22:00 sharp, and
            // nothing restarts until the window closes. The recipe keeps
            // evaluating throughout: readings, occupancy and state stay live,
            // only the orders are withheld.
            if (quiet) {
              stopHumidityRun(`Plage silencieuse (${quietText})`);
              status = "quiet";
              detail = "Plage silencieuse";
            } else if (elapsed < minRunMs) {
              // Anti short-cycling: keep running, but the speed may adapt.
              status = "running";
              detail = `Durée mini en cours — ${worst}`;
            } else if (!hold) {
              stopHumidityRun(
                blockedByOutdoor
                  ? `Air extérieur trop humide — plancher ${floorText} %, plus rien à assécher`
                  : `Humidité redescendue — ${worstName} ${round1(worstHumidity)} %, sous la cible ${humidityMin} %`,
              );
              status = "idle";
              detail = "Humidité sous la cible";
            } else {
              status = "running";
              detail = `Extraction en cours — ${worst}`;
            }
          } else if (quiet) {
            status = "quiet";
            detail = "Plage silencieuse";
          } else if (now < blockedUntil) {
            status = "cooldown";
            detail = "Repos après arrêt sur durée maximale";
          } else if (demand) {
            startHumidityRun(
              triggerFloor === null
                ? `Humidité ${triggerName} ${round1(triggerHumidity)} % au-dessus du maxi ${humidityMax} %`
                : `Humidité ${triggerName} ${round1(triggerHumidity)} % au-dessus du maxi ${humidityMax} % — l'air extérieur permet de descendre à ${round1(triggerFloor)} % (${round1(triggerGain)} pts à gagner)`,
            );
            status = "running";
            detail = `Extraction en cours — ${worst}`;
          } else if (blockedByOutdoor) {
            status = "blocked_outdoor";
            detail = `Air extérieur trop humide pour assécher (plancher ${floorText} %)`;
          } else {
            status = "idle";
            detail = `Humidité maxi ${round1(worstHumidity)} % sur ${worstName}`;
          }

          // High-speed hysteresis: engage above max + margin, release under
          // the maximum. Only meaningful while the humidity cycle runs.
          if (running) {
            if (boostDemand) highDemand = true;
            else if (!boostHold) highDemand = false;
          }
        }

        // ══ Reconcile with the relay ══════════════════════════
        // Someone else — a hand on the switch, another recipe, another box —
        // may have flipped it. Believing our own last order after that turns
        // every later decision into a no-op, so reality wins once it has held
        // long enough to rule out a slow Zigbee report.
        // Native VMC (spec 153) skips relay reconciliation: the core equipment
        // owns the low/high interlock and there is no on/off relay to second-
        // guess. Manual-override respect on a native unit is left to the core.
        if (nativeVmc) {
          // no-op
        } else if (vmcObserved !== null && vmcObserved === mainOn) {
          vmcAgreed = true;
          mismatchSince = null;
        } else if (vmcAgreed && vmcObserved !== null && mainOn !== null) {
          mismatchSince ??= now;
          if (now - mismatchSince >= MANUAL_CONFIRM_MS) {
            mismatchSince = null;
            if (!vmcObserved && running) {
              // Restarting straight away would be arguing with whoever just
              // reached for the switch. Stand down, then resume normally.
              setBlockedUntil(now + MANUAL_OVERRIDE_BLOCK_MS);
              stopHumidityRun(
                `VMC coupée à la main pendant le cycle — la recette se retire ${fmt(MANUAL_OVERRIDE_BLOCK_MS)}`,
              );
              status = "cooldown";
              detail = "VMC coupée manuellement";
              mainOn = vmcObserved;
              putState("vmcOn", vmcObserved);
            } else if (vmcObserved && !quiet) {
              // Someone wants it running and the recipe has no reason to
              // object — leave it alone. Do NOT copy the observed state into
              // `mainOn`: that field is what the recipe last COMMANDED, and
              // `applyOutputs` re-asserts it every tick. Adopting `true` here
              // while the recipe is idle would make the very next applyOutputs
              // see a true→false transition and fire an OFF nobody asked for.
              // Clearing `vmcAgreed` instead stops this reconciliation from
              // looping until the recipe acts or the relay reports off again.
              // Inside the quiet window the opposite holds: the enforcement
              // below owns the decision.
              ctx.log("VMC allumée en dehors de la recette");
              vmcAgreed = false;
            }
          }
        } else {
          mismatchSince = null;
        }

        // ══ Outputs ═══════════════════════════════════════════
        const extraction = running || motionRunning || showerRunning;
        // The journal gets ONE line per event: `VMC ON — <why>` when the
        // ventilation moves, the causes on their own when it does not.
        const why = causes.length > 0 ? causes.join(" · ") : detail;
        const moved = applyOutputs(extraction, highDemand || showerHigh, why);
        if (!moved) {
          for (const cause of causes) {
            // Still worth a line: a cycle ended or started without the
            // ventilation changing state, because another one holds it.
            ctx.log(
              extraction ? `${cause} — la VMC continue de tourner` : `${cause} — VMC déjà à l'arrêt`,
            );
          }
        }

        // ══ Silence is a promise, not a preference ════════════
        // The recipe stopping at 22:00 is not enough: anything else that
        // switches the ventilation on inside the window breaks the promise the
        // user configured. Whatever the recipe owns, it keeps quiet — rate
        // limited, so a relay that refuses cannot turn this into a loop.
        // `vmcAgreed` matters here: right after the recipe sends its own OFF
        // the relay still reports ON for a second or two, and without this
        // gate the enforcement below would accuse the recipe of what it just
        // did — as it did at 22:00:15 on 2026-08-17.
        if (!nativeVmc && quiet && !extraction && !alwaysOn && vmcAgreed && vmcObserved === true) {
          if (now - lastQuietEnforceAt >= QUIET_ENFORCE_GAP_MS) {
            lastQuietEnforceAt = now;
            mainOn = false;
            putState("vmcOn", false);
            ctx.log("Plage silencieuse : VMC allumée par autre chose, arrêt imposé", "warn");
            sendOrder(vmcId, vmcOrderAlias, false, "silence imposé");
          }
          setStatus("quiet", "Plage silencieuse — arrêt imposé");
          return;
        }

        if (showerRunning) {
          setStatus(
            "shower",
            showerDetail + (running ? " + humidité" : "") + (motionRunning ? " + occupation" : ""),
          );
        } else if (motionRunning) {
          setStatus(
            running ? "running" : "motion",
            running
              ? `${detail} + occupation`
              : `Occupation — extraction jusqu'à ${fmt(motionRunAfterMs)} sans détection`,
          );
        } else {
          setStatus(status, detail);
        }
      };

      // ── Subscriptions ───────────────────────────────────────
      const unsub = ctx.eventBus.onType("equipment.data.changed", (event) => {
        try {
          const eqId = event.equipmentId as string;
          const alias = event.alias as string;
          const value = event.value;

          // Motion first, and deliberately NOT de-duplicated: a momentary
          // detector re-sends the same truthy value on every detection, and
          // each one is what grows the burst.
          let motionMatched = false;
          for (const m of motionSensors) {
            if (m.id !== eqId || m.alias !== alias) continue;
            motionMatched = true;
            if (isMotionDetected(value)) noteMotion(m, Date.now());
          }
          if (motionMatched) {
            evaluate();
            return;
          }

          const key = `${eqId}:${alias}`;
          if (lastSeen.get(key) === value) return; // edge guard: events re-fire unchanged
          lastSeen.set(key, value);

          let matched = false;
          for (const r of rooms) {
            if (r.id !== eqId) continue;
            if (alias === r.humAlias) {
              // A bad reading is not news: keep the last good one and let the
              // staleness window decide. Nulling it here would erase the very
              // measurement the decision rests on.
              const parsed = num(value);
              if (parsed !== null) r.humidity = parsed;
              r.humidityAt = Date.now();
              matched = true;
            }
            if (r.tempAlias && alias === r.tempAlias) {
              const parsed = num(value);
              if (parsed !== null) r.temperature = parsed;
              matched = true;
            }
          }
          if (outdoorId && eqId === outdoorId) {
            if (alias === outdoorHumAlias) {
              // The dangerous one: a null outdoor humidity makes the floor
              // null, which reads as "no outdoor constraint" and lets a cycle
              // start unchecked.
              const parsed = num(value);
              if (parsed !== null) outdoorHumidity = parsed;
              matched = true;
            }
            if (alias === outdoorTempAlias) {
              const parsed = num(value);
              if (parsed !== null) outdoorTemp = parsed;
              matched = true;
            }
          }
          if (!matched) return;
          evaluate();
        } catch (err) {
          ctx.logger.error({ err }, "vmc-humidity: event handler error");
        }
      });

      const clock = setInterval(() => {
        try {
          evaluate();
        } catch (err) {
          ctx.logger.error({ err }, "vmc-humidity: clock error");
        }
      }, CLOCK_MS);

      putState("running", false);
      putState("motionRunning", false);
      putState("showerRunning", showerCycles.size > 0);

      ctx.log(
        `VMC hygro-pilotée démarrée — ${rooms.map((r) => r.name).join(", ")} (maxi ${humidityMax} %, cible ${humidityMin} %` +
          (outdoorId ? `, compensation extérieure +${outdoorMargin} pts` : "") +
          (boostId ? ", 2 vitesses" : "") +
          (alwaysOn ? ", petite vitesse permanente" : "") +
          (motionSensors.length > 0
            ? `, ${motionSensors.length} détecteur(s) (confirmation ${fmt(motionConfirmMs)}, prolongation ${fmt(motionRunAfterMs)})`
            : "") +
          (showerEnabled
            ? `, détection douche (+${showerRisePts} pts d'eau ajoutée, seuil ajusté par pièce, séchage maxi ${fmt(showerMaxRunMs)})`
            : "") +
          (quietEnabled
            ? `, silence ${quietText}${quietScope === "humidity" ? " (humidité seulement)" : ""}${showerEnabled ? ", qu'une douche outrepasse" : ""}`
            : "") +
          ")",
      );

      if (showerEnabled && rooms.some((r) => r.tempAlias === null)) {
        // Without a temperature the rise is compared on raw relative humidity,
        // which cannot tell water added from a room that merely cooled down.
        // It still works; it is just the weaker signal, and saying so beats
        // letting someone wonder later why one room reacts differently.
        const blind = rooms.filter((r) => r.tempAlias === null).map((r) => r.name);
        ctx.log(
          `Détection de douche dégradée sur ${blind.join(", ")} : sans température, l'eau ajoutée ne peut pas être distinguée d'une pièce qui refroidit.`,
          "warn",
        );
      }

      if (quietEnabled) {
        // Two recipes driving the same VMC each own the equipment: whichever
        // acts last wins, and a schedule recipe will happily switch it back on
        // inside this recipe's quiet window.
        ctx.log(
          "Plage silencieuse active : ne pas piloter cette VMC avec une autre recette (ex. Programmation horaire), les deux se contrediraient.",
          "warn",
        );
      }

      evaluate();

      return {
        stop() {
          stopped = true;
          clearInterval(clock);
          unsub();
        },
      };
    },
  };
}
