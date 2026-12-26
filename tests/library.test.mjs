import assert from "node:assert/strict";
import test from "node:test";
import {
  createState, fromPreset, makeRow, migrateLegacy, normalizeState,
  exportJsonLines, parseText, readFiles, selectRows, toPreset,
} from "../web/library.js";

test("CSV reads a named column, quotes and original physical row numbers", () => {
  const csv = '\ufeffid, Prompt ,comment\r\n1,"a, ""quoted""\r\nline",ok\r\n2,,skip\r3,"b\rc\nd",ok\n4,z,end';
  const result = parseText(csv, "a.csv");
  assert.deepEqual(result.rows.map(row => [row.text, row.source, row.sourceRow]), [
    ['a, "quoted"\r\nline', "a.csv", 2], ["b\rc\nd", "a.csv", 5], ["z", "a.csv", 8],
  ]);
  assert.equal(result.skipped, 1);
  assert.deepEqual(parseText("a,10\nb,11", "A.CSV").rows.map(row => row.text), ["a", "b"]);
  assert.throws(() => parseText('prompt\none\n"unfinished', "broken.csv"), /line 3/);
  const padded = parseText('id,prompt\r\n1, \t"first\r\nsecond" \r\n2, "third"', "padded.csv");
  assert.deepEqual(padded.rows.map(r => [r.text, r.sourceRow]), [["first\r\nsecond", 2], ["third", 4]]);
});

test("JSON and JSONL import the same structured prompts with the complete composition", async () => {
  const prompts = Array.from({ length: 100 }, (_, i) => ({
    high_level_description: "A blue teapot " + i,
    style_description: { lighting: "window light" },
    compositional_deconstruction: { background: "wall", elements: [{ type: "obj", bbox: [20, 40, 900, 950] }] },
  }));
  const data = JSON.stringify(prompts, null, 2);
  const lines = prompts.map(item => JSON.stringify(item)).join("\r\n");
  const array = await readFiles([new File([data], "captions.json")]);
  const stream = await readFiles([new File([lines], "captions.jsonl")]);
  for (const result of [array, stream]) {
    assert.deepEqual(result.errors, []);
    assert.equal(result.skipped, 0);
    assert.deepEqual(result.rows.map(row => JSON.parse(row.text)), prompts);
  }
  assert.equal(parseText(JSON.stringify(prompts[0]), "single.json").rows[0].text, array.rows[0].text);
  assert.deepEqual(exportJsonLines(stream.rows).trimEnd().split("\n").map(line => JSON.parse(line)), prompts);
  assert.throws(() => parseText('"ok"\n\n{malformed}', "errors.jsonl"), /line 3/);
});

test("structured captions take precedence over library wrapper fields", () => {
  for (const extra of [{ rows: 2 }, { prompts: ["detail"] }]) {
    const json = JSON.stringify({ high_level_description: "Teapot", style_description: "ink", ...extra });
    for (const name of ["a.json", "a.jsonl"]) {
      assert.deepEqual(parseText(json, name).rows.map(row => row.text), [json]);
    }
  }
  for (const key of ["prompts", "rows"]) {
    const json = JSON.stringify({ [key]: ["one", "two"] });
    assert.deepEqual(parseText(json, "a.json").rows.map(row => row.text), ["one", "two"]);
  }
});

test("JSONL export preserves selected order, trigger, multiline prompts and literal braces", () => {
  const state = normalizeState({
    rows: ["A\nB", { text: "disabled", enabled: false }, '{"prompt":"literal"}', "{plain}", "中文"],
    selection: { shuffle: true, shuffleSeed: "roundtrip", skipCompleted: true },
  });
  assert.equal(state.selection.skipCompleted, true);
  assert.equal(createState().selection.skipCompleted, false);
  const selected = selectRows(state);
  for (const trigger of ["", "trigger"]) {
    const file = exportJsonLines(selected, trigger);
    const imported = parseText(file, "selected.jsonl");
    assert.deepEqual(imported.rows.map(row => row.text), selected.map(row => trigger ? trigger + "\n" + row.text : row.text));
  }
});

test("file import handles UTF-8, GBK and UTF-16 BOM and reports undecodable input", async () => {
  const files = [
    new File([new Uint8Array([0xd6, 0xd0, 0xce, 0xc4])], "gbk.txt"),
    new File(["中文"], "utf8.txt"),
    new File(["\ufeff中文"], "bom.txt"),
    new File([new Uint8Array([0xff, 0xfe, 0x2d, 0x4e, 0x87, 0x65])], "le.txt"),
    new File([new Uint8Array([0xfe, 0xff, 0x4e, 0x2d, 0x65, 0x87])], "be.txt"),
    new File([new Uint8Array([0xff])], "broken.txt"),
  ];
  const result = await readFiles(files);
  assert.deepEqual(result.rows.map(row => row.text), Array(5).fill("中文"));
  assert.deepEqual(result.errors.map(error => error.source), ["broken.txt"]);
});

test("TXT preserves the whole file, JSON accepts lists, named objects and scalar text", () => {
  assert.equal(parseText("  A\r\n\nB  ", "a.txt").rows[0].text, "  A\r\n\nB  ");
  assert.deepEqual(parseText("a\n\nb", "paste.txt", { lines: true }).rows.map(r => r.sourceRow), [1, 3]);
  const entries = ["alpha", "", { content: "A\nB", enabled: false }, { text: "third" }];
  const result = parseText(JSON.stringify({ prompts: entries }), "test.json");
  assert.deepEqual(result.rows.map(r => [r.text, r.enabled, r.sourceRow]), [
    ["alpha", true, 1], ["A\nB", false, 3], ["third", true, 4],
  ]);
  assert.equal(parseText('{"value":"x"}', "a.json").rows[0].text, "x");
  assert.equal(parseText('"x"', "a.json").rows[0].text, "x");
  assert.throws(() => parseText('{"x":3}', "a.json"));
});

