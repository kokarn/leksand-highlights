const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const AllsvenskanProvider = require('../modules/providers/allsvenskan');

const appDir = path.join(__dirname, '..', 'shl-highlights-app');
const read = (rel) => fs.readFileSync(path.join(appDir, rel), 'utf8');

// The match page must say which league the match belongs to: hockey has
// SHL + HockeyAllsvenskan, football has Allsvenskan + Svenska Cupen +
// Europa/Conference League Qualifying, and the same clubs appear in several.

test('match header renders the league label above the score', () => {
    const header = read('components/modals/GameModalHeader.js');
    assert.match(header, /leagueLabel = null/);
    assert.match(header, /themedStyles\.leagueLabel/);
});

test('hockey match page passes its league label (SHL vs HockeyAllsvenskan)', () => {
    const modal = read('components/modals/ShlGameModal.js');
    assert.match(modal, /leagueLabel=\{getLeagueBySlug\(standingsSport === 'hockeyallsvenskan' \? 'hockeyallsvenskan' : 'shl'\)\?\.label\}/);
});

test('football match page passes its league label from the sport slug', () => {
    const modal = read('components/modals/FootballMatchModal.js');
    assert.match(modal, /leagueLabel=\{getLeagueBySlug\(sport\)\?\.label\}/);
});

// Between seasons (December spelordning, January kickoff times) ESPN already
// carries next season's fixtures while FotbollPlay's window still ends at the
// finished season. fetchAllGames must pull the next ESPN season when nothing
// future remains, or the app shows no upcoming Allsvenskan matches at all.

test('fetchAllGames pulls next season from ESPN when no future games remain', async () => {
    const provider = new AllsvenskanProvider();
    const year = 2020; // finished season: nothing future remains
    provider.getSeasonYear = () => year;
    const fetchedYears = [];
    provider.fetchSeasonEventsSafe = async (y) => {
        fetchedYears.push(y);
        return [{ uuid: `espn-${y}`, startDateTime: `${y}-04-04T18:00Z`, state: 'pre-game' }];
    };
    provider.normalizeEvents = (events) => events;
    provider.fetchFotbollPlayGamesInWindow = async () => [];
    provider.dedupeGamesAcrossSources = (games) => games;

    const games = await provider.fetchAllGames();

    assert.deepEqual(fetchedYears, [year, year + 1]);
    assert.ok(games.some(g => g.uuid === `espn-${year + 1}`));
});
