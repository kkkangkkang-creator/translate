import test from 'node:test';
import assert from 'node:assert/strict';
import { characterKey, instructions, modelSettings, replaceModelSettings, variantFor } from '../personalization.js';

function fixture() {
    const ctx = {
        characterId: 0, characters: [{ name: 'Guide', avatar: 'guide.png' }, { name: 'Sailor' }],
        chatId: 'scene', chatMetadata: { llmRulePrompt: 'Preserve paragraph breaks.' },
    };
    const key = characterKey(ctx);
    const settings = {
        character_rule_prompts: { [key]: 'Use metric units.' },
        translationProfiles: { [key]: {
            voice: 'Use short sentences.',
            glossary: { rows: [{ source: 'oak', target: '떡갈나무' }] },
        }},
        translationGlossary: { rows: [{ source: 'Oak', target: '참나무' }, { source: 'Pine', target: '소나무' }] },
    };
    return { settings, ctx, profile: settings.translationProfiles[key] };
}

test('legacy prompts default to on, switches work independently and preserve text', () => {
    const { settings, ctx, profile } = fixture();
    const prompt = () => instructions(settings, ctx, '');
    assert.match(prompt(), /metric/);
    assert.match(prompt(), /paragraph/);
    profile.rulesEnabled = false;
    assert.doesNotMatch(prompt(), /metric/);
    assert.match(prompt(), /paragraph/);
    ctx.chatMetadata.llmRuleEnabled = false;
    assert.doesNotMatch(prompt(), /paragraph/);
    assert.match(prompt(), /short sentences/);
    profile.voiceEnabled = false;
    assert.equal(prompt(), '');
    profile.rulesEnabled = true;
    assert.match(prompt(), /metric/);
});

test('glossary matches the source, favors local terms and reverses input translation', () => {
    const { settings, ctx, profile } = fixture();
    const prompt = instructions(settings, ctx, 'OAK');
    assert.match(prompt, /떡갈나무/);
    assert.doesNotMatch(prompt, /참나무|소나무/);
    const reverse = instructions(settings, ctx, '떡갈나무', true);
    assert.match(reverse, /"떡갈나무","oak"/);
    assert.doesNotMatch(reverse, /metric|paragraph|short sentences/);
    profile.glossary.enabled = false;
    assert.match(instructions(settings, ctx, 'oak'), /참나무/);
    assert.equal(instructions(settings, ctx, 'unspecified', true), '');
});

test('different chats, characters and groups isolate active settings and cache variants', () => {
    const { settings, ctx, profile } = fixture();
    const variant = () => variantFor(settings, ctx, 'oak');
    const original = variant();
    profile.voiceEnabled = false;
    assert.notEqual(variant(), original);
    profile.voiceEnabled = true;
    assert.equal(variant(), original);
    ctx.chatId = 'another';
    assert.notEqual(variant(), original);
    ctx.characterId = 1;
    ctx.chatMetadata = {};
    assert.equal(instructions(settings, ctx, 'hello'), '');
    assert.equal(variantFor(settings, ctx, 'hello'), '');
    ctx.groupId = 0;
    assert.equal(characterKey(ctx), 'group:0');
    assert.doesNotMatch(instructions(settings, ctx, 'oak'), /떡갈나무/);
});

test('general presets cannot overwrite or export private settings', () => {
    const { settings, ctx } = fixture();
    const before = instructions(settings, ctx, 'oak');
    assert.deepEqual(modelSettings(settings), {});
    replaceModelSettings(settings, { llm_model: 'new', character_rule_prompts: {}, translationProfiles: {}, translationGlossary: {} });
    assert.equal(settings.llm_model, 'new');
    assert.equal(instructions(settings, ctx, 'oak'), before);
});

test('multiple voices preserve direction even without explicit speaker names in the source', () => {
    const { settings, ctx, profile } = fixture();
    profile.voiceCards = [
        { name: 'Pilot', style: 'plain', listeners: [{ name: 'Archivist', style: 'formal' }, { name: 'Cook', style: 'cheerful' }] },
        { name: 'Archivist', style: 'soft', listeners: [{ name: 'Pilot', style: 'terse' }] },
    ];
    const prompt = () => instructions(settings, ctx, 'Welcome back.');
    const speakers = () => JSON.parse(prompt().split('\n').find(s => s.startsWith('[{')));
    assert.deepEqual(speakers(), [
        { speaker: 'Pilot', defaultStyle: 'plain', exceptions: [{ to: 'Archivist', style: 'formal' }, { to: 'Cook', style: 'cheerful' }] },
        { speaker: 'Archivist', defaultStyle: 'soft', exceptions: [{ to: 'Pilot', style: 'terse' }] },
    ]);
    assert.doesNotMatch(prompt(), /short sentences/);
    assert.doesNotMatch(instructions(settings, ctx, 'Welcome back.', true), /Dialogue voices|Pilot/);
    const initial = variantFor(settings, ctx, 'hello');
    profile.voiceCards[0].listeners[0].style = 'casual';
    assert.notEqual(variantFor(settings, ctx, 'hello'), initial);
    profile.voiceCards[1].enabled = false;
    assert.equal(speakers().length, 1);
    assert.doesNotMatch(prompt(), /terse/);
    profile.voiceEnabled = false;
    assert.doesNotMatch(prompt(), /Dialogue voices/);
    assert.match(prompt(), /metric/);
});

