const BaseProvider = require('./base');
const teamIdentity = require('../team-identity');

/**
 * Allsvenskan (Swedish Football League) Data Provider
 *
 * Uses ESPN public APIs for fixtures, standings, and game summaries.
 */
class AllsvenskanProvider extends BaseProvider {
    constructor() {
        super('Allsvenskan');

        this.scoreboardBaseUrl = 'https://site.api.espn.com/apis/site/v2/sports/soccer/swe.1/scoreboard';
        this.summaryBaseUrl = 'https://site.api.espn.com/apis/site/v2/sports/soccer/swe.1/summary';
        this.standingsUrl = 'https://site.web.api.espn.com/apis/v2/sports/soccer/swe.1/standings';
        this.fotbollPlayApiBaseUrl = 'https://api.fotbollplay.se/allsvenskan';
        this.fotbollPlayWebBaseUrl = 'https://fotbollplay.se';

        // The sport slug stamped onto every game this provider emits. Subclasses
        // override it instead of re-stamping in normalizeEvent/fetchGameDetails.
        this.sportSlug = 'allsvenskan';

        // Is the FotbollPlay supplement (fixtures + clips) valid for this league?
        // FotbollPlay only covers Allsvenskan, so subclasses for other
        // competitions must turn it off or they inherit Swedish league fixtures.
        this.supportsFotbollPlay = true;

        this.headers = {
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            'Accept': 'application/json'
        };

        this.maxEvents = 400;
        this.maxHoursSinceGame = 36;
        this.maxFotbollPlayGameCandidates = 200;
        this.maxFotbollPlayPlaylists = 50;
    }

    normalizeComparableText(value) {
        return teamIdentity.normalizeComparableText(value);
    }

    buildTeamNameCandidates(teamInfo) {
        const candidates = [
            teamInfo?.names?.short,
            teamInfo?.names?.long,
            teamInfo?.code
        ]
            .map(value => this.normalizeComparableText(value))
            .filter(Boolean);

        return Array.from(new Set(candidates));
    }

    getTeamNameScore(teamName, candidates) {
        if (!teamName || !Array.isArray(candidates) || candidates.length === 0) {
            return 0;
        }

        let bestScore = 0;
        for (const candidate of candidates) {
            if (candidate === teamName) {
                return 12;
            }

            if (candidate.includes(teamName) || teamName.includes(candidate)) {
                bestScore = Math.max(bestScore, 7);
            }

            if (candidate.length >= 4 && teamName.length >= 4) {
                const candidatePrefix = candidate.slice(0, 4);
                const teamPrefix = teamName.slice(0, 4);
                if (candidate.includes(teamPrefix) || teamName.includes(candidatePrefix)) {
                    bestScore = Math.max(bestScore, 4);
                }
            }
        }

        return bestScore;
    }

    getKickoffScore(expectedKickoff, candidateKickoff) {
        if (!expectedKickoff || !candidateKickoff) {
            return 0;
        }

        const expectedTime = new Date(expectedKickoff).getTime();
        const candidateTime = new Date(candidateKickoff).getTime();

        if (Number.isNaN(expectedTime) || Number.isNaN(candidateTime)) {
            return 0;
        }

        const diffMinutes = Math.abs(expectedTime - candidateTime) / (1000 * 60);
        if (diffMinutes <= 30) {
            return 6;
        }
        if (diffMinutes <= 120) {
            return 3;
        }
        if (diffMinutes <= 360) {
            return 1;
        }
        return -2;
    }

    /**
     * Fetch FotbollPlay games within a date window.
     *
     * NOTE: FotbollPlay's from_date/to_date query params are silently ignored
     * by the API (it always returns the same newest-first page of ~100 games).
     * The id_lt pagination cursor also does not work (returns identical batches).
     * We therefore fetch a single page of the 100 most recent games and filter
     * by date window client-side. This covers the most recent ~40 match days.
     */
    async fetchFotbollPlayGamesInWindow(startDate, endDate) {
        const fromMs = new Date(startDate).getTime();
        const toMs = new Date(endDate).getTime();
        if (Number.isNaN(fromMs) || Number.isNaN(toMs)) {
            return [];
        }

        const url = `${this.fotbollPlayApiBaseUrl}/game?count=100`;
        let page;
        try {
            const response = await fetch(url, { headers: this.headers });
            if (!response.ok) {
                console.warn(`[${this.name}] FotbollPlay window fetch failed (${response.status})`);
                return [];
            }
            page = await response.json();
        } catch (error) {
            console.warn(`[${this.name}] FotbollPlay window fetch error:`, error.message);
            return [];
        }

        const games = Array.isArray(page?.games) ? page.games : [];
        return games.filter(g => {
            const ms = new Date(g.start_time).getTime();
            return !Number.isNaN(ms) && ms >= fromMs && ms <= toMs;
        });
    }

    formatFotbollPlayDate(date) {
        return date.toISOString().slice(0, 10);
    }

    async fetchFotbollPlayGamesNearDate(startDateTime) {
        const kickoff = new Date(startDateTime);
        if (Number.isNaN(kickoff.getTime())) {
            return [];
        }

        const fromDate = new Date(kickoff);
        fromDate.setUTCDate(fromDate.getUTCDate() - 1);

        const toDate = new Date(kickoff);
        toDate.setUTCDate(toDate.getUTCDate() + 1);

        const url = new URL(`${this.fotbollPlayApiBaseUrl}/game`);
        url.searchParams.set('from_date', this.formatFotbollPlayDate(fromDate));
        url.searchParams.set('to_date', this.formatFotbollPlayDate(toDate));
        url.searchParams.set('count', String(this.maxFotbollPlayGameCandidates));

        try {
            const response = await fetch(url.toString(), { headers: this.headers });
            if (!response.ok) {
                console.warn(`[${this.name}] FotbollPlay game lookup failed (${response.status})`);
                return [];
            }

            const data = await response.json();
            return Array.isArray(data?.games) ? data.games : [];
        } catch (error) {
            console.warn(`[${this.name}] Could not fetch FotbollPlay games:`, error.message);
            return [];
        }
    }

