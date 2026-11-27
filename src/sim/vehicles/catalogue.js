// The vehicle catalogue: every purchasable model, 1850-2050, all five modes. Pure data plus lookups.
// All names are invented. Prices and running costs are 1850 base prices (see SPEC 14).
// RULE: append new models at the end of their block only if saves of this version may hold their keys;
// idx is the array index and is used by the renderer, keys are what saves store.

import { MODE, VKIND, TRACTION, CARGO_CLASS, eraOf } from '../core/index.js';

const P = 1 << CARGO_CLASS.PAX, G = 1 << CARGO_CLASS.GENERAL, B = 1 << CARGO_CLASS.BULK;
const L = 1 << CARGO_CLASS.LIQUID, F = 1 << CARGO_CLASS.FLAT, R = 1 << CARGO_CLASS.PERISHABLE;
const OPEN = 9999;

const DEFAULT_EMISSIONS = { horse: 0, steam: 7, diesel: 4, electric: 0, sail: 0, jet: 8, none: 0 };

/**
 * One row. o: v topSpeed km/h, kw power, te kN, t weight, len m, cap capacity, cls class mask,
 * price, life years, rc running cost share of price (default 0.14), em emissions, ls load speed,
 * elec, hs, runway, color.
 */
function M(key, name, mode, kind, body, traction, yearFrom, yearTo, o) {
  const price = o.price;
  return {
    key, name, mode, kind, body, era: eraOf(yearFrom), traction, yearFrom, yearTo,
    topSpeed: o.v, power: o.kw || 0, te: o.te || 0, weight: o.t, lenM: o.len,
    capacity: o.cap || 0, classes: o.cap ? o.cls : 0,
    price, runCost: Math.round(price * (o.rc || 0.14)), lifetime: o.life,
    emissions: o.em !== undefined ? o.em : DEFAULT_EMISSIONS[traction],
    loadSpeed: o.ls !== undefined ? o.ls : (o.cap ? 1 : 0),
    electric: !!o.elec, hs: !!o.hs, runway: o.runway || 0, color: o.color,
  };
}

const { ROAD, TRAM, RAIL, WATER, AIR } = MODE;
const { BUS, TRUCK } = VKIND;
const { HORSE, STEAM, DIESEL, ELECTRIC, JET, NONE } = TRACTION;

