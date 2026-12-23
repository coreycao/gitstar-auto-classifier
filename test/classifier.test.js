import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CATEGORIES,
  TAXONOMY_DEFINITIONS,
  buildSystemPrompt,
  buildRepoList,
  cleanCategories,
  classifyRepos,
  normalizeCategory,
} from '../src/classifier.js';

const REPO = {
  full_name: 'a/b',
  description: 'A tool.',
  language: 'Rust',
  topics: ['cli'],
  fork: false,
};

/**
 * Patch globalThis.fetch for one test; returns a push-back of captured bodies.
 */
function mockFetch(handler) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body) });
    return handler(calls.length, calls.at(-1));
  };
  return {
    calls,
    restore: () => { globalThis.fetch = original; },
  };
}

function llmResponse(results) {
  return {
    ok: true,
    json: async () => ({
      choices: [{
        message: { content: JSON.stringify({ results }) },
        finish_reason: 'stop',
      }],
    }),
  };
}

test('transient HTTP error: retry resends the same body, then succeeds', async () => {
  const m = mockFetch((n) => (n === 1
    ? { ok: false, status: 429, text: async () => 'rate limited' }
    : llmResponse([{ full_name: 'a/b', categories: ['CLI Tool'], summary: 'A CLI.' }])));

  try {
    const out = await classifyRepos([REPO], {
      llmApiKey: 'k', llmBaseUrl: 'https://api.deepseek.com', llmModel: 'deepseek-flash',
      batchSize: 10, retryBackoffMs: 10,
    });
    assert.equal(out.length, 1);
    assert.deepEqual(out[0].categories, ['CLI Tool']);
    // No "fix your last answer" follow-up: the model never answered.
    assert.equal(m.calls[1].body.messages.length, 2);
    assert.deepEqual(m.calls[1].body.messages, m.calls[0].body.messages);
  } finally {
    m.restore();
  }
});

test('network failure: treated as transient, same body resent', async () => {
  const m = mockFetch((n) => (n === 1
    ? Promise.reject(new TypeError('fetch failed'))
    : llmResponse([{ full_name: 'a/b', categories: ['Networking'], summary: 'ok' }])));

  try {
    const out = await classifyRepos([REPO], {
      llmApiKey: 'k', llmBaseUrl: 'https://api.deepseek.com', llmModel: 'deepseek-flash',
      batchSize: 10, retryBackoffMs: 10,
    });
    assert.equal(out.length, 1);
    assert.equal(m.calls[1].body.messages.length, 2);
    assert.deepEqual(m.calls[1].body.messages, m.calls[0].body.messages);
  } finally {
    m.restore();
  }
});

test('connection dropped mid-body: treated as transient, no correction message', async () => {
  // Headers arrived (ok:true) but reading the body rejects — e.g. reset
  // mid-stream. Must resend the clean body, not append "fix your answer".
  const dropped = {
    ok: true,
    text: async () => { throw new TypeError('terminated'); },
    json: async () => { throw new TypeError('terminated'); },
  };
  const m = mockFetch((n) => (n === 1 ? dropped
    : llmResponse([{ full_name: 'a/b', categories: ['Library/Utility'], summary: 'ok' }])));

  try {
    const out = await classifyRepos([REPO], {
      llmApiKey: 'k', llmBaseUrl: 'https://api.deepseek.com', llmModel: 'deepseek-flash',
      batchSize: 10, retryBackoffMs: 10,
    });
    assert.equal(out.length, 1);
    assert.equal(m.calls[1].body.messages.length, 2);
    assert.deepEqual(m.calls[1].body.messages, m.calls[0].body.messages);
  } finally {
    m.restore();
  }
});

test('parse error: retry appends a correction message', async () => {
  const m = mockFetch((n) => (n === 1
    ? { ok: true, json: async () => ({ choices: [{ message: { content: 'not json' }, finish_reason: 'stop' }] }) }
    : llmResponse([{ full_name: 'a/b', categories: ['Testing'], summary: 'ok' }])));

  try {
    const out = await classifyRepos([REPO], {
      llmApiKey: 'k', llmBaseUrl: 'https://api.deepseek.com', llmModel: 'deepseek-flash',
      batchSize: 10, retryBackoffMs: 10,
    });
    assert.equal(out.length, 1);
    assert.equal(m.calls[1].body.messages.length, 3);
    assert.equal(m.calls[1].body.messages[2].role, 'user');
    assert.match(m.calls[1].body.messages[2].content, /could not be used/);
  } finally {
    m.restore();
  }
});

