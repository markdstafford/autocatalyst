import { createControlPlaneClient } from '@autocatalyst/sdk';
import { expect, test } from './fixtures/connected.js';
import { startFakeServer, type FakeServer } from './fixtures/fake-server.js';
import type { Page } from '@playwright/test';

test.use({
  // eslint-disable-next-line no-empty-pattern
  fakeServer: async ({}, use) => {
    const server = await startFakeServer({ scriptDocs: true });
    try { await use(server); } finally { await server.stop(); }
  }
});

const sdkFor = (server: FakeServer) => createControlPlaneClient({ baseUrl: server.baseUrl, bearerToken: server.bearerToken });
const approveImplementation = async (page: Page) => {
  await page.getByTestId('implementation-gate-decision').click();
  await page.getByTestId('implementation-gate-decision-confirm').click();
};
const decideDocs = async (page: Page) => {
  await page.getByTestId('docs-gate-decision').click();
  await page.getByTestId('docs-gate-decision-confirm').click();
};
const docPath = 'context-human/concepts/web-docs.md';
const patch = (text: string, dispositions: unknown[] = []) => ({
  agentEdits: [], humanEdits: [{ path: docPath, operation: 'add', text }], dispositions
});

for (const revise of [false, true]) {
  test('publishes only the ' + (revise ? 'replacement' : 'first') + ' approved Docs proposal in the implementation PR',
    async ({ browser, fakeServer, connectedStatePath }) => {
      await fakeServer.setDocsEnrollment(true);
      const { runId } = await fakeServer.seed({ scenario: 'implementation-review' });
      const client = sdkFor(fakeServer);
      const context = await browser.newContext({ storageState: connectedStatePath });
      try {
        await fakeServer.writeDocsResult(runId, patch('First proposal.\n'));
        const page = await context.newPage();
        await page.goto(fakeServer.baseUrl + '/runs/' + runId);
        await approveImplementation(page);
        await page.getByRole('button', { name: 'Open Docs review' }).click();
        const diff = page.getByLabel('Diff for ' + docPath);
        await expect(diff).toContainText('+First proposal.');
        const first = await client.getRunDocDiffProposal(runId);
        await expect(fakeServer.readLocalFile(first.reviewBaseRevision, docPath)).rejects.toThrow(/does not exist/u);
        await expect(client.getRunPullRequest(runId)).rejects.toMatchObject({ status: 404 });
        if (revise) {
          await page.getByRole('button', { name: 'Add comment' }).click();
          await page.getByLabel('Documentation comment title').fill('Correct wording');
          await page.getByLabel('Documentation comment', { exact: true }).fill('Use the revised wording.');
          await page.getByRole('button', { name: 'Post comment' }).click();
          await expect(page.getByTestId('docs-gate-decision')).toHaveText('Request changes (1)');
          const { feedback } = await client.listRunFeedback(runId);
          const item = feedback.find(item => item.target === 'docs')!;
          await fakeServer.writeDocsResult(runId, patch('Revised proposal.\n', [
            { feedbackId: item.id, status: 'fixed', summary: 'Wording corrected.' }
          ]));
          await decideDocs(page);
          await expect(diff).toContainText('+Revised proposal.');
          await expect(page.getByText('Wording corrected.', { exact: true })).toBeVisible();
          const second = await client.getRunDocDiffProposal(runId);
          expect(second.docsReview).not.toEqual(first.docsReview);
          await expect(fakeServer.readLocalFile(second.reviewBaseRevision, docPath)).rejects.toThrow(/does not exist/u);
        }
        await decideDocs(page);
        await expect.poll(async () => (await client.getRun(runId)).currentStep).toBe('pr.human_review');
        const { pullRequest } = await client.getRunPullRequest(runId);
        expect(pullRequest).not.toBeNull();
        expect(await fakeServer.readPublishedFile(pullRequest!.branch, docPath)).toBe(revise ? 'Revised proposal.\n' : 'First proposal.\n');
        expect(await fakeServer.readPublishedFile(pullRequest!.branch, 'fake-implementer-round-1.txt')).toMatch(/\S/u);
        const { steps } = await client.listRunSteps(runId);
        expect(steps.filter(step => step.step === 'pr.open')).toHaveLength(1);
      } finally { await context.close(); }
    });
}