    scoreFotbollPlayGame(candidateGame, expectedMatchInfo) {
        const homeTeamName = this.normalizeComparableText(
            candidateGame?.home_team?.name || candidateGame?.home_team?.short_name
        );
        const awayTeamName = this.normalizeComparableText(
            candidateGame?.visiting_team?.name
            || candidateGame?.visiting_team?.short_name
            || candidateGame?.away_team?.name
            || candidateGame?.away_team?.short_name
        );

        if (!homeTeamName || !awayTeamName) {
            return Number.NEGATIVE_INFINITY;
        }

        const expectedHomeCandidates = this.buildTeamNameCandidates(expectedMatchInfo?.homeTeamInfo);
        const expectedAwayCandidates = this.buildTeamNameCandidates(expectedMatchInfo?.awayTeamInfo);

        const directScore = this.getTeamNameScore(homeTeamName, expectedHomeCandidates)
            + this.getTeamNameScore(awayTeamName, expectedAwayCandidates);
        const swappedScore = this.getTeamNameScore(homeTeamName, expectedAwayCandidates)
            + this.getTeamNameScore(awayTeamName, expectedHomeCandidates);

        const bestTeamScore = Math.max(directScore, swappedScore - 3);
        if (bestTeamScore <= 0) {
            return Number.NEGATIVE_INFINITY;
        }

        const candidateKickoff = candidateGame?.start_time || candidateGame?.start_of_game || null;
        const kickoffScore = this.getKickoffScore(expectedMatchInfo?.startDateTime, candidateKickoff);

        return bestTeamScore + kickoffScore;
    }

    async findFotbollPlayGame(expectedMatchInfo) {
        if (!expectedMatchInfo?.startDateTime || !expectedMatchInfo?.homeTeamInfo || !expectedMatchInfo?.awayTeamInfo) {
            return null;
        }

        const candidateGames = await this.fetchFotbollPlayGamesNearDate(expectedMatchInfo.startDateTime);
        if (candidateGames.length === 0) {
            return null;
        }

        let bestMatch = null;
        let bestScore = Number.NEGATIVE_INFINITY;

        for (const candidateGame of candidateGames) {
            const score = this.scoreFotbollPlayGame(candidateGame, expectedMatchInfo);
            if (score > bestScore) {
                bestScore = score;
                bestMatch = candidateGame;
            }
        }

        if (!bestMatch || bestScore < 12) {
            return null;
        }

        return bestMatch;
    }

    extractPlaylistActionTags(playlist) {
        const actions = [];
        const events = Array.isArray(playlist?.events) ? playlist.events : [];
        for (const event of events) {
            const tags = Array.isArray(event?.tags) ? event.tags : [];
            for (const tag of tags) {
                const action = String(tag?.action || '').trim().toLowerCase();
                if (action) {
                    actions.push(action);
                }
            }
        }
        return Array.from(new Set(actions));
    }

    normalizePlaylistFilters(playlist) {
        const filters = Array.isArray(playlist?.filters) ? playlist.filters : [];
        return filters
            .map(filter => String(filter || '').trim().toLowerCase())
            .filter(Boolean);
    }

    buildClipTitle(playlist, tags) {
        if (playlist?.title) {
            return playlist.title;
        }
        if (playlist?.description) {
            return playlist.description;
        }
        if (tags.includes('custom.highlights')) {
            return 'Match Highlights';
        }
        const actionTag = tags.find(tag => tag.startsWith('action.'));
        if (actionTag) {
            return actionTag.replace('action.', '').replace(/_/g, ' ');
        }
        return 'Video Clip';
    }

    normalizeFotbollPlayPlaylist(playlist, matchId) {
        if (!playlist?.id) {
            return null;
        }

        const filters = this.normalizePlaylistFilters(playlist);
        const actionTags = this.extractPlaylistActionTags(playlist);
        const tags = [
            ...filters,
            ...actionTags.map(action => `action.${action.replace(/\s+/g, '_')}`)
        ];

        if (actionTags.includes('highlights') || filters.includes('highlights')) {
            tags.push('custom.highlights');
        }

        const uniqueTags = Array.from(new Set(tags));
        const thumbnail = playlist?.hd_thumbnail_url
            || playlist?.thumbnail_url
            || playlist?.hd_thumbnail_override_url
            || playlist?.thumbnail_override_url
            || null;

        return {
            id: String(playlist.id),
            title: this.buildClipTitle(playlist, uniqueTags),
            description: playlist?.description || null,
            date: playlist?.date || playlist?.recording_timestamp || null,
            tags: uniqueTags,
            source: 'fotbollplay',
            gameId: String(matchId),
            renderedMedia: {
                videourl: `${this.fotbollPlayWebBaseUrl}/embed/playlist/${playlist.id}`,
                url: thumbnail
            },
            thumbnail,
            videoUrl: playlist?.video_url || null,
            frontendUrl: playlist?.frontend_url || null,
            isAvailablePublicly: Boolean(playlist?.is_available_publicly)
        };
    }

    getSeasonYear(date = new Date()) {
        return date.getUTCFullYear();
    }

    async fetchSeasonEvents(year) {
        // Without `dates` the scoreboard only returns the current match day, which
        // left every older finished match known only to FotbollPlay. ESPN's
        // summary endpoint can't resolve a FotbollPlay id, so opening one 404'd
        // and the match showed no events (#60). A bare year (`dates=2026`) works
        // and returns the whole season; a day (`dates=20260823`) does too. Only
        // a start-end RANGE comes back empty. dedupeGamesAcrossSources then
        // lets the ESPN record win over its FotbollPlay twin, since its id is
        // the one the summary can open.
        const url = `${this.scoreboardBaseUrl}?dates=${year}&limit=${this.maxEvents}`;
        const response = await fetch(url, { headers: this.headers });

        if (!response.ok) {
            throw new Error(`[${this.name}] Scoreboard fetch failed (${response.status})`);
        }

        const data = await response.json();
        return Array.isArray(data?.events) ? data.events : [];
    }

    async fetchSeasonEventsSafe(year) {
        try {
            return await this.fetchSeasonEvents(year);
        } catch (error) {
            console.warn(`[${this.name}] Failed to fetch ${year} schedule:`, error.message);
            return [];
        }
    }

    normalizeState(status) {
        const state = status?.type?.state;

        if (state === 'in') return 'live';
        if (state === 'post') return 'post-game';
        if (state === 'pre') return 'pre-game';
        if (status?.type?.completed) return 'post-game';

        return 'pre-game';
    }

    parseScore(rawScore, state) {
        if (state === 'pre-game') {
            return null;
        }
        if (rawScore === undefined || rawScore === null || rawScore === '') {
            return null;
        }
        const parsed = Number(rawScore);
        return Number.isNaN(parsed) ? null : parsed;
    }

    getTeamLogo(team) {
        if (!team) return null;
        if (team.logo) return team.logo;
        if (Array.isArray(team.logos) && team.logos.length > 0) {
            return team.logos[0].href || team.logos[0].url || null;
        }
        return null;
    }

