import { App } from '@modelcontextprotocol/ext-apps';

type Source = { url: string; kind: 'x_post' | 'web'; post_id?: string; handle?: string; cited_in_answer?: true };
type PostPreview = { author: string; text: string };

const app = new App({ name: 'X Search sources', version: '1.0.0' }, {});
const notice = document.querySelector<HTMLParagraphElement>('#notice')!;
const list = document.querySelector<HTMLUListElement>('#sources')!;
const filter = document.querySelector<HTMLInputElement>('#filter')!;
const useSelected = document.querySelector<HTMLButtonElement>('#use')!;
const authorization = document.querySelector<HTMLButtonElement>('#authorization')!;
const controls = document.querySelector<HTMLDivElement>('#controls')!;
const status = document.querySelector<HTMLParagraphElement>('#status')!;
let sources: Source[] = [];
let verificationUrl: string | undefined;
let saving = false;
let executionUnknown = false;
const selected = new Set<string>();
const previews = new Map<string, Promise<PostPreview | undefined>>();
const previewObserver = new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    previewObserver.unobserve(entry.target);
    const preview = entry.target as HTMLElement;
    const postId = preview.dataset.postId;
    if (preview.isConnected && postId) void showPreview(preview, postId);
  }
});

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function httpUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string' || value.length > 2048) return;
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url;
  } catch { /* Ignore malformed source data. */ }
}

function sourceFrom(value: unknown): Source | undefined {
  const item = asObject(value);
  const url = httpUrl(item?.url);
  if (!url || (item?.kind !== 'x_post' && item?.kind !== 'web')) return;
  const source: Source = { kind: item.kind, url: url.href };
  if (item.kind === 'x_post') {
    if (url.hostname !== 'x.com' || typeof item.post_id !== 'string'
      || !/^\d{1,20}$/.test(item.post_id) || !url.pathname.endsWith('/status/' + item.post_id)) return;
    source.post_id = item.post_id;
    if (typeof item.handle === 'string' && /^[\w]{1,15}$/.test(item.handle)) source.handle = item.handle;
  }
  if (item.cited_in_answer === true) source.cited_in_answer = true;
  return source;
}

function updateSelection() {
  useSelected.textContent = selected.size ? `Use selected sources (${selected.size})` : 'Use selected sources';
  useSelected.disabled = saving || selected.size === 0 || !app.getHostCapabilities()?.updateModelContext;
}

async function openLink(url: string) {
  try {
    if (!app.getHostCapabilities()?.openLinks) throw new Error('Opening links unavailable');
    const reply = await app.openLink({ url });
    if (reply.isError) throw new Error('Opening link declined');
  } catch {
    status.textContent = 'The host could not open this link.';
  }
}

async function fetchPreview(postId: string): Promise<PostPreview> {
  const uri = `x-post://preview/${postId}`;
  const reply = await app.readServerResource({ uri }, { timeout: 8_000 });
  const item = reply.contents.find(item => item.uri === uri && 'text' in item);
  const content = item && 'text' in item ? item.text : undefined;
  const result = content && content.length <= 24_576 ? asObject(JSON.parse(content)) : undefined;
  if (typeof result?.html !== 'string') {
    throw new Error('Missing post preview');
  }
  // Template contents stay inert. Only plain text from the public post is displayed.
  const template = document.createElement('template');
  template.innerHTML = result.html;
  const body = template.content.querySelector('blockquote.twitter-tweet > p');
  body?.querySelectorAll('script, style').forEach(node => node.remove());
  body?.querySelectorAll('br').forEach(node => node.replaceWith('\n'));
  const text = body?.textContent?.trim();
  if (!text) throw new Error('Empty post preview');
  return { text, author: typeof result.author === 'string' ? result.author.slice(0, 120) : '' };
}

async function showPreview(preview: HTMLElement, postId: string) {
  let request = previews.get(postId);
  if (!request) {
    request = fetchPreview(postId).catch(() => undefined);
    previews.set(postId, request);
  }
  const post = await request;
  if (!preview.isConnected) return;
  if (!post) {
    preview.textContent = 'Preview unavailable';
    return;
  }
  const text = document.createElement('blockquote');
  text.dir = 'auto';
  text.textContent = post.text;
  preview.replaceChildren(text);
  if (post.author) {
    const author = document.createElement('strong');
    author.dir = 'auto';
    author.textContent = post.author;
    preview.prepend(author);
  }
}

