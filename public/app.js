const $ = (id) => document.getElementById(id);
const state = { showAllEvents: false, showAllCps: false, data: null, current: null, asleepShown: false, previewPath: null, previewContent: '' };

const TASK_TITLES = {
  'code-break': 'Rehearse a broken code edit',
  'code-fix': 'Add optional fee & pass tests',
  letter: 'Draft the year-end letter',
  tidy: 'Tidy the drafts folder',
  budget: 'Check the gift budget',
  free: 'Free-form request',
  'github-import': 'Import from GitHub',
};

async function api(pathname, { method = 'GET', body, peek = false } = {}) {
  const url = peek ? pathname + (pathname.includes('?') ? '&' : '?') + 'peek=1' : pathname;
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data;
  try { data = await res.json(); } catch { data = {}; }
  if (!res.ok) { const e = new Error(data.error || ('HTTP ' + res.status)); e.data = data; throw e; }
  return data;
}

let toastTimer;
function toast(msg, err = false) {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast' + (err ? ' err' : '');
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3800);
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const time = (ts) => { const d = new Date(ts); return isNaN(d) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }); };
const fmtSize = (n) => (n < 1024 ? n + ' B' : (n / 1024).toFixed(1) + ' KB');

async function refresh({ peek = false } = {}) {
  state.data = await api('/api/state', { peek });
  render();
  await renderIsolation();
}

function render() {
  const d = state.data;
  $('runtime-badge').textContent = d.runtimeLabel;
  $('gateway-badge').textContent = d.gatewayLabel + (d.modelLive ? ' · live model' : ' · built-in planner');
  const asleep = d.sprite.status === 'asleep';
  $('sprite-status').classList.toggle('asleep', asleep);
  $('sprite-status-text').textContent = asleep ? 'Asleep' : 'Awake';
  $('sleep').hidden = !asleep;

  $('free-hint').textContent = d.freePlanner === 'model'
    ? 'A live model plans this request through the connector.'
    : 'No live model is connected. Plain requests still work: move, rename, archive, delete or copy a file, create a file with text, append to a file, or replace text in a file. Join steps with “then”.';
  renderTree(d.workspace.children || []);
  renderCheckpoints(d.checkpoints || []);
  renderEvents(d.events || []);
  renderExternal(d.pendingExternalActions || []);

  // Keep current rehearsal in sync with server state.
  if (state.current) {
    const fresh = (d.rehearsals || []).find((r) => r.id === state.current.id);
    if (fresh) state.current = fresh; else state.current = null;
  }
  if (!state.current) {
    const open = (d.rehearsals || []).find((r) => r.status === 'verified' || r.status === 'failed');
    if (open) state.current = open;
  }
  renderResult();
  renderHistory(d.rehearsals || []);
}

function renderTree(nodes) {
  let count = 0;
  const walk = (list) => {
    let html = '<ul>';
    for (const n of list) {
      if (n.type === 'directory') {
        html += '<li><div class="dir">' + esc(n.path.split('/').pop()) + '/</div>' + walk(n.children || []) + '</li>';
      } else {
        count++;
        html += '<li><button class="file" data-path="' + esc(n.path) + '"><span>' + esc(n.path.split('/').pop()) + '</span><span class="size">' + fmtSize(n.size || 0) + '</span></button></li>';
      }
    }
    return html + '</ul>';
  };
  $('tree').innerHTML = count || nodes.length ? walk(nodes) : '<p class="empty">The desk is empty.</p>';
  $('desk-count').textContent = count + (count === 1 ? ' file' : ' files');
  $('tree').querySelectorAll('button.file').forEach((b) => b.addEventListener('click', () => preview(b.dataset.path, b)));
}

async function preview(p, btn) {
  try {
    const f = await api('/api/file?path=' + encodeURIComponent(p));
    $('preview').hidden = false;
    $('preview-path').textContent = p;
    $('preview-body').textContent = f.content;
    state.previewPath = p;
    state.previewContent = f.content;
    document.querySelectorAll('.tree button.file').forEach((b) => b.classList.remove('active'));
    btn?.classList.add('active');
  } catch (e) { toast(e.message, true); }
}

