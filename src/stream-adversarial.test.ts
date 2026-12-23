import assert from "node:assert/strict";
import { it } from "node:test";
import { createSseProcessor, translateJsonMessage, translateJsonResponse, translateSseStream } from "./stream.js";

const enc = new TextEncoder();
const deps = { inboundToolNameMap: { Bash: "bash" }, translateToolArgs: (s: string) => s };
const ev = (type: string, value: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`;
const start = (index: unknown) => ev("content_block_start", { index, content_block: { type: "tool_use", name: "Bash" } });
const delta = (index: unknown, partial_json: string) => ev("content_block_delta", { index, delta: { type: "input_json_delta", partial_json } });
const stop = (index: number) => ev("content_block_stop", { index });

it("fails explicitly on duplicate or invalid tool indices", () => {
  for (const input of [start(1) + delta(1, "secret") + start(1), start(null), start(1.5), delta(null, "secret")]) {
    const output = createSseProcessor(deps).feedChunk(input);
    assert.match(output, /event: error/);
    assert.doesNotMatch(output, /secret/);
  }
});

it("just ends when the upstream closes mid-call, so the host recovers and the cut-off call never runs", async () => {
  const warnings: string[] = [];
  const done = start(1) + delta(1, '{"command":"ls"}') + stop(1);
  const cut = start(2) + delta(2, '{"command":"rm -rf secret') + 'event: content_block_delta\ndata: {"partial_json":"secret';
  const body = new Response(done + cut).body!;
  const output = await new Response(translateSseStream(body, { ...deps, warn: (s) => warnings.push(s) }, { keepaliveMs: 0 })).text();

  assert.doesNotMatch(output, /event: error|secret/);
  assert.ok(output.includes(JSON.stringify('{"command":"ls"}')), "the finished call is delivered");
  assert.equal(output.match(/event: content_block_start/g)?.length, 2);
  assert.equal(output.match(/event: content_block_stop/g)?.length, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /ended early.*tool=Bash/);
  assert.doesNotMatch(warnings[0]!, /secret/);
});

it("fails explicitly when a pending frame or assembled tool input exceeds its limit", () => {
  const p = createSseProcessor(deps);
  assert.match(p.feedChunk("x".repeat(16 * 1024 * 1024 + 1)), /event: error/);
  const q = createSseProcessor(deps);
  q.feedChunk(start(1));
  const part = "x".repeat(8 * 1024 * 1024 + 1);
  q.feedChunk(delta(1, part));
  const output = q.feedChunk(delta(1, part));
  assert.match(output, /event: error/);
  assert.doesNotMatch(output, /xxxxxxxx/);
});

it("preserves unknown deltas, malformed frames and partial trailing frames", () => {
  const p = createSseProcessor(deps);
  const input = delta(7, "hi") + 'event: x\ndata: {broken\n\n';
  assert.equal(p.feedChunk(input), input);
  assert.equal(p.feedChunk("data: trailing"), "");
  assert.equal(p.flush(), "data: trailing");
});

it("keeps interleaved tool inputs separate and preserves literal names in text and arguments", () => {
  const p = createSseProcessor(deps);
  const text = ev("content_block_delta", { index: 3, delta: { type: "text_delta", text: '"name":"Bash" mcp_Foo' } });
  const arg = '{"name":"Bash","value":"mcp_Foo"}';
  const out = p.feedChunk(text + start(1) + start(2) + delta(1, arg.slice(0, 9)) + delta(2, '{"two":2}') + delta(1, arg.slice(9)) + stop(2) + stop(1));
  assert.ok(out.startsWith(text));
  assert.ok(out.includes(JSON.stringify(arg)));
  assert.ok(out.includes(JSON.stringify('{"two":2}')));
  assert.equal(p.flush(), "");
});

it("reassembles UTF-8 at every byte boundary in text and tool input", async () => {
  const input = ev("content_block_delta", { index: 3, delta: { type: "text_delta", text: "한😀" } }) + start(1) + delta(1, '{"value":"한😀"}') + stop(1);
  const bytes = enc.encode(input);
  for (let i = 1; i < bytes.length; i++) {
    const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes.slice(0, i)); c.enqueue(bytes.slice(i)); c.close(); } });
    const out = await new Response(translateSseStream(body, deps, { keepaliveMs: 0 })).text();
    assert.ok(out.includes("한😀"));
    assert.ok(out.includes(JSON.stringify('{"value":"한😀"}')));
  }
});

it("cancels one pending upstream read exactly once", async () => {
  let cancels = 0; let pulls = 0;
  const body = new ReadableStream<Uint8Array>({ pull() { pulls++; }, cancel() { cancels++; } });
  const reader = translateSseStream(body, deps, { keepaliveMs: 1 }).getReader();
  const pending = reader.read();
  await new Promise<void>((r) => setImmediate(r));
  await reader.cancel();
  await pending;
  const after = pulls;
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(cancels, 1); assert.equal(pulls, after);
});

it("propagates upstream errors after buffering a tool", async () => {
  const failure = new Error("upstream");
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
  const reader = translateSseStream(body, deps, { keepaliveMs: 2 }).getReader();
  controller.enqueue(enc.encode(start(1)));
  await reader.read();
  controller.error(failure);
  await assert.rejects(reader.read(), failure);
  await new Promise((r) => setTimeout(r, 10));
});

it("does not eagerly drain many tool blocks for a slow consumer", async () => {
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>({ pull(c) { pulls++; c.enqueue(enc.encode(start(pulls) + delta(pulls, "{}") + stop(pulls))); } });
  const stream = translateSseStream(body, deps, { keepaliveMs: 0 });
  await new Promise<void>((r) => setImmediate(r));
  assert.ok(pulls <= 3, `pulled ${pulls} blocks`);
  await stream.cancel();
});

it("cancels upstream after an oversized frame and emits only one error", async () => {
  let cancels = 0;
  const body = new ReadableStream<Uint8Array>({ pull(c) { c.enqueue(enc.encode("x".repeat(16 * 1024 * 1024 + 1))); }, cancel() { cancels++; } });
  const result = await new Response(translateSseStream(body, deps, { keepaliveMs: 0 })).text();
  assert.equal((result.match(/event: error/g) ?? []).length, 1);
  assert.equal(cancels, 1);
  assert.doesNotMatch(result, /xxxxxxxx/);
});

it("reassembles a CRLF split inside a tool block", () => {
  const p = createSseProcessor(deps);
  const input = (start(1) + delta(1, '{"x":1}') + stop(1)).replace(/\n/g, "\r\n");
  const boundary = input.indexOf("\r\n", input.indexOf("partial_json"));
  const out = p.feedChunk(input.slice(0, boundary + 1)) + p.feedChunk(input.slice(boundary + 1)) + p.flush();
  assert.ok(out.includes(JSON.stringify('{"x":1}')));
  assert.doesNotMatch(out, /event: error/);
});

it("preserves a complete stream without message_stop", () => {
  const p = createSseProcessor(deps);
  const out = p.feedChunk(start(1) + delta(1, "{}") + stop(1)) + p.flush();
  assert.match(out, /event: content_block_stop/);
  assert.doesNotMatch(out, /event: error/);
});

it("bounds nonstreaming JSON and leaves malformed bodies unchanged", async () => {
  const logs: string[] = [];
  assert.equal(translateJsonMessage("{bad", { ...deps, debug: (s) => logs.push(s) }), "{bad");
  assert.equal(logs.length, 1);
  const response = new Response("x".repeat(16 * 1024 * 1024 + 1), { headers: { "content-type": "application/json" } });
  const limited = await translateJsonResponse(response, deps);
  // A success status would hand the host an error envelope as if it were a message.
  assert.equal(limited.ok, false);
  assert.equal(limited.status, 502);
  const result = await limited.json() as { type: string; error: { message: string } };
  assert.equal(result.type, "error");
  assert.match(result.error.message, /limit/);
  assert.doesNotMatch(result.error.message, /xxxxxxxx/);
});

it("fails explicitly when tool input buffered across open calls exceeds the aggregate limit", () => {
  const p = createSseProcessor(deps);
  const sixMiB = "y".repeat(6 * 1024 * 1024);
  const output = p.feedChunk(start(1) + delta(1, sixMiB) + start(2) + delta(2, sixMiB) + start(3) + delta(3, sixMiB));
  assert.match(output, /event: error/);
  assert.match(output, /buffered/i);
  assert.doesNotMatch(output, /yyyyyyyy/);
});

it("fails explicitly when too many tool calls are open at once", () => {
  const p = createSseProcessor(deps);
  const output = p.feedChunk(Array.from({ length: 33 }, (_, i) => start(i) + delta(i, "secret")).join(""));
  assert.match(output, /event: error/);
  assert.doesNotMatch(output, /secret/);
});

it("passes a JSON body it does not translate through with its exact bytes", async () => {
  const bytes = [123, 98, 97, 100, 13, 10, 255];
  const response = new Response(new Uint8Array(bytes), { headers: { "content-type": "application/json" } });
  const translated = await translateJsonResponse(response, deps);
  assert.deepEqual([...new Uint8Array(await translated.arrayBuffer())], bytes);
});

it("takes linear time over a large frame that arrives in small chunks", () => {
  const p = createSseProcessor(deps);
  const frame = `event: ping\ndata: ${JSON.stringify({ type: "ping", pad: "x".repeat(1024 * 1024) })}\n\n`;
  let out = "";
  const startedAt = performance.now();
  for (let at = 0; at < frame.length; at += 64) out += p.feedChunk(frame.slice(at, at + 64));
  // Rescanning the whole buffer per chunk took over 10 s here; a linear pass takes milliseconds.
  assert.ok(performance.now() - startedAt < 2_000, `${Math.round(performance.now() - startedAt)} ms`);
  assert.equal(out, frame);
  assert.equal(p.feedChunk(ev("ping", {}) + "\r\n"), ev("ping", {}));
  assert.equal(p.flush(), "\n");
});

it("translates a JSON message whose tool call has no input, or an inherited name", () => {
  const message = (block: object) => JSON.stringify({ type: "message", content: [{ type: "tool_use", id: "t", ...block }] });
  assert.equal(JSON.parse(translateJsonMessage(message({ name: "Bash" }), deps)).content[0].name, "bash");
  for (const name of ["constructor", "toString", "__proto__"]) {
    const input = message({ name, input: {} });
    assert.deepEqual(JSON.parse(translateJsonMessage(input, deps)), JSON.parse(input));
    const block = { index: 1, content_block: { type: "tool_use", id: "t", name, input: {} } };
    const out = createSseProcessor(deps).feedChunk(ev("content_block_start", block));
    assert.equal(JSON.parse(out.split("data: ")[1]!).content_block.name, name);
  }
});

it("keeps a translator failure's text and an odd tool name out of the log", () => {
  const logs: string[] = [];
  const p = createSseProcessor({ inboundToolNameMap: {}, translateToolArgs: () => { throw new Error("secret"); }, debug: (s) => logs.push(s) });
  p.feedChunk(ev("content_block_start", { index: 1, content_block: { type: "tool_use", name: "odd\nname" } }) + delta(1, "{}") + stop(1));
  assert.equal(logs.length, 1);
  assert.doesNotMatch(logs[0]!, /secret|\n/);
});