    getTeamNames(team) {
        const shortName = team?.shortDisplayName || team?.displayName || team?.name || team?.abbreviation || null;
        const longName = team?.displayName || team?.name || shortName || team?.abbreviation || null;
        return {
            short: shortName || 'Unknown',
            long: longName || shortName || 'Unknown'
        };
    }

    normalizeTeam(competitor, state) {
        if (!competitor) {
            return null;
        }

        const team = competitor.team || {};
        const names = this.getTeamNames(team);
        const teamId = team.id || competitor.id || null;

        return {
            code: team.abbreviation || names.short,
            uuid: teamId,
            names,
            score: this.parseScore(competitor.score, state),
            icon: this.resolveTeamIcon(this.getTeamLogo(team), teamId)
        };
    }

    normalizeEvent(event) {
        if (!event) {
            return null;
        }

        const competition = event.competitions?.[0] || {};
        const status = competition.status || event.status;
        const state = this.normalizeState(status);
        const competitors = competition.competitors || [];
        const homeCompetitor = competitors.find(c => c.homeAway === 'home') || competitors[0] || null;
        const awayCompetitor = competitors.find(c => c.homeAway === 'away') || competitors[1] || null;
        const startDateTime = event.date || competition.date || null;
        const venueName = competition.venue?.fullName
            || competition.venue?.shortName
            || event.venue?.fullName
            || event.venue?.shortName
            || null;

        const gameId = event.id || competition.id;
        if (!gameId || !startDateTime || !homeCompetitor || !awayCompetitor) {
            return null;
        }

        return {
            uuid: String(gameId),
            startDateTime,
            state,
            homeTeamInfo: this.normalizeTeam(homeCompetitor, state),
            awayTeamInfo: this.normalizeTeam(awayCompetitor, state),
            venueInfo: {
                name: venueName
            },
            statusText: status?.type?.detail || status?.type?.shortDetail || null,
            sport: this.sportSlug,
            source: 'espn'
        };
    }

    normalizeEvents(events) {
        return events
            .map(event => this.normalizeEvent(event))
            .filter(Boolean);
    }

    /**
     * Has this FotbollPlay game been played?
     *
     * Trust the feed's own lifecycle fields, never the goal counts: a 0-0 final
     * is indistinguishable from an unplayed fixture by score alone, which left
     * real finished matches stuck at 'pre-game' forever (and made the app's
     * All-matches list anchor on them instead of on today's fixtures).
     *
     * `phase` is the primary signal ('finished' / 'not started'); the kickoff
     * timestamps are a fallback for rows where phase is missing or unrecognised.
     *
     * @param {object} game - Raw FotbollPlay game object
     * @returns {boolean}
     */
    isFotbollPlayGameFinished(game) {
        if (!game) {
            return false;
        }
        const phase = typeof game.phase === 'string' ? game.phase.trim().toLowerCase() : null;
        if (phase === 'finished') {
            return true;
        }
        if (phase === 'not started') {
            return false;
        }
        return Boolean(game.finished_time || game.end_of_2nd_half);
    }

    /**
     * Convert a FotbollPlay game object to the normalized game format used
     * throughout the app. FotbollPlay games use home_team/visiting_team pairs
     * with start_time and goal fields.
     */
    normalizeFotbollPlayGame(game) {
        if (!game || !game.start_time) return null;

        const startTime = game.start_time;
        const isFinished = this.isFotbollPlayGameFinished(game);
        // Only 'finished' vs 'not started' — never 'live'. FotbollPlay exposes no
        // in-play phase, and a 'live' football game makes goal-watcher poll
        // fetchGameDetails with a FotbollPlay id, which ESPN's summary endpoint
        // answers with an unrelated fixture (200, not 404). Live detection stays
        // on the ESPN path.
        const state = isFinished ? 'post-game' : 'pre-game';

        const homeTeam = game.home_team || {};
        const awayTeam = game.visiting_team || game.away_team || {};
        // parseScore already returns null for pre-game, so a real 0 on a finished
        // game survives — don't gate these on isFinished or 0-0 finals show '-'.
        const homeScore = this.parseScore(game.home_team_goals, state);
        const awayScore = this.parseScore(game.visiting_team_goals, state);

        return {
            uuid: String(game.id),
            startDateTime: startTime,
            state,
            homeTeamInfo: {
                code: this.cleanTeamCode(homeTeam.short_name || homeTeam.name),
                uuid: homeTeam.id || null,
                names: {
                    short: this.cleanTeamName(homeTeam.name || homeTeam.short_name),
                    long: this.cleanTeamName(homeTeam.name || homeTeam.short_name)
                },
                score: homeScore,
                icon: this.resolveTeamIcon(homeTeam.logo_url, homeTeam.id)
            },
            awayTeamInfo: {
                code: this.cleanTeamCode(awayTeam.short_name || awayTeam.name),
                uuid: awayTeam.id || null,
                names: {
                    short: this.cleanTeamName(awayTeam.name || awayTeam.short_name),
                    long: this.cleanTeamName(awayTeam.name || awayTeam.short_name)
                },
                score: awayScore,
                icon: this.resolveTeamIcon(awayTeam.logo_url, awayTeam.id)
            },
            venueInfo: {
                name: game.stadium_name || null
            },
            statusText: (homeScore !== null && awayScore !== null)
                ? `${homeScore} - ${awayScore}`
                : null,
            sport: this.sportSlug,
            source: 'fotbollplay'
        };
    }

    cleanTeamName(name) {
        if (!name) return 'Okänd';
        return name.trim();
    }

    cleanTeamCode(code) {
        if (!code) return null;
        return code.trim().toUpperCase();
    }

