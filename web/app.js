/**
 * Dragon Bot control panel.
 *
 * State is push-only: every change arrives down the WebSocket as a full snapshot and
 * the UI re-renders from it. Controls POST to the API and then say nothing — the
 * resulting snapshot is what updates the screen. Two people with the page open can
 * therefore never disagree about what is playing.
 */

const $ = (id) => document.getElementById(id);

const loginView = $('login');
const pendingView = $('pending');
const appView = $('app');
const statusEl = $('status');
const toastEl = $('toast');

let socket = null;
let reconnectDelay = 1000;
/** Who we are signed in as, so self-destructive actions can be disabled. */
let me = { id: null, admin: false };

// --- helpers --------------------------------------------------------------

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });

  if (response.status === 401) {
    showLogin();
    throw new Error('Not authenticated.');
  }

  // A non-JSON body means the response did not come from our API — most often an
  // express or proxy error page.
  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    if (data.error) throw new Error(data.error);

    // A 404 on an API path nearly always means the running server predates this
    // page. The frontend is static, so `git pull` updates it instantly while the
    // server still needs a build and restart — the two drift apart easily.
    if (response.status === 404) {
      throw new Error(
        `${path} does not exist on the server (404). It probably needs ` +
          '`npm run build` and a restart.',
      );
    }
    throw new Error(`Request failed (HTTP ${response.status}).`);
  }

  return data;
}

const post = (path, body) =>
  api(path, { method: 'POST', body: JSON.stringify(body ?? {}) });

let toastTimer;
function toast(message, bad = false) {
  toastEl.textContent = message;
  toastEl.classList.toggle('bad', bad);
  toastEl.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.add('hidden'), 4000);
}

/** Wraps a control so a rejected request surfaces instead of failing silently. */
function guard(fn) {
  return async (...args) => {
    try {
      await fn(...args);
    } catch (error) {
      toast(error.message, true);
    }
  };
}

/**
 * Disables a button and shows progress while its action runs.
 *
 * Resolving a track can take ten seconds or more. Without this the button looks
 * inert, so it gets clicked again — which is how a stack of duplicate downloads
 * once brought the bot down.
 */
async function withPending(button, fn) {
  if (button.disabled) return;

  // Child nodes, not textContent: a tile's label lives in a span that carries the
  // line clamp, and assigning textContent would delete it — permanently breaking
  // that tile's layout after its first click.
  const original = [...button.childNodes];
  button.disabled = true;
  button.replaceChildren(document.createTextNode('Working…'));

  try {
    await fn();
  } finally {
    button.replaceChildren(...original);
    button.disabled = false;
  }
}

function formatBytes(bytes) {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
}

function formatDuration(seconds) {
  if (!seconds) return '';
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
}

/**
 * A bar rather than only a percentage: when a download stalls, a fill that stops
 * moving is obvious, where a number just looks like a label.
 */
function progressBar(fraction) {
  const wrap = document.createElement('div');
  wrap.className = fraction === null ? 'progress indeterminate' : 'progress';
  const fill = document.createElement('span');
  if (fraction !== null) fill.style.width = `${Math.round(fraction * 100)}%`;
  wrap.append(fill);
  return wrap;
}

// --- collapsible row state ------------------------------------------------

/**
 * Remembered per browser so a DM's preferred layout survives a refresh. Wrapped
 * because storage access throws outright in some privacy modes.
 */
const ROW_IDS = ['row-music', 'row-ambience', 'row-sfx', 'row-access', 'row-logs'];

function restoreRows() {
  for (const id of ROW_IDS) {
    const el = $(id);
    try {
      const saved = localStorage.getItem(`open:${id}`);
      if (saved !== null) el.open = saved === '1';
    } catch {
      /* no persistence available; the markup default stands */
    }
    el.addEventListener('toggle', () => {
      try {
        localStorage.setItem(`open:${id}`, el.open ? '1' : '0');
      } catch {
        /* ignore */
      }
    });
  }
}

// --- views ----------------------------------------------------------------

function closeSocket() {
  if (socket) {
    socket.close();
    socket = null;
  }
}

/** `methods` comes from /api/session, so the page offers only what is configured. */
function showLogin(methods) {
  loginView.classList.remove('hidden');
  pendingView.classList.add('hidden');
  appView.classList.add('hidden');
  closeSocket();

  if (methods) {
    $('login-discord').classList.toggle('hidden', !methods.discord);
    $('login-form').classList.toggle('hidden', !methods.password);
  }
}

