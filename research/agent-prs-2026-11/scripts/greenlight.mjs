// Green-light safety: are the agent pull requests Grapim would let merge
// without a person (🟢 Safe to merge) less likely to have shipped a bug than
// merged pull requests in general? STRATEGY.md §2 and §9 ("綠燈的 PR 後來出事
// 的比例高於人審過的" means we are wrong).
//
// 1. mine: every squash-merged pull request in a window, which of them an
//    agent wrote (Co-authored-by trailers and commit authors, the same
//    detector the hub uses), and which of them shipped a bug: a later fix
//    commit (within --fix-days) whose changed lines `git blame` back to it
//    (SZZ, Sliwerski et al. 2005; the same rules as bench/shipped.mjs). No
//    model call. -> bench/data/greenlight.json
// 2. review: Grapim reviews a sample of the agent pull requests, every one
//    SZZ marks buggy and as many clean ones, and records its verdict (the
//    merge decision card's, no CI). -> bench/results-greenlight/<id>.json
// 3. score: P(green | buggy) and P(green | clean) from the sample; with the
//    base rate of buggy agent pull requests from step 1, Bayes gives the bug
//    rate of green-lit pull requests, set against the rate for all merged
//    pull requests (mostly human-reviewed).
//
//   node bench/greenlight.mjs mine --repos langfuse/langfuse,onyx-dot-app/onyx --since 2026-05-01 --until 2026-08-31 [--fix-days 90]
//   node bench/greenlight.mjs review --via-cli [--clean 30] [--buggy 30]
//   node bench/greenlight.mjs screen   (a model keeps the sampled bugs that are real, introduced by the PR and visible to its reviewer)
//   node bench/greenlight.mjs prescreen [--jobs 4] [--human-limit 150]   (screen first: every SZZ-buggy agent PR, a sample of the others)
//   node bench/greenlight.mjs review --via-cli --confirmed [--clean 60]   (then review only the confirmed bugs and clean ones)
//   node bench/greenlight.mjs score
//
// Limits, said in the write-up: SZZ blames the last commit that touched a
// line, not always the one that made it wrong, and a fix subject is a guess
// at a bug; both groups are counted the same way, so the comparison holds
// better than either rate alone.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { FIX_RE, NOT_FIX_RE, PR_RE, LOW_FILE, parseZeroDiff, blameRanges, parseBlame, SCREEN_PROMPT } from './shipped.mjs';
import { detectAgents } from '../src/hub/github/agents.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const cmd = args[0];
const opt = (n, d = null) => (args.indexOf(`--${n}`) >= 0 ? args[args.indexOf(`--${n}`) + 1] : d);
const DATA = path.resolve(opt('data', path.join(here, 'data', 'greenlight.json')));
const RES = path.resolve(opt('results', path.join(here, 'results-greenlight')));
const CLONES = path.resolve(opt('clones', path.join(here, 'cache', 'greenlight')));
const DAY = 86400;

