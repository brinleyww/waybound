// Entity ids and id-indexed tables.
// Convention: an entity table is a plain array where index === entity.id, slot 0 is always null and
// removed entities leave a null slot. Ids are positive integers, allocated per kind from
// state.ids[kind], and never reused (network nodes/edges are the one exception: the network module
// recycles them through its own free lists).

/** Kinds with a counter in state.ids. */
export const ID_KINDS = Object.freeze(['town', 'industry', 'station', 'depot', 'line', 'vehicle', 'node', 'edge', 'news', 'packet']);

/** Allocate the next id of a kind. @param {object} state @param {string} kind @returns {number} */
export function allocId(state, kind) {
  const n = state.ids[kind] || 1;
  state.ids[kind] = n + 1;
  return n;
}

/** Store an entity at table[entity.id], padding with nulls so the array stays dense. */
export function tableAdd(table, entity) {
  const id = entity.id;
  if (!(id > 0)) throw new Error('tableAdd: entity needs a positive id');
  while (table.length <= id) table.push(null);
  table[id] = entity;
  return entity;
}

/** Null the slot. @returns {object|null} the removed entity */
export function tableRemove(table, id) {
  const e = table[id] || null;
  if (id > 0 && id < table.length) table[id] = null;
  return e;
}

/** @returns {object|null} */
export function tableGet(table, id) { return (id > 0 && id < table.length && table[id]) || null; }

/** Number of live entities. */
export function tableCount(table) {
  let n = 0;
  for (let i = 1; i < table.length; i++) if (table[i]) n++;
  return n;
}

/** Call fn(entity) for each live entity in id order. */
export function tableEach(table, fn) {
  for (let i = 1; i < table.length; i++) { const e = table[i]; if (e) fn(e); }
}

/** New array of the live entities in id order (allocates: not for hot loops). */
export function tableList(table) {
  const out = [];
  for (let i = 1; i < table.length; i++) if (table[i]) out.push(table[i]);
  return out;
}
