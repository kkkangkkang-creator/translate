import assert from 'node:assert/strict';
import test from 'node:test';
import { createTranslationGuide, instructions } from '../personalization.js';

function fixture() {
    const ctx = { characterId: 0, characters: [{ avatar: 'pilot.png' }], chatMetadata: { llmRulePrompt: 'Keep line breaks.' } };
    const settings = {
        character_rule_prompts: { 'char:pilot.png': 'Use metric units.', 'group:2': 'Keep the original units.' },
        translationProfiles: { 'char:pilot.png': {
            voiceCards: [
                { name: 'Pilot', style: 'polite', listeners: [{ name: 'Scout', style: 'casual' }] },
                { name: 'Hidden', style: 'disabled', enabled: false, listeners: [] },
            ],
            glossary: { rows: [{ source: 'dawn', target: '여명' }] },
        } },
        translationGlossary: { rows: [{ source: 'dawn', target: '새벽' }, { source: 'lake', target: '호수' }] },
    };
    return { ctx, settings };
}

test('one translation uses a consistent profile with only the terms in each request', () => {
    const { ctx, settings } = fixture();
    const before = structuredClone(settings);
    const guide = createTranslationGuide(settings, ctx);
    assert.equal(guide('Dawn'), instructions(settings, ctx, 'Dawn'));
    assert.match(guide('Dawn'), /Use metric units[\s\S]*polite[\s\S]*Scout[\s\S]*casual[\s\S]*Keep line breaks[\s\S]*여명/);
    assert.doesNotMatch(guide('Dawn'), /새벽|호수|Hidden/);
    assert.deepEqual(settings, before);
    ctx.groupId = 2;
    ctx.chatMetadata = {};
    settings.translationGlossary.rows[1].target = '연못';
    assert.match(guide('lake'), /Keep line breaks[\s\S]*호수/);
    assert.doesNotMatch(guide('lake'), /여명|연못/);
    const group = createTranslationGuide(settings, ctx)('Dawn at the lake');
    assert.match(group, /Keep the original units[\s\S]*새벽[\s\S]*연못/);
    assert.doesNotMatch(group, /Pilot|metric units|Keep line breaks|여명/);
});

test('scope only narrows enabled settings and preserves glossary precedence', () => {
    const { ctx, settings } = fixture();
    const render = scope => createTranslationGuide(settings, ctx, scope)('dawn at the lake');
    const common = render({ character: false, voices: false, chat: false, local: false });
    assert.match(common, /새벽/);
    assert.doesNotMatch(common, /metric|Pilot|line breaks|여명/);
    assert.match(render({ common: false }), /여명/);
    assert.doesNotMatch(render({ common: false }), /호수/);
    const profile = settings.translationProfiles['char:pilot.png'];
    profile.rulesEnabled = profile.voiceEnabled = profile.glossary.enabled = false;
    ctx.chatMetadata.llmRuleEnabled = settings.translationGlossary.enabled = false;
    assert.equal(render({ character: true, chat: true, voices: true, common: true, local: true }), '');
});

test('voice matching uses each segment and a frozen copy of the settings', () => {
    const { settings, ctx } = fixture();
    const [card] = settings.translationProfiles['char:pilot.png'].voiceCards;
    Object.assign(card, { activation: 'mention', aliases: 'Captain' });
    const guide = createTranslationGuide(settings, ctx);
    card.aliases = 'Commander';
    card.listeners[0].style = 'new style';
    assert.match(guide('Captain'), /polite.*casual/);
    assert.doesNotMatch(guide('Commander'), /Dialogue voices/);
    assert.match(guide('Pilot'), /polite.*casual/);
    assert.doesNotMatch(guide('Dawn'), /Dialogue voices/);
    assert.match(guide('Dawn'), /여명/);
    assert.doesNotMatch(createTranslationGuide(settings, ctx, { voices: false })('Pilot'), /Dialogue voices/);
});
