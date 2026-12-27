import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseClaudeCodeFile } from '../src/adapters/claude-code.js';
import { saveConfig, getDefaultConfig } from '../src/config/providers.js';
import { prepareSessionForDistillation } from '../src/pipeline/cleaner.js';
import { dryRunDistillSession } from '../src/pipeline/distiller.js';
import { computeMerkleRoot, computeUnitFingerprints } from '../src/pipeline/fingerprint.js';
import { ExperienceVault, InvalidUnitIdError, isSafeUnitId } from '../src/storage/vault.js';
import type { ExperienceUnitBundle, PackManifest, RedactionReport, UnitMetadata } from '../src/types/schema.js';
import { startWebServer } from '../src/web/server.js';

const FIXTURE_PATH = path.resolve('test/fixtures/claude-code-sample.jsonl');

function makeSampleBundle(unitId = 'exp_20261221_test0001'): ExperienceUnitBundle {
  const session = parseClaudeCodeFile(FIXTURE_PATH);
  assert.ok(session);
  const prepared = prepareSessionForDistillation(session);
  const bundle = dryRunDistillSession(prepared);
  bundle.metadata.unit_id = unitId;
  bundle.trajectory.unit_id = unitId;
  bundle.redactionReport.unit_id = unitId;
  return bundle;
}

function sendRawHttpRequest(options: {
  port: number;
  method: string;
  reqPath: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; body: string; json: Record<string, unknown> | null }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      Host: `127.0.0.1:${options.port}`,
      ...(options.headers ?? {}),
    };
    if (options.body !== undefined) {
      headers['Content-Type'] = headers['Content-Type'] ?? 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(options.body, 'utf8'));
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.reqPath,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: Record<string, unknown> | null = null;
          try {
            parsed = JSON.parse(text) as Record<string, unknown>;
          } catch {
            // non-JSON response
          }
          resolve({ status: res.statusCode ?? 0, body: text, json: parsed });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

