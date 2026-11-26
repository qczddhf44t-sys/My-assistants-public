/**
 * Direct GitHub REST API connector using the user's Personal Access Token (encrypted at rest).
 * Gives assistants fast, low-token access to repos, files, code search, issues, PRs, commits,
 * and workflow runs — with write actions gated by the server's existing approval policy.
 */

const API = 'https://api.github.com';

function cleanRepo(raw: string): string {
  const s = String(raw ?? '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
  const parts = s.split('/');
  if (parts.length !== 2 || !/^[A-Za-z0-9_.-]+$/.test(parts[0]) || !/^[A-Za-z0-9_.-]+$/.test(parts[1])) {
    throw new Error('Use "owner/repo" format (e.g. "octocat/hello-world").');
  }
  return `${parts[0]}/${parts[1]}`;
}

async function ghFetch<T = any>(token: string, endpoint: string, opts: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const timer = AbortSignal.timeout(15_000);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timer]) : timer;
  const res = await fetch(`${API}${endpoint}`, {
    method: opts.method ?? 'GET',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'MyAssistants/1.0',
      ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal,
  });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-json */ }
  if (!res.ok) {
    const msg = json?.message ? String(json.message) : `HTTP ${res.status}`;
    if (res.status === 401) throw new Error('GitHub rejected this token (401). Check or regenerate your Personal Access Token in Settings → Connections.');
    if (res.status === 403 && /rate limit/i.test(msg)) throw new Error('GitHub API rate limit reached. Try again shortly.');
    if (res.status === 404) throw new Error(`GitHub resource not found (${endpoint}). Check the repo/path and token permissions.`);
    throw new Error(`GitHub API error (${res.status}): ${msg}`);
  }
  return json as T;
}

export async function githubTestToken(token: string, signal?: AbortSignal) {
  const user = await ghFetch<any>(token, '/user', { signal });
  return {
    ok: true as const,
    login: String(user.login ?? ''),
    name: user.name ? String(user.name) : null,
    publicRepos: Number(user.public_repos ?? 0),
    privateRepos: Number(user.total_private_repos ?? user.owned_private_repos ?? 0),
  };
}

export async function githubListRepos(token: string, opts: { query?: string; limit?: number } = {}, signal?: AbortSignal) {
  const limit = Math.min(Math.max(Number(opts.limit ?? 20), 1), 50);
  const q = String(opts.query ?? '').trim();
  const rows: any[] = q
    ? ((await ghFetch<any>(token, `/search/repositories?q=${encodeURIComponent(q)}&per_page=${limit}`, { signal })).items ?? [])
    : await ghFetch<any[]>(token, `/user/repos?sort=updated&affiliation=owner,collaborator,organization_member&per_page=${limit}`, { signal });
  return rows.slice(0, limit).map((r) => ({
    fullName: String(r.full_name ?? ''),
    private: !!r.private,
    description: r.description ? String(r.description).slice(0, 200) : '',
    defaultBranch: String(r.default_branch ?? 'main'),
    language: r.language ? String(r.language) : null,
    updatedAt: r.updated_at ?? null,
    url: String(r.html_url ?? ''),
  }));
}

