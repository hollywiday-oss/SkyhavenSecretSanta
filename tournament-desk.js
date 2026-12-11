'use strict';

const $ = id => document.getElementById(id);
const storageKey = 'skyhaven-tournament-desk-v1';
const pending = Symbol('pending');
let saved = null;
let state = null;
let roster = [];
let refreshBusy = false;
let storageReady = true;
let selectedMatch = null;
const guided = () => location.hash === '#run';

function element(parent, tag, text = '', className = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  parent.append(node);
  return node;
}

function button(parent, label, action, style = 'quiet') {
  const node = element(parent, 'button', label, style);
  node.type = 'button';
  node.onclick = () => {
    Promise.resolve().then(action).catch(error => notice(error.message));
  };
  return node;
}

function notice(text) { $('notice').textContent = text; }

function bracket(players) {
  const size = 2 ** Math.ceil(Math.log2(players.length));
  let seeds = [1, 2];
  while (seeds.length < size) {
    const complement = 2 * seeds.length + 1;
    seeds = seeds.flatMap(seed => [seed, complement - seed]);
  }
  const matches = [];
  const advance = (match, outcome = 'winner') => ({ id: match.id, outcome });
  function add(lane, round, index, slots) {
    const match = { lane, round, id: lane + round + '-' + (index + 1), slots };
    matches.push(match);
    return match;
  }
  let upper = Array.from({length: size / 2}, (_, index) =>
    add('W', 1, index, seeds.slice(index * 2, index * 2 + 2).map(seed => players[seed - 1]?.id ?? null)));
  let lower = [];
  for (let round = 2; upper.length > 1; round++) {
    if (round === 2) {
      lower = Array.from({length: upper.length / 2}, (_, i) =>
        add('L', 1, i, [advance(upper[2 * i], 'loser'), advance(upper[2 * i + 1], 'loser')]));
    } else {
      lower = Array.from({length: lower.length / 2}, (_, i) =>
        add('L', 2 * round - 3, i, [advance(lower[2 * i]), advance(lower[2 * i + 1])]));
    }
    upper = Array.from({length: upper.length / 2}, (_, i) =>
      add('W', round, i, [advance(upper[2 * i]), advance(upper[2 * i + 1])]));
    // Cross the drops between adjacent matches to delay immediate rematches.
    lower = lower.map((match, i) =>
      add('L', 2 * round - 2, i, [advance(match), advance(upper.length > 1 ? upper[i ^ 1] : upper[i], 'loser')]));
  }
  const final = add('F', 1, 0, [advance(upper[0]), lower.length ? advance(lower[0]) : advance(upper[0], 'loser')]);
  add('F', 2, 0, [advance(final, 'loser'), advance(final)]);
  return matches;
}

function resolve(matches, results) {
  const board = new Map();
  for (const match of matches) {
    const players = match.slots.map(source => {
      if (source === null || typeof source === 'string') return source;
      return board.get(source.id)[source.outcome];
    });
    const row = {...match, players, winner: pending, loser: pending, status: 'waiting'};
    const firstFinal = board.get('F1-1');
    if (match.id === 'F2-1' && firstFinal.winner === firstFinal.players[0] && firstFinal.status === 'done') {
      Object.assign(row, {status: 'skip', winner: null, loser: null});
    } else if (!players.includes(pending)) {
      const entrants = players.filter(Boolean);
      if (entrants.length < 2) {
        Object.assign(row, {status: 'bye', winner: entrants[0] ?? null, loser: null});
      } else if (results.has(match.id)) {
        const winner = results.get(match.id);
        if (!entrants.includes(winner)) throw Error('A saved winner does not belong to this match.');
        Object.assign(row, {status: 'done', winner, loser: entrants.find(id => id !== winner)});
      } else {
        row.status = 'ready';
      }
    }
    board.set(row.id, row);
  }
  return board;
}