function showPending(name) {
  loginView.classList.add('hidden');
  pendingView.classList.remove('hidden');
  appView.classList.add('hidden');
  closeSocket();
  if (name) $('pending-name').textContent = name;
}

function showApp() {
  loginView.classList.add('hidden');
  pendingView.classList.add('hidden');
  appView.classList.remove('hidden');

  $('row-access').classList.toggle('hidden', !me.admin);
  $('row-logs').classList.toggle('hidden', !me.admin);

  connectSocket();
  void loadLibraries();
  void loadAccess().catch((error) => toast(error.message, true));
}

// --- websocket ------------------------------------------------------------

function setStatus(text, kind) {
  statusEl.textContent = text;
  statusEl.className = `status${kind ? ` ${kind}` : ''}`;
}

function connectSocket() {
  if (socket) return;

  const protocol = location.protocol === 'https:' ? 'wss' : 'ws';
  socket = new WebSocket(`${protocol}://${location.host}`);

  socket.addEventListener('open', () => {
    setStatus('live', 'live');
    reconnectDelay = 1000;
  });

  socket.addEventListener('message', (event) => {
    try {
      render(JSON.parse(event.data));
    } catch {
      /* ignore malformed frames */
    }
  });

  socket.addEventListener('close', () => {
    socket = null;
    setStatus('reconnecting…', 'down');
    // Back off so a server restart is not hammered, capped so the page recovers
    // promptly once it returns.
    setTimeout(connectSocket, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 15000);
  });

  socket.addEventListener('error', () => socket?.close());
}

// --- rendering ------------------------------------------------------------

function renderMusic(music) {
  const current = music.current;
  const el = $('music-current');
  el.replaceChildren();

  if (!current) {
    el.classList.add('empty');
    el.textContent = 'Nothing playing';
    $('music-summary').textContent = 'Nothing playing';
  } else {
    el.classList.remove('empty');
    el.append(document.createTextNode(current.title));

    if (current.loop) {
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = 'loop';
      el.append(badge);
    }
    if (music.paused) {
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = 'paused';
      el.append(badge);
    }

    const bits = [current.artist, formatDuration(current.durationSeconds)].filter(Boolean);
    if (bits.length > 0) {
      const meta = document.createElement('span');
      meta.className = 'meta';
      meta.textContent = bits.join(' · ');
      el.append(meta);
    }

    if (current.state === 'resolving') {
      el.append(progressBar(current.progress));
    } else if (current.state === 'failed') {
      const meta = document.createElement('span');
      meta.className = 'meta';
      meta.textContent = current.error ?? 'Could not load this track.';
      el.append(meta);
    }

    $('music-summary').textContent =
      `${current.title}${music.paused ? ' (paused)' : ''}`;
  }

  // Transport reflects server state rather than local guesses.
  $('pause').textContent = music.paused ? 'Resume' : 'Pause';
  const repeatBox = $('repeat');
  if (document.activeElement !== repeatBox) repeatBox.checked = music.repeat;

  renderQueue(music.queue);
}

function renderQueue(items) {
  const list = $('queue');
  list.replaceChildren();
  $('queue-count').textContent = items.length ? `(${items.length})` : '';

  if (items.length === 0) {
    const note = document.createElement('li');
    note.className = 'empty-note';
    note.textContent = 'Empty';
    list.append(note);
    return;
  }

  items.forEach((item, index) => {
    const li = document.createElement('li');
    if (item.state === 'failed') li.classList.add('failed');

    const number = document.createElement('span');
    number.className = 'index';
    number.textContent = `${index + 1}.`;

    const title = document.createElement('span');
    title.className = 'title';
    const bits = [item.artist, formatDuration(item.durationSeconds)].filter(Boolean);
    title.textContent = item.title + (bits.length ? ` — ${bits.join(' · ')}` : '');
    title.title = item.title;

    if (item.state === 'resolving') {
      const pct = item.progress === null ? '' : ` ${Math.round(item.progress * 100)}%`;
      title.textContent += ` (loading${pct})`;
    } else if (item.state === 'failed') {
      title.textContent += ` — ${item.error ?? 'failed'}`;
    }

    const actions = document.createElement('span');
    actions.className = 'item-actions';
    // Actions address the entry by id, never by row position: the queue can advance
    // between this render and the click, and an index would hit the wrong track.
    actions.append(
      iconButton('▲', 'Move up', index === 0, () =>
        post('/api/queue/move', { id: item.id, index: index - 1 }),
      ),
      iconButton('▼', 'Move down', index === items.length - 1, () =>
        post('/api/queue/move', { id: item.id, index: index + 1 }),
      ),
      iconButton('▶', 'Play now', false, () =>
        post('/api/queue/playnow', { id: item.id }),
      ),
      iconButton('✕', 'Remove', false, () =>
        post('/api/queue/remove', { id: item.id }),
      ),
    );

    li.append(number, title, actions);
    list.append(li);
  });
}

