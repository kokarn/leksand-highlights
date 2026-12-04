/**
 * Live biathlon timing from IBU's own live backend.
 *
 * The IBU datacenter REST API (biathlonresults.com/modules/sportapi) only publishes
 * ranks and times once a race is over. The IBU live site gets its real-time data from
 * a separate object-server: https://live.biathlonresults.com/liveworkera/ (with
 * `liveworkerb` as a mirror). No API key is needed.
 *
 *   GET {base}/api/SessionRest/GetStatus            -> list of live sessions
 *   GET {base}/api/SessionRest/Connect/{sessionId}  -> full object log of one session
 *
 * The session is a replayable operation log: `O` is an array of operations.
 *   O=7  string table:     X "$:12" -> V "Siwidata.Sessions.Starter, ..." (ids and type names)
 *   O=1  create object:    I id, N type-name
 *   O=2  set property:     I id, X property, V value
 *   O=4  collection item:  T=17 dictionary entry, V is JSON {KV: key, VV: value id};
 *                          T=1 list item, V is the item id
 * Any string starting with "$:" is a reference into the string table.
 *
 * The format is undocumented, so every accessor here is defensive and the provider
 * falls back to the REST API whenever parsing yields nothing usable.
 */

const LIVE_BASES = [
    'https://live.biathlonresults.com/liveworkera',
    'https://live.biathlonresults.com/liveworkerb'
];
const CACHE_TTL_MS = 5000;
const REQUEST_TIMEOUT_MS = 15000;

const sessionCache = new Map();

function isReference(value) {
    return typeof value === 'string' && value.startsWith('$:');
}

/**
 * Replay the operation log into plain lookups.
 * @returns {{objects: Map<string, object>, dicts: Map<string, object>, lists: Map<string, string[]>}}
 */
function replaySession(session) {
    const operations = Array.isArray(session?.O) ? session.O : [];
    const table = new Map();
    for (const op of operations) {
        if (op.O === 7) {
            table.set(op.X, op.V);
        }
    }
    const resolve = (value) => (isReference(value) && table.has(value) ? table.get(value) : value);

    const objects = new Map();
    const dicts = new Map();
    const lists = new Map();

    for (const op of operations) {
        if (op.O === 1) {
            const typeName = String(resolve(op.N) || '');
            objects.set(resolve(op.I), { _type: typeName.split(',')[0].split('.').pop() });
        } else if (op.O === 2) {
            const target = objects.get(resolve(op.I));
            if (target) {
                target[resolve(op.X)] = resolve(op.V);
            }
        } else if (op.O === 4 && op.T === 17) {
            let entry = null;
            try {
                entry = JSON.parse(op.V);
            } catch (error) {
                entry = null;
            }
            if (entry && entry.KV !== undefined) {
                const id = resolve(op.I);
                if (!dicts.has(id)) {
                    dicts.set(id, {});
                }
                dicts.get(id)[entry.KV] = resolve(entry.VV);
            }
        } else if (op.O === 4 && op.T === 1) {
            const id = resolve(op.I);
            if (!lists.has(id)) {
                lists.set(id, []);
            }
            lists.get(id).push(resolve(op.V));
        }
    }

    return { objects, dicts, lists };
}

// Times are in microseconds.
function formatMicros(micros) {
    if (typeof micros !== 'number' || !Number.isFinite(micros) || micros < 0) {
        return null;
    }
    const totalTenths = Math.round(micros / 100000);
    const minutes = Math.floor(totalTenths / 600);
    const seconds = (totalTenths % 600) / 10;
    return `${minutes}:${seconds.toFixed(1).padStart(4, '0')}`;
}

function toRank(value) {
    const rank = parseInt(value, 10);
    return Number.isFinite(rank) ? rank : null;
}

/**
 * Convert a replayed session into rows shaped like the IBU REST `Results` rows, so the
 * app's existing result list renders them unchanged. Returns null when the session is
 * not an individual-start race we can read (relays are team based and are left to REST).
 */
