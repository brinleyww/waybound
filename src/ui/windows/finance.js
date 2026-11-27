// ui/windows/finance - ledger by category, balance and result charts, loan and company details.

import { LEDGER, LEDGER_NAMES, LEDGER_COUNT, MONTH_NAMES, DIFFICULTY } from '../../sim/core/index.js';
import { h, setText, setClass, setShown, button, editable, money, signedMoney, fact, segmented } from '../dom.js';
import { tabs, chart, swatches } from '../widgets.js';
import { section } from '../parts.js';

const GROUPS = [
  ['Income', [LEDGER.INCOME_ROAD, LEDGER.INCOME_TRAM, LEDGER.INCOME_RAIL, LEDGER.INCOME_WATER, LEDGER.INCOME_AIR]],
  ['Vehicle running costs', [LEDGER.RUN_ROAD, LEDGER.RUN_TRAM, LEDGER.RUN_RAIL, LEDGER.RUN_WATER, LEDGER.RUN_AIR]],
  ['Infrastructure upkeep', [LEDGER.MAINT_ROAD, LEDGER.MAINT_TRAM, LEDGER.MAINT_RAIL, LEDGER.MAINT_WATER, LEDGER.MAINT_AIR]],
  ['Investment and finance', [LEDGER.CONSTRUCTION, LEDGER.VEHICLES, LEDGER.INTEREST, LEDGER.OTHER]],
];
const OPERATING_END = LEDGER.MAINT_AIR;

function sum(a, from, to) { let s = 0; for (let i = from; i <= to; i++) s += a[i] || 0; return s; }