function iconButton(glyph, label, disabled, action) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'tiny';
  button.textContent = glyph;
  button.title = label;
  button.setAttribute('aria-label', label);
  button.disabled = disabled;
  button.addEventListener('click', guard(() => action()));
  return button;
}

function renderStorage(storage) {
  const el = $('storage');
  el.replaceChildren();

  if (!storage) {
    el.textContent = 'Reading…';
    return;
  }

  const used = storage.totalBytes - storage.freeBytes;
  const diskPct = storage.totalBytes ? (used / storage.totalBytes) * 100 : 0;

  const diskBar = document.createElement('div');
  diskBar.className = diskPct >= 90 ? 'bar warn' : 'bar';
  const diskFill = document.createElement('span');
  diskFill.style.width = `${Math.min(100, diskPct).toFixed(1)}%`;
  diskBar.append(diskFill);

  const list = document.createElement('dl');
  const row = (label, value) => {
    const dt = document.createElement('dt');
    dt.textContent = label;
    const dd = document.createElement('dd');
    dd.className = 'figure';
    dd.textContent = value;
    list.append(dt, dd);
  };

  row('Free', formatBytes(storage.freeBytes));
  row('Disk', formatBytes(storage.totalBytes));

  el.append(diskBar, list);

  if (storage.cacheCapBytes > 0) {
    const cachePct = (storage.cacheUsedBytes / storage.cacheCapBytes) * 100;

    const cacheBar = document.createElement('div');
    cacheBar.className = cachePct >= 80 ? 'bar warn' : 'bar';
    const cacheFill = document.createElement('span');
    cacheFill.style.width = `${Math.min(100, cachePct).toFixed(1)}%`;
    cacheBar.append(cacheFill);

    const caption = document.createElement('dl');
    const dt = document.createElement('dt');
    dt.textContent = 'Downloads';
    const dd = document.createElement('dd');
    dd.className = 'figure';
    dd.textContent = `${formatBytes(storage.cacheUsedBytes)} / ${formatBytes(storage.cacheCapBytes)}`;
    caption.append(dt, dd);

    el.append(cacheBar, caption);
  } else {
    const note = document.createElement('dl');
    const dt = document.createElement('dt');
    dt.textContent = 'Downloads';
    const dd = document.createElement('dd');
    dd.className = 'figure';
    dd.textContent = formatBytes(storage.cacheUsedBytes);
    note.append(dt, dd);
    el.append(note);
  }
}

/**
 * Recent failures, shown rather than only logged.
 *
 * A track that fails to resolve is dropped as the queue advances past it, so
 * without this the only trace of a broken link is a journal line nobody running a
 * game is watching.
 */
function renderProblems(problems) {
  const panel = $('problems-panel');
  const list = $('problems-list');

  panel.classList.toggle('hidden', problems.length === 0);
  list.replaceChildren();

  for (const problem of problems) {
    const li = document.createElement('li');

    const what = document.createElement('span');
    what.className = 'what';
    const title = document.createElement('strong');
    title.textContent = problem.title;
    const when = document.createElement('small');
    when.textContent = new Date(problem.at).toLocaleTimeString();
    what.append(title, document.createTextNode(problem.message), when);

    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'tiny';
    dismiss.textContent = '✕';
    dismiss.title = 'Dismiss';
    dismiss.setAttribute('aria-label', 'Dismiss');
    dismiss.addEventListener(
      'click',
      guard(() => post('/api/problems/dismiss', { id: problem.id })),
    );

    li.append(what, dismiss);
    list.append(li);
  }
}

