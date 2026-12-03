/**
 * Offline checks for the Host half: key pool bookkeeping, quota windows,
 * save/history/discard paths, and the route handler wiring. No network: the
 * generation path is exercised only up to its pre-flight refusal.
 *
 * Run with: node scripts/selftest.mjs
 */
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const home = mkdtempSync(join(tmpdir(), 'kolors-home-'))
process.env.DSH_HOME = home

const outDir = join(home, 'Pictures')
mkdirSync(outDir, { recursive: true })

const bundle = pathToFileURL(join(import.meta.dirname, '..', 'index.js')).href
const { createHandler, apply, MODEL, SIZES } = await import(bundle)

let pass = 0
let fail = 0
function check(label, condition, detail) {
  if (condition) { pass += 1; console.log(`  ok  ${label}`) }
  else { fail += 1; console.log(`  FAIL ${label}${detail === undefined ? '' : ` — ${detail}`}`) }
}

/** A fake IncomingMessage over a JSON body. */
function req(method, url, body) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  // The panel's own caller: it sends the `x-dsh-kolors` marker on every call,
  // and — measured against the real app — **no Origin at all**, not even on a
  // POST. Modelling that here is the point: the fixture used to invent an
  // Origin, which is precisely how the regression that locked the user out of
  // their own panel passed this suite.
  const headers = { host: '127.0.0.1:4969', 'x-dsh-kolors': '1' }
  return {
    method,
    url,
    headers,
    async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk },
  }
}

/**
 * A fake ServerResponse that records status and body.
 *
 * `sendFile` pipes a read stream into the response now, so this has to behave
 * like a writable: `pipe()` needs `on('error')`, `write()`, `end()` and
 * `once('close')` at minimum. `binary` records the raw bytes so a picture can be
 * compared byte for byte instead of through a lossy string.
 */
function res() {
  const state = { status: 0, headers: {}, body: '', chunks: [], destroyed: false }
  const emitter = {
    state,
    writeHead(status, headers) { state.status = status; Object.assign(state.headers, headers ?? {}) },
    end(value) {
      if (value === undefined || value === null) { state.body = Buffer.concat(state.chunks); return }
      if (typeof value === 'string') { state.chunks.push(Buffer.from(value, 'utf8')); state.body = value; return }
      if (Buffer.isBuffer(value)) { state.chunks.push(value); state.body = value.toString('binary'); return }
      state.body = Buffer.concat(state.chunks).toString('binary')
    },
    write(chunk) { state.chunks.push(Buffer.from(chunk)); return true },
    destroy() { state.destroyed = true },
    on() { return emitter },
    once() { return emitter },
    emit() { return true },
    removeListener() { return emitter },
    // Enough of the writable side for `readable.pipe()` to finish and clean up.
    writable: true,
    destroyed: false,
    emitClose() {},
  }
  return emitter
}

const handler = createHandler()
async function call(method, path, body) {
  const response = res()
  await handler(req(method, `/kolors${path}`, body), response)
  let parsed
  try { parsed = JSON.parse(response.state.body) } catch { parsed = undefined }
  return { status: response.state.status, headers: response.state.headers, body: parsed, raw: response.state }
}

/** The save folder for a given settings row, without reaching into the module. */
function savedRootOf(settings) {
  return join(settings.outputDir, 'dsh-kolors-image')
}

/** The Host's own boot id, read through the public state route. */
async function bootId() {
  const current = await call('GET', '/state')
  return current.body.boot
}

/**
 * The scratch folder the Host keeps the on-screen frame in. The panel never
 * shows this path; the fixtures write here exactly the way `generate()` does.
 */
const frameDir = join(home, 'kolors-frames')
mkdirSync(frameDir, { recursive: true })

/** Read the plugin's own settings file, for scenarios that need a seeded row. */
function readSettingsFile() {
  try { return JSON.parse(readFileSync(join(home, 'dsh-kolors.json'), 'utf8')) } catch { return {} }
}

console.log(`\nmodel: ${MODEL}`)
check('model is hard-locked to Kolors', MODEL === 'Kwai-Kolors/Kolors')

console.log('\n[state — empty profile]')
{
  const first = await call('GET', '/state')
  check('state answers 200', first.status === 200, first.status)
  check('no keys yet', first.body.keys.length === 0)
  // The default is `~/Pictures` when that folder exists, and the home directory
  // otherwise — a CI runner has no Pictures folder, and the plugin must not
  // invent one. Either answer is correct as long as it is a real directory.
  check('the default output dir exists and is absolute', isAbsolute(first.body.outputDir) && existsSync(first.body.outputDir), first.body.outputDir)
  check('the default falls back to home when Pictures is absent',
    first.body.outputDir.endsWith('Pictures') ? existsSync(first.body.outputDir) : first.body.outputDir === homedir(),
    first.body.outputDir)
  check('save folder is dsh-kolors-image', first.body.folder.endsWith('dsh-kolors-image'), first.body.folder)
  check('five canvas options ship', first.body.sizes.length === 5 && SIZES.length === 5)
  check('an empty pool leaves no allowance', first.body.quota.dayLeft === 0, first.body.quota.dayLeft)
  check('the day ceiling is still reported', first.body.quota.dayLimit === 400, first.body.quota.dayLimit)
}