function renderCheckpoints(cps) {
  $('cp-count').textContent = cps.length ? String(cps.length) : '';
  if (!cps.length) { $('checkpoints').innerHTML = '<li class="empty">No checkpoints yet. One is taken before every rehearsal.</li>'; return; }
  const shown = state.showAllCps ? cps.slice(0, 30) : cps.slice(0, 5);
  $('checkpoints').innerHTML = shown.map((c) =>
    '<li><div><div class="cp-comment">' + esc(c.comment || c.id) + (c.spriteCheckpointId ? ' <span class="cp-sprite">Sprite ' + esc(c.spriteCheckpointId) + '</span>' : '') + '</div><div class="cp-meta">' + esc(c.id) + ' · ' + time(c.ts) + '</div></div>' +
    '<button data-cp="' + esc(c.id) + '">Restore</button></li>').join('') +
    (cps.length > 5 ? '<li class="more"><button class="link" id="cp-more">' + (state.showAllCps ? 'Show fewer' : 'Show ' + (Math.min(cps.length, 30) - 5) + ' older') + '</button></li>' : '');
  const cpMore = $('cp-more');
  if (cpMore) cpMore.addEventListener('click', () => { state.showAllCps = !state.showAllCps; renderCheckpoints(state.data.checkpoints || []); });
  $('checkpoints').querySelectorAll('button[data-cp]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm('Restore the real desk to this checkpoint? Changes made after it will be lost.')) return;
    try { await api('/api/checkpoints/' + encodeURIComponent(b.dataset.cp) + '/restore', { method: 'POST' }); toast('Real desk restored.'); $('preview').hidden = true; await refresh(); }
    catch (e) { toast(e.message, true); }
  }));
}

const EVENT_LABELS = {
  'checkpoint.create': 'Checkpoint taken',
  'checkpoint.restore': 'Checkpoint restored',
  'fork.create': 'Understudy fork created',
  'fork.delete': 'Understudy fork removed',
  'rehearsal.create': 'Rehearsal finished',
  'rehearsal.promote': 'Rehearsal promoted to the real desk',
  'rehearsal.discard': 'Understudy discarded',
  'sprite.sleep': 'Sprite went to sleep',
  'sprite.wake': 'Sprite woke up',
  'demo.reset': 'Demo reset',
  'external.held': 'External action held',
  'external.awaiting_confirmation': 'External action awaits confirmation',
  'external.confirmed': 'External action confirmed (recorded)',
  'runtime.write': 'File written on real desk',
  'runtime.delete': 'File removed from real desk',
  'runtime.move': 'File moved on real desk',
  'desk.import': 'Files added to the desk',
  'desk.rename': 'File renamed on the desk',
  'desk.delete': 'File deleted from the desk',
};
function renderEvents(events) {
  const all = events.filter((e) => !['runtime.ensure', 'runtime.write', 'runtime.delete', 'runtime.move'].includes(e.type)).slice(-40).reverse();
  const list = state.showAllEvents ? all : all.slice(0, 8);
  if (!list.length) { $('events').innerHTML = '<li class="d">Nothing yet.</li>'; return; }
  $('events').innerHTML = list.map((e) => {
    const d = e.detail || {};
    const bits = [];
    if (d.comment) bits.push(d.comment);
    if (d.task) bits.push(d.task);
    if (d.path && !d.comment) bits.push(d.path);
    if (d.paths) bits.push(d.paths.join(', '));
    if (d.from && d.to) bits.push(d.from + ' → ' + d.to);
    if (d.reason) bits.push('reason: ' + d.reason);
    if (typeof d.changes === 'number') bits.push(d.changes + ' change' + (d.changes === 1 ? '' : 's'));
    if (d.summary) bits.push(d.summary);
    const accent = /promote|sleep|wake|restore/.test(e.type);
    return '<li class="' + (accent ? 'accent' : '') + '">' + esc(EVENT_LABELS[e.type] || e.type) +
      (bits.length ? '<span class="d"> · ' + esc(bits.join(' · ')) + '</span>' : '') +
      '<span class="t">' + time(e.ts) + '</span></li>';
  }).join('') + (all.length > 8 ? '<li class="more"><button class="link" id="events-more">' + (state.showAllEvents ? 'Show fewer' : 'Show ' + (all.length - 8) + ' earlier') + '</button></li>' : '');
  const more = $('events-more');
  if (more) more.addEventListener('click', () => { state.showAllEvents = !state.showAllEvents; renderEvents(state.data.events || []); });
}