export async function githubReadFile(token: string, repoRaw: string, filePath = '', ref?: string, signal?: AbortSignal) {
  const repo = cleanRepo(repoRaw);
  const cleanPath = String(filePath ?? '').trim().replace(/^\/+/, '');
  const encodedPath = cleanPath ? '/' + cleanPath.split('/').map(encodeURIComponent).join('/') : '';
  const query = ref?.trim() ? `?ref=${encodeURIComponent(ref.trim())}` : '';
  const data = await ghFetch<any>(token, `/repos/${repo}/contents${encodedPath}${query}`, { signal });
  if (Array.isArray(data)) {
    return {
      repo,
      path: cleanPath || '/',
      kind: 'directory' as const,
      entries: data.slice(0, 100).map((e: any) => ({
        name: String(e.name ?? ''),
        path: String(e.path ?? ''),
        type: String(e.type ?? ''),
        size: Number(e.size ?? 0),
      })),
    };
  }
  const size = Number(data.size ?? 0);
  if (size > 150_000) {
    return { repo, path: String(data.path ?? cleanPath), kind: 'file' as const, size, truncated: true, content: 'File exceeds 150 KB; narrow your read or search for specific symbols with github_search_code.' };
  }
  const content = data.encoding === 'base64' && typeof data.content === 'string'
    ? Buffer.from(data.content.replace(/\n/g, ''), 'base64').toString('utf8')
    : String(data.content ?? '');
  return {
    repo,
    path: String(data.path ?? cleanPath),
    kind: 'file' as const,
    size,
    sha: String(data.sha ?? ''),
    url: String(data.html_url ?? ''),
    content: content.slice(0, 80_000),
  };
}

export async function githubSearchCode(token: string, query: string, repoRaw?: string, limit = 10, signal?: AbortSignal) {
  const q = String(query ?? '').trim();
  if (!q) throw new Error('Provide a code search query.');
  const scoped = repoRaw?.trim() ? `${q} repo:${cleanRepo(repoRaw)}` : q;
  const cap = Math.min(Math.max(Number(limit ?? 10), 1), 25);
  const data = await ghFetch<any>(token, `/search/code?q=${encodeURIComponent(scoped)}&per_page=${cap}`, { signal });
  return {
    total: Number(data.total_count ?? 0),
    items: (data.items ?? []).slice(0, cap).map((it: any) => ({
      repo: String(it.repository?.full_name ?? ''),
      path: String(it.path ?? ''),
      name: String(it.name ?? ''),
      url: String(it.html_url ?? ''),
    })),
  };
}

export async function githubIssuesAndPrs(
  token: string,
  repoRaw: string,
  opts: { number?: number; state?: 'open' | 'closed' | 'all'; kind?: 'issues' | 'prs' | 'all'; limit?: number } = {},
  signal?: AbortSignal,
) {
  const repo = cleanRepo(repoRaw);
  if (typeof opts.number === 'number' && Number.isInteger(opts.number) && opts.number > 0) {
    const issue = await ghFetch<any>(token, `/repos/${repo}/issues/${opts.number}`, { signal });
    const comments = await ghFetch<any[]>(token, `/repos/${repo}/issues/${opts.number}/comments?per_page=15`, { signal }).catch(() => []);
    let prFiles: any[] | undefined;
    if (issue.pull_request) {
      const files = await ghFetch<any[]>(token, `/repos/${repo}/pulls/${opts.number}/files?per_page=30`, { signal }).catch(() => []);
      prFiles = files.map((f) => ({
        filename: String(f.filename ?? ''),
        status: String(f.status ?? ''),
        additions: Number(f.additions ?? 0),
        deletions: Number(f.deletions ?? 0),
        patch: typeof f.patch === 'string' ? f.patch.slice(0, 1200) : undefined,
      }));
    }
    return {
      repo,
      number: Number(issue.number),
      isPr: !!issue.pull_request,
      state: String(issue.state ?? ''),
      title: String(issue.title ?? ''),
      author: String(issue.user?.login ?? ''),
      labels: (issue.labels ?? []).map((l: any) => String(l.name ?? l)),
      url: String(issue.html_url ?? ''),
      body: String(issue.body ?? '').slice(0, 12_000),
      comments: comments.map((c) => ({ author: String(c.user?.login ?? ''), createdAt: c.created_at, body: String(c.body ?? '').slice(0, 1500) })),
      ...(prFiles ? { files: prFiles } : {}),
    };
  }

  const state = opts.state === 'closed' || opts.state === 'all' ? opts.state : 'open';
  const kind = opts.kind === 'issues' || opts.kind === 'prs' ? opts.kind : 'all';
  const limit = Math.min(Math.max(Number(opts.limit ?? 20), 1), 40);
  const raw = await ghFetch<any[]>(token, `/repos/${repo}/issues?state=${state}&per_page=${Math.min(limit * 2, 50)}`, { signal });
  const filtered = raw.filter((item) => {
    const isPr = !!item.pull_request;
    if (kind === 'issues') return !isPr;
    if (kind === 'prs') return isPr;
    return true;
  });
  return {
    repo,
    items: filtered.slice(0, limit).map((item) => ({
      number: Number(item.number),
      isPr: !!item.pull_request,
      state: String(item.state ?? ''),
      title: String(item.title ?? ''),
      author: String(item.user?.login ?? ''),
      labels: (item.labels ?? []).map((l: any) => String(l.name ?? l)),
      updatedAt: item.updated_at ?? null,
      url: String(item.html_url ?? ''),
    })),
  };
}

