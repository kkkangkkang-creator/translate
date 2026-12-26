import test from 'node:test';
import assert from 'node:assert/strict';
import { instructions, variantFor, modelSettings } from '../personalization.js';
import { rememberEdit, substitution, savedTranslation, syncTranslation } from '../corrections.js';

const ctx = { characters: [{ avatar: 'test.png' }], characterId: 0, chatId: 'local', chat: [] };
const row = { source: 'Ash', target: '애시' };
const common = { translationGlossary: { rows: [row] } };

test('auto detects full words, punctuation, possessives and later valid occurrences', () => {
    for (const text of ['flash', 'ASHen', 'ash2', 'ash_box', 'éash', 'Xash!', '2ash']) {
        assert.equal(instructions(common,ctx,text), '');
        assert.equal(variantFor(common,ctx,text), '');
    }
    for (const text of ["Ash’s", 'ash', 'ASH!', 'flash (Ash)', 'Ash가']) {
        assert.match(instructions(common,ctx,text), /애시/);
    }
});

test('non-Latin terms, literal special characters, multiword and reverse matching', () => {
    for (const source of ['매화','花園','トラ','かぜ','C++','[x]','Sun Bay']) {
        const settings = {translationGlossary:{rows:[{source,target:'표기'}]}};
        assert.match(instructions(settings,ctx,source+'은'),/표기/);
        assert.match(instructions(settings,ctx,'표기를',true),/표기/);
    }
    assert.doesNotMatch(instructions(common,ctx,'애시가',true), /Glossary.*\n\[\["Ash"/);
    assert.match(instructions(common,ctx,'애시가',true), /"애시","Ash"/);
});

test('per-term overrides apply in both directions and do not leak into the prompt', () => {
    const local = { ...row, match:'part' };
    const settings = { ...common, translationProfiles:{'char:test.png':{glossary:{rows:[local]}}} };
    assert.match(instructions(settings,ctx,'flash'), /\[\["Ash","애시"\]\]/);
    local.match = 'word';
    assert.equal(instructions(settings,ctx,'flash'), '');
    assert.equal(instructions(settings,ctx,'애시가',true), '');
    assert.match(instructions(settings,ctx,'애시!',true),/Ash/);
});

test('short corrections keep the term and normalize attached particles', () => {
    assert.deepEqual(substitution('구름은 사라졌다.', '안개는 사라졌다.'), {from:'구름',to:'안개'});
    assert.deepEqual(substitution('새벽빛이 퍼졌다.', '여명이 퍼졌다.'), {from:'새벽빛',to:'여명'});
    assert.deepEqual(substitution('구름은 멀다. 구름을 본다.', '안개는 멀다. 안개를 본다.'), {from:'구름',to:'안개'});
    assert.deepEqual(substitution('A gray fox jumped.', 'A silver fox jumped.'), {from:'gray',to:'silver'});
    for (const [from,to] of [['a',''],['one two','one'],['ok!','ok.'],['x','x'],['one two three four five','six'],['a x b','c x d']]) {
        assert.equal(substitution(from,to), undefined);
    }
});

test('three different messages propose a term without adding it to any prompt', () => {
    const profile = {};
    const settings = {translationProfiles:{'char:test.png':profile}};
    const record = (n,original) => rememberEdit(profile,ctx,{send_date:n},original,'바람이 불었다.', '돌풍이 불었다.');
    assert.ok(record(1,'Gale and Cloud'));
    assert.equal(record(1,'Gale again'),false);
    assert.ok(record(2,'Gale by the river'));
    assert.equal(profile.corrections[0].hint,undefined);
    assert.ok(record(3,'A Gale near Hill'));
    assert.equal(profile.corrections[0].hint,'Gale');
    assert.equal(profile.corrections[0].seen.length,3);
    assert.equal(profile.corrections[0].hints,undefined);
    assert.equal(instructions(settings,ctx,'Gale'), '');
    assert.deepEqual(modelSettings(settings),{});
    assert.doesNotMatch(JSON.stringify(profile),/river|불었다|Cloud/);
    profile.corrections[0].dismissed=true;
    assert.equal(record(4,'Gale'),false);
});

test('opt-out, user and system messages do not create learning records', () => {
    for (const [profile,message] of [[{learnEdits:false},{}],[{},{is_system:true}],[{},{is_user:true}]]) {
        assert.equal(rememberEdit(profile,ctx,message,'Sky','하늘','창공'),false);
        assert.equal(profile.corrections,undefined);
    }
});

test('bounded history and ambiguous hints', () => {
    const profile = {};
    for (let i=0;i<43;i++) for(let n=0;n<3;n++) {
        rememberEdit(profile,ctx,{send_date:n},'Oak and Elm','oak'+i,'elm'+i);
    }
    assert.equal(profile.corrections.length,40);
    assert.equal(profile.corrections[0].hint,undefined);
    assert.equal(profile.corrections.at(-1).from,'oak3');
});

test('a saved edit is tied to the original and respects original-view backup', () => {
    const message={extra:{display_text:'교정본',original_text_for_translation:'Source'}};
    assert.equal(savedTranslation(message,'Source'),'교정본');
    assert.equal(savedTranslation(message,'Other'),undefined);
    assert.equal(savedTranslation({extra:{display_text:'unrelated'}},'Source'),undefined);
    Object.assign(message.extra,{display_text:'Source',original_translation_backup:'수정한 번역'});
    assert.equal(savedTranslation(message,'Source'),'수정한 번역');
});

test('saving or deleting affects only the matching swipe, preserving other metadata', () => {
    const message={swipe_id:1,swipes:['A','B'],mes:'B',swipe_info:[{extra:{display_text:'first'}},{extra:{other:1}}],
        extra:{display_text:'B',original_translation_backup:'edited',original_text_for_translation:'B',lltVariant:'active'}};
    syncTranslation(message);
    assert.deepEqual(message.swipe_info[1].extra,{other:1,display_text:'edited',original_text_for_translation:'B',lltVariant:'active'});
    message.extra={};
    syncTranslation(message);
    assert.deepEqual(message.swipe_info[1].extra,{other:1});
    assert.deepEqual(message.swipe_info[0].extra,{display_text:'first'});
    message.mes='C';
    message.extra={display_text:'unrelated'};
    syncTranslation(message);
    assert.deepEqual(message.swipe_info[1].extra,{other:1});
});