test('keeps the old PR on its legacy path and skips a verified empty proposal without a decision',
  async ({ browser, fakeServer, connectedStatePath }) => {
    const legacy = await fakeServer.seed({ scenario: 'pr-open' });
    await fakeServer.setDocsEnrollment(true);
    const client = sdkFor(fakeServer);
    expect((await client.getRunWorkflow(legacy.runId)).phases.some(phase => phase.id === 'docs')).toBe(false);
    const prior = (await client.getRunPullRequest(legacy.runId)).pullRequest!;
    await fakeServer.writePullRequestState(prior.number, 'merged');
    const context = await browser.newContext({ storageState: connectedStatePath });
    try {
      const page = await context.newPage();
      await page.goto(fakeServer.baseUrl + '/runs/' + legacy.runId);
      await expect.poll(async () => (await client.getRun(legacy.runId)).currentStep).toBe('done');
      const { runId } = await fakeServer.seed({ scenario: 'implementation-review' });
      await page.goto(fakeServer.baseUrl + '/runs/' + runId);
      await approveImplementation(page);
      await expect.poll(async () => (await client.getRun(runId)).currentStep).toBe('pr.human_review');
      await page.getByRole('tab', { name: 'Docs' }).click();
      await expect(page.getByText('Skipped — no human-owned documentation changes to review', { exact: true })).toBeVisible();
      await expect(page.getByTestId('docs-gate-decision')).toHaveCount(0);
      const { pullRequest } = await client.getRunPullRequest(runId);
      expect(await fakeServer.readPublishedFile(pullRequest!.branch, 'fake-implementer-round-1.txt')).toMatch(/\S/u);
    } finally { await context.close(); }
  });

test('keeps Start Run and implementation review retryable on readiness refusals',
  async ({ browser, fakeServer, connectedStatePath }) => {
    await fakeServer.setDocsEnrollment(true);
    const client = sdkFor(fakeServer);
    await fakeServer.seed({ scenario: 'spec-review' });
    const { records } = await client.listConfigurationRecords();
    const profile = records.find(record => record.kind === 'provider_profile')!;
    const entries = ['spec.author', 'implementation.build', 'implementation.testing_guide', 'pr.finalize']
      .map(step => ({ id: step, profileId: profile.id, route: { mode: 'agent' as const, step, defaultForStep: true as const } }));
    const docsEntry = { id: 'docs', profileId: profile.id, route: { mode: 'agent' as const, step: 'docs.update', role: 'implementer' as const } };
    const table = await client.createConfigurationRecord({ tenant: profile.tenant, kind: 'model_routing_table', settings: { active: true, entries } });
    const setDocsRoute = (enabled: boolean) => client.updateConfigurationRecord(table.id, {
      kind: 'model_routing_table', settings: { active: true, entries: enabled ? [...entries, docsEntry] : entries }
    });
    const context = await browser.newContext({ storageState: connectedStatePath });
    try {
      const page = await context.newPage();
      await page.goto(fakeServer.baseUrl + '/runs');
      await page.getByRole('navigation', { name: 'Primary' }).getByRole('button', { name: 'Start a run' }).click();
      const dialog = page.getByRole('dialog', { name: 'Start a run' });
      const input = dialog.getByLabel('Issue reference');
      await input.fill('#2');
      const submit = dialog.getByRole('button', { name: 'Start run', exact: true });
      await submit.click();
      await expect(dialog.getByText(/Configure the docs implementer route/u)).toBeVisible();
      await expect(input).toHaveValue('#2');
      await setDocsRoute(true);
      await expect(dialog).toBeVisible();
      await submit.click();
      await expect(dialog).not.toBeVisible();
      await expect(page.getByTestId('spec-gate-decision')).toBeVisible();
      await page.getByTestId('spec-gate-decision').click();
      await page.getByTestId('spec-gate-decision-confirm').click();
      await expect(page.getByTestId('implementation-gate-decision')).toBeVisible();
      const id = new URL(page.url()).pathname.split('/').at(-1)!;
      const before = (await client.listRunSteps(id)).steps.filter(step => step.endedAt === null).at(-1)!.id;
      await page.getByRole('tab', { name: 'Acceptance' }).click();
      await setDocsRoute(false);
      await approveImplementation(page);
      await expect(page.getByText(/Configure the docs implementer route/u)).toBeVisible();
      await expect(page.getByRole('tab', { name: 'Acceptance' })).toHaveAttribute('aria-selected', 'true');
      expect((await client.listRunSteps(id)).steps.filter(step => step.endedAt === null).map(step => step.id)).toContain(before);
      expect((await client.getRun(id)).currentStep).toBe('implementation.human_review');
      await setDocsRoute(true);
      await approveImplementation(page);
      await expect.poll(async () => (await client.getRun(id)).currentStep).toBe('pr.human_review');
    } finally { await context.close(); }
  });
