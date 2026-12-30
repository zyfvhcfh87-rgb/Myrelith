import { expect, test, type Page } from '@playwright/test'

const PROJECT_NAME = 'Stage 1 Recovery Smoke'
const RECOVERY_DEBOUNCE_SETTLE_MS = 750

function collectPageProblems(page: Page, problems: string[]): void {
  page.on('console', (message) => {
    if (message.type() === 'warning' || message.type() === 'error') {
      problems.push(`${message.type()}: ${message.text()}`)
    }
  })
  page.on('pageerror', (error) => {
    problems.push(`pageerror: ${error.message}`)
  })
}

async function expectHome(page: Page): Promise<void> {
  // FoldRevealTitle keeps an sr-only brand and an aria-hidden visual wordmark;
  // scope to the accessible brand so strict mode does not match both.
  await expect(
    page.locator('.project-launch-brand .project-launch-text-sr-only'),
  ).toHaveText('Myrelith')
  await expect(page.getByRole('region', { name: 'Back to your projects' }))
    .toBeVisible()
}

test('recovers an unsaved project after a fresh page and clears it on exit', async ({
  context,
  page,
}) => {
  const pageProblems: string[] = []
  collectPageProblems(page, pageProblems)

  await page.goto('/')
  await expectHome(page)
  await page.getByRole('button', { name: 'Start a new project' }).click()
  await page.getByLabel('Project name').fill(PROJECT_NAME)
  await page.getByRole('button', { name: 'Create project', exact: true }).click()

  await expect(page.getByText('Unsaved changes', { exact: true })).toBeVisible()
  await expect(page.getByText('Recovery copy updated', { exact: true }))
    .toBeVisible()
  await page.getByRole('button', { name: 'add video track', exact: true }).click()
  await expect(page.getByTestId('track-header-V5').getByText('V5', { exact: true })).toBeVisible()
  // The 500 ms recovery debounce can enter and leave its `saving` state between
  // Playwright polls. Wait past that explicit product boundary before crashing
  // the page, then confirm the settled status.
  await page.waitForTimeout(RECOVERY_DEBOUNCE_SETTLE_MS)
  await expect(page.getByText('Recovery copy updated', { exact: true }))
    .toBeVisible()

  // Closing without running beforeunload models a crashed tab. A new page in
  // the same browser context keeps the real origin-scoped IndexedDB contents.
  await page.close()
  const recoveryPage = await context.newPage()
  collectPageProblems(recoveryPage, pageProblems)
  await recoveryPage.goto('/')
  await expectHome(recoveryPage)

  const recoveryButton = recoveryPage.getByRole('button', {
    name: `Recover ${PROJECT_NAME}`,
    exact: true,
  })
  await expect(recoveryButton).toBeVisible()
  await recoveryButton.click()
  await expect(recoveryPage.getByRole('heading', {
    name: 'Review recovered work',
    exact: true,
  })).toBeVisible()
  await recoveryPage.getByRole('button', {
    name: 'Recover project',
    exact: true,
  }).click()

  await expect(recoveryPage.getByRole('banner').getByText(PROJECT_NAME, {
    exact: true,
  })).toBeVisible()
  await expect(recoveryPage.getByText('Unsaved changes', { exact: true }))
    .toBeVisible()
  await expect(recoveryPage.getByTestId('track-header-V5').getByText('V5', { exact: true })).toBeVisible()

  const project = recoveryPage.getByRole('button', { name: 'Project', exact: true })
  await project.click()
  await recoveryPage.getByRole('menuitem', { name: 'Projects' }).click()
  const dialog = recoveryPage.getByRole('alertdialog', { name: 'Leave this project?' })
  await expect(dialog).toHaveAccessibleDescription(/unsaved changes/)
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()
  await recoveryPage.keyboard.press('Escape')
  await expect(project).toBeFocused()
  await project.click()
  await recoveryPage.getByRole('menuitem', { name: 'Projects' }).click()
  await dialog.getByRole('button', { name: 'Leave project' }).click()
  await expectHome(recoveryPage)
  await expect(recoveryButton).toHaveCount(0)

  // A second fresh page proves the journal deletion reached IndexedDB rather
  // than only disappearing from the current in-memory project-library state.
  await recoveryPage.close()
  const cleanPage = await context.newPage()
  collectPageProblems(cleanPage, pageProblems)
  await cleanPage.goto('/')
  await expectHome(cleanPage)
  await expect(cleanPage.getByRole('button', {
    name: `Recover ${PROJECT_NAME}`,
    exact: true,
  })).toHaveCount(0)
  await expect(cleanPage.getByText('No recent project shortcuts yet.', { exact: true }))
    .toBeVisible()
  await expect(cleanPage.getByRole('tab', {
    name: 'Recovery copies, 0',
    exact: true,
  })).toBeVisible()

  expect(pageProblems).toEqual([])
})

async function recoveryHeads(page: Page): Promise<Array<{
  journal: string
  snapshot: string
  tracks: number
}>> {
  return page.evaluate(async () => {
    const path = '/src/app/localProjectStorage.ts'
    const { localProjectStorage } = await import(path)
    const journals = await localProjectStorage.listRecoveryJournals()
    return journals.map((record: { journalId: string; generations: Array<{
      snapshotId: string; serializedProject: string
    }> }) => {
      const latest = record.generations.at(-1)!
      return {
        journal: record.journalId,
        snapshot: latest.snapshotId,
        tracks: JSON.parse(latest.serializedProject).sequences[0].tracks.length,
      }
    })
  })
}

test('saving an eight-track review preserves the nine-track recovery written before activation', async ({
  page: owner, context,
}) => {
  const name = 'Shared recovery'
  await owner.goto('/')
  await owner.getByRole('button', { name: 'Start a new project' }).click()
  await owner.getByLabel('Project name').fill(name)
  await owner.getByRole('button', { name: 'Create project', exact: true }).click()
  await expect(owner.getByText('Recovery copy updated', { exact: true })).toBeVisible()
  expect((await recoveryHeads(owner))[0].tracks).toBe(8)

  const reviewer = await context.newPage()
  await reviewer.goto('/')
  await reviewer.getByRole('button', { name: `Discard recovery for ${name}` }).click()
  await reviewer.getByRole('button', { name: 'Discard copy', exact: true }).click()
  await expect(reviewer.getByText(/open in another tab/)).toBeVisible()
  await reviewer.getByRole('button', { name: `Recover ${name}`, exact: true }).click()
  await expect(reviewer.getByRole('heading', { name: 'Review recovered work' })).toBeVisible()

  await owner.getByRole('button', { name: 'add video track', exact: true }).click()
  await expect.poll(async () => (await recoveryHeads(owner))[0]?.tracks).toBe(9)
  const newer = await recoveryHeads(owner)
  await owner.close()

  await reviewer.evaluate(() => {
    Object.defineProperty(window, 'showSaveFilePicker', { value: async () => ({
      name: 'Reviewed.myrelith',
      createWritable: async () => ({
        write: async (data: string) => { sessionStorage.setItem('saved', data) },
        close: async () => {},
      }),
    }) })
  })
  await reviewer.getByRole('button', { name: 'Recover project', exact: true }).click()
  await expect.poll(async () => (await recoveryHeads(reviewer)).map((head) => head.tracks)).toEqual([8, 9])
  await reviewer.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(reviewer.getByText('Saved · live save on', { exact: true })).toBeVisible()
  expect(await reviewer.evaluate(() => JSON.parse(sessionStorage.getItem('saved')!).sequences[0].tracks.length)).toBe(8)
  expect(await recoveryHeads(reviewer)).toEqual(newer)
})
