import { matchesTerm, rememberEdit, threshold } from './corrections.js';

// Keep private translation preferences separate from portable model presets.
const RULES = 'character_rule_prompts';
const PROFILES = 'translationProfiles';
const COMMON = 'translationGlossary';
const CHAT_RULE = 'llmRulePrompt';
const CHAT_SWITCH = 'llmRuleEnabled';

export function modelSettings(settings) {
    const copy = { ...settings };
    for (const key of [RULES, PROFILES, COMMON, 'presets', 'customPrompts',
        'translation_display_mode', 'force_sequential_matching', 'user_no_fold_regexes']) {
        delete copy[key];
    }
    return copy;
}

export function replaceModelSettings(settings, incoming) {
    for (const key of Object.keys(modelSettings(settings))) delete settings[key];
    Object.assign(settings, modelSettings(incoming));
}

export function characterKey(ctx) {
    if (ctx?.groupId != null && ctx.groupId !== '') return 'group:' + ctx.groupId;
    const char = ctx?.characters?.[ctx.characterId];
    const id = char?.avatar || char?.name;
    return id ? 'char:' + id : null;
}

// Adapt old profiles on read. Persist the new format only after an edit.
function voiceCards(profile, ctx) {
    if (Array.isArray(profile.voiceCards)) return profile.voiceCards;
    if (!profile.voice?.trim()) return [];
    const group = ctx.groupId != null && ctx.groupId !== '';
    const name = group ? '' : ctx.characters?.[ctx.characterId]?.name;
    return [{ name: name || '기존 말투', style: profile.voice, enabled: true, listeners: [], legacyGroup: group }];
}

function speakerRule(card) {
    if (card.enabled === false || !card.name.trim()) return null;
    const rule = { speaker: card.legacyGroup ? 'current speaking group member' : card.name.trim() };
    if (card.style.trim()) rule.defaultStyle = card.style.trim();
    const exceptions = card.listeners
        .filter(row => row.name.trim() && row.style.trim())
        .map(row => ({ to: row.name.trim(), style: row.style.trim() }));
    if (exceptions.length) rule.exceptions = exceptions;
    return rule.defaultStyle || rule.exceptions ? rule : null;
}

// Snapshot matching keys separately from the speaker rules sent to the model.
function voiceGuide(cards) {
    const entries = [];
    for (const card of cards) {
        const rule = speakerRule(card);
        if (!rule) continue;
        const keys = card.activation === 'mention'
            ? [card.name, card.aliases || ''].join(',').toLowerCase()
                .split(/[,，、;；|/()（）\n]+/).map(key => key.trim()).filter(Boolean)
            : null;
        entries.push({ rule, keys });
    }
    return source => {
        const text = source.replace(/\[\[__VAR_\d+__\]\]/g, ' ').toLowerCase();
        const speakers = entries
            .filter(({ keys }) => !keys || keys.some(key => matchesTerm(text, key)))
            .map(({ rule }) => rule);
        if (!speakers.length) return '';
        return [
            '[Dialogue voices]',
            'Identify the speaker and listener for each line from the text and context. Apply only that speaker’s style to their dialogue.',
            'Use the default style unless an exception matches the listener. Then apply that exception only in the stated direction.',
            'If the listener is unclear, keep the default style. If the speaker is unclear or unlisted, preserve the original register.',
            'Do not apply voices to narration. Do not add speaker labels, names or notes.',
            JSON.stringify(speakers),
        ].join('\n');
    };
}

function read(settings, ctx) {
    const key = characterKey(ctx);
    const profile = key && settings[PROFILES]?.[key] || {};
    const meta = key && ctx.chatMetadata || {};
    return {
        key, profile,
        character: { text: key && settings[RULES]?.[key] || '', enabled: profile.rulesEnabled !== false },
        chat: { text: meta[CHAT_RULE] || '', enabled: meta[CHAT_SWITCH] !== false },
        voice: { cards: voiceCards(profile, ctx), enabled: profile.voiceEnabled !== false },
        common: settings[COMMON] || {},
        local: profile.glossary || {},
    };
}