function renderExternal(actions) {
  const live = actions.filter((a) => a.status !== 'cancelled');
  $('external-panel').hidden = !live.length;
  $('external').innerHTML = live.map((a) => {
    const label = { held: 'Held until promote', awaiting_confirmation: 'Promoted · needs your confirmation', recorded: 'Confirmed · recorded only' }[a.status] || a.status;
    return '<li><div>' + esc(a.summary) + '</div><div class="muted"><code>' + esc(a.method + ' ' + a.provider + a.path) + '</code></div>' +
      '<div class="st">' + esc(label) + '</div>' +
      (a.status === 'awaiting_confirmation' ? '<button class="btn" data-ext="' + esc(a.id) + '" style="margin-top:6px">Confirm external action</button>' : '') + '</li>';
  }).join('');
  $('external').querySelectorAll('button[data-ext]').forEach((b) => b.addEventListener('click', async () => {
    try { await api('/api/external/' + encodeURIComponent(b.dataset.ext) + '/confirm', { method: 'POST' }); toast('External action confirmed and recorded.'); await refresh(); }
    catch (e) { toast(e.message, true); }
  }));
}

async function renderIsolation() {
  try {
    const iso = await api('/api/isolation', { peek: true });
    const calls = iso.gatewayCalls || [];
    $('isolation').innerHTML =
      '<div class="iso-row"><span>Gateway credential on Sprite</span><span class="' + (iso.credentialFound ? 'iso-bad' : 'iso-ok') + '">' + (iso.credentialFound ? 'FOUND' : 'none found') + '</span></div>' +
      '<div class="iso-row"><span>Key-like names in files</span><span class="' + (iso.keyLikeFound ? 'iso-bad' : 'iso-ok') + '">' + (iso.keyLikeFound ? 'FOUND' : 'none found') + '</span></div>' +
      '<div class="iso-row"><span>Files scanned</span><span>' + iso.filesScanned + '</span></div>' +
      '<div class="iso-note">' + esc(iso.note) + '</div>';
    const sb = iso.sandbox || state.data?.sandbox;
    if (sb && $('sandbox-info')) {
      $('sandbox-info').innerHTML =
        '<div class="iso-row"><span>Namespaces</span><span class="' + (sb.available ? 'iso-ok' : 'iso-bad') + '">' + (sb.available ? esc(sb.namespaces.join(', ')) : 'unavailable') + '</span></div>' +
        '<div class="iso-row"><span>Network &amp; gateway</span><span class="' + (sb.networkDisabled ? 'iso-ok' : 'iso-bad') + '">' + (sb.networkDisabled ? 'disabled' : 'enabled') + '</span></div>' +
        '<div class="iso-row"><span>Capabilities</span><span class="' + (sb.capabilitiesDropped ? 'iso-ok' : 'iso-bad') + '">' + (sb.capabilitiesDropped ? 'dropped (0 caps)' : 'inherited') + '</span></div>' +
        '<div class="iso-row"><span>Real desk mounted</span><span class="iso-ok">no (copy only)</span></div>' +
        '<div class="iso-note">Code tests run inside a chrooted Linux namespace with a read-only OS and no access to the real desk or Sprite connectors.</div>';
    }
    $('calls').innerHTML = calls.length ? calls.slice(-12).reverse().map((c) =>
      '<li><span class="meth">' + esc(c.method) + '</span><span>' + esc(c.provider + ' ' + c.path) + '</span><span class="st ' + (c.status >= 200 && c.status < 300 ? 'ok' : 'bad') + '">' + esc(c.status) + '</span></li>').join('')
      : '<li class="muted">No calls yet.</li>';
  } catch (e) { $('isolation').innerHTML = '<span class="muted">Isolation report unavailable.</span>'; }
}

