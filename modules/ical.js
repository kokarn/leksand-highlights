const { getTeamName, getTeamCode } = require('./team-identity');

const CRLF = '\r\n';
const DEFAULT_DURATION_MINUTES = {
    hockey: 150,
    football: 120,
    biathlon: 75
};

function escapeText(value) {
    return String(value === null || value === undefined ? '' : value)
        .replace(/\\/g, '\\\\')
        .replace(/;/g, '\\;')
        .replace(/,/g, '\\,')
        .replace(/\r?\n/g, '\\n');
}

// RFC 5545 section 3.1: lines are folded at 75 octets, continuation starts with a space.
function foldLine(line) {
    if (Buffer.byteLength(line, 'utf8') <= 75) {
        return line;
    }
    const parts = [];
    let current = '';
    let currentBytes = 0;
    let limit = 75;
    for (const char of line) {
        const bytes = Buffer.byteLength(char, 'utf8');
        if (currentBytes + bytes > limit) {
            parts.push(current);
            current = '';
            currentBytes = 0;
            limit = 74;
        }
        current += char;
        currentBytes += bytes;
    }
    parts.push(current);
    return parts.join(CRLF + ' ');
}

function formatUtc(date) {
    return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

function parseStart(item) {
    const value = item.rawStartDateTime || item.startDateTime;
    if (!value) {
        return null;
    }
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
}

function sportFamily(sport) {
    if (sport === 'biathlon') {
        return 'biathlon';
    }
    if (sport === 'shl' || sport === 'hockeyallsvenskan') {
        return 'hockey';
    }
    return 'football';
}

function gameToEvent(game, sport) {
    const start = parseStart(game);
    if (!start || !game.homeTeamInfo || !game.awayTeamInfo) {
        return null;
    }
    const home = getTeamName(game.homeTeamInfo, { fallback: 'Home' });
    const away = getTeamName(game.awayTeamInfo, { fallback: 'Away' });
    const homeScore = game.homeTeamInfo.score;
    const awayScore = game.awayTeamInfo.score;
    const hasScore = game.state === 'post-game'
        && Number.isFinite(Number(homeScore)) && Number.isFinite(Number(awayScore))
        && homeScore !== null && awayScore !== null;
    const summary = hasScore
        ? `${home} ${homeScore}\u2013${awayScore} ${away}`
        : `${home} \u2013 ${away}`;
    const description = [
        game.seriesInfo && game.seriesInfo.displayName,
        game.roundLabel,
        game.statusText && game.state !== 'pre-game' ? game.statusText : null
    ].filter(Boolean).join(' \u00b7 ');
    return {
        uid: `${sport}-${game.uuid}@sports-api.kokarn.com`,
        start,
        durationMinutes: DEFAULT_DURATION_MINUTES[sportFamily(sport)],
        summary,
        description,
        location: game.venueInfo && game.venueInfo.name,
        teamCodes: [getTeamCode(game.homeTeamInfo), getTeamCode(game.awayTeamInfo)],
        teamNames: [
            game.homeTeamInfo.names && game.homeTeamInfo.names.short,
            game.homeTeamInfo.names && game.homeTeamInfo.names.long,
            game.awayTeamInfo.names && game.awayTeamInfo.names.short,
            game.awayTeamInfo.names && game.awayTeamInfo.names.long
        ],
        cancelled: false
    };
}

function raceToEvent(race) {
    const start = parseStart(race);
    if (!start) {
        return null;
    }
    const summary = [race.genderDisplay, race.discipline, race.location]
        .filter(Boolean).join(' ');
    return {
        uid: `biathlon-${race.uuid || race.ibuRaceId}@sports-api.kokarn.com`,
        start,
        durationMinutes: DEFAULT_DURATION_MINUTES.biathlon,
        summary: `Biathlon: ${summary}`,
        description: race.eventName || '',
        location: [race.location, race.countryName].filter(Boolean).join(', '),
        teamCodes: [],
        teamNames: [],
        cancelled: /cancel/i.test(race.statusText || '')
    };
}

function matchesTeam(event, query) {
    const wanted = String(query || '').trim().toLowerCase();
    if (!wanted) {
        return true;
    }
    return [...event.teamCodes, ...event.teamNames]
        .some(value => value && String(value).toLowerCase() === wanted);
}

function buildCalendar(events, { name = 'GamePulse', now = new Date() } = {}) {
    const stamp = formatUtc(now);
    const lines = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//GamePulse//Sports Calendar//EN',
        'CALSCALE:GREGORIAN',
        'METHOD:PUBLISH',
        `X-WR-CALNAME:${escapeText(name)}`,
        'REFRESH-INTERVAL;VALUE=DURATION:PT1H',
        'X-PUBLISHED-TTL:PT1H'
    ];
    for (const event of events) {
        const end = new Date(event.start.getTime() + event.durationMinutes * 60000);
        lines.push('BEGIN:VEVENT');
        lines.push(`UID:${event.uid}`);
        lines.push(`DTSTAMP:${stamp}`);
        lines.push(`DTSTART:${formatUtc(event.start)}`);
        lines.push(`DTEND:${formatUtc(end)}`);
        lines.push(`SUMMARY:${escapeText(event.summary)}`);
        if (event.description) {
            lines.push(`DESCRIPTION:${escapeText(event.description)}`);
        }
        if (event.location) {
            lines.push(`LOCATION:${escapeText(event.location)}`);
        }
        lines.push(`STATUS:${event.cancelled ? 'CANCELLED' : 'CONFIRMED'}`);
        lines.push('END:VEVENT');
    }
    lines.push('END:VCALENDAR');
    return lines.map(foldLine).join(CRLF) + CRLF;
}

module.exports = {
    escapeText,
    foldLine,
    formatUtc,
    gameToEvent,
    raceToEvent,
    matchesTeam,
    buildCalendar
};