function render(snapshot) {
  $('offline-banner').classList.toggle('hidden', snapshot.connected);
  if (snapshot.connected && snapshot.channel) {
    setStatus(`live · ${snapshot.channel}`, 'live');
  }

  renderMusic(snapshot.music);

  // Ambience
  const ambienceEl = $('ambience-current');
  if (snapshot.ambience) {
    ambienceEl.classList.remove('empty');
    ambienceEl.textContent = snapshot.ambience.title;
    $('ambience-summary').textContent = snapshot.ambience.title;
  } else {
    ambienceEl.classList.add('empty');
    ambienceEl.textContent = 'No ambience';
    $('ambience-summary').textContent = 'None';
  }

  // Effects
  $('sfx-summary').textContent = snapshot.sfx.length
    ? `${snapshot.sfx.length} playing: ${snapshot.sfx.map((s) => s.title).join(', ')}`
    : 'None';

  // Levels — don't fight a slider the user is currently dragging.
  for (const layer of ['music', 'ambience', 'sfx']) {
    const slider = $(`vol-${layer}`);
    if (document.activeElement !== slider) slider.value = snapshot.volumes[layer];
    $(`vol-${layer}-value`).textContent = snapshot.volumes[layer];
  }

  renderStorage(snapshot.storage);
  renderProblems(snapshot.problems ?? []);
}

// --- library --------------------------------------------------------------

async function loadLibraries() {
  const [tracks, effects] = await Promise.all([
    api('/api/library?category=tracks'),
    api('/api/library?category=sfx'),
  ]);

  const list = $('tracks-list');
  list.replaceChildren();
  for (const track of tracks) {
    const option = document.createElement('option');
    option.value = track.name;
    option.label = track.title;
    list.append(option);
  }

  // Music and ambience share the board contents on purpose: both draw from
  // tracks/, and the same long file is often useful as either.
  buildBoard(
    $('music-board'),
    tracks,
    async (name) => {
      const result = await post('/api/play', { name, loop: $('play-loop').checked });
      toast(result.position === 0 ? 'Playing now.' : `Queued at ${result.position}.`);
    },
    'tracks',
  );

  buildBoard($('ambience-board'), tracks, (name) => post('/api/ambience', { name }), 'tracks');
  buildBoard($('sfx-board'), effects, (name) => post('/api/sfx', { name }), 'sfx');
}

/**
 * Each board keeps its full item list so filtering is local.
 *
 * The library is already in memory and rarely more than a few hundred entries, so
 * filtering in the browser is instant and costs the server nothing — no debounce or
 * round trip needed, unlike the Discord member search.
 */
const boards = new Map();

function buildBoard(container, items, action, category) {
  boards.set(container.id, { container, items, action, category });
  renderBoard(container.id);
}

function renderBoard(containerId) {
  const board = boards.get(containerId);
  if (!board) return;

  const { container, items, action, category } = board;
  const filterInput = $(containerId.replace('-board', '-filter'));
  const needle = (filterInput?.value ?? '').trim().toLowerCase();

  // Name as well as title: a downloaded track's filename often carries words the
  // display title does not.
  const shown = needle
    ? items.filter(
        (item) =>
          item.title.toLowerCase().includes(needle) ||
          item.name.toLowerCase().includes(needle),
      )
    : items;

  container.replaceChildren();

  if (shown.length === 0) {
    const note = document.createElement('div');
    note.className = 'empty-note';
    // Distinguishing these matters: one means "add some audio", the other means
    // "your filter is too narrow".
    note.textContent = items.length === 0 ? 'Nothing here yet.' : 'No matches.';
    container.append(note);
    return;
  }

  for (const item of shown) {
    const tile = document.createElement('div');
    tile.className = 'tile';

    const play = document.createElement('button');
    play.type = 'button';
    play.className = 'tile-play';
    // Title goes in a span: the button is a flex container for centring, and the
    // two-line clamp has to sit on a child of it.
    const label = document.createElement('span');
    label.textContent = item.title;
    play.append(label);
    // The clamp hides the rest of a long title, so the tooltip carries it in full.
    play.title = item.title;
    play.addEventListener(
      'click',
      guard(() => withPending(play, () => action(item.name))),
    );
    tile.append(play);

    // Admins only: playing a sound and deleting someone's library are different
    // orders of consequence.
    if (me.admin) tile.append(deleteButton(item, category));

    container.append(tile);
  }
}

