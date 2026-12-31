"use strict";
/* The loader by the update function of the original firmware: when the page offers the starter of the web release for the model, and how it saves
   the file. The last way: "Start the loader" and OWON's own update stand before it. Loaded after rl_session.js, rl_stock.js and rl_page_words.js,
   before rl_page_release.js and rl_page_state.js, whose Controller (`page` here) has a short method for each step.
   state.started: the start from the original firmware in this visit, {model (of its *IDN? or picked by the user, or null), failed}, or null: none, or a loader answered. */
const RLPageUpdate = ((session, stock, words) => {
const {boardOf} = session, {MODELS} = stock, {NOT_FROM_HERE} = words;

const FILE_NAME = "Scope.upp";                      // the name under which the original firmware looks for an update on its drive
const CHOOSE_MODEL = "Choose the model of your scope first.";
const SAVED = (model) => `The update file for the ${model} is saved as ${FILE_NAME}.`;

// Only for a board on which the loader has run: OWON's update has erased the original app before our loader starts.
const TRIED_BOARDS = new Set(MODELS.filter(({tried}) => tried).map(({tag}) => boardOf(tag)));
const rowFor = (packages, {model, tag}) => packages.find((row) => row && row.model === model && row.board === boardOf(tag) && TRIED_BOARDS.has(row.board));
// The models that `web` (a WebRelease) has such a file for.
const modelsOf = ({packages}) => MODELS.filter((known) => rowFor(packages, known)).map(({model}) => model);

const modelOf = (s) => s.stock?.model ?? s.started?.model ?? null;
const afterUpdate = (s) => s.link === "original" && s.stock?.kind === "older";      // OWON's own update stands before this way
function offered(s) {
  const failed = !!s.started?.failed && !["noWay", "otherModel"].includes(s.stock?.kind), model = modelOf(s), models = s.web?.models ?? [];
  if (s.afterCommit || s.unwritten || s.restore.begun || !(failed || afterUpdate(s))) return false;
  return model === null ? models.length > 0 : models.includes(model);
}

function gates(s, idle) {
  const here = [offered(s), NOT_FROM_HERE];
  return {pickModel: [idle, here], saveUpdate: [idle, here, [modelOf(s) !== null, CHOOSE_MODEL]]};
}

const startBegins = (page) => page.set({started: {model: modelOf(page.state), failed: false}});
const startFailed = (page) => { if (page.state.started) page.set({started: {...page.state.started, failed: true}}); };
const pickModel = (page, model) => page.change("pickModel", () => page.set({started: {...page.state.started, model}}));

function save(page) {
  return page.act("saveUpdate", async () => {
    const model = modelOf(page.state), row = rowFor(page.web.packages, MODELS.find((known) => known.model === model));
    page.download(FILE_NAME, await page.web.bytes(row));
    page.set({message: SAVED(model)});
  });
}

return {modelsOf, modelOf, afterUpdate, offered, gates, startBegins, startFailed, pickModel, save};
})(typeof module === "object" ? require("../common/rl_session.js") : RLSession, typeof module === "object" ? require("../common/rl_stock.js") : RLStock,
  typeof module === "object" ? require("./rl_page_words.js") : RLPageWords);
if (typeof module === "object") module.exports = RLPageUpdate;
