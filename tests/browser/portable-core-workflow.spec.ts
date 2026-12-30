import { readFile, writeFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import { encodeMonitorMedia } from './fixtures/monitor-media.js'

test('file inputs and downloads carry an edit through offline reopen, relink and export', async ({ page }, testInfo) => {
  test.setTimeout(120_000)
  const problems: string[] = []
  page.on('pageerror', (error) => problems.push(error.message))
  page.on('console', (message) => {
    if (['warning', 'error'].includes(message.type())) problems.push(message.text())
  })
  await page.addInitScript(() => {
    for (const name of ['showOpenFilePicker', 'showSaveFilePicker', 'showDirectoryPicker']) {
      Object.defineProperty(window, name, { configurable: true, value: undefined })
    }
  })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await page.goto('/')
  await button('Start a new project').click()
  await page.getByLabel('Project name').fill('Portable cut')
  await page.getByLabel('Resolution').selectOption('720')
  await page.getByLabel('Frame rate').selectOption('30/1')
  await button('Create project').click()
  await expect(page.getByText(/Save downloads a portable .myrelith file/)).toBeVisible()

  // Reuse a real file on disk so both input selections see the same modification time.
  const source = testInfo.outputPath('original.webm')
  const encoded = await page.evaluate(encodeMonitorMedia, { seconds: 1, width: 320, height: 180, codec: 'vp9' as const })
  await writeFile(source, Buffer.from(encoded, 'base64'))
  await page.getByLabel('Import media', { exact: true }).setInputFiles(source)
  const media = page.getByRole('row', { name: /original\.webm/ })
  await expect(media).toHaveAttribute('draggable', 'true', { timeout: 15_000 })
  const track = page.getByTestId('track-V1')
  await media.dragTo(track, { targetPosition: { x: 8, y: 12 } })
  const clips = track.locator('.clip-view')
  await expect(clips).toHaveCount(1)
  await clips.first().click()
  for (let frame = 0; frame < 14; frame++) await button('one frame forward').click()
  await clips.first().press('s')
  await expect(clips).toHaveCount(2)

  const save = page.waitForEvent('download')
  await button('Save').click()
  const project = await save
  expect(project.suggestedFilename()).toBe('Portable cut.myrelith')
  const savedPath = testInfo.outputPath(project.suggestedFilename())
  await project.saveAs(savedPath)
  const serialized = await readFile(savedPath, 'utf8')
  expect(JSON.parse(serialized)).toMatchObject({
    format: 'myrelith-project', name: 'Portable cut', assets: [{ fileName: 'original.webm' }],
  })
  expect(serialized).not.toContain('blob:')
  await expect(page.getByText('Copy downloaded · unsaved changes')).toBeVisible()

  await expect(button('Save')).toHaveAccessibleDescription(/Download .*copy.*won’t be saved in place/)
  await button('Project').click()
  await expect(page.getByRole('menuitem', { name: 'Save As' })).toHaveAccessibleDescription(/Download .*copy.*won’t be saved in place/)
  await page.getByRole('menuitem', { name: 'Projects' }).click()
  const leaveDialog = page.getByRole('alertdialog', { name: 'Leave this project?' })
  await expect(leaveDialog).toContainText('unsaved changes')
  await leaveDialog.getByRole('button', { name: 'Leave project', exact: true }).click()
  await button('Open a project').click()
  await expect(button('Open and remember a Myrelith project file')).toHaveCount(0)
  await page.getByLabel('Choose a Myrelith project file').setInputFiles(savedPath)
  await button('Open with 1 offline').click()
  await expect(page.getByText('Opened · Save downloads a copy')).toBeVisible()
  await expect(clips).toHaveCount(2)
  await expect(media).toHaveAttribute('data-connection', 'offline')
  await expect(page.getByText(/reconnect offline media for this session/)).toBeVisible()
  await page.getByLabel('Relink original.webm', { exact: true }).setInputFiles(source)
  await expect(media).toHaveAttribute('data-connection', 'online', { timeout: 15_000 })

  await button('Export').click()
  const delivery = page.getByRole('dialog', { name: 'Export video' })
  await delivery.getByRole('radio', { name: 'PNG image sequence' }).check()
  const png = delivery.getByLabel('PNG destination')
  await expect(png).toHaveValue('download')
  await expect(png.getByRole('option', { name: 'Chosen folder' })).toHaveJSProperty('disabled', true)
  await expect(png).toHaveAccessibleDescription(/cannot write.*folder.*in memory.*ZIP/)
  await expect(delivery.getByRole('checkbox', { name: /Overwrite existing PNG/ })).toBeDisabled()

  await delivery.getByRole('radio', { name: 'MP4 / WebM video' }).check()
  await delivery.getByRole('radio', { name: /^Auto\b/ }).check()
  await expect(delivery.getByText(/full export in memory/)).toBeVisible()
  await delivery.getByText('Advanced settings').click()
  const destination = delivery.getByLabel('Export destination')
  await expect(destination).toHaveValue('download')
  await expect(destination.getByRole('option', { name: 'Choose a file' })).toHaveJSProperty('disabled', true)
  await expect(destination).toHaveAccessibleDescription(/cannot write an export directly.*full export in memory/)
  await button('Start export').click()
  const link = delivery.getByRole('link', { name: /^Download / })
  await expect(link).toBeVisible({ timeout: 60_000 })
  const download = page.waitForEvent('download')
  await link.click()
  const movie = await download
  expect(movie.suggestedFilename()).toMatch(/\.(webm|mp4)$/)
  const bytes = await readFile(await movie.path())
  const dimensions = await page.evaluate(async (base64) => {
    const path = '/node_modules/.vite/deps/mediabunny.js'
    const { Input, ALL_FORMATS, BufferSource, VideoSampleSink } = await import(path)
    const input = new Input({
      formats: ALL_FORMATS,
      source: new BufferSource(Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))),
    })
    try {
      const video = await input.getPrimaryVideoTrack()
      const sample = await new VideoSampleSink(video).getSample(0.5)
      try {
        return [sample.displayWidth, sample.displayHeight]
      } finally {
        sample?.close()
      }
    } finally {
      input.dispose()
    }
  }, bytes.toString('base64'))
  expect(dimensions).toEqual([1280, 720])
  await button('Close export dialog').click()
  expect(problems).toEqual([])
})