console.log('\n[generate before a key exists]')
{
  const refused = await call('POST', '/generate', { prompt: 'a cat' })
  check('refused with 400', refused.status === 400, refused.status)
  check('message names the Key tab', /Key/.test(refused.body.message), refused.body.message)
}

console.log('\n[key pool]')
{
  const added = await call('POST', '/key', { action: 'add', value: 'sk-first-1234', label: '主号' })
  check('add answers 200', added.status === 200, JSON.stringify(added.body))
  check('pool now holds one key', added.body.keys.length === 1)
  check('key is masked to four characters', added.body.keys[0].hint === '••••1234', added.body.keys[0].hint)
  check('key is configured', added.body.keys[0].configured === true)

  const second = await call('POST', '/key', { action: 'add', value: 'sk-second-9876' })
  check('second key gets a fresh id', second.body.keys.length === 2 && second.body.keys[1].id === '2', JSON.stringify(second.body.keys.map((k) => k.id)))
  check('quota doubles with two live keys', second.body.quota.dayLimit === 800, second.body.quota.dayLimit)

  const bad = await call('POST', '/key', { action: 'add', value: 'sk with space' })
  check('a key with whitespace is refused', bad.status === 400, bad.status)

  const off = await call('POST', '/key', { action: 'update', id: '2', enabled: false })
  check('disable takes effect', off.body.keys[1].enabled === false)
  check('a disabled key leaves the pool total', off.body.quota.dayLimit === 400, off.body.quota.dayLimit)

  const on = await call('POST', '/key', { action: 'update', id: '2', enabled: true })
  check('enable restores it', on.body.keys[1].enabled === true && on.body.quota.dayLimit === 800)

  const swapped = await call('POST', '/key', { action: 'update', id: '1', value: 'sk-rotated-0000' })
  check('replacing a key re-masks it', swapped.body.keys[0].hint === '••••0000', swapped.body.keys[0].hint)
}

console.log('\n[settings]')
{
  const saved = await call('POST', '/settings', {
    outputDir: outDir,
    params: { size: '720x1440', steps: 34, guidance: 9.5, negative: 'blurry', watermark: true },
  })
  check('output dir persists', saved.body.outputDir === outDir, saved.body.outputDir)
  check('params persist', saved.body.params.size === '720x1440' && saved.body.params.steps === 34)
  check('watermark flag persists', saved.body.params.watermark === true)

  const clamped = await call('POST', '/settings', { params: { size: 'nope', steps: 500, guidance: 99 } })
  check('unknown canvas falls back to 1024x1024', clamped.body.params.size === '1024x1024', clamped.body.params.size)
  check('steps clamp to 50', clamped.body.params.steps === 50, clamped.body.params.steps)
  check('guidance clamps to 20', clamped.body.params.guidance === 20, clamped.body.params.guidance)

  const relative = await call('POST', '/settings', { outputDir: 'Pictures' })
  check('a relative output dir is refused', relative.status === 400, relative.status)
}

console.log('\n[save / history / discard]')
{
  const cached = join(frameDir, 'frame.png')
  writeFileSync(cached, 'fake-png-bytes')

  const saved = await call('POST', '/save', {
    file: cached, prompt: '雨夜街角', size: '1024x1024', steps: 20, guidance: 7.5, seed: 42, at: Date.now(), keyLabel: '主号',
  })
  check('save answers 200', saved.status === 200, JSON.stringify(saved.body))
  check('file lands in dsh-kolors-image', saved.body.saved.path.includes('dsh-kolors-image'), saved.body.saved.path)
  check('copied file exists', existsSync(saved.body.saved.path))
  check('the pending frame is gone after saving', !existsSync(cached))
  check('index file exists', existsSync(join(outDir, 'dsh-kolors-image', 'index.json')))

  const hist = await call('GET', '/history')
  check('history lists the saved picture', hist.body.items.length === 1, hist.body.items.length)
  check('history item carries a src url', typeof hist.body.items[0].src === 'string' && hist.body.items[0].src.startsWith('/kolors/saved'))
  check('history reports its windows', Array.isArray(hist.body.windows) && hist.body.windows.join() === '1,3,7,30,0')

  const stream = await call('GET', `/saved?p=${encodeURIComponent(saved.body.saved.path)}`)
  check('saved picture streams as image/png', stream.raw.headers['content-type'] === 'image/png', stream.raw.headers['content-type'])

  const escape = await call('GET', `/saved?p=${encodeURIComponent(join(frameDir, 'frame.png'))}`)
  check('a path outside the save folder is refused', escape.status === 403, escape.status)

  const badDiscard = await call('POST', '/discard', { file: join(home, 'index.json') })
  check('discard refuses a foreign path', badDiscard.status === 403, badDiscard.status)

  const thrown = join(frameDir, 'throw-me.png')
  writeFileSync(thrown, 'fake-png-bytes')
  const discard = await call('POST', '/discard', { file: thrown, prompt: '雨夜街角', size: '1024x1024' })
  check('discard moves the frame out of the scratch folder', discard.status === 200 && !existsSync(thrown))
  check('discard keeps the bytes in the trash', typeof discard.body.trashed?.path === 'string' && existsSync(discard.body.trashed.path), JSON.stringify(discard.body))

  const trashed = await call('GET', '/trash')
  check('the trash lists the discarded preview', trashed.body.items.some((item) => item.prompt === '雨夜街角' || item.origin === 'preview'), trashed.body.items.length)
  check('the trash folder sits under the save folder', String(trashed.body.folder).includes('dsh-kolors-image'), trashed.body.folder)

  const removed = await call('POST', '/history/delete', { id: hist.body.items[0].id })
  check('history delete answers 200', removed.status === 200)
  const after = await call('GET', '/history')
  check('the deleted picture leaves history', (after.body.items ?? []).every((item) => item.id !== hist.body.items[0].id))
  const trashedAgain = await call('GET', '/trash')
  check('a deleted saved picture lands in the trash', trashedAgain.body.items.some((item) => item.origin === 'saved'), JSON.stringify(trashedAgain.body.items.map((item) => item.origin)))
  check('nothing was unlinked yet: both trash files exist', trashedAgain.body.items.every((item) => existsSync(item.path)))
}