    /**
     * Fuzzy-score two ALREADY-NORMALIZED games as the same fixture.
     *
     * Mirrors scoreFotbollPlayGame's scoring, but compares two normalized games
     * instead of a raw FotbollPlay game against a normalized one — so the
     * cross-source de-dup pass can run after normalization without disturbing
     * scoreFotbollPlayGame's existing caller (findFotbollPlayGame, used for
     * video lookup).
     *
     * @param {object} a - Normalized game
     * @param {object} b - Normalized game
     * @returns {number} Score; NEGATIVE_INFINITY when the teams cannot match
     */
    scoreNormalizedGamePair(a, b) {
        const homeName = this.normalizeComparableText(
            b?.homeTeamInfo?.names?.long || b?.homeTeamInfo?.names?.short
        );
        const awayName = this.normalizeComparableText(
            b?.awayTeamInfo?.names?.long || b?.awayTeamInfo?.names?.short
        );

        if (!homeName || !awayName) {
            return Number.NEGATIVE_INFINITY;
        }

        const homeCandidates = this.buildTeamNameCandidates(a?.homeTeamInfo);
        const awayCandidates = this.buildTeamNameCandidates(a?.awayTeamInfo);

        const directScore = this.getTeamNameScore(homeName, homeCandidates)
            + this.getTeamNameScore(awayName, awayCandidates);
        const swappedScore = this.getTeamNameScore(homeName, awayCandidates)
            + this.getTeamNameScore(awayName, homeCandidates);

        const bestTeamScore = Math.max(directScore, swappedScore - 3);
        if (bestTeamScore <= 0) {
            return Number.NEGATIVE_INFINITY;
        }

        return bestTeamScore + this.getKickoffScore(a?.startDateTime, b?.startDateTime);
    }

    /**
     * Collapse the same fixture arriving from both upstream sources into one game.
     *
     * mergeGamesById can only de-duplicate within a source: ESPN and FotbollPlay
     * use disjoint id spaces (e.g. 401842831 vs 5106 for the same match), and
     * their team codes disagree per club (Degerfors DEG/DEIF, Elfsborg ELF/IFE,
     * Mjallby MJA/MAIF), so neither id nor code can pair them. Match on team
     * names + kickoff instead, reusing the same scoring and >= 12 threshold as
     * findFotbollPlayGame.
     *
     * The ESPN record wins, because its uuid is the one fetchGameDetails can
     * actually resolve — ESPN's summary endpoint answers a FotbollPlay id with an
     * unrelated fixture (HTTP 200, not 404), so keeping the FotbollPlay twin would
     * open the wrong game. Fields the winner lacks are backfilled from the twin so
     * nothing regresses.
     *
     * @param {object[]} games - Normalized games from all sources
     * @returns {object[]} Games with cross-source duplicates removed
     */
    dedupeGamesAcrossSources(games) {
        if (!Array.isArray(games) || games.length < 2) {
            return Array.isArray(games) ? games : [];
        }

        const preferred = games.filter(game => game?.source === 'espn');
        const others = games.filter(game => game?.source !== 'espn');
        if (preferred.length === 0 || others.length === 0) {
            return games;
        }

        const absorbed = new Set();
        const winners = preferred.map(game => {
            let bestMatch = null;
            let bestScore = Number.NEGATIVE_INFINITY;

            for (const candidate of others) {
                if (absorbed.has(candidate)) {
                    continue;
                }
                const score = this.scoreNormalizedGamePair(game, candidate);
                if (score > bestScore) {
                    bestScore = score;
                    bestMatch = candidate;
                }
            }

            if (!bestMatch || bestScore < 12) {
                return game;
            }

            absorbed.add(bestMatch);
            return this.mergeDuplicateGame(game, bestMatch);
        });

        // Preserve input order: winners in place, absorbed twins dropped.
        const winnerByOriginal = new Map();
        preferred.forEach((game, index) => winnerByOriginal.set(game, winners[index]));

        return games
            .filter(game => !absorbed.has(game))
            .map(game => winnerByOriginal.get(game) || game);
    }

    /**
     * Merge a duplicate fixture into the winning record, filling only the gaps.
     * The winner's uuid, state, scores and source are authoritative.
     *
     * @param {object} winner - The record to keep (ESPN)
     * @param {object} duplicate - The record being absorbed (FotbollPlay)
     * @returns {object}
     */
    mergeDuplicateGame(winner, duplicate) {
        const mergeTeam = (winnerTeam, duplicateTeam) => {
            if (!winnerTeam) {
                return duplicateTeam || null;
            }
            if (!duplicateTeam) {
                return winnerTeam;
            }
            return {
                ...winnerTeam,
                icon: winnerTeam.icon || duplicateTeam.icon || null
            };
        };

        return {
            ...winner,
            homeTeamInfo: mergeTeam(winner.homeTeamInfo, duplicate.homeTeamInfo),
            awayTeamInfo: mergeTeam(winner.awayTeamInfo, duplicate.awayTeamInfo),
            venueInfo: (winner.venueInfo?.name ? winner.venueInfo : (duplicate.venueInfo || winner.venueInfo)),
            statusText: winner.statusText || duplicate.statusText || null
        };
    }

    mergeGamesById(...gameLists) {
        const merged = new Map();
        gameLists.flat().forEach(game => {
            if (!game?.uuid) return;
            merged.set(game.uuid, game);
        });
        return Array.from(merged.values());
    }

    async fetchAllGames() {
        const year = this.getSeasonYear();
        const now = new Date();
        const events = await this.fetchSeasonEventsSafe(year);
        let games = this.normalizeEvents(events);

        // Supplement with FotbollPlay's 100-game window (covers ~40 match days,
        // newest-first). The ESPN scoreboard only returns one day; FotbollPlay
        // fills in the surrounding match days for video lookup and schedule display.
        //
        // Only for leagues FotbollPlay actually covers. Subclasses for other
        // competitions (Europa/Conference qualifying) set supportsFotbollPlay
        // false; without that guard they merged 100 Allsvenskan fixtures into
        // their own schedules.
        if (this.supportsFotbollPlay) {
            try {
                const seasonStart = new Date(`${year}-01-01T00:00:00Z`);
                const seasonEnd = new Date(`${year}-12-31T23:59:59Z`);
                const fpGames = await this.fetchFotbollPlayGamesInWindow(
                    seasonStart.toISOString().slice(0, 10),
                    seasonEnd.toISOString().slice(0, 10)
                );
                const fpNormalized = fpGames.map(g => this.normalizeFotbollPlayGame(g)).filter(Boolean);
                games = this.mergeGamesById(games, fpNormalized);
            } catch (error) {
                console.warn(`[${this.name}] FotbollPlay window fetch failed:`, error.message);
            }
        }

        const hasFutureGames = games.some(game => new Date(game.startDateTime) >= now);
        const hasPastGames = games.some(game => new Date(game.startDateTime) < now);

        if (this.supportsFotbollPlay && !hasFutureGames) {
            const nextYear = year + 1;
            // Next season's spelordning is published in December, before exact
            // kickoff times are set in January. ESPN already carries those
            // fixtures (provisional times on each round's main date), while
            // FotbollPlay's newest-first window still ends at the finished
            // season — so without this the app showed no upcoming Allsvenskan
            // matches at all between seasons.
            const nextEvents = await this.fetchSeasonEventsSafe(nextYear);
            games = this.mergeGamesById(games, this.normalizeEvents(nextEvents));
            const nextFpGames = await this.fetchFotbollPlayGamesInWindow(
                `${nextYear}-01-01`, `${nextYear}-12-31`
            ).catch(() => []);
            games = this.mergeGamesById(games, nextFpGames.map(g => this.normalizeFotbollPlayGame(g)).filter(Boolean));
        }

        if (this.supportsFotbollPlay && !hasPastGames) {
            const previousYear = year - 1;
            const prevFpGames = await this.fetchFotbollPlayGamesInWindow(
                `${previousYear}-01-01`, `${previousYear}-12-31`
            ).catch(() => []);
            games = this.mergeGamesById(games, prevFpGames.map(g => this.normalizeFotbollPlayGame(g)).filter(Boolean));
        }

        const mergedGames = this.dedupeGamesAcrossSources(this.mergeGamesById(games));

        return mergedGames.sort((a, b) => new Date(b.startDateTime) - new Date(a.startDateTime));
    }