function deleteButton(item, category) {
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'tile-remove';
  remove.textContent = '✕';
  remove.title = `Delete "${item.title}" from storage`;
  remove.setAttribute('aria-label', `Delete ${item.title} from storage`);

  remove.addEventListener(
    'click',
    guard(async () => {
      // A native prompt on purpose: this unlinks a file and cannot be undone, and
      // these tiles sit in a dense grid where a misclick is easy.
      const confirmed = window.confirm(
        `Delete "${item.title}" from storage?

` +
          'The file is removed permanently. This cannot be undone.',
      );
      if (!confirmed) return;

      const result = await post('/api/library/delete', { category, name: item.name });
      toast(`Deleted ${result.title} — ${formatBytes(result.bytes)} freed.`);
      await loadLibraries();
    }),
  );

  return remove;
}

/** Reports a playlist import, or a single queued track. */
function reportQueued(result) {
  if (result.playlist) {
    const capped = result.truncated ? ' (capped at 50)' : '';
    toast(`Imported ${result.added} track(s) from ${result.label}${capped}.`);
    // A playlist adds library entries once tracks resolve, so refresh the boards.
    void loadLibraries().catch(() => {});
    return;
  }
  toast(result.position === 0 ? 'Playing now.' : `Queued at ${result.position}.`);
}

// --- access management (admins only) --------------------------------------

/**
 * Loaded on demand rather than pushed over the WebSocket.
 *
 * The snapshot is audio state that every viewer shares; the user list is
 * administrative, changes rarely, and only admins may see it — so broadcasting it
 * to everyone would be both wasteful and wrong.
 */
async function loadAccess() {
  if (!me.admin) return;

  const { users } = await api('/api/admin/users');
  const pending = users.filter((user) => user.status === 'pending');
  const rest = users.filter((user) => user.status !== 'pending');

  $('pending-count').textContent = pending.length ? `(${pending.length})` : '';
  $('access-summary').textContent = pending.length
    ? `${pending.length} awaiting approval`
    : `${rest.filter((u) => u.status === 'allowed').length} with access`;

  renderPeople($('pending-list'), pending, 'No requests.', (user) => [
    personButton('Approve', false, async () => {
      await post('/api/admin/approve', { id: user.id });
      toast(`${user.username} approved.`);
      await loadAccess();
    }),
    personButton('Deny', true, async () => {
      await post('/api/admin/deny', { id: user.id });
      await loadAccess();
    }),
  ]);

  renderPeople($('people-list'), rest, 'Nobody yet.', (user) => {
    const actions = [];
    const self = user.id === me.id;

    if (user.status === 'allowed') {
      // A WEB_ADMINS account cannot be demoted here — that lives in the
      // environment — and nobody may demote or remove themselves.
      actions.push(
        personButton(
          user.admin ? 'Demote' : 'Make admin',
          false,
          async () => {
            await post('/api/admin/admin', { id: user.id, admin: !user.admin });
            await loadAccess();
          },
          self || (user.admin && user.locked),
        ),
      );
      actions.push(
        personButton('Revoke', true, async () => {
          await post('/api/admin/deny', { id: user.id });
          await loadAccess();
        }, self),
      );
    } else {
      actions.push(
        personButton('Allow', false, async () => {
          await post('/api/admin/approve', { id: user.id });
          await loadAccess();
        }),
      );
    }

    actions.push(
      personButton('Remove', true, async () => {
        await post('/api/admin/remove', { id: user.id });
        await loadAccess();
      }, self),
    );

    return actions;
  });
}

/**
 * Member search, debounced.
 *
 * Discord rate-limits this endpoint, and a keystroke-per-request would hit that in
 * the time it takes to type a name. The trailing edge is what gets sent.
 */
let searchTimer;
let searchSequence = 0;

function onSearchInput() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => void runSearch(), 300);
}

async function runSearch() {
  const query = $('people-search').value.trim();
  const container = $('search-results');

  if (query.length < 2) {
    container.replaceChildren();
    return;
  }

  // Responses can arrive out of order; only the newest query may paint.
  const sequence = ++searchSequence;

  try {
    const { matches } = await api(`/api/admin/search?q=${encodeURIComponent(query)}`);
    if (sequence !== searchSequence) return;
    renderSearchResults(matches);
  } catch (error) {
    if (sequence !== searchSequence) return;
    container.replaceChildren();
    toast(error.message, true);
  }
}