export const financeWindows = {
  finance: {
    title: 'Finances', width: 640, icon: 'finance',
    build(win, params, ctx) {
      let tab = params.tab || 'ledger';
      let range = 'months';
      let chartSig = '', chartAge = 9;
      const tabBar = tabs([['ledger', 'Ledger'], ['charts', 'Charts'], ['loan', 'Loan and company']], tab, (t) => { tab = t; paint(); refresh(); });
      const ledgerPane = h('div', { class: 'wb-pane' });
      const chartPane = h('div', { class: 'wb-pane' });
      const loanPane = h('div', { class: 'wb-pane' });
      const paint = () => { setShown(ledgerPane, tab === 'ledger'); setShown(chartPane, tab === 'charts'); setShown(loanPane, tab === 'loan'); };

      // ---- headline
      const fMoney = fact('Balance');
      const fLoan = fact('Loan');
      const fValue = fact('Company value', '', 'Cash less loan, plus the resale value of vehicles and half the value of what you built');
      const fYear = fact('Result this year');

      // ---- ledger
      const cols = ['This month', 'Last month', 'This year', 'Last year'];
      const rows = [];
      const tbody = h('tbody');
      const cells = () => cols.map(() => h('td', { class: 'wb-num' }));
      const totalRow = (label, cls) => { const c = cells(); const el = h('tr', { class: cls }, h('th', { text: label }), c); tbody.appendChild(el); return c; };
      const groupTotals = [];
      for (const [label, cats] of GROUPS) {
        tbody.appendChild(h('tr', { class: 'wb-group' }, h('th', { colSpan: 5, text: label })));
        for (const cat of cats) {
          const c = cells();
          const el = h('tr', null, h('th', { text: LEDGER_NAMES[cat] }), c);
          rows.push({ cat, el, c });
          tbody.appendChild(el);
        }
        groupTotals.push({ cats, c: totalRow('Subtotal', 'wb-subtotal') });
      }
      const opCells = totalRow('Operating result', 'wb-total-row');
      const netCells = totalRow('Net change', 'wb-total-row');
      ledgerPane.append(h('table', { class: 'wb-table wb-ledger' },
        h('thead', null, h('tr', null, h('th'), cols.map((c) => h('th', { class: 'wb-num', text: c })))), tbody),
      h('p', { class: 'wb-dim', text: 'Operating result is income less running costs and upkeep. Loans taken or repaid are not income or cost and do not appear here.' }));

      // ---- charts
      const rangeSeg = segmented([['months', 'Months'], ['years', 'Years']], range, (v) => { range = v; chartSig = ''; refresh(); });
      const balance = chart({ w: 592, h: 190, kind: 'line' });
      const result = chart({ w: 592, h: 150, kind: 'bars' });
      chartPane.append(h('div', { class: 'wb-row wb-between' }, h('h3', { text: 'Balance, loan and company value' }), rangeSeg), balance.el,
        h('h3', { text: 'Income and costs per period' }), result.el);

      // ---- loan + company
      const fLimit = fact('Loan limit');
      const fRate = fact('Interest');
      const fCost = fact('Interest per year');
      const borrow = button('Borrow', () => ctx.exec({ type: 'loan.take', amount: ctx.sim.api.company.loanInfo().step }, { sound: 'cash' }), { icon: 'plus', kind: 'primary' });
      const repay = button('Repay', () => ctx.exec({ type: 'loan.repay', amount: ctx.sim.api.company.loanInfo().step }, { sound: 'cash' }), { icon: 'minus' });
      // Repayments move in whole steps; an amount above the loan is capped at the loan by the command.
      const repayAll = button('Repay all', () => {
        const c = ctx.state.company, step = ctx.sim.api.company.loanInfo().step;
        const amount = Math.min(Math.ceil(c.loan / step), Math.floor(Math.max(0, c.money) / step)) * step;
        if (amount > 0) ctx.exec({ type: 'loan.repay', amount }, { sound: 'cash' });
        else ctx.toast('Not enough money to repay a step of ' + money(step), 'bad');
      });
      const cName = editable(ctx.state.company.name, (v) => ctx.exec({ type: 'company.rename', name: v }), 'Company name');
      const cColor = swatches(ctx.state.company.color, (c) => ctx.exec({ type: 'company.rename', color: c }));
      const fFounded = fact('Founded');
      const fDiff = fact('Difficulty');
      const fInfl = fact('Price level', '', 'Prices, running costs and income all rise together over the years');
      const warn = h('div', { class: 'wb-banner wb-banner-bad' });
      const cheat = button('Add 1,000,000 cr (sandbox)', () => ctx.exec({ type: 'cheat.money', amount: 1000000 }, { sound: 'cash' }), { icon: 'coin' });
      loanPane.append(warn,
        section('Loan', h('div', { class: 'wb-facts' }, fLimit.el, fRate.el, fCost.el), h('div', { class: 'wb-row wb-wrap' }, borrow, repay, repayAll)),
        section('Company', h('div', { class: 'wb-fact' }, h('span', { text: 'Name' }), cName),
          h('div', { class: 'wb-fact' }, h('span', { text: 'Livery colour' }), cColor),
          h('div', { class: 'wb-facts' }, fFounded.el, fDiff.el, fInfl.el), cheat));

      win.body.append(h('div', { class: 'wb-facts wb-facts-4' }, fMoney.el, fLoan.el, fValue.el, fYear.el), tabBar.el, ledgerPane, chartPane, loanPane);
      paint();

      function put(cell, v, zeroDash) {
        const r = Math.round(v);
        setText(cell, r === 0 && zeroDash ? '-' : signedMoney(r));
        setClass(cell, 'wb-neg', r < 0);
        setClass(cell, 'wb-pos', r > 0);
      }

      function drawCharts(st) {
        const led = st.company.ledger, c = st.company;
        const hist = range === 'months' ? led.monthHistory : led.yearHistory;
        const labels = [], bal = [], loan = [], val = [], inc = [], cost = [];
        const from = Math.max(0, hist.length - (range === 'months' ? 24 : 40));
        for (let i = from; i < hist.length; i++) {
          const e = hist[i];
          labels.push(range === 'months' ? MONTH_NAMES[e.month] + ' ' + String(e.year).slice(2) : String(e.year));
          bal.push(e.money); loan.push(e.loan); val.push(e.value || 0);
          const income = sum(e.totals, LEDGER.INCOME_ROAD, LEDGER.INCOME_AIR);
          inc.push(income);
          cost.push(-(sum(e.totals, LEDGER.RUN_ROAD, LEDGER_COUNT - 1)));
        }
        labels.push('Now'); bal.push(c.money); loan.push(c.loan); val.push(c.value);
        const series = [{ name: 'Balance', values: bal, c: 0 }];
        if (range === 'years') series.push({ name: 'Company value', values: val, c: 1 });
        series.push({ name: 'Loan', values: loan, c: 2 });
        balance.set({ labels, series });
        result.set({ labels: labels.slice(0, -1), series: [{ name: 'Income', values: inc, c: 0 }, { name: 'Costs', values: cost, c: 1 }] });
      }

      function refresh() {
        const st = ctx.state;
        const c = st.company, led = c.ledger;
        setText(fMoney.v, money(Math.round(c.money)));
        setClass(fMoney.v, 'wb-neg', c.money < 0);
        setText(fLoan.v, money(c.loan));
        setText(fValue.v, money(Math.round(c.value)));
        const yr = sum(led.year, 0, LEDGER_COUNT - 1);
        setText(fYear.v, signedMoney(Math.round(yr)));
        setClass(fYear.v, 'wb-neg', yr < 0);

        if (tab === 'ledger') {
          const src = [led.month, led.lastMonth, led.year, led.lastYear];
          for (const r of rows) {
            let any = false;
            for (let k = 0; k < 4; k++) { const v = src[k][r.cat] || 0; if (Math.round(v) !== 0) any = true; put(r.c[k], v, true); }
            setClass(r.el, 'wb-zero', !any);
          }
          for (const g of groupTotals) for (let k = 0; k < 4; k++) { let s = 0; for (const cat of g.cats) s += src[k][cat] || 0; put(g.c[k], s, true); }
          for (let k = 0; k < 4; k++) { put(opCells[k], sum(src[k], 0, OPERATING_END)); put(netCells[k], sum(src[k], 0, LEDGER_COUNT - 1)); }
        } else if (tab === 'charts') {
          chartAge += 0.2;
          const sig = range + ':' + led.monthHistory.length + ':' + led.yearHistory.length;
          // Closed periods change once a month; the "Now" point follows the balance at most once a second.
          if (sig !== chartSig || (chartAge >= 1 && balance._mv !== c.moneyVer)) {
            chartSig = sig; chartAge = 0; balance._mv = c.moneyVer;
            drawCharts(st);
          }
        } else {
          const info = ctx.sim.api.company.loanInfo();
          setText(fLimit.v, money(info.maxLoan));
          setText(fRate.v, (info.interest * 100).toFixed(1) + '% a year');
          setText(fCost.v, money(Math.round(info.loan * info.interest)));
          setText(borrow.lastChild, 'Borrow ' + money(info.step));
          setText(repay.lastChild, 'Repay ' + money(info.step));
          borrow.disabled = info.loan + info.step > info.maxLoan;
          repay.disabled = info.loan <= 0;
          repayAll.disabled = info.loan <= 0 || c.money < info.step;
          cName.set(c.name);
          cColor.set(c.color);
          setText(fFounded.v, String(c.founded));
          setText(fDiff.v, (DIFFICULTY[st.options.difficulty] || DIFFICULTY.medium).name + (st.options.sandbox ? ', sandbox' : ''));
          setText(fInfl.v, Math.round(c.inflation * 100) + '% of ' + c.founded + ' prices');
          setShown(cheat, !!st.options.sandbox);
          const months = c.negativeMonths || 0;
          setShown(warn, c.money < 0 && !st.options.sandbox);
          setText(warn, 'The balance is negative' + (months ? ' for ' + months + (months === 1 ? ' month' : ' months') : '') + '. Borrow, sell vehicles or cut costs: a company that stays in the red with no loan left goes bankrupt.');
        }
      }
      return { refresh, onParams(p) { if (p.tab) { tab = p.tab; tabBar.set(tab); paint(); } } };
    },
  },
};