test("file preview sorts relative paths naturally, reports failures, keeps large files intact", async () => {
  function file(path, content) {
    return { webkitRelativePath: path, name: path.split("/").pop(), text: async () => content };
  }
  const count = 10010;
  const csv = "id,text\n" + Array.from({ length: count }, (_, i) => `${i},text${i}`).join("\n");
  const preview = await readFiles([
    file("set/10/file.txt", "end"), file("set/2/data.csv", csv),
    file("set/1/malformed.json", "{"), file("set/1/image.png", "ignored"),
  ]);
  assert.equal(preview.rows.length, count + 1);
  assert.equal(preview.rows[0].source, "set/2/data.csv");
  assert.equal(preview.rows[count - 1].sourceRow, count + 1);
  assert.equal(preview.rows[count].text, "end");
  assert.equal(preview.errors.length, 1);
  assert.equal(preview.errors[0].source, "set/1/malformed.json");
});

test("inclusive range and stable manual IDs survive gaps, editing and serialization", () => {
  const state = createState();
  state.rows = ["A", "", "B", "C", "D"].map(s => makeRow(s));
  state.rows[2].enabled = false;
  Object.assign(state.selection, { mode: "range", start: 2, end: 4 });
  assert.deepEqual(selectRows(state).map(r => r.text), ["C"]);
  state.selection.mode = "manual";
  state.selection.manualIds = [state.rows[4].id, state.rows[0].id];
  state.rows.unshift(makeRow("insert"));
  state.rows[1].text = "edited";
  const restored = normalizeState(JSON.parse(JSON.stringify(state)));
  assert.deepEqual(selectRows(restored).map(r => r.text), ["edited", "D"]);
  assert.deepEqual(restored.rows.map(r => r.id), state.rows.map(r => r.id));
});

test("sampling and shuffling use independent seeds and never reorder the library", () => {
  const state = createState();
  state.rows = Array.from({ length: 5000 }, (_, i) => makeRow(String(i)));
  Object.assign(state.selection, { mode: "random", randomCount: 90, sampleSeed: "A", shuffleSeed: "B" });
  const selected = () => selectRows(state).map(r => Number(r.text));
  const sample = selected();
  assert.equal(new Set(sample).size, 90);
  assert.deepEqual([...sample].sort((a, b) => a - b), sample);
  assert.deepEqual(selected(), sample);
  state.selection.shuffle = true;
  const shuffled = selected();
  assert.notDeepEqual(shuffled, sample);
  assert.deepEqual(new Set(shuffled), new Set(sample));
  state.selection.shuffleSeed = "C";
  assert.notDeepEqual(selected(), shuffled);
  assert.deepEqual(new Set(selected()), new Set(sample));
  state.selection.shuffle = false;
  state.selection.sampleSeed = "D";
  assert.notDeepEqual(selected(), sample);
  assert.deepEqual(state.rows.map(r => Number(r.text)), Array.from({ length: 5000 }, (_, i) => i));
  state.selection.randomCount = 10000;
  assert.equal(selected().length, 5000);
  state.selection.randomCount = 0;
  assert.equal(selected().length, 0);
});

test("legacy workflow migration retains all active settings and hidden 100th-slot history", () => {
  const pairs = Array.from({ length: 100 }, () => ["", true]);
  pairs[0] = ["first", true];
  pairs[1] = ["disabled", false];
  pairs[99] = ["last\nline", true];
  const values = ["old carrier", "English", 2, "tag", false, ...pairs.flat(), false, 0, 0, 0, "Old"];
  const state = migrateLegacy(values);
  assert.equal(state.language, "en");
  assert.equal(state.trigger, "tag");
  assert.equal(state.presetEnabled, false);
  assert.equal(state.presetName, "Old");
  assert.equal(state.rows.at(-1).sourceRow, 100);
  assert.equal(state.rows.at(-1).text, "last\nline");
  assert.deepEqual(selectRows(state).map(row => row.text), ["first"]);
  state.selection.mode = "all";
  assert.deepEqual(selectRows(state).map(row => row.text), ["first", "last\nline"]);
  const named = migrateLegacy({ count: 100, prompt_99: "last", enable_99: false });
  assert.equal(named.rows[99].enabled, false);
  assert.equal(named.rows[99].text, "last");
  assert.equal(migrateLegacy(["current carrier"]).rows[0].text, "current carrier");
  assert.equal(migrateLegacy({ prompt: "queued\ntext" }).rows[0].text, "queued\ntext");
  assert.equal(migrateLegacy(undefined), null);
});

test("old named presets and current presets round trip selection, IDs and trigger", () => {
  const old = { name: "2026", trigger: "global", prompts: ["A", "", "B"], enabled: [false, true, true] };
  const state = fromPreset(old);
  assert.deepEqual(selectRows(state).map(row => row.text), ["B"]);
  Object.assign(state.selection, { mode: "manual", manualIds: [state.rows[2].id] });
  assert.deepEqual(fromPreset(toPreset(state, "saved")), state);
  assert.equal(state.trigger, "global");
});
