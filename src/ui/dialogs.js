// ui/dialogs - modal dialogs of a running game: the game menu, the mission result and the bankruptcy notice.

import { MISSIONS, formatDate } from '../sim/company/index.js';
import { h, icon, money, num } from './dom.js';

function medalEmblem(medal, big) {
  return h('span', { class: 'wb-emblem wb-emblem-' + (medal || 'none') + (big ? ' wb-emblem-big' : '') }, icon(medal ? 'trophy' : 'flag'));
}

/** Start the step-by-step tutorial from its first step (the 'tutorial:step' event opens its window). */
export function restartTutorial(ctx) {
  const r = ctx.exec({ type: 'tutorial.restart' }, { sound: 'click' });
  if (r && r.ok) ctx.open('tutorial');
  return r;
}

export function createDialogs(ctx, modals) {
  const app = ctx.app;
  let menuOpen = false;

  function exitToMenu(section) {
    if (app.game && app.game.exitToMenu) app.game.exitToMenu();
    if (section) ctx.showMenu(section);
  }

  /** Esc menu. The game is held while it is open and released again unless it was already paused. */
  async function gameMenu() {
    const sim = ctx.sim;
    if (!sim || menuOpen || modals.active) return;
    menuOpen = true;
    const st = sim.state;
    const wasPaused = st.calendar.paused;
    if (!wasPaused) sim.exec({ type: 'game.pause', paused: true });

    const item = (ico, label, note, value) => h('button', { class: 'wb-gm-item', type: 'button', onclick: () => modals.close(value) },
      h('span', { class: 'wb-gm-ico' }, icon(ico)), h('span', null, h('b', { text: label }), h('span', { class: 'wb-dim', text: note })));
    const auto = app.settings.autosaveMinutes > 0 ? 'Autosave every ' + app.settings.autosaveMinutes + ' minutes' : 'Autosave is off';
    const body = h('div', { class: 'wb-gm' },
      h('p', { class: 'wb-dim', text: st.company.name + ', ' + formatDate(st.calendar) + '. ' + auto + '.' }),
      h('div', { class: 'wb-gm-grid' },
        item('play', 'Resume', 'Back to the map', 'resume'),
        item('save', 'Quick save', 'F5, to the current slot', 'quick'),
        item('save', 'Save and load', 'Slots, export and import', 'saveload'),
        item('settings', 'Settings', 'Graphics, sound, interface', 'settings'),
        st.campaign ? item('flag', 'Mission', 'Objectives and medals', 'mission') : null,
        sim.api.company.tutorial() ? item('star', 'Tutorial', 'Show the current step', 'tutorial') : item('star', 'Tutorial', 'Run the step-by-step guide again', 'tutorial.restart'),
        item('trophy', 'Achievements', 'What you have earned', 'achievements'),
        item('help', 'Help', 'Keys and a short guide', 'help'),
        item('close', 'Main menu', 'Leave this game', 'exit')));

    const choice = await modals.open({ title: 'Game menu', body, buttons: [], cancelValue: 'resume', accept: () => modals.close('resume') });
    menuOpen = false;
    if (ctx.sim !== sim) return;
    let leaving = false;
    if (choice === 'exit') leaving = await confirmExit();
    if (ctx.sim !== sim) return;
    if (!leaving && !wasPaused && !st.company.bankrupt) sim.exec({ type: 'game.pause', paused: false });
    if (choice === 'quick') { if (app.game && app.game.quickSave) app.game.quickSave(); }
    else if (choice === 'tutorial.restart') restartTutorial(ctx);
    else if (choice && choice !== 'resume' && choice !== 'exit') ctx.open(choice);
  }

  /** @returns {Promise<boolean>} true when the game was left */
  async function confirmExit() {
    const sim = ctx.sim;
    const r = await modals.open({
      title: 'Leave this game?',
      body: 'Anything since the last save is lost. Saving first writes to the slot this game uses, or to the first free one.',
      cancelValue: 'stay',
      buttons: [{ text: 'Stay', value: 'stay' }, { text: 'Leave without saving', value: 'leave', kind: 'danger' }, { text: 'Save and leave', value: 'save', kind: 'primary' }],
    });
    if (r === 'stay' || ctx.sim !== sim) return false;
    if (r === 'save' && app.game && app.game.quickSave) {
      const res = await app.game.quickSave();
      if (res && res.ok === false) return false; // main already told the player why
    }
    exitToMenu();
    return true;
  }

  async function missionEnded(e) {
    const sim = ctx.sim;
    if (!sim) return;
    const m = sim.api.company.mission();
    if (!m) return;
    const def = m.def, cs = m.state;
    const won = (e && e.status ? e.status : cs.status) === 'won';
    const medal = (e && e.medal !== undefined ? e.medal : cs.medal) || '';
    const next = MISSIONS.find((x) => x.requires === def.id);
    ctx.audio.play(won ? 'success' : 'error');

    const list = h('ul', { class: 'wb-result-list' }, def.objectives.map((o) => {
      const s = cs.objectives.find((x) => x.id === o.id);
      const done = !!(s && s.done);
      return h('li', { class: done ? 'done' : '' }, h('span', { class: 'wb-check' }, icon(done ? 'check' : 'close')),
        h('span', { text: o.text }), s ? h('span', { class: 'wb-dim', text: num(Math.min(s.value, s.target)) + ' of ' + num(s.target) }) : null);
    }));
    const headline = won
      ? (medal ? medal.charAt(0).toUpperCase() + medal.slice(1) + ' medal' : 'Completed, but too late for a medal')
      : 'The deadline of ' + def.deadline + ' has passed';
    const text = won
      ? 'Every objective of "' + def.title + '" was met in ' + (cs.doneYear || sim.state.calendar.year) + '. '
        + (medal === 'gold' ? 'That is the best result there is.' : 'Gold needs it done by the end of ' + def.medals.gold + '.')
      : 'The contract for "' + def.title + '" went to another carrier. You can keep running the company, or start the mission again.';
    const body = h('div', { class: 'wb-result' },
      h('div', { class: 'wb-result-head' }, medalEmblem(won ? medal : '', true), h('div', null, h('b', { class: 'wb-big', text: headline }), h('p', { text: text }))),
      list);
    const buttons = [{ text: 'Keep playing', value: 'stay' }];
    if (won) {
      buttons.push({ text: 'Campaign', value: 'campaign', kind: next ? undefined : 'primary' });
      if (next) buttons.push({ text: 'Next: ' + next.title, value: 'next', kind: 'primary' });
    } else {
      buttons.push({ text: 'Campaign', value: 'campaign' }, { text: 'Try again', value: 'retry', kind: 'primary' });
    }
    const r = await modals.open({ title: won ? 'Mission complete' : 'Mission failed', body, buttons, cancelValue: 'stay', wide: true, accept: () => modals.close('stay') });
    if (ctx.sim !== sim) return;
    if (r === 'campaign') exitToMenu('campaign');
    else if (r === 'retry') app.game.startMission(def.id);
    else if (r === 'next' && next) app.game.startMission(next.id);
  }

  async function bankrupt() {
    const sim = ctx.sim;
    if (!sim) return;
    const st = sim.state, c = st.company;
    ctx.audio.play('error');
    const years = Math.max(0, st.calendar.year - c.founded);
    const body = h('div', { class: 'wb-result' },
      h('div', { class: 'wb-result-head' }, medalEmblem('', true), h('div', null,
        h('b', { class: 'wb-big', text: c.name + ' is bankrupt' }),
        h('p', { text: 'The balance stayed below zero with no loan left to draw on, and the creditors have closed the books after '
          + (years === 1 ? 'one year' : years + ' years') + ' of business.' }))),
      h('div', { class: 'wb-facts' },
        h('div', { class: 'wb-fact' }, h('span', { text: 'Balance' }), h('b', { class: 'wb-neg', text: money(Math.round(c.money)) })),
        h('div', { class: 'wb-fact' }, h('span', { text: 'Loan' }), h('b', { text: money(c.loan) })),
        h('div', { class: 'wb-fact' }, h('span', { text: 'Company value' }), h('b', { text: money(Math.round(c.value)) })),
        h('div', { class: 'wb-fact' }, h('span', { text: 'Closed' }), h('b', { text: formatDate(st.calendar) }))),
      h('p', { class: 'wb-dim', text: 'The game is paused. You can look around, load an earlier save or return to the main menu.' }));
    const r = await modals.open({
      title: 'Bankrupt', body, wide: true, cancelValue: 'stay', accept: () => modals.close('stay'),
      buttons: [{ text: 'Look around', value: 'stay' }, { text: 'Load a save', value: 'load' }, { text: 'Main menu', value: 'menu', kind: 'primary' }],
    });
    if (ctx.sim !== sim) return;
    if (r === 'load') ctx.open('saveload');
    else if (r === 'menu') exitToMenu();
  }

  return { gameMenu, missionEnded, bankrupt };
}
