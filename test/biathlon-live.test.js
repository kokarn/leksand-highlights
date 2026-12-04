const test = require('node:test');
const assert = require('node:assert/strict');
const { replaySession, buildLiveRace, formatMicros } = require('../modules/providers/biathlon-live');

// Builds a tiny session in IBU's live object-log format. Ids are plain strings (not "$:"
// references) which replaySession passes through unchanged.
function buildSession() {
    const O = [];
    const create = (id, type) => O.push({ O: 1, I: id, N: `Siwidata.Sessions.${type}, Siwidata.Sessions.RaceSession.v2`, T: 1 });
    const set = (id, key, value) => O.push({ O: 2, I: id, X: key, V: value });
    const dict = (id, key, valueId) => O.push({ O: 4, I: id, T: 17, V: JSON.stringify({ KT: 12, VT: 1, KV: key, VV: valueId }) });

    create('unit', 'Unit');
    set('unit', 'UnitType', 'U');
    set('unit', 'Starters', 'starters');
    set('unit', 'UnitData', 'unitdata');

    create('sweden', 'Organisation');
    set('sweden', 'Code', 'SWE');

    // Checkpoints: one intermediate and the finish.
    for (const [code, order, meters] of [['P11N', 1, 800], ['FINN', 2, 7500]]) {
        create(`def-${code}`, 'UnitPassing');
        set(`def-${code}`, 'DisplayOrder', order);
        set(`def-${code}`, 'MetersFromStart', meters);
        dict('unitdata', code, `def-${code}`);
    }

    const addAthlete = (key, family, bib, startOrder, passings, shooting) => {
        create(`comp-${key}`, 'Competitor');
        set(`comp-${key}`, 'FamilyName', family);
        set(`comp-${key}`, 'GivenName', 'Test');
        set(`comp-${key}`, 'Nationality', 'sweden');
        create(`starter-${key}`, 'Starter');
        set(`starter-${key}`, 'Competitor', `comp-${key}`);
        set(`starter-${key}`, 'Bib', bib);
        set(`starter-${key}`, 'StartOrder', startOrder);
        set(`starter-${key}`, 'RaceData', `rd-${key}`);
        dict('starters', key, `starter-${key}`);
        for (const [code, netTime, rank, behind] of passings) {
            create(`rr-${key}-${code}`, 'RankingRow');
            set(`rr-${key}-${code}`, 'IsRanked', true);
            set(`rr-${key}-${code}`, 'Rank', String(rank));
            set(`rr-${key}-${code}`, 'Behind', behind);
            create(`pd-${key}-${code}`, 'PassingData');
            set(`pd-${key}-${code}`, 'NetTime', netTime);
            set(`pd-${key}-${code}`, 'RankingRow', `rr-${key}-${code}`);
            dict(`rd-${key}`, code, `pd-${key}-${code}`);
        }
        for (const [stage, missed] of shooting) {
            create(`sh-${key}-${stage}`, 'BTHShooting');
            set(`sh-${key}-${stage}`, 'MissedShots', missed);
            set(`sh-${key}-${stage}`, 'DepartureTime', 1);
            dict(`rd-${key}`, stage, `sh-${key}-${stage}`);
        }
    };

    // 1 finished (rank 2), 1 finished (rank 1), 1 on course, 1 not started
    addAthlete('a', 'SECOND', '1', 1, [['P11N', 100000000, 2, '+1.0'], ['FINN', 1300000000, 2, '+4.2']], [['S1', 0], ['S2', 1]]);
    addAthlete('b', 'WINNER', '2', 2, [['P11N', 99000000, 1, '0.0'], ['FINN', 1290000000, 1, '0.0']], [['S1', 0], ['S2', 0]]);
    addAthlete('c', 'RUNNING', '3', 3, [['P11N', 101000000, 3, '+2.0']], []);
    addAthlete('d', 'WAITING', '4', 4, [], []);
    return { O };
}

test('formatMicros renders m:ss.t from microseconds', () => {
    assert.equal(formatMicros(1285600000), '21:25.6');
    assert.equal(formatMicros(102900000), '1:42.9');
    assert.equal(formatMicros(null), null);
    assert.equal(formatMicros(-5), null);
});

test('replaySession resolves string-table references and collections', () => {
    const session = {
        O: [
            { O: 7, X: '$:0', V: 'obj1' },
            { O: 7, X: '$:1', V: 'Siwidata.Sessions.Starter, Asm' },
            { O: 1, I: '$:0', N: '$:1', T: 1 },
            { O: 2, I: '$:0', T: 12, X: 'Bib', V: '7' }
        ]
    };
    const { objects } = replaySession(session);
    assert.equal(objects.get('obj1')._type, 'Starter');
    assert.equal(objects.get('obj1').Bib, '7');
});

test('buildLiveRace orders finished by rank, then on course, then not started', () => {
    const live = buildLiveRace(buildSession());
    assert.ok(live);
    assert.deepEqual(live.rows.map(row => row.FamilyName), ['WINNER', 'SECOND', 'RUNNING', 'WAITING']);
    assert.deepEqual(live.rows.map(row => row.LiveState), ['finished', 'finished', 'on-course', 'not-started']);
    assert.equal(live.finishedCount, 2);
    assert.equal(live.onCourseCount, 1);
    assert.equal(live.totalCount, 4);
});

test('buildLiveRace fills result fields the app already renders', () => {
    const [winner, second, running, waiting] = buildLiveRace(buildSession()).rows;
    assert.equal(winner.Rank, '1');
    assert.equal(winner.Nat, 'SWE');
    assert.equal(winner.TotalTime, '21:30.0');
    assert.equal(second.Behind, '+4.2');
    assert.equal(second.Shootings, '0+1');
    assert.equal(second.ShootingTotal, '1');
    assert.equal(running.TotalTime, null);
    assert.equal(running.Result, '1:41.0');
    assert.equal(running.LiveKm, '0.8');
    assert.equal(waiting.Result, null);
    assert.equal(waiting.LiveCheckpoint, null);
    // Non-finishers must sort after finishers in the app (ResultOrder >= 10000).
    assert.ok(running.ResultOrder >= 10000);
    assert.ok(winner.ResultOrder < 10000);
});

test('buildLiveRace returns null for unreadable sessions and relay teams', () => {
    assert.equal(buildLiveRace(null), null);
    assert.equal(buildLiveRace({ O: [] }), null);
    const relay = buildSession();
    relay.O.push({ O: 2, I: 'comp-a', X: 'IsTeam', V: true });
    assert.equal(buildLiveRace(relay), null);
});
