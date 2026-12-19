const test = require('node:test');
const assert = require('node:assert/strict');

const goalWatcher = require('../modules/goal-watcher');
const pushNotifications = require('../modules/fcm-notifications');
const AllsvenskanProvider = require('../modules/providers/allsvenskan');

const { extractGoalDetails } = goalWatcher.__test;
const { buildGoalNotificationMessage, buildGoalNotificationTitle } = pushNotifications.__test;

test('AllsvenskanProvider.isGoalClip detects action.goal tag only', () => {
    const p = new AllsvenskanProvider();
    assert.equal(p.isGoalClip({ tags: ['clip', 'event', 'action.goal'] }), true);
    assert.equal(p.isGoalClip({ tags: ['clip', 'event', 'action.shot'] }), false);
    assert.equal(p.isGoalClip({ tags: ['custom.highlights'] }), false);
    assert.equal(p.isGoalClip({}), false);
});

function makeGameInfo() {
    return {
        uuid: 'cup-game-1',
        homeTeamInfo: {
            uuid: 'home-1',
            code: 'AIK',
            names: {
                short: 'AIK',
                long: 'AIK'
            },
            score: 0
        },
        awayTeamInfo: {
            uuid: 'away-1',
            code: 'MFF',
            names: {
                short: 'MFF',
                long: 'Malmo FF'
            },
            score: 0
        }
    };
}

test('extractGoalDetails reads scorer from Svenska Cupen goal payload', () => {
    const gameInfo = makeGameInfo();
    const goal = {
        eventTeam: {
            place: 'home',
            teamId: 'home-1'
        },
        scorer: {
            name: 'John Doe'
        },
        homeGoals: 1,
        awayGoals: 0,
        time: "42'"
    };

    const goalDetails = extractGoalDetails(goal, gameInfo, 'svenska-cupen');

    assert.equal(goalDetails.scorerName, 'John Doe');
    assert.equal(goalDetails.homeScore, 1);
    assert.equal(goalDetails.awayScore, 0);
    assert.equal(goalDetails.scoringTeamCode, 'AIK');
});

test('extractGoalDetails reads score object fallback used by football providers', () => {
    const gameInfo = makeGameInfo();
    const goal = {
        isHome: false,
        scorer: {
            firstName: 'Jane',
            lastName: 'Smith'
        },
        score: {
            home: 2,
            away: 1
        },
        time: "65'"
    };

    const goalDetails = extractGoalDetails(goal, gameInfo, 'allsvenskan');

    assert.equal(goalDetails.scorerName, 'Jane Smith');
    assert.equal(goalDetails.homeScore, 2);
    assert.equal(goalDetails.awayScore, 1);
    assert.equal(goalDetails.scoringTeamCode, 'MFF');
});

test('extractGoalDetails prefers computed running score over lagging team score (Allsvenskan 0-0 bug)', () => {
    const gameInfo = makeGameInfo();
    // Simulate the ESPN case: the goal event carries no score, and the scoreboard-derived
    // team score still lags at 0-0 at the moment the first goal is detected.
    gameInfo.homeTeamInfo.score = 0;
    gameInfo.awayTeamInfo.score = 0;
    const goal = {
        isHome: true,
        scorer: { name: 'Late Feed' },
        time: "12'"
        // no homeGoals/awayGoals, no score object — mirrors ESPN keyEvents
    };

    const goalDetails = extractGoalDetails(goal, gameInfo, 'allsvenskan', { home: 1, away: 0 });

    assert.equal(goalDetails.homeScore, 1);
    assert.equal(goalDetails.awayScore, 0);
});

test('extractGoalDetails keeps explicit per-goal score ahead of computed tally (SHL unchanged)', () => {
    const gameInfo = makeGameInfo();
    const goal = {
        isHome: false,
        scorer: { name: 'Shl Sniper' },
        homeGoals: 2,
        awayGoals: 3,
        period: 3,
        time: '18:20'
    };

    // Even if a (hypothetical) miscounted tally were passed, the explicit per-goal score wins.
    const goalDetails = extractGoalDetails(goal, gameInfo, 'shl', { home: 9, away: 9 });

    assert.equal(goalDetails.homeScore, 2);
    assert.equal(goalDetails.awayScore, 3);
});

test('goal notification message falls back when scorer is unknown', () => {
    const message = buildGoalNotificationMessage({
        scorerName: 'Unknown',
        scoringTeamName: 'AIK',
        homeScore: 3,
        awayScore: 2,
        time: "88'",
        period: '2nd half'
    });

    assert.equal(message, "3-2 | AIK | 88' 2nd half");
});


test('goal notification title leaves the league out (#59)', () => {
    assert.equal(buildGoalNotificationTitle({ sport: 'shl', scoringTeamName: 'Leksands IF' }), '🏒 Goal: Leksands IF');
    assert.equal(buildGoalNotificationTitle({ sport: 'allsvenskan', scoringTeamName: 'AIK' }), '⚽ Goal: AIK');
    assert.equal(buildGoalNotificationTitle({ sport: 'svenska-cupen', scoringTeamName: 'AIK' }), '🏆 Goal: AIK');

    for (const sport of ['shl', 'hockeyallsvenskan', 'allsvenskan', 'svenska-cupen', 'europa-league-qual', 'conference-league-qual']) {
        const title = buildGoalNotificationTitle({ sport, scoringTeamName: 'AIK' });
        assert.doesNotMatch(title, /SHL|Allsvenskan|Cupen|League|Qualifier/i, `${sport}: ${title}`);
    }
});

test('goal notification title copes with a missing team name and an unknown sport', () => {
    assert.equal(buildGoalNotificationTitle({ sport: 'shl', scoringTeamName: 'Unknown' }), '🏒 Goal!');
    assert.equal(buildGoalNotificationTitle({ sport: 'shl', scoringTeamName: undefined }), '🏒 Goal!');
    assert.equal(buildGoalNotificationTitle({ sport: 'curling', scoringTeamName: 'AIK' }), '🏒 Goal: AIK');
});

test('goal notification brackets the scoring side\'s score', () => {
    const base = { scorerName: 'Svensson', homeScore: 2, awayScore: 1, time: '12:34', period: '1st' };
    assert.equal(buildGoalNotificationMessage({ ...base, isHomeTeam: true }), '[2] - 1 | Svensson | 12:34 1st');
    assert.equal(buildGoalNotificationMessage({ ...base, isHomeTeam: false }), '2 - [1] | Svensson | 12:34 1st');
    assert.equal(buildGoalNotificationMessage(base), '2-1 | Svensson | 12:34 1st');
});

test('goal notification omits missing segments and separators', () => {
    assert.equal(
        buildGoalNotificationMessage({ scorerName: 'Svensson', time: '12:34', period: '1st' }),
        'Svensson | 12:34 1st'
    );
    assert.equal(
        buildGoalNotificationMessage({ scorerName: 'Svensson', homeScore: 2, awayScore: 1, isHomeTeam: true }),
        '[2] - 1 | Svensson'
    );
    assert.equal(buildGoalNotificationMessage({ scorerName: 'Svensson' }), 'Svensson');
});
