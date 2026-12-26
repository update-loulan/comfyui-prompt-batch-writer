/** Browser-side feeder for the Loulan prompt library. Active batches are checkpointed in IndexedDB. */
const WRITER = "Loulan-prompt";
const WINDOW = 6;
const installed = new WeakMap();
const copy = value => JSON.parse(JSON.stringify(value));
// Also omit library copies carried by third-party workflow metadata.
const copyForImage = value => JSON.parse(JSON.stringify(value, (key, item) => key === "loulanBatch" ? undefined : item));

function liveNodes(graph, prefix = "", result = new Map(), ancestry = new Set()) {
  if (!graph || ancestry.has(graph)) return result;
  const branch = new Set(ancestry).add(graph);
  for (const node of graph.nodes ?? graph._nodes ?? []) {
    const id = prefix + node.id;
    result.set(id, node);
    if (node.subgraph) liveNodes(node.subgraph, id + ":", result, branch);
  }
  return result;
}

function upstream(output, targets) {
  const pending = [...targets].map(String);
  const ids = new Set();
  while (pending.length) {
    const id = pending.pop();
    if (ids.has(id) || !Object.hasOwn(output, id)) continue;
    ids.add(id);
    for (const input of Object.values(output[id].inputs ?? {})) {
      if (Array.isArray(input) && input.length === 2 && Number.isInteger(input[1])) pending.push(String(input[0]));
    }
  }
  return ids;
}

function serializedNodes(workflow) {
  const definitions = new Map((workflow.definitions?.subgraphs ?? []).map(sub => [sub.id, sub]));
  const nodes = new Map();
  function visit(graph, prefix, parents) {
    if (parents.has(graph)) return;
    const seen = new Set(parents).add(graph);
    for (const node of graph.nodes ?? []) {
      const id = prefix + node.id;
      nodes.set(id, node);
      const sub = definitions.get(node.type);
      if (sub) visit(sub, id + ":", seen);
    }
  }
  visit(workflow, "", new Set());
  return nodes;
}

function writerMetadata(node, text) {
  if (node.properties) delete node.properties.loulanBatch;
  node.widgets_values = [text];
  if (node.widgets_values_named) node.widgets_values_named = { prompt: text };
}

// Strip every library, including unused definitions. Each image can be opened
// as a one-row workflow, regardless of the number of rows in the editor.
function stripLibraries(data) {
  for (const graph of [data.workflow, ...(data.workflow.definitions?.subgraphs ?? [])]) {
    for (const node of graph.nodes ?? []) {
      if (node.type === WRITER) writerMetadata(node, "");
    }
  }
  for (const entry of Object.values(data.output)) {
    if (entry.class_type === WRITER) entry.inputs = { prompt: "" };
  }
}

function widgetLocation(id, node, widget) {
  return { id, name: widget.name, index: (node.widgets ?? []).filter(w => w.serialize !== false).indexOf(widget) };
}

function setWidgetValue(nodes, location, value) {
  const node = nodes.get(location.id);
  if (!node) return;
  if (Array.isArray(node.widgets_values) && location.index >= 0) node.widgets_values[location.index] = value;
  if (node.widgets_values_named) node.widgets_values_named[location.name] = value;
}

// Trace promoted input slots from a subgraph instance to their flattened
// consumers. A single host widget can drive several interior nodes.
function destinations(node, input, id, seen = new Set()) {
  const slot = node.subgraph?.inputNode?.slots?.find(slot => slot.name === input.name);
  if (!slot || seen.has(slot)) return [];
  const visited = new Set(seen).add(slot);
  const result = [];
  for (const linkId of slot.linkIds ?? []) {
    const link = node.subgraph.getLink?.(linkId);
    const end = link?.resolve?.(node.subgraph);
    if (!end?.inputNode || !end.input) continue;
    const child = end.inputNode;
    const childId = id + ":" + child.id;
    if (child.subgraph) result.push(...destinations(child, end.input, childId, visited));
    else {
      const widget = child.getWidgetFromSlot?.(end.input) ?? child.widgets?.find(w => w.name === end.input.name);
      if (widget) result.push({ id: childId, node: child, widget });
    }
  }
  return result;
}

// A connected text widget can still carry an older prompt in the PNG workflow.
// Use the compiled connection to distinguish it from intentional static text.
function stripPromptFallbacks(workflow, live, output, writerId) {
  const nodes = serializedNodes(workflow);
  const fields = new Map();
  function fedByWriter(id, name) {
    const ref = output[id]?.inputs?.[name];
    return Array.isArray(ref) && String(ref[0]) === writerId && ref[1] === 0;
  }
  for (const [id, node] of live) {
    const serialized = nodes.get(id);
    if (!serialized) continue;
    const promoted = node.subgraph ? (node.inputs ?? []).filter(input => input.widgetId) : null;
    for (const input of promoted ?? node.inputs ?? []) {
      if (input.type !== "STRING") continue;
      const widget = node.getWidgetFromSlot?.(input)
        ?? node.widgets?.find(w => w.name === (input.widget?.name ?? input.name));
      if (!widget) continue;
      const index = promoted ? promoted.indexOf(input) : widgetLocation(id, node, widget).index;
      const name = promoted ? input.name : widget.name;
      let connected = fedByWriter(id, input.name);
      if (promoted) {
        const ends = destinations(node, input, id);
        connected = input.link != null && ends.length > 0 && ends.every(t => fedByWriter(t.id, t.widget.name));
      }
      // Multiple instances share the same serialized subgraph definition.
      // Preserve a default still used by another instance of that definition.
      if (!fields.has(serialized)) fields.set(serialized, new Map());
      const byName = fields.get(serialized);
      byName.set(name, { index, clear: connected && byName.get(name)?.clear !== false });
    }
  }
  for (const [node, byName] of fields) {
    for (const [name, {index, clear}] of byName) {
      if (!clear) continue;
      if (Array.isArray(node.widgets_values) && typeof node.widgets_values[index] === "string") node.widgets_values[index] = "";
      if (typeof node.widgets_values_named?.[name] === "string") node.widgets_values_named[name] = "";
    }
  }
}

