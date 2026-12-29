// Pure unit tests: redaction, time/path helpers, zstd guard, short-index, metadata sync, and doctor checks.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { redactSecrets, cleanInjectedNoise, toIsoTime, inferRepo, safeSliceStart, extractFileMentions } from '../src/redact.mjs';
import { decodeMultiFrameZstd } from '../src/ingest.mjs';
import { loadConfig, expandHome } from '../src/config.mjs';
import { buildShortTokens, shortTermToken } from '../src/short-index.mjs';
import { runDoctor } from '../src/doctor.mjs';
import { REPO_ROOT, buildSampleMultiZstd } from './helpers.mjs';

test('secret redaction covers passwords, URLs, JWTs, PEM blocks, and stays O(n)', () => {
  assert.match(redactSecrets('密码：SuperSecret123'), /\[REDACTED\]/);
  assert.match(redactSecrets('密钥＝MyKey987654321'), /\[REDACTED\]/);
  assert.match(redactSecrets('postgres://admin:P@ssw0rd99@127.0.0.1:5432/db'), /postgres:\/\/admin:\[REDACTED\]@127\.0\.0\.1/);
  assert.match(redactSecrets('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'), /\[REDACTED_JWT\]/);
  assert.match(redactSecrets('-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA...\n-----END RSA PRIVATE KEY-----'), /\[REDACTED_PRIVATE_KEY\]/);

  const tRe = Date.now();
  redactSecrets(('-----BEGIN PRIVATE KEY-----' + 'A'.repeat(200)).repeat(2000));
  redactSecrets(('-----BEGIN PRIVATE KEY-----' + 'A'.repeat(200)).repeat(2000) + '-----END PRIVATE KEY-----');
  assert.ok(Date.now() - tRe < 200, 'Private key scanner must remain strictly single-pass O(n)');

  const pemSample = 'line1\n-----BEGIN RSA PRIVATE KEY-----\nAAAAB3NzaC1yc2EAAAADAQAB\nBBBBDQYJKoZIhvcNAQEL\n-----END RSA PRIVATE KEY-----\nline6';
  const pemRedacted = redactSecrets(pemSample);
  assert.ok(pemRedacted.includes('[REDACTED_PRIVATE_KEY]'));
  assert.equal(pemRedacted.split('\n').length, pemSample.split('\n').length, 'Multi-line secret redaction must preserve line count');
  assert.equal(pemRedacted.split('\n')[5], 'line6', 'Content after a redacted PEM block must stay on the same line number');
});

test('noise cleaning, safe UTF-16 slicing, file mentions, time normalization, and repo inference', () => {
  assert.equal(cleanInjectedNoise('<USER_REQUEST>hello</USER_REQUEST>'), 'hello');
  assert.equal(cleanInjectedNoise('before <USER_REQUEST>mid</USER_REQUEST> after'), 'before mid after');
  assert.equal(safeSliceStart('a🚀b', 2), 'a');

  assert.deepEqual(extractFileMentions('see https://github.com/org/repo/pull/1'), []);
  assert.ok(extractFileMentions('edited src/mcp-server.mjs').includes('src/mcp-server.mjs'));

  assert.equal(toIsoTime(1700000000), '2023-11-14T22:13:20.000Z');
  assert.equal(toIsoTime(1700000000000), '2023-11-14T22:13:20.000Z');
  assert.equal(toIsoTime(1700000000000000), '2023-11-14T22:13:20.000Z');
  assert.equal(toIsoTime(1700000000000000000), '2023-11-14T22:13:20.000Z');
  assert.equal(toIsoTime('not-a-date'), '');

  const repoOpts = { knownRepos: ['payments-api', 'web-console'], repoAliases: { 'pay-wiki': 'payments-api' } };
  assert.equal(inferRepo('/vault/05_Projects/pay-wiki', '', repoOpts), 'payments-api');
  assert.notEqual(inferRepo('/vault/02_Distilled/concepts/retry-policy.md', '', repoOpts), 'retry-policy.md');
});

test('multi-frame zstd decoder enforces magic check and bomb guard', () => {
  const multiZstd = buildSampleMultiZstd();
  const dec = decodeMultiFrameZstd(multiZstd);
  assert.equal(dec.okFrames, 3);
  assert.equal(dec.failedFrames, 0);
  assert.throws(() => decodeMultiFrameZstd(Buffer.from('plain text')));
  assert.throws(() => decodeMultiFrameZstd(multiZstd, 20), /safety limit/i, 'zstd bomb limit must reject oversized output');
});