export async function githubRecentCommits(token: string, repoRaw: string, branch?: string, limit = 10, signal?: AbortSignal) {
  const repo = cleanRepo(repoRaw);
  const cap = Math.min(Math.max(Number(limit ?? 10), 1), 25);
  const sha = branch?.trim() ? `&sha=${encodeURIComponent(branch.trim())}` : '';
  const [commits, runsData] = await Promise.all([
    ghFetch<any[]>(token, `/repos/${repo}/commits?per_page=${cap}${sha}`, { signal }),
    ghFetch<any>(token, `/repos/${repo}/actions/runs?per_page=5`, { signal }).catch(() => ({ workflow_runs: [] })),
  ]);
  return {
    repo,
    commits: commits.map((c) => ({
      sha: String(c.sha ?? '').slice(0, 7),
      message: String(c.commit?.message ?? '').split('\n')[0].slice(0, 140),
      author: String(c.commit?.author?.name ?? c.author?.login ?? ''),
      date: c.commit?.author?.date ?? null,
      url: String(c.html_url ?? ''),
    })),
    workflowRuns: (runsData?.workflow_runs ?? []).slice(0, 5).map((r: any) => ({
      name: String(r.name ?? ''),
      status: String(r.status ?? ''),
      conclusion: r.conclusion ? String(r.conclusion) : null,
      branch: String(r.head_branch ?? ''),
      updatedAt: r.updated_at ?? null,
      url: String(r.html_url ?? ''),
    })),
  };
}

export async function githubWriteAction(
  token: string,
  repoRaw: string,
  opts: { action: 'create_issue' | 'comment'; title?: string; body: string; number?: number; labels?: string[] },
  signal?: AbortSignal,
) {
  const repo = cleanRepo(repoRaw);
  const body = String(opts.body ?? '').trim();
  if (!body) throw new Error('Provide a non-empty body.');
  if (opts.action === 'create_issue') {
    const title = String(opts.title ?? '').trim();
    if (!title) throw new Error('Provide an issue title.');
    const created = await ghFetch<any>(token, `/repos/${repo}/issues`, {
      method: 'POST',
      body: { title: title.slice(0, 250), body: body.slice(0, 50_000), ...(opts.labels?.length ? { labels: opts.labels.slice(0, 10) } : {}) },
      signal,
    });
    return { created: true, number: Number(created.number), url: String(created.html_url ?? '') };
  }
  if (opts.action === 'comment') {
    if (!opts.number || !Number.isInteger(opts.number) || opts.number < 1) throw new Error('Provide an issue or PR number to comment on.');
    const created = await ghFetch<any>(token, `/repos/${repo}/issues/${opts.number}/comments`, {
      method: 'POST',
      body: { body: body.slice(0, 50_000) },
      signal,
    });
    return { commented: true, id: Number(created.id), url: String(created.html_url ?? '') };
  }
  throw new Error('Unsupported GitHub write action.');
}
