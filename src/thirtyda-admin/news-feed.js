// News Feed is shared by applications. No Meta token is returned to consumers.
export function newsFeedPill(n) {
  const working = n?.sources.filter(s => s.enabled && s.status === 'working' && Date.now() - new Date(s.last_success_at) < Math.max(s.interval_minutes * 3, 30) * 60000).length;
  return !n?.meta.set ? { pill: 'off', text: 'Needs setup' } : working ? { pill: 'live', text: `${working} sources working` } : { pill: 'saved', text: 'Access unverified' };
}

export function newsFeedCard(n, h, onUpdate) {
  const root = h('section', { class: 'cx-card cx-news-feed' });
  const message = h('p', { class: 'cx-err', role: 'status', hidden: true });
  const reveal = h('div', { hidden: true });
  const field = (label, input) => h('label', { class: 'cx-field' }, h('span', { class: 'label', text: label }), input);
  const input = (value = '', type = 'text') => h('input', { type, value, autocomplete: 'off' });
  const button = (text, action) => h('button', { type: 'button', class: 'btn cx-test-btn', text, on: { click: action } });
  const request = async (method, path, body = {}) => {
    const buttons = [...root.querySelectorAll('button')]; buttons.forEach(b => { b.disabled = true; });
    message.hidden = true;
    try {
      const response = await fetch('/30da/admin/api/connections/news-feed' + path, { method,
        headers: { 'Content-Type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body) });
      if (response.status === 401) { location.href = '/30da/admin'; return; }
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'News Feed request failed.');
      if (data.token) {
        reveal.hidden = false;
        const key = h('textarea', { readonly: true, 'aria-label': 'New application key', value: data.token });
        reveal.replaceChildren(h('p', { text: 'Copy this key into the application server. It is shown once.' }), key,
          button('Done — hide key', () => { key.value = ''; reveal.replaceChildren(); reveal.hidden = true; onUpdate(data.view); }));
        key.select();
      } else if (data.view) onUpdate(data.view);
      else return data;
    } catch (e) { message.textContent = e.message || 'Could not reach News Feed.'; message.hidden = false; }
    finally { buttons.forEach(b => { b.disabled = false; }); }
  };

  root.append(h('div', { class: 'cx-head' }, h('div', {}, h('h2', { text: 'News Feed' }),
    h('p', { text: 'Shared Facebook Pages read access for your applications.' }))),
  h('p', { class: 'cx-help', text: 'Collect relevant public Page posts through Meta’s official API. Topics: expos, startup funding, hackathons, government investment and events.' }),
  h('p', { class: 'cx-fine', text: `${n.count} collected posts · ${n.sources.length} sources · ${n.clients.filter(c => c.enabled).length} application keys enabled` }),
  message, reveal);

  const app = input(n.meta.fields?.appId || ''), version = input(n.meta.fields?.version || 'v27.0');
  const token = input('', 'password'), secret = input('', 'password');
  token.placeholder = n.meta.set ? `Saved token …${n.meta.masks?.accessToken || ''}; leave blank to keep` : 'Paste an authorized Meta access token';
  secret.placeholder = 'Optional app secret; blank keeps saved value';
  root.append(h('details', { open: !n.meta.set }, h('summary', { text: 'Meta connection' }),
    h('p', { class: 'cx-help', text: 'Use the Meta app intended for shared News Feed. Saving a token does not prove approval for other organisations’ Pages; test a source below.' }),
    field('Meta App ID', app), field('Graph API version', version), field('Access token', token), field('App secret (optional)', secret),
    button('Save Meta connection', () => request('PUT', '/meta', { appId: app.value, version: version.value, accessToken: token.value, appSecret: secret.value })),
    h('a', { href: 'https://developers.facebook.com/documentation/development/features-reference/page-public-content-access', target: '_blank', rel: 'noopener', text: 'Page Public Content Access requirements' })));

  const picker = h('select', { 'aria-label': 'Choose a source' }, h('option', { value: '', text: 'New source…' }), n.sources.map(s => h('option', { value: s.id, text: s.name })));
  const sourceId = input(), name = input(), page = input(), interval = input('15', 'number');
  interval.min = '5'; interval.max = '1440';
  const enabled = h('input', { type: 'checkbox', checked: true });
  picker.addEventListener('change', () => {
    const s = n.sources.find(s => s.id === picker.value);
    sourceId.value = s?.id || ''; sourceId.readOnly = Boolean(s); name.value = s?.name || ''; page.value = s?.page_id || '';
    interval.value = s?.interval_minutes || 15; enabled.checked = s?.enabled ?? true;
  });
  const sourceList = h('div', {}, n.sources.map(s => h('p', { class: 'cx-fine' }, h('b', { text: s.name + ': ' }),
    `${s.status || 'untested'}${s.enabled ? '' : ' · paused'}${s.last_error ? ' · ' + s.last_error : ''}${s.last_success_at ? ' · checked ' + new Date(s.last_success_at).toLocaleString() : ''}`,
    s.page_id && s.enabled ? button('Collect now', () => request('POST', `/sources/${s.id}/sync`)) : null)));
  root.append(h('details', {}, h('summary', { text: 'Sources and collection' }),
    h('p', { class: 'cx-help', text: 'Add organisations and event organisers by verified numeric Facebook Page ID. Suggested names remain paused until their official Pages are confirmed.' }),
    button('Add suggested organisations', () => request('POST', '/seed')), picker,
    field('Source ID', sourceId), field('Organisation / Page name', name), field('Official Facebook Page ID', page), field('Check every (minutes)', interval),
    field('Enable collection', enabled), button('Save source', () => request('PUT', `/sources/${encodeURIComponent(sourceId.value)}`, {
      name: name.value, page_id: page.value, interval_minutes: Number(interval.value), enabled: enabled.checked })),
    button('Collect due sources', () => request('POST', '/sync')), sourceList));

  const clientId = input(), clientName = input();
  root.append(h('details', {}, h('summary', { text: 'Applications using this feed' }),
    h('p', { class: 'cx-help', text: 'Create a separate read key for each app, such as calendar or event-posting. Creating a key for an existing ID replaces its previous key.' }),
    field('Application ID', clientId), field('Application name', clientName),
    button('Create application key', () => request('POST', `/clients/${encodeURIComponent(clientId.value)}`, { name: clientName.value, role: 'reader' })),
    n.clients.map(c => h('p', { class: 'cx-fine' }, h('b', { text: c.name + ': ' }),
      `${c.enabled ? 'key …' + c.last4 : 'revoked'} · ${c.calls || 0} calls${c.last_seen_at ? ' · last used ' + new Date(c.last_seen_at).toLocaleString() : ' · no recorded usage'}`,
      c.enabled ? button('Revoke', () => request('DELETE', `/clients/${c.id}`)) : null)),
    h('p', { class: 'cx-fine', text: 'Page API: GET ' + (n.pages_base || '/30da/hub/facebook-pages') + '/pages/{page-id} or /pages/{page-id}/posts. Read access only; no Facebook publishing endpoints.' }),
    h('p', { class: 'cx-fine', text: 'Collected feed: GET ' + n.base + '/items?after=0&limit=50 — server-side Bearer key required. Save next_after after processing; upsert by item id.' })));

  const preview = h('div');
  root.append(h('details', {}, h('summary', { text: 'Recent collection activity' }),
    n.logs.length ? n.logs.map(l => h('p', { class: 'cx-fine', text: `${new Date(l.at).toLocaleString()} · ${l.source_id} · ${l.ok ? l.read + ' read, ' + l.changed + ' new/updated' : l.error}` })) : h('p', { text: 'No collection attempts recorded.' }),
    button('Preview collected items', async () => {
      const data = await request('GET', '/items?after=0&limit=10');
      if (data) preview.replaceChildren(...(data.data.length ? data.data.map(i => h('article', {}, h('b', { text: i.source_name }),
        h('p', { text: i.text.slice(0, 500) }), h('a', { href: i.original_url, target: '_blank', rel: 'noopener', text: 'Original post' }))) : [h('p', { text: 'No matching items collected yet.' })]));
    }), preview));
  return root;
}