test('Audit #1a: ExperienceVault blocks path traversal and invalid unitIds on all operations', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mindpack-sec-vault-'));
  const vaultDir = path.join(tmpRoot, 'vault');
  const victimDir = path.join(tmpRoot, 'victim');
  const victimFile = path.join(victimDir, 'important.txt');

  try {
    fs.mkdirSync(victimDir, { recursive: true });
    fs.writeFileSync(victimFile, 'do-not-delete', 'utf8');

    const vault = new ExperienceVault(vaultDir);

    assert.equal(isSafeUnitId('exp_20261221_abcd1234'), true);
    for (const badId of [
      '',
      '.',
      '..',
      '../victim',
      '../../victim',
      '..\\victim',
      'a/b',
      'a\\b',
      'exp_1\0evil',
      'C:evil',
      'foo..bar',
      'exp_1\nnewline',
    ]) {
      assert.equal(isSafeUnitId(badId), false, `Expected isSafeUnitId(${JSON.stringify(badId)}) to be false`);
      assert.throws(() => vault.resolveUnitDir(badId), InvalidUnitIdError);
      assert.throws(() => vault.getUnitBundle(badId), InvalidUnitIdError);
      assert.throws(() => vault.deleteUnit(badId), InvalidUnitIdError);
      assert.throws(() => vault.updateUnit(badId, { review_status: 'approved' }), InvalidUnitIdError);
      assert.throws(() => vault.applyInlineRedaction(badId, 'foo', 'bar'), InvalidUnitIdError);
    }

    const evilBundle = makeSampleBundle('../../victim');
    assert.throws(() => vault.saveUnit(evilBundle), InvalidUnitIdError);

    assert.throws(
      () =>
        vault.saveTopicHandbook({
          topic_id: '../victim',
          title: 'bad',
          summary: 'bad',
          unit_ids: [],
          tags: [],
          correction_pairs_count: 0,
          handbook_markdown: '# bad',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }),
      InvalidUnitIdError,
    );

    assert.equal(fs.existsSync(victimFile), true, 'Victim file outside vault must remain untouched');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Audit #1b: Web server rejects path traversal routes and cross-origin CSRF while allowing Web UI & CLI', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mindpack-sec-web-'));
  const vaultDir = path.join(tmpHome, 'vault');
  const victimDir = path.join(tmpHome, 'victim');
  const victimFile = path.join(victimDir, 'keep.txt');
  const prevHome = process.env.MINDPACK_HOME;

  process.env.MINDPACK_HOME = tmpHome;
  fs.mkdirSync(victimDir, { recursive: true });
  fs.writeFileSync(victimFile, 'must-survive', 'utf8');

  const cfg = { ...getDefaultConfig(), vaultDir };
  saveConfig(cfg);

  const vault = new ExperienceVault(vaultDir);
  const validUnitId = 'exp_20261221_safe0001';
  const bundle = makeSampleBundle(validUnitId);
  vault.saveUnit(bundle);

  const server = startWebServer(0);
  await new Promise<void>((resolve) => {
    if (server.listening) return resolve();
    server.once('listening', resolve);
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const port = addr.port;

  try {
    // 1. Path traversal attempts on all unitId endpoints must return 400 and never touch victimDir
    const traversalChecks = [
      { method: 'GET', reqPath: '/api/vault/..%2F..%2Fvictim' },
      { method: 'PATCH', reqPath: '/api/vault/..%2F..%2Fvictim', body: JSON.stringify({ review_status: 'approved' }) },
      { method: 'DELETE', reqPath: '/api/vault/..%2F..%2Fvictim' },
      { method: 'DELETE', reqPath: '/api/vault/..%5C..%5Cvictim' },
      { method: 'DELETE', reqPath: '/api/vault/foo..bar' },
      { method: 'GET', reqPath: '/api/vault/..%2F..%2Fvictim/files' },
      {
        method: 'POST',
        reqPath: '/api/inbox/..%2F..%2Fvictim/redact-term',
        body: JSON.stringify({ rawTerm: 'secret', placeholder: '<REDACTED>' }),
      },
      { method: 'GET', reqPath: '/api/vault/exp_valid%00evil' },
      { method: 'GET', reqPath: '/api/vault/%E0%A4%A' },
    ];

    for (const check of traversalChecks) {
      const res = await sendRawHttpRequest({ port, ...check });
      assert.equal(res.status, 400, `Expected 400 for ${check.method} ${check.reqPath}, got ${res.status}`);
    }
    const dotDotRes = await sendRawHttpRequest({ port, method: 'DELETE', reqPath: '/api/vault/%2e%2e' });
    assert.ok(dotDotRes.status === 400 || dotDotRes.status === 404, `Expected 400/404 for %2e%2e, got ${dotDotRes.status}`);
    assert.equal(fs.existsSync(victimFile), true, 'Victim directory must survive traversal DELETE');

    // 2. Cross-origin CSRF & DNS rebinding checks must return 403
    const csrfCrossSite = await sendRawHttpRequest({
      port,
      method: 'DELETE',
      reqPath: `/api/vault/${validUnitId}`,
      headers: { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(csrfCrossSite.status, 403);

    const csrfOtherPort = await sendRawHttpRequest({
      port,
      method: 'POST',
      reqPath: '/api/config',
      headers: { Origin: 'http://localhost:9999' },
      body: JSON.stringify({ maxBudgetUsd: 99 }),
    });
    assert.equal(csrfOtherPort.status, 403);

    const csrfNullOrigin = await sendRawHttpRequest({
      port,
      method: 'POST',
      reqPath: '/api/config',
      headers: { Origin: 'null' },
      body: JSON.stringify({ maxBudgetUsd: 99 }),
    });
    assert.equal(csrfNullOrigin.status, 403);

    const csrfBadReferer = await sendRawHttpRequest({
      port,
      method: 'POST',
      reqPath: '/api/config',
      headers: { Referer: 'https://evil.example/attack.html' },
      body: JSON.stringify({ maxBudgetUsd: 99 }),
    });
    assert.equal(csrfBadReferer.status, 403);

    const dnsRebindHost = await sendRawHttpRequest({
      port,
      method: 'GET',
      reqPath: '/api/vault',
      headers: { Host: `evil.example:${port}` },
    });
    assert.equal(dnsRebindHost.status, 403);

    // Valid unit must still exist after all blocked CSRF attempts
    assert.ok(vault.getUnitBundle(validUnitId));

    // 3. Same-origin Web UI requests (127.0.0.1 and localhost) must succeed
    const sameOriginIp = await sendRawHttpRequest({
      port,
      method: 'PATCH',
      reqPath: `/api/vault/${validUnitId}`,
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: `http://127.0.0.1:${port}`,
        'Sec-Fetch-Site': 'same-origin',
      },
      body: JSON.stringify({ review_status: 'approved', user_approved: true }),
    });
    assert.equal(sameOriginIp.status, 200);

    const sameOriginLocalhost = await sendRawHttpRequest({
      port,
      method: 'PATCH',
      reqPath: `/api/vault/${validUnitId}`,
      headers: {
        Host: `localhost:${port}`,
        Origin: `http://localhost:${port}`,
        'Sec-Fetch-Site': 'same-origin',
      },
      body: JSON.stringify({ privacy_level: 'public' }),
    });
    assert.equal(sameOriginLocalhost.status, 200);

    // 4. CLI requests without Origin/Referer must succeed
    const cliGetFiles = await sendRawHttpRequest({
      port,
      method: 'GET',
      reqPath: `/api/vault/${validUnitId}/files`,
    });
    assert.equal(cliGetFiles.status, 200);

    const cliDelete = await sendRawHttpRequest({
      port,
      method: 'DELETE',
      reqPath: `/api/vault/${validUnitId}`,
    });
    assert.equal(cliDelete.status, 200);
    assert.equal(vault.getUnitBundle(validUnitId), null);
    assert.equal(fs.existsSync(victimFile), true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevHome === undefined) {
      delete process.env.MINDPACK_HOME;
    } else {
      process.env.MINDPACK_HOME = prevHome;
    }
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('Audit #2: Unified fingerprint formula and Merkle root stay in sync across distill, edit, inline redaction, and export', () => {
  const tmpVaultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mindpack-fp-vault-'));
  const tmpExportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mindpack-fp-export-'));
  const tmpEncExportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mindpack-fp-enc-'));

  try {
    const vault = new ExperienceVault(tmpVaultDir);

    // 1. Distillation stage
    const bundle = makeSampleBundle('exp_20261221_fp0001');
    const expectedDistilledFp = computeUnitFingerprints({
      title: bundle.metadata.title,
      summary: bundle.metadata.public_preview.summary,
      experienceMarkdown: bundle.experienceMarkdown,
      skillMarkdown: bundle.skillMarkdown,
      trajectory: bundle.trajectory,
    });
    assert.equal(bundle.metadata.fingerprints.canonical_content_hash, expectedDistilledFp.canonical_content_hash);
    assert.equal(bundle.metadata.fingerprints.simhash64, expectedDistilledFp.simhash64);

    // Two units with different unit_ids but identical content share exact canonical_content_hash
    const cloned = makeSampleBundle('exp_20261221_fp0002');
    const fpCloned = computeUnitFingerprints({
      title: cloned.metadata.title,
      summary: cloned.metadata.public_preview.summary,
      experienceMarkdown: cloned.experienceMarkdown,
      skillMarkdown: cloned.skillMarkdown,
      trajectory: cloned.trajectory,
    });
    assert.equal(fpCloned.canonical_content_hash, expectedDistilledFp.canonical_content_hash);

    vault.saveUnit(bundle);
    const manifestAfterSave = JSON.parse(fs.readFileSync(vault.manifestPath, 'utf8')) as PackManifest;
    assert.equal(
      manifestAfterSave.integrity.pack_merkle_root,
      computeMerkleRoot([expectedDistilledFp.canonical_content_hash]),
    );

    // 2. Edit via updateUnit
    const editedExperience = `${bundle.experienceMarkdown}\n\nAdditional troubleshooting detail: visit https://ops.internal-demo.io via 112.48.155.27 for ProjectSecretX.`;
    const editedSkill = `${bundle.skillMarkdown}\n2. Verify encoding flags before extraction.`;
    const updated = vault.updateUnit(bundle.metadata.unit_id, {
      experienceMarkdown: editedExperience,
      skillMarkdown: editedSkill,
      review_status: 'approved',
      user_approved: true,
    });
    assert.ok(updated);
    const expectedEditFp = computeUnitFingerprints({
      title: updated.metadata.title,
      summary: updated.metadata.public_preview.summary,
      experienceMarkdown: updated.experienceMarkdown,
      skillMarkdown: updated.skillMarkdown,
      trajectory: updated.trajectory,
    });
    assert.notEqual(updated.metadata.fingerprints.canonical_content_hash, expectedDistilledFp.canonical_content_hash);
    assert.equal(updated.metadata.fingerprints.canonical_content_hash, expectedEditFp.canonical_content_hash);
    assert.equal(updated.metadata.fingerprints.simhash64, expectedEditFp.simhash64);

    const manifestAfterEdit = JSON.parse(fs.readFileSync(vault.manifestPath, 'utf8')) as PackManifest;
    assert.equal(
      manifestAfterEdit.integrity.pack_merkle_root,
      computeMerkleRoot([expectedEditFp.canonical_content_hash]),
    );
    assert.notEqual(manifestAfterEdit.integrity.pack_merkle_root, manifestAfterSave.integrity.pack_merkle_root);

    // 3. Inline redaction via applyInlineRedaction
    const redacted = vault.applyInlineRedaction(bundle.metadata.unit_id, 'ProjectSecretX', '<REDACTED_CUSTOM_1>');
    assert.ok(redacted);
    const expectedInlineFp = computeUnitFingerprints({
      title: redacted.metadata.title,
      summary: redacted.metadata.public_preview.summary,
      experienceMarkdown: redacted.experienceMarkdown,
      skillMarkdown: redacted.skillMarkdown,
      trajectory: redacted.trajectory,
    });
    assert.notEqual(redacted.metadata.fingerprints.canonical_content_hash, expectedEditFp.canonical_content_hash);
    assert.equal(redacted.metadata.fingerprints.canonical_content_hash, expectedInlineFp.canonical_content_hash);
    assert.equal(redacted.metadata.fingerprints.simhash64, expectedInlineFp.simhash64);

    const manifestAfterInline = JSON.parse(fs.readFileSync(vault.manifestPath, 'utf8')) as PackManifest;
    assert.equal(
      manifestAfterInline.integrity.pack_merkle_root,
      computeMerkleRoot([expectedInlineFp.canonical_content_hash]),
    );

    // 4a. Plaintext shareable export with generalization
    const expPlain = vault.exportShareablePack(tmpExportDir, { generalizeForSharing: true });
    const exportedVault = new ExperienceVault(tmpExportDir);
    const exportedBundle = exportedVault.getUnitBundle(bundle.metadata.unit_id);
    assert.ok(exportedBundle);
    const expectedExportFp = computeUnitFingerprints({
      title: exportedBundle.metadata.title,
      summary: exportedBundle.metadata.public_preview.summary,
      experienceMarkdown: exportedBundle.experienceMarkdown,
      skillMarkdown: exportedBundle.skillMarkdown,
      trajectory: exportedBundle.trajectory,
    });
    assert.notEqual(exportedBundle.metadata.fingerprints.canonical_content_hash, expectedInlineFp.canonical_content_hash);
    assert.equal(exportedBundle.metadata.fingerprints.canonical_content_hash, expectedExportFp.canonical_content_hash);
    assert.equal(exportedBundle.metadata.fingerprints.simhash64, expectedExportFp.simhash64);
    assert.equal(
      expPlain.manifest.integrity.pack_merkle_root,
      computeMerkleRoot([expectedExportFp.canonical_content_hash]),
    );

    // 4b. Encrypted shareable export also updates fingerprints & Merkle root consistently
    const expEnc = vault.exportShareablePack(tmpEncExportDir, {
      generalizeForSharing: true,
      passphrase: 'export-secret-passphrase',
    });
    const encMeta = JSON.parse(
      fs.readFileSync(path.join(tmpEncExportDir, 'units', bundle.metadata.unit_id, 'unit.json'), 'utf8'),
    ) as UnitMetadata;
    assert.equal(encMeta.fingerprints.canonical_content_hash, expectedExportFp.canonical_content_hash);
    assert.equal(encMeta.fingerprints.simhash64, expectedExportFp.simhash64);
    assert.ok(encMeta.fingerprints.encrypted_blob_hash?.startsWith('sha256:'));
    assert.equal(
      expEnc.manifest.integrity.pack_merkle_root,
      computeMerkleRoot([expectedExportFp.canonical_content_hash]),
    );
  } finally {
    fs.rmSync(tmpVaultDir, { recursive: true, force: true });
    fs.rmSync(tmpExportDir, { recursive: true, force: true });
    fs.rmSync(tmpEncExportDir, { recursive: true, force: true });
  }
});

test('Audit #3: Recursive leaf-only trajectory redaction survives quotes, backslashes, and key-name collisions', () => {
  const tmpVaultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mindpack-json-vault-'));
  const tmpExportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mindpack-json-export-'));

  try {
    const vault = new ExperienceVault(tmpVaultDir);
    const bundle = makeSampleBundle('exp_20261221_json0001');
    bundle.trajectory.pruned_trajectory = [
      {
        step: 1,
        role: 'user',
        intent_or_action: 'report_issue',
        summary: 'summary mentions "Acme\\Secret" and https://app.acme-internal.io/path',
      },
    ];
    bundle.trajectory.correction_pairs = [
      {
        pair_id: 'corr_01',
        turn_index_original: 2,
        category: 'wrong_root_cause_fix',
        context_summary: 'context has summary and "Acme\\Secret"',
        rejected_action: { role: 'assistant', summary: 'Used raw key sk-proj-1234567890abcdefghijklmnop' },
        human_intervention: { role: 'user', critique: 'Do not use "Acme\\Secret" in summary' },
        chosen_action: { role: 'assistant', summary: 'Switched to safe config' },
        value_score: 0.95,
      },
    ];
    vault.saveUnit(bundle);

    // 1. Inline redaction with placeholder containing quotes and backslashes must not crash
    const afterQuotePlaceholder = vault.applyInlineRedaction(
      bundle.metadata.unit_id,
      '"Acme\\Secret"',
      '<REDACTED_"QUOTE"\\SLASH>',
    );
    assert.ok(afterQuotePlaceholder);
    assert.ok(afterQuotePlaceholder.trajectory.pruned_trajectory[0].summary.includes('<REDACTED_"QUOTE"\\SLASH>'));
    assert.equal(afterQuotePlaceholder.trajectory.pruned_trajectory[0].summary.includes('"Acme\\Secret"'), false);

    // 2. Inline redaction matching JSON key name ("summary") must NOT corrupt object keys
    const afterKeyCollision = vault.applyInlineRedaction(bundle.metadata.unit_id, 'summary', '<MASKED_WORD>');
    assert.ok(afterKeyCollision);
    assert.equal('summary' in afterKeyCollision.trajectory.pruned_trajectory[0], true);
    assert.equal('context_summary' in afterKeyCollision.trajectory.correction_pairs[0], true);
    assert.equal('summary' in afterKeyCollision.trajectory.correction_pairs[0].rejected_action, true);
    assert.ok(afterKeyCollision.trajectory.pruned_trajectory[0].summary.includes('<MASKED_WORD>'));

    // 3. Shareable export generalizes string leaves in trajectory without corrupting JSON structure
    vault.exportShareablePack(tmpExportDir, {
      generalizeForSharing: true,
      customTerms: ['"QUOTE"\\SLASH'],
    });
    const exportedVault = new ExperienceVault(tmpExportDir);
    const exported = exportedVault.getUnitBundle(bundle.metadata.unit_id);
    assert.ok(exported);
    assert.equal(exported.trajectory.pruned_trajectory[0].summary.includes('app.acme-internal.io'), false);
    assert.equal(
      exported.trajectory.correction_pairs[0].rejected_action.summary.includes('sk-proj-1234567890'),
      false,
    );
    assert.equal(exported.trajectory.pruned_trajectory[0].role, 'user');
    assert.equal(exported.trajectory.correction_pairs[0].pair_id, 'corr_01');
  } finally {
    fs.rmSync(tmpVaultDir, { recursive: true, force: true });
    fs.rmSync(tmpExportDir, { recursive: true, force: true });
  }
});

test('Audit #4: exportShareablePack accumulates by_category, merges rules_triggered across all 5 surfaces, and keeps totals exact', () => {
  const tmpVaultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mindpack-rep-vault-'));
  const tmpExportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mindpack-rep-export-'));

  try {
    const vault = new ExperienceVault(tmpVaultDir);
    const bundle = makeSampleBundle('exp_20261221_rep0001');

    // Seed baseline redactionReport with existing email & api_key counts
    bundle.redactionReport = {
      schema_version: '0.1',
      unit_id: bundle.metadata.unit_id,
      privacy_gate_passed: true,
      user_reviewed: true,
      summary: {
        total_redactions: 3,
        by_category: {
          email: 2,
          api_key: 1,
        },
      },
      rules_triggered: [
        {
          rule_id: 'PII_EMAIL',
          category: 'email',
          placeholder: '<REDACTED_EMAIL_1>',
          count: 2,
          action: 'masked',
        },
        {
          rule_id: 'SECRET_OPENAI_OR_SK_KEY',
          category: 'api_key',
          placeholder: '<REDACTED_API_KEY_1>',
          count: 1,
          action: 'masked',
        },
      ],
    };
    bundle.metadata.privacy.redactions_count = 3;

    // Place redactable items across ALL 5 surfaces: title, summary, experience, skill, trajectory
    bundle.metadata.title = 'Proxy fix for 112.48.155.27';
    bundle.metadata.public_preview.summary = 'Fix gateway at https://portal.mycorp-secret.io';
    bundle.experienceMarkdown = '# Fix\nContact bob@acme.io and proxy 112.48.155.27 via nginx';
    bundle.skillMarkdown = '# Skill\nNotify carol@acme.io for ProjectOmega rollout.';
    bundle.trajectory.pruned_trajectory = [
      {
        step: 1,
        role: 'user',
        intent_or_action: 'debug',
        summary: 'Hit https://api.mycorp-secret.io for ProjectOmega',
      },
    ];
    bundle.trajectory.correction_pairs = [];
    bundle.trajectory.outcome.verification_signals = [];

    vault.saveUnit(bundle);

    vault.exportShareablePack(tmpExportDir, {
      generalizeForSharing: true,
      customTerms: ['ProjectOmega'],
    });

    const exportedReport = JSON.parse(
      fs.readFileSync(path.join(tmpExportDir, 'units', bundle.metadata.unit_id, 'redaction_report.json'), 'utf8'),
    ) as RedactionReport;
    const exportedMeta = JSON.parse(
      fs.readFileSync(path.join(tmpExportDir, 'units', bundle.metadata.unit_id, 'unit.json'), 'utf8'),
    ) as UnitMetadata;

    // Verify accumulated counts (old + new across all 5 surfaces)
    assert.equal(exportedReport.summary.by_category.email, 4, 'email: 2 base + 1 exp + 1 skill');
    assert.equal(exportedReport.summary.by_category.api_key, 1, 'api_key: 1 preserved from base');
    assert.equal(exportedReport.summary.by_category.public_ip, 2, 'public_ip: 1 title + 1 exp');
    assert.equal(exportedReport.summary.by_category.business_domain, 2, 'business_domain: 1 summary + 1 trajectory');
    assert.equal(exportedReport.summary.by_category.custom_sensitive, 2, 'custom_sensitive: 1 skill + 1 trajectory');

    // Verify totals match both by_category sum and rules_triggered sum
    const categorySum = Object.values(exportedReport.summary.by_category).reduce((a, b) => a + b, 0);
    const rulesSum = exportedReport.rules_triggered.reduce((a, r) => a + r.count, 0);
    assert.equal(exportedReport.summary.total_redactions, 11);
    assert.equal(exportedReport.summary.total_redactions, categorySum);
    assert.equal(exportedReport.summary.total_redactions, rulesSum);
    assert.equal(exportedMeta.privacy.redactions_count, exportedReport.summary.total_redactions);

    // Verify rules_triggered has no duplicate (rule_id, placeholder) pairs
    const keys = exportedReport.rules_triggered.map((r) => `${r.rule_id}\0${r.placeholder}`);
    assert.equal(new Set(keys).size, keys.length, 'rules_triggered should be merged by (rule_id, placeholder)');

    // Verify merged email rule accumulated into single entry (count 4)
    const emailRule = exportedReport.rules_triggered.find(
      (r) => r.rule_id === 'PII_EMAIL' && r.placeholder === '<REDACTED_EMAIL_1>',
    );
    assert.ok(emailRule);
    assert.equal(emailRule.count, 4);
  } finally {
    fs.rmSync(tmpVaultDir, { recursive: true, force: true });
    fs.rmSync(tmpExportDir, { recursive: true, force: true });
  }
});

test('Selected exports keep consent and recompute legacy fingerprints without changing the vault', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mindpack-selected-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const vault = new ExperienceVault(path.join(root, 'original'));
  const id = 'exp_legacy';
  for (const unitId of [id, 'exp_no_consent', 'exp_unselected', 'exp_failed_review']) {
    const unit = makeSampleBundle(unitId);
    unit.metadata.review_status = 'approved';
    unit.metadata.privacy.level = 'shareable_redacted';
    unit.metadata.privacy.user_approved = unitId !== 'exp_no_consent';
    unit.redactionReport.privacy_gate_passed = unitId !== 'exp_failed_review';
    unit.metadata.source_ref.session_id = 'local-session';
    unit.metadata.source_ref.source_file_hash = 'local-file';
    unit.metadata.public_preview.summary = 'LocalProjectAlpha notes';
    vault.saveUnit(unit);
  }
  const before = vault.getUnitBundle(id);
  for (const generalizeForSharing of [true, false]) {
    const out = path.join(root, generalizeForSharing ? 'generalized' : 'plain');
    const { exportedUnits, manifest } = vault.exportShareablePack(out, {
      selected: new Set([id, 'exp_no_consent', 'exp_failed_review']),
      onlyApproved: true,
      generalizeForSharing,
      customTerms: ['LocalProjectAlpha'],
    });
    const exported = new ExperienceVault(out);
    assert.equal(exportedUnits, 1);
    assert.deepEqual(exported.listUnits().map((u) => u.unit_id), [id]);
    const bundle = exported.getUnitBundle(id);
    assert.ok(bundle);
    const { metadata, experienceMarkdown, skillMarkdown, trajectory } = bundle;
    assert.equal(metadata.source_ref.session_id, '');
    assert.equal(metadata.source_ref.source_file_hash, '');
    assert.equal(metadata.public_preview.summary.includes('LocalProjectAlpha'), !generalizeForSharing);
    const expected = computeUnitFingerprints({
      title: metadata.title,
      summary: metadata.public_preview.summary,
      experienceMarkdown,
      skillMarkdown,
      trajectory,
    });
    assert.deepEqual(metadata.fingerprints, { ...expected, encrypted_blob_hash: null });
    assert.equal(manifest.integrity.pack_merkle_root, computeMerkleRoot([expected.canonical_content_hash]));
  }
  assert.deepEqual(vault.getUnitBundle(id), before);
});