    async fetchActiveGames() {
        const games = await this.fetchAllGames();
        return this.filterActiveGames(games);
    }

    /**
     * Pure filter: given a full games list, return active/recent games.
     * Separated so a shared cached games list (modules/games-cache.js) can be
     * filtered without re-fetching the season.
     */
    filterActiveGames(games, now = new Date()) {
        if (!Array.isArray(games)) {
            return [];
        }

        return games.filter(game => {
            const startTime = new Date(game.startDateTime);
            if (Number.isNaN(startTime.getTime())) {
                return false;
            }

            const hoursSinceStart = (now - startTime) / (1000 * 60 * 60);

            if (game.state === 'post-game') {
                return hoursSinceStart >= -1 && hoursSinceStart <= this.maxHoursSinceGame;
            }
            if (game.state === 'live') {
                return true;
            }
            if (game.state === 'pre-game' && hoursSinceStart >= 0) {
                return hoursSinceStart <= 6;
            }

            return false;
        });
    }

    async fetchGameVideos(gameId) {
        // Clips come from FotbollPlay, which is Allsvenskan-only — a subclass for
        // another competition has no clip source and must not run a Swedish-league
        // lookup that can only mismatch.
        if (!this.supportsFotbollPlay) {
            return [];
        }

        try {
            const details = await this.fetchGameDetails(gameId);
            const matchInfo = details?.info;
            if (!matchInfo) {
                return [];
            }

            const matchedGame = await this.findFotbollPlayGame(matchInfo);
            if (!matchedGame?.id) {
                return [];
            }

            const url = new URL(`${this.fotbollPlayApiBaseUrl}/playlist`);
            url.searchParams.set('game_id', String(matchedGame.id));
            url.searchParams.set('count', String(this.maxFotbollPlayPlaylists));
            url.searchParams.set('holdback', 'public');

            const response = await fetch(url.toString(), { headers: this.headers });
            if (!response.ok) {
                console.warn(`[${this.name}] FotbollPlay playlist fetch failed for ${gameId}: ${response.status}`);
                return [];
            }

            const data = await response.json();
            const playlists = Array.isArray(data?.playlists) ? data.playlists : [];
            const uniqueClips = new Map();

            for (const playlist of playlists) {
                const clip = this.normalizeFotbollPlayPlaylist(playlist, matchedGame.id);
                if (!clip || !clip.isAvailablePublicly) {
                    continue;
                }
                uniqueClips.set(clip.id, clip);
            }

            const clips = Array.from(uniqueClips.values());
            clips.sort((a, b) => {
                const aHighlight = this.isHighlight(a);
                const bHighlight = this.isHighlight(b);
                if (aHighlight && !bHighlight) {
                    return -1;
                }
                if (!aHighlight && bHighlight) {
                    return 1;
                }
                const aTime = new Date(a.date || 0).getTime();
                const bTime = new Date(b.date || 0).getTime();
                return bTime - aTime;
            });

            return clips;
        } catch (error) {
            console.warn(`[${this.name}] Failed to fetch clips for game ${gameId}:`, error.message);
            return [];
        }
    }

    /**
     * The ESPN league slug this provider is configured for, parsed out of
     * summaryBaseUrl ('.../soccer/swe.1/summary' -> 'swe.1'). Reading it from the
     * URL rather than a separate field means subclasses that already override
     * summaryBaseUrl get the right slug with no extra wiring.
     * @returns {string|null}
     */
    get espnLeagueSlug() {
        const match = /\/sports\/soccer\/([^/]+)\//.exec(this.summaryBaseUrl || '');
        return match ? match[1] : null;
    }

    /**
     * Does this summary payload actually belong to our league? Guards against
     * ESPN answering an out-of-league event id with 200 and a wrong fixture.
     * Unknown/missing slugs are allowed through so a payload-shape change
     * degrades to today's behaviour instead of blanking every match.
     * @param {object} data - Raw ESPN summary response
     * @returns {boolean}
     */
    isExpectedEspnLeague(data) {
        const expected = this.espnLeagueSlug;
        if (!expected) {
            return true;
        }
        const actual = data?.header?.league?.slug;
        if (!actual) {
            return true;
        }
        return String(actual).toLowerCase() === expected.toLowerCase();
    }

    async fetchGameDetails(gameId) {
        const url = `${this.summaryBaseUrl}?event=${gameId}`;
        const response = await fetch(url, { headers: this.headers });

        if (!response.ok) {
            if (response.status === 404) {
                return null;
            }
            throw new Error(`[${this.name}] Summary fetch failed (${response.status})`);
        }

        const data = await response.json();

        // ESPN's summary endpoint does not 404 on an unknown event id — it happily
        // answers a low-numbered id with a completely unrelated fixture (event=5135
        // returns a 2000 Serie A Brescia-Napoli). FotbollPlay ids ARE low-numbered,
        // so a FotbollPlay-sourced game used to open some other league's match.
        // The echoed id is no help (it is reflected verbatim); the league slug is.
        if (!this.isExpectedEspnLeague(data)) {
            return null;
        }

        const competition = data?.header?.competitions?.[0] || {};
        const status = competition.status || null;
        const state = this.normalizeState(status);
        const competitors = competition.competitors || [];
        const homeCompetitor = competitors.find(c => c.homeAway === 'home') || competitors[0] || null;
        const awayCompetitor = competitors.find(c => c.homeAway === 'away') || competitors[1] || null;
        const startDateTime = competition.date || data?.header?.competitions?.[0]?.date || null;
        const venueName = data?.gameInfo?.venue?.fullName
            || data?.gameInfo?.venue?.shortName
            || competition.venue?.fullName
            || competition.venue?.shortName
            || null;

        const info = {
            uuid: String(gameId),
            startDateTime,
            state,
            homeTeamInfo: this.normalizeTeam(homeCompetitor, state),
            awayTeamInfo: this.normalizeTeam(awayCompetitor, state),
            venueInfo: {
                name: venueName
            },
            statusText: status?.type?.detail || status?.type?.shortDetail || null,
            sport: this.sportSlug,
            source: 'espn'
        };

        // Extract team statistics from boxscore
        const teamStats = this.extractTeamStats(data?.boxscore, homeCompetitor, awayCompetitor);

        // Extract events from keyEvents and plays
        const events = this.extractEvents(data, homeCompetitor, awayCompetitor);

        // Extract lineups/rosters if available
        const rosters = this.extractRosters(data?.rosters);

        // Extract match commentary/plays
        const commentary = this.extractCommentary(data?.plays);

        return {
            info,
            venue: data?.gameInfo?.venue || null,
            teamStats,
            events,
            rosters,
            commentary,
            format: data?.format || null
        };
    }