test('outdated judgment propagates; missing field defaults to false', async () => {
  const REPO2 = { ...REPO, full_name: 'c/d' };
  const m = mockFetch(() => llmResponse([
    { full_name: 'a/b', categories: ['Library/Utility'], summary: 'legacy thing', outdated: true, outdated_reason: 'Superseded by stdlib' },
    { full_name: 'c/d', categories: ['Testing'], summary: 'fresh thing' },
  ]));

  try {
    const out = await classifyRepos([REPO, REPO2], {
      llmApiKey: 'k', llmBaseUrl: 'https://api.deepseek.com', llmModel: 'deepseek-flash',
      batchSize: 10, retryBackoffMs: 10,
    });
    assert.equal(out.length, 2);
    assert.equal(out[0].outdated, true);
    assert.equal(out[0].outdated_reason, 'Superseded by stdlib');
    assert.equal(out[1].outdated, false);
    assert.equal(out[1].outdated_reason, null);
  } finally {
    m.restore();
  }
});

test('thinking param only sent to DeepSeek endpoints', async () => {
  for (const [baseUrl, hasThinking] of [
    ['https://api.deepseek.com', true],
    ['https://api.openai.com/v1', false],
  ]) {
    const m = mockFetch(() => llmResponse([{ full_name: 'a/b', categories: ['Other'], summary: 's' }]));
    try {
      await classifyRepos([REPO], {
        llmApiKey: 'k', llmBaseUrl: baseUrl, llmModel: 'm',
        batchSize: 10, retryBackoffMs: 10,
      });
      assert.equal('thinking' in m.calls[0].body, hasThinking, baseUrl);
      if (hasThinking) assert.deepEqual(m.calls[0].body.thinking, { type: 'disabled' });
    } finally {
      m.restore();
    }
  }
});

test('every category has a definition and vice versa', () => {
  for (const cat of CATEGORIES) {
    assert.ok(TAXONOMY_DEFINITIONS[cat], `missing definition for "${cat}"`);
    assert.ok(TAXONOMY_DEFINITIONS[cat].length > 0, `empty definition for "${cat}"`);
  }
  assert.deepEqual(
    Object.keys(TAXONOMY_DEFINITIONS).sort(),
    [...CATEGORIES].sort(),
    'TAXONOMY_DEFINITIONS and CATEGORIES must match exactly'
  );
});

test('system prompt carries rules, taxonomy and JSON schema', () => {
  const prompt = buildSystemPrompt();
  assert.match(prompt, /PRIMARY category/);
  assert.match(prompt, /at most 2 categories/);
  assert.match(prompt, /"Other" only when no category fits/);
  assert.match(prompt, /in English/);
  assert.match(prompt, /"results"/);
  assert.match(prompt, /"outdated"/); // freshness rule + schema field
  assert.match(prompt, /"outdated_reason"/);
  for (const cat of CATEGORIES) {
    assert.ok(prompt.includes(`- ${cat}: `), `taxonomy entry for "${cat}" missing from prompt`);
  }
});

test('repo list renders required fields and tolerates empty ones', () => {
  const repos = [
    {
      full_name: 'a/b',
      description: 'A tool.',
      language: 'Rust',
      topics: ['cli', 'devtools'],
      fork: false,
    },
    {
      full_name: 'c/d',
      description: '',
      language: null,
      topics: [],
      fork: true,
    },
  ];
  const list = buildRepoList(repos);
  assert.match(list, /1\. Name: a\/b, Description: A tool\., Language: Rust, Topics: cli, devtools, Fork: false/);
  assert.match(list, /2\. Name: c\/d, Description: N\/A, Language: N\/A, Topics: N\/A, Fork: true/);
});

test('normalizeCategory resolves exact, case and substring variants', () => {
  assert.equal(normalizeCategory('AI/ML'), 'AI/ML');
  assert.equal(normalizeCategory('  ai/ml  '), 'AI/ML');
  assert.equal(normalizeCategory('developer tools'), 'Developer Tool');
  assert.equal(normalizeCategory('completely unknown nonsense'), 'Other');
});

test('cleanCategories enforces the Other-stands-alone rule', () => {
  assert.deepEqual(cleanCategories(['Analytics', 'Other']), ['Analytics']);
  assert.deepEqual(cleanCategories(['AI/ML', 'other']), ['AI/ML']);
  assert.deepEqual(cleanCategories(['Other']), ['Other']); // standalone Other stays
  assert.deepEqual(cleanCategories(undefined), ['Other']); // missing -> fallback
  assert.deepEqual(cleanCategories(['Productivity', 'Web Framework']), ['Productivity', 'Web Framework']);
});