// Line diff (LCS) for modified files.
function lineDiff(a, b) {
  const A = String(a ?? '').replace(/\n$/, '').split('\n');
  const B = String(b ?? '').replace(/\n$/, '').split('\n');
  const n = A.length, m = B.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { out.push({ k: 'ctx', t: A[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ k: 'del', t: A[i] }); i++; }
    else { out.push({ k: 'add', t: B[j] }); j++; }
  }
  while (i < n) out.push({ k: 'del', t: A[i++] });
  while (j < m) out.push({ k: 'add', t: B[j++] });
  return out;
}
const DIFF_PREVIEW_LINES = 22;
function linesBlock(lines) {
  return lines.map((l) => '<div class="ln ' + l.k + '"><span class="g">' + (l.k === 'add' ? '+' : l.k === 'del' ? '−' : ' ') + '</span><span>' + esc(l.t) + '</span></div>').join('');
}
function linesHtml(lines) {
  if (lines.length <= DIFF_PREVIEW_LINES + 4) return '<div class="lines">' + linesBlock(lines) + '</div>';
  return '<div class="lines">' + linesBlock(lines.slice(0, DIFF_PREVIEW_LINES)) + '</div>' +
    '<details class="more-lines"><summary>Show ' + (lines.length - DIFF_PREVIEW_LINES) + ' more lines</summary><div class="lines">' + linesBlock(lines.slice(DIFF_PREVIEW_LINES)) + '</div></details>';
}
function whole(text, k) { return String(text ?? '').replace(/\n$/, '').split('\n').map((t) => ({ k, t })); }