function validate(candidate) {
  if (!candidate || candidate.version !== 1 ||
      !Number.isInteger(candidate.setupCount) || candidate.setupCount < 1 || candidate.setupCount > 64 ||
      !Array.isArray(candidate.players) || candidate.players.length < 2 ||
      !Array.isArray(candidate.results) || !Array.isArray(candidate.calls)) throw Error('This is not a valid tournament backup.');
  const ids = new Set();
  for (const player of candidate.players) {
    if (typeof player?.id !== 'string' || !player.id || ids.has(player.id) ||
        typeof player.name !== 'string' || !player.name.trim()) throw Error('Invalid player in saved roster.');
    ids.add(player.id);
  }
  const matches = bracket(candidate.players);
  const recorded = new Map();
  for (const entry of candidate.results) {
    if (!Array.isArray(entry) || ![2, 3].includes(entry.length)) throw Error('Invalid saved result.');
    const [id, winner, score] = entry;
    const match = resolve(matches, recorded).get(id);
    if (match?.status !== 'ready' || !match.players.includes(winner)) throw Error('Invalid result order or winner.');
    if (entry.length === 3) {
      const winIndex = match.players.indexOf(winner);
      if (!Array.isArray(score) || score.length !== 2 || score[winIndex] !== 2 || ![0, 1].includes(score[1 - winIndex])) {
        throw Error('Invalid first-to-two score.');
      }
    }
    recorded.set(id, winner);
  }
  const board = resolve(matches, recorded);
  const busy = new Set();
  const setups = new Set();
  for (const call of candidate.calls) {
    if (!Array.isArray(call) || call.length !== 2) throw Error('Invalid saved setup.');
    const [setup, id] = call;
    const match = board.get(id);
    if (!Number.isInteger(setup) || setup < 1 || setup > candidate.setupCount || setups.has(setup) ||
        match?.status !== 'ready' || match.players.some(player => busy.has(player))) {
      throw Error('A setup has a conflicting match. Release the affected setup first.');
    }
    setups.add(setup);
    match.players.forEach(player => busy.add(player));
  }
  if (candidate.deferred !== undefined &&
      (!Array.isArray(candidate.deferred) || candidate.deferred.some(id => !board.has(id)))) {
    throw Error('Invalid skipped match list.');
  }
  return board;
}

function save(next) {
  if (next) validate(next);
  if (localStorage.getItem(storageKey) !== saved) throw Error('Another tab changed the bracket. Reload this page to continue.');
  const data = next ? JSON.stringify(next) : null;
  if (data) localStorage.setItem(storageKey, data);
  else localStorage.removeItem(storageKey);
  saved = data;
  state = next;
  render();
}

function confirmAction(title, detail, label) {
  const dialog = $('confirm');
  $('confirm-title').textContent = title;
  $('confirm-detail').textContent = detail;
  $('confirm-action').textContent = label;
  dialog.returnValue = '';
  return new Promise(accept => {
    dialog.addEventListener('close', () => accept(dialog.returnValue === 'yes'), {once: true});
    dialog.showModal();
  });
}

function rank(snapshot) {
  const points = new Map();
  const head = new Map();
  for (const vote of snapshot.votes) {
    points.set(vote.winner_id, (points.get(vote.winner_id) ?? 0) + 1);
    const key = vote.matchup_key + ':' + vote.winner_id;
    head.set(key, (head.get(key) ?? 0) + 1);
  }
  return [...snapshot.players].sort((a, b) => {
    const pair = [a.id, b.id].sort().join(':');
    return (points.get(b.id) ?? 0) - (points.get(a.id) ?? 0) ||
      2 * ((head.get(pair + ':' + b.id) ?? 0) - (head.get(pair + ':' + a.id) ?? 0)) ||
      a.name.localeCompare(b.name);
  });
}