function termMap(book) {
    const map = new Map();
    for (const row of book.rows || []) {
        const source = row.source.trim();
        const target = row.target.trim();
        if (source && target) map.set(source.toLowerCase(), [source, target, row.match]);
    }
    return map;
}

export function instructions(settings, ctx, text, input = false, voiceSource = text) {
    return createTranslationGuide(settings, ctx, {}, input, voiceSource)(text);
}

// Freeze the selected rules and term pairs for one job. Expose only the
// resulting text, never the settings, provider credentials or chat history.
export function createTranslationGuide(settings, ctx, scope = {}, input = false, voiceSource) {
    const { character, chat, voice, common, local } = read(settings, ctx);
    let characterRule = '', chatRule = '', voices;
    if (!input) {
        if (scope.character !== false && character.enabled && character.text.trim()) characterRule = '[Character Rules]\n' + character.text.trim();
        if (scope.voices !== false && voice.enabled && voice.cards.length) voices = voiceGuide(voice.cards);
        if (scope.chat !== false && chat.enabled && chat.text.trim()) chatRule = '[Chat Rules — take priority over character rules]\n' + chat.text.trim();
    }
    const merged = new Map();
    for (const [book, enabled] of [[common, scope.common], [local, scope.local]]) {
        if (enabled !== false && book.enabled !== false) {
            for (const [id, pair] of termMap(book)) merged.set(id, pair);
        }
    }
    const terms = [...merged.values()].map(([a, b, mode]) => input ? [b, a, mode] : [a, b, mode]);
    return text => {
        const fixed = [characterRule, voices?.(voiceSource ?? text ?? ''), chatRule].filter(Boolean).join('\n\n');
        if (!terms.length || !text) return fixed;
        const haystack = text.toLowerCase();
        const pairs = terms
            .filter(([from, , mode]) => matchesTerm(haystack, from.toLowerCase(), mode))
            .map(([a, b]) => [a, b])
            .sort(([a], [b]) => b.length - a.length);
        if (!pairs.length) return fixed;
        const glossary = '[Glossary — use these source/target pairs where relevant, preferring longer matches]\n' + JSON.stringify(pairs);
        return fixed ? fixed + '\n\n' + glossary : glossary;
    };
}

// Short, non-security cache identifier. Do not copy prompt text into chat metadata.
export function variantFor(settings, ctx, source) {
    const rules = instructions(settings, ctx, source);
    const state = read(settings, ctx);
    if (!rules && !state.character.text && !state.chat.text && !state.voice.cards.some(card => card.name.trim() && (card.style.trim() || card.listeners.length))) return '';
    return fingerprint(JSON.stringify([state.key, ctx.chatId, rules]));
}

function fingerprint(value) {
    let a = 5381, b = 2166136261;
    for (let i = 0; i < value.length; i++) {
        a = Math.imul(a, 33) ^ value.charCodeAt(i);
        b = Math.imul(b ^ value.charCodeAt(i), 16777619);
    }
    return (a >>> 0).toString(36) + '-' + (b >>> 0).toString(36);
}

// ST-Filtering is optional. Look it up on demand so load order and folder
// names do not matter. An empty string is a valid result, never a fallback.
export function filterForTranslation(text, message) {
    const filter = globalThis.stFilteringForTranslation;
    if (typeof filter !== 'function') return text;
    const result = filter(text, message);
    if (typeof result !== 'string') throw new Error('번역 필터 결과를 확인해 줘.');
    return result;
}