function controlMode(widget) {
  return widget.linkedWidgets?.find(w =>
    ["randomize", "increment", "decrement", "increment-wrap"].includes(w.value)
    && (typeof w.beforeQueued === "function" || /control_after_generate/.test(w.name))
  )?.value;
}

function collectControls(live, output) {
  const controls = [];
  function add(targets, liveWidget, locations) {
    const first = targets[0];
    if (!first) return;
    const mode = controlMode(first.widget);
    const keys = targets.filter(({ id, widget }) => {
      const inputs = output[id]?.inputs;
      return inputs && Object.hasOwn(inputs, widget.name) && !Array.isArray(inputs[widget.name]);
    }).map(({ id, widget }) => ({ id, name: widget.name }));
    if (!mode || !keys.length) return;
    const options = first.widget.options ?? {};
    const filter = first.widget.linkedWidgets?.find(w => w.type === "string")?.value;
    let choices = Array.isArray(options.values) ? [...options.values] : null;
    if (choices && filter) {
      let match = s => String(s).toLowerCase().includes(String(filter).toLowerCase());
      if (filter.startsWith("/") && filter.endsWith("/")) {
        try { const re = new RegExp(filter.slice(1, -1)); match = s => re.test(String(s)); } catch { /* use literal */ }
      }
      choices = choices.filter(match);
    }
    controls.push({ mode, keys, locations, liveWidget, choices, source: first,
      min: Math.max(-(2 ** 50), options.min ?? 0), max: Math.min(2 ** 50, options.max ?? 1),
      step: options.step2 ?? 1, value: output[keys[0].id].inputs[keys[0].name] });
  }
  for (const [id, node] of live) {
    if (node.subgraph) {
      const promoted = (node.inputs ?? []).filter(input => input.widgetId);
      for (const [index, input] of promoted.entries()) {
        if (input.link != null || node.isInputConnected?.(node.inputs.indexOf(input))) continue;
        const targets = destinations(node, input, id);
        const hostWidget = node.getWidgetFromSlot?.(input);
        if (hostWidget) add(targets, hostWidget, [{ id, name: input.name, index },
          ...targets.map(t => widgetLocation(t.id, t.node, t.widget))]);
      }
    } else {
      for (const widget of node.widgets ?? []) {
        if (!controlMode(widget)) continue;
        if ((node.inputs ?? []).some(input => input.link != null && (input.widget?.name ?? input.name) === widget.name)) continue;
        add([{ id, node, widget }], widget, [widgetLocation(id, node, widget)]);
      }
    }
  }
  return controls;
}

function nextValue(c) {
  if (c.choices) {
    if (!c.choices.length) return c.value;
    const size = c.choices.length;
    let i = c.choices.indexOf(c.value);
    if (c.mode === "randomize") i = Math.floor(Math.random() * size);
    else if (c.mode === "increment-wrap") i = (i + 1) % size;
    else i += c.mode === "decrement" ? -1 : 1;
    return c.choices[Math.min(size - 1, Math.max(0, i))];
  }
  if (typeof c.value !== "number") return c.value;
  if (c.mode === "randomize") return Math.floor(Math.random() * ((c.max - c.min) / c.step)) * c.step + c.min;
  return Math.max(c.min, Math.min(c.max, c.value + (c.mode === "decrement" ? -c.step : c.step)));
}

function makePayload(run, item) {
  const payload = copy(run.template);
  const row = run.rows[Math.floor(item.index / run.repeat)];
  payload.output[run.writerId].inputs = { prompt: row };
  const nodes = serializedNodes(payload.workflow);
  writerMetadata(nodes.get(run.writerId), row);
  for (const [index, control] of run.controls.entries()) {
    const value = item.values[index];
    for (const { id, name } of control.keys) payload.output[id].inputs[name] = value;
    for (const location of control.locations) setWidgetValue(nodes, location, value);
  }
  return payload;
}

// A job may run only its valid outputs. A success event for another output
// does not prove that the branch using this prompt actually ran.
function writerOutputRejected(run, response) {
  if (response.error) return true;
  const output = run.template.output;
  return Object.values(response.node_errors ?? {}).some(error => {
    const ids = error?.dependent_outputs;
    if (!Array.isArray(ids) || !ids.length) return true;
    return ids.some(id => !Object.hasOwn(output, id) || upstream(output, [id]).has(run.writerId));
  });
}

// Progress changes per item; a large workflow and its prompts are written just once.
// Local checkpoint keys include the server's base path, Comfy user and graph node.
function openJournal() {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("loulan-prompt-queue", 1);
    open.onupgradeneeded = () => {
      const db = open.result;
      db.createObjectStore("plans");
      db.createObjectStore("progress", { keyPath: "id" }).createIndex("owner", "key");
      db.createObjectStore("completed", { keyPath: ["id", "row"] }).createIndex("owner", "key");
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
}

function transaction(db, stores, mode, work) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    const store = name => tx.objectStore(name);
    tx.onabort = () => reject(tx.error || new Error("Queue checkpoint aborted"));
    try {
      const result = work(store);
      tx.oncomplete = () => resolve(result);
    } catch (error) {
      tx.abort();
      reject(error);
    }
  });
}

function serializePlan(run) {
  return {
    template: run.template, rows: run.rows, digests: run.digests, partner: run.partner, number: run.number,
    beforeMode: run.beforeMode, writerId: run.writerId, repeat: run.repeat,
    // Do not persist live API objects, browser credentials or callback arguments.
    args: run.args[0] ? [Array.isArray(run.args[0]) ? run.args[0] : { queueNodeIds: run.args[0].queueNodeIds }] : [],
    controls: run.controls.map(({ keys, locations, mode, choices, min, max, step }) =>
      ({ keys, locations, mode, choices, min, max, step })),
  };
}