function renderSearchResults(matches) {
  const container = $('search-results');
  container.replaceChildren();

  if (matches.length === 0) {
    const note = document.createElement('li');
    note.className = 'empty-note';
    note.textContent = 'Nobody in the server matches that.';
    container.append(note);
    return;
  }

  for (const match of matches) {
    const li = document.createElement('li');

    const who = document.createElement('span');
    who.className = 'who';
    who.textContent = match.displayName;
    const detail = document.createElement('small');
    detail.textContent =
      match.displayName === match.username ? match.id : `${match.username} · ${match.id}`;
    who.append(detail);

    const actions = document.createElement('span');
    actions.className = 'person-actions';

    if (match.status === 'allowed') {
      const note = document.createElement('small');
      note.className = 'muted';
      note.textContent = 'has access';
      actions.append(note);
    } else {
      actions.append(
        personButton(match.status === 'pending' ? 'Approve' : 'Add', false, async () => {
          await post('/api/admin/add', { id: match.id, username: match.displayName });
          toast(`${match.displayName} can now use the panel.`);
          $('people-search').value = '';
          container.replaceChildren();
          await loadAccess();
        }),
      );
    }

    li.append(who, actions);
    container.append(li);
  }
}

function renderPeople(container, users, emptyText, actionsFor) {
  container.replaceChildren();

  if (users.length === 0) {
    const note = document.createElement('li');
    note.className = 'empty-note';
    note.textContent = emptyText;
    container.append(note);
    return;
  }

  for (const user of users) {
    const li = document.createElement('li');

    const who = document.createElement('span');
    who.className = 'who';
    who.textContent = user.username;

    const detail = document.createElement('small');
    const bits = [user.id];
    if (user.admin) bits.push(user.locked ? 'admin (via config)' : 'admin');
    if (user.status === 'denied') bits.push('revoked');
    if (user.id === me.id) bits.push('you');
    detail.textContent = bits.join(' · ');
    who.append(detail);

    const actions = document.createElement('span');
    actions.className = 'person-actions';
    actions.append(...actionsFor(user));

    li.append(who, actions);
    container.append(li);
  }
}

function personButton(label, danger, action, disabled = false) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = danger ? 'tiny danger' : 'tiny';
  button.textContent = label;
  button.disabled = disabled;
  if (disabled) button.title = 'Not allowed on your own account';
  button.addEventListener('click', guard(() => withPending(button, action)));
  return button;
}

// --- logs (admins only) ---------------------------------------------------

/**
 * Pulled on demand rather than streamed.
 *
 * Logs are large, only interesting when something has gone wrong, and only admins
 * may see them — pushing every line to every viewer over the WebSocket would be
 * the wrong trade entirely.
 */
let logsTimer;

async function loadLogs() {
  if (!me.admin) return;

  const output = $('logs-output');
  const system = $('logs-system').checked;

  try {
    const data = await api(`/api/admin/logs?source=${system ? 'system' : 'app'}&limit=300`);
    output.replaceChildren();

    if (data.lines.length === 0) {
      const note = document.createElement('div');
      note.className = 'empty-note';
      note.textContent = 'Nothing logged yet.';
      output.append(note);
    } else {
      for (const line of data.lines) {
        const row = document.createElement('div');
        row.className = `line ${line.level}`;
        const time = new Date(line.at);
        const stamp = Number.isNaN(time.getTime())
          ? line.at
          : time.toLocaleTimeString();
        row.textContent = `${stamp}  ${line.text}`;
        output.append(row);
      }
      // Newest is at the bottom, which is where the eye should land.
      output.scrollTop = output.scrollHeight;
    }

    const errors = data.lines.filter((line) => line.level === 'error').length;
    $('logs-summary').textContent = errors
      ? `${data.lines.length} lines, ${errors} error(s)`
      : `${data.lines.length} lines`;
  } catch (error) {
    output.replaceChildren();
    const note = document.createElement('div');
    note.className = 'empty-note';
    // The journal is genuinely absent on some hosts, so this is information
    // rather than a failure.
    note.textContent = error.message;
    output.append(note);
    $('logs-summary').textContent = 'unavailable';
  }
}