const ROWS = [
  // ------------------------------------------------------------------ road: passengers
  M('wayfarer_stage', 'Wayfarer Stagecoach', ROAD, BUS, 'horse_coach', HORSE, 1850, 1915, { v: 14, kw: 3, te: 2, t: 1.2, len: 7, cap: 8, cls: P, price: 9000, life: 20, rc: 0.15, ls: 0.8, color: 0x7a4b2a }),
  M('brindle_omnibus', 'Brindle Two-Horse Omnibus', ROAD, BUS, 'horse_coach', HORSE, 1865, 1922, { v: 15, kw: 5, te: 3, t: 1.8, len: 8, cap: 12, cls: P, price: 10000, life: 22, rc: 0.15, ls: 1, color: 0x5d3a24 }),
  M('kettlewell_steam', 'Kettlewell Steam Coach', ROAD, BUS, 'bus', STEAM, 1890, 1925, { v: 25, kw: 30, te: 6, t: 4.5, len: 8, cap: 20, cls: P, price: 26000, life: 20, em: 6, ls: 1.2, color: 0x3e4a3a }),
  M('harbinger_chara', 'Harbinger Motor Charabanc', ROAD, BUS, 'bus', DIESEL, 1910, 1945, { v: 40, kw: 35, te: 7, t: 3.5, len: 8, cap: 24, cls: P, price: 32000, life: 20, em: 5, ls: 1.5, color: 0x8c2f2f }),
  M('meridian_rover', 'Tollbrook Touring Coach', ROAD, BUS, 'coachbus', DIESEL, 1925, 1960, { v: 60, kw: 70, te: 10, t: 6, len: 10, cap: 30, cls: P, price: 48000, life: 22, em: 5, ls: 1.5, color: 0x2f5b8c }),
  M('civic_forty', 'Burgomaster Forty City Bus', ROAD, BUS, 'bus', DIESEL, 1935, 1975, { v: 60, kw: 90, te: 14, t: 8, len: 10, cap: 40, cls: P, price: 62000, life: 22, em: 5, ls: 2.5, color: 0xc28a2e }),
  M('longreach_tourer', 'Longreach Tourer', ROAD, BUS, 'coachbus', DIESEL, 1955, 1990, { v: 90, kw: 150, te: 18, t: 10, len: 12, cap: 45, cls: P, price: 90000, life: 22, em: 4, ls: 1.8, color: 0x3c6e57 }),
  M('metrolink_twelve', 'Townhopper Twelve', ROAD, BUS, 'bus', DIESEL, 1968, 2005, { v: 75, kw: 160, te: 22, t: 11, len: 12, cap: 60, cls: P, price: 105000, life: 24, em: 4, ls: 3, color: 0xd1662b }),
  M('concertina_city', 'Concertina Articulated Bus', ROAD, BUS, 'bus', DIESEL, 1985, 2028, { v: 80, kw: 220, te: 30, t: 16, len: 12, cap: 90, cls: P, price: 150000, life: 24, em: 3, ls: 4, color: 0x2c7fb8 }),
  M('farrow_express', 'Farrow Express Coach', ROAD, BUS, 'coachbus', DIESEL, 1990, OPEN, { v: 100, kw: 280, te: 26, t: 13, len: 12, cap: 55, cls: P, price: 140000, life: 25, em: 3, ls: 2, color: 0x6a3d9a }),
  M('voltway_eliner', 'Voltway E-Liner', ROAD, BUS, 'bus', ELECTRIC, 2012, OPEN, { v: 80, kw: 250, te: 32, t: 14, len: 12, cap: 75, cls: P, price: 160000, life: 25, em: 0, ls: 4, color: 0x1f9e89 }),
  M('cleanwell_h2', 'Cleanwell Hydrogen Coach', ROAD, BUS, 'coachbus', ELECTRIC, 2025, OPEN, { v: 100, kw: 300, te: 30, t: 14, len: 12, cap: 60, cls: P, price: 160000, life: 25, em: 0, ls: 2.2, color: 0x4fa3d1 }),

  // ------------------------------------------------------------------ road: freight
  M('oakshaft_dray', 'Oakshaft Dray', ROAD, TRUCK, 'horse_cart', HORSE, 1850, 1925, { v: 12, kw: 3, te: 3, t: 1.0, len: 7, cap: 6, cls: G | F | R, price: 8000, life: 20, rc: 0.15, ls: 0.6, color: 0x6b5a3a }),
  M('pebblewain_cart', 'Pebblewain Tip Cart', ROAD, TRUCK, 'horse_cart', HORSE, 1850, 1925, { v: 12, kw: 3, te: 3, t: 1.1, len: 7, cap: 7, cls: B, price: 8000, life: 20, rc: 0.15, ls: 0.8, color: 0x7d6a48 }),
  M('coopers_cask', 'Coopers Cask Cart', ROAD, TRUCK, 'horse_cart', HORSE, 1850, 1925, { v: 12, kw: 3, te: 3, t: 1.1, len: 7, cap: 6, cls: L, price: 8500, life: 20, rc: 0.15, ls: 0.6, color: 0x5b4632 }),
  M('ironhoof_steam', 'Ironhoof Steam Wagon', ROAD, TRUCK, 'truck_flat', STEAM, 1895, 1932, { v: 30, kw: 35, te: 9, t: 5, len: 8, cap: 10, cls: G | B | F, price: 28000, life: 20, em: 6, ls: 0.9, color: 0x354035 }),
  M('packwell_van', 'Packwell Van', ROAD, TRUCK, 'truck_box', DIESEL, 1912, 1955, { v: 40, kw: 30, te: 7, t: 3, len: 7, cap: 8, cls: G, price: 27000, life: 20, em: 5, ls: 1, color: 0x7b3b3b }),
  M('courier_seven', 'Carrowby Seven Box Lorry', ROAD, TRUCK, 'truck_box', DIESEL, 1950, 1990, { v: 70, kw: 110, te: 16, t: 6, len: 9, cap: 15, cls: G, price: 70000, life: 22, em: 5, ls: 1.5, color: 0x3a6d9e }),
  M('longhaul_box', 'Longhaul Box Rig', ROAD, TRUCK, 'truck_box', DIESEL, 1985, OPEN, { v: 90, kw: 300, te: 30, t: 10, len: 12, cap: 25, cls: G, price: 125000, life: 24, em: 4, ls: 2.2, color: 0xa33b2c }),
  M('hushhaul_e', 'Hushhaul Electric Van', ROAD, TRUCK, 'truck_box', ELECTRIC, 2015, OPEN, { v: 85, kw: 280, te: 32, t: 10, len: 11, cap: 22, cls: G | R, price: 150000, life: 24, em: 0, ls: 2.2, color: 0x2a9d8f }),
  M('gritstone_tipper', 'Gritstone Tipper', ROAD, TRUCK, 'truck_bulk', DIESEL, 1914, 1955, { v: 38, kw: 35, te: 8, t: 3.5, len: 7, cap: 9, cls: B, price: 28000, life: 20, em: 5, ls: 1.4, color: 0x8a7a52 }),
  M('gravelmaster', 'Gravelmaster Dump Truck', ROAD, TRUCK, 'truck_bulk', DIESEL, 1950, 1990, { v: 65, kw: 130, te: 18, t: 8, len: 9, cap: 18, cls: B, price: 75000, life: 22, em: 5, ls: 2.4, color: 0xc49a2a }),
  M('quarryking', 'Quarryking Dumper', ROAD, TRUCK, 'truck_bulk', DIESEL, 1985, OPEN, { v: 85, kw: 320, te: 34, t: 12, len: 11, cap: 30, cls: B, price: 130000, life: 24, em: 4, ls: 3.2, color: 0xd9a21b }),
  M('flask_tanker', 'Flask Road Tanker', ROAD, TRUCK, 'truck_tank', DIESEL, 1915, 1955, { v: 38, kw: 35, te: 8, t: 3.5, len: 7, cap: 8, cls: L, price: 30000, life: 20, em: 5, ls: 1.2, color: 0x9e3b2a }),
  M('petrel_tanker', 'Petrel Road Tanker', ROAD, TRUCK, 'truck_tank', DIESEL, 1950, 1990, { v: 70, kw: 130, te: 18, t: 8, len: 10, cap: 16, cls: L, price: 78000, life: 22, em: 5, ls: 2, color: 0xd4d4cf }),
  M('brimful_rig', 'Brimful Tank Rig', ROAD, TRUCK, 'truck_tank', DIESEL, 1985, OPEN, { v: 90, kw: 320, te: 32, t: 12, len: 12, cap: 28, cls: L, price: 135000, life: 24, em: 4, ls: 3, color: 0xb8bcc2 }),
  M('plankbed_lorry', 'Plankbed Lorry', ROAD, TRUCK, 'truck_flat', DIESEL, 1912, 1955, { v: 40, kw: 32, te: 7, t: 3, len: 7, cap: 8, cls: F, price: 26000, life: 20, em: 5, ls: 0.9, color: 0x5a6b3a }),
  M('girderline_flat', 'Girderline Flatbed', ROAD, TRUCK, 'truck_flat', DIESEL, 1950, 1990, { v: 68, kw: 120, te: 17, t: 7, len: 10, cap: 16, cls: F, price: 72000, life: 22, em: 5, ls: 1.4, color: 0x4b5d6b }),
  M('heavyreach_flat', 'Heavyreach Flat Rig', ROAD, TRUCK, 'truck_flat', DIESEL, 1985, OPEN, { v: 88, kw: 310, te: 32, t: 11, len: 12, cap: 28, cls: F, price: 128000, life: 24, em: 4, ls: 2, color: 0x3d4f7a }),
  M('frostbox_van', 'Frostbox Van', ROAD, TRUCK, 'truck_reefer', DIESEL, 1918, 1958, { v: 40, kw: 34, te: 7, t: 3.4, len: 7, cap: 7, cls: R, price: 32000, life: 20, em: 5, ls: 1, color: 0xe8e4d8 }),
  M('coldchain_twelve', 'Coldchain Twelve', ROAD, TRUCK, 'truck_reefer', DIESEL, 1955, 1992, { v: 70, kw: 125, te: 17, t: 8, len: 10, cap: 14, cls: R, price: 80000, life: 22, em: 5, ls: 1.6, color: 0xf2f2f2 }),
  M('polarline_reefer', 'Polarline Reefer Rig', ROAD, TRUCK, 'truck_reefer', DIESEL, 1988, OPEN, { v: 90, kw: 320, te: 32, t: 12, len: 12, cap: 24, cls: R, price: 140000, life: 24, em: 4, ls: 2.4, color: 0xdfe9f0 }),

  // ------------------------------------------------------------------ tram
  M('dobbin_tram', 'Dobbin Horse Tram', TRAM, VKIND.TRAM, 'tram', HORSE, 1860, 1905, { v: 16, kw: 4, te: 3, t: 2.5, len: 8, cap: 20, cls: P, price: 16000, life: 25, ls: 1.5, color: 0x9c6b2f }),
  M('puffer_tram', 'Puffer Steam Tram', TRAM, VKIND.TRAM, 'tram', STEAM, 1878, 1915, { v: 22, kw: 45, te: 9, t: 9, len: 10, cap: 34, cls: P, price: 34000, life: 25, em: 6, ls: 2, color: 0x41503f }),
  M('sparkline_car', 'Sparkline Tramcar', TRAM, VKIND.TRAM, 'tram', ELECTRIC, 1890, 1935, { v: 30, kw: 60, te: 12, t: 10, len: 10, cap: 40, cls: P, price: 45000, life: 28, ls: 2.5, elec: true, color: 0xb03a2e }),
  M('gaslamp_motor', 'Gaslamp Motor Tram', TRAM, VKIND.TRAM, 'tram', DIESEL, 1912, 1960, { v: 35, kw: 70, te: 12, t: 11, len: 11, cap: 44, cls: P, price: 52000, life: 26, em: 5, ls: 2.5, color: 0x8c6d3f }),
  M('boulevard_car', 'Boulevard Tramcar', TRAM, VKIND.TRAM, 'tram', ELECTRIC, 1925, 1965, { v: 45, kw: 160, te: 20, t: 16, len: 14, cap: 70, cls: P, price: 80000, life: 30, ls: 3.5, elec: true, color: 0xd9b23b }),
  M('rumbler_diesel_tram', 'Rumbler Diesel Tram', TRAM, VKIND.TRAM, 'tram_articulated', DIESEL, 1955, 2015, { v: 50, kw: 260, te: 28, t: 24, len: 22, cap: 90, cls: P, price: 130000, life: 30, em: 4, ls: 4, color: 0x6d8a3a }),
  M('twinbody_tram', 'Twinbody Articulated Tram', TRAM, VKIND.TRAM, 'tram_articulated', ELECTRIC, 1955, 1995, { v: 55, kw: 300, te: 34, t: 26, len: 24, cap: 120, cls: P, price: 150000, life: 30, ls: 5, elec: true, color: 0xc0392b }),
  M('lowline_tram', 'Lowline Citytram', TRAM, VKIND.TRAM, 'tram_articulated', ELECTRIC, 1985, 2025, { v: 65, kw: 480, te: 46, t: 34, len: 32, cap: 170, cls: P, price: 220000, life: 30, ls: 6, elec: true, color: 0x2e86c1 }),
  M('corsa_citybeam', 'Glidewell Citybeam', TRAM, VKIND.TRAM, 'tram_articulated', ELECTRIC, 2010, OPEN, { v: 70, kw: 640, te: 56, t: 42, len: 40, cap: 220, cls: P, price: 280000, life: 32, ls: 7, elec: true, color: 0x17a589 }),
  M('ampwell_battery', 'Ampwell Battery Tram', TRAM, VKIND.TRAM, 'tram_articulated', ELECTRIC, 2012, OPEN, { v: 60, kw: 420, te: 44, t: 36, len: 32, cap: 150, cls: P, price: 260000, life: 30, em: 0, ls: 6, color: 0x48c9b0 }),

  // ------------------------------------------------------------------ rail: steam locomotives
  M('sparrowhawk_tank', 'Wrenfold Tank Engine', RAIL, VKIND.LOCO, 'loco_steam', STEAM, 1850, 1890, { v: 45, kw: 150, te: 30, t: 22, len: 8, price: 90000, life: 30, rc: 0.15, color: 0x2f3b2f }),
  M('ironvale_express', 'Ironvale Express', RAIL, VKIND.LOCO, 'loco_steam_tender', STEAM, 1850, 1895, { v: 70, kw: 260, te: 42, t: 38, len: 13, price: 130000, life: 30, rc: 0.15, color: 0x1f4e3d }),
  M('thornbury_goods', 'Thornbury Goods Engine', RAIL, VKIND.LOCO, 'loco_steam_tender', STEAM, 1862, 1910, { v: 55, kw: 400, te: 80, t: 50, len: 14, price: 160000, life: 32, rc: 0.15, color: 0x2b2b2b }),
  M('larkspur_express', 'Larkspur Express', RAIL, VKIND.LOCO, 'loco_steam_tender', STEAM, 1875, 1920, { v: 95, kw: 560, te: 75, t: 55, len: 16, price: 190000, life: 32, rc: 0.15, color: 0x6b2737 }),
  M('granite_freight', 'Granite Heavy Freight', RAIL, VKIND.LOCO, 'loco_steam_tender', STEAM, 1890, 1935, { v: 70, kw: 950, te: 170, t: 85, len: 19, price: 230000, life: 34, rc: 0.15, color: 0x303030 }),
  M('dumpling_tank', 'Dumpling Shunting Tank', RAIL, VKIND.LOCO, 'loco_steam', STEAM, 1895, 1950, { v: 50, kw: 350, te: 95, t: 40, len: 9, price: 110000, life: 34, rc: 0.15, color: 0x4a3a2a }),
  M('swiftwind_express', 'Swiftwind Express', RAIL, VKIND.LOCO, 'loco_steam_tender', STEAM, 1905, 1950, { v: 120, kw: 1350, te: 135, t: 95, len: 21, price: 300000, life: 34, rc: 0.15, color: 0x1b5e20 }),
  M('colossus_freighter', 'Colossus Mountain Freighter', RAIL, VKIND.LOCO, 'loco_steam_tender', STEAM, 1920, 1958, { v: 90, kw: 1950, te: 270, t: 140, len: 22, price: 380000, life: 35, rc: 0.15, color: 0x212121 }),
  M('meteor_streamliner', 'Velmora Streamlined Steamer', RAIL, VKIND.LOCO, 'loco_steam_tender', STEAM, 1932, 1962, { v: 140, kw: 2100, te: 175, t: 120, len: 22, price: 450000, life: 35, rc: 0.15, color: 0x154360 }),

  // ------------------------------------------------------------------ rail: diesel and electric locomotives
  M('rambler_d1', 'Trundlewick D1', RAIL, VKIND.LOCO, 'loco_diesel', DIESEL, 1925, 1965, { v: 100, kw: 650, te: 170, t: 70, len: 14, price: 520000, life: 32, color: 0x7d5a2e }),
  M('prairie_dx', 'Plainsrunner DX', RAIL, VKIND.LOCO, 'loco_diesel', DIESEL, 1940, 1980, { v: 120, kw: 1450, te: 250, t: 100, len: 17, price: 800000, life: 34, color: 0xa04000 }),
  M('bricklayer_shunter', 'Bricklayer Shunter', RAIL, VKIND.LOCO, 'loco_diesel', DIESEL, 1950, 2015, { v: 70, kw: 480, te: 190, t: 60, len: 11, price: 500000, life: 36, color: 0xd4ac0d }),
  M('thunderhead_d30', 'Thunderhead D30', RAIL, VKIND.LOCO, 'loco_diesel', DIESEL, 1960, 2005, { v: 140, kw: 2300, te: 330, t: 115, len: 19, price: 1200000, life: 36, color: 0x1a5276 }),
  M('stalwart_de40', 'Steadfold DE40', RAIL, VKIND.LOCO, 'loco_diesel', DIESEL, 1985, OPEN, { v: 160, kw: 3200, te: 400, t: 125, len: 21, price: 1600000, life: 38, em: 3, color: 0xb03a2e }),
  M('voltaic_e1', 'Voltaic E1', RAIL, VKIND.LOCO, 'loco_electric', ELECTRIC, 1905, 1945, { v: 110, kw: 1100, te: 140, t: 75, len: 15, price: 600000, life: 34, elec: true, color: 0x7b241c }),
  M('corona_e2', 'Brightwire E2', RAIL, VKIND.LOCO, 'loco_electric', ELECTRIC, 1930, 1970, { v: 130, kw: 2400, te: 220, t: 90, len: 17, price: 900000, life: 36, elec: true, color: 0x1e8449 }),
  M('lumen_e3', 'Lumen E3', RAIL, VKIND.LOCO, 'loco_electric', ELECTRIC, 1955, 1995, { v: 160, kw: 4200, te: 280, t: 85, len: 18, price: 1200000, life: 36, elec: true, color: 0x2471a3 }),
  M('halcyon_e4', 'Halcyon E4', RAIL, VKIND.LOCO, 'loco_electric', ELECTRIC, 1975, 2015, { v: 200, kw: 5600, te: 300, t: 84, len: 19, price: 1500000, life: 38, elec: true, color: 0xcb4335 }),
  M('aurora_e5', 'Dawnreach E5', RAIL, VKIND.LOCO, 'loco_electric', ELECTRIC, 2000, OPEN, { v: 230, kw: 6400, te: 320, t: 86, len: 19, price: 1800000, life: 40, elec: true, color: 0xf0f3f4 }),
  M('ironclad_ef', 'Ironclad EF Freight', RAIL, VKIND.LOCO, 'loco_electric', ELECTRIC, 1965, OPEN, { v: 120, kw: 6000, te: 450, t: 120, len: 22, price: 1600000, life: 40, elec: true, color: 0x566573 }),

  // ------------------------------------------------------------------ rail: multiple units and high speed
  M('hedgerow_railbus', 'Hedgerow Railbus', RAIL, VKIND.MU, 'mu_diesel', DIESEL, 1930, 1970, { v: 90, kw: 220, te: 40, t: 25, len: 16, cap: 50, cls: P, price: 600000, life: 30, em: 4, ls: 3, color: 0xc0392b }),
  M('commuter_dmu', 'Commuter DMU', RAIL, VKIND.MU, 'mu_diesel', DIESEL, 1955, 2000, { v: 120, kw: 900, te: 100, t: 80, len: 40, cap: 120, cls: P, price: 1000000, life: 32, em: 4, ls: 6, color: 0x1f618d }),
  M('regiolink_dmu', 'Shirelane DMU', RAIL, VKIND.MU, 'mu_diesel', DIESEL, 1990, OPEN, { v: 140, kw: 1300, te: 120, t: 95, len: 48, cap: 160, cls: P, price: 1600000, life: 34, em: 3, ls: 8, color: 0x7d3c98 }),
  M('suburban_emu', 'Suburban EMU', RAIL, VKIND.MU, 'mu_electric', ELECTRIC, 1925, 1970, { v: 100, kw: 1000, te: 120, t: 90, len: 40, cap: 120, cls: P, price: 800000, life: 32, ls: 7, elec: true, color: 0x117a65 }),
  M('metrorail_emu', 'Quaybeam EMU', RAIL, VKIND.MU, 'mu_electric', ELECTRIC, 1960, 2005, { v: 140, kw: 2000, te: 160, t: 110, len: 60, cap: 200, cls: P, price: 1400000, life: 34, ls: 10, elec: true, color: 0xd35400 }),
  M('swiftrail_emu', 'Swiftrail EMU', RAIL, VKIND.MU, 'mu_electric', ELECTRIC, 1995, OPEN, { v: 180, kw: 3200, te: 200, t: 130, len: 75, cap: 260, cls: P, price: 2200000, life: 36, ls: 12, elec: true, color: 0x2e4053 }),
  M('arrowline_power', 'Arrowline Power Car', RAIL, VKIND.LOCO, 'hst_head', ELECTRIC, 1975, 2010, { v: 260, kw: 4400, te: 210, t: 70, len: 20, price: 2200000, life: 32, elec: true, hs: true, color: 0xf4f6f6 }),
  M('arrowline_trailer', 'Arrowline Trailer', RAIL, VKIND.WAGON, 'hst_car', NONE, 1975, 2010, { v: 260, t: 42, len: 23, cap: 60, cls: P, price: 260000, life: 32, rc: 0.1, ls: 5, hs: true, color: 0xf4f6f6 }),
  M('zephyr_power', 'Galeborne Power Car', RAIL, VKIND.LOCO, 'hst_head', ELECTRIC, 2000, OPEN, { v: 330, kw: 6400, te: 240, t: 68, len: 21, price: 2800000, life: 34, elec: true, hs: true, color: 0xeaecee }),
  M('zephyr_trailer', 'Galeborne Trailer', RAIL, VKIND.WAGON, 'hst_car', NONE, 2000, OPEN, { v: 330, t: 44, len: 24, cap: 70, cls: P, price: 320000, life: 34, rc: 0.1, ls: 6, hs: true, color: 0xeaecee }),

  // ------------------------------------------------------------------ rail: coaches and wagons
  M('compartment_coach', 'Four-Wheel Compartment Coach', RAIL, VKIND.WAGON, 'coach', NONE, 1850, 1900, { v: 70, t: 8, len: 10, cap: 24, cls: P, price: 12000, life: 35, rc: 0.08, ls: 2, color: 0x6e2f2f }),
  M('clerestory_coach', 'Clerestory Bogie Coach', RAIL, VKIND.WAGON, 'coach', NONE, 1890, 1940, { v: 100, t: 22, len: 17, cap: 40, cls: P, price: 25000, life: 36, rc: 0.08, ls: 3, color: 0x5b2c1c }),
  M('saloon_coach', 'Steel Saloon Coach', RAIL, VKIND.WAGON, 'coach', NONE, 1930, 1975, { v: 140, t: 35, len: 22, cap: 56, cls: P, price: 40000, life: 38, rc: 0.08, ls: 4, color: 0x1b4f72 }),
  M('intercity_coach', 'Intercity Open Coach', RAIL, VKIND.WAGON, 'coach', NONE, 1965, 2010, { v: 200, t: 40, len: 24, cap: 72, cls: P, price: 55000, life: 38, rc: 0.08, ls: 5, color: 0x922b21 }),
  M('panorama_coach', 'Panorama Coach', RAIL, VKIND.WAGON, 'coach', NONE, 2000, OPEN, { v: 230, t: 45, len: 26, cap: 90, cls: P, price: 70000, life: 40, rc: 0.08, ls: 6, color: 0x5d6d7e }),
  M('covered_van', 'Covered Goods Van', RAIL, VKIND.WAGON, 'wagon_box', NONE, 1850, 1905, { v: 60, t: 7, len: 8, cap: 14, cls: G, price: 7000, life: 35, rc: 0.08, ls: 1.5, color: 0x7b4a2d }),
  M('bogie_van', 'Bogie Goods Van', RAIL, VKIND.WAGON, 'wagon_box', NONE, 1900, 1960, { v: 90, t: 18, len: 14, cap: 30, cls: G, price: 16000, life: 36, rc: 0.08, ls: 2, color: 0x8e4b32 }),
  M('highcube_boxcar', 'High-Cube Boxcar', RAIL, VKIND.WAGON, 'wagon_box', NONE, 1955, 2005, { v: 120, t: 25, len: 18, cap: 50, cls: G, price: 32000, life: 38, rc: 0.08, ls: 3, color: 0xa04000 }),
  M('swapbody_carrier', 'Swapbody Carrier', RAIL, VKIND.WAGON, 'wagon_box', NONE, 2000, OPEN, { v: 140, t: 22, len: 20, cap: 66, cls: G | R, price: 48000, life: 40, rc: 0.08, ls: 4, color: 0x2874a6 }),
  M('mineral_tub', 'Mineral Tub', RAIL, VKIND.WAGON, 'wagon_open', NONE, 1850, 1910, { v: 55, t: 5, len: 7, cap: 14, cls: B, price: 7000, life: 35, rc: 0.08, ls: 2, color: 0x4d4033 }),
  M('steel_gondola', 'Steel Gondola', RAIL, VKIND.WAGON, 'wagon_open', NONE, 1905, 1965, { v: 80, t: 14, len: 12, cap: 32, cls: B, price: 15000, life: 36, rc: 0.08, ls: 3, color: 0x5d4037 }),
  M('bottom_hopper', 'Bottom Hopper', RAIL, VKIND.WAGON, 'wagon_hopper', NONE, 1950, 2010, { v: 100, t: 22, len: 15, cap: 55, cls: B, price: 30000, life: 38, rc: 0.08, ls: 5, color: 0x424949 }),
  M('aggregate_hopper', 'Aggregate Hopper', RAIL, VKIND.WAGON, 'wagon_hopper', NONE, 2000, OPEN, { v: 120, t: 24, len: 16, cap: 70, cls: B, price: 44000, life: 40, rc: 0.08, ls: 6, color: 0x7f8c8d }),
  M('cask_wagon', 'Cask Wagon', RAIL, VKIND.WAGON, 'wagon_tank', NONE, 1850, 1915, { v: 55, t: 6, len: 8, cap: 12, cls: L, price: 8000, life: 35, rc: 0.08, ls: 1.5, color: 0x5b4632 }),
  M('riveted_tank', 'Riveted Tank Wagon', RAIL, VKIND.WAGON, 'wagon_tank', NONE, 1910, 1970, { v: 90, t: 14, len: 12, cap: 30, cls: L, price: 18000, life: 36, rc: 0.08, ls: 2.5, color: 0x1c1c1c }),
  M('bogie_tanker', 'Bogie Tanker', RAIL, VKIND.WAGON, 'wagon_tank', NONE, 1965, OPEN, { v: 120, t: 24, len: 17, cap: 60, cls: L, price: 40000, life: 40, rc: 0.08, ls: 4, color: 0xbfc9ca }),
  M('stake_wagon', 'Stake Wagon', RAIL, VKIND.WAGON, 'wagon_stake', NONE, 1850, 1915, { v: 55, t: 5, len: 8, cap: 14, cls: F, price: 7000, life: 35, rc: 0.08, ls: 1.2, color: 0x6d4c33 }),
  M('bolster_flat', 'Bolster Flat', RAIL, VKIND.WAGON, 'wagon_flat', NONE, 1910, 1970, { v: 90, t: 14, len: 13, cap: 34, cls: F, price: 17000, life: 36, rc: 0.08, ls: 2, color: 0x515a5a }),
  M('heavy_flatcar', 'Heavy Flatcar', RAIL, VKIND.WAGON, 'wagon_flat', NONE, 1965, OPEN, { v: 120, t: 22, len: 18, cap: 60, cls: F, price: 36000, life: 40, rc: 0.08, ls: 3, color: 0x34495e }),
  M('ventilated_van', 'Ventilated Van', RAIL, VKIND.WAGON, 'wagon_reefer', NONE, 1850, 1920, { v: 55, t: 7, len: 8, cap: 14, cls: R, price: 9000, life: 35, rc: 0.08, ls: 1.5, color: 0xd5d8dc }),
  M('ice_reefer', 'Ice Reefer', RAIL, VKIND.WAGON, 'wagon_reefer', NONE, 1915, 1970, { v: 90, t: 18, len: 13, cap: 30, cls: R, price: 22000, life: 36, rc: 0.08, ls: 2, color: 0xf7f9f9 }),
  M('mech_reefer', 'Mechanical Reefer', RAIL, VKIND.WAGON, 'wagon_reefer', NONE, 1965, OPEN, { v: 120, t: 26, len: 17, cap: 50, cls: R, price: 46000, life: 40, rc: 0.08, ls: 3, color: 0xe5e8e8 }),

  // ------------------------------------------------------------------ water
  M('paddlewheel_barge', 'Paddlewheel Barge', WATER, VKIND.SHIP, 'boat_river', STEAM, 1850, 1925, { v: 14, kw: 90, te: 10, t: 60, len: 24, cap: 60, cls: P | G | B | L | F | R, price: 70000, life: 35, em: 4, ls: 2, color: 0x3a5a6b }),
  M('river_packet', 'River Packet Steamer', WATER, VKIND.SHIP, 'steamer', STEAM, 1850, 1915, { v: 18, kw: 180, te: 16, t: 120, len: 34, cap: 120, cls: P, price: 140000, life: 35, em: 5, ls: 4, color: 0xf0e6d2 }),
  M('coastal_collier', 'Coastal Collier', WATER, VKIND.SHIP, 'cargo_ship', STEAM, 1860, 1925, { v: 16, kw: 350, te: 30, t: 400, len: 50, cap: 300, cls: G | B | F, price: 220000, life: 35, em: 6, ls: 8, color: 0x2c3e50 }),
  M('oil_lighter', 'Oil Lighter', WATER, VKIND.SHIP, 'tanker_ship', STEAM, 1875, 1935, { v: 15, kw: 300, te: 26, t: 300, len: 44, cap: 220, cls: L, price: 200000, life: 35, em: 6, ls: 8, color: 0x4a2c2a }),
  M('twin_screw_steamer', 'Twin-Screw Steamer', WATER, VKIND.SHIP, 'steamer', STEAM, 1900, 1950, { v: 25, kw: 900, te: 60, t: 500, len: 60, cap: 250, cls: P, price: 400000, life: 36, em: 6, ls: 6, color: 0xeeeeee }),
  M('motor_coaster', 'Motor Coaster', WATER, VKIND.SHIP, 'cargo_ship', DIESEL, 1920, 1980, { v: 22, kw: 800, te: 60, t: 600, len: 60, cap: 450, cls: G | B | F | R, price: 600000, life: 36, em: 5, ls: 12, color: 0x1f3a5f }),
  M('motor_tanker', 'Motor Tanker', WATER, VKIND.SHIP, 'tanker_ship', DIESEL, 1930, 1980, { v: 22, kw: 900, te: 65, t: 650, len: 64, cap: 500, cls: L, price: 650000, life: 36, em: 5, ls: 14, color: 0x7b241c }),
  M('river_pusher', 'River Pusher Tug', WATER, VKIND.SHIP, 'boat_river', DIESEL, 1935, OPEN, { v: 20, kw: 700, te: 70, t: 300, len: 40, cap: 250, cls: G | B | L | F, price: 450000, life: 38, em: 4, ls: 10, color: 0x3d5a40 }),
  M('rollon_ferry', 'Roll-on Ferry', WATER, VKIND.SHIP, 'ferry', DIESEL, 1950, 2000, { v: 30, kw: 3000, te: 160, t: 1500, len: 70, cap: 400, cls: P, price: 1100000, life: 36, em: 6, ls: 14, color: 0xfdfefe }),
  M('skimmer_hydrofoil', 'Skimmer Hydrofoil', WATER, VKIND.SHIP, 'hydrofoil', DIESEL, 1960, 2010, { v: 70, kw: 2500, te: 70, t: 120, len: 30, cap: 120, cls: P, price: 1400000, life: 30, em: 7, ls: 6, color: 0xe74c3c }),
  M('deepwell_bulk', 'Deepwell Bulk Carrier', WATER, VKIND.SHIP, 'cargo_ship', DIESEL, 1965, OPEN, { v: 30, kw: 5000, te: 300, t: 3000, len: 90, cap: 900, cls: B | F, price: 2200000, life: 40, em: 6, ls: 25, color: 0x8e2c1f }),
  M('container_feeder', 'Container Feeder', WATER, VKIND.SHIP, 'cargo_ship', DIESEL, 1975, OPEN, { v: 35, kw: 6000, te: 320, t: 2800, len: 90, cap: 800, cls: G | R, price: 2400000, life: 40, em: 6, ls: 22, color: 0x1a5276 }),
  M('product_tanker', 'Product Tanker', WATER, VKIND.SHIP, 'tanker_ship', DIESEL, 1975, OPEN, { v: 30, kw: 5200, te: 300, t: 3000, len: 90, cap: 900, cls: L, price: 2300000, life: 40, em: 6, ls: 25, color: 0x922b21 }),
  M('twinhull_ferry', 'Twinhull Fast Ferry', WATER, VKIND.SHIP, 'ferry', DIESEL, 1995, OPEN, { v: 45, kw: 8000, te: 260, t: 900, len: 80, cap: 600, cls: P, price: 2500000, life: 35, em: 6, ls: 18, color: 0x5dade2 }),
  M('wavecutter_foil', 'Wavecutter Foil', WATER, VKIND.SHIP, 'hydrofoil', DIESEL, 2005, OPEN, { v: 70, kw: 3200, te: 80, t: 140, len: 34, cap: 160, cls: P, price: 2000000, life: 32, em: 5, ls: 8, color: 0xf4d03f }),

  // ------------------------------------------------------------------ air
  M('kestrel_biplane', 'Thistledown Biplane', AIR, VKIND.PLANE, 'plane_biplane', DIESEL, 1920, 1945, { v: 170, kw: 300, te: 6, t: 2.5, len: 10, cap: 10, cls: P, price: 120000, life: 20, em: 5, ls: 1, color: 0xc9b06a }),
  M('mailwing_biplane', 'Letterkite Cargo Biplane', AIR, VKIND.PLANE, 'plane_biplane', DIESEL, 1922, 1948, { v: 160, kw: 320, te: 6, t: 2.8, len: 10, cap: 10, cls: G | R, price: 130000, life: 20, em: 5, ls: 1, color: 0x8d6e3f }),
  M('trident_liner', 'Tribrook Three-Engine Liner', AIR, VKIND.PLANE, 'plane_prop', DIESEL, 1928, 1955, { v: 240, kw: 900, te: 14, t: 6, len: 16, cap: 18, cls: P, price: 260000, life: 22, em: 6, ls: 1.5, color: 0xaab7b8 }),
  M('skylark_twin', 'Cloudwren Twin', AIR, VKIND.PLANE, 'plane_prop', DIESEL, 1936, 1975, { v: 330, kw: 1800, te: 22, t: 11, len: 20, cap: 30, cls: P, price: 450000, life: 24, em: 6, ls: 2, color: 0xd0d3d4 }),
  M('highcloud_liner', 'Highcloud Four-Engine Liner', AIR, VKIND.PLANE, 'plane_prop_large', DIESEL, 1946, 1982, { v: 480, kw: 6000, te: 60, t: 40, len: 32, cap: 70, cls: P, price: 1600000, life: 25, em: 7, ls: 3, runway: 1, color: 0x85929e }),
  M('packmule_freighter', 'Packmule Freighter', AIR, VKIND.PLANE, 'plane_cargo', DIESEL, 1945, 1985, { v: 300, kw: 1900, te: 24, t: 12, len: 20, cap: 14, cls: G | R, price: 600000, life: 25, em: 7, ls: 1.5, color: 0x6e7f6e }),
  M('breezeway_turboprop', 'Breezeway Turboprop', AIR, VKIND.PLANE, 'plane_prop', JET, 1965, 2015, { v: 500, kw: 3600, te: 40, t: 18, len: 25, cap: 50, cls: P, price: 1400000, life: 25, em: 6, ls: 3, color: 0x2e86c1 }),
  M('swiftwing_jet', 'Swiftwing 100 Jet', AIR, VKIND.PLANE, 'plane_jet', JET, 1958, 1995, { v: 820, kw: 22000, te: 120, t: 45, len: 35, cap: 110, cls: P, price: 3200000, life: 25, em: 9, ls: 4, runway: 1, color: 0xecf0f1 }),
  M('broadwing_widebody', 'Broadwing Wide-Body', AIR, VKIND.PLANE, 'plane_jet_large', JET, 1970, 2015, { v: 900, kw: 80000, te: 400, t: 170, len: 60, cap: 400, cls: P, price: 8500000, life: 28, em: 10, ls: 8, runway: 2, color: 0xf8f9f9 }),
  M('heavylift_freighter', 'Bulkwing Jet Freighter', AIR, VKIND.PLANE, 'plane_cargo', JET, 1970, OPEN, { v: 850, kw: 60000, te: 320, t: 150, len: 55, cap: 100, cls: G | R | F, price: 7500000, life: 28, em: 10, ls: 4, runway: 2, color: 0xbdc3c7 }),
  M('utility_cargoprop', 'Utility Cargo Prop', AIR, VKIND.PLANE, 'plane_cargo', JET, 1980, OPEN, { v: 420, kw: 3000, te: 34, t: 15, len: 22, cap: 20, cls: G | R, price: 1200000, life: 26, em: 6, ls: 2, color: 0x7f8c8d }),
  M('midreach_200', 'Midreach 200', AIR, VKIND.PLANE, 'plane_jet', JET, 1985, OPEN, { v: 840, kw: 36000, te: 220, t: 70, len: 40, cap: 180, cls: P, price: 4500000, life: 28, em: 8, ls: 5, runway: 1, color: 0xfdfefe }),
  M('hopper_regional', 'Hopper Regional Jet', AIR, VKIND.PLANE, 'plane_jet', JET, 1995, OPEN, { v: 800, kw: 24000, te: 140, t: 38, len: 32, cap: 90, cls: P, price: 3600000, life: 28, em: 7, ls: 4, runway: 1, color: 0xf2f3f4 }),
  M('ecoprop_70', 'Ecoprop 70', AIR, VKIND.PLANE, 'plane_prop', JET, 2005, OPEN, { v: 560, kw: 4200, te: 46, t: 22, len: 27, cap: 72, cls: P, price: 2200000, life: 28, em: 4, ls: 3, color: 0x48c9b0 }),
  M('longhaul_twinjet', 'Longhaul Twinjet XL', AIR, VKIND.PLANE, 'plane_jet_large', JET, 2010, OPEN, { v: 920, kw: 90000, te: 420, t: 160, len: 60, cap: 350, cls: P, price: 9000000, life: 30, em: 7, ls: 8, runway: 2, color: 0xeaf2f8 }),
];

