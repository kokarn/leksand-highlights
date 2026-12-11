const test = require('node:test');
const assert = require('node:assert/strict');
const ical = require('../modules/ical');

const game = {
    uuid: 'g1',
    rawStartDateTime: '2027-03-16T18:00:00.000Z',
    startDateTime: '2027-03-16 19:00:00',
    state: 'pre-game',
    homeTeamInfo: { code: 'VLH', names: { short: 'Växjö', long: 'Växjö Lakers' }, score: null },
    awayTeamInfo: { code: 'DIF', names: { short: 'Djurgården', long: 'Djurgårdens IF' }, score: null },
    venueInfo: { name: 'Vida Arena' },
    seriesInfo: { displayName: 'SHL' }
};

test('gameToEvent uses UTC raw start and team names', () => {
    const event = ical.gameToEvent(game, 'shl');
    assert.equal(event.start.toISOString(), '2027-03-16T18:00:00.000Z');
    assert.equal(event.summary, 'Växjö \u2013 Djurgården');
    assert.equal(event.uid, 'shl-g1@sports-api.kokarn.com');
});

test('finished games show the score', () => {
    const done = { ...game, state: 'post-game', homeTeamInfo: { ...game.homeTeamInfo, score: 3 }, awayTeamInfo: { ...game.awayTeamInfo, score: 1 } };
    assert.equal(ical.gameToEvent(done, 'shl').summary, 'Växjö 3\u20131 Djurgården');
});

test('games without a valid start are skipped', () => {
    assert.equal(ical.gameToEvent({ ...game, rawStartDateTime: null, startDateTime: 'nope' }, 'shl'), null);
});

test('matchesTeam matches code and names case-insensitively', () => {
    const event = ical.gameToEvent(game, 'shl');
    assert.equal(ical.matchesTeam(event, 'dif'), true);
    assert.equal(ical.matchesTeam(event, 'växjö lakers'), true);
    assert.equal(ical.matchesTeam(event, 'LIF'), false);
    assert.equal(ical.matchesTeam(event, ''), true);
});

test('escapeText escapes iCal specials', () => {
    assert.equal(ical.escapeText('a,b;c\\d\ne'), 'a\\,b\\;c\\\\d\\ne');
});

test('foldLine folds at 75 octets and keeps multibyte chars whole', () => {
    const folded = ical.foldLine('SUMMARY:' + 'å'.repeat(80));
    const lines = folded.split('\r\n');
    assert.ok(lines.length > 1);
    lines.forEach(line => assert.ok(Buffer.byteLength(line) <= 75));
    assert.equal(lines.map((l, i) => (i ? l.slice(1) : l)).join(''), 'SUMMARY:' + 'å'.repeat(80));
});

test('buildCalendar produces a valid wrapper with CRLF endings', () => {
    const race = ical.raceToEvent({ uuid: 'r1', startDateTime: '2027-03-21T15:00:00Z', genderDisplay: 'Women', discipline: 'Mass Start', location: 'Oslo', eventName: 'World Cup 10', countryName: 'Norway', statusText: 'Scheduled' });
    const out = ical.buildCalendar([ical.gameToEvent(game, 'shl'), race], { name: 'Test', now: new Date('2027-01-01T00:00:00Z') });
    assert.ok(out.startsWith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n'));
    assert.ok(out.endsWith('END:VCALENDAR\r\n'));
    assert.equal((out.match(/BEGIN:VEVENT/g) || []).length, 2);
    assert.ok(out.includes('DTSTART:20270316T180000Z'));
    assert.ok(out.includes('DTEND:20270316T203000Z'));
    assert.ok(out.includes('SUMMARY:Biathlon: Women Mass Start Oslo'));
});
