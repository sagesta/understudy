'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { channelPlan } = require('../src/main/channel-plan');
const { DEFAULTS, merge } = require('../src/main/settings');

const identity = { me: 'me', them: 'them' };

for (const remote of [true, false]) for (const listen of ['room', 'computer']) for (const micFrom of ['main', 'recorder'])
  for (const mic of [true, false]) for (const system of [true, false]) {
    test('channel plan: ' + JSON.stringify({ remote, listen, micFrom, mic, system }), () => {
      const s = { remote: { enabled: remote, host: '127.0.0.1', listen, micFrom }, audio: { captureMic: mic, captureSystem: system } };
      const before = structuredClone(s), channels = [...(mic ? ['me'] : []), ...(remote || system ? ['them'] : [])];
      const roomRemote = remote && listen === 'room', room = roomRemote || (!remote && mic && !system);
      assert.deepEqual(channelPlan(s), { remote, micRemote: !roomRemote && remote && micFrom === 'recorder' && mic, roomRemote,
        channels: roomRemote ? ['them'] : channels,
        localCapture: roomRemote ? [] : remote ? (micFrom === 'recorder' || !mic ? [] : ['me']) : channels,
        room, audioMap: room && !roomRemote ? { me: 'them' } : identity, error: roomRemote || channels.length ? '' : error });
      assert.deepEqual(s, before);
    });
  }
const error = 'Both the microphone and the computer audio are switched off in Settings. Turn at least one on.';

for (const mic of [true, false]) {
  test(`remote computer audio uses the recorder microphone by default when captureMic is ${mic}`, () => {
    for (const system of [true, false]) {
      const s = merge(DEFAULTS, { audio: { captureMic: mic, captureSystem: system }, remote: { enabled: true, host: '127.0.0.1', listen: 'computer' } });
      const before = structuredClone(s);
      assert.deepEqual(channelPlan(s), { remote: true, channels: mic ? ['me', 'them'] : ['them'],
        micRemote: mic, roomRemote: false, localCapture: [], room: false, audioMap: identity, error: '' });
      assert.deepEqual(s, before, 'planning leaves Settings alone');
    }
  });
}

for (const mic of [true, false]) for (const system of [true, false]) {
  test(`local audio keeps the old behaviour for mic ${mic} and system ${system}`, () => {
    const channels = [...(mic ? ['me'] : []), ...(system ? ['them'] : [])], room = mic && !system;
    const expected = { remote: false, micRemote: false, roomRemote: false, channels, localCapture: channels, room,
      audioMap: room ? { me: 'them' } : identity, error: channels.length ? '' : error };
    for (const remote of [{ enabled: false, host: '127.0.0.1' }, undefined]) {
      assert.deepEqual(channelPlan({ audio: { captureMic: mic, captureSystem: system }, remote }), expected);
    }
  });
}

test('an enabled recorder with no local Tailscale address cannot silently open this PC’s microphone', () => {
  const plan = channelPlan({ remote: { enabled: true, host: '' }, audio: { captureMic: true } });
  assert.match(plan.error, /Tailscale/);
  assert.match(plan.error, /^The meeting did not start\./, 'it does not read as if something were still waiting');
  assert.match(plan.error, /turn the other PC off there/, 'and it names the way out');
  assert.deepEqual(plan.localCapture, []);
});

test('Home shows when the audio is set to come from the other PC, and its menu turns that off', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
  const cut = (a, b) => src.slice(src.indexOf(a), src.indexOf(b, src.indexOf(a) + 1));
  const saved = [];
  const make = new Function('S', 'cfg', 'hasKey', 'sttShort', 'modeName', 'chipSave', 'toSettings',
    `${cut('function chipSpecs(', 'function drawChips(')}\n${cut('function sourceItems(', 'function sttItems(')}\nreturn { chipSpecs, sourceItems };`);
  let s = merge(DEFAULTS, {});
  const ui = make(() => s, { sttProviders: { [s.stt.provider]: { label: 'Deepgram' } }, llmProviders: { [s.llm.live.provider]: { label: 'Anthropic' } } },
    () => true, (p) => p.label, () => 'Questions', (patch) => saved.push(patch), () => () => {});
  assert.equal(ui.chipSpecs([]).some((c) => c.id === 'source'), false, 'nothing extra while this PC is used');
  s = merge(DEFAULTS, { remote: { enabled: true, host: '100.64.0.1', listen: 'room' } });
  const first = ui.chipSpecs([])[0];
  assert.deepEqual([first.id, first.label, first.value, first.warn], ['source', 'Audio from', 'Other PC (room)', true]);
  ui.sourceItems()[0].onSelect();
  assert.deepEqual(saved, [{ remote: { enabled: false } }]);
});

test('missing audio switches retain the default of both inputs being on', () => {
  assert.deepEqual(channelPlan({ audio: {} }), { remote: false, channels: ['me', 'them'],
    micRemote: false, roomRemote: false, localCapture: ['me', 'them'], room: false, audioMap: identity, error: '' });
});


test('default remote room ignores both local switches and captures no local device', () => {
  const s = merge(DEFAULTS, { remote: { enabled: true, host: '127.0.0.1' }, audio: { captureMic: false, captureSystem: false } });
  assert.deepEqual(channelPlan(s), { remote: true, roomRemote: true, micRemote: false, room: true,
    channels: ['them'], localCapture: [], audioMap: identity, error: '' });
});
