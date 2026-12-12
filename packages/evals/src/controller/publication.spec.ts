import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  copyFile,
  mkdir,
  readFile,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { buildCampaignReport } from '../core/campaign-report.ts';
import { campaignFixture } from '../core/campaign.test-helper.ts';
import { campaignExperiment, createCampaign } from '../core/campaign.ts';
import { canonicalTestDirectory } from '../core/directory.test-helper.ts';
import { apiPricingIdentity } from '../core/estimated-cost.ts';
import { contentIdentity } from '../core/identity.ts';
import { RunStore } from '../core/run-store.ts';
import { sha256 } from '../core/snapshot.ts';
import type { BankRevision } from '../core/task-bank.ts';
import {
  campaignReportInputs,
  type CampaignSourceIndex,
  reanalyseCampaignReport,
  writeCampaignReport,
} from './campaign-report.ts';
import { publicCampaign, readCampaignPublication } from './publication.ts';
import { bindRunBudget } from './run-budget.ts';

test('campaign public projection retains missing models and omits private injected fields', () => {
  const { campaign: c, fixed } = campaignFixture();
  const original = buildCampaignReport(c, 'development', [], fixed);
  const { identity: _index, ...body } = original;
  const report = {
    ...body,
    privateEvidence: '/fictional/hidden',
    identity: contentIdentity({
      ...body,
      privateEvidence: '/fictional/hidden',
    }),
  };
  const publicData = publicCampaign(report);
  assert.equal(publicData.models.length, 3);
  assert.ok(publicData.models.every((m) => m.status === 'missing'));
  assert.ok(publicData.models.every((m) => m.planned === 102));
  const declined = buildCampaignReport(c, 'development', [], fixed, undefined, [
    c.profiles[0]!.id,
  ]);
  assert.equal(publicCampaign(declined).models[0]!.status, 'not_admitted');
  assert.ok(!JSON.stringify(publicData).includes('fictional'));
  const altered = structuredClone(original);
  altered.models[0]!.profile.displayName = '/fictional/private-label';
  const { identity: _id, ...b } = altered;
  altered.identity = contentIdentity(b);
  assert.throws(() => publicCampaign(altered), /profile/);
});

const adapter = new URL(
  '../../../../scripts/docs/export-evals-campaign.ts',
  import.meta.url,
).href;
const invocation =
  'const {readCampaignPublication}=await import(process.argv[1]);process.stdout.write(JSON.stringify(await readCampaignPublication(process.argv[2],process.argv[3])));';
async function readViaPublisher(output: string, indexHash: string) {
  const child = await promisify(execFile)(process.execPath, [
    '--input-type=module',
    '-e',
    invocation,
    adapter,
    output,
    indexHash,
  ]);
  return JSON.parse(child.stdout) as unknown;
}

async function writeCampaignFixture(
  directory: string,
  revision: BankRevision = 'v2',
) {
  const { campaign } = campaignFixture(revision);
  const anchor = {
    ledger: path.join(directory, 'budget.jsonl'),
    prefixBytes: 0,
    prefixSha256: sha256(''),
  };
  const {
    id: _id,
    version: _version,
    commonContractId: _common,
    orderingVersion: _order,
    ...input
  } = campaign;
  const frozen = createCampaign({
    ...input,
    budgetAnchorId: contentIdentity(anchor),
  });
  await writeFile(anchor.ledger, '');
  await writeFile(
    path.join(directory, 'budget-anchor.json'),
    JSON.stringify(anchor),
  );
  const campaignFile = path.join(directory, 'campaign.json');
  await writeFile(campaignFile, JSON.stringify(frozen));
  return {
    original: campaign,
    campaign: frozen,
    campaignFile,
    budgetFile: anchor.ledger,
  };
}