export function translationContext(settings, ctx, input) {
    const count = settings.context_message_count || 5;
    const chat = ctx?.chat || [];
    const recent = settings.context_exclude_last && !input ? chat.slice(-count - 1, -1) : chat.slice(-count);
    let changed = false;
    const lines = [];
    for (const message of recent) {
        if (!message || (message.is_user && !settings.context_include_user)) continue;
        const raw = message.mes ?? '';
        const text = filterForTranslation(raw, message);
        if (text !== raw) changed = true;
        lines.push(text);
    }
    return { text: lines.join('\n\n'), changed };
}

export function filterSignature(variant) {
    return typeof variant === 'string' && variant.startsWith('stf:') ? variant.split(':', 2)[1] : '';
}

// Use the same snapshot for lookup and generation. Keep original text as the
// message identity for edits, swipe selection and the original-view toggle.
export function prepareTranslation(settings, ctx, original, message, prompt, mask) {
    const text = filterForTranslation(original, message);
    const recent = prompt.includes('{{llmContext}}') || text.includes('{{llmContext}}')
        ? translationContext(settings, ctx, false) : null;
    const masked = mask?.(text);
    let variant = variantFor(settings, ctx, masked?.maskedText ?? text);
    if (text !== original || recent?.changed) {
        const signature = fingerprint(JSON.stringify([text, recent?.changed ? recent.text : null]));
        variant = 'stf:' + signature + ':' + variant;
    }
    return { text, variant, prompt, recent, masked };
}

