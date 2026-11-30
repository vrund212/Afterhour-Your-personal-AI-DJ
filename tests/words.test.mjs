import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setLanguages, transliterate, tokenize, stem, wordKey, fold, isIndicText, wordsFromLines, parseSynced, lyricStats, WordIndex } from '../js/words.js';

setLanguages(JSON.parse(readFileSync(new URL('../languages.json', import.meta.url), 'utf8')));

test('normalise: lowercase, apostrophes, stems', () => {
  assert.deepEqual(tokenize("Tonight's the NIGHT!"), ['tonights', 'the', 'night']);
  assert.equal(stem('dancing'), 'danc'); assert.equal(stem('dance'), 'danc'); assert.equal(stem('tonight'), 'tonight');
  assert.equal(wordKey('the'), null); assert.equal(wordKey('yeah'), null); assert.equal(wordKey('tonight'), 'tonight');
});

test('Devanagari and Gurmukhi transliterate to Latin; Hindi spellings fold together', () => {
  assert.equal(transliterate('दिल'), 'dil');
  assert.equal(transliterate('प्यार'), 'pyaar');
  assert.equal(transliterate('ज़िंदगी'), 'zindagee');
  assert.equal(fold('zindagee'), fold('jindagi'));
  assert.equal(fold('pyaar'), fold('pyar'));
  assert.equal(transliterate('ਪਿਆਰ'), 'piaar');
  assert.ok(isIndicText('दिल से'));
  assert.ok(isIndicText('tu hai meri jaan, main hoon tera, dil mein tu hi hai aur kya'));
  assert.ok(!isIndicText('we are dancing all night long under the city lights tonight'));
  assert.equal(wordKey('pyaar', true), wordKey('pyar', true));
});

test('Level 1 word timing: words spread across the line, first word keeps the line timestamp', () => {
  const lines = parseSynced('[00:10.00] Tonight we dance forever\n[00:14.00] Hold me tonight\n');
  const an = { beatOffset: 0, beatLen: 0.5, onsetTimes: [10.6, 11.2], sections: [{ start: 0, end: 100, type: 'chorus', loudPct: 0.8 }] };
  const { words, lines: L } = wordsFromLines(lines, an, false);
  assert.equal(words[0].w, 'tonight'); assert.equal(words[0].t, 10); assert.equal(words[0].conf, 0.7); assert.ok(words[0].first);
  assert.equal(words[0].beat, 20); assert.equal(words[0].beatInBar, 0);
  assert.ok(words[1].conf === 0.5 && words[1].t > 10 && words[1].t < 14);
  assert.ok(words.every((w, i) => i === 0 || w.line > words[i - 1].line || w.t >= words[i - 1].t), 'monotonic within lines');
  assert.equal(L.length, 2); assert.ok(L[0].end <= 14);
  assert.equal(words[0].section, 'chorus');
});

test('mood and explicit checks work for Hindi too', () => {
  assert.equal(lyricStats('dard gham tanha aansu').mood, 'dark');
  assert.equal(lyricStats('pyaar khushi nachle masti').mood, 'uplifting');
  assert.ok(lyricStats('saala chutiya').explicit);
  assert.ok(!lyricStats('love and light').explicit);
});

test('word index: IDF favours rare words', () => {
  const ix = new WordIndex();
  ix.set('a', [{ key: 'love', t: 1 }, { key: 'tonight', t: 2 }]);
  ix.set('b', [{ key: 'love', t: 1 }]);
  ix.set('c', [{ key: 'love', t: 3 }]);
  assert.ok(ix.idf('tonight') > ix.idf('love'));
  assert.equal(ix.get('love').length, 3);
  ix.remove('a'); assert.equal(ix.get('tonight').length, 0);
});