const git = (dir, a, { allowFail = false } = {}) => {
  try {
    return execFileSync('git', a, { cwd: dir, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  } catch (err) {
    if (allowFail) return null;
    throw err;
  }
};

function clone(repo, since) {
  const dir = path.join(CLONES, repo.replace('/', '__'));
  if (!fs.existsSync(path.join(dir, 'HEAD'))) {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    console.error(`clone ${repo} (since ${since})`);
    execFileSync('git', ['clone', '--quiet', '--bare', '--single-branch', `--shallow-since=${since}`, `https://github.com/${repo}.git`, dir], { stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  }
  return dir;
}

// The commit an SZZ fix blames, or null (the rules of bench/shipped.mjs mineRepo).
function introducedBy(dir, sha) {
  const parent = git(dir, ['rev-parse', `${sha}^`], { allowFail: true })?.trim();
  if (!parent) return null;
  const files = parseZeroDiff(git(dir, ['diff', '-U0', '--no-renames', parent, sha])).filter((f) => f.path && f.old && f.path === f.old && !LOW_FILE.test(f.path));
  const changed = files.reduce((a, f) => a + f.hunks.reduce((b, h) => b + h.oldCount + h.newCount, 0), 0);
  if (!files.length || files.length > 3 || changed > 40) return null;
  const votes = new Map();
  for (const f of files) {
    for (const [a, b, weak] of blameRanges(f)) {
      const text = git(dir, ['blame', '--porcelain', '-L', `${a},${b}`, parent, '--', f.old], { allowFail: true });
      for (const bl of parseBlame(text ?? '')) {
        if (bl.boundary) continue;
        votes.set(bl.sha, (votes.get(bl.sha) ?? 0) + (weak ? 0.5 : 1));
      }
    }
  }
  const total = [...votes.values()].reduce((a, n) => a + n, 0);
  const best = [...votes.entries()].sort((x, y) => y[1] - x[1])[0];
  return best && best[1] / total >= 0.5 ? best[0] : null;
}

// Agent markers of one squash commit, as the hub reads a pull request.
function agentsOf(dir, sha) {
  const [name, email, ...body] = git(dir, ['log', '-1', '--format=%an%x00%ae%x00%B', sha]).split('\0');
  const message = body.join('\0');
  const found = detectAgents({ commits: [{ author: { name, email }, message }], mergeCommit: { message } });
  if (/Generated with \[?Claude Code|claude\.ai\/code/i.test(message)) found.set('claude-code', new Set(['message']));
  return [...found.keys()];
}

function mine() {
  const repos = String(opt('repos', '')).split(',').filter(Boolean);
  const since = opt('since', '2026-05-01');
  const until = opt('until', '2026-08-31');
  const fixDays = Number(opt('fix-days', 90));
  // Resumable: a repository already in the data file is kept as it is, and
  // the file is written after each one, so a stopped run loses one repo at most.
  const prev = fs.existsSync(DATA) ? JSON.parse(fs.readFileSync(DATA, 'utf8')) : null;
  const out = prev && prev.since === since && prev.until === until && prev.fixDays === fixDays ? prev : { since, until, fixDays, repos: [], prs: [] };
  const save = () => {
    fs.mkdirSync(path.dirname(DATA), { recursive: true });
    fs.writeFileSync(DATA, JSON.stringify(out, null, 1));
  };
  for (const repo of repos) {
    if (out.repos.some((r) => r.repo === repo)) continue;
    let dir;
    try {
      dir = clone(repo, since);
    } catch (err) {
      console.error(`${repo}: clone failed (${String(err?.message ?? err).slice(0, 120)})`);
      continue;
    }
    const rows = git(dir, ['log', '--first-parent', `--since=${since}`, '--format=%H%x09%ct%x09%P%x09%s']).trim().split('\n').filter(Boolean).map((r) => {
      const [sha, ct, parents, subject] = r.split('\t');
      return { sha, ct: +ct, parents: parents.split(' ').filter(Boolean), subject };
    });
    const end = Date.parse(`${until}T23:59:59Z`) / 1000;
    const prs = new Map();
    for (const r of rows) {
      const m = PR_RE.exec(r.subject);
      if (!m || r.parents.length !== 1 || r.ct > end) continue;
      if (/^(revert|merge|release|chore\(release\)|bump)\b/i.test(r.subject)) continue;
      const stat = git(dir, ['diff', '--numstat', r.parents[0], r.sha]).trim().split('\n').filter(Boolean);
      const code = stat.filter((l) => !LOW_FILE.test(l.split('\t')[2] ?? ''));
      const size = stat.reduce((a, l) => a + (+l.split('\t')[0] || 0) + (+l.split('\t')[1] || 0), 0);
      if (!code.length || stat.length > 40 || size > 1500 || size < 5) continue;
      prs.set(r.sha, { id: `${repo.replace('/', '__')}__${m[1]}`, repo, number: +m[1], sha: r.sha, base: r.parents[0], ct: r.ct, title: r.subject.replace(PR_RE, '').trim(), size, agents: agentsOf(dir, r.sha), buggy: false, fixes: [] });
    }
    // Every fix after the window opened, blamed back to a pull request in it.
    let fixes = 0;
    for (const r of rows) {
      if (!PR_RE.test(r.subject) || !FIX_RE.test(r.subject) || NOT_FIX_RE.test(r.subject)) continue;
      fixes++;
      const intro = introducedBy(dir, r.sha);
      const pr = intro && prs.get(intro);
      if (!pr || intro === r.sha || r.ct - pr.ct > fixDays * DAY || r.ct <= pr.ct) continue;
      pr.buggy = true;
      pr.fixes.push({ number: +PR_RE.exec(r.subject)[1], days: Math.round((r.ct - pr.ct) / DAY), subject: r.subject.replace(PR_RE, '').trim().slice(0, 160) });
    }
    const list = [...prs.values()];
    const agent = list.filter((p) => p.agents.length);
    const row = { repo, prs: list.length, buggy: list.filter((p) => p.buggy).length, agentPrs: agent.length, agentBuggy: agent.filter((p) => p.buggy).length, fixesLooked: fixes };
    out.repos.push(row);
    out.prs.push(...list);
    console.error(`${repo}: ${row.prs} PRs (${row.buggy} buggy), ${row.agentPrs} by agents (${row.agentBuggy} buggy), ${fixes} fix commits`);
    save();
  }
  save();
  console.error(`-> ${DATA}`);
}

// A seeded shuffle, so a re-run reviews the same sample.
function sample(list, n, seed = 7) {
  const a = [...list];
  let s = seed;
  for (let i = a.length - 1; i > 0; i--) {
    s = (s * 16807) % 2147483647;
    const j = s % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a.slice(0, n);
}

async function review() {
  const data = JSON.parse(fs.readFileSync(DATA, 'utf8'));
  const agent = data.prs.filter((p) => p.agents.length);
  // --confirmed: the agent PRs the prescreen kept as real, visible bugs, and
  // a clean sample; otherwise a sample of SZZ-buggy and clean ones.
  const buggyPool = args.includes('--confirmed') ? agent.filter((p) => p.buggy && confirmed({ screen: screenOf(p.id) })) : agent.filter((p) => p.buggy);
  const picked = [...sample(buggyPool, Number(opt('buggy', 30))), ...sample(agent.filter((p) => !p.buggy), Number(opt('clean', 30)))];
  const { DEFAULT_CONFIG, providerFromEnv, reviewChanges, validateConfig } = await import('../src/airev/index.js');
  const { verifyFindings } = await import('../src/airev/verify.js');
  const { decideCard, factsFromGit } = await import('../src/airev/decision.js');
  const model = process.env.GRAPIM_REVIEW_MODEL || DEFAULT_CONFIG.model;
  let provider;
  if (args.includes('--via-cli')) {
    const { claudeCliProvider } = await import(pathToFileURL(path.join(here, 'lib', 'cli-provider.mjs')).href);
    provider = claudeCliProvider({ model });
  } else provider = providerFromEnv(process.env, validateConfig({ ...DEFAULT_CONFIG, model }));
  const config = validateConfig({ ...DEFAULT_CONFIG, model, review: 'all' });
  fs.mkdirSync(RES, { recursive: true });
  // --jobs N reviews N pull requests at a time; a finished one is skipped on a re-run.
  await pool(picked.filter((p) => !fs.existsSync(path.join(RES, `${p.id}.json`))), Number(opt('jobs', 1)), async (p) => {
    const file = path.join(RES, `${p.id}.json`);
    const dir = clone(p.repo, data.since);
    const started = Date.now();
    try {
      const request = { title: p.title, body: git(dir, ['log', '-1', '--format=%b', p.sha]).slice(0, 4000) };
      const result = await reviewChanges({ cwd: dir, base: p.base, head: p.sha, config, provider, limits: { fileContextChars: 0, contextLines: 10 }, request, log: () => {} });
      let findings = result.findings ?? [];
      if (findings.length) findings = (await verifyFindings({ findings, git: (a) => git(dir, a, { allowFail: true }), base: p.base, head: p.sha, provider, model, request, repoDir: dir })).kept;
      const facts = factsFromGit({ cwd: dir, base: p.base, head: p.sha, config });
      const card = decideCard({ facts, pr: request, findings, stats: result.stats ?? {}, ci: null });
      const row = { id: p.id, buggy: p.buggy, agents: p.agents, verdict: card.verdict.verdict, reason: card.verdict.reason, findings: findings.map((f) => ({ severity: f.severity, path: f.path, line: f.line, title: f.title })), beyond: card.beyond.map((b) => b.text), seconds: Math.round((Date.now() - started) / 1000) };
      fs.writeFileSync(file, JSON.stringify(row, null, 1));
      console.error(`${p.id} ${p.buggy ? 'buggy' : 'clean'} -> ${row.verdict}${row.reason ? ` (${row.reason})` : ''}`);
    } catch (err) {
      console.error(`${p.id}: ${String(err?.message ?? err).slice(0, 200)}`);
    }
  });
  provider.close?.();
}

const SCREEN_SCHEMA = { type: 'object', additionalProperties: false, required: ['reasoning', 'bug', 'introduced', 'visible', 'summary'], properties: { reasoning: { type: 'string' }, bug: { type: 'boolean' }, introduced: { type: 'string', enum: ['introduced', 'moved', 'unclear'] }, visible: { type: 'boolean' }, summary: { type: 'string' } } };

// The screen of one SZZ-buggy pull request against its first fix: is it a
// real bug, introduced here, visible to the reviewer? -> the model's answer.
async function screenOne(p, data, provider, model) {
  const dir = clone(p.repo, data.since);
  const fx = p.fixes[0];
  const fixSha = git(dir, ['log', '--first-parent', '--format=%H', `--grep=(#${fx.number})`, '-n', '1']).trim();
  if (!fixSha) return null;
  const fixDiff = git(dir, ['diff', '-U3', `${fixSha}^`, fixSha]).slice(0, 8000);
  const paths = [...new Set(parseZeroDiff(fixDiff).map((x) => x.old).filter(Boolean))];
  const introDiff = (paths.length ? git(dir, ['diff', '-U5', p.base, p.sha, '--', ...paths], { allowFail: true }) : '') || git(dir, ['diff', '-U3', p.base, p.sha]);
  const user = `<original pull_request="#${p.number}">\nTitle: ${p.title}\n\nDiff of the files the fix later touched:\n${introDiff.slice(0, 14000)}\n</original>\n\n<fix pull_request="#${fx.number}" days_later="${fx.days}">\nMessage: ${fx.subject}\n${git(dir, ['log', '-1', '--format=%b', fixSha]).slice(0, 2000)}\n\nDiff:\n${fixDiff}\n</fix>`;
  const msg = await provider.send({ model, max_tokens: 4000, system: [{ type: 'text', text: SCREEN_PROMPT }], messages: [{ role: 'user', content: [{ type: 'text', text: user }] }], output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCREEN_SCHEMA } } });
  return JSON.parse(msg.content[0].text);
}

// Run fn over items, at most `jobs` at a time.
async function pool(items, jobs, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.max(1, jobs) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

// Screen first, review after: the screen is cheaper than a review, and only
// about one SZZ mark in fifteen is a bug a reviewer could have caught. Every
// SZZ-buggy agent pull request is screened (--agent-limit), and a seeded
// sample of the buggy ones with no agent marker (--human-limit), so both
// groups' real-bug rates come from the same rule. -> results-greenlight-screen/<id>.json
const SCREENS = path.resolve(opt('screens', path.join(here, 'results-greenlight-screen')));
async function prescreen() {
  const data = JSON.parse(fs.readFileSync(DATA, 'utf8'));
  const model = opt('model', 'claude-opus-5-5');
  const { claudeCliProvider } = await import(pathToFileURL(path.join(here, 'lib', 'cli-provider.mjs')).href);
  const provider = claudeCliProvider({ model });
  const buggy = data.prs.filter((p) => p.buggy);
  const agent = sample(buggy.filter((p) => p.agents.length), Number(opt('agent-limit', 100000)));
  const human = sample(buggy.filter((p) => !p.agents.length), Number(opt('human-limit', 150)));
  fs.mkdirSync(SCREENS, { recursive: true });
  const todo = [...agent.map((p) => [p, 'agent']), ...human.map((p) => [p, 'human'])].filter(([p]) => !fs.existsSync(path.join(SCREENS, `${p.id}.json`)));
  console.error(`prescreen: ${agent.length} agent + ${human.length} human buggy PRs, ${todo.length} to do`);
  let done = 0;
  await pool(todo, Number(opt('jobs', 4)), async ([p, group]) => {
    try {
      const s = await screenOne(p, data, provider, model);
      if (!s) return;
      fs.writeFileSync(path.join(SCREENS, `${p.id}.json`), JSON.stringify({ id: p.id, group, screen: s }, null, 1));
      done++;
      if (confirmed({ screen: s })) console.error(`${p.id} (${group}): REAL ${s.summary.slice(0, 100)}`);
      if (done % 20 === 0) console.error(`  ${done}/${todo.length}`);
    } catch (err) {
      console.error(`${p.id}: ${String(err?.message ?? err).slice(0, 150)}`);
    }
  });
  provider.close?.();
}
const screenOf = (id) => {
  const f = path.join(SCREENS, `${id}.json`);
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')).screen : null;
};

// SZZ blames the last commit that touched a line: a model reads each sampled
// buggy pull request with its fix (shipped.mjs SCREEN_PROMPT) and keeps it only
// when the fix corrects wrong behaviour this pull request introduced, visible
// to its reviewer. -> results-greenlight/<id>.json gets screen.
async function screen() {
  const data = JSON.parse(fs.readFileSync(DATA, 'utf8'));
  const byId = new Map(data.prs.map((p) => [p.id, p]));
  const model = opt('model', 'claude-opus-5-5');
  const { claudeCliProvider } = await import(pathToFileURL(path.join(here, 'lib', 'cli-provider.mjs')).href);
  const provider = claudeCliProvider({ model });
  const schema = { type: 'object', additionalProperties: false, required: ['reasoning', 'bug', 'introduced', 'visible', 'summary'], properties: { reasoning: { type: 'string' }, bug: { type: 'boolean' }, introduced: { type: 'string', enum: ['introduced', 'moved', 'unclear'] }, visible: { type: 'boolean' }, summary: { type: 'string' } } };
  for (const f of fs.readdirSync(RES).filter((x) => x.endsWith('.json'))) {
    const row = JSON.parse(fs.readFileSync(path.join(RES, f), 'utf8'));
    if (!row.buggy || row.screen) continue;
    const p = byId.get(row.id);
    const dir = clone(p.repo, data.since);
    const fx = p.fixes[0];
    const fixSha = git(dir, ['log', '--first-parent', '--format=%H', `--grep=(#${fx.number})`, '-n', '1']).trim();
    if (!fixSha) continue;
    try {
      const fixDiff = git(dir, ['diff', '-U3', `${fixSha}^`, fixSha]).slice(0, 8000);
      const paths = [...new Set(parseZeroDiff(fixDiff).map((x) => x.old).filter(Boolean))];
      const introDiff = (paths.length ? git(dir, ['diff', '-U5', p.base, p.sha, '--', ...paths], { allowFail: true }) : '') || git(dir, ['diff', '-U3', p.base, p.sha]);
      const user = `<original pull_request="#${p.number}">\nTitle: ${p.title}\n\nDiff of the files the fix later touched:\n${introDiff.slice(0, 14000)}\n</original>\n\n<fix pull_request="#${fx.number}" days_later="${fx.days}">\nMessage: ${fx.subject}\n${git(dir, ['log', '-1', '--format=%b', fixSha]).slice(0, 2000)}\n\nDiff:\n${fixDiff}\n</fix>`;
      const msg = await provider.send({ model, max_tokens: 4000, system: [{ type: 'text', text: SCREEN_PROMPT }], messages: [{ role: 'user', content: [{ type: 'text', text: user }] }], output_config: { effort: 'medium', format: { type: 'json_schema', schema } } });
      row.screen = JSON.parse(msg.content[0].text);
      fs.writeFileSync(path.join(RES, f), JSON.stringify(row, null, 1));
      console.error(`${row.id}: bug ${row.screen.bug}, ${row.screen.introduced}, visible ${row.screen.visible} (Grapim: ${row.verdict})`);
    } catch (err) {
      console.error(`${row.id}: ${String(err?.message ?? err).slice(0, 150)}`);
    }
  }
  provider.close?.();
}

// A sampled buggy row the screen confirmed: a real bug the pull request
// introduced and its reviewer could have seen.
export const confirmed = (r) => !!(r.screen && r.screen.bug && r.screen.introduced === 'introduced' && r.screen.visible);

// Wilson 95% interval for k of n.
export function wilson(k, n, z = 1.96) {
  if (!n) return [0, 0];
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const r = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [Math.max(0, (c - r) / d), Math.min(1, (c + r) / d)];
}

// Bug rate among green-lit agent PRs from the stratified sample:
// P(bug | green) = P(green | bug) p / (P(green | bug) p + P(green | clean) (1 - p)).
export function greenRate({ greenBuggy, buggy, greenClean, clean, base }) {
  const gb = buggy ? greenBuggy / buggy : 0;
  const gc = clean ? greenClean / clean : 0;
  const green = gb * base + gc * (1 - base);
  return { pGreenBuggy: gb, pGreenClean: gc, greenShare: green, bugRateGreen: green ? (gb * base) / green : null };
}

function score() {
  const data = JSON.parse(fs.readFileSync(DATA, 'utf8'));
  const rows = fs.existsSync(RES) ? fs.readdirSync(RES).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(RES, f), 'utf8'))) : [];
  const all = data.prs;
  const agent = all.filter((p) => p.agents.length);
  const human = all.filter((p) => !p.agents.length);
  const rate = (list) => (list.length ? list.filter((p) => p.buggy).length / list.length : 0);
  const pct = (x) => (x === null ? 'n/a' : `${(x * 100).toFixed(1)}%`);
  const buggy = rows.filter((r) => r.buggy);
  const clean = rows.filter((r) => !r.buggy);
  const g = greenRate({ greenBuggy: buggy.filter((r) => r.verdict === 'safe').length, buggy: buggy.length, greenClean: clean.filter((r) => r.verdict === 'safe').length, clean: clean.length, base: rate(agent) });
  const lines = [
    `Window ${data.since} to ${data.until}, fixes within ${data.fixDays} days.`,
    ...data.repos.map((r) => `- ${r.repo}: ${r.prs} merged PRs, ${r.agentPrs} by agents; SZZ-buggy ${r.buggy} (agents ${r.agentBuggy})`),
    '',
    `All merged PRs: ${all.length}, buggy ${pct(rate(all))} [${wilson(all.filter((p) => p.buggy).length, all.length).map(pct).join(', ')}]`,
    `PRs with no agent marker (mostly human-reviewed): ${human.length}, buggy ${pct(rate(human))}`,
    `Agent PRs: ${agent.length}, buggy ${pct(rate(agent))}`,
    '',
    `Reviewed sample: ${buggy.length} buggy, ${clean.length} clean agent PRs`,
    `Green on buggy: ${buggy.filter((r) => r.verdict === 'safe').length}/${buggy.length} (${pct(g.pGreenBuggy)}); green on clean: ${clean.filter((r) => r.verdict === 'safe').length}/${clean.length} (${pct(g.pGreenClean)})`,
    `Share of agent PRs lit green (estimated): ${pct(g.greenShare)}`,
    `Bug rate of green-lit agent PRs (estimated): ${pct(g.bugRateGreen)} vs ${pct(rate(human))} for PRs with no agent marker`,
  ];
  const screened = buggy.filter((r) => r.screen);
  if (screened.length) {
    const real = screened.filter(confirmed);
    const share = real.length / screened.length;
    const g2 = greenRate({ greenBuggy: real.filter((r) => r.verdict === 'safe').length, buggy: real.length, greenClean: clean.filter((r) => r.verdict === 'safe').length, clean: clean.length, base: rate(agent) * share });
    lines.push('', `Screened: ${real.length} of ${screened.length} sampled bugs are real, introduced by the PR and visible to its reviewer (${pct(share)})`, `Green on those: ${real.filter((r) => r.verdict === 'safe').length}/${real.length} (${pct(g2.pGreenBuggy)}); with the base rate scaled to ${pct(rate(agent) * share)}, green-lit bug rate ${pct(g2.bugRateGreen)} vs ${pct(rate(agent) * share)} for all agent PRs`);
  }
  // The prescreen: real-bug rates of both groups by the same rule, and the
  // bug rate of green-lit agent PRs from Grapim's verdicts on the confirmed ones.
  const pre = fs.existsSync(SCREENS) ? fs.readdirSync(SCREENS).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(SCREENS, f), 'utf8'))) : [];
  if (pre.length) {
    const real = (g) => {
      const s = pre.filter((r) => r.group === g);
      const k = s.filter(confirmed).length;
      const list = g === 'agent' ? agent : human;
      const szz = rate(list);
      return { screened: s.length, k, share: s.length ? k / s.length : 0, rate: s.length ? szz * (k / s.length) : null, list };
    };
    const A = real('agent');
    const H = real('human');
    const confirmedIds = new Set(pre.filter((r) => r.group === 'agent' && confirmed(r)).map((r) => r.id));
    const rb = rows.filter((r) => confirmedIds.has(r.id));
    const g3 = greenRate({ greenBuggy: rb.filter((r) => r.verdict === 'safe').length, buggy: rb.length, greenClean: clean.filter((r) => r.verdict === 'safe').length, clean: clean.length, base: A.rate ?? 0 });
    const ci = (k, n, list) => wilson(k, n).map((x) => pct(x * rate(list)));
    lines.push(
      '',
      'Prescreen (real bug, introduced by the PR, visible to its reviewer):',
      `- agent PRs: ${A.k}/${A.screened} SZZ marks real (${pct(A.share)}) -> real-bug rate ${pct(A.rate)} [${ci(A.k, A.screened, agent).join(', ')}]`,
      `- PRs with no agent marker: ${H.k}/${H.screened} real (${pct(H.share)}) -> real-bug rate ${pct(H.rate)} [${ci(H.k, H.screened, human).join(', ')}]`,
      `Grapim on the confirmed agent bugs: green ${rb.filter((r) => r.verdict === 'safe').length}/${rb.length} (${pct(g3.pGreenBuggy)}), caught ${rb.filter((r) => r.verdict !== 'safe').length}; green on clean ${pct(g3.pGreenClean)}`,
      `Green-lit agent PRs: ${pct(g3.greenShare)} of agent PRs, real-bug rate ${pct(g3.bugRateGreen)} vs ${pct(H.rate)} for PRs with no agent marker`,
    );
  }
  console.log(lines.join('\n'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (cmd === 'mine') mine();
  else if (cmd === 'review') await review();
  else if (cmd === 'screen') await screen();
  else if (cmd === 'prescreen') await prescreen();
  else if (cmd === 'score') score();
  else console.error('usage: node bench/greenlight.mjs mine|review|screen|score (see the header)');
}