    extractTeamStats(boxscore, homeCompetitor, awayCompetitor) {
        if (!boxscore?.teams || !Array.isArray(boxscore.teams)) {
            return null;
        }

        const homeTeam = boxscore.teams.find(t => t.homeAway === 'home') || boxscore.teams[0];
        const awayTeam = boxscore.teams.find(t => t.homeAway === 'away') || boxscore.teams[1];

        const extractStats = (team) => {
            if (!team?.statistics || !Array.isArray(team.statistics)) {
                return {};
            }

            const stats = {};
            for (const stat of team.statistics) {
                if (stat.name && stat.displayValue !== undefined) {
                    stats[stat.name] = stat.displayValue;
                }
            }
            return stats;
        };

        return {
            homeTeam: {
                name: homeTeam?.team?.displayName || homeCompetitor?.team?.displayName || 'Home',
                code: homeTeam?.team?.abbreviation || homeCompetitor?.team?.abbreviation || null,
                statistics: extractStats(homeTeam)
            },
            awayTeam: {
                name: awayTeam?.team?.displayName || awayCompetitor?.team?.displayName || 'Away',
                code: awayTeam?.team?.abbreviation || awayCompetitor?.team?.abbreviation || null,
                statistics: extractStats(awayTeam)
            }
        };
    }

    extractEvents(data, homeCompetitor, awayCompetitor) {
        const keyEvents = data?.keyEvents || [];
        const plays = data?.plays || [];

        const goals = [];
        const cards = [];
        const substitutions = [];
        const all = [];

        // Helper to determine team info from event
        const getTeamInfo = (event) => {
            const teamId = event?.team?.id;
            if (!teamId) {
                return null;
            }

            const isHome = String(teamId) === String(homeCompetitor?.team?.id || homeCompetitor?.id);
            const isAway = String(teamId) === String(awayCompetitor?.team?.id || awayCompetitor?.id);

            if (isHome) {
                return {
                    teamCode: homeCompetitor?.team?.abbreviation || 'HOME',
                    teamName: homeCompetitor?.team?.displayName || 'Home',
                    isHome: true
                };
            }
            if (isAway) {
                return {
                    teamCode: awayCompetitor?.team?.abbreviation || 'AWAY',
                    teamName: awayCompetitor?.team?.displayName || 'Away',
                    isHome: false
                };
            }
            return null;
        };

        // Process key events
        for (const event of keyEvents) {
            const type = event?.type?.text?.toLowerCase() || event?.type?.id || '';
            const teamInfo = getTeamInfo(event);

            const periodNumber = event?.period?.number ?? (typeof event?.period === 'number' ? event.period : 1);
            const periodDisplay = event?.period?.displayValue || (periodNumber === 1 ? '1st half' : '2nd half');

            const baseEvent = {
                id: event?.id || null,
                clock: event?.clock?.displayValue || event?.clock || null,
                period: periodNumber,
                periodDisplay,
                text: event?.text || event?.shortText || null,
                teamCode: teamInfo?.teamCode || null,
                teamName: teamInfo?.teamName || null,
                isHome: teamInfo?.isHome ?? null
            };

            // Categorize by event type
            if (type.includes('goal') || type === 'goal scored' || event?.scoringPlay) {
                const goal = {
                    ...baseEvent,
                    type: 'goal',
                    scorer: this.extractPlayerFromEvent(event),
                    assist: this.extractAssistFromEvent(event),
                    goalType: event?.type?.text || 'Goal',
                    score: {
                        home: event?.homeScore ?? null,
                        away: event?.awayScore ?? null
                    }
                };
                goals.push(goal);
                all.push(goal);
            } else if (type.includes('yellow') || type.includes('red') || type.includes('card')) {
                const card = {
                    ...baseEvent,
                    type: 'card',
                    cardType: type.includes('red') ? 'red' : 'yellow',
                    player: this.extractPlayerFromEvent(event),
                    reason: event?.type?.text || null
                };
                cards.push(card);
                all.push(card);
            } else if (type.includes('substitution') || type.includes('sub')) {
                const sub = {
                    ...baseEvent,
                    type: 'substitution',
                    playerIn: this.extractPlayerIn(event),
                    playerOut: this.extractPlayerOut(event)
                };
                substitutions.push(sub);
                all.push(sub);
            } else {
                all.push({
                    ...baseEvent,
                    type: type || 'other'
                });
            }
        }

        // Also check plays array for additional goal/card data if keyEvents is sparse
        if (goals.length === 0 && plays.length > 0) {
            for (const play of plays) {
                if (play?.scoringPlay || play?.type?.text?.toLowerCase().includes('goal')) {
                    const teamInfo = getTeamInfo(play);
                    const playPeriodNumber = play?.period?.number ?? (typeof play?.period === 'number' ? play.period : 1);
                    const playPeriodDisplay = play?.period?.displayValue || (playPeriodNumber === 1 ? '1st half' : '2nd half');
                    const goal = {
                        id: play?.id || null,
                        type: 'goal',
                        clock: play?.clock?.displayValue || play?.clock || null,
                        period: playPeriodNumber,
                        periodDisplay: playPeriodDisplay,
                        text: play?.text || play?.shortText || null,
                        teamCode: teamInfo?.teamCode || null,
                        teamName: teamInfo?.teamName || null,
                        isHome: teamInfo?.isHome ?? null,
                        scorer: this.extractPlayerFromEvent(play),
                        assist: this.extractAssistFromEvent(play),
                        goalType: play?.type?.text || 'Goal',
                        score: {
                            home: play?.homeScore ?? null,
                            away: play?.awayScore ?? null
                        }
                    };
                    goals.push(goal);
                }
            }
        }

        // Sort events by time
        const sortByTime = (a, b) => {
            const periodDiff = (a.period || 0) - (b.period || 0);
            if (periodDiff !== 0) {
                return periodDiff;
            }
            // Parse clock strings like "45'+2" or "23:15"
            const parseTime = (clock) => {
                if (!clock) {
                    return 0;
                }
                const match = String(clock).match(/(\d+)/);
                return match ? parseInt(match[1], 10) : 0;
            };
            return parseTime(a.clock) - parseTime(b.clock);
        };

        goals.sort(sortByTime);
        cards.sort(sortByTime);
        substitutions.sort(sortByTime);
        all.sort(sortByTime);

        return {
            goals,
            cards,
            substitutions,
            all
        };
    }

