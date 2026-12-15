// News Feed is shared by applications. No Meta token is returned to consumers.
// The hub redraws every tower when the window regains focus. Typed boxes survive through their id + data-draft;
// the open sections, a reader key shown once and the last message are kept here.
const ui = { open: new Set(), reveal: null, note: null };
const TOKEN_TYPES = { PAGE: 'Page token', SYSTEM_USER: 'System user token', USER: 'User token', APP: 'App token' };
// Meta code 190 subcodes (numbers only reach the admin; never Meta's message).
const REJECTED = { 463: 'Meta says the token expired.', 460: 'Meta says the Facebook password was changed, which cancelled the token.',
  467: 'Meta says the person logged out or the session is no longer valid.', 458: 'Meta says the app was removed from the account that made the token.' };
const when = (s) => new Date(s).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }).replace(',', '');

/** The saved token's type and expiry, from Meta's check when it was saved. → { text, warn, expired } or null. */
export function newsTokenLine(meta, now = Date.now()) {
  if (!meta?.set) return null;
  if (!meta.readable) return { text: 'The saved Meta token cannot be opened with this server’s key. Save the Meta connection again.', warn: true };
  const f = meta.fields || {}, label = TOKEN_TYPES[f.tokenType] || 'Token';
  if (!f.tokenType) return { text: 'Token not checked yet. Paste it again and save to check its type and expiry.', warn: true };
  if (f.tokenExpiresAt === 'never') return { text: `${label} · never expires`, warn: false };
  const left = new Date(f.tokenExpiresAt) - now;
  if (!Number.isFinite(left)) return { text: `${label} · expiry unknown`, warn: true };
  return { text: `${label} · ${left > 0 ? 'expires' : 'expired'} ${when(f.tokenExpiresAt)}`, warn: left < 7 * 86400000, expired: left <= 0 };
}
/** A source's last error in words. */
export function newsErrorText(s) {
  const detail = s.last_error_detail;
  if (s.last_error === 'token_expired') return detail?.code === 190 && REJECTED[detail.subcode] ? REJECTED[detail.subcode] : 'Meta rejected the token.';
  return ({ permission_required: 'Meta refused access to this Page: it needs Page Public Content Access approval, or the Page must give this business access.', rate_limited: 'Meta asked us to slow down; retrying later.',
    setup_required: 'No Meta token is saved.', meta_unreadable: 'The collector cannot open the saved Meta token with its key.' })[s.last_error] || s.last_error;
}

export function newsFeedPill(n) {
  if (!n?.meta.set) return { pill: 'off', text: 'Needs setup' };
  const on = n.sources.filter(s => s.enabled);
  if (on.some(s => s.status === 'needs_reauth') || newsTokenLine(n.meta)?.expired) return { pill: 'warn', text: 'Needs new token' };
  if (!n.meta.readable || on.some(s => s.status === 'meta_unreadable')) return { pill: 'warn', text: 'Token cannot be opened' };
  if (on.some(s => s.status === 'needs_access')) return { pill: 'warn', text: 'Page access refused' };
  const working = on.filter(s => s.status === 'working' && Date.now() - new Date(s.last_success_at) < Math.max(s.interval_minutes * 3, 30) * 60000).length;
  return working ? { pill: 'live', text: `${working} sources working` } : { pill: 'saved', text: 'Access unverified' };
}