console.log('\n[batch delete, restore, purge]')
{
  // Three pictures through the same pipeline, then a multi-id delete.
  const ids = []
  for (let index = 0; index < 3; index += 1) {
    const frame = join(frameDir, `batch-${index}.png`)
    writeFileSync(frame, `bytes-${index}`)
    const saved = await call('POST', '/save', { file: frame, prompt: `batch ${index}`, size: '1024x1024', at: Date.now() + index })
    ids.push(saved.body.saved.id)
  }
  const before = await call('GET', '/history')
  check('three pictures are in history', before.body.items.filter((item) => item.prompt.startsWith('batch')).length === 3)

  const batch = await call('POST', '/history/delete', { ids })
  check('a multi-id delete moves all three', batch.body.moved === 3, JSON.stringify(batch.body))
  const afterDelete = await call('GET', '/history')
  check('history no longer lists them', afterDelete.body.items.filter((item) => item.prompt.startsWith('batch')).length === 0)

  const trashList = await call('GET', '/trash')
  const batchTrash = trashList.body.items.filter((item) => item.prompt.startsWith('batch'))
  check('all three are in the trash', batchTrash.length === 3, batchTrash.length)
  check('each trash row has an id and a src', batchTrash.every((item) => typeof item.id === 'string' && String(item.src).startsWith('/kolors/trash-file')))

  const one = await call('POST', '/trash/restore', { ids: [batchTrash[0].id] })
  check('restore answers 200', one.status === 200 && one.body.restored === 1, JSON.stringify(one.body))
  const afterRestore = await call('GET', '/history')
  check('the restored picture is back in history', afterRestore.body.items.some((item) => item.prompt === batchTrash[0].prompt))
  const trashAfterRestore = await call('GET', '/trash')
  check('the restored row left the trash', trashAfterRestore.body.items.every((item) => item.id !== batchTrash[0].id))

  const purgeOne = await call('POST', '/trash/purge', { ids: [batchTrash[1].id] })
  check('purging one answers 200', purgeOne.status === 200 && purgeOne.body.purged === 1, JSON.stringify(purgeOne.body))
  check('the purged file is gone from disk', !existsSync(batchTrash[1].path))

  const purgeAll = await call('POST', '/trash/purge', { all: true })
  check('empty-the-trash answers 200', purgeAll.status === 200, JSON.stringify(purgeAll.body))
  const emptyTrash = await call('GET', '/trash')
  check('the trash is empty afterwards', emptyTrash.body.items.length === 0, emptyTrash.body.items.length)

  const noTarget = await call('POST', '/trash/purge', {})
  check('a purge with no target is refused', noTarget.status === 400, noTarget.status)
}

console.log('\n[history windows]')
{
  const settings = await call('POST', '/settings', { historyDays: 3 })
  check('the window setting persists', settings.body.limits.historyDays === 3, settings.body.limits.historyDays)
  const threeDays = await call('GET', '/history')
  check('the saved window is the default for reads', threeDays.body.days === 3, threeDays.body.days)
  const oneDay = await call('GET', '/history?days=1')
  check('a one-day window can be requested', oneDay.body.days === 1, oneDay.body.days)
  const all = await call('GET', '/history?days=0')
  check('zero means everything', all.body.days === 0, all.body.days)
  const bogus = await call('GET', '/history?days=999')
  check('an unsupported window falls back to the saved one', bogus.body.days === 3, bogus.body.days)
  const rejected = await call('POST', '/settings', { historyDays: 12 })
  check('an unsupported window is refused on write', rejected.status === 400, rejected.status)
  await call('POST', '/settings', { historyDays: 7 })
}