function serializeProgress(run) {
  return {
    id: run.id, key: run.key, createdAt: run.createdAt, language: run.language, phase: run.phase,
    total: run.total, submitted: run.submitted, completed: run.completed, attempts: run.attempts,
    skipped: run.skipped, unknown: run.unknown, cancelledFailures: run.cancelledFailures,
    partialFailures: run.partialFailures, firstPrepared: run.firstPrepared,
    rejected: run.rejected, blocked: run.blocked, message: run.message, priority: run.priority,
    pending: [...run.pending], failedItems: [...run.failedItems], retryItems: [...run.retryItems],
    reservation: run.reservation, values: run.controls.map(c => c.value),
    options: { partialExecutionTargets: run.options?.partialExecutionTargets, previewMethod: run.options?.previewMethod },
  };
}

function uid() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map(n => n.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

function fullText(trigger, text) {
  return trigger ? trigger + "\n" + text : text;
}

async function fingerprint(text) {
  if (globalThis.crypto?.subtle) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map(n => n.toString(16).padStart(2, "0")).join("");
  }
  // Browsers on non-secure LAN origins may not expose WebCrypto.
  let left = 2166136261, right = 5381;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    left = Math.imul(left ^ ch, 16777619);
    right = Math.imul(right, 33) ^ ch;
  }
  return [text.length, left, right].join("-");
}

// Only a single tab may feed or reconcile a restored batch. A reload releases
// the prior page's lock automatically, including when the renderer crashes.
async function claimRun(run) {
  if (!globalThis.navigator?.locks) return true;
  return new Promise((resolve, reject) => {
    navigator.locks.request("loulan-prompt:" + run.id, { ifAvailable: true }, lock => {
      if (!lock) { resolve(false); return; }
      return new Promise(release => { run.release = release; resolve(true); });
    }).catch(reject);
  });
}

// The frontend generates the request body inside api.queuePrompt. Supply an ID
// on this one call only, so a reload between POST and ACK can find the job.
function senderFor(api, reservation) {
  return new Proxy(api, {
    get(target, key) {
      if (key === "fetchApi") return (route, init, ...args) => {
        if (route === "/prompt" && init?.method === "POST" && typeof init.body === "string") {
          const body = JSON.parse(init.body);
          body.prompt_id = reservation.id;
          reservation.injected = true;
          init = { ...init, body: JSON.stringify(body) };
        }
        return target.fetchApi(route, init, ...args);
      };
      return Reflect.get(target, key, target);
    },
  });
}

function status(run) {
  return { id: run.id, createdAt: run.createdAt, skipped: run.skipped, phase: run.phase,
    total: run.total, submitted: run.submitted, queued: run.pending.size - run.running.size,
    running: run.running.size, completed: run.completed,
    failed: run.failedItems.size + Number(run.rejected) + (run.partialFailures ?? 0), cancelled: run.cancelledFailures,
    attempts: run.attempts, unknown: run.unknown, recovering: !!run.recovering,
    canRetry: !!run.canRetry && !run.busy && !run.recovering,
    canResume: run.phase === "paused" && !run.recovering,
    canStop: !run.stopping && (run.busy || run.pending.size > 0 || ["feeding", "paused"].includes(run.phase)),
    message: run.message };
}

function failure(message, safe = false) {
  return Object.assign(new Error(message), { safe });
}

