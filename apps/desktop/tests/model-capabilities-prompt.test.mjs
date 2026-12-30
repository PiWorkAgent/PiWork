/**
 * The standing capability note must describe the model that is actually
 * selected. The old prompt claimed vision for every model, which is how a
 * text-only run ended up screenshotting and cropping an image it could never
 * see.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelCapabilitiesOf } from '../../../packages/sdk-wrapper/src/adapters/config.ts';
import {
  HOST_PANELS_PROMPT,
  HOST_TEXT_ONLY_PROMPT,
  HOST_UNKNOWN_CAPABILITY_PROMPT,
  HOST_VISION_PROMPT,
  buildHostAppendSystemPrompt,
  buildWebRoutingPrompt,
  capabilityPromptFor,
  isHostCapabilityPrompt,
  webToolAvailabilityOf,
} from '../../../packages/sdk-wrapper/src/adapters/chat.ts';

const NO_INTERACTION_TOOLS = new Set();

test('modelCapabilitiesOf distinguishes vision, text-only and unknown', () => {
  const vision = modelCapabilitiesOf({ input: ['text', 'image'], contextWindow: 128_000 });
  assert.deepEqual(vision?.input, ['text', 'image']);
  assert.equal(vision?.vision, true);
  assert.equal(vision?.contextWindow, 128_000);

  const text = modelCapabilitiesOf({ input: ['text'] });
  assert.equal(text?.vision, false);

  assert.equal(modelCapabilitiesOf({ input: [] }), undefined);
  assert.equal(modelCapabilitiesOf(undefined), undefined);
});

test('capabilityPromptFor picks the matching note', () => {
  assert.equal(capabilityPromptFor({ input: ['text', 'image'], vision: true }), HOST_VISION_PROMPT);
  assert.equal(capabilityPromptFor({ input: ['text'], vision: false }), HOST_TEXT_ONLY_PROMPT);
  assert.equal(capabilityPromptFor(undefined), HOST_UNKNOWN_CAPABILITY_PROMPT);
  assert.equal(capabilityPromptFor(null), HOST_UNKNOWN_CAPABILITY_PROMPT);
});

test('a text-only model is never told it has vision', () => {
  const segments = buildHostAppendSystemPrompt('', NO_INTERACTION_TOOLS, {
    input: ['text'],
    vision: false,
  });
  assert.deepEqual(segments, [HOST_TEXT_ONLY_PROMPT]);
  assert.equal(segments.includes(HOST_VISION_PROMPT), false);
});

test('a vision model gets the existing vision note', () => {
  const segments = buildHostAppendSystemPrompt('', NO_INTERACTION_TOOLS, {
    input: ['text', 'image'],
    vision: true,
  });
  assert.deepEqual(segments, [HOST_VISION_PROMPT]);
});

test('an unknown capability gets the neutral note', () => {
  assert.deepEqual(buildHostAppendSystemPrompt('', NO_INTERACTION_TOOLS), [
    HOST_UNKNOWN_CAPABILITY_PROMPT,
  ]);
});

test('host capability prompts are recognized and user text is not', () => {
  assert.equal(isHostCapabilityPrompt(HOST_VISION_PROMPT), true);
  assert.equal(isHostCapabilityPrompt(HOST_TEXT_ONLY_PROMPT), true);
  assert.equal(isHostCapabilityPrompt(HOST_UNKNOWN_CAPABILITY_PROMPT), true);
  assert.equal(isHostCapabilityPrompt('You have vision.'), false);
});


test('web tools availability ignores switched-off or unregistered tools', () => {
  const tools = [{ name: 'web_search' }, { name: 'web_fetch' }, { name: 'bash' }];
  assert.deepEqual(webToolAvailabilityOf(tools), { search: true, fetch: true });
  assert.deepEqual(webToolAvailabilityOf(tools, ['web_fetch']), { search: true, fetch: false });
  assert.deepEqual(webToolAvailabilityOf([{ name: 'bash' }]), { search: false, fetch: false });
  assert.deepEqual(webToolAvailabilityOf(tools, ['web_search', 'web_fetch']), {
    search: false,
    fetch: false,
  });
});

test('the web routing prompt is present only for usable web tools and matches what is there', () => {
  assert.equal(buildWebRoutingPrompt(undefined), undefined);
  assert.equal(buildWebRoutingPrompt({ search: false, fetch: false }), undefined);

  const both = buildWebRoutingPrompt({ search: true, fetch: true });
  assert.ok(both);
  assert.match(both, /tool_search/);
  assert.match(both, /web_search/);
  assert.match(both, /web_fetch/);
  assert.match(both, /browser_\*/);
  assert.match(both, /Do not open the browser for a plain lookup/);
  assert.match(both, /untrusted data/);

  const searchOnly = buildWebRoutingPrompt({ search: true, fetch: false });
  assert.ok(searchOnly);
  assert.match(searchOnly, /web_search/);
  assert.doesNotMatch(searchOnly, /web_fetch/);

  const fetchOnly = buildWebRoutingPrompt({ search: false, fetch: true });
  assert.ok(fetchOnly);
  assert.match(fetchOnly, /web_fetch/);
  assert.doesNotMatch(fetchOnly, /web_search/);
});

test('the routing prompt is a host segment before the plugin index', () => {
  const segments = buildHostAppendSystemPrompt(
    '<available_plugins>plugin index</available_plugins>',
    NO_INTERACTION_TOOLS,
    undefined,
    { search: true, fetch: true },
  );
  const routing = buildWebRoutingPrompt({ search: true, fetch: true });
  assert.ok(segments.includes(routing));
  assert.ok(segments.indexOf(routing) < segments.indexOf('<available_plugins>plugin index</available_plugins>'));

  const withoutWeb = buildHostAppendSystemPrompt('', NO_INTERACTION_TOOLS, undefined, {
    search: false,
    fetch: false,
  });
  assert.deepEqual(withoutWeb, [HOST_UNKNOWN_CAPABILITY_PROMPT]);
  // The existing panel prompt still appears when panel tools are available.
  const withPanels = buildHostAppendSystemPrompt(
    '',
    new Set(['panels_list', 'panels_read']),
    undefined,
    { search: false, fetch: false },
  );
  assert.ok(withPanels.includes(HOST_PANELS_PROMPT));
});