/** @type {ReadonlyArray<object>} */
export const VEHICLE_MODELS = Object.freeze(ROWS.map((m, idx) => Object.freeze(Object.assign({ idx }, m))));

const byKey = new Map(VEHICLE_MODELS.map((m) => [m.key, m]));
/** @param {string} key @returns {object|null} */
export function modelByKey(key) { return byKey.get(key) || null; }

/** Purchasable in that year (yearFrom <= year <= yearTo). */
export function isAvailable(m, year) { return year >= m.yearFrom && year <= m.yearTo; }

/** Models purchasable in `year`, catalogue order, optionally filtered by mode / kind. */
export function availableModels(year, filter) {
  const out = [];
  for (let i = 0; i < VEHICLE_MODELS.length; i++) {
    const m = VEHICLE_MODELS[i];
    if (!isAvailable(m, year)) continue;
    if (filter && filter.mode !== undefined && m.mode !== filter.mode) continue;
    if (filter && filter.kind !== undefined && m.kind !== filter.kind) continue;
    out.push(m);
  }
  return out;
}

/**
 * The model that replaces `m` in `year`: itself while it is built, else the newest model of the same mode
 * and kind that carries at least the same classes, needs no more infrastructure (wire, high-speed track,
 * runway) and, for locomotives, keeps the powered/unpowered role. Falls back to the closest relaxed match.
 * @returns {object|null}
 */
export function successorOf(m, year) {
  if (!m) return null;
  if (isAvailable(m, year)) return m;
  let best = null, bestScore = -Infinity;
  for (let i = 0; i < VEHICLE_MODELS.length; i++) {
    const c = VEHICLE_MODELS[i];
    if (c === m || c.mode !== m.mode || c.kind !== m.kind || !isAvailable(c, year)) continue;
    if (c.electric && !m.electric) continue;
    if (c.hs !== m.hs) continue;
    if (c.runway > m.runway) continue;
    let score = 0;
    if ((c.classes & m.classes) === m.classes) score += 1000;
    else if (c.classes & m.classes) score += 400;
    else if (m.classes) continue;
    if (c.body === m.body) score += 200;
    if (c.traction === m.traction) score += 50;
    if (c.electric === m.electric) score += 30;
    score += c.yearFrom / 100;
    if (score > bestScore) { bestScore = score; best = c; }
  }
  return best;
}