test('config path expansion, zero-KB starter config, and metadata synchronization', () => {
  assert.equal(expandHome('./data/mem.db', path.resolve('/opt/lm')), path.resolve('/opt/lm/data/mem.db'));

  const starterCfg = loadConfig(path.join(REPO_ROOT, 'config.example.json'));
  assert.deepEqual(starterCfg.knowledgeBases, [], 'config.example.json should default knowledgeBases to []');

  const pkgMeta = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const srvMeta = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'server.json'), 'utf8'));
  assert.equal(pkgMeta.version, srvMeta.version, 'package.json and server.json versions must match');
  assert.equal(pkgMeta.version, srvMeta.packages[0].version, 'server.json packages[0].version must match package.json');
  assert.match(pkgMeta.description, /cursor/i, 'package.json description should mention Cursor');
  assert.ok(pkgMeta.keywords.includes('cursor'), 'package.json keywords should include cursor');
  assert.ok(pkgMeta.scripts.doctor, 'package.json scripts should include doctor');
  assert.match(srvMeta.description, /7 agents/i, 'server.json description should reflect 7 agents');
  const srvEnvNames = new Set((srvMeta.packages[0].environmentVariables || []).map((e) => e.name));
  assert.ok(srvEnvNames.has('LOCAL_MEMORY_STRICT_REPO'), 'server.json should declare LOCAL_MEMORY_STRICT_REPO');
  assert.ok(srvEnvNames.has('LOCAL_MEMORY_DEFAULT_REPO'), 'server.json should declare LOCAL_MEMORY_DEFAULT_REPO');
});

test('short-term bigram index helpers normalize letters/digits and reject symbols', () => {
  const sTok = buildShortTokens('中A混排 ж!', 'Foo-Bar');
  const sTokList = sTok.split(' ');
  for (const tok of ['中', '中a', '混', 'ж', 'fo', 'oo', 'ba', 'ar']) {
    assert.ok(sTokList.includes(tok), `buildShortTokens should include "${tok}", got: ${sTok}`);
  }
  for (const tok of ['ab', 'o-b']) {
    assert.ok(!sTokList.includes(tok), `punctuation/whitespace must not create cross-boundary tokens: ${tok}`);
  }
  assert.ok(sTokList.every((t) => /^[\p{L}\p{N}]{1,2}$/u.test(t)), 'Every short-index token must be 1-2 word characters');
  assert.equal(shortTermToken('中A'), '中a', 'short terms are lowercased for case-insensitive matching');
  assert.equal(shortTermToken('Ж'), 'ж');
  assert.equal(shortTermToken('风'), '风');
  assert.equal(shortTermToken('中!'), null, 'symbol-containing short terms must fall back to the scan path');
  assert.equal(shortTermToken('abc'), null, '>=3 char terms belong to trigram FTS');
  assert.equal(buildShortTokens('!!!'), '', 'text with no word characters yields no tokens');
});

test('doctor handles multi-candidate sessionsDirs, non-dir paths, and non-ENOENT errors', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lm-doctor-unit-'));
  try {
    const existingDir = path.join(tmp, 'qoder-existing');
    fs.mkdirSync(existingDir, { recursive: true });
    const notADir = path.join(tmp, 'not-a-dir.txt');
    fs.writeFileSync(notADir, 'placeholder');
    const baseCfg = {
      configPath: '',
      dbPath: path.join(tmp, 'memory.db'),
      knowledgeBases: [],
      extraNoteDirs: [],
      extraNoteFiles: [],
      enabledTools: ['qoder'],
    };

    const oneOk = runDoctor({
      ...baseCfg,
      toolPaths: { qoder: { sessionsDirs: [existingDir, path.join(tmp, 'absent-qoder')], noteDirs: [], noteFiles: [] } },
    });
    assert.equal(oneOk.checks.find((c) => c.id === 'tools').status, 'ok');

    const allMissing = runDoctor({
      ...baseCfg,
      toolPaths: { qoder: { sessionsDirs: [path.join(tmp, 'miss-1'), path.join(tmp, 'miss-2')], noteDirs: [], noteFiles: [] } },
    });
    assert.equal(allMissing.checks.find((c) => c.id === 'tools').status, 'warn');

    const badExisting = runDoctor({
      ...baseCfg,
      toolPaths: { qoder: { sessionsDirs: [existingDir, notADir], noteDirs: [], noteFiles: [] } },
    });
    assert.equal(badExisting.checks.find((c) => c.id === 'tools').status, 'warn', 'Existing unreadable/non-dir sessionsDir must still warn');

    if (process.platform !== 'win32') {
      const enotdirDoc = runDoctor({
        ...baseCfg,
        toolPaths: { qoder: { sessionsDirs: [existingDir, path.join(notADir, 'sub')], noteDirs: [], noteFiles: [] } },
      });
      assert.equal(enotdirDoc.checks.find((c) => c.id === 'tools').status, 'warn', 'Non-ENOENT stat failure (e.g. ENOTDIR/EACCES) must still warn');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