function renderSources() {
  const query = filter.value.trim().toLowerCase();
  previewObserver.disconnect();
  list.replaceChildren();
  const capabilities = app.getHostCapabilities();
  for (const source of sources) {
    const url = new URL(source.url);
    const label = source.handle ? '@' + source.handle : url.hostname;
    if (![label, source.post_id, source.url].join(' ').toLowerCase().includes(query)) continue;
    const row = document.createElement('li');
    const isSelected = selected.has(source.url);
    row.classList.toggle('is-selected', isSelected);

    const link = document.createElement('a');
    link.className = 'source';
    link.href = source.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    if (capabilities?.openLinks) {
      link.addEventListener('click', event => {
        event.preventDefault();
        void openLink(source.url);
      });
    }
    const title = document.createElement('strong');
    title.className = 'source-title';
    title.textContent = label;
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.className = 'source-select';
    check.checked = isSelected;
    check.setAttribute('aria-label', source.post_id ? `Select post ${source.post_id} from ${label}` : `Select ${label}`);
    check.addEventListener('change', () => {
      if (check.checked) selected.add(source.url);
      else selected.delete(source.url);
      row.classList.toggle('is-selected', check.checked);
      status.textContent = '';
      updateSelection();
    });
    const body = document.createElement('div');
    body.className = 'source-body';
    if (source.post_id) {
      body.classList.add('preview');
      body.textContent = capabilities?.serverResources ? 'Loading post…' : 'Preview unavailable';
      if (capabilities?.serverResources) body.dataset.postId = source.post_id;
    } else {
      body.textContent = url.pathname === '/' ? url.hostname : url.pathname;
    }

    const footer = document.createElement('div');
    footer.className = 'source-footer';
    const meta = document.createElement('span');
    meta.className = 'source-meta';
    const metaText = [source.post_id && 'Post ' + source.post_id, source.cited_in_answer && 'Cited in the answer'].filter(Boolean).join(' · ');
    meta.textContent = metaText;
    const arrow = document.createElement('span');
    arrow.className = 'source-arrow';
    arrow.setAttribute('aria-hidden', 'true');
    arrow.textContent = '↗';
    footer.append(meta, arrow);

    link.append(title, body, footer);
    row.append(link);
    if (capabilities?.updateModelContext) row.append(check);
    list.append(row);
    if (body.dataset.postId) previewObserver.observe(body);
  }
  notice.textContent = sources.length
    ? `${list.childElementCount} of ${sources.length} sources`
    : 'No source links were returned.';
  if (query && !list.childElementCount && sources.length) notice.textContent = 'No sources match the filter.';
  if (executionUnknown) notice.textContent += ' Search execution unconfirmed.';
}

filter.addEventListener('input', renderSources);
authorization.addEventListener('click', () => { if (verificationUrl) void openLink(verificationUrl); });
useSelected.addEventListener('click', async () => {
  if (saving || !selected.size) return;
  saving = true;
  updateSelection();
  const used = sources.filter(source => selected.has(source.url));
  try {
    await app.updateModelContext({ structuredContent: { sources: used } });
    status.textContent = `${used.length} selected sources added to the conversation context.`;
  } catch {
    status.textContent = 'The host could not add the selected sources.';
  } finally {
    saving = false;
    updateSelection();
  }
});

app.ontoolresult = params => {
  const result = asObject(params.structuredContent);
  authorization.hidden = true;
  verificationUrl = undefined;
  selected.clear();
  previews.clear();
  status.textContent = '';
  filter.value = '';
  executionUnknown = result?.search_execution === 'unknown';
  sources = Array.isArray(result?.sources) ? result.sources.slice(0, 24).flatMap(value => sourceFrom(value) ?? []) : [];
  renderSources();
  controls.hidden = list.hidden = !sources.length;
  updateSelection();
  if (result?.status === 'authorization_pending') {
    const action = asObject(result.action);
    const url = httpUrl(action?.url);
    const code = typeof action?.user_code === 'string' ? action.user_code.slice(0, 64) : '';
    if (url?.protocol === 'https:' && (url.hostname === 'x.ai' || url.hostname.endsWith('.x.ai'))) {
      verificationUrl = url.href;
      authorization.hidden = false;
    }
    notice.textContent = `Verify your Grok account${code ? ' with code ' + code : ''}, then repeat the search.`;
  } else if (result?.status === 'error') {
    const message = asObject(result.error)?.message;
    notice.textContent = typeof message === 'string' ? message.slice(0, 500) : 'The search could not be completed.';
  }
};

app.ontoolcancelled = () => { notice.textContent = 'Search cancelled.'; };
void app.connect().catch(() => { notice.textContent = 'Connect to an MCP Apps host to review search sources.'; });