export function installBatchQueue(app, api, { getState, getSelection, notify = () => {}, onStatus = () => {} }) {
  if (installed.has(app)) return installed.get(app);
  const nativeQueue = app.queuePrompt;
  const originalApp = nativeQueue.bind(app);
  const nativeApi = api.queuePrompt;
  const originalApi = nativeApi.bind(api);
  const firstPayloads = new WeakMap();
  const outbound = new WeakMap();
  const byNode = new WeakMap();
  const groups = new Map();
  let journal;
  const receipts = new Map();
  const earlyEvents = new Map();
  let firstCall = null;
  let preparing = null;
  let inFlight = 0;

  const root = () => app.rootGraph ?? app.graph;
  const lang = (run, cn, en) => run.language === "en" ? en : cn;
  const hasWork = run => run.retryItems.size || (!run.blocked && run.submitted < run.total);
  const finished = run => !run.busy && !run.stopping && !run.reservation && !run.pending.size
    && (["done", "cancelled"].includes(run.phase) || (run.phase === "failed" && !run.canRetry));

  function publish(run) {
    const node = run.group.nodeRef.deref();
    if (!node) return;
    try { onStatus(node, status(run)); } catch (e) { console.error("[Loulan-prompt]", e); }
  }

  function storageFailure(group, error) {
    if (group.storageError) return;
    group.storageError = true;
    console.warn("[Loulan-prompt] Local checkpoint unavailable", error?.name);
    notify("Loulan-prompt · 浏览器存储不可用，刷新后可能无法恢复进度。 / Local checkpoints unavailable.");
  }

  function checkpoint(run, { plan = false, success } = {}) {
    const group = run.group;
    if (!group.db || group.storageError) return Promise.resolve();
    const removePlan = finished(run);
    const state = serializeProgress(run);
    state.compact = removePlan;
    return transaction(group.db, ["progress", "plans", "completed"], "readwrite", store => {
      store("progress").put(state);
      if (removePlan) store("plans").delete(run.id);
      else if (plan) store("plans").put(serializePlan(run), run.id);
      if (success) store("completed").put({ key: group.key, id: run.id, ...success });
    }).then(() => { run.checkpointed = true; }).catch(error => storageFailure(group, error));
  }

  function settle(run, success) {
    if (["feeding", "paused"].includes(run.phase) && !hasWork(run)) run.phase = run.blocked ? "failed" : "submitted";
    if (run.phase === "submitted" && run.pending.size === 0) run.phase = run.partialFailures ? "failed" : "done";
    run.canRetry = run.phase === "failed" && ((!run.blocked && run.submitted < run.total) || run.failedItems.size > 0);
    const saved = checkpoint(run, { success });
    if (finished(run)) {
      run.template = null;
      run.rows = [];
      run.digests = [];
      run.controls = [];
      run.node = null;
      run.seen.clear();
      saved.then(() => run.release?.());
    }
    publish(run);
  }

  function groupFor(node) {
    const graph = root();
    const known = byNode.get(node);
    if (known && known.graph === graph && graph.id === known.graphId) return known.group;
    const writerId = [...liveNodes(graph)].find(([, n]) => n === node)?.[0];
    if (!writerId) return known?.group;
    const stable = graph.id && graph.id !== "00000000-0000-0000-0000-000000000000";
    const key = JSON.stringify([api.api_base, api.user, stable ? graph.id : uid(), writerId]);
    let group = groups.get(key);
    if (!group) {
      group = { key, runs: [], completed: new Map(), fingerprints: new WeakMap() };
      groups.set(key, group);
      if (stable && globalThis.indexedDB) {
        group.ready = restoreGroup(group).catch(error => storageFailure(group, error));
      }
    }
    group.nodeRef = new WeakRef(node);
    byNode.set(node, { graph, graphId: graph.id, group });
    return group;
  }

  function recordSuccess(group, id, digest) {
    if (!group.completed.has(digest)) group.completed.set(digest, new Set());
    group.completed.get(digest).add(id);
  }

  // The UI needs a synchronous count. Compute only missing digests off the
  // render path, then refresh once. Submission waits for the exact result.
  function prepareSelection(group, state, rows) {
    const pending = [];
    for (const row of rows) {
      let entry = group.fingerprints.get(row);
      if (!entry || entry.text !== row.text || entry.trigger !== state.trigger) {
        entry = { text: row.text, trigger: state.trigger };
        group.fingerprints.set(row, entry);
        entry.ready = fingerprint(fullText(state.trigger, row.text)).then(digest => { entry.digest = digest; });
      }
      if (!entry.digest) pending.push(entry.ready);
    }
    if (pending.length) return Promise.all(pending);
  }

  function filterSelection(node, state, rows) {
    if (!state.selection?.skipCompleted) return rows;
    const group = groupFor(node);
    if (group?.completed.size && !group.previewPending) {
      group.previewPending = prepareSelection(group, state, rows);
      group.previewPending?.then(() => {
        group.previewPending = null;
        const current = group.nodeRef.deref();
        if (current) onStatus(current, group.runs[0] ? status(group.runs[0]) : null);
      });
    }
    const seen = new Set();
    return rows.filter(row => {
      const text = fullText(state.trigger, row.text);
      const entry = group?.fingerprints.get(row);
      if (seen.has(text) || (entry && entry.text === row.text && entry.trigger === state.trigger
        && group.completed.has(entry.digest))) return false;
      seen.add(text);
      return true;
    });
  }

  async function restoreGroup(group) {
    journal ??= openJournal();
    const db = group.db = await journal;
    const [states, completed] = await transaction(db, ["progress", "completed"], "readonly",
      store => ["progress", "completed"].map(name => store(name).index("owner").getAll(group.key)));
    for (const row of completed.result) recordSuccess(group, row.id, row.digest);
    for (const state of states.result.sort((a, b) => b.createdAt - a.createdAt)) {
      const run = { ...state, group, checkpointed: true, pending: new Map(state.pending),
        retryItems: new Map(state.retryItems), failedItems: new Map(state.failedItems),
        running: new Set(), seen: new Set(), controls: [], rows: [] };
      if (state.compact) {
        group.runs.push(run);
        continue;
      }
      const owner = await claimRun(run);
      if (!owner) {
        notify(lang(run, "其他页面正在处理此批次，请在原页面操作，或关闭原页面后刷新。",
          "This batch is open in another tab. Use that tab, or close it and refresh."));
        continue;
      }
      const plan = await transaction(db, ["plans"], "readonly", store => store("plans").get(run.id));
      if (plan.result) {
        Object.assign(run, plan.result);
        run.node = group.nodeRef.deref();
        if (!globalThis.navigator?.locks) {
          notify(lang(run, "浏览器未提供跨页锁。请只在一个页面继续该批次。",
            "Cross-tab locking is unavailable. Resume this batch in a single tab."));
        }
        run.controls.forEach((control, i) => { control.value = state.values[i]; });
        if (run.phase === "feeding") run.phase = "paused";
        if (run.reservation) {
          // Never re-submit an in-flight item automatically. Reconcile its
          // preassigned prompt ID just like an acknowledged queue receipt.
          const { id, item, retry } = run.reservation;
          run.reservation = null;
          run.pending.set(id, item);
          run.attempts++;
          if (retry) {
            run.failedItems.delete(item.index);
            run.retryItems.delete(item.index);
          } else {
            run.submitted++;
            for (const control of run.controls) control.value = nextValue(control);
          }
        }
        for (const id of run.pending.keys()) {
          run.seen.add(id);
          receipts.set(id, run);
        }
        run.recovering = run.pending.size > 0;
      } else {
        run.release?.();
      }
      group.runs.push(run);
      if (plan.result) {
        settle(run);
        if (run.recovering) void reconcile(run);
      } else publish(run);
    }
    if (group.runs.length) publish(group.runs[0]);
  }

  async function clearHistory(node) {
    const group = groupFor(node);
    if (!group) return;
    const ids = new Set(group.runs.filter(run => !run.busy && !run.pending.size && !run.stopping &&
      ["done", "cancelled", "failed"].includes(run.phase)).map(run => run.id));
    if (!ids.size) return;
    for (const run of group.runs) if (ids.has(run.id)) run.release?.();
    group.runs = group.runs.filter(run => !ids.has(run.id));
    for (const [digest, owners] of group.completed) {
      for (const id of owners) if (ids.has(id)) owners.delete(id);
      if (!owners.size) group.completed.delete(digest);
    }
    if (group.db) {
      await transaction(group.db, ["progress", "plans", "completed"], "readwrite", store => {
        for (const id of ids) {
          store("plans").delete(id);
          store("progress").delete(id);
          store("completed").delete(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]));
        }
      }).catch(error => storageFailure(group, error));
    }
    onStatus(node, group.runs.length ? status(group.runs[0]) : null);
  }

  function stop(run, error, retryable) {
    if (run.phase === "cancelled") return;
    run.phase = "failed";
    run.blocked = !retryable;
    run.rejected = retryable && !error.accepted && !run.retryItems.size;
    const reason = error?.response?.error?.message ?? error?.message ?? String(error);
    run.message = lang(run, "已停止提交", "Submission stopped") + " (" + run.submitted + "/" + run.total + "). " + reason;
    notify(run.message);
    settle(run);
  }

  function eventFor(id, kind) {
    const run = receipts.get(id);
    if (!run) {
      // A very quick cached job can finish before its HTTP receipt arrives.
      if (inFlight && id) {
        if (earlyEvents.size >= 128) earlyEvents.delete(earlyEvents.keys().next().value);
        earlyEvents.set(id, kind);
      }
      return;
    }
    let success;
    if (kind === "running") {
      if (run.running.has(id)) return;
      run.running.add(id);
    }
    else {
      receipts.delete(id);
      const item = run.pending.get(id);
      run.pending.delete(id);
      run.running.delete(id);
      if (kind === "completed" && item.writerRejected) {
        // Some outputs were accepted. Never auto-retry or deduplicate this row.
        run.partialFailures = (run.partialFailures ?? 0) + 1;
      } else if (kind === "completed") {
        run.completed++;
        const row = Math.floor(item.index / run.repeat);
        success = { row, digest: item.digest };
        recordSuccess(run.group, run.id, item.digest);
      } else if (kind === "missing" && run.phase === "cancelled") {
        run.cancelledFailures++;
      } else if (kind === "missing") {
        run.unknown++;
        run.message = lang(run, "任务已从队列和历史记录中移除，请核对结果。", "Job removed from queue and history. Check its result.") + " " + id;
        if (run.phase === "feeding") run.phase = "paused";
        else if (run.phase === "submitted") run.phase = "failed";
      } else if (run.phase !== "cancelled") {
        run.failedItems.set(item.index, item);
        run.phase = "failed";
        run.message = lang(run, "执行失败或中断。重试将使用该任务原来的提示词和种子。", "Execution failed or was interrupted. Retry uses the original prompt and seed.") + " " + id;
      } else run.cancelledFailures++;
    }
    if (!run.pending.size) run.recovering = false;
    settle(run, success);
    schedule(run);
  }
  for (const [type, kind] of [["execution_start", "running"], ["execution_success", "completed"],
    ["execution_interrupted", "failed"], ["execution_error", "failed"]]) {
    api.addEventListener?.(type, e => eventFor(e.detail?.prompt_id, kind));
  }

  async function jobState(id) {
    if (!api.fetchApi) return (await api.getJobDetail(id))?.status;
    const response = await api.fetchApi("/jobs/" + encodeURIComponent(id));
    if (response.ok) return (await response.json()).status;
    if (response.status !== 404) return;
    // Older backends do not expose /jobs. Check the live queue before
    // history, so a normal transition from running to complete is safe.
    const queue = await api.getQueue({ throwOnError: true });
    const matches = item => (item.prompt?.[1] ?? item.id ?? item[1]) === id;
    if (queue.Running.some(matches)) return "running";
    if (queue.Pending.some(matches)) return "pending";
    const history = await api.fetchApi("/history/" + encodeURIComponent(id));
    if (history.ok) return (await history.json())[id]?.status?.status_str || "missing";
    if (history.status === 404) return "missing";
  }

  async function reconcile(run) {
    if (run.reconciling) return;
    run.reconciling = true;
    clearTimeout(run.poll);
    run.poll = null;
    let checked = true;
    try {
      for (const id of [...run.pending.keys()]) {
        if (!run.pending.has(id)) continue;
        const phase = await jobState(id);
        if (!run.pending.has(id)) continue;
        if (["completed", "success"].includes(phase)) eventFor(id, "completed");
        else if (["cancelled", "canceled", "failed", "error"].includes(phase)) eventFor(id, "failed");
        else if (["running", "in_progress"].includes(phase)) eventFor(id, "running");
        else if (phase === "missing") eventFor(id, "missing");
        else if (!["pending", "queued", "held"].includes(phase)) checked = false;
      }
    } catch { checked = false; }
    run.reconciling = false;
    if (run.recovering && (checked || !run.pending.size)) {
      run.recovering = false;
      settle(run);
    }
    schedule(run);
  }

  function schedule(run) {
    if (run.pending.size && !run.poll && !run.reconciling && (api.getJobDetail || api.fetchApi)) {
      run.poll = setTimeout(() => void reconcile(run), run.recovering || run.phase === "cancelled" ? 2500 : 20000);
      run.poll?.unref?.();
    }
    if (run.phase === "feeding" && !run.recovering && !run.busy && hasWork(run) && run.pending.size < WINDOW) {
      void pump(run);
    }
  }

  async function cancelPending(run) {
    if (!run.pending.size) return;
    const ids = [...run.pending.keys()];
    const response = await api.fetchApi("/jobs/cancel", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ job_ids: ids }),
    });
    if (!response.ok) {
      // Only use ID-scoped operations. Older backends may ignore a body
      // passed to /interrupt and stop an unrelated user's running job.
      if (![404, 405].includes(response.status)) throw new Error("Cancel returned HTTP " + response.status);
      const removed = await api.fetchApi("/queue", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ delete: ids }),
      });
      if (!removed.ok) throw new Error("Delete returned HTTP " + removed.status);
      run.message = lang(run, "后端仅支持移除本批排队项，当前运行项会继续。", "Queued items removed. This backend cannot safely interrupt a running job.");
    }
    await reconcile(run);
  }

  async function stopBatch(node, id) {
    const run = runFor(node, id);
    if (!run || run.stopping || run.recovering) return;
    run.stopping = true;
    run.phase = "cancelled";
    run.message = "";
    settle(run);
    try {
      await cancelPending(run);
      // A POST already in progress may obtain its receipt during cancellation.
      if (run.sending) await run.sending;
      if (run.pending.size) await cancelPending(run);
    } catch (error) {
      run.message = lang(run, "已停止提交，部分任务取消状态待核对。", "Submission stopped. Check pending cancellations.") + " " + error.message;
      notify(run.message);
    } finally {
      run.stopping = false;
      settle(run);
      schedule(run);
    }
  }

  function accepted(run, response, item, retry) {
    const id = response?.prompt_id;
    if (!id) {
      const explicit = response === false || !!response?.error || !!Object.keys(response?.node_errors ?? {}).length;
      throw failure(response?.error?.message ?? lang(run, "没有收到任务 ID，请检查队列。", "No job ID received. Check the queue."), explicit);
    }
    if (run.seen.has(id) || receipts.has(id)) throw failure("Duplicate prompt_id: " + id);
    run.seen.add(id);
    if (run.attempts === 0) run.priority = response.number;
    run.attempts++;
    if (retry) {
      run.retryItems.delete(item.index);
      run.failedItems.delete(item.index);
    } else run.submitted++;
    receipts.set(id, run);
    run.pending.set(id, item);
    if (earlyEvents.has(id)) {
      const kind = earlyEvents.get(id);
      earlyEvents.delete(id);
      eventFor(id, kind);
    }
    publish(run);
  }
  function numberFor(run) {
    if (run.number !== -1 || !run.submitted) return run.number;
    // Comfy's /prompt returns an integer priority for front=true and accepts
    // floating priorities. Reserve the gap before the preceding integer job.
    if (!Number.isFinite(run.priority)) throw failure("Missing queue-front priority.");
    const index = run.retryItems.size ? run.retryItems.keys().next().value : run.submitted;
    return run.priority + (index + (index === 0 ? 0.5 : 0)) / (run.total + 1);
  }

  async function send(run, options, nativeData) {
    if (run.phase !== "feeding") throw failure("Submission paused.", true);
    if (nativeData && !run.submitted) {
      for (const control of run.controls) {
        const { id, name } = control.keys[0];
        const current = nativeData.output[id]?.inputs?.[name] ?? control.value;
        // Capture native before-queue changes once. A rejected first POST
        // can be retried after the user has edited the live seed.
        if (!run.firstPrepared) control.value = current;
        else if (!Object.is(current, control.value)) control.detached = true;
      }
      run.firstPrepared = true;
    }
    const retry = !!run.retryItems.size;
    const item = retry ? run.retryItems.values().next().value :
      { index: run.submitted, values: run.controls.map(control => control.value) };
    item.digest ??= run.digests[Math.floor(item.index / run.repeat)];
    const payload = makePayload(run, item);
    const number = numberFor(run);
    if (nativeData) Object.assign(nativeData, payload);
    const id = uid();
    const reservation = run.reservation = { id, item, retry };
    await checkpoint(run);
    if (run.checkpointed && run.group.storageError) {
      run.reservation = null;
      throw failure(lang(run, "无法更新本地批次记录，请检查浏览器空间后刷新并核对进度。",
        "Could not update the checkpoint. Check browser storage and reload before continuing."));
    }
    if (run.phase !== "feeding") {
      run.reservation = null;
      throw failure("Submission paused.", true);
    }
    outbound.set(payload, reservation);
    let releaseRequest;
    run.sending = new Promise(resolve => { releaseRequest = resolve; });
    inFlight++;
    try {
      const response = nativeData ? await nativeApi.call(senderFor(api, reservation), number, payload, options)
        : await api.queuePrompt(number, payload, options);
      run.reservation = null;
      // accepted() can synchronously consume a completion received before
      // the HTTP response. Persist the same marker on pending items for reload.
      if (response?.prompt_id) item.writerRejected = writerOutputRejected(run, response);
      accepted(run, response, item, retry);
      if (!retry) {
        const live = liveNodes(root());
        const origin = run.group.runs[0] === run && live.get(run.writerId) === run.node;
        for (const [i, control] of run.controls.entries()) {
          control.value = nextValue(control);
          if (!nativeData && origin && control.sync && live.get(control.source.id) === control.source.node &&
              controlMode(control.source.widget) === control.mode && Object.is(control.liveWidget.value, control.lastLive)) {
            const next = run.beforeMode ? item.values[i] : control.value;
            try {
              control.liveWidget.value = next;
              control.liveWidget.callback?.(next);
              control.lastLive = next;
            } catch (error) {
              control.sync = false;
              console.warn("[Loulan-prompt] Updating live widget", error);
            }
          } else if (!nativeData) control.sync = false;
        }
      }
      await checkpoint(run);
      if (Object.keys(response.node_errors ?? {}).length || response.error) {
        const error = failure(lang(run, "服务器接受了部分输出，但报告了节点错误。", "Server accepted the job with node errors."), true);
        error.accepted = true;
        throw error;
      }
      return response;
    } catch (error) {
      // If the response to a retry was lost, its former execution failure is
      // no longer proof that it is safe to submit that logical item again.
      if (!safeToRetry(error) && !error.accepted) {
        // A lost response can still represent a successful POST. Reconcile
        // the preassigned id, without submitting that logical item a second time.
        if (!reservation.injected) {
          if (retry) {
            run.failedItems.delete(item.index);
            run.retryItems.delete(item.index);
          }
          run.unknown++;
        } else if (!run.pending.has(id) && !run.seen.has(id)) {
          accepted(run, { prompt_id: id }, item, retry);
          if (!retry) for (const control of run.controls) control.value = nextValue(control);
          run.recovering = run.pending.has(id);
          if (run.recovering) void reconcile(run);
          error.uncertain = true;
        }
      }
      throw error;
    } finally {
      run.reservation = null;
      releaseRequest();
      run.sending = null;
      inFlight--;
      if (!inFlight) earlyEvents.clear();
    }
  }

  api.queuePrompt = async function (number, data, options, ...args) {
    if (outbound.has(data)) return nativeApi.call(senderFor(api, outbound.get(data)), number, data, options, ...args);
    // QueueSubmission can rebuild the envelope as { ...compiled, output }.
    // Match only the workflow object from this specific native compilation.
    const ctx = firstPayloads.get(data?.workflow);
    if (ctx && ctx === firstCall && !ctx.called) {
      ctx.called = true;
      const run = ctx.run;
      try {
        if (liveNodes(root()).get(run.writerId) !== run.node) throw failure(lang(run, "工作流已切换，请重新运行。", "Workflow changed before submission. Run it again."), true);
        run.options = options;
        return await send(run, options, data);
      } catch (error) {
        ctx.error = error;
        throw error;
      }
    }
    if (firstCall && !firstCall.called) {
      throw failure("Overlapping queue call or incompatible ComfyUI queue wrapper. No job submitted.", true);
    }
    // A non-batch execution with an unused/disabled writer still embeds its
    // graph in the PNG. Preserve its API values, but remove dormant libraries.
    if (data?.workflow && [data.workflow, ...(data.workflow.definitions?.subgraphs ?? [])]
      .some(g => g.nodes?.some(n => n.type === WRITER))) {
      data = copyForImage(data);
      const nodes = serializedNodes(data.workflow);
      for (const graph of [data.workflow, ...(data.workflow.definitions?.subgraphs ?? [])]) {
        for (const node of graph.nodes ?? []) if (node.type === WRITER) writerMetadata(node, "");
      }
      for (const [id, entry] of Object.entries(data.output)) {
        if (entry.class_type === WRITER && nodes.has(id)) writerMetadata(nodes.get(id), entry.inputs.prompt ?? "");
      }
    }
    return originalApi(number, data, options, ...args);
  };

  async function nativeItem(run) {
    if (firstCall || app.processingQueue || app.queueSubmission?.processingQueue) throw failure(lang(run, "ComfyUI 正在提交另一个任务。", "ComfyUI is submitting another job."), true);
    const verifyOrigin = () => {
      const graph = root();
      if (liveNodes(graph).get(run.writerId) !== run.node) {
        throw failure(lang(run, "请返回原工作流后重试。", "Return to the original workflow and retry."), true);
      }
      return graph;
    };
    verifyOrigin();
    const initial = !run.attempts;
    const previousAttempts = run.attempts;
    const ctx = { run, called: false };
    // Only the native method's own compilation receives the receipt marker.
    // A concurrent workflow export or direct API caller cannot claim it.
    const receiver = new Proxy(app, {
      get(target, name) {
        if (name === "rootGraph") return verifyOrigin();
        // Newer frontends delegate queuing to a QueueSubmission instance
        // which captures the original app. Only this call sees our receiver.
        if (name === "queueSubmission" && target.queueSubmission?.app === target) {
          return new Proxy(target.queueSubmission, {
            get(queue, key) { return key === "app" ? receiver : Reflect.get(queue, key, queue); },
          });
        }
        if (name === "graphToPrompt") return async (...args) => {
          const data = await target.graphToPrompt(...args);
          firstPayloads.set(data.workflow, ctx);
          return data;
        };
        return Reflect.get(target, name, target);
      },
      set(target, name, value) { return Reflect.set(target, name, value, target); },
    });
    firstCall = ctx;
    try {
      const result = await nativeQueue.call(receiver, numberFor(run), 1, ...run.args);
      if (ctx.error) throw ctx.error;
      if (!ctx.called || result === false) {
        const error = failure(lang(run, "ComfyUI 停止了提交。", "ComfyUI stopped submission."), true);
        error.accepted = run.attempts !== previousAttempts;
        throw error;
      }
      if (initial) {
        for (const control of run.controls) {
          if (!control.liveWidget || control.detached) continue;
          control.lastLive = control.liveWidget.value;
          control.sync = true;
          if (!run.beforeMode) control.value = control.lastLive;
        }
      }
    } finally { firstCall = null; }
  }
  function safeToRetry(error) {
    return error?.safe === true || (error?.status >= 400 && error.status < 500 && error.status !== 408);
  }
  async function pump(run) {
    run.busy = true;
    try {
      while (run.phase === "feeding" && hasWork(run) && run.pending.size < WINDOW) {
        if (!run.submitted || run.partner) await nativeItem(run);
        else await send(run, run.options);
        // Finish each complete request before reserving the next cursor.
      }
    } catch (error) {
      if (error.uncertain && run.phase === "feeding") {
        run.phase = "paused";
        run.message = lang(run, "提交响应丢失，已按任务 ID 核对，请检查批次后继续。", "Lost receipt. Check the batch before continuing.");
      } else if (run.phase !== "paused" || (!error.uncertain && !safeToRetry(error))) {
        // Pausing an in-flight POST must not turn a lost, untrackable
        // receipt into a resumable cursor at the very same row.
        stop(run, error, safeToRetry(error));
      }
    } finally {
      run.busy = false;
      settle(run);
      schedule(run);
    }
  }

  function runFor(node, id) {
    const runs = groupFor(node)?.runs ?? [];
    const run = id ? runs.find(batch => batch.id === id) : runs[0];
    if (run && run.template) run.node = node;
    return run;
  }

  const controller = {
    listBatches(node) { return groupFor(node)?.runs.map(status) ?? []; },
    getStatus(node, id) { const run = runFor(node, id); return run ? status(run) : null; },
    filterSelection,
    clearHistory,
    stopBatch,
    pause(node, id) {
      const run = runFor(node, id);
      if (run?.phase === "feeding") { run.phase = "paused"; settle(run); }
    },
    resume(node, id) {
      const run = runFor(node, id);
      if (run?.phase === "paused" && !run.recovering) { run.phase = "feeding"; settle(run); schedule(run); }
    },
    retry(node, id) {
      const run = runFor(node, id);
      if (run?.phase === "failed" && run.canRetry && !run.busy && !run.recovering) {
        run.retryItems = new Map(run.failedItems);
        run.phase = "feeding"; run.rejected = false; run.canRetry = false; run.message = "";
        settle(run); schedule(run);
      }
    },
    cancel(node, id) {
      const run = runFor(node, id);
      if (run && ["feeding", "paused", "failed"].includes(run.phase)) {
        run.phase = "cancelled"; run.canRetry = false; settle(run);
      }
    },
  };

  app.queuePrompt = async function (number = 0, batchCount = 1, ...args) {
    if (preparing || firstCall) { notify("Loulan-prompt · 正在提交 / Submission in progress"); return false; }
    const graph = root();
    const live = liveNodes(graph);
    if (![...live.values()].some(n => (n.comfyClass ?? n.type) === WRITER)) return originalApp(number, batchCount, ...args);
    const ticket = {};
    preparing = ticket;
    try {
      const data = await app.graphToPrompt(graph);
      const partial = Array.isArray(args[0]) ? args[0] : args[0]?.queueNodeIds;
      const outputs = Object.keys(data.output).filter(id => live.get(id)?.constructor?.nodeData?.output_node === true);
      const selected = partial?.length ? new Set(partial.map(String)) : null;
      const targets = selected ? outputs.filter(id => selected.has(id)) : outputs;
      const active = upstream(data.output, targets);
      const writers = [...active].filter(id => data.output[id].class_type === WRITER);
      if (!writers.length) return originalApp(number, batchCount, ...args);
      const writerId = writers[0];
      const node = live.get(writerId);
      const state = getState(node);
      const run = { node, writerId, language: state.language };
      if (writers.length !== 1) {
        notify(lang(run, "有多个提示词节点参与本次执行，请每次选择一个。", "Multiple prompt writers feed these outputs. Select one per run."));
        return false;
      }
      const group = groupFor(node);
      if (!group) throw failure("Cannot identify the active workflow.");
      await group.ready;
      if (liveNodes(root()).get(writerId) !== node) throw failure("Workflow changed before submission.");
      if (group.runs.some(previous => previous.phase === "feeding" || previous.busy)) {
        notify(lang(run, "此批次仍在提交。", "This batch is already being submitted."));
        return false;
      }
      const selectedRows = getSelection(state);
      const prepared = prepareSelection(group, state, selectedRows);
      const entries = selectedRows.map(row => group.fingerprints.get(row));
      const dedup = state.selection?.skipCompleted;
      await prepared;
      const rows = [], digests = [], seen = new Set();
      for (const entry of entries) {
        if (dedup && (group.completed.has(entry.digest) || seen.has(entry.digest))) continue;
        if (dedup) seen.add(entry.digest);
        rows.push(fullText(entry.trigger, entry.text));
        digests.push(entry.digest);
      }
      if (!rows.length) { notify(lang(run, "没有选中有效提示词。", "No eligible prompts selected.")); return false; }
      const repeat = Math.max(1, Math.trunc(Number(batchCount) || 1));
      if (!Number.isSafeInteger(rows.length * repeat)) { notify(lang(run, "批次数无效。", "Invalid batch count.")); return false; }
      const template = copyForImage(data);
      stripLibraries(template);
      stripPromptFallbacks(template.workflow, live, data.output, writerId);
      if (!serializedNodes(template.workflow).has(writerId)) throw failure("Cannot locate Loulan-prompt in workflow metadata.");
      Object.assign(run, { id: uid(), group, key: group.key, createdAt: Date.now(), skipped: selectedRows.length - rows.length,
        template, controls: collectControls(live, data.output), rows, digests, repeat, total: rows.length * repeat,
        args, number, partner: [...active].some(id => live.get(id)?.constructor?.nodeData?.api_node),
        beforeMode: app.ui?.settings?.getSettingValue?.("Comfy.WidgetControlMode") === "before",
        submitted: 0, completed: 0, attempts: 0, unknown: 0, cancelledFailures: 0,
        pending: new Map(), running: new Set(), seen: new Set(),
        failedItems: new Map(), retryItems: new Map(), phase: "feeding",
        rejected: false, canRetry: false, message: "" });
      if (!await claimRun(run)) throw failure("Could not reserve this batch.");
      group.runs.unshift(run);
      await checkpoint(run, { plan: true });
      publish(run);
      preparing = null;
      await pump(run);
      return !["failed", "cancelled"].includes(run.phase);
    } catch (error) {
      notify(String(error?.message ?? error));
      return false;
    } finally { if (preparing === ticket) preparing = null; }
  };
  installed.set(app, controller);
  return controller;
}
