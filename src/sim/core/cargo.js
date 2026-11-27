// Canonical cargo and industry-type tables (the production chains). Contract data: ids, keys, classes,
// chain structure, climates and footprints are fixed here because worldgen (placement), economy
// (production), vehicles (cargo classes), render (models, colours) and ui (names) all depend on them.
// The economy owner tunes behaviour around these numbers but must not renumber ids.

import { CARGO_CLASS as K, CLIMATE_BIT as C, ZONE } from './constants.js';

const T = C.TEMPERATE, A = C.ARID, R = C.TROPICAL, ALL = C.ALL;

/**
 * @typedef {Object} CargoDef
 * @property {number} id          index into CARGO
 * @property {string} key
 * @property {string} name
 * @property {number} cls         CARGO_CLASS
 * @property {number} value       payment per unit per km at reference speed (1850 crowns)
 * @property {number} refSpeed    m/s; effective door-to-door speed that earns factor 1.0
 * @property {number} maxWaitDays calendar days a unit waits at one station before giving up / spoiling
 * @property {number} climates    CLIMATE_BIT mask where the cargo exists
 * @property {number} yearFrom
 * @property {number} townZone    ZONE that consumes it in towns, or -1 (not a town good)
 * @property {string} unit        display unit
 * @property {number} color       0xRRGGBB for UI chips, flow overlays and cargo piles
 * @property {string} pile        cargo pile look for render-entities: 'none'|'crates'|'heap'|'logs'|'barrels'|'pallets'|'pens'
 */