    extractPlayerFromEvent(event) {
        // ESPN events can have participants array or direct player references
        const participants = event?.participants || [];
        const scorer = participants.find(p =>
            p?.type?.text?.toLowerCase().includes('goal') ||
            p?.type?.id === 'scorer' ||
            p?.type === 'scorer'
        ) || participants[0];

        if (scorer?.athlete) {
            return {
                id: scorer.athlete.id || null,
                name: scorer.athlete.displayName || scorer.athlete.shortName || null,
                firstName: scorer.athlete.firstName || null,
                lastName: scorer.athlete.lastName || null,
                jersey: scorer.athlete.jersey || null,
                position: scorer.athlete.position?.abbreviation || null
            };
        }

        // Fallback: try to extract from text
        if (event?.text) {
            const text = event.text;
            // Common patterns: "Goal! Player Name scores"
            const match = text.match(/Goal[!.]?\s*(.+?)\s*(?:scores|mål)/i);
            if (match) {
                return { name: match[1].trim() };
            }
        }

        return null;
    }

    extractAssistFromEvent(event) {
        const participants = event?.participants || [];
        const assist = participants.find(p =>
            p?.type?.text?.toLowerCase().includes('assist') ||
            p?.type?.id === 'assist' ||
            p?.type === 'assist'
        );

        if (assist?.athlete) {
            return {
                id: assist.athlete.id || null,
                name: assist.athlete.displayName || assist.athlete.shortName || null,
                firstName: assist.athlete.firstName || null,
                lastName: assist.athlete.lastName || null,
                jersey: assist.athlete.jersey || null
            };
        }

        return null;
    }

    extractPlayerIn(event) {
        const participants = event?.participants || [];
        
        // Try to find player in by type
        const playerIn = participants.find(p => {
            const typeText = (p?.type?.text || p?.type || '').toString().toLowerCase();
            const typeId = (p?.type?.id || '').toString().toLowerCase();
            return typeText.includes('in') || 
                   typeText.includes('on') ||
                   typeId === 'substitutionin' ||
                   typeId === 'sub_in' ||
                   typeId === 'playerin';
        });

        if (playerIn?.athlete) {
            return {
                id: playerIn.athlete.id || null,
                name: playerIn.athlete.displayName || playerIn.athlete.shortName || playerIn.athlete.name || null,
                jersey: playerIn.athlete.jersey || null
            };
        }

        // If only 2 participants and no clear type, assume first is player in
        if (participants.length === 2 && participants[0]?.athlete) {
            return {
                id: participants[0].athlete.id || null,
                name: participants[0].athlete.displayName || participants[0].athlete.shortName || participants[0].athlete.name || null,
                jersey: participants[0].athlete.jersey || null
            };
        }

        // Try to parse from text if available
        const parsed = this.parseSubstitutionText(event?.text);
        if (parsed.playerIn) {
            return { name: parsed.playerIn };
        }

        return null;
    }

    extractPlayerOut(event) {
        const participants = event?.participants || [];
        
        // Try to find player out by type
        const playerOut = participants.find(p => {
            const typeText = (p?.type?.text || p?.type || '').toString().toLowerCase();
            const typeId = (p?.type?.id || '').toString().toLowerCase();
            return typeText.includes('out') || 
                   typeText.includes('off') ||
                   typeId === 'substitutionout' ||
                   typeId === 'sub_out' ||
                   typeId === 'playerout';
        });

        if (playerOut?.athlete) {
            return {
                id: playerOut.athlete.id || null,
                name: playerOut.athlete.displayName || playerOut.athlete.shortName || playerOut.athlete.name || null,
                jersey: playerOut.athlete.jersey || null
            };
        }

        // If only 2 participants and no clear type, assume second is player out
        if (participants.length === 2 && participants[1]?.athlete) {
            return {
                id: participants[1].athlete.id || null,
                name: participants[1].athlete.displayName || participants[1].athlete.shortName || participants[1].athlete.name || null,
                jersey: participants[1].athlete.jersey || null
            };
        }

        // Try to parse from text if available
        const parsed = this.parseSubstitutionText(event?.text);
        if (parsed.playerOut) {
            return { name: parsed.playerOut };
        }

        return null;
    }

    parseSubstitutionText(text) {
        if (!text) {
            return { playerIn: null, playerOut: null };
        }

        // Common patterns for substitution text
        // "Player Out is replaced by Player In"
        const replacedByMatch = text.match(/(.+?)\s+(?:is replaced by|replaced by|ersätts av)\s+(.+)/i);
        if (replacedByMatch) {
            return {
                playerOut: replacedByMatch[1].trim(),
                playerIn: replacedByMatch[2].trim()
            };
        }

        // "Player In replaces Player Out"
        const replacesMatch = text.match(/(.+?)\s+(?:replaces|ersätter|comes on for)\s+(.+)/i);
        if (replacesMatch) {
            return {
                playerIn: replacesMatch[1].trim(),
                playerOut: replacesMatch[2].trim()
            };
        }

        // "Substitution: Player Out off, Player In on"
        const offOnMatch = text.match(/(.+?)\s+(?:off|ut)[,.]?\s+(.+?)\s+(?:on|in)/i);
        if (offOnMatch) {
            return {
                playerOut: offOnMatch[1].trim(),
                playerIn: offOnMatch[2].trim()
            };
        }

        // "Player In for Player Out"
        const forMatch = text.match(/(.+?)\s+(?:for|för)\s+(.+)/i);
        if (forMatch) {
            return {
                playerIn: forMatch[1].trim(),
                playerOut: forMatch[2].trim()
            };
        }

        return { playerIn: null, playerOut: null };
    }