console.log('\n[reveal guard]')
{
  const outside = await call('POST', '/reveal', { path: join(home, 'secrets') })
  check('revealing a foreign directory is refused', outside.status === 403, outside.status)
  const missing = await call('POST', '/reveal', { path: '' })
  check('revealing nothing is refused', missing.status === 403, missing.status)
}

console.log('\n[the frame survives a tab switch]')
{
  // The frame must come back on the next state read, and saving or deleting it
  // must clear the pointer so a stale picture never reappears.
  const boot = await bootId()
  const frame = join(frameDir, 'keep-me.png')
  writeFileSync(frame, 'preview-bytes')
  const stored = readSettingsFile()
  stored.lastPreview = { id: 'p1', file: frame, src: '/kolors/frame', prompt: '预览', size: '1024x1024', at: Date.now(), boot }
  writeFileSync(join(home, 'dsh-kolors.json'), JSON.stringify(stored, null, 2))

  const withPreview = await call('GET', '/state')
  check('state hands the last frame back', withPreview.body.preview?.file === frame, JSON.stringify(withPreview.body.preview))
  check('the state does not advertise a preview folder', withPreview.body.cacheDir === undefined, withPreview.body.cacheDir)

  const served = await call('GET', `/frame?p=${encodeURIComponent(frame)}`)
  check('the frame streams from the scratch folder', served.raw.headers['content-type'] === 'image/png', served.raw.headers['content-type'])

  const savedIt = await call('POST', '/save', { file: frame, prompt: '预览', size: '1024x1024' })
  check('saving answers 200', savedIt.status === 200)
  check('saving removes the scratch copy', !existsSync(frame))
  const afterSave = await call('GET', '/state')
  check('saving keeps the frame on screen, now pointing at the filed copy', afterSave.body.preview?.filed === true, JSON.stringify(afterSave.body.preview))
  check('the filed frame points inside the save folder', String(afterSave.body.preview?.file).includes('dsh-kolors-image'), afterSave.body.preview?.file)
  check('the filed frame is still on disk', existsSync(afterSave.body.preview?.file ?? ''))
  await call('POST', '/history/delete', { ids: [savedIt.body.saved.id] })
  const trash = await call('GET', '/trash')
  await call('POST', '/trash/purge', { ids: trash.body.items.map((item) => item.id) })
  const afterDelete = await call('GET', '/state')
  check('deleting the filed picture clears the frame', afterDelete.body.preview === null, JSON.stringify(afterDelete.body.preview))

  // A tool call has no browser stage: it must leave the stage alone rather than
  // pointing it at a picture the panel never drew.
  const toolFrame = join(frameDir, 'tool-frame.png')
  writeFileSync(toolFrame, 'tool-bytes')
  const toolSaved = await call('POST', '/save', { file: toolFrame, prompt: '工具出的', size: '1024x1024', stage: false })
  check('a staged-false save still files the picture', toolSaved.status === 200 && existsSync(toolSaved.body.saved.path))
  const afterTool = await call('GET', '/state')
  check('a tool save does not take over the stage', afterTool.body.preview === null, JSON.stringify(afterTool.body.preview))
  await call('POST', '/history/delete', { ids: [toolSaved.body.saved.id] })
  const toolTrash = await call('GET', '/trash')
  await call('POST', '/trash/purge', { ids: toolTrash.body.items.map((item) => item.id) })

  // A pointer whose file vanished must not survive a read.
  const again = readSettingsFile()
  again.lastPreview = { id: 'p2', file: join(frameDir, 'gone.png'), prompt: '不在', at: Date.now(), boot }
  writeFileSync(join(home, 'dsh-kolors.json'), JSON.stringify(again, null, 2))
  const missing = await call('GET', '/state')
  check('a frame whose file is gone is dropped', missing.body.preview === null, JSON.stringify(missing.body.preview))

  // Deleting the frame parks it in the trash and clears the pointer.
  const frame2 = join(frameDir, 'delete-me.png')
  writeFileSync(frame2, 'preview-bytes-2')
  const set2 = readSettingsFile()
  set2.lastPreview = { id: 'p3', file: frame2, prompt: '删掉', at: Date.now(), boot }
  writeFileSync(join(home, 'dsh-kolors.json'), JSON.stringify(set2, null, 2))
  const gone = await call('POST', '/discard', { file: frame2, prompt: '删掉', size: '1024x1024', origin: 'preview' })
  check('discard answers 200', gone.status === 200)
  const afterDiscard = await call('GET', '/state')
  check('deleting clears the frame pointer', afterDiscard.body.preview === null, JSON.stringify(afterDiscard.body.preview))
  const trash2 = await call('GET', '/trash')
  check('deleting the frame puts it in the trash', (trash2.body.items ?? []).some((item) => item.prompt === '删掉'), JSON.stringify(trash2.body.items.map((item) => item.prompt)))
  await call('POST', '/trash/purge', { ids: trash2.body.items.map((item) => item.id) })
}