/** @type {ReadonlyArray<CargoDef>} */
export const CARGO = Object.freeze([
  { id: 0,  key: 'pax',       name: 'Passengers',     cls: K.PAX,        value: 50, refSpeed: 14, maxWaitDays: 40,  climates: ALL,   yearFrom: 0,    townZone: -1,       unit: 'pax', color: 0xf2c14e, pile: 'none' },
  { id: 1,  key: 'logs',      name: 'Logs',           cls: K.FLAT,       value: 26, refSpeed: 6,  maxWaitDays: 200, climates: T | R, yearFrom: 0,    townZone: -1,       unit: 't',   color: 0x8a5a2b, pile: 'logs' },
  { id: 2,  key: 'coal',      name: 'Coal',           cls: K.BULK,       value: 24, refSpeed: 6,  maxWaitDays: 240, climates: T | A, yearFrom: 0,    townZone: -1,       unit: 't',   color: 0x2b2b30, pile: 'heap' },
  { id: 3,  key: 'iron_ore',  name: 'Iron ore',       cls: K.BULK,       value: 25, refSpeed: 6,  maxWaitDays: 240, climates: T | A, yearFrom: 0,    townZone: -1,       unit: 't',   color: 0x9c4a32, pile: 'heap' },
  { id: 4,  key: 'crude',     name: 'Crude oil',      cls: K.LIQUID,     value: 30, refSpeed: 7,  maxWaitDays: 240, climates: ALL,   yearFrom: 1870, townZone: -1,       unit: 'kl',  color: 0x3a2f4a, pile: 'barrels' },
  { id: 5,  key: 'grain',     name: 'Grain',          cls: K.BULK,       value: 27, refSpeed: 7,  maxWaitDays: 160, climates: T | A, yearFrom: 0,    townZone: -1,       unit: 't',   color: 0xd9b44a, pile: 'heap' },
  { id: 6,  key: 'livestock', name: 'Livestock',      cls: K.PERISHABLE, value: 34, refSpeed: 10, maxWaitDays: 60,  climates: T | A, yearFrom: 0,    townZone: -1,       unit: 'hd',  color: 0xc98f6b, pile: 'pens' },
  { id: 7,  key: 'stone',     name: 'Stone',          cls: K.BULK,       value: 22, refSpeed: 5,  maxWaitDays: 300, climates: ALL,   yearFrom: 0,    townZone: -1,       unit: 't',   color: 0x9a9a94, pile: 'heap' },
  { id: 8,  key: 'fruit',     name: 'Fruit',          cls: K.PERISHABLE, value: 36, refSpeed: 12, maxWaitDays: 45,  climates: R,     yearFrom: 0,    townZone: -1,       unit: 't',   color: 0xe2703a, pile: 'crates' },
  { id: 9,  key: 'rubber',    name: 'Rubber',         cls: K.GENERAL,    value: 34, refSpeed: 7,  maxWaitDays: 200, climates: R,     yearFrom: 1930, townZone: -1,       unit: 't',   color: 0x5c5346, pile: 'pallets' },
  { id: 10, key: 'sand',      name: 'Sand',           cls: K.BULK,       value: 21, refSpeed: 5,  maxWaitDays: 300, climates: A,     yearFrom: 0,    townZone: -1,       unit: 't',   color: 0xdcc58a, pile: 'heap' },
  { id: 11, key: 'planks',    name: 'Planks',         cls: K.FLAT,       value: 40, refSpeed: 7,  maxWaitDays: 200, climates: T | R, yearFrom: 0,    townZone: -1,       unit: 't',   color: 0xc9a06a, pile: 'pallets' },
  { id: 12, key: 'steel',     name: 'Steel',          cls: K.FLAT,       value: 46, refSpeed: 7,  maxWaitDays: 240, climates: T | A, yearFrom: 0,    townZone: -1,       unit: 't',   color: 0x7f8c99, pile: 'pallets' },
  { id: 13, key: 'fuel',      name: 'Fuel',           cls: K.LIQUID,     value: 58, refSpeed: 8,  maxWaitDays: 200, climates: ALL,   yearFrom: 1870, townZone: ZONE.IND, unit: 'kl',  color: 0xb5482f, pile: 'barrels' },
  { id: 14, key: 'plastics',  name: 'Plastics',       cls: K.GENERAL,    value: 48, refSpeed: 8,  maxWaitDays: 200, climates: ALL,   yearFrom: 1930, townZone: -1,       unit: 't',   color: 0x4fb3a5, pile: 'crates' },
  { id: 15, key: 'flour',     name: 'Flour',          cls: K.GENERAL,    value: 42, refSpeed: 8,  maxWaitDays: 120, climates: T | A, yearFrom: 0,    townZone: -1,       unit: 't',   color: 0xefe6cf, pile: 'pallets' },
  { id: 16, key: 'cmat',      name: 'Building materials', cls: K.FLAT,   value: 52, refSpeed: 7,  maxWaitDays: 240, climates: ALL,   yearFrom: 0,    townZone: ZONE.IND, unit: 't',   color: 0xb9a88f, pile: 'pallets' },
  { id: 17, key: 'glass',     name: 'Glass',          cls: K.GENERAL,    value: 62, refSpeed: 8,  maxWaitDays: 200, climates: A,     yearFrom: 0,    townZone: ZONE.COM, unit: 't',   color: 0x9fd3e6, pile: 'crates' },
  { id: 18, key: 'tools',     name: 'Tools',          cls: K.GENERAL,    value: 70, refSpeed: 9,  maxWaitDays: 200, climates: T,     yearFrom: 0,    townZone: ZONE.IND, unit: 'cr',  color: 0x6d7b8d, pile: 'crates' },
  { id: 19, key: 'furniture', name: 'Furniture',      cls: K.GENERAL,    value: 66, refSpeed: 9,  maxWaitDays: 200, climates: T | R, yearFrom: 0,    townZone: ZONE.COM, unit: 'cr',  color: 0xa9713f, pile: 'crates' },
  { id: 20, key: 'machines',  name: 'Machines',       cls: K.FLAT,       value: 78, refSpeed: 9,  maxWaitDays: 240, climates: T | A, yearFrom: 0,    townZone: ZONE.IND, unit: 'cr',  color: 0x566573, pile: 'crates' },
  { id: 21, key: 'food',      name: 'Food',           cls: K.PERISHABLE, value: 68, refSpeed: 12, maxWaitDays: 50,  climates: ALL,   yearFrom: 0,    townZone: ZONE.COM, unit: 'cr',  color: 0xd65a5a, pile: 'crates' },
  { id: 22, key: 'bread',     name: 'Bread',          cls: K.PERISHABLE, value: 64, refSpeed: 12, maxWaitDays: 30,  climates: T | A, yearFrom: 0,    townZone: ZONE.COM, unit: 'cr',  color: 0xd9a25e, pile: 'crates' },
  { id: 23, key: 'goods',     name: 'Household goods', cls: K.GENERAL,   value: 74, refSpeed: 9,  maxWaitDays: 200, climates: ALL,   yearFrom: 1930, townZone: ZONE.COM, unit: 'cr',  color: 0x7a6fd0, pile: 'crates' },
]);
export const CARGO_COUNT = CARGO.length;
/** Symbolic ids: CARGO_ID.PAX === 0, CARGO_ID.LOGS === 1, ... (upper-cased key). */
export const CARGO_ID = Object.freeze(Object.fromEntries(CARGO.map((c) => [c.key.toUpperCase(), c.id])));
const cargoByKeyMap = Object.freeze(Object.fromEntries(CARGO.map((c) => [c.key, c])));
/** @returns {CargoDef|undefined} */
export function cargoByKey(key) { return cargoByKeyMap[key]; }