    extractRosters(rostersData) {
        if (!Array.isArray(rostersData)) {
            return null;
        }

        const rosters = [];
        for (const roster of rostersData) {
            const team = roster?.team || {};
            const athletes = roster?.roster || [];

            rosters.push({
                teamId: team.id || null,
                teamName: team.displayName || team.name || null,
                teamCode: team.abbreviation || null,
                homeAway: roster.homeAway || null,
                players: athletes.map(a => ({
                    id: a.athlete?.id || a.id || null,
                    name: a.athlete?.displayName || a.displayName || null,
                    firstName: a.athlete?.firstName || null,
                    lastName: a.athlete?.lastName || null,
                    jersey: a.athlete?.jersey || a.jersey || null,
                    position: a.position?.abbreviation || a.athlete?.position?.abbreviation || null,
                    starter: a.starter ?? false
                }))
            });
        }

        return rosters.length > 0 ? rosters : null;
    }

    extractCommentary(playsData) {
        if (!Array.isArray(playsData) || playsData.length === 0) {
            return null;
        }

        // Return recent plays/commentary as a simplified timeline
        return playsData.slice(0, 50).map(play => ({
            id: play.id || null,
            clock: play.clock?.displayValue || play.clock || null,
            period: play.period?.number || play.period || 1,
            text: play.text || play.shortText || null,
            type: play.type?.text || play.type || null,
            scoringPlay: play.scoringPlay || false,
            homeScore: play.homeScore ?? null,
            awayScore: play.awayScore ?? null
        }));
    }

    getStatValue(stats, statName) {
        const stat = stats?.find(item => item.name === statName);
        if (!stat) {
            return null;
        }
        if (stat.value === undefined || stat.value === null || stat.value === '') {
            return null;
        }
        const parsed = Number(stat.value);
        return Number.isNaN(parsed) ? stat.value : parsed;
    }

    normalizeSeasonOptions(seasons, fallbackSeason) {
        const normalized = (Array.isArray(seasons) ? seasons : [])
            .map(season => season?.year ?? season?.season ?? season?.value ?? season)
            .map(value => (value === null || value === undefined ? null : String(value)))
            .filter(Boolean);

        if (fallbackSeason && !normalized.includes(String(fallbackSeason))) {
            normalized.unshift(String(fallbackSeason));
        }

        const unique = Array.from(new Set(normalized));
        return unique.sort((a, b) => {
            const numA = Number(a);
            const numB = Number(b);
            if (!Number.isNaN(numA) && !Number.isNaN(numB)) {
                return numB - numA;
            }
            return b.localeCompare(a);
        });
    }

    async fetchStandingsData(url) {
        const response = await fetch(url, { headers: this.headers });

        if (!response.ok) {
            throw new Error(`[${this.name}] Standings fetch failed (${response.status})`);
        }

        return response.json();
    }

    async fetchStandings(options = {}) {
        const season = options.season ? String(options.season).trim() : null;
        const url = season ? `${this.standingsUrl}?season=${encodeURIComponent(season)}` : this.standingsUrl;
        let data;

        try {
            data = await this.fetchStandingsData(url);
        } catch (error) {
            if (!season) {
                throw error;
            }
            console.warn(`[${this.name}] Season ${season} standings failed, falling back:`, error.message);
            data = await this.fetchStandingsData(this.standingsUrl);
        }

        const group = data?.children?.[0] || {};
        const entries = group?.standings?.entries || [];
        const resolvedSeason = data?.seasons?.[0]?.year
            || data?.season?.year
            || season
            || this.getSeasonYear();
        const availableSeasons = this.normalizeSeasonOptions(data?.seasons, resolvedSeason);

        const standings = entries.map(entry => {
            const team = entry.team || {};
            const stats = entry.stats || [];
            const goalsFor = this.getStatValue(stats, 'pointsFor');
            const goalsAgainst = this.getStatValue(stats, 'pointsAgainst');

            return {
                position: this.getStatValue(stats, 'rank'),
                teamCode: team.abbreviation || team.shortDisplayName || team.displayName || null,
                teamName: team.displayName || team.name || team.abbreviation || null,
                teamShortName: team.shortDisplayName || team.abbreviation || null,
                teamUuid: team.id || null,
                teamIcon: team.logos?.[0]?.href || null,
                gamesPlayed: this.getStatValue(stats, 'gamesPlayed'),
                wins: this.getStatValue(stats, 'wins'),
                draws: this.getStatValue(stats, 'ties'),
                losses: this.getStatValue(stats, 'losses'),
                points: this.getStatValue(stats, 'points'),
                goalsFor,
                goalsAgainst,
                goalDiff: this.getStatValue(stats, 'pointDifferential'),
                note: entry.note?.description || null
            };
        });

        return {
            season: String(resolvedSeason),
            league: group?.name || 'Allsvenskan',
            lastUpdated: new Date().toISOString(),
            standings,
            source: 'espn',
            availableSeasons
        };
    }

    isHighlight(video) {
        const tags = Array.isArray(video?.tags) ? video.tags : [];
        return tags.includes('custom.highlights')
            || tags.includes('action.highlights')
            || tags.includes('highlights');
    }

    /**
     * Is this FotbollPlay clip a single-goal clip (not the full-match highlights reel)?
     * FotbollPlay tags per-event clips with an `action.<action>` tag; goal clips carry
     * `action.goal`. Used by the notifier to push goal clips for football.
     * @param {Object} video - Normalized clip object
     * @returns {boolean}
     */
    isGoalClip(video) {
        const tags = Array.isArray(video?.tags) ? video.tags : [];
        return tags.includes('action.goal');
    }

    getGameDisplayInfo(game) {
        return {
            homeTeam: teamIdentity.getTeamName(game.homeTeamInfo, { fallback: 'Unknown' }),
            awayTeam: teamIdentity.getTeamName(game.awayTeamInfo, { fallback: 'Unknown' }),
            homeTeamCode: game.homeTeamInfo?.code,
            awayTeamCode: game.awayTeamInfo?.code,
            venue: game.venueInfo?.name || 'arena',
            gameId: game.uuid,
            state: game.state,
            startTime: game.startDateTime
        };
    }

    getVideoUrl(video) {
        return video?.renderedMedia?.videourl || video?.frontendUrl || video?.videoUrl || '';
    }

    getVideoThumbnail(video) {
        return video?.renderedMedia?.url || video?.thumbnail || null;
    }
}

module.exports = AllsvenskanProvider;