async function refresh() {
  if (state || refreshBusy || !storageReady) return false;
  refreshBusy = true;
  $('start').disabled = true;
  $('refresh').disabled = true;
  try {
    const cfg = window.SECRET_SANTA_SUPABASE;
    if (!cfg?.url || !cfg.anonKey) throw Error('Tournament signup service is not configured.');
    const response = await fetch(cfg.url + '/rest/v1/rpc/get_tournament_snapshot', {
      method: 'POST', headers: {apikey: cfg.anonKey, Authorization: 'Bearer ' + cfg.anonKey, 'Content-Type': 'application/json'},
      body: '{}', signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) throw Error('Could not refresh signups. Try again before starting.');
    roster = rank(await response.json());
    if (!state) notice(roster.length + ' registered · ' + new Date().toLocaleTimeString([], {hour: 'numeric', minute: '2-digit'}));
    return true;
  } catch (error) {
    notice(error.name === 'TimeoutError' ? 'Signup refresh timed out. Try again before starting.' : error.message);
    return false;
  } finally {
    refreshBusy = false;
    $('refresh').disabled = false;
    render();
  }
}

const setupNumbers = () => Array.from({length: state.setupCount}, (_, i) => i + 1);
const roundName = match => match.lane === 'F'
  ? (match.round === 1 ? 'Grand final' : 'Grand final reset')
  : (match.lane === 'W' ? 'Winners' : 'Losers') + ' round ' + match.round;

function focusRunner() {
  $('runner').scrollIntoView({block: 'start'});
  $('runner-title').focus({preventScroll: true});
}

function drawConnections(layout, canvas, cards, rows) {
  requestAnimationFrame(() => {
    if (!layout.isConnected) return;
    const bounds = layout.getBoundingClientRect();
    const scale = window.devicePixelRatio || 1;
    canvas.width = Math.ceil(bounds.width * scale);
    canvas.height = Math.ceil(bounds.height * scale);
    canvas.style.width = bounds.width + 'px';
    canvas.style.height = bounds.height + 'px';
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.scale(scale, scale);
    ctx.strokeStyle = '#997698';
    ctx.lineWidth = 1.5;
    for (const match of rows) {
      const target = cards.get(match.id).getBoundingClientRect();
      match.slots.forEach((slot, index) => {
        const source = cards.get(slot?.id)?.getBoundingClientRect();
        if (!source || source.right >= target.left) return;
        const x1 = source.right - bounds.left;
        const x2 = target.left - bounds.left;
        const y1 = source.top - bounds.top + source.height / 2;
        const y2 = target.top - bounds.top + target.height * (index === 0 ? .4 : .65);
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo((x1 + x2) / 2, y1);
        ctx.lineTo((x1 + x2) / 2, y2);
        ctx.lineTo(x2, y2);
        ctx.stroke();
      });
    }
  });
}

function renderBracket(board, name, active, runnable = new Set()) {
  const lanes = $('lanes');
  const scrolls = Array.from(lanes.querySelectorAll('.rounds'), lane => lane.scrollLeft);
  lanes.replaceChildren();
  const scores = new Map((state?.results ?? []).map(([id, , score]) => [id, score]));
  for (const [key, label] of [['W','Winners'], ['L','Losers'], ['F','Finals']]) {
    const rows = [...board.values()].filter(match => match.lane === key && match.status !== 'skip' &&
      !(match.status === 'bye' && match.winner === null));
    if (!rows.length) continue;
    const lane = element(lanes, 'section', '', 'lane');
    element(lane, 'h3', label);
    const rounds = element(lane, 'div', '', 'rounds');
    const layout = element(rounds, 'div', '', 'round-layout');
    const canvas = element(layout, 'canvas');
    canvas.setAttribute('aria-hidden', 'true');
    const columns = new Map();
    const cards = new Map();
    for (const match of rows) {
      if (!columns.has(match.round)) {
        const column = element(layout, 'div', '', 'round');
        element(column, 'h3', key === 'F' ? roundName(match) : 'Round ' + match.round);
        columns.set(match.round, element(column, 'div', '', 'round-matches'));
      }
      const column = columns.get(match.round);
      const card = runnable.has(match.id) ? button(column, '', () => {
        selectedMatch = match.id;
        render();
        focusRunner();
      }, 'match match-select') : element(column, 'article', '', 'match');
      if (runnable.has(match.id) && selectedMatch === match.id) card.setAttribute('aria-current', 'true');
      cards.set(match.id, card);
      element(card, 'span', match.id, 'meta');
      for (const [index, player] of match.players.entries()) {
        const won = player && player !== pending && player === match.winner && match.status === 'done';
        const line = element(card, 'span', '', 'score-line');
        const source = match.slots[index];
        const label = player === pending && source ? (source.outcome === 'winner' ? 'Winner of ' : 'Loser of ') + source.id : name(player);
        const score = scores.get(match.id);
        element(line, 'span', label + (won && !score ? ' · won' : ''), won ? 'winner' : '');
        if (score) element(line, 'b', score[index]);
      }
      const status = active.has(match.id) ? 'Setup ' + active.get(match.id) :
        ({ waiting: 'Waiting', ready: 'Ready', done: 'Complete', bye: 'Advances by bye' })[match.status];
      element(card, 'span', status, 'meta');
    }
    rounds.scrollLeft = scrolls.shift() ?? 0;
    drawConnections(layout, canvas, cards, rows);
  }
}

function renderRunner(board, name, active, ready, free, champion) {
  const root = $('runner-content');
  root.replaceChildren();
  const deferred = new Set(state.deferred ?? []);
  const readyIds = new Set(ready.map(match => match.id));
  const open = [...active.keys()].map(id => board.get(id));
  const selected = readyIds.has(selectedMatch) || active.has(selectedMatch) ? board.get(selectedMatch) : null;
  const match = selected ?? open[0] ?? ready.find(row => !deferred.has(row.id));
  $('runner-count').textContent = champion ? 'Complete' : ready.length + ' ready · ' + active.size + ' playing';
  if (!match) {
    selectedMatch = null;
    element(root, 'p', champion ? 'All matches are complete.' : ready.length ? 'The remaining ready matches were skipped.' : 'Waiting for the next matchup.');
    if (ready.length) {
      button(element(root, 'div', '', 'actions'), 'Return to skipped matches', () => {
        save({...state, deferred: []});
        focusRunner();
      }, 'primary');
    }
    return new Set([...readyIds, ...active.keys()]);
  }
  selectedMatch = match.id;
  const setup = active.get(match.id);
  const names = match.players.map(name);
  element(root, 'p', roundName(match) + ' · ' + match.id + (setup ? ' · Setup ' + setup : ''), 'meta');
  element(root, 'h3', names.join(' vs '), 'runner-match');

  if (!setup) {
    const actions = element(root, 'div', '', 'actions');
    button(actions, free ? 'Confirm playing · Setup ' + free : 'All setups are busy', () => {
      save({...state, calls: [...state.calls, [free, match.id]],
        deferred: [...deferred].filter(id => id !== match.id)});
      focusRunner();
    }, 'primary').disabled = !free;
    button(actions, 'Skip for now', () => {
      selectedMatch = null;
      save({...state, deferred: [...new Set([...deferred, match.id])]});
      focusRunner();
    });
    return new Set([...readyIds, ...active.keys()]);
  }

  const form = element(root, 'form');
  const fieldset = element(form, 'fieldset');
  element(fieldset, 'legend', 'Final score · first to two wins');
  const choices = element(fieldset, 'div', '', 'score-choices');
  const options = [[2, 0], [2, 1], [1, 2], [0, 2]];
  for (const [index, score] of options.entries()) {
    const label = element(choices, 'label');
    const input = element(label, 'input');
    input.type = 'radio';
    input.name = 'score';
    input.value = index;
    input.required = true;
    element(label, 'span', names[score[0] === 2 ? 0 : 1] + ' wins 2–' + Math.min(...score));
  }
  const actions = element(form, 'div', '', 'actions');
  const submit = element(actions, 'button', 'Save score · next match', 'primary');
  submit.type = 'submit';
  button(actions, 'Skip for now', () => {
    selectedMatch = null;
    save({...state, calls: state.calls.filter(([, id]) => id !== match.id),
      deferred: [...new Set([...deferred, match.id])]});
    focusRunner();
  });
  form.onsubmit = event => {
    event.preventDefault();
    const choice = new FormData(form).get('score');
    const score = choice === null ? null : options[Number(choice)];
    if (!score) return;
    const winner = match.players[score[0] === 2 ? 0 : 1];
    try {
      selectedMatch = null;
      save({...state, calls: state.calls.filter(([, id]) => id !== match.id),
        results: [...state.results, [match.id, winner, score]]});
      notice('Saved ' + match.id + ' · ' + names[0] + ' ' + score.join('–') + ' ' + names[1] + '.');
      focusRunner();
    } catch (error) { notice(error.message); }
  };
  return new Set([...readyIds, ...active.keys()]);
}

function render() {
  const runMode = guided();
  $('page-title').textContent = runMode ? 'Run bracket' : 'Tournament Control Room';
  $('page-help').textContent = runMode ? 'Run one match at a time or choose a ready match from the bracket.' :
    'Call matches, fill setups, and run the double elimination bracket.';
  for (const link of document.querySelectorAll('.view-link')) {
    if ((link.hash === '#run') === runMode) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  $('lobby').hidden = Boolean(state);
  $('running').hidden = !state;
  $('runner').hidden = !runMode;
  $('desk').hidden = runMode;
  $('bracket-panel').hidden = !state && (!runMode || roster.length < 2);
  $('bracket-tools').hidden = !state;
  $('bracket-title').textContent = state ? 'Live bracket' : 'Bracket preview';
  $('undo').hidden = !state;
  $('start').textContent = runMode ? 'Start bracket' : 'Review and start';
  $('phase').textContent = state ? 'Roster locked' : 'Registration open';
  if (!state) {
    $('roster').replaceChildren();
    for (const player of roster) element($('roster'), 'li', player.name);
    $('roster-title').textContent = 'Current seeds · ' + roster.length;
    $('start').disabled = !storageReady || refreshBusy || roster.length < 2;
    if (runMode && roster.length >= 2) {
      const names = new Map(roster.map(player => [player.id, player.name]));
      renderBracket(resolve(bracket(roster), new Map()), id => names.get(id) ?? 'Bye', new Map());
    }
    return;
  }
  const board = resolve(bracket(state.players), new Map(state.results));
  const names = new Map(state.players.map(player => [player.id, player.name]));
  const name = id => id === pending ? 'TBD' : names.get(id) ?? 'Bye';
  const calls = new Map(state.calls);
  const active = new Map(state.calls.map(([setup, id]) => [id, setup]));
  const busy = new Set(state.calls.flatMap(([, id]) => board.get(id).players));
  const ready = [...board.values()].filter(match => match.status === 'ready' && !match.players.some(id => busy.has(id)));
  const free = setupNumbers().find(setup => !calls.has(setup));
  const final = board.get('F1-1');
  const reset = board.get('F2-1');
  const champion = reset.status === 'done' ? reset.winner : reset.status === 'skip' ? final.winner : null;
  $('phase').textContent = champion ? 'Complete' : 'Roster locked · ' + state.players.length + ' players';
  $('champion').hidden = !champion;
  $('champion').textContent = champion ? 'Champion · ' + name(champion) : '';
  $('occupancy').textContent = calls.size + ' / ' + state.setupCount + ' in use';
  $('ready-count').textContent = ready.length + ' ready';
  $('new-count').value = state.setupCount;
  $('undo').disabled = !state.results.length;
  $('reopen').hidden = Boolean(state.results.length || state.calls.length);

  if (runMode) {
    renderBracket(board, name, active, renderRunner(board, name, active, ready, free, champion));
    return;
  }

  $('stations').replaceChildren();
  for (const setup of setupNumbers()) {
    const card = element($('stations'), 'article', '', 'station');
    element(card, 'h3', 'Setup ' + setup);
    const id = calls.get(setup);
    if (!id) {
      element(card, 'p', 'Available');
      continue;
    }
    const match = board.get(id);
    element(card, 'small', roundName(match) + ' · ' + id, 'meta');
    element(card, 'strong', match.players.map(name).join(' vs '));
    const actions = element(card, 'div', '', 'actions');
    for (const winner of match.players) {
      button(actions, name(winner) + ' won', async () => {
        const previous = state;
        if (!await confirmAction('Record winner?', name(winner) + ' won ' + id + ' on Setup ' + setup + '.', 'Record win')) return;
        if (previous !== state) return notice('The bracket changed. Select the winner again.');
        try {
          save({...state, calls: state.calls.filter(([n]) => n !== setup), results: [...state.results, [id, winner]]});
          notice(name(winner) + ' recorded as winner. Setup ' + setup + ' is free.');
        } catch (error) { notice(error.message); }
      }, 'primary');
    }
    button(actions, 'Release setup', () => {
      save({...state, calls: state.calls.filter(([n]) => n !== setup)});
      notice(id + ' returned to the call queue.');
    });
  }
  $('queue').replaceChildren();
  if (!ready.length) element($('queue'), 'p', champion ? 'Tournament complete.' : 'Next matches appear as results come in.', 'meta');
  for (const [index, match] of ready.entries()) {
    const row = element($('queue'), 'article', '', 'queue-item');
    const info = element(row, 'div');
    element(info, 'small', roundName(match) + ' · ' + match.id, 'meta');
    element(info, 'strong', match.players.map(name).join(' vs '));
    button(row, free ? 'Call to setup ' + free : 'Setups full', () => {
      save({...state, calls: [...state.calls, [free, match.id]]});
      notice(match.players.map(name).join(' vs ') + ' · Setup ' + free);
    }, index === 0 ? 'primary' : 'quiet').disabled = !free;
  }
  renderBracket(board, name, active);
}

$('refresh').onclick = refresh;
$('start').onclick = async () => {
  const count = $('setup-count');
  if (!count.reportValidity()) return;
  const setupCount = count.valueAsNumber;
  if (!await refresh() || roster.length < 2 || state) return;
  const players = roster;
  if (!await confirmAction('Start the tournament?', 'Lock these ' + players.length + ' seeds and open ' + setupCount + ' setup' + (setupCount === 1 ? '.' : 's.'), guided() ? 'Start bracket' : 'Start tournament')) return;
  try {
    save({version: 1, players, setupCount, calls: [], results: []});
    notice('Roster locked. The first ready match is available.');
    if (guided()) focusRunner();
  } catch (error) { notice(error.message); }
};

$('resize').onsubmit = event => {
  event.preventDefault();
  const setupCount = $('new-count').valueAsNumber;
  if (state.calls.some(([setup]) => setup > setupCount)) return notice('Finish or release the occupied setups before removing them.');
  try { save({...state, setupCount}); notice('Setup count updated.'); }
  catch (error) { notice(error.message); }
};

$('undo').onclick = async () => {
  const previous = state;
  const last = state.results.at(-1);
  if (!last || !await confirmAction('Undo the last result?', 'Return ' + last[0] + ' to the call queue.', 'Undo result') || previous !== state) return;
  try { save({...state, results: state.results.slice(0, -1)}); notice(last[0] + ' returned to the queue.'); }
  catch (error) { notice(error.message); }
};

$('reopen').onclick = async () => {
  if (!await confirmAction('Reopen the roster?', 'Refresh the lineup from current signups and seeds.', 'Reopen roster')) return;
  if (state.calls.length || state.results.length) return;
  try { $('setup-count').value = state.setupCount; save(null); await refresh(); }
  catch (error) { notice(error.message); }
};

$('backup').onclick = () => {
  const url = URL.createObjectURL(new Blob([JSON.stringify(state, null, 2)], {type: 'application/json'}));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'skyhaven-tournament-backup.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

$('restore').onchange = async event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  try {
    const backup = JSON.parse(await file.text());
    validate(backup);
    if (!await confirmAction('Restore this backup?', 'Use the backup’s ' + backup.players.length + ' players and ' + backup.results.length + ' recorded results in this browser.', 'Restore backup')) return;
    storageReady = true;
    save(backup);
    notice('Tournament backup restored.');
  } catch (error) { notice(error.message); }
};

window.addEventListener('storage', event => {
  if (event.key === storageKey) notice('This bracket changed in another tab. Reload this page before continuing.');
});
window.addEventListener('hashchange', () => { selectedMatch = null; render(); });
try {
  saved = localStorage.getItem(storageKey);
  if (saved) {
    const restored = JSON.parse(saved);
    validate(restored);
    state = restored;
  }
} catch {
  storageReady = false;
  notice('Could not open the saved bracket. Restore a backup to continue.');
}
render();
if (!state) refresh();
setInterval(() => { if (!state && !$('confirm').open) refresh(); }, 20000);