function syncLogPolling() {
  clearInterval(logsTimer);
  // Only poll when the row is open, auto-refresh is on, and we may read logs at
  // all — otherwise this is a request every few seconds for nobody's benefit.
  if (me.admin && $('row-logs').open && $('logs-auto').checked) {
    logsTimer = setInterval(() => void loadLogs(), 5000);
  }
}

// --- wiring ---------------------------------------------------------------

$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const errorEl = $('login-error');
  errorEl.textContent = '';

  try {
    await post('/api/login', { password: $('password').value });
    $('password').value = '';
    showApp();
  } catch (error) {
    errorEl.textContent = error.message;
  }
});

$('logout').addEventListener(
  'click',
  guard(async () => {
    await post('/api/logout');
    showLogin();
  }),
);

$('play').addEventListener(
  'click',
  guard(() =>
    withPending($('play'), async () => {
      const input = $('play-input');
      const name = input.value.trim();
      if (!name) return;
      const result = await post('/api/play', { name, loop: $('play-loop').checked });
      input.value = '';
      reportQueued(result);
    }),
  ),
);

$('ambience-set').addEventListener(
  'click',
  guard(() =>
    withPending($('ambience-set'), async () => {
      const input = $('ambience-input');
      const name = input.value.trim();
      if (!name) return;
      await post('/api/ambience', { name });
      input.value = '';
    }),
  ),
);

$('ambience-stop').addEventListener('click', guard(() => post('/api/ambience', { stop: true })));
$('skip').addEventListener('click', guard(() => post('/api/skip')));
$('stop-sfx').addEventListener('click', guard(() => post('/api/stop', { layer: 'sfx' })));
$('stop-all').addEventListener('click', guard(() => post('/api/stop', { layer: 'all' })));
$('shuffle').addEventListener('click', guard(() => post('/api/queue/shuffle')));
$('clear-queue').addEventListener('click', guard(() => post('/api/queue/clear')));

// Reads the label rather than tracking state locally, so it can never disagree
// with what the server last reported.
$('pause').addEventListener(
  'click',
  guard(() => post('/api/pause', { paused: $('pause').textContent === 'Pause' })),
);

$('repeat').addEventListener(
  'change',
  guard(() => post('/api/queue/repeat', { repeat: $('repeat').checked })),
);

for (const layer of ['music', 'ambience', 'sfx']) {
  const slider = $(`vol-${layer}`);

  slider.addEventListener('input', () => {
    $(`vol-${layer}-value`).textContent = slider.value;
  });

  // Commit on release rather than on every pixel of drag, so one gesture is one
  // request instead of a hundred.
  slider.addEventListener(
    'change',
    guard(() => post('/api/volume', { layer, level: Number(slider.value) })),
  );
}

for (const board of ['music', 'ambience', 'sfx']) {
  // Local filtering, so this fires on every keystroke without a debounce.
  $(`${board}-filter`).addEventListener('input', () => renderBoard(`${board}-board`));
}

$('clear-problems').addEventListener('click', guard(() => post('/api/problems/clear')));

$('logs-refresh').addEventListener('click', guard(() => withPending($('logs-refresh'), loadLogs)));
$('logs-system').addEventListener('change', guard(loadLogs));
$('logs-auto').addEventListener('change', syncLogPolling);
// Loading on open means the row costs nothing until someone looks at it.
$('row-logs').addEventListener('toggle', () => {
  if ($('row-logs').open) void loadLogs();
  syncLogPolling();
});

$('people-search').addEventListener('input', onSearchInput);

$('play-input').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') $('play').click();
});
$('ambience-input').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') $('ambience-set').click();
});

// --- boot -----------------------------------------------------------------

restoreRows();

$('pending-logout').addEventListener(
  'click',
  guard(async () => {
    await post('/api/logout');
    window.location.reload();
  }),
);

(async () => {
  try {
    const session = await api('/api/session');
    me = { id: session.user?.id ?? null, admin: session.admin === true };
    if (session.authenticated) showApp();
    else if (session.pending) showPending(session.user?.username);
    else showLogin(session.methods);
  } catch {
    // /api/session is unauthenticated, so a failure here means the server is
    // unreachable rather than the visitor being logged out.
    showLogin();
  }
})();