const I = CARGO_ID;

/**
 * @typedef {Object} IndustryDef
 * @property {number} id        index into INDUSTRY_TYPES
 * @property {string} key       also the model key for render-entities
 * @property {string} name
 * @property {number} climates  CLIMATE_BIT mask
 * @property {{cargo:number, per:number}[]} inputs    required per batch (all needed)
 * @property {{cargo:number, per:number, boost:number}[]} optional  optional inputs; each adds `boost` x output when supplied
 * @property {{cargo:number, per:number}[]} outputs   produced per batch
 * @property {number} base      batches per month at level 1 (multiply by INDUSTRY_LEVEL_MULT[level])
 * @property {number} w         footprint width in tiles (x) at rot 0
 * @property {number} h         footprint depth in tiles (z) at rot 0
 * @property {'forest'|'hills'|'flat'|'any'|'near_town'} site  placement preference for worldgen
 * @property {number} yearFrom  first year it can exist (worldgen skips it earlier; economy may found it later)
 * @property {number} weight    relative placement frequency
 * @property {number} emissions relative pollution per month at level 1 (0..10)
 */

/** @type {ReadonlyArray<IndustryDef>} */
export const INDUSTRY_TYPES = Object.freeze([
  { id: 0,  key: 'lumber_camp',       name: 'Lumber camp',       climates: T | R, inputs: [], optional: [], outputs: [{ cargo: I.LOGS, per: 1 }],      base: 60, w: 3, h: 3, site: 'forest', yearFrom: 0,    weight: 3, emissions: 1 },
  { id: 1,  key: 'coal_mine',         name: 'Coal mine',         climates: T | A, inputs: [], optional: [], outputs: [{ cargo: I.COAL, per: 1 }],      base: 80, w: 3, h: 3, site: 'hills',  yearFrom: 0,    weight: 3, emissions: 3 },
  { id: 2,  key: 'iron_mine',         name: 'Iron mine',         climates: T | A, inputs: [], optional: [], outputs: [{ cargo: I.IRON_ORE, per: 1 }],  base: 70, w: 3, h: 3, site: 'hills',  yearFrom: 0,    weight: 3, emissions: 2 },
  { id: 3,  key: 'oil_well',          name: 'Oil well',          climates: ALL,   inputs: [], optional: [], outputs: [{ cargo: I.CRUDE, per: 1 }],     base: 70, w: 3, h: 3, site: 'any',    yearFrom: 1870, weight: 3, emissions: 3 },
  { id: 4,  key: 'farm',              name: 'Grain farm',        climates: T | A, inputs: [], optional: [], outputs: [{ cargo: I.GRAIN, per: 1 }],     base: 70, w: 4, h: 4, site: 'flat',   yearFrom: 0,    weight: 4, emissions: 0 },
  { id: 5,  key: 'ranch',             name: 'Ranch',             climates: T | A, inputs: [], optional: [], outputs: [{ cargo: I.LIVESTOCK, per: 1 }], base: 50, w: 4, h: 4, site: 'flat',   yearFrom: 0,    weight: 3, emissions: 1 },
  { id: 6,  key: 'quarry',            name: 'Quarry',            climates: ALL,   inputs: [], optional: [], outputs: [{ cargo: I.STONE, per: 1 }],     base: 80, w: 3, h: 3, site: 'hills',  yearFrom: 0,    weight: 3, emissions: 2 },
  { id: 7,  key: 'fruit_plantation',  name: 'Fruit plantation',  climates: R,     inputs: [], optional: [], outputs: [{ cargo: I.FRUIT, per: 1 }],     base: 70, w: 4, h: 4, site: 'flat',   yearFrom: 0,    weight: 4, emissions: 0 },
  { id: 8,  key: 'rubber_plantation', name: 'Rubber plantation', climates: R,     inputs: [], optional: [], outputs: [{ cargo: I.RUBBER, per: 1 }],    base: 50, w: 4, h: 4, site: 'forest', yearFrom: 1930, weight: 2, emissions: 0 },
  { id: 9,  key: 'sand_pit',          name: 'Sand pit',          climates: A,     inputs: [], optional: [], outputs: [{ cargo: I.SAND, per: 1 }],      base: 70, w: 3, h: 3, site: 'flat',   yearFrom: 0,    weight: 3, emissions: 1 },
  { id: 10, key: 'sawmill',           name: 'Sawmill',           climates: T | R, inputs: [{ cargo: I.LOGS, per: 1 }], optional: [], outputs: [{ cargo: I.PLANKS, per: 1 }], base: 90, w: 3, h: 3, site: 'any', yearFrom: 0, weight: 3, emissions: 2 },
  { id: 11, key: 'steel_mill',        name: 'Steel mill',        climates: T | A, inputs: [{ cargo: I.IRON_ORE, per: 1 }, { cargo: I.COAL, per: 1 }], optional: [], outputs: [{ cargo: I.STEEL, per: 1 }], base: 90, w: 4, h: 4, site: 'near_town', yearFrom: 0, weight: 2, emissions: 8 },
  { id: 12, key: 'refinery',          name: 'Refinery',          climates: ALL,   inputs: [{ cargo: I.CRUDE, per: 1 }], optional: [], outputs: [{ cargo: I.FUEL, per: 1 }], base: 90, w: 4, h: 4, site: 'any', yearFrom: 1870, weight: 2, emissions: 7 },
  { id: 13, key: 'chemical_plant',    name: 'Chemical plant',    climates: ALL,   inputs: [{ cargo: I.CRUDE, per: 1 }], optional: [], outputs: [{ cargo: I.PLASTICS, per: 1 }], base: 80, w: 4, h: 3, site: 'any', yearFrom: 1930, weight: 2, emissions: 6 },
  { id: 14, key: 'flour_mill',        name: 'Flour mill',        climates: T | A, inputs: [{ cargo: I.GRAIN, per: 1 }], optional: [], outputs: [{ cargo: I.FLOUR, per: 1 }], base: 90, w: 3, h: 3, site: 'any', yearFrom: 0, weight: 3, emissions: 1 },
  { id: 15, key: 'materials_plant',   name: 'Materials works',   climates: ALL,   inputs: [{ cargo: I.STONE, per: 1 }], optional: [], outputs: [{ cargo: I.CMAT, per: 1 }], base: 100, w: 3, h: 3, site: 'any', yearFrom: 0, weight: 3, emissions: 4 },
  { id: 16, key: 'glassworks',        name: 'Glassworks',        climates: A,     inputs: [{ cargo: I.SAND, per: 1 }], optional: [], outputs: [{ cargo: I.GLASS, per: 1 }], base: 80, w: 3, h: 3, site: 'near_town', yearFrom: 0, weight: 3, emissions: 4 },
  { id: 17, key: 'tool_works',        name: 'Tool works',        climates: T,     inputs: [{ cargo: I.PLANKS, per: 1 }, { cargo: I.STEEL, per: 1 }], optional: [], outputs: [{ cargo: I.TOOLS, per: 2 }], base: 45, w: 3, h: 3, site: 'near_town', yearFrom: 0, weight: 2, emissions: 3 },
  { id: 18, key: 'furniture_factory', name: 'Furniture factory', climates: T | R, inputs: [{ cargo: I.PLANKS, per: 1 }], optional: [], outputs: [{ cargo: I.FURNITURE, per: 1 }], base: 80, w: 3, h: 3, site: 'near_town', yearFrom: 0, weight: 3, emissions: 2 },
  { id: 19, key: 'machine_factory',   name: 'Machine factory',   climates: T | A, inputs: [{ cargo: I.STEEL, per: 1 }], optional: [{ cargo: I.PLASTICS, per: 0.5, boost: 0.5 }], outputs: [{ cargo: I.MACHINES, per: 1 }], base: 70, w: 4, h: 4, site: 'near_town', yearFrom: 0, weight: 2, emissions: 5 },
  { id: 20, key: 'food_plant',        name: 'Food plant',        climates: T | A, inputs: [{ cargo: I.LIVESTOCK, per: 1 }], optional: [], outputs: [{ cargo: I.FOOD, per: 1 }], base: 70, w: 3, h: 3, site: 'near_town', yearFrom: 0, weight: 3, emissions: 2 },
  { id: 21, key: 'cannery',           name: 'Cannery',           climates: R,     inputs: [{ cargo: I.FRUIT, per: 1 }], optional: [], outputs: [{ cargo: I.FOOD, per: 1 }], base: 90, w: 3, h: 3, site: 'near_town', yearFrom: 0, weight: 4, emissions: 2 },
  { id: 22, key: 'bakery',            name: 'Bakery',            climates: T | A, inputs: [{ cargo: I.FLOUR, per: 1 }], optional: [], outputs: [{ cargo: I.BREAD, per: 1 }], base: 90, w: 2, h: 2, site: 'near_town', yearFrom: 0, weight: 3, emissions: 1 },
  { id: 23, key: 'goods_factory',     name: 'Goods factory',     climates: ALL,   inputs: [{ cargo: I.PLASTICS, per: 1 }], optional: [{ cargo: I.RUBBER, per: 0.5, boost: 0.5 }], outputs: [{ cargo: I.GOODS, per: 1 }], base: 80, w: 4, h: 3, site: 'near_town', yearFrom: 1930, weight: 2, emissions: 4 },
]);
export const INDUSTRY_COUNT = INDUSTRY_TYPES.length;
export const INDUSTRY_ID = Object.freeze(Object.fromEntries(INDUSTRY_TYPES.map((d) => [d.key.toUpperCase(), d.id])));
const industryByKeyMap = Object.freeze(Object.fromEntries(INDUSTRY_TYPES.map((d) => [d.key, d])));
/** @returns {IndustryDef|undefined} */
export function industryByKey(key) { return industryByKeyMap[key]; }

