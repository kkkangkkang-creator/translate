import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('HTML and CSS use a stable version that changes with the manifest', () => {
    const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
    const source = read('index.js');
    assert.equal(source.match(/const assetVersion = '([^']+)'/)?.[1], JSON.parse(read('manifest.json')).version);
    for (const asset of ['index.html', 'buttons.html', 'style.css']) {
        assert.ok(source.includes(asset + '?v=${assetVersion}'));
    }
});