console.log('\n[a restart clears the frame and the draft]')
{
  // A pointer stamped with a different boot id belongs to a previous run: the
  // panel must not resurrect it, because the app was closed in between.
  const frame = join(frameDir, 'stale-run.png')
  writeFileSync(frame, 'stale-bytes')
  const stored = readSettingsFile()
  stored.lastPreview = { id: 'p9', file: frame, prompt: '上一次运行', at: Date.now(), boot: 'some-previous-process' }
  writeFileSync(join(home, 'dsh-kolors.json'), JSON.stringify(stored, null, 2))

  const afterRestart = await call('GET', '/state')
  check('a frame from a previous run is not restored', afterRestart.body.preview === null, JSON.stringify(afterRestart.body.preview))
  check('the boot id is published for the draft stamp', typeof afterRestart.body.boot === 'string' && afterRestart.body.boot !== '', afterRestart.body.boot)
  const second = await call('GET', '/state')
  check('the boot id is stable inside one process', second.body.boot === afterRestart.body.boot)
}

console.log('\n[a restart retires the leftovers]')
{
  // A frame the previous run never saved, plus the per-day cache folder an older
  // build wrote. Both must end up in the trash instead of vanishing.
  mkdirSync(join(home, 'kolors-cache', '2026-01-01'), { recursive: true })
  const legacy = join(home, 'kolors-cache', '2026-01-01', 'old-build.png')
  writeFileSync(legacy, 'legacy-bytes')
  const lingered = join(frameDir, 'lingered.png')
  writeFileSync(lingered, 'lingered-bytes')

  apply({ inject(names, run) {
    const services = {}
    for (const name of names) services[name] = { register() { return () => {} } }
    run({ ...services, effect(run) { return run() }, get() { return undefined } })
  } })

  const after = await call('GET', '/trash')
  check('the frame left by the previous run is in the trash', after.body.items.some((item) => item.prompt === '上一次运行' || String(item.path).includes('lingered')), JSON.stringify(after.body.items.map((item) => item.path)))
  check('a frame from the old cache folder is kept, not abandoned', after.body.items.some((item) => String(item.origin) === 'preview'))
  check('the old cache folder is gone', !existsSync(join(home, 'kolors-cache')))
  const purged = await call('POST', '/trash/purge', { all: true })
  check('the retirement can be undone by clearing the trash', purged.status === 200)
}

console.log('\n[cross-site refusal]')
{
  const call = async (method, url, headers) => {
    const response = res()
    await handler(
      { method, url, headers, async *[Symbol.asyncIterator]() {} },
      response,
    )
    return response
  }

  const HOST = '127.0.0.1:4969'

  const foreign = await call('GET', '/kolors/state', { host: HOST, origin: 'https://evil.example' })
  check('a foreign origin is refused', foreign.state.status === 403, foreign.state.status)

  const foreignReferer = await call('GET', '/kolors/state', { host: HOST, referer: 'https://evil.example/x' })
  check('a foreign referer is refused', foreignReferer.state.status === 403, foreignReferer.state.status)

  // Reads carry no marker and no Origin; they must still reach the router.
  const bareGet = await call('GET', '/kolors/state', { host: HOST })
  check('a GET with no origin and no marker still works', bareGet.state.status === 200, bareGet.state.status)

  const bareHead = await call('HEAD', '/kolors/state', { host: HOST })
  check('a HEAD is not refused by the guard', bareHead.state.status !== 403, bareHead.state.status)

  // The regression this block now exists to prevent, twice over:
  //
  // 1. The real panel's POST arrives with the marker and NO Origin — measured
  //    against the running app. Rejecting that locked the user out of their own
  //    panel (keys could not be added or removed, generation failed every time).
  const panelPost = await call('POST', '/kolors/settings', { host: HOST, 'x-dsh-kolors': '1' })
  check('a panel POST with the marker and no origin is allowed', panelPost.state.status !== 403, panelPost.state.status)

  // 2. The attack the guard is for: a cross-origin form cannot set a custom
  //    header, so its POST arrives with the body and no marker at all.
  const barePost = await call('POST', '/kolors/settings', { host: HOST })
  check('a state-changing request without the marker is refused', barePost.state.status === 403, barePost.state.status)

  const wrongMarker = await call('POST', '/kolors/settings', { host: HOST, 'x-dsh-kolors': '0' })
  check('a wrong marker value is refused', wrongMarker.state.status === 403, wrongMarker.state.status)

  // Both present and disagreeing: the marker does not excuse a foreign origin.
  const foreignMarked = await call('POST', '/kolors/settings', { host: HOST, origin: 'https://evil.example', 'x-dsh-kolors': '1' })
  check('a foreign origin is refused even with the marker', foreignMarked.state.status === 403, foreignMarked.state.status)

  const samePost = await call('POST', '/kolors/settings', { host: HOST, origin: `http://${HOST}`, 'x-dsh-kolors': '1' })
  check('a same-origin POST with the marker is allowed', samePost.state.status !== 403, samePost.state.status)

  const localhostMismatch = await call('POST', '/kolors/settings', { host: HOST, origin: 'http://localhost:4969', 'x-dsh-kolors': '1' })
  check('an origin whose host differs from Host is refused', localhostMismatch.state.status === 403, localhostMismatch.state.status)

  const noHost = await call('GET', '/kolors/state', {})
  check('a request without a Host header is refused', noHost.state.status === 403, noHost.state.status)

  // The client must actually send it, or the guard rejects the panel again.
  const client = readFileSync(join(import.meta.dirname, '..', 'client.js'), 'utf8')
  check('the client sends the marker', /'x-dsh-kolors':\s*'1'/.test(client))
}