export function newsFeedCard(n, h, onUpdate) {
  const root = h('section', { class: 'cx-card cx-news-feed' });
  const message = h('p', { class: ui.note?.ok ? 'cx-fine' : 'cx-err', role: 'status', hidden: !ui.note, text: ui.note?.text });
  const reveal = h('div', { hidden: !ui.reveal });
  const field = (label, input) => h('label', { class: 'cx-field' }, h('span', { class: 'label', text: label }), input);
  const input = (id, value = '', type = 'text') => h('input', { id: 'nf-' + id, type, value, autocomplete: 'off', 'data-draft': 'news-feed' });
  const button = (text, action) => h('button', { type: 'button', class: 'btn cx-test-btn', text, on: { click: action } });
  const section = (key, open, title, ...content) => h('details', { open: ui.open.has(key) || open,
    on: { toggle: (e) => { if (e.currentTarget.open) ui.open.add(key); else ui.open.delete(key); } } }, h('summary', { text: title }), ...content);
  // done(data) → the note shown after a successful change; cleared: boxes emptied before the redraw keeps drafts.
  const request = async (method, path, body = {}, { done = null, cleared = [] } = {}) => {
    const buttons = [...root.querySelectorAll('button')]; buttons.forEach(b => { b.disabled = true; });
    message.hidden = true; ui.note = null;
    try {
      const response = await fetch('/30da/admin/api/connections/news-feed' + path, { method,
        headers: { 'Content-Type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body) });
      if (response.status === 401) { location.href = '/30da/admin'; return; }
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'News Feed request failed.');
      if (data.token) ui.reveal = { token: data.token, fresh: true };
      if (!data.view) return data;
      ui.note = done ? { ok: true, text: done(data) } : null;
      cleared.forEach(i => { i.value = ''; });
      onUpdate(data.view);
    } catch (e) {
      ui.note = { ok: false, text: e.message || 'Could not reach News Feed.' };
      message.className = 'cx-err'; message.textContent = ui.note.text; message.hidden = false;
    } finally { buttons.forEach(b => { b.disabled = false; }); }
  };
  if (ui.reveal) {
    const key = h('textarea', { readonly: true, 'aria-label': 'New application key', value: ui.reveal.token });
    reveal.replaceChildren(h('p', { text: 'Copy this key into the application server. It is shown once.' }), key,
      button('Done — hide key', () => { ui.reveal = null; onUpdate(n); }));
    if (ui.reveal.fresh) { ui.reveal.fresh = false; setTimeout(() => key.select()); }
  }

  const tokenLine = newsTokenLine(n.meta);
  const blocked = n.sources.find(s => s.enabled && s.status === 'needs_reauth');
  root.append(h('div', { class: 'cx-head' }, h('div', {}, h('h2', { text: 'News Feed' }),
    h('p', { text: 'Shared Facebook Pages read access for your applications.' }))),
  h('p', { class: 'cx-help', text: 'Collect relevant public Page posts through Meta’s official API. Topics: expos, startup funding, hackathons, government investment and events.' }),
  h('p', { class: 'cx-fine', text: `${n.count} collected posts · ${n.sources.length} sources · ${n.clients.filter(c => c.enabled).length} application keys enabled` }),
  h('div', {}, tokenLine ? h('p', { class: tokenLine.warn ? 'cx-err' : 'cx-fine', text: tokenLine.text }) : null,
    blocked ? h('p', { class: 'cx-err', text: `Collection is paused: ${newsErrorText(blocked)} Save a new token below to resume.` }) : null),
  message, reveal);

  const app = input('app-id', n.meta.fields?.appId || ''), version = input('version', n.meta.fields?.version || 'v27.0');
  const token = input('token', '', 'password'), secret = input('secret', '', 'password');
  const dropSecret = h('input', { id: 'nf-secret-remove', type: 'checkbox', 'data-draft': 'news-feed' });
  token.placeholder = n.meta.set && n.meta.readable ? `Saved token …${n.meta.masks?.accessToken || ''}; leave blank to keep` : 'Paste a system user or Page access token';
  secret.placeholder = n.meta.masks?.appSecret ? `Saved …${n.meta.masks.appSecret}; blank keeps it` : 'Optional; lets the Hub extend a user token';
  root.append(section('meta', !n.meta.set || Boolean(blocked), 'Meta connection',
    h('p', { class: 'cx-help', text: 'Best: a Business Manager system user token (expiry: Never) with the News Feed app and the Pages assigned. Short-lived Graph API Explorer tokens are refused. Saving checks the token with Meta; test a source below for Page access.' }),
    field('Meta App ID', app), field('Graph API version', version), field('Access token', token), field('App secret (optional)', secret),
    n.meta.masks?.appSecret ? field('Remove the saved app secret', dropSecret) : null,
    button('Save Meta connection', () => request('PUT', '/meta', { appId: app.value, version: version.value, accessToken: token.value,
      appSecret: dropSecret.checked ? null : secret.value }, { cleared: [token, secret],
      done: (data) => `Saved. ${data.replaced ? (data.extended ? 'The new token was checked and extended by Meta.' : 'The new token was checked with Meta.') : 'The token box was blank, so the saved token was kept.'}` })),
    h('a', { href: 'https://developers.facebook.com/documentation/development/features-reference/page-public-content-access', target: '_blank', rel: 'noopener', text: 'Page Public Content Access requirements' })));

  const picker = h('select', { 'aria-label': 'Choose a source' }, h('option', { value: '', text: 'New source…' }), n.sources.map(s => h('option', { value: s.id, text: s.name })));
  const sourceId = input('source-id'), name = input('source-name'), page = input('page-id'), interval = input('interval', '15', 'number');
  interval.min = '5'; interval.max = '1440';
  const enabled = h('input', { id: 'nf-enabled', type: 'checkbox', checked: true, 'data-draft': 'news-feed' });
  picker.addEventListener('change', () => {
    const s = n.sources.find(s => s.id === picker.value);
    sourceId.value = s?.id || ''; sourceId.readOnly = Boolean(s); name.value = s?.name || ''; page.value = s?.page_id || '';
    interval.value = s?.interval_minutes || 15; enabled.checked = s?.enabled ?? true;
  });
  const status = (s) => s.status === 'needs_reauth' ? 'needs new token' : s.status === 'needs_access' ? 'access refused (other Pages keep collecting)' : s.status || 'untested';
  const sourceList = h('div', {}, n.sources.map(s => h('p', { class: 'cx-fine' }, h('b', { text: s.name + ': ' }),
    `${status(s)}${s.enabled ? '' : ' · paused'}${s.last_error ? ' · ' + newsErrorText(s) : ''}${s.last_success_at ? ' · last success ' + new Date(s.last_success_at).toLocaleString() : ''}`,
    s.page_id && s.enabled ? button('Collect now', () => request('POST', `/sources/${s.id}/sync`, {}, { done: (data) => `${s.name}: ${data.read} read, ${data.changed} new or updated.` })) : null)));
  root.append(section('sources', false, 'Sources and collection',
    h('p', { class: 'cx-help', text: 'Add organisations and event organisers by verified numeric Facebook Page ID. Suggested names remain paused until their official Pages are confirmed.' }),
    button('Add suggested organisations', () => request('POST', '/seed')), picker,
    field('Source ID', sourceId), field('Organisation / Page name', name), field('Official Facebook Page ID', page), field('Check every (minutes)', interval),
    field('Enable collection', enabled), button('Save source', () => request('PUT', `/sources/${encodeURIComponent(sourceId.value)}`, {
      name: name.value, page_id: page.value, interval_minutes: Number(interval.value), enabled: enabled.checked }, { cleared: [sourceId, name, page], done: () => 'Source saved.' })),
    button('Collect due sources', () => request('POST', '/sync')), sourceList));

  const clientId = input('client-id'), clientName = input('client-name');
  root.append(section('clients', false, 'Applications using this feed',
    h('p', { class: 'cx-help', text: 'Create a separate read key for each app, such as calendar or event-posting. Creating a key for an existing ID replaces its previous key.' }),
    field('Application ID', clientId), field('Application name', clientName),
    button('Create application key', () => request('POST', `/clients/${encodeURIComponent(clientId.value)}`, { name: clientName.value, role: 'reader' }, { cleared: [clientId, clientName] })),
    n.clients.map(c => h('p', { class: 'cx-fine' }, h('b', { text: c.name + ': ' }),
      `${c.enabled ? 'key …' + c.last4 : 'revoked'} · ${c.calls || 0} calls${c.last_seen_at ? ' · last used ' + new Date(c.last_seen_at).toLocaleString() : ' · no recorded usage'}`,
      c.enabled ? button('Revoke', () => request('DELETE', `/clients/${c.id}`)) : null)),
    h('p', { class: 'cx-fine', text: 'Page API: GET ' + (n.pages_base || '/30da/hub/facebook-pages') + '/pages/{page-id} or /pages/{page-id}/posts. Read access only; no Facebook publishing endpoints.' }),
    h('p', { class: 'cx-fine', text: 'Collected feed: GET ' + n.base + '/items?after=0&limit=50 — server-side Bearer key required. Save next_after after processing; upsert by item id.' })));

  const preview = h('div');
  root.append(section('activity', false, 'Recent collection activity',
    n.logs.length ? n.logs.map(l => h('p', { class: 'cx-fine', text: `${new Date(l.at).toLocaleString()} · ${l.source_id} · ${l.ok ? l.read + ' read, ' + l.changed + ' new/updated' : l.error + (l.detail?.subcode != null ? ' (' + l.detail.subcode + ')' : '')}` })) : h('p', { text: 'No collection attempts recorded.' }),
    button('Preview collected items', async () => {
      const data = await request('GET', '/items?order=newest&limit=10');
      if (data) preview.replaceChildren(...(data.data.length ? data.data.map(i => h('article', {}, h('b', { text: i.source_name }),
        h('p', { text: i.text.slice(0, 500) }), h('a', { href: i.original_url, target: '_blank', rel: 'noopener', text: 'Original post' }))) : [h('p', { text: 'No matching items collected yet.' })]));
    }), preview));
  return root;
}