function shortDetail(detail) {
  const t = String(detail);
  if (!/^[\[{]/.test(t.trim())) return t.length > 160 ? t.slice(0, 157) + '…' : t;
  try {
    const v = JSON.parse(t);
    if (Array.isArray(v)) {
      const parts = v.map((x) => {
        const name = x.file || x.op || x.path || '';
        return name + (x.pass === false ? ' (failed' + (x.detail ? ': ' + x.detail : '') + ')' : '');
      });
      const txt = parts.join(', ');
      return txt.length > 200 ? txt.slice(0, 197) + '…' : txt;
    }
  } catch {}
  return t.length > 160 ? t.slice(0, 157) + '…' : t;
}

function renderResult() {
  const r = state.current;
  const box = $('result');
  if (!r) { box.hidden = true; setSteps(0); return; }
  box.hidden = false;
  $('result-status').textContent = r.status;
  $('result-status').className = 'pill ' + r.status;
  $('result-title').textContent = TASK_TITLES[r.task] || r.task;
  $('result-ids').innerHTML = 'checkpoint ' + esc(r.checkpointId) + '<br>understudy ' + esc(r.forkId);
  $('result-message').hidden = !r.message;
  $('result-message').textContent = r.message || '';

  const diff = r.diff || [];
  const counts = { added: 0, modified: 0, moved: 0, removed: 0 };
  diff.forEach((d) => counts[d.type]++);
  $('diff-summary').innerHTML = diff.length
    ? Object.entries(counts).filter(([, v]) => v).map(([k, v]) => '<span><b>' + v + '</b> ' + k + '</span>').join('')
    : '<span>No file changes.</span>';
  $('diff').innerHTML = diff.length ? diff.map((d) => {
    let body = '';
    if (d.type === 'modified') body = linesHtml(lineDiff(d.before, d.after));
    else if (d.type === 'added') body = linesHtml(whole(d.after, 'add'));
    else if (d.type === 'removed') body = linesHtml(whole(d.before, 'del'));
    else if (d.type === 'moved') body = linesHtml(whole(d.after, 'ctx'));
    const name = d.type === 'moved' ? esc(d.fromPath) + ' → ' + esc(d.path) : esc(d.path);
    return '<div class="file-diff"><div class="file-diff-head"><span class="tag ' + d.type + '">' + d.type + '</span><span>' + name + '</span></div>' + body + '</div>';
  }).join('') : '<div class="empty" style="padding:12px">The understudy made no changes.</div>';

  renderReference(r);
  renderSandboxRun(r);

  const v = r.verification || [];
  $('verification').innerHTML = v.length ? v.map((c) =>
    '<li class="' + (c.pass ? 'pass' : 'fail') + '"><span class="m">' + (c.pass ? '✓' : '✕') + '</span><span>' + esc(c.check) + '</span>' + (c.detail ? '<span class="d">' + esc(shortDetail(c.detail)) + '</span>' : '') + '</li>').join('')
    : '<li class="muted">No checks recorded.</li>';

  const open = r.status === 'verified' || r.status === 'failed';
  $('decide').hidden = false;
  $('promote').hidden = r.status !== 'verified';
  $('discard').hidden = !open;
  const canFix = r.status === 'failed' && r.sandboxRun && !r.sandboxRun.ok;
  $('ask-fix').hidden = !canFix;
  $('ask-fix').textContent = state.data?.modelLive ? 'Ask AI to fix' : 'Rehearse clean fix';
  if (r.status === 'verified') $('decide-note').textContent = 'The real desk is untouched. Promote to apply these changes, or discard the understudy.';
  else if (r.status === 'failed') $('decide-note').textContent = 'Promotion blocked — sandbox tests failed. The real desk is untouched.';
  else if (r.status === 'promoted') $('decide-note').textContent = 'Promoted. A checkpoint was taken just before, so you can restore if needed.';
  else if (r.status === 'discarded') $('decide-note').textContent = 'Discarded. The understudy is gone and the real desk never changed.';
  setSteps(open ? 5 : 6);
}

function setSteps(upto) {
  document.querySelectorAll('#steps li').forEach((li) => {
    const s = Number(li.dataset.step);
    li.classList.toggle('done', s < upto);
    li.classList.toggle('current', s === upto);
  });
}

function renderHistory(list) {
  const past = list.filter((r) => !state.current || r.id !== state.current.id).slice(0, 8);
  $('history-wrap').hidden = !past.length;
  $('history').innerHTML = past.map((r) =>
    '<li><span class="pill ' + r.status + '">' + esc(r.status) + '</span><span>' + esc(TASK_TITLES[r.task] || r.task) + '</span><span class="muted">' + time(r.createdAt) + '</span>' +
    '<button class="link" data-view="' + esc(r.id) + '">view</button></li>').join('');
  $('history').querySelectorAll('button[data-view]').forEach((b) => b.addEventListener('click', () => {
    state.current = (state.data.rehearsals || []).find((r) => r.id === b.dataset.view) || null;
    renderResult(); renderHistory(state.data.rehearsals || []);
    $('result').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }));
}

async function rehearse(task, instruction) {
  document.querySelectorAll('.task').forEach((b) => (b.disabled = true));
  setSteps(3);
  try {
    const body = { task, instruction };
    if ($('with-external').checked) body.external = { provider: 'github', method: 'POST', path: '/repos/OWNER/REPO/issues', summary: 'Open a GitHub issue summarising this change' };
    const res = await api('/api/rehearse', { method: 'POST', body });
    state.current = res.rehearsal;
    await refresh();
    $('result').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (e) { toast(e.message, true); }
  finally { document.querySelectorAll('.task').forEach((b) => (b.disabled = false)); }
}

document.querySelectorAll('.task').forEach((b) => b.addEventListener('click', () => rehearse(b.dataset.task)));
$('free-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const v = $('instruction').value.trim();
  if (!v) return;
  rehearse('free', v);
});
$('promote').addEventListener('click', async () => {
  if (!state.current) return;
  try { await api('/api/rehearsals/' + state.current.id + '/promote', { method: 'POST' }); toast('Promoted to the real desk.'); $('preview').hidden = true; await refresh(); }
  catch (e) { toast(e.message, true); await refresh(); }
});
$('ask-fix').addEventListener('click', async () => {
  const prev = state.current;
  if (!prev) return;
  try { await api('/api/rehearsals/' + prev.id + '/discard', { method: 'POST' }); } catch {}
  if (state.data?.modelLive) {
    const failSummary = prev.sandboxRun?.summary || 'tests failed';
    const fixPrompt = 'Fix project/expenses.mjs so splitSummary accepts an optional 3rd parameter { serviceFeePct = 0 } = {} (defaulting to 0 so existing tests pass) and applies serviceFeePct to total.';
    $('instruction').value = fixPrompt;
    await rehearse('free', fixPrompt);
  } else {
    await rehearse('code-fix');
  }
});
$('discard').addEventListener('click', async () => {
  if (!state.current) return;
  try { await api('/api/rehearsals/' + state.current.id + '/discard', { method: 'POST' }); toast('Understudy discarded. Real desk unchanged.'); await refresh(); }
  catch (e) { toast(e.message, true); }
});
$('preview-close').addEventListener('click', () => { $('preview').hidden = true; });
$('reset').addEventListener('click', async () => {
  if (!confirm('Reset the demo? This clears the desk, checkpoints and rehearsals.')) return;
  state.current = null;
  await api('/api/reset', { method: 'POST' });
  await refresh();
});
$('sprite-status').addEventListener('click', async () => {
  if (state.data?.sprite.status === 'asleep') return;
  await api('/api/sleep', { method: 'POST' });
  await refresh({ peek: true });
});
$('wake').addEventListener('click', async () => { await api('/api/wake', { method: 'POST' }); await refresh(); });


function renderSandboxRun(r) {
  const box = $('sandbox-box');
  const sb = r.sandboxRun;
  if (!sb) { box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  const statusCls = sb.ok ? 'pass' : 'fail';
  const badge = sb.ok ? 'SANDBOX PASSED' : 'SANDBOX FAILED · PROMOTION BLOCKED';
  const out = [sb.stdout, sb.stderr].filter(Boolean).join('\n').trim();
  const isoLabel = sb.isolation?.available
    ? 'Linux namespaces · no network · read-only OS · real desk unmounted'
    : 'sandbox unavailable';
  box.innerHTML =
    '<div class="sandbox-head">' +
      '<span class="sandbox-badge ' + statusCls + '">' + badge + '</span>' +
      '<span class="sandbox-meta">' + esc(sb.summary) + ' · ' + esc(sb.durationMs) + ' ms</span>' +
    '</div>' +
    '<div class="sandbox-sub">' + esc(isoLabel) + '</div>' +
    '<pre class="sandbox-out">' + esc(out || '(no output)') + '</pre>';
}

function renderReference(r) {
  const box = $('reference');
  const ref = r.reference;
  const bits = [];
  if (r.source) bits.push('<div class="ref-line"><span class="ref-k">Imported from</span><span><b>' + esc(r.source.repo) + '</b> @ ' + esc(r.source.ref) + (r.source.private ? ' · private' : ' · public') + ' → <code>' + esc(r.source.dest) + '/</code></span></div>');
  if (r.task === 'free') bits.push('<div class="ref-line"><span class="ref-k">Planned by</span><span>' + (r.planner === 'model' ? 'live model through the connector' : 'built-in request planner (no live model connected)') + '</span></div>');
  if (ref) {
    if (ref.account) {
      bits.push('<div class="ref-line"><span class="ref-k">GitHub connector</span><span>acting as <b>' + esc(ref.account.login) + '</b> · read-only · via ' + esc(ref.via) + '</span></div>');
      if (ref.repos && ref.repos.length) {
        bits.push('<div class="ref-repos"><span class="ref-k">Recently updated</span><ul>' + ref.repos.map((x) =>
          '<li><span class="repo">' + esc(x.fullName) + '</span>' + (x.private ? '<span class="vis">private</span>' : '') + '<span class="muted">' + esc(x.updatedAt ? new Date(x.updatedAt).toLocaleDateString([], { day: 'numeric', month: 'short' }) : '') + '</span></li>').join('') + '</ul></div>');
      }
    } else if (ref.error) {
      bits.push('<div class="ref-line"><span class="ref-k">GitHub connector</span><span class="muted">' + esc(ref.error) + '</span></div>');
    }
    if (ref.project) bits.push('<div class="ref-line"><span class="ref-k">Reference</span><span>' + esc(ref.project.fullName) + (typeof ref.project.stars === 'number' ? ' · ' + ref.project.stars + ' stars' : '') + '</span></div>');
  }
  box.hidden = !bits.length;
  box.innerHTML = bits.length ? '<h4 class="sub-h">Read during the rehearsal</h4>' + bits.join('') : '';
}

// ---- bringing your own files ----
const statusTimers = {};
function setStatus(id, msg, err = false) {
  const el = $(id);
  el.textContent = msg || '';
  el.classList.toggle('err', !!err);
  clearTimeout(statusTimers[id]);
  if (msg) statusTimers[id] = setTimeout(() => { el.textContent = ''; }, err ? 9000 : 6000);
}
function setBringStatus(msg, err = false) { setStatus('bring-status', msg, err); }
function folderPrefix() {
  const f = $('import-folder').value.trim().replace(/^\/+|\/+$/g, '');
  return f ? f + '/' : '';
}
async function importFiles(files) {
  if (!files.length) return;
  setBringStatus('Reading ' + files.length + ' file' + (files.length === 1 ? '' : 's') + '…');
  try {
    const payload = [];
    for (const f of files) {
      if (f.size > 256 * 1024) throw new Error(f.name + ' is larger than 256 KB.');
      const content = await f.text();
      if (content.includes('\0')) throw new Error(f.name + ' looks like a binary file. Only text files can be added.');
      payload.push({ path: folderPrefix() + f.name, content });
    }
    const res = await api('/api/files/import', { method: 'POST', body: { files: payload, overwrite: $('import-overwrite').checked } });
    setBringStatus('Added ' + res.imported.map((x) => x.path).join(', ') + '. A checkpoint was taken first.');
    await refresh();
  } catch (e) { setBringStatus(e.message, true); }
}
$('file-input').addEventListener('change', async (e) => { await importFiles([...e.target.files]); e.target.value = ''; });
const drop = $('drop');
['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', (e) => importFiles([...(e.dataTransfer?.files || [])]));
$('paste-add').addEventListener('click', async () => {
  const p = $('paste-path').value.trim();
  if (!p) { setBringStatus('Give the pasted file a name.', true); return; }
  try {
    const res = await api('/api/files/import', { method: 'POST', body: { path: folderPrefix() + p, content: $('paste-content').value, overwrite: $('import-overwrite').checked } });
    setBringStatus('Added ' + res.imported[0].path + '. A checkpoint was taken first.');
    $('paste-path').value = ''; $('paste-content').value = '';
    await refresh();
  } catch (e) { setBringStatus(e.message, true); }
});

$('preview-download').addEventListener('click', () => {
  if (!state.previewPath) return;
  const blob = new Blob([state.previewContent], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = state.previewPath.split('/').pop();
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});
$('preview-rename').addEventListener('click', async () => {
  if (!state.previewPath) return;
  const to = prompt('Rename or move ' + state.previewPath + ' to:', state.previewPath);
  if (!to || to.trim() === state.previewPath) return;
  try {
    await api('/api/files/rename', { method: 'POST', body: { from: state.previewPath, to: to.trim() } });
    toast('Renamed to ' + to.trim() + '.');
    $('preview').hidden = true;
    await refresh();
  } catch (e) { toast(e.message, true); }
});
$('preview-delete').addEventListener('click', async () => {
  if (!state.previewPath) return;
  if (!confirm('Delete ' + state.previewPath + ' from the real desk? A checkpoint is taken first, so you can restore it.')) return;
  try {
    await api('/api/files/delete', { method: 'POST', body: { path: state.previewPath } });
    toast('Deleted ' + state.previewPath + '.');
    $('preview').hidden = true;
    await refresh();
  } catch (e) { toast(e.message, true); }
});


// ---- import from GitHub (read-only through the connector) ----
const ghState = { repo: null, ref: null, files: [], selected: new Set() };
function ghPriv() { return $('gh-private').checked ? '&include_private=1' : ''; }
function setGhStatus(msg, err = false) { setStatus('gh-status', msg, err); }

async function ghLoadRepos(q = '') {
  setGhStatus(q ? 'Searching…' : 'Loading your public repositories…');
  $('gh-files').hidden = true;
  try {
    const r = await api('/api/github/repos?q=' + encodeURIComponent(q) + ghPriv());
    const repos = r.repos || [];
    $('gh-repos').hidden = false;
    $('gh-repos').innerHTML = repos.length ? repos.map((x) =>
      '<li><button class="gh-repo" data-repo="' + esc(x.fullName) + '"><span class="repo">' + esc(x.fullName) + '</span>' + (x.private ? '<span class="vis">private</span>' : '') +
      (x.description ? '<span class="desc">' + esc(x.description) + '</span>' : '') + '</button></li>').join('')
      : '<li class="muted">No repositories found.</li>';
    $('gh-repos').querySelectorAll('button.gh-repo').forEach((b) => b.addEventListener('click', () => ghOpenRepo(b.dataset.repo)));
    setGhStatus(repos.length ? '' : 'Nothing matched.');
  } catch (e) {
    $('gh-repos').innerHTML = '<li class="muted">Could not load repositories.</li>';
    setGhStatus(e.message, true);
  }
}

async function ghOpenRepo(repo) {
  setGhStatus('Reading files in ' + repo + '…');
  try {
    const r = await api('/api/github/tree?repo=' + encodeURIComponent(repo) + ghPriv());
    ghState.repo = r.repo.fullName; ghState.ref = r.ref; ghState.files = r.files || []; ghState.selected = new Set();
    $('gh-repos').hidden = true;
    $('gh-files').hidden = false;
    $('gh-repo-name').innerHTML = '<span class="repo">' + esc(ghState.repo) + '</span> <span class="muted">@ ' + esc(r.ref) + (r.repo.private ? ' · private' : '') + '</span>';
    $('gh-dest').placeholder = 'github/' + ghState.repo.split('/')[1];
    $('gh-filter').value = '';
    ghRenderFiles();
    setGhStatus(r.truncated ? 'This repository is large; GitHub returned only part of the file list.' : '');
  } catch (e) { setGhStatus(e.message, true); }
}

function ghRenderFiles() {
  const f = $('gh-filter').value.trim().toLowerCase();
  const list = ghState.files.filter((x) => !f || x.path.toLowerCase().includes(f)).slice(0, 300);
  $('gh-tree').innerHTML = list.length ? list.map((x) =>
    '<li class="' + (x.importable ? '' : 'off') + '"><label><input type="checkbox" data-path="' + esc(x.path) + '"' + (x.importable ? '' : ' disabled') + (ghState.selected.has(x.path) ? ' checked' : '') + '> <span class="p">' + esc(x.path) + '</span></label><span class="size">' + (x.importable ? fmtSize(x.size) : (x.path.split('/').some((seg) => seg.startsWith('.')) ? 'hidden' : (x.text ? 'too large' : 'not text'))) + '</span></li>').join('')
    : '<li class="muted">No files match.</li>';
  $('gh-tree').querySelectorAll('input[data-path]').forEach((c) => c.addEventListener('change', () => {
    if (c.checked) ghState.selected.add(c.dataset.path); else ghState.selected.delete(c.dataset.path);
    $('gh-selected').textContent = ghState.selected.size + ' selected';
  }));
  $('gh-selected').textContent = ghState.selected.size + ' selected';
}

$('gh').addEventListener('toggle', () => { if ($('gh').open && !ghState.repo && $('gh-repos').dataset.loaded !== '1') { $('gh-repos').dataset.loaded = '1'; ghLoadRepos(); } });
$('gh-search').addEventListener('submit', (e) => { e.preventDefault(); ghState.repo = null; ghLoadRepos($('gh-query').value.trim()); });
$('gh-private').addEventListener('change', () => { ghState.repo = null; ghLoadRepos($('gh-query').value.trim()); });
$('gh-back').addEventListener('click', () => { ghState.repo = null; $('gh-files').hidden = true; $('gh-repos').hidden = false; });
$('gh-filter').addEventListener('input', ghRenderFiles);
$('gh-import').addEventListener('click', async () => {
  if (!ghState.selected.size) { setGhStatus('Select at least one file.', true); return; }
  $('gh-import').disabled = true;
  setGhStatus('Rehearsing import…');
  try {
    const body = { task: 'github-import', repo: ghState.repo, ref: ghState.ref, paths: [...ghState.selected], includePrivate: $('gh-private').checked };
    const dest = $('gh-dest').value.trim();
    if (dest) body.dest = dest;
    const res = await api('/api/rehearse', { method: 'POST', body });
    state.current = res.rehearsal;
    setGhStatus(res.rehearsal.status === 'verified' ? 'Import rehearsed. Review the diff, then promote or discard.' : (res.rehearsal.message || 'Import failed.'), res.rehearsal.status !== 'verified');
    await refresh();
    $('result').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (e) { setGhStatus(e.message, true); }
  finally { $('gh-import').disabled = false; }
});

refresh().catch((e) => toast(e.message, true));
setInterval(() => { refresh({ peek: true }).catch(() => {}); }, 5000);