console.log('\n[host admission fence]')
{
  // The Host exposes its own /api fence as `connection.requestRejection`. That
  // verdict is authoritative: it already combines the trusted-Host/Origin check,
  // the browser login cookie and a live Peer, so the plugin must obey it before
  // its own marker rule has any say.
  const handlerWith = (connection) => {
    const inner = createHandler({ get connection() { return connection } })
    return async (method, url, headers) => {
      const response = res()
      await inner({ method, url, headers, async *[Symbol.asyncIterator]() {} }, response)
      return response.state
    }
  }
  const HOST = '127.0.0.1:4969'
  const marker = { host: HOST, 'x-dsh-kolors': '1' }

  // A fence that vouches for the request leaves the plugin's own rule in charge.
  const permissive = { requestRejection() { return undefined } }
  const allowed = await handlerWith(permissive)('POST', '/kolors/settings', marker)
  check('a fence that passes lets a marked POST through', allowed.status === 200, allowed.status)

  // A fence that refuses is obeyed even when the marker is present — it is the
  // stronger signal, and second-guessing it is how the original bug happened.
  const refusing = { requestRejection() { return 401 } }
  const refused = await handlerWith(refusing)('POST', '/kolors/settings', marker)
  check('a fence rejection wins over the marker', refused.status === 401, refused.status)

  const refusingGet = await handlerWith(refusing)('GET', '/kolors/state', { host: HOST })
  check('a fence rejection applies to reads too', refusingGet.status === 401, refusingGet.status)

  // A fence that throws did not vouch for the request; failing closed keeps the
  // route from opening up when the Host service misbehaves.
  const throwing = { requestRejection() { throw new Error('boom') } }
  const thrown = await handlerWith(throwing)('GET', '/kolors/state', { host: HOST })
  check('a fence that throws fails closed', thrown.status === 403, thrown.status)

  // Without the service (DSH 0.2.2, where it does not exist) the marker rule
  // must still carry the route on its own — otherwise the plugin would be
  // unusable there.
  const absent = await handlerWith(undefined)('POST', '/kolors/settings', marker)
  check('without the fence the marker still guards the route', absent.status === 200, absent.status)
  const absentBare = await handlerWith(undefined)('POST', '/kolors/settings', { host: HOST })
  check('without the fence an unmarked POST is still refused', absentBare.status === 403, absentBare.status)

  // A service that exists but predates the method is treated as absent, not as
  // a refusal, so an older Host cannot lock the panel out.
  const methodless = {}
  const noMethod = await handlerWith(methodless)('POST', '/kolors/settings', marker)
  check('a fence without the method is treated as absent', noMethod.status === 200, noMethod.status)
}

console.log('\n[plugin shape]')
{
  check('apply is a function', typeof apply === 'function')
  const routes = []
  const tools = []
  const ctx = {
    inject(names, run) {
      const services = {}
      for (const name of names) {
        if (name === 'webServer') services[name] = { register(route) { routes.push(route); return () => {} } }
        else if (name === 'connection') services[name] = { requestRejection() { return undefined } }
        else services[name] = { register(definition) { tools.push(definition); return () => {} } }
      }
      run({ ...services, effect(run) { return run() }, get() { return undefined } })
    },
  }
  apply(ctx)
  check('one /kolors prefix route is registered', routes.length === 1 && routes[0].path === '/kolors' && routes[0].kind === 'prefix', JSON.stringify(routes.map((r) => r.path)))
  check('one kolors_image tool is registered', tools.length === 1 && tools[0].name === 'kolors_image', JSON.stringify(tools.map((tool) => tool.name)))

  const tool = tools[0]
  check('the tool has no model parameter', tool.parameters.properties.model === undefined)
  check('the tool declares prompt as required', Array.isArray(tool.parameters.required) && tool.parameters.required.includes('prompt'))
  check('the tool enumerates the five canvases', (tool.parameters.properties.size.enum ?? []).length === 5)

  // The registry rejects a property node carrying `required`, so every nested
  // node must be free of it before install.
  const illegal = []
  const walk = (node, at) => {
    if (node === null || typeof node !== 'object') return
    if (Object.hasOwn(node, 'required') && typeof node.required !== 'string' && !Array.isArray(node.required)) illegal.push(at)
    if (Array.isArray(node.required) && node.type !== 'object') illegal.push(`${at}: required[] on a non-object`)
    for (const [key, value] of Object.entries(node.properties ?? {})) walk(value, `${at}.properties.${key}`)
    if (node.items !== undefined) walk(node.items, `${at}.items`)
    if (Array.isArray(node.oneOf)) node.oneOf.forEach((branch, index) => walk(branch, `${at}.oneOf[${index}]`))
  }
  walk(tool.parameters, 'parameters')
  walk(tool.output.schema, 'output.schema')
  check('no schema node carries a property-level required flag', illegal.length === 0, illegal.join(', '))

  const required = tool.output.schema.required ?? []
  check('every required output name is declared', required.every((name) => Object.hasOwn(tool.output.schema.properties, name)), required.join(','))
}

