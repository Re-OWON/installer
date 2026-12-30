"use strict";
/* The release file as the page gets it: read and checked with the pinned loader, or loaded from the server of the page, and what the page says of it.
   Loaded after rl_session.js, rl_page_start.js, rl_page_words.js and rl_page_update.js, before rl_page_state.js, whose Controller (`page` here) has a short method for each step. */
const RLPageRelease = ((wire, session, pageStart, words, update) => {
const {reasonOf, Failure} = wire, {releaseParts} = session, {loaderFileFault, WebRelease} = pageStart;
const {NO_RELEASE, WEB_RELEASE, NO_FILE, CHOOSE_YOURSELF} = words;

// The name of a chosen file, with the version when the page loaded it itself.
const nameOf = (file) => (file.version ? `${file.name}, version ${file.version}` : file.name);
// The release on the server of the page has no file for the board of the scope.
const noFile = (s) => !!s.web && s.board !== null && !s.web.boards.includes(s.board);
const noRelease = (s) => (noFile(s) ? NO_FILE : NO_RELEASE(s.board));
// What the page says of the release file, chosen or not.
const releaseLine = (s) => (s.release ? `Release file: ${nameOf(s.release)}.` : s.web && s.backup !== "proven" ? WEB_RELEASE(s.web.version) : noRelease(s));

async function readFile(file) {
  try { return new Uint8Array(await file.arrayBuffer()); } catch (err) { throw new Failure(`The file ${file.name} cannot be read (${reasonOf(err)}).`); }
}

// A release file with the loader of `pin`: {blob, parts}.
async function readRelease(file, pin) {
  const blob = await readFile(file), parts = releaseParts(file.name, blob), fault = await loaderFileFault(parts.loader, pin);
  if (fault) throw new Failure(fault);
  return {blob, parts};
}

// Runs `step` that loads from the web; a Failure is answered as the sentence for the user, who then chooses the file.
async function unlessFailed(page, step) {
  try { await step(); } catch (err) { if (err instanceof Failure) return `${err.message} ${CHOOSE_YOURSELF(page.state.board)}`; throw err; }
}

/* The newest release on the server of the page (`get`: its fetch): any file of it for its loader; the file of the scope is taken behind the backup.
   Without it the user chooses the file: a message, no error of a step. */
async function loadRelease(page, get) {
  page.set({message: await unlessFailed(page, async () => {
    const web = await WebRelease.open(get), {parts} = await readRelease(await web.file(web.boards[0]), page.pin);
    page.web = Object.assign(web, {loader: parts.loader});
    if (!page.state.release) page.loaderImage = web.loader;
    page.set({web: {version: web.version, boards: web.boards, models: update.modelsOf(web)}});
  }) ?? null});
}

/* The file of the web release for the board that the proven backup names, unless the user chose a file or nothing is installed on this scope
   (`neverInstalls` of the state, asked once a file for another scope is dropped). The answer: the sentences that the user is told, none when all is well. */
async function takeBoardFile(page, neverInstalls) {
  const {release, board} = page.state;
  if (!page.web || (release && (!release.version || page.releaseBoard === board))) return [];
  if (release) page.dropRelease();                  // the page took it for another scope
  if (board === null || noFile(page.state) || neverInstalls(page.state)) return [];
  const failed = await unlessFailed(page, async () => page.takeRelease(await page.web.file(board), {version: page.web.version}));
  return failed ? [failed] : [];
}

return {nameOf, noFile, noRelease, releaseLine, readFile, readRelease, loadRelease, takeBoardFile};
})(typeof module === "object" ? require("../common/rl_wire.js") : RLWire, typeof module === "object" ? require("../common/rl_session.js") : RLSession,
  typeof module === "object" ? require("./rl_page_start.js") : RLPageStart, typeof module === "object" ? require("./rl_page_words.js") : RLPageWords,
  typeof module === "object" ? require("./rl_page_update.js") : RLPageUpdate);
if (typeof module === "object") module.exports = RLPageRelease;