test('bound publication readers retain historical and current bank identities', async (t) => {
  const root = await canonicalTestDirectory(t, 'eval-bank-readers-');
  const bankIds = new Set<string>();
  for (const revision of ['v1', 'v2', 'v2.1', 'v2.2'] as const) {
    const directory = path.join(root, revision);
    await mkdir(directory);
    const { original, campaignFile } = await writeCampaignFixture(
      directory,
      revision,
    );
    const output = path.join(directory, 'report');
    const result = await writeCampaignReport(
      campaignFile,
      'development',
      [],
      output,
    );
    const data = await readCampaignPublication(
      output,
      result.sourceIndexSha256,
    );
    assert.equal(data.bankRevision, revision);
    assert.equal(data.bankId, original.bank.id);
    bankIds.add(data.bankId);
    assert.deepEqual(
      await readViaPublisher(output, result.sourceIndexSha256),
      data,
    );
  }
  assert.equal(bankIds.size, 4);
});

test('publication is bound to campaign, raw journal, budget prefix and calculation before projection', async (t) => {
  const root = await canonicalTestDirectory(t, 'eval-bound-publication-');
  const {
    campaign: c,
    campaignFile,
    budgetFile,
  } = await writeCampaignFixture(root);
  const profile = c.profiles[0]!;
  const store = new RunStore(
    path.join(root, 'run'),
    campaignExperiment(c, profile.id, 'smoke'),
  );
  await writeFile(path.join(store.directory, 'attempts.jsonl'), '');
  await bindRunBudget(store, budgetFile);
  store.startNext();
  const admissionFile = path.join(root, 'smoke-admissions.json');
  await writeFile(
    admissionFile,
    JSON.stringify(
      c.profiles.map((p) => ({
        profileId: p.id,
        status: p.id === profile.id ? 'admitted' : 'not_admitted',
      })),
    ),
  );
  const output = path.join(root, 'report');
  const writeSmokeReport = (directory: string) =>
    writeCampaignReport(
      campaignFile,
      'smoke',
      [{ profileId: profile.id, directory: store.directory, budgetFile }],
      directory,
    );
  const result = await writeSmokeReport(output);
  const readOriginal = () =>
    readCampaignPublication(output, result.sourceIndexSha256);
  const data = await readOriginal();
  assert.equal(data.models.filter((m) => m.report !== null).length, 1);
  assert.deepEqual(
    await readViaPublisher(output, result.sourceIndexSha256),
    data,
  );
  // Exercise the real root publisher in a disposable checkout, never the site's real results.
  const repo = fileURLToPath(new URL('../../../../', import.meta.url));
  const publisherRoot = path.join(root, 'publisher');
  const publisherDirectory = path.join(publisherRoot, 'scripts', 'docs');
  const publicRoot = path.join(
    publisherRoot,
    'docs',
    '.vitepress',
    'theme',
    'evals-campaigns',
  );
  await mkdir(publisherDirectory, { recursive: true });
  await mkdir(publicRoot, { recursive: true });
  await mkdir(path.join(publisherRoot, 'packages'));
  await writeFile(
    path.join(publisherRoot, 'package.json'),
    '{"type":"module"}',
  );
  await symlink(
    path.join(repo, 'packages', 'evals'),
    path.join(publisherRoot, 'packages', 'evals'),
    'dir',
  );
  await symlink(
    path.join(repo, 'node_modules'),
    path.join(publisherRoot, 'node_modules'),
    'dir',
  );
  const publisher = path.join(publisherDirectory, 'export-evals-campaign.ts');
  await copyFile(fileURLToPath(adapter), publisher);
  const publicIndex = path.join(publicRoot, '../evals-campaigns.json');
  await writeFile(publicIndex, '{"schemaVersion":2,"campaigns":[]}');
  const publishInvocation =
    'const {exportCampaign}=await import(process.argv[1]);await exportCampaign(process.argv[2],process.argv[3],process.argv[4]);';
  const publish = (
    reportDirectory: string,
    indexHash: string,
    reportId: string,
  ) =>
    promisify(execFile)(process.execPath, [
      '--input-type=module',
      '-e',
      publishInvocation,
      pathToFileURL(publisher).href,
      reportDirectory,
      indexHash,
      path.join(publicRoot, `${c.id}-smoke-${reportId}.json`),
    ]);
  await publish(output, result.sourceIndexSha256, result.reportIdentity);
  await publish(output, result.sourceIndexSha256, result.reportIdentity);
  const later = path.join(root, 'later-report');
  const laterResult = await writeSmokeReport(later);
  assert.notEqual(laterResult.reportIdentity, result.reportIdentity);
  await publish(
    later,
    laterResult.sourceIndexSha256,
    laterResult.reportIdentity,
  );
  assert.equal(
    JSON.parse(await readFile(publicIndex, 'utf8')).campaigns.length,
    2,
  );
  const firstSnapshot = path.join(
    publicRoot,
    `${c.id}-smoke-${result.reportIdentity}.json`,
  );
  const originalSnapshot = await readFile(firstSnapshot);
  await writeFile(firstSnapshot, 'edited');
  await assert.rejects(
    publish(output, result.sourceIndexSha256, result.reportIdentity),
  );
  await writeFile(firstSnapshot, originalSnapshot);

  // Reanalyse an archived calculator's frozen prefixes, without trusting its
  // report merely because the caller supplies a correct byte hash.
  const indexFile = path.join(output, 'source-index.json');
  const current = JSON.parse(
    await readFile(indexFile, 'utf8'),
  ) as CampaignSourceIndex;
  async function archive(
    directory: string,
    body: Omit<CampaignSourceIndex, 'identity' | 'reportSha256'>,
    pricingIdentity?: string,
  ) {
    await mkdir(directory);
    const identity = contentIdentity(body);
    const report = buildCampaignReport(
      c,
      'smoke',
      await campaignReportInputs(c, body, pricingIdentity),
      identity,
      undefined,
      c.profiles.slice(1).map((p) => p.id),
    );
    const reportFile = path.join(directory, 'report.json');
    const indexFile = path.join(directory, 'source-index.json');
    async function save(value: typeof report) {
      const bytes = JSON.stringify(value);
      const index = JSON.stringify({
        ...body,
        identity,
        reportSha256: sha256(bytes),
      });
      await writeFile(reportFile, bytes);
      await writeFile(indexFile, index);
      return { bytes, index, hash: sha256(index) };
    }
    const original = await save(report);
    async function assertUnchanged() {
      assert.equal(await readFile(reportFile, 'utf8'), original.bytes);
      assert.equal(await readFile(indexFile, 'utf8'), original.index);
    }
    return { report, hash: original.hash, save, assertUnchanged };
  }

  const { identity: _identity, reportSha256: _reportHash, ...source } = current;
  const { measurementVersion: _measurements, ...legacyBody } = source;
  const legacyDirectory = path.join(root, 'legacy-report');
  const legacy = await archive(legacyDirectory, {
    ...legacyBody,
    calculationDigest: contentIdentity('archived calculator'),
  });
  await assert.rejects(
    readCampaignPublication(legacyDirectory, legacy.hash),
    /Calculation source/,
  );
  const reanalysedDirectory = path.join(root, 'reanalysed');
  await assert.rejects(
    reanalyseCampaignReport(
      legacyDirectory,
      sha256('wrong'),
      reanalysedDirectory,
    ),
    /integrity/,
  );
  const recalculated = await reanalyseCampaignReport(
    legacyDirectory,
    legacy.hash,
    reanalysedDirectory,
  );
  const measured = await readCampaignPublication(
    reanalysedDirectory,
    recalculated.sourceIndexSha256,
  );
  const measuredReport = measured.models[0]!.report!;
  const measurements = measuredReport.measurements!;
  assert.equal(measurements.main.all.agentMs.mean, null);
  assert.equal(measurements.main.all.apiEquivalentUsd.total, null);
  assert.equal(measured.models[1]!.report, null);
  assert.equal(measurements.version, 2);
  assert.equal(measuredReport.tasks[0]!.measurements!.inputTokens!.mean, null);
  await legacy.assertUnchanged();

  // A price-table update must first reproduce already-measured historical
  // reports at their original rates, then attach the current rates separately.
  const pricedDirectory = path.join(root, 'historical-priced-report');
  const priced = await archive(
    pricedDirectory,
    {
      ...source,
      measurementVersion: 1,
      calculationDigest: contentIdentity('archived Terra-only calculator'),
    },
    '2cd329737e95f450ecd7b12a44c39f2ea895c143b0a249c9a3e6d2c014412d85',
  );
  const repricedDirectory = path.join(root, 'repriced-report');
  const repriced = await reanalyseCampaignReport(
    pricedDirectory,
    priced.hash,
    repricedDirectory,
  );
  const repricedPublic = await readCampaignPublication(
    repricedDirectory,
    repriced.sourceIndexSha256,
  );
  assert.equal(
    repricedPublic.models[0]!.report!.measurements!.pricing.identity,
    apiPricingIdentity,
  );
  assert.deepEqual(
    repricedPublic.models[0]!.report!.counts,
    measured.models[0]!.report!.counts,
  );
  await priced.assertUnchanged();
  assert.notEqual(repriced.reportIdentity, priced.report.identity);
  const forgedPrice = structuredClone(priced.report);
  forgedPrice.models[0]!.report!.measurements!.main.all.apiEquivalentUsd.mean = 99;
  const { identity: _priceId, ...forgedPriceBody } = forgedPrice;
  forgedPrice.identity = contentIdentity(forgedPriceBody);
  const forged = await priced.save(forgedPrice);
  await assert.rejects(
    reanalyseCampaignReport(
      pricedDirectory,
      forged.hash,
      path.join(root, 'forged-price-output'),
    ),
    /does not match bound attempts/,
  );

  const privateReport = JSON.parse(
    await readFile(path.join(reanalysedDirectory, 'report.json'), 'utf8'),
  );
  privateReport.models[0].report.measurements.costs.push({
    privatePath: '/fictional/private-cost',
  });
  privateReport.models[0].report.measurements.main.all.agentMs.privateTrace =
    '/fictional/trace';
  const { identity: _privateId, ...privateBody } = privateReport;
  privateReport.identity = contentIdentity(privateBody);
  assert.ok(
    !JSON.stringify(publicCampaign(privateReport)).includes('/fictional/'),
  );
  // Even a re-signed, hash-pinned historical report cannot invent a grade.
  legacy.report.models[0]!.report!.macro.base = 1;
  const { identity: _legacyId, ...changedBody } = legacy.report;
  legacy.report.identity = contentIdentity(changedBody);
  const changed = await legacy.save(legacy.report);
  await assert.rejects(
    reanalyseCampaignReport(
      legacyDirectory,
      changed.hash,
      path.join(root, 'forged-reanalysis'),
    ),
    /does not match bound attempts/,
  );

  assert.equal(
    data.models.filter((m) => m.status === 'not_admitted').length,
    2,
  );
  const admissionBytes = await readFile(admissionFile);
  await writeFile(admissionFile, '[]');
  await assert.rejects(readOriginal(), /Admission source/);
  await writeFile(admissionFile, admissionBytes);
  assert.equal(
    data.models.find((m) => m.report)?.report?.tasks[0]?.conditions.base
      ?.planned,
    1,
  );
  const journal = path.join(store.directory, 'attempts.jsonl');
  const journalBytes = await readFile(journal);
  await writeFile(journal, '{"runId":"another-task"}\n');
  await assert.rejects(readOriginal(), /journal prefix changed/);
  await writeFile(
    journal,
    Buffer.concat([journalBytes, Buffer.from('later append\n')]),
  );
  await readOriginal();
  await writeFile(journal, journalBytes);
  await writeFile(
    path.join(store.directory, 'attributions.jsonl'),
    'future adjudication\n',
  );
  await readOriginal();
  const reportFile = path.join(output, 'report.json');
  const bytes = await readFile(reportFile);
  const report = JSON.parse(bytes.toString());
  report.models[0].profile.canonicalModelId = 'another-model';
  await writeFile(reportFile, JSON.stringify(report));
  await assert.rejects(readOriginal());
  await writeFile(reportFile, bytes);
  await writeFile(
    budgetFile,
    'later global changes do not alter a frozen report\n',
  );
  await readOriginal();
  await writeFile(
    path.join(output, 'ledger-snapshot.jsonl'),
    'tampered snapshot\n',
  );
  await assert.rejects(readOriginal());
});