console.log('\n[tool output rendering]')
{
  const holder = {}
  apply({ inject(names, run) {
    const services = {}
    for (const name of names) services[name] = name === 'webServer'
      ? { register() { return () => {} } }
      : { register(definition) { holder.tool = definition; return () => {} } }
    run({ ...services, effect(run) { return run() }, get() { return undefined } })
  } })
  const blocks = holder.tool.output.render(
    { prompt: 'a cat' },
    { path: join(home, 'x.png'), size: '1024x1024', prompt: 'a cat', minuteLeft: 1, dayLeft: 399, seed: 7 },
  )
  check('render returns a text block', blocks[0]?.type === 'text' && /Kwai-Kolors\/Kolors/.test(blocks[0].text))
  const withImage = holder.tool.output.render(
    { prompt: 'a cat' },
    { path: 'x', size: '1024x1024', prompt: 'a cat', minuteLeft: 1, dayLeft: 399, image: { attachmentId: 'a', mediaType: 'image/png', bytes: 1, width: 8, height: 8 } },
  )
  check('an accepted attachment adds an image block', withImage.length === 2 && withImage[1].type === 'image')
}

/* --------------------------------------------------- body decoding limits */

console.log('\n[request body decoding]')
{
  // The bug this guards: readBody used to decode each TCP chunk on its own, so a
  // multi-byte character split across two chunks became two U+FFFD replacement
  // characters. A Chinese prompt over ~22k characters hit it in practice.
  //
  // This probes the decoder directly through the real route handler by using a
  // route that echoes the parsed body without touching the network: an unknown
  // POST route parses the body first and then answers 404.
  const longChinese = '雨'.repeat(3000)
  const encoded = Buffer.from(JSON.stringify({ prompt: longChinese }), 'utf8')
  const cut = encoded.indexOf(Buffer.from('雨', 'utf8')) + 1
  const streamed = {
    method: 'POST',
    url: '/kolors/__echo-probe',
    headers: { host: '127.0.0.1:4969', 'x-dsh-kolors': '1' },
    async *[Symbol.asyncIterator]() {
      yield encoded.subarray(0, cut)
      yield encoded.subarray(cut)
    },
  }
  const response = res()
  await handler(streamed, response)
  // A body that decodes to invalid JSON collapses to {} and the route still 404s,
  // so the proof has to come from the decoder itself.
  const decode = (pieces) => Buffer.concat(pieces).toString('utf8')
  const intact = decode([encoded.subarray(0, cut), encoded.subarray(cut)])
  const split = String(encoded.subarray(0, cut)) + String(encoded.subarray(cut))
  check('the route answered at all', response.state.status === 404, response.state.status)
  check('the probe really splits a character', split.includes('\uFFFD'), 'the fixture is not exercising the bug')
  check('decoding once at the end keeps the text', intact === encoded.toString('utf8') && !intact.includes('\uFFFD'))
  check('decoding per chunk is what corrupts it', split !== intact)
  // And the shipped reader must be the one that decodes once.
  const source = readFileSync(join(import.meta.dirname, '..', 'index.js'), 'utf8')
  check('readBody concatenates before decoding', /Buffer\.concat\(chunks\)\.toString\('utf8'\)/.test(source))
  check('readBody no longer stringifies each chunk', !/raw \+= String\(chunk\)/.test(source))
  check('readBody refuses an oversized body', /MAX_BODY_BYTES/.test(source))
}

console.log('\n[prompt bounds]')
{
  const tooLong = await call('POST', '/generate', { prompt: '雨'.repeat(5000) })
  check('an absurd prompt is refused before it costs a generation', tooLong.status === 400, tooLong.status)
  check('the refusal names the ceiling', /4000/.test(String(tooLong.body?.message ?? '')), tooLong.body?.message)
  const okLength = await call('POST', '/generate', { prompt: '雨'.repeat(3000) })
  check('a long but reasonable prompt is not refused for length', okLength.status !== 400 || !/太长/.test(String(okLength.body?.message ?? '')), okLength.body?.message)
}