test('drafts and incomplete exceptions do not enter requests, complete exceptions can stand alone', () => {
    const { settings, ctx, profile } = fixture();
    profile.voiceCards = [
        { name: '', style: 'unfinished', listeners: [] },
        { name: 'Pilot', style: '', listeners: [{ name: '', style: 'partial' }, { name: 'Cook', style: 'concise' }] },
    ];
    const prompt = instructions(settings, ctx, '');
    assert.doesNotMatch(prompt, /unfinished|partial|short sentences/);
    assert.match(prompt, /concise/);
    profile.voiceCards = [];
    assert.doesNotMatch(instructions(settings, ctx, ''), /short sentences|Dialogue voices/);
});

test('legacy voices remain readable without mutating settings, with group isolation', () => {
    const { settings, ctx } = fixture();
    const previous = JSON.stringify(settings);
    assert.match(instructions(settings, ctx, ''), /"speaker":"Guide"/);
    assert.equal(JSON.stringify(settings), previous);
    ctx.groupId = 'fleet';
    assert.doesNotMatch(instructions(settings, ctx, ''), /short sentences/);
    settings.translationProfiles['group:fleet'] = { voice: 'polite' };
    assert.match(instructions(settings, ctx, ''), /polite/);
    delete ctx.groupId;
    assert.doesNotMatch(instructions(settings, ctx, ''), /polite/);
});

test('mention cards use literal names and aliases, without activating other speakers', () => {
    const { settings, ctx, profile } = fixture();
    profile.voiceCards = [
        { name: 'Ann (앤)', aliases: 'A.J., 安, アン', activation: 'mention', style: 'bright',
            listeners: [{ name: 'Clerk', style: 'polite' }] },
        { name: 'Clerk', activation: 'mention', style: 'quiet', listeners: [] },
        { name: 'Visitor', activation: 'always', style: 'relaxed', listeners: [] },
    ];
    const prompt = text => instructions(settings, ctx, text);
    for (const source of ['ANN said', '앤이', '安说', 'アンは', 'A.J.', 'Ann에게']) {
        const result = prompt(source);
        assert.match(result, /bright.*Clerk.*polite.*relaxed/);
        assert.doesNotMatch(result, /quiet|A\.J\./);
    }
    for (const source of ['', 'Joanne', 'Anna', 'A-J-']) {
        assert.doesNotMatch(prompt(source), /bright|polite|quiet/);
        assert.match(prompt(source), /relaxed/);
    }
    assert.match(prompt('Ann and the clerk'), /bright.*quiet.*relaxed/);
    assert.doesNotMatch(prompt('Clerk'), /bright|polite/);
    profile.voiceCards[0].enabled = false;
    assert.doesNotMatch(prompt('Ann'), /bright/);
    profile.voiceEnabled = false;
    assert.doesNotMatch(prompt('Clerk'), /Dialogue voices/);
});

test('only the filtered original activates voices on correction, including for cache lookup', () => {
    const { settings, ctx, profile } = fixture();
    const card = { name: 'Editor', activation: 'mention', style: 'terse', listeners: [] };
    profile.voiceCards = [card];
    ctx.chatMetadata.llmRulePrompt = 'Editor';
    const source = 'The door opened.';
    const correction = source + '\n[Translated Text]: Editor';
    assert.doesNotMatch(instructions(settings, ctx, correction, false, source), /Dialogue voices/);
    assert.match(instructions(settings, ctx, correction, false, 'Editor'), /terse/);
    assert.doesNotMatch(instructions(settings, ctx, 'Editor', true), /terse/);
    const before = variantFor(settings, ctx, source);
    card.aliases = 'door';
    assert.notEqual(variantFor(settings, ctx, source), before);
    card.activation = 'always';
    card.aliases = '';
    assert.notEqual(variantFor(settings, ctx, source), before);
});