export function mountPreferences(drawer, settings, getContext, saveSettings, saveMetadata, popup, types) {
    const root = drawer.querySelector('#llt-personal');
    const find = selector => root.querySelector(selector);
    const tabs = [...root.querySelectorAll('[data-llt-tab]')];
    const panels = tabs.map(tab => drawer.querySelector('#' + tab.getAttribute('aria-controls')));
    function selectTab(tab) {
        tabs.forEach((item, i) => {
            item.setAttribute('aria-pressed', String(item === tab));
            panels[i].hidden = item !== tab;
        });
    }
    for (const tab of tabs) tab.onclick = () => selectTab(tab);

    const scopeId = () => JSON.stringify([characterKey(getContext()), getContext().chatId]);
    let current, generation = 0;

    // Move the live controls so the popup and drawer never have competing IDs or drafts.
    const wand = document.getElementById('llt-quick-settings');
    let quickOpen = false;
    async function openQuickSettings() {
        if (quickOpen) return;
        if (!characterKey(getContext())) return toastr.warning('먼저 캐릭터나 그룹을 선택해 줘.');
        if (current !== scopeId()) refresh();
        const previous = tabs.find(tab => tab.getAttribute('aria-pressed') === 'true');
        const slot = document.createComment('llt-personal');
        const wrapper = document.createElement('div');
        wrapper.className = 'llt-settings llt-quick';
        const heading = document.createElement('h3');
        heading.textContent = '캐릭터·채팅 번역 설정';
        const content = document.createElement('div');
        content.className = 'llt-content';
        wrapper.append(heading, content);
        quickOpen = true;
        try {
            root.replaceWith(slot);
            content.append(root);
            selectTab(find('[aria-controls="llt-rules"]'));
            await popup(wrapper, types.TEXT, '', { okButton: '닫기', allowVerticalScrolling: true });
        } catch (error) {
            console.error('[LLM Translator] Settings popup failed', error);
            toastr.error('번역 설정을 열지 못했어. 확장 설정에서 확인해 줘.');
        } finally {
            slot.replaceWith(root);
            selectTab(previous);
            quickOpen = false;
            const trigger = wand.getClientRects().length ? wand : document.getElementById('extensionsMenuButton');
            trigger?.focus({ preventScroll: true });
        }
    }
    if (wand) {
        wand.onclick = openQuickSettings;
        wand.onkeydown = event => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                if (!event.repeat) wand.click();
            }
        };
    }

    function valid() {
        if (current === scopeId()) return true;
        refresh();
        return false;
    }
    function profile() {
        const key = characterKey(getContext());
        if (!settings[PROFILES]) settings[PROFILES] = {};
        if (!settings[PROFILES][key]) settings[PROFILES][key] = {};
        return settings[PROFILES][key];
    }
    function write(kind, text, enabled) {
        if (!valid() || !characterKey(getContext())) return;
        if (kind === 'chat') {
            const meta = getContext().chatMetadata;
            if (!meta) return;
            meta[CHAT_RULE] = text;
            meta[CHAT_SWITCH] = enabled;
            saveMetadata();
        } else {
            if (!settings[RULES]) settings[RULES] = {};
            settings[RULES][characterKey(getContext())] = text;
            profile().rulesEnabled = enabled;
            saveSettings();
        }
    }

    function renderRule(panel, state) {
        const kind = panel.dataset.lltRule;
        const editor = panel.querySelector('textarea');
        const toggle = panel.querySelector('input');
        const select = panel.querySelector('select');
        const { text, enabled } = state[kind];
        panel.disabled = !state.key || (kind === 'chat' && (!getContext().chatMetadata || !getContext().chatId));
        editor.value = text;
        toggle.checked = enabled;
        let previousName = '';
        function sync() {
            panel.classList.toggle('llt-off', !toggle.checked);
            const match = list.find(p => p.text === editor.value && p.enabled === toggle.checked);
            if (select) {
                select.value = match?.name || '';
                if (match) previousName = match.name;
                panel.querySelector('[data-remove]').disabled = !match;
            }
        }
        const list = state.profile.presets?.[kind] || [];
        if (select) {
            select.textContent = '';
            select.append(new Option('직접 입력', ''), ...list.map(p => new Option(p.name, p.name)));
            const version = generation;
            const snapshot = () => ({ text: editor.value, enabled: toggle.checked });
            const store = entries => {
                const owner = profile();
                if (!owner.presets) owner.presets = {};
                const presets = owner.presets;
                presets[kind] = entries;
                saveSettings();
                renderRule(panel, read(settings, getContext()));
            };
            select.onchange = async () => {
                const item = list.find(p => p.name === select.value);
                if (!valid()) return;
                if (!item) {
                    previousName = '';
                    panel.querySelector('[data-remove]').disabled = true;
                    editor.focus();
                    return;
                }
                const before = snapshot();
                if (before.text.trim() && !list.some(p => p.text === before.text && p.enabled === before.enabled)
                    && !await popup('직접 입력한 규칙을 선택한 프리셋으로 바꿀까?', types.CONFIRM)) {
                    if (version === generation) sync();
                    return;
                }
                if (version !== generation || !valid()) return;
                editor.value = item.text;
                toggle.checked = item.enabled;
                write(kind, item.text, item.enabled);
                sync();
            };
            panel.querySelector('[data-save]').onclick = async function () {
                if (!editor.value.trim()) return toastr.warning('먼저 규칙을 입력해 줘.');
                const value = snapshot();
                const name = await popup('규칙 프리셋 이름', types.INPUT, select.value || previousName);
                if (typeof name !== 'string' || !name.trim() || version !== generation || !valid()) return;
                const item = { name: name.trim(), ...value };
                const index = list.findIndex(p => p.name === item.name);
                const next = [...list];
                if (index >= 0) {
                    if (!await popup('같은 이름의 규칙 프리셋을 덮어쓸까?', types.CONFIRM)) return;
                    next[index] = item;
                } else next.push(item);
                if (version !== generation || !valid()) return;
                store(next);
                select.value = item.name;
                this.focus({ preventScroll: true });
                toastr.success('규칙 프리셋을 저장했어.');
            };
            panel.querySelector('[data-remove]').onclick = async () => {
                const name = select.value;
                if (!name) return toastr.info('삭제할 프리셋을 먼저 선택해 줘.');
                if (await popup('선택한 프리셋을 삭제할까? 적용 중인 규칙은 그대로 남아.', types.CONFIRM)
                    && version === generation && valid()) store(list.filter(p => p.name !== name));
            };
        }
        sync();
        editor.oninput = toggle.onchange = () => {
            write(kind, editor.value, toggle.checked);
            sync();
        };
    }

    function renderVoices(state) {
        const panel = find('#llt-speakers');
        const master = find('#llt-voices-enabled');
        const add = find('#llt-add-voice');
        const search = find('#llt-voice-search');
        const list = find('#llt-voice-list');
        const empty = find('#llt-voice-empty');
        const count = find('#llt-voice-count');
        const cards = state.voice.cards.map(card => ({
            ...card, listeners: card.listeners.map(row => ({ ...row })),
        }));
        const version = generation;
        const canEdit = () => version === generation && !panel.disabled && valid();
        panel.disabled = !state.key;
        master.checked = state.voice.enabled;
        search.value = '';
        list.textContent = '';

        function report() {
            const active = master.checked ? cards.filter(speakerRule).length : 0;
            count.textContent = master.checked ? active + ' / ' + cards.length + '명' : '전체 꺼짐';
            panel.classList.toggle('llt-off', !master.checked);
            search.hidden = cards.length < 5;
            if (search.hidden) search.value = '';
            const query = search.value.trim().toLowerCase();
            let visible = 0;
            for (const [i, item] of Array.from(list.children).entries()) {
                item.hidden = !cards[i].name.toLowerCase().includes(query);
                if (!item.hidden) visible++;
            }
            empty.hidden = visible > 0;
            empty.textContent = !state.key ? '먼저 캐릭터를 선택해 줘.'
                : cards.length ? '일치하는 인물이 없어.' : '인물을 추가해서 기본 말투와 상대별 예외를 적어 줘.';
        }

        function commit() {
            if (!canEdit()) return;
            const owner = profile();
            owner.voiceEnabled = master.checked;
            owner.voiceCards = cards;
            delete owner.voice;
            saveSettings();
            report();
        }

        function mountCard(card) {
            const item = find('#llt-voice-template').content.firstElementChild.cloneNode(true);
            const get = selector => item.querySelector(selector);
            const toggle = get('[data-voice-active]');
            const title = get('[data-voice-title]');
            const preview = get('[data-voice-preview]');
            const expand = get('.llt-card-toggle');
            const editor = get('.llt-card-edit');
            const name = get('[data-voice-name]');
            const activation = get('[data-voice-activation]');
            const aliases = get('[data-voice-aliases]');
            const style = get('[data-voice-style]');
            const listeners = get('.llt-listeners');
            const addListener = get('[data-listener-add]');
            toggle.checked = card.enabled !== false;
            name.value = card.name;
            activation.value = card.activation === 'mention' ? 'mention' : 'always';
            aliases.value = card.aliases || '';
            style.value = card.style;

            function open(value) {
                editor.hidden = !value;
                expand.setAttribute('aria-expanded', String(value));
            }
            function summarize() {
                get('.llt-exceptions-title').hidden = !card.listeners.length;
                const conditional = activation.value === 'mention';
                aliases.closest('label').hidden = !conditional;
                title.textContent = card.name.trim() || '이름 미입력';
                toggle.setAttribute('aria-label', title.textContent + ' 말투 적용');
                const rule = speakerRule(card);
                const targets = rule?.exceptions?.map(row => row.to) || [];
                const direction = targets.length ? '→ ' + targets[0] + (targets.length > 1 ? ' 외 ' + (targets.length - 1) + '명' : '') : '';
                preview.textContent = !toggle.checked ? '꺼짐' : !rule ? '미완성'
                    : [conditional ? '이름 감지' : '항상', direction, rule.defaultStyle].filter(Boolean).join(' · ');
                expand.title = [rule?.defaultStyle, ...(rule?.exceptions || []).map(row => '→ ' + row.to + ' · ' + row.style)].filter(Boolean).join('\n');
                item.classList.toggle('llt-muted', !toggle.checked);
            }
            function update() {
                if (!canEdit()) return;
                if (name.value !== card.name) delete card.legacyGroup;
                card.name = name.value;
                card.activation = activation.value;
                card.aliases = aliases.value;
                card.style = style.value;
                card.enabled = toggle.checked;
                if (search.value && !card.name.toLowerCase().includes(search.value.trim().toLowerCase())) search.value = '';
                summarize();
                commit();
            }
            toggle.onchange = activation.onchange = name.oninput = aliases.oninput = style.oninput = update;
            expand.onclick = () => open(editor.hidden);
            get('[data-voice-close]').onclick = () => {
                open(false);
                expand.focus({ preventScroll: true });
            };
            get('[data-voice-delete]').onclick = async () => {
                if (!canEdit()) return;
                if ((card.name || card.aliases || card.style || card.listeners.length) &&
                    !await popup('이 인물의 말투 카드와 상대별 예외를 모두 삭제할까?', types.CONFIRM)) return;
                if (!canEdit() || !list.contains(item)) return;
                const next = item.nextElementSibling || item.previousElementSibling;
                cards.splice(cards.indexOf(card), 1);
                item.remove();
                commit();
                (next && !next.hidden ? next.querySelector('.llt-card-toggle') : add).focus();
            };
            function mountListener(row) {
                const el = find('#llt-listener-template').content.firstElementChild.cloneNode(true);
                const target = el.querySelector('input');
                const exception = el.querySelector('textarea');
                target.value = row.name;
                exception.value = row.style;
                target.oninput = exception.oninput = () => {
                    if (!canEdit()) return;
                    row.name = target.value;
                    row.style = exception.value;
                    update();
                };
                el.querySelector('button').onclick = async () => {
                    if (!canEdit()) return;
                    if ((row.name || row.style) && !await popup('이 상대에게 지정한 예외를 삭제할까?', types.CONFIRM)) return;
                    if (!canEdit() || !list.contains(el)) return;
                    card.listeners.splice(card.listeners.indexOf(row), 1);
                    el.remove();
                    update();
                    addListener.focus();
                };
                listeners.append(el);
                return target;
            }
            card.listeners.forEach(mountListener);
            addListener.onclick = () => {
                if (!canEdit()) return;
                const row = { name: '', style: '' };
                card.listeners.push(row);
                mountListener(row).focus();
                update();
            };
            list.append(item);
            summarize();
            return { open, name };
        }

        cards.forEach(mountCard);
        master.onchange = commit;
        search.oninput = report;
        add.onclick = () => {
            if (!canEdit()) return;
            search.value = '';
            const card = { name: '', style: '', activation: 'mention', enabled: true, listeners: [] };
            cards.push(card);
            const view = mountCard(card);
            view.open(true);
            commit();
            view.name.focus();
        };
        report();
    }

    function renderBook(panel, state) {
        const kind = panel.dataset.lltBook;
        const toggle = panel.querySelector('input[type=checkbox]');
        const holder = panel.querySelector('[data-rows]');
        const count = panel.querySelector('output');
        const search = panel.querySelector('[data-term-search]');
        const empty = panel.querySelector('[data-no-results]');
        search.value = '';
        search.setAttribute('aria-label', panel.getAttribute('aria-label') + ' 검색');
        const book = state[kind];
        const rows = (book.rows || []).map(row => ({ ...row }));
        function filter() {
            search.hidden = rows.length < 5;
            if (search.hidden) search.value = '';
            const query = search.value.trim().toLowerCase();
            let shown = 0;
            for (const [i, el] of Array.from(holder.children).entries()) {
                el.hidden = ![rows[i].source, rows[i].target].some(text => text.toLowerCase().includes(query));
                if (!el.hidden) shown++;
            }
            empty.hidden = !query || shown > 0;
        }
        search.oninput = filter;
        panel.disabled = kind === 'local' && !state.key;
        toggle.checked = book.enabled !== false;
        function report() {
            const size = termMap({ rows }).size;
            const complete = rows.filter(row => row.source.trim() && row.target.trim()).length;
            count.textContent = size + '개' + (complete > size ? ' · 중복은 마지막 항목 적용' : '')
                + (complete < rows.length ? ' · 미완성 항목 제외' : '');
            panel.classList.toggle('llt-off', !toggle.checked);
        }
        function commit() {
            if (!valid() || panel.disabled) return;
            const value = { enabled: toggle.checked, rows };
            if (kind === 'common') settings[COMMON] = value;
            else profile().glossary = value;
            report();
            saveSettings();
        }
        function draw() {
            holder.textContent = '';
            for (const [i, row] of rows.entries()) {
                const el = find('#llt-term').content.firstElementChild.cloneNode(true);
                for (const field of el.querySelectorAll('input')) {
                    field.value = row[field.name];
                    field.setAttribute('aria-label', (i + 1) + '번 ' + field.placeholder);
                    field.oninput = () => {
                        row[field.name] = field.value;
                        commit();
                    };
                }
                const match = el.querySelector('select');
                match.value = row.match || 'auto';
                match.setAttribute('aria-label', (i + 1) + '번 용어 일치 방식');
                match.onchange = () => {
                    row.match = match.value;
                    commit();
                };
                el.querySelector('button').setAttribute('aria-label', (i + 1) + '번 용어 삭제');
                el.querySelector('button').onclick = async () => {
                    const version = generation;
                    if ((row.source || row.target) && !await popup('이 용어를 삭제할까?', types.CONFIRM)) return;
                    if (version !== generation || !valid()) return;
                    rows.splice(i, 1);
                    commit();
                    draw();
                    const next = holder.children[i];
                    (next && !next.hidden ? next.querySelector('input') : panel.querySelector('[data-add]')).focus();
                };
                holder.append(el);
            }
            report();
            filter();
        }
        toggle.onchange = commit;
        panel.querySelector('[data-add]').onclick = () => {
            if (!valid()) return;
            search.value = '';
            rows.push({source: '', target: ''});
            draw();
            holder.lastElementChild.querySelector('input').focus();
        };
        draw();
    }

    const review = find('#llt-review');
    const localBook = find('[data-llt-book="local"]');
    function renderReview(state) {
        review.hidden = !state.key;
        const list = state.profile.corrections || [];
        const ready = list.filter(c => !c.dismissed && c.seen.length >= threshold);
        const count = ready.length;
        const tab = find('[aria-controls="llt-terms"]');
        tab.textContent = count ? '용어집 ' + count : '용어집';
        review.querySelector('output').textContent = count + '개';
        const toggle = review.querySelector('[data-learn]');
        toggle.checked = state.profile.learnEdits !== false;
        toggle.onchange = () => {
            if (!valid() || !state.key) return;
            profile().learnEdits = toggle.checked;
            saveSettings();
        };
        const clear = review.querySelector('[data-clear]');
        clear.disabled = !list.length;
        const revision = generation;
        const active = () => revision === generation && valid() && state.key;
        clear.onclick = async () => {
            if (!await popup('이 캐릭터의 교정 기록과 숨긴 제안을 비울까? 등록한 용어는 그대로 남아.', types.CONFIRM) || !active()) return;
            delete profile().corrections;
            saveSettings();
            renderReview(read(settings, getContext()));
            toggle.focus();
        };
        const holder = review.querySelector('[data-suggestions]');
        holder.replaceChildren();
        const known = new Map([...termMap(state.common), ...termMap(state.local)]);
        for (const entry of ready) {
            const row = find('#llt-suggestion').content.firstElementChild.cloneNode(true);
            row.querySelector('strong').textContent = entry.from + ' → ' + entry.to + ' · ' + entry.seen.length + '회';
            const [source, target] = row.querySelectorAll('input');
            const candidates = [...known.values()].filter(([,value]) => value === entry.from);
            source.value = candidates.length === 1 ? candidates[0][0] : entry.literal ? entry.from : entry.hint || '';
            if (source.value === entry.hint) row.querySelector('strong').textContent += ' · 원어 추정';
            target.value = entry.to;
            const accept = row.querySelector('[data-accept]');
            const update = () => { accept.disabled = !source.value.trim() || !target.value.trim(); };
            source.oninput = target.oninput = update;
            update();
            function finish() {
                saveSettings();
                renderReview(read(settings, getContext()));
                (holder.querySelector('input') || review.querySelector('summary')).focus();
            }
            row.querySelector('[data-dismiss]').onclick = () => {
                if (!active()) return;
                entry.dismissed = true;
                finish();
            };
            accept.onclick = async () => {
                if (!active() || !list.includes(entry)) return;
                const name = source.value.trim(), value = target.value.trim();
                if (!name || !value) return;
                const key = name.toLowerCase();
                const book = profile().glossary ??= { rows: [] };
                const rows = book.rows ??= [];
                const existing = rows.findLast(r => r.source.trim().toLowerCase() === key);
                if (existing && existing.target.trim() !== value) {
                    if (!await popup('캐릭터 용어집에 같은 원어가 있어. 번역어를 바꿀까?', types.CONFIRM)) return;
                    if (!active() || !list.includes(entry) || profile().glossary !== book) return;
                }
                if (existing) existing.target = value;
                else rows.push({source: name, target: value});
                list.splice(list.indexOf(entry), 1);
                renderBook(localBook, read(settings, getContext()));
                finish();
                toastr.success(book.enabled === false ? '저장했어. 캐릭터 용어집을 켜면 적용돼.' : '캐릭터 용어집에 저장했어.');
            };
            holder.append(row);
        }
    }

    // Refresh only this section. An edit must not close an open rule or voice form.
    refresh.recordEdit = (message, original, before, after) => {
        const ctx = getContext();
        if (!characterKey(ctx) || !valid() || !ctx.chat.includes(message)) return;
        if (!rememberEdit(profile(), ctx, message, original, before, after)) return;
        saveSettings();
        renderReview(read(settings, ctx));
    };

    function refresh() {
        generation++;
        current = scopeId();
        const ctx = getContext();
        const state = read(settings, ctx);
        const group = state.key?.startsWith('group:');
        const name = group ? ctx.groups?.find(g => String(g.id) === String(ctx.groupId))?.name || '그룹'
            : ctx.characters?.[ctx.characterId]?.name;
        find('#llt-scope').textContent = state.key ? [name, ctx.chatId].filter(Boolean).join('  /  ') : '캐릭터를 선택해 줘';
        root.querySelectorAll('[data-llt-rule]').forEach(panel => renderRule(panel, state));
        renderVoices(state);
        renderReview(state);
        root.querySelectorAll('[data-llt-book]').forEach(panel => renderBook(panel, state));
    }
    root.querySelectorAll('[data-expand]').forEach(button => {
        button.onclick = async () => {
            const version = generation;
            const editor = button.closest('fieldset').querySelector('textarea');
            const wrapper = document.createElement('div');
            wrapper.className = 'llt-editor';
            const expanded = document.createElement('textarea');
            expanded.className = 'text_pole';
            expanded.value = editor.value;
            expanded.setAttribute('aria-label', button.title);
            expanded.oninput = () => {
                if (version !== generation || !valid()) return;
                editor.value = expanded.value;
                editor.dispatchEvent(new Event('input', { bubbles: true }));
            };
            wrapper.append(expanded);
            try { await popup(wrapper, types.TEXT, '', { wide: true, large: true }); }
            finally { button.focus({ preventScroll: true }); }
        };
    });
    return refresh;
}
