import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareTranslation, translationContext, variantFor, filterForTranslation, filterSignature } from '../personalization.js';

function install(t, fn) {
    globalThis.stFilteringForTranslation = fn;
    t.after(() => { delete globalThis.stFilteringForTranslation; });
}

test('original cache keys remain available with no extension or no match', t => {
    const msg = { mes: 'silver' }, ctx = { chat: [msg] };
    const settings = { translationGlossary: { rows: [{ source: 'silver', target: '은' }] } };
    const original = variantFor(settings, ctx, msg.mes);
    const request = () => prepareTranslation(settings, ctx, msg.mes, msg, '{{llmContext}}');
    assert.equal(request().variant, original);
    install(t, text => text);
    assert.equal(request().variant, original);
    assert.equal(request().recent.text, 'silver');
});

test('text changes isolate cached results and preserve source, swipes and instructions', t => {
    let replacement = 'blue';
    install(t, text => text.replace('red', replacement));
    const msg = Object.freeze({ mes: 'red', swipes: Object.freeze(['red']) });
    const request = () => prepareTranslation({}, { chat: [msg] }, msg.mes, msg, 'Use red ink.');
    const a = request();
    assert.equal(a.text, 'blue');
    assert.equal(a.prompt, 'Use red ink.');
    assert.equal(a.recent, null);
    assert.equal(a.variant, request().variant);
    assert.match(a.variant, /^stf:/);
    assert.ok(filterSignature(a.variant));
    assert.equal(filterSignature('legacy'), '');
    replacement = 'green';
    assert.notEqual(a.variant, request().variant);
    replacement = '';
    assert.equal(request().text, '');
    assert.equal(msg.mes, 'red');
    assert.equal(msg.swipes[0], 'red');
});

test('filter only included history, with correct role, count and exclusion of the last reply', t => {
    const settings = { context_message_count: 2, context_exclude_last: true, context_include_user: true };
    const chat = [{ mes: 'older' }, { mes: 'mist hill' }, { mes: 'mist path', is_user: true }, { mes: 'lake' }];
    install(t, (text, m) => m.is_user ? text : text.replace('mist ', ''));
    const request = () => prepareTranslation(settings, { chat }, 'lake', chat[3], '{{llmContext}}');
    assert.equal(request().recent.text, 'hill\n\nmist path');
    assert.equal(translationContext(settings, { chat }, true).text, 'mist path\n\nlake');
    const before = request().variant;
    assert.match(before, /^stf:/);
    chat[1].mes = 'mist shore';
    assert.notEqual(request().variant, before);
    settings.context_include_user = false;
    assert.equal(request().recent.text, 'shore');
    chat[1].mes = 'shore';
    assert.equal(request().variant, '');
});

test('a filter failure never silently sends the unfiltered source', t => {
    install(t, () => undefined);
    assert.throws(() => filterForTranslation('sample', {}));
});