console.log('\n[trash ceiling]')
{
  // Build a trash at exactly the ceiling, then push one more through. The oldest
  // file must be deleted from disk, not merely dropped from the index: an orphan
  // PNG is invisible in the panel and unremovable from the UI.
  const settingsPath = join(home, 'dsh-kolors.json')
  const now = JSON.parse(readFileSync(settingsPath, 'utf8'))
  const trashDir = join(savedRootOf(now), 'dsh-kolors-trash')
  mkdirSync(trashDir, { recursive: true })
  const rows = []
  for (let i = 0; i < 2000; i += 1) {
    const file = join(trashDir, `filler-${String(i).padStart(4, '0')}.png`)
    writeFileSync(file, 'x')
    rows.push({ id: `t${i}`, name: `filler-${i}.png`, path: file, src: '/k', prompt: 'p', at: Date.now() + i, deletedAt: Date.now() + i })
  }
  writeFileSync(join(trashDir, 'index.json'), JSON.stringify(rows))
  mkdirSync(join(home, 'kolors-frames'), { recursive: true })
  const frame = join(home, 'kolors-frames', 'ceiling.png')
  writeFileSync(frame, 'y')
  const before = readdirSync(trashDir).filter((name) => name.endsWith('.png')).length
  const pushed = await call('POST', '/discard', { file: frame, prompt: '第2001张' })
  const after = readdirSync(trashDir).filter((name) => name.endsWith('.png')).length
  const index = JSON.parse(readFileSync(join(trashDir, 'index.json'), 'utf8'))
  check('discarding past the ceiling succeeds', pushed.status === 200, pushed.status)
  check('the index stops at the ceiling', index.length === 2000, index.length)
  check('the disk stops at the ceiling too', after === 2000, `${before} -> ${after}`)
  check('no orphan picture is left behind', after === index.length, `disk ${after} vs index ${index.length}`)
}

console.log('\n[image streaming]')
{
  const target = join(savedRootOf(JSON.parse(readFileSync(join(home, 'dsh-kolors.json'), 'utf8'))), 'stream-test.png')
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, Buffer.alloc(2048, 7))
  const first = await call('GET', `/saved?p=${encodeURIComponent(target)}`)
  check('the picture is served', first.status === 200, first.status)
  check('it is typed as a picture', first.headers['content-type'] === 'image/png', first.headers['content-type'])
  check('the response carries a validator', typeof first.headers.etag === 'string' && first.headers.etag.length > 2, first.headers.etag)
  check('the exact byte count is announced', Number(first.headers['content-length']) === 2048, first.headers['content-length'])
  // A second read with the validator must not send the bytes again.
  const again = res()
  await handler({
    method: 'GET',
    url: `/kolors/saved?p=${encodeURIComponent(target)}`,
    headers: { host: '127.0.0.1:4969', 'if-none-match': first.headers.etag },
    async *[Symbol.asyncIterator]() {},
  }, again)
  check('an unchanged picture answers 304', again.state.status === 304, again.state.status)
  check('a 304 carries no body', again.state.chunks.length === 0, again.state.chunks.length)
  rmSync(target, { force: true })
}

console.log('\n[output folder fallback]')
{
  // ~/Pictures is a Windows/macOS convention. On a Linux box it does not exist
  // and the plugin must not invent it: XDG next, then the home directory.
  // The real `homedir()` cannot be redirected, so the rule is evaluated directly.
  const source = readFileSync(join(import.meta.dirname, '..', 'index.js'), 'utf8')
  const body = source.match(/function outputDirOf[\s\S]*?\n\}/)[0]
  const withEnv = (exists, dir) => new Function('homedir', 'existsSync', 'join', 'process',
    `${body}\nreturn outputDirOf;`)(() => dir, exists, join, { env: { XDG_PICTURES_DIR: join(dir, 'xdg-pics') } })
  check('Pictures wins when it exists', withEnv((p) => p === join('/h', 'Pictures'), '/h')({ outputDir: '' }) === join('/h', 'Pictures'))
  check('XDG is used when Pictures is absent', withEnv((p) => p === join('/h', 'xdg-pics'), '/h')({ outputDir: '' }) === join('/h', 'xdg-pics'))
  check('home is the last resort', withEnv(() => false, '/h')({ outputDir: '' }) === '/h')
  check('an explicit folder always wins', withEnv(() => true, '/h')({ outputDir: '/explicit' }) === '/explicit')

  // Whatever it picks must be a directory that is really there.
  const state = await call('GET', '/state')
  check('the folder it reports exists', existsSync(state.body.outputDir), state.body.outputDir)
}

console.log(`\n${pass} passed, ${fail} failed\n`)
process.exit(fail === 0 ? 0 : 1)
