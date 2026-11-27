// Synchronous event bus. Listener arrays are copy-on-write, so emit() allocates nothing and it is
// safe to subscribe/unsubscribe from inside a listener (changes apply from the next emit).

export class Events {
  constructor() {
    /** @type {Map<string, Function[]>} */
    this._map = new Map();
    this._any = [];
  }

  /**
   * @param {string} name event name, or '*' to receive every event as fn(name, payload)
   * @param {Function} fn
   * @returns {() => void} unsubscribe
   */
  on(name, fn) {
    if (typeof fn !== 'function') throw new TypeError('Events.on: listener must be a function');
    if (name === '*') { this._any = this._any.concat(fn); return () => this.off(name, fn); }
    const cur = this._map.get(name);
    this._map.set(name, cur ? cur.concat(fn) : [fn]);
    return () => this.off(name, fn);
  }

  /** Like on() but removes itself after the first call. */
  once(name, fn) {
    const off = this.on(name, (a, b) => { off(); fn(a, b); });
    return off;
  }

  off(name, fn) {
    if (name === '*') { this._any = this._any.filter((f) => f !== fn); return; }
    const cur = this._map.get(name);
    if (!cur) return;
    const i = cur.indexOf(fn);
    if (i < 0) return;
    if (cur.length === 1) this._map.delete(name);
    else { const next = cur.slice(); next.splice(i, 1); this._map.set(name, next); }
  }

  /** @param {string} name @param {*} [payload] */
  emit(name, payload) {
    const list = this._map.get(name);
    if (list) for (let i = 0; i < list.length; i++) list[i](payload);
    const any = this._any;
    if (any.length) for (let i = 0; i < any.length; i++) any[i](name, payload);
  }

  /** Number of listeners for a name. */
  count(name) { const l = this._map.get(name); return l ? l.length : 0; }

  clear() { this._map.clear(); this._any = []; }
}
