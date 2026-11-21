/** Public service information for operators, consuming-app teams and Meta review. No credentials or traffic data. */
export function newsFeedPublicPage(kind) {
  const privacy = kind === 'privacy';
  const title = privacy ? 'News Feed · Data and privacy' : 'News Feed · Facebook Pages Read API';
  const body = privacy ? `
    <h1>News Feed: data and privacy</h1>
    <p>News Feed is a shared information service operated by GGMT PTE. LTD. for our applications.</p>
    <h2>Information handled</h2>
    <p>The service is designed to retrieve publicly available Facebook Page information and posts through Meta’s official Graph API, where the collecting application has the necessary access. This may include an organisation’s name, public business contact information, location, descriptions, post text, image references, publication times and original post links.</p>
    <p>The service has no Facebook publishing endpoints. It does not collect private messages, passwords from application users, or personal profile timelines through its public Page access.</p>
    <h2>Use and access</h2>
    <p>Our applications use these records to analyse and display public news, events, expos, funding opportunities, hackathons and business or government announcements. Consuming applications receive their own server-side access keys. Meta credentials remain encrypted on the collecting server. Use is limited by Meta’s granted permissions and applicable platform terms.</p>
    <h2>Stored records</h2>
    <p>The current collector retains canonical posts for up to 90 days after their last collected change, and collection activity records for up to 30 days. On-demand Page lookups are not automatically added to that stored feed. Applications that save records separately must explain their own retention and use.</p>
    <h2 id="requests">Questions, correction and removal requests</h2>
    <p>Contact <a href="mailto:gk.smart@ggmt.sg">gk.smart@ggmt.sg</a>. Include the original Page/post link and describe the information involved. Never email an API key, access token or Facebook password. Requests relating to content still hosted on Facebook should also be directed to its original publisher or Meta.</p>
    <p>Updated 21 November 2026.</p>` : `
    <p class="eyebrow">GK API Hub · Shared services</p><h1>Facebook Pages Read API</h1>
    <p>One authorised connection for our news, calendar, event, hackathon and funding applications. Public Page information and posts are read through Meta’s official API.</p>
    <h2>Read-only integration</h2>
    <p>Each consuming application uses its own server-side Bearer key. The service exposes fixed reading endpoints and keeps Meta credentials on the server. Availability depends on the collecting Meta app’s approved access and each Page’s visibility.</p>
    <pre>GET /30da/hub/facebook-pages/pages/{page-id}
GET /30da/hub/facebook-pages/pages/{page-id}/posts
GET /30da/hub/facebook-pages/items?after=0&amp;limit=50</pre>
    <h2>Source attribution and updates</h2>
    <p>Records retain their source Page, original post link, text and publication time. The optional collection feed includes stable record IDs and update checkpoints for application synchronization. Dates and eligibility for opportunities must be checked against the original announcement.</p>
    <p>Service access and configuration: <a href="/30da/admin/connections#tower-news-feed">GK API Hub administration</a>.</p>
    <p><a href="/30da/hub/facebook-pages/privacy">Data and privacy</a> · <a href="mailto:gk.smart@ggmt.sg">Contact GGMT</a></p>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{margin:0;background:#f3f6fa;color:#102144;font:17px/1.65 system-ui,sans-serif}main{max-width:860px;margin:48px auto;padding:32px;background:white;border:1px solid #dde5ef;border-radius:16px}h1{font-size:36px;line-height:1.2}h2{font-size:22px;margin-top:32px}a{color:#166534}pre{padding:18px;background:#edf3f8;white-space:pre-wrap;overflow-wrap:anywhere;font-size:14px}.eyebrow{color:#166534;font-weight:700}@media(max-width:600px){main{margin:12px;padding:22px}h1{font-size:28px}}</style></head><body><main>${body}</main></body></html>`;
}