function buildLiveRace(session) {
    const { objects, dicts } = replaySession(session);

    let unit = null;
    for (const object of objects.values()) {
        if (object._type === 'Unit' && object.UnitType === 'U') {
            unit = object;
            break;
        }
    }
    if (!unit || !unit.Starters || !dicts.has(unit.Starters)) {
        return null;
    }

    // Ordered passing codes (checkpoints) with their distance, e.g. P11N @ 800 m.
    const passingDefs = [];
    const unitData = dicts.get(unit.UnitData) || {};
    for (const [code, id] of Object.entries(unitData)) {
        const def = objects.get(id);
        if (def && def._type === 'UnitPassing') {
            passingDefs.push({
                code,
                order: def.DisplayOrder ?? 0,
                meters: def.MetersFromStart ?? null,
                isFinish: code === 'FINN'
            });
        }
    }
    passingDefs.sort((a, b) => a.order - b.order);
    const totalMeters = passingDefs.length > 0 ? passingDefs[passingDefs.length - 1].meters : null;

    const rows = [];
    for (const starterId of Object.values(dicts.get(unit.Starters))) {
        const starter = objects.get(starterId);
        const competitor = starter ? objects.get(starter.Competitor) : null;
        if (!starter || !competitor) {
            continue;
        }
        if (competitor.IsTeam) {
            return null;
        }

        const raceData = dicts.get(starter.RaceData) || {};

        // Latest checkpoint this athlete has actually reached.
        let last = null;
        for (const def of passingDefs) {
            const passing = objects.get(raceData[def.code]);
            if (passing && typeof passing.NetTime === 'number') {
                last = { def, passing };
            }
        }

        const rankingRow = last ? objects.get(last.passing.RankingRow) : null;
        const finished = Boolean(last && last.def.isFinish);

        // Completed shooting stages as "0+1"; a stage is done once the athlete left the range.
        const missed = [];
        for (const stage of ['S1', 'S2', 'S3', 'S4']) {
            const shooting = objects.get(raceData[stage]);
            if (shooting && shooting.DepartureTime) {
                missed.push(shooting.MissedShots ?? 0);
            }
        }
        const missedTotal = missed.reduce((sum, value) => sum + value, 0);

        const organisation = objects.get(competitor.Nationality) || objects.get(competitor.Organisation) || {};
        const timeText = last ? formatMicros(last.passing.NetTime) : null;
        const onCourse = Boolean(last) && !finished;
        const km = last && last.def.meters != null ? (last.def.meters / 1000).toFixed(1) : null;

        const rankNumber = rankingRow && rankingRow.IsRanked ? toRank(rankingRow.Rank) : null;

        rows.push({
            StartOrder: starter.StartOrder ?? null,
            ResultOrder: finished && rankNumber ? rankNumber : 10001,
            IRM: starter.IRM || null,
            IBUId: competitor.IFId || competitor.Code || null,
            IsTeam: false,
            Name: `${competitor.FamilyName || ''} ${competitor.GivenName || ''}`.trim(),
            ShortName: competitor.FamilyName || null,
            FamilyName: competitor.FamilyName || null,
            GivenName: competitor.GivenName || null,
            Nat: organisation.Code || null,
            Bib: starter.Bib || null,
            Rank: rankNumber != null ? String(rankNumber) : null,
            Shootings: missed.length > 0 ? missed.join('+') : null,
            ShootingTotal: missed.length > 0 ? String(missedTotal) : null,
            TotalTime: finished ? timeText : null,
            Result: finished ? timeText : (onCourse ? timeText : null),
            Behind: rankingRow && rankingRow.Behind ? rankingRow.Behind : null,
            // Live-only extras
            LiveState: finished ? 'finished' : (onCourse ? 'on-course' : 'not-started'),
            LiveCheckpoint: last ? last.def.code : null,
            LiveKm: km,
            LiveRankAtCheckpoint: rankNumber
        });
    }

    if (rows.length === 0) {
        return null;
    }

    const stateWeight = { finished: 0, 'on-course': 1, 'not-started': 2 };
    rows.sort((a, b) => {
        if (a.LiveState !== b.LiveState) {
            return stateWeight[a.LiveState] - stateWeight[b.LiveState];
        }
        if (a.LiveState === 'finished') {
            return (a.LiveRankAtCheckpoint ?? 9999) - (b.LiveRankAtCheckpoint ?? 9999) || (a.StartOrder ?? 0) - (b.StartOrder ?? 0);
        }
        if (a.LiveState === 'on-course') {
            // Furthest along first, then by rank at that checkpoint.
            return (parseFloat(b.LiveKm) - parseFloat(a.LiveKm)) || ((a.LiveRankAtCheckpoint ?? 9999) - (b.LiveRankAtCheckpoint ?? 9999));
        }
        return (a.StartOrder ?? 0) - (b.StartOrder ?? 0);
    });

    return {
        rows,
        finishedCount: rows.filter(row => row.LiveState === 'finished').length,
        onCourseCount: rows.filter(row => row.LiveState === 'on-course').length,
        totalCount: rows.length,
        totalMeters
    };
}

async function fetchJson(url) {
    const response = await fetch(url, {
        headers: { 'Accept': 'application/json', 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    if (!response.ok) {
        throw new Error(`IBU live fetch failed (${response.status}) ${url}`);
    }
    return response.json();
}

/**
 * Fetch the live session for an IBU race id (e.g. BT2627SWRLCP02SWSP). Session ids are
 * the lower-cased race id. Cached briefly so many app clients share one 1.6 MB download.
 * @returns {Promise<object|null>} buildLiveRace() result, or null when not live / unreadable.
 */
async function fetchLiveRace(ibuRaceId) {
    if (!ibuRaceId) {
        return null;
    }
    const sessionId = String(ibuRaceId).toLowerCase();

    const cached = sessionCache.get(sessionId);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
        return cached.promise;
    }

    const promise = (async () => {
        let lastError = null;
        for (const base of LIVE_BASES) {
            try {
                const session = await fetchJson(`${base}/api/SessionRest/Connect/${sessionId}`);
                return buildLiveRace(session);
            } catch (error) {
                lastError = error;
            }
        }
        console.error(`[Biathlon] Live timing unavailable for ${sessionId}: ${lastError?.message}`);
        return null;
    })();

    sessionCache.set(sessionId, { at: Date.now(), promise });
    return promise;
}

module.exports = {
    replaySession,
    buildLiveRace,
    fetchLiveRace,
    formatMicros
};