/** True when the cargo exists in this climate (numeric CLIMATE) and year. */
export function cargoAvailable(cargoId, climate, year) {
  const c = CARGO[cargoId];
  return !!c && (c.climates & (1 << climate)) !== 0 && year >= c.yearFrom;
}
/** True when the industry type can exist in this climate and year. */
export function industryAvailable(typeId, climate, year) {
  const d = INDUSTRY_TYPES[typeId];
  return !!d && (d.climates & (1 << climate)) !== 0 && year >= d.yearFrom;
}
/** Cargo ids that towns of this climate can demand in this year. @returns {number[]} */
export function townGoods(climate, year) {
  const out = [];
  for (const c of CARGO) if (c.townZone >= 0 && cargoAvailable(c.id, climate, year)) out.push(c.id);
  return out;
}
/** Industry type ids that produce the cargo (in any climate). @returns {number[]} */
export function producersOf(cargoId) {
  const out = [];
  for (const d of INDUSTRY_TYPES) if (d.outputs.some((o) => o.cargo === cargoId)) out.push(d.id);
  return out;
}
/** Industry type ids that consume the cargo (required or optional input). @returns {number[]} */
export function consumersOf(cargoId) {
  const out = [];
  for (const d of INDUSTRY_TYPES) {
    if (d.inputs.some((o) => o.cargo === cargoId) || d.optional.some((o) => o.cargo === cargoId)) out.push(d.id);
  }
  return out;
}
/** Bitmask of CARGO_CLASS bits (1 << cls). */
export function classBit(cls) { return 1 << cls; }
