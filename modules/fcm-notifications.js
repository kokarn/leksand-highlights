const admin = require('firebase-admin');
const fs = require('fs');
const path = require('path');
const { formatSwedishTimestamp } = require('./utils');

/**
 * Sanitize a string for use as an FCM topic name.
 * FCM topics can only contain alphanumeric characters, underscores, and hyphens.
 * @param {string} str - The string to sanitize
 * @returns {string} Sanitized topic-safe string
 */
function sanitizeTopicName(str) {
    if (!str) {
        return 'unknown';
    }
    // Normalize Swedish characters to ASCII equivalents
    const normalized = str
        .toLowerCase()
        .replace(/ä/g, 'a')
        .replace(/å/g, 'a')
        .replace(/ö/g, 'o')
        .replace(/é/g, 'e')
        .replace(/ü/g, 'u');
    // Remove any remaining non-alphanumeric characters (except underscore and hyphen)
    return normalized.replace(/[^a-z0-9_-]/g, '');
}

/**
 * The two per-match topics behind the match header's notification bell (#53).
 *
 *  - `game_{sport}_{id}` opts a device IN to a match neither of whose teams it
 *    follows.
 *  - `mute_{sport}_{id}` opts a device OUT of a match it would otherwise get via
 *    a team topic — someone watching later who does not want the score spoiled.
 *
 * The sport is part of the name because ids are only unique within a feed: the
 * football feeds use small integers. Must stay in sync with gameTopic() in the
 * app's utils/gameNotifications.js; test/game-notifications.test.js checks both.
 * @param {'game'|'mute'} kind
 * @param {string} sport - league slug, e.g. 'shl', 'allsvenskan'
 * @param {string|number} gameId
 * @returns {string|null} null when there is no id to build a topic from
 */
function buildGameTopic(kind, sport, gameId) {
    const id = sanitizeTopicName(String(gameId ?? ''));
    if (!id || id === 'unknown') {
        return null;
    }
    return `${kind}_${sanitizeTopicName(normalizeSportForDeepLink(sport))}_${id}`;
}

/**
 * The FCM condition for one alert about one match.
 *
 * Reaches a device that has the alert type on AND either follows a team in the
 * match without having muted it, or has opted in to the match itself:
 *
 *   'type' in topics && ((teamA || teamB) && !mute || game)
 *
 * One condition rather than a send per audience, so a device in both audiences
 * (it opted in, then followed a team) still gets one push, not two. Two teams
 * plus three other topics is FCM's limit of five per condition — which is why
 * the scoring team is never listed on its own: it is always one of the two.
 * @param {string} typeTopic - e.g. 'goal_notifications', 'pre_game_shl'
 * @param {string[]} teamCodes - raw team codes; deduped and sanitized here
 * @param {string} sport
 * @param {string|number} gameId
 * @returns {string|null} null when there is no team and no match to target
 */
function buildGameCondition(typeTopic, teamCodes, sport, gameId, { muting = true } = {}) {
    const teamTopics = [...new Set(
        (teamCodes || [])
            .filter(Boolean)
            .map(code => sanitizeTopicName(code))
            .filter(code => code && code !== 'unknown')
            .map(code => `team_${code}`)
    )].slice(0, 2);
    const gameTopic = buildGameTopic('game', sport, gameId);
    const muteTopic = muting ? buildGameTopic('mute', sport, gameId) : null;

    const audiences = [];
    if (teamTopics.length) {
        const teams = teamTopics.map(topic => `'${topic}' in topics`).join(' || ');
        audiences.push(muteTopic ? `((${teams}) && !('${muteTopic}' in topics))` : `(${teams})`);
    }
    if (gameTopic) {
        audiences.push(`'${gameTopic}' in topics`);
    }
    if (!audiences.length) {
        return null;
    }
    return `'${typeTopic}' in topics && (${audiences.join(' || ')})`;
}

/**
 * Normalize sport identifiers for deep links
 * @param {string} sport - Sport identifier
 * @returns {string} Normalized sport key
 */
function normalizeSportForDeepLink(sport) {
    const normalized = String(sport || '').toLowerCase();
    if (!normalized) {
        return 'shl';
    }
    if (normalized === 'football') {
        return 'allsvenskan';
    }
    return normalized;
}

/**
 * Build in-app deep link for game notifications
 * @param {string} sport - Sport identifier
 * @param {string} gameId - Game identifier
 * @param {string|null} tab - Optional tab name
 * @returns {string} Deep link URL
 */
function buildGameDeepLink(sport, gameId, tab = null, query = {}) {
    const safeSport = encodeURIComponent(normalizeSportForDeepLink(sport));
    const safeGameId = encodeURIComponent(String(gameId || ''));
    const queryParams = new URLSearchParams();
    if (tab) {
        queryParams.set('tab', String(tab));
    }
    for (const [key, value] of Object.entries(query)) {
        if (value !== null && value !== undefined && String(value) !== '') {
            queryParams.set(key, String(value));
        }
    }
    const queryString = queryParams.toString();
    return `gamepulse://game/${safeSport}/${safeGameId}${queryString ? `?${queryString}` : ''}`;
}

// ============ FIREBASE CONFIGURATION ============
// Set GOOGLE_APPLICATION_CREDENTIALS env var to path of service account JSON
// Or set FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY individually
let firebaseApp = null;

// ============ ERROR LOGGING ============
const ERROR_LOG_PATH = path.join(__dirname, '..', 'fcm_errors.json');
const MAX_ERROR_LOG_ENTRIES = 100;

let errorLog = [];

/**
 * Load error log from file
 */
function loadErrorLog() {
    try {
        if (fs.existsSync(ERROR_LOG_PATH)) {
            const data = fs.readFileSync(ERROR_LOG_PATH, 'utf8');
            errorLog = JSON.parse(data);
            if (!Array.isArray(errorLog)) {
                errorLog = [];
            }
            console.log(`[FCM] Loaded ${errorLog.length} error log entries`);
        }
    } catch (error) {
        console.error('[FCM] Error loading error log:', error.message);
        errorLog = [];
    }
}

/**
 * Save error log to file
 */
function saveErrorLog() {
    try {
        fs.writeFileSync(ERROR_LOG_PATH, JSON.stringify(errorLog, null, 2), 'utf8');
    } catch (error) {
        console.error('[FCM] Error saving error log:', error.message);
    }
}

/**
 * Log an FCM error
 * @param {string} operation - The operation that failed (e.g., 'sendToTopic', 'sendToDevice')
 * @param {string} errorMessage - The error message
 * @param {Object} context - Additional context about the error
 */
function logError(operation, errorMessage, context = {}) {
    const entry = {
        timestamp: formatSwedishTimestamp(),
        operation,
        error: errorMessage,
        context
    };

    errorLog.unshift(entry);

    // Keep only the most recent entries
    if (errorLog.length > MAX_ERROR_LOG_ENTRIES) {
        errorLog = errorLog.slice(0, MAX_ERROR_LOG_ENTRIES);
    }

    saveErrorLog();
}

/**
 * Get error log entries
 * @param {number} limit - Maximum number of entries to return (default: 50)
 */
function getErrorLog(limit = 50) {
    return {
        errors: errorLog.slice(0, limit),
        totalErrors: errorLog.length,
        maxEntries: MAX_ERROR_LOG_ENTRIES
    };
}

/**
 * Clear error log
 */
function clearErrorLog() {
    errorLog = [];
    saveErrorLog();
    return { success: true, message: 'Error log cleared' };
}

// Load error log on module initialization
loadErrorLog();

// ============ SUBSCRIBER TRACKING ============
// Note: FCM does not provide an API to list topic subscribers.
// This in-memory tracking is session-only and resets on restart.
// For persistent tracking, use Firebase Realtime Database or Firestore.

// In-memory store for subscribers and their topics (session-only)
let subscribersData = {
    subscribers: {},  // token -> { topics: [], registeredAt, lastSeen, platform }
    topicStats: {},   // topic -> { subscriberCount, lastUpdated }
    stats: {
        totalSubscribers: 0,
        totalTopicSubscriptions: 0,
        lastUpdated: null
    },
    sessionStart: formatSwedishTimestamp()
};

// ============ STATS ============
let stats = {
    notificationsSent: 0,
    errors: 0,
    lastSent: null
};

// ============ INITIALIZATION ============

/**
 * Initialize Firebase Admin SDK
 */
function initializeFirebase() {
    if (firebaseApp) {
        return true;
    }

    try {
        // Check for service account file path
        const serviceAccountPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
        
        if (serviceAccountPath && fs.existsSync(serviceAccountPath)) {
            const serviceAccount = JSON.parse(fs.readFileSync(serviceAccountPath, 'utf8'));
            firebaseApp = admin.initializeApp({
                credential: admin.credential.cert(serviceAccount)
            });
            console.log('[FCM] Initialized with service account file');
            return true;
        }

        // Check for individual environment variables
        const projectId = process.env.FIREBASE_PROJECT_ID;
        const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
        const privateKey = process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n');

        if (projectId && clientEmail && privateKey) {
            firebaseApp = admin.initializeApp({
                credential: admin.credential.cert({
                    projectId,
                    clientEmail,
                    privateKey
                })
            });
            console.log('[FCM] Initialized with environment variables');
            return true;
        }

        console.warn('[FCM] Not configured. Set GOOGLE_APPLICATION_CREDENTIALS or FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY');
        return false;
    } catch (error) {
        console.error('[FCM] Initialization error:', error.message);
        return false;
    }
}

/**
 * Update in-memory subscriber stats (session-only, no persistence)
 * FCM does not provide an API to query topic subscribers, so we track
 * what we see during this server session only.
 */
function updateSubscriberStats() {
    subscribersData.stats.lastUpdated = formatSwedishTimestamp();
    subscribersData.stats.totalSubscribers = Object.keys(subscribersData.subscribers).length;
    subscribersData.stats.totalTopicSubscriptions = Object.values(subscribersData.subscribers)
        .reduce((sum, sub) => sum + (sub.topics?.length || 0), 0);
}

/**
 * Update topic stats
 */
function updateTopicStats() {
    const topicCounts = {};
    
    for (const subscriber of Object.values(subscribersData.subscribers)) {
        for (const topic of (subscriber.topics || [])) {
            topicCounts[topic] = (topicCounts[topic] || 0) + 1;
        }
    }

    for (const [topic, count] of Object.entries(topicCounts)) {
        subscribersData.topicStats[topic] = {
            subscriberCount: count,
            lastUpdated: formatSwedishTimestamp()
        };
    }

    // Remove topics with no subscribers
    for (const topic of Object.keys(subscribersData.topicStats)) {
        if (!topicCounts[topic]) {
            delete subscribersData.topicStats[topic];
        }
    }
}

// Note: No persistent storage - subscriber tracking is session-only
console.log('[FCM] Subscriber tracking is session-only (no persistent storage)');

// ============ PUBLIC API ============

/**
 * Check if FCM is properly configured
 */
function isConfigured() {
    if (!firebaseApp) {
        initializeFirebase();
    }
    return Boolean(firebaseApp);
}

/**
 * Build the platform delivery config for a push so it arrives as fast as possible.
 *
 * Android: priority 'high' wakes the device immediately (heads-up on the 'goals' channel).
 * APNs: apns-priority '10' + apns-push-type 'alert' tell Apple to deliver NOW instead of
 *   throttling/coalescing — without these iPhones can lag a real-time goal alert by
 *   seconds to minutes. (Previously the apns block only carried sound/badge, so iOS
 *   delivery was effectively best-effort.)
 *
 * @param {Object} [opts]
 * @param {boolean} [opts.urgent=false] - Time-critical, drop-if-late (goals). Sets TTL 0 /
 *   apns-expiration 0 so a push that can't be delivered right away is discarded rather than
 *   arriving stale. Do NOT use for pre-game reminders or highlights, which should still land
 *   after a brief offline blip.
 * @returns {{android: Object, apns: Object}}
 */
function buildDeliveryConfig({ urgent = false } = {}) {
    const android = {
        priority: 'high',
        notification: {
            channelId: 'goals',
            priority: 'high',
            defaultSound: true
        }
    };

    const apns = {
        headers: {
            'apns-priority': '10',
            'apns-push-type': 'alert'
        },
        payload: {
            aps: {
                sound: 'default',
                badge: 1
            }
        }
    };

    if (urgent) {
        // Deliver-now-or-drop: a stale goal alert is worse than none.
        android.ttl = 0;
        apns.headers['apns-expiration'] = '0';
    }

    return { android, apns };
}


/**
 * Register a device token and subscribe to topics
 * @param {string} token - FCM device token
 * @param {string[]} topics - Topics to subscribe to
 * @param {Object} metadata - Optional metadata (platform, etc.)
 */
async function registerDevice(token, topics = [], metadata = {}) {
    if (!isConfigured()) {
        return { success: false, error: 'FCM not configured' };
    }

    try {
        const now = formatSwedishTimestamp();
        const existingSubscriber = subscribersData.subscribers[token];
        const oldTopics = existingSubscriber?.topics || [];

        // Calculate topics to add and remove
        const topicsToAdd = topics.filter(t => !oldTopics.includes(t));
        const topicsToRemove = oldTopics.filter(t => !topics.includes(t));

        // Subscribe to new topics
        for (const topic of topicsToAdd) {
            try {
                await admin.messaging().subscribeToTopic([token], topic);
                console.log(`[FCM] Subscribed ${token.slice(-8)} to topic: ${topic}`);
            } catch (error) {
                console.error(`[FCM] Error subscribing to topic ${topic}:`, error.message);
            }
        }

        // Unsubscribe from removed topics
        for (const topic of topicsToRemove) {
            try {
                await admin.messaging().unsubscribeFromTopic([token], topic);
                console.log(`[FCM] Unsubscribed ${token.slice(-8)} from topic: ${topic}`);
            } catch (error) {
                console.error(`[FCM] Error unsubscribing from topic ${topic}:`, error.message);
            }
        }

        // Update subscriber data
        subscribersData.subscribers[token] = {
            topics,
            registeredAt: existingSubscriber?.registeredAt || now,
            lastSeen: now,
            platform: metadata.platform || existingSubscriber?.platform || 'unknown'
        };

        updateTopicStats();
        updateSubscriberStats();

        return {
            success: true,
            topicsAdded: topicsToAdd,
            topicsRemoved: topicsToRemove,
            totalTopics: topics.length
        };
    } catch (error) {
        console.error('[FCM] Error registering device:', error.message);
        return { success: false, error: error.message };
    }
}

/**
 * Unregister a device
 * @param {string} token - FCM device token
 */
async function unregisterDevice(token) {
    if (!isConfigured()) {
        return { success: false, error: 'FCM not configured' };
    }

    try {
        const subscriber = subscribersData.subscribers[token];
        if (!subscriber) {
            return { success: true, message: 'Device not found' };
        }

        // Unsubscribe from all topics
        for (const topic of (subscriber.topics || [])) {
            try {
                await admin.messaging().unsubscribeFromTopic([token], topic);
            } catch (error) {
                console.error(`[FCM] Error unsubscribing from topic ${topic}:`, error.message);
            }
        }

        delete subscribersData.subscribers[token];
        updateTopicStats();
        updateSubscriberStats();

        return { success: true };
    } catch (error) {
        console.error('[FCM] Error unregistering device:', error.message);
        return { success: false, error: error.message };
    }
}

/**
 * Send a notification to a topic
 * @param {Object} options - Notification options
 * @param {string} options.topic - Topic to send to
 * @param {string} options.title - Notification title
 * @param {string} options.body - Notification body
 * @param {Object} options.data - Additional data payload
 */
async function sendToTopic({ topic, title, body, data = {}, urgent = false }) {
    if (!isConfigured()) {
        console.warn('[FCM] Not configured. Cannot send notification.');
        return { success: false, error: 'Not configured' };
    }

    const message = {
        topic,
        notification: {
            title,
            body
        },
        data: Object.fromEntries(
            Object.entries(data).map(([k, v]) => [k, String(v)])
        ),
        ...buildDeliveryConfig({ urgent })
    };

    try {
        const response = await admin.messaging().send(message);
        stats.notificationsSent++;
        stats.lastSent = formatSwedishTimestamp();
        console.log(`[FCM] Sent notification to topic "${topic}": "${title}"`);
        return { success: true, messageId: response };
    } catch (error) {
        stats.errors++;
        console.error('[FCM] Error sending to topic:', error.message);
        logError('sendToTopic', error.message, { topic, title, body });
        return { success: false, error: error.message };
    }
}

/**
 * Send a notification to multiple topics (OR logic)
 * @param {Object} options - Notification options
 * @param {string[]} options.topics - Topics to send to
 * @param {string} options.title - Notification title
 * @param {string} options.body - Notification body
 * @param {Object} options.data - Additional data payload
 */
async function sendToTopics({ topics, title, body, data = {}, urgent = false }) {
    if (!isConfigured()) {
        console.warn('[FCM] Not configured. Cannot send notification.');
        return { success: false, error: 'Not configured' };
    }

    if (!topics || topics.length === 0) {
        return { success: false, error: 'No topics specified' };
    }

    // For a single topic, use simple topic messaging
    if (topics.length === 1) {
        return sendToTopic({ topic: topics[0], title, body, data, urgent });
    }

    // For multiple topics, use condition (OR logic)
    // FCM condition: "'topic1' in topics || 'topic2' in topics"
    const condition = topics.map(t => `'${t}' in topics`).join(' || ');

    const message = {
        condition,
        notification: {
            title,
            body
        },
        data: Object.fromEntries(
            Object.entries(data).map(([k, v]) => [k, String(v)])
        ),
        ...buildDeliveryConfig({ urgent })
    };

    try {
        const response = await admin.messaging().send(message);
        stats.notificationsSent++;
        stats.lastSent = formatSwedishTimestamp();
        console.log(`[FCM] Sent notification to topics [${topics.join(', ')}]: "${title}"`);
        return { success: true, messageId: response };
    } catch (error) {
        stats.errors++;
        console.error('[FCM] Error sending to topics:', error.message);
        logError('sendToTopics', error.message, { topics, title, body });
        return { success: false, error: error.message };
    }
}

/**
 * Send a notification to a specific device token
 * @param {Object} options - Notification options
 * @param {string} options.token - Device token
 * @param {string} options.title - Notification title
 * @param {string} options.body - Notification body
 * @param {Object} options.data - Additional data payload
 */
async function sendToDevice({ token, title, body, data = {}, urgent = false }) {
    if (!isConfigured()) {
        console.warn('[FCM] Not configured. Cannot send notification.');
        return { success: false, error: 'Not configured' };
    }

    const message = {
        token,
        notification: {
            title,
            body
        },
        data: Object.fromEntries(
            Object.entries(data).map(([k, v]) => [k, String(v)])
        ),
        ...buildDeliveryConfig({ urgent })
    };

    try {
        const response = await admin.messaging().send(message);
        stats.notificationsSent++;
        stats.lastSent = formatSwedishTimestamp();
        console.log(`[FCM] Sent notification to device: "${title}"`);
        return { success: true, messageId: response };
    } catch (error) {
        stats.errors++;
        console.error('[FCM] Error sending to device:', error.message);
        logError('sendToDevice', error.message, { tokenPreview: `...${token.slice(-8)}`, title, body });
        return { success: false, error: error.message };
    }
}

function normalizeNotificationScore(scoreValue) {
    if (scoreValue === undefined || scoreValue === null || scoreValue === '') {
        return null;
    }

    const parsed = Number(scoreValue);
    if (!Number.isFinite(parsed)) {
        return null;
    }

    return String(parsed);
}

function normalizeKnownName(value) {
    if (typeof value !== 'string') {
        return '';
    }
    const trimmedValue = value.trim();
    if (!trimmedValue || trimmedValue.toLowerCase() === 'unknown') {
        return '';
    }
    return trimmedValue;
}

function buildGoalNotificationMessage({
    scorerName,
    scoringTeamName,
    homeScore,
    awayScore,
    time,
    period,
    isHomeTeam
}) {
    const safeScorerName = normalizeKnownName(scorerName);
    const safeScoringTeamName = normalizeKnownName(scoringTeamName);
    let scorerMessage = 'Goal!';

    if (safeScorerName) {
        scorerMessage = `${safeScorerName} scores!`;
    } else if (safeScoringTeamName) {
        scorerMessage = `${safeScoringTeamName} scores!`;
    }

    // Score first, then scorer: "[2] - 1 Svensson scores! (12:34 1st)".
    // Bracket the scoring side's tally so the goal that just happened stands
    // out: home goal "[2] - 1", away goal "2 - [1]". Unknown side keeps "2-1".
    const normalizedHomeScore = normalizeNotificationScore(homeScore);
    const normalizedAwayScore = normalizeNotificationScore(awayScore);
    let message = scorerMessage;
    if (normalizedHomeScore !== null && normalizedAwayScore !== null) {
        let scoreMessage;
        if (isHomeTeam === true) {
            scoreMessage = `[${normalizedHomeScore}] - ${normalizedAwayScore}`;
        } else if (isHomeTeam === false) {
            scoreMessage = `${normalizedHomeScore} - [${normalizedAwayScore}]`;
        } else {
            scoreMessage = `${normalizedHomeScore}-${normalizedAwayScore}`;
        }
        message = `${scoreMessage} ${scorerMessage}`;
    }

    const safeTime = typeof time === 'string' ? time.trim() : '';
    const safePeriod = typeof period === 'string' ? period.trim() : '';
    if (safeTime) {
        message += ` (${safeTime}`;
        if (safePeriod) {
            message += ` ${safePeriod}`;
        }
        message += ')';
    }

    return message;
}

// Map EVERY tracked sport to its own emoji. This must stay in sync with the
// goal-watcher SPORTS list — a sport missing here silently falls back to the
// SHL emoji. The emoji says which kind of match it is; the league name is
// deliberately NOT in the title, because it only crowded out the part people
// read the notification for.
const SPORT_EMOJIS = {
    'shl': '🏒',
    'hockeyallsvenskan': '🏒',
    'allsvenskan': '⚽',
    'svenska-cupen': '🏆',
    'europa-league-qual': '⚽',
    'conference-league-qual': '⚽',
    'biathlon': '🎯'
};

function buildGoalNotificationTitle({ sport, scoringTeamName }) {
    const emoji = SPORT_EMOJIS[sport] || SPORT_EMOJIS.shl;
    const teamName = normalizeKnownName(scoringTeamName);
    return teamName ? `${emoji} Goal: ${teamName}` : `${emoji} Goal!`;
}

/**
 * Send a goal notification
 * @param {Object} goal - Goal details
 * @param {Object} options - Options
 */
async function sendGoalNotification(goal, options = {}) {
    const {
        token = null,
        sendOpposing = !token
    } = options;

    const {
        sport,
        gameId,
        scorerName,
        scoringTeamCode,
        scoringTeamName,
        homeTeamCode,
        awayTeamCode,
        homeScore,
        awayScore,
        time,
        period,
        isHomeTeam
    } = goal;

    const normalizedSport = normalizeSportForDeepLink(sport);

    const title = buildGoalNotificationTitle({ sport: normalizedSport, scoringTeamName });

    const message = buildGoalNotificationMessage({
        scorerName,
        scoringTeamName,
        homeScore,
        awayScore,
        time,
        period,
        isHomeTeam
    });
    const normalizedHomeScore = normalizeNotificationScore(homeScore);
    const normalizedAwayScore = normalizeNotificationScore(awayScore);

    // Build deep link URL
    const deepLinkUrl = buildGameDeepLink(normalizedSport, gameId, 'summary');

    const data = {
        type: 'goal',
        sport: normalizedSport,
        gameId,
        scoringTeam: scoringTeamCode,
        homeTeam: homeTeamCode,
        awayTeam: awayTeamCode,
        homeScore: normalizedHomeScore || '',
        awayScore: normalizedAwayScore || '',
        tab: 'summary',
        url: deepLinkUrl
    };

    let result;

    if (token) {
        // Send to specific device
        result = await sendToDevice({ token, title, body: message, data, urgent: true });
    } else {
        // Goal alerts should reach users following either team in this game, or
        // who opted in to it. When sendOpposing is disabled (e.g. in certain
        // tests), only target the scoring team.
        const teamCodesToTarget = sendOpposing
            ? [homeTeamCode, awayTeamCode]
            : [scoringTeamCode];

        result = await sendGameAlert({
            typeTopic: 'goal_notifications',
            teamCodes: teamCodesToTarget,
            sport,
            gameId,
            title,
            body: message,
            data,
            urgent: true
        });
    }

    return result;
}

/**
 * Send a highlight notification
 * @param {Object} highlight - Highlight details
 * @param {Object} options - Options
 */
async function sendHighlightNotification(highlight, options = {}) {
    const { token = null } = options;
    const {
        sport = 'shl',
        gameId,
        videoId = '',
        clipTitle = '',
        homeTeamCode = '',
        awayTeamCode = '',
        homeTeamName = 'Home',
        awayTeamName = 'Away'
    } = highlight || {};

    if (!gameId) {
        return { success: false, error: 'gameId is required' };
    }

    const normalizedSport = normalizeSportForDeepLink(sport);
    const safeClipTitle = String(clipTitle || '').trim();
    const title = `🎬 New Highlight: ${homeTeamName} vs ${awayTeamName}`;
    const body = safeClipTitle
        ? safeClipTitle
        : `A new highlight clip is available from ${homeTeamName} vs ${awayTeamName}`;
    const deepLinkUrl = buildGameDeepLink(normalizedSport, gameId, 'highlights', { videoId });

    const data = {
        type: 'highlight',
        sport: normalizedSport,
        gameId,
        videoId: String(videoId || ''),
        homeTeam: String(homeTeamCode || ''),
        awayTeam: String(awayTeamCode || ''),
        tab: 'highlights',
        url: deepLinkUrl
    };

    if (token) {
        return sendToDevice({ token, title, body, data });
    }

    if (![homeTeamCode, awayTeamCode].some(Boolean)) {
        console.warn('[FCM] Highlight notification skipped - missing team topics');
        return { success: false, error: 'Missing team codes for highlight targeting' };
    }

    return sendGameAlert({
        typeTopic: 'goal_notifications',
        teamCodes: [homeTeamCode, awayTeamCode],
        sport,
        gameId,
        title,
        body,
        data
    });
}

/**
 * Send a notification with a condition
 * @param {Object} options - Notification options
 * @param {string} options.condition - FCM condition string
 * @param {string} options.title - Notification title
 * @param {string} options.body - Notification body
 * @param {Object} options.data - Additional data payload
 */
async function sendWithCondition({ condition, title, body, data = {}, urgent = false }) {
    if (!isConfigured()) {
        console.warn('[FCM] Not configured. Cannot send notification.');
        return { success: false, error: 'Not configured' };
    }

    const message = {
        condition,
        notification: {
            title,
            body
        },
        data: Object.fromEntries(
            Object.entries(data).map(([k, v]) => [k, String(v)])
        ),
        ...buildDeliveryConfig({ urgent })
    };

    try {
        const response = await admin.messaging().send(message);
        stats.notificationsSent++;
        stats.lastSent = formatSwedishTimestamp();
        console.log(`[FCM] Sent notification with condition: "${title}"`);
        return { success: true, messageId: response };
    } catch (error) {
        stats.errors++;
        console.error('[FCM] Error sending with condition:', error.message);
        logError('sendWithCondition', error.message, { condition, title, body });
        return { success: false, error: error.message };
    }
}

/**
 * Send one alert to specific device tokens (FCM multicast, 500 per call).
 * @returns {Promise<{success: boolean, error?: string, sent?: number}>}
 */
async function sendToTokens({ tokens, title, body, data = {}, urgent = false }) {
    if (!isConfigured()) {
        console.warn('[FCM] Not configured. Cannot send notification.');
        return { success: false, error: 'Not configured' };
    }
    const payload = {
        notification: { title, body },
        data: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v)])),
        ...buildDeliveryConfig({ urgent })
    };
    let sent = 0;
    let lastError = null;
    for (let i = 0; i < tokens.length; i += 500) {
        try {
            const response = await admin.messaging().sendEachForMulticast({ ...payload, tokens: tokens.slice(i, i + 500) });
            sent += response.successCount;
            stats.notificationsSent += response.successCount;
            stats.errors += response.failureCount;
            if (response.failureCount) {
                lastError = response.responses.find(r => !r.success)?.error?.message || 'send failed';
            }
        } catch (error) {
            stats.errors++;
            lastError = error.message;
            logError('sendToTokens', error.message, { title, body });
        }
    }
    stats.lastSent = formatSwedishTimestamp();
    console.log(`[FCM] Sent "${title}" to ${sent}/${tokens.length} devices`);
    return sent > 0 || !lastError ? { success: true, sent } : { success: false, error: lastError };
}

/**
 * Send one alert about one match to everyone buildGameCondition targets.
 *
 * Muting never goes through FCM: a topic condition cannot be relied on to
 * support `!`, and a muted match that still pushes is the bug. With no muted
 * device the alert is a plain topic send (no `!`). When some device has muted
 * the match, the audience is worked out here from the registered topics and
 * sent to those tokens directly, minus the muted ones.
 * @returns {Promise<{success: boolean, error?: string, messageId?: string}>}
 */
async function sendGameAlert({ typeTopic, teamCodes, sport, gameId, title, body, data, urgent = false }) {
    const condition = buildGameCondition(typeTopic, teamCodes, sport, gameId, { muting: false });
    if (!condition) {
        return { success: false, error: 'Missing team topics for targeting' };
    }
    const muteTopic = buildGameTopic('mute', sport, gameId);
    const devices = Object.entries(subscribersData.subscribers);
    const muted = muteTopic ? devices.filter(([, d]) => (d.topics || []).includes(muteTopic)) : [];

    if (!muted.length) {
        console.log(`[FCM] Sending ${data?.type || 'game'} notification to: ${condition}`);
        return sendWithCondition({ condition, title, body, data, urgent });
    }

    const teamTopics = (teamCodes || []).filter(Boolean).map(c => `team_${sanitizeTopicName(c)}`);
    const gameTopic = buildGameTopic('game', sport, gameId);
    const tokens = devices
        .filter(([, d]) => {
            const topics = d.topics || [];
            if (!topics.includes(typeTopic)) return false;
            if (gameTopic && topics.includes(gameTopic)) return true;
            return !topics.includes(muteTopic) && teamTopics.some(t => topics.includes(t));
        })
        .map(([token]) => token);
    console.log(`[FCM] Sending ${data?.type || 'game'} notification to ${tokens.length} devices (${muted.length} muted ${muteTopic})`);
    if (!tokens.length) {
        return { success: true, sent: 0 };
    }
    return sendToTokens({ tokens, title, body, data, urgent });
}

/**
 * Send a pre-game reminder notification
 * @param {Object} gameInfo - Game information
 */
async function sendPreGameNotification(gameInfo) {
    const {
        sport,
        gameId,
        homeTeamName,
        awayTeamName,
        homeTeamCode,
        awayTeamCode,
        eventName,
        venue,
        minutesUntilStart = 5
    } = gameInfo;

    let title, message, sportEmoji, preGameTopic;

    if (sport === 'shl') {
        sportEmoji = '🏒';
        preGameTopic = 'pre_game_shl';
        title = `${sportEmoji} SHL Starting Soon`;
        message = `${homeTeamName} vs ${awayTeamName}`;
        if (venue) {
            message += ` at ${venue}`;
        }
        message += ` - starts in ${minutesUntilStart} minutes!`;
    } else if (sport === 'hockeyallsvenskan') {
        sportEmoji = '🏒';
        preGameTopic = 'pre_game_hockeyallsvenskan';
        title = `${sportEmoji} HockeyAllsvenskan Starting Soon`;
        message = `${homeTeamName} vs ${awayTeamName}`;
        if (venue) {
            message += ` at ${venue}`;
        }
        message += ` - starts in ${minutesUntilStart} minutes!`;
    } else if (sport === 'allsvenskan') {
        sportEmoji = '⚽';
        preGameTopic = 'pre_game_allsvenskan';
        title = `${sportEmoji} Allsvenskan Starting Soon`;
        message = `${homeTeamName} vs ${awayTeamName}`;
        if (venue) {
            message += ` at ${venue}`;
        }
        message += ` - kicks off in ${minutesUntilStart} minutes!`;
    } else if (sport === 'svenska-cupen') {
        sportEmoji = '🏆';
        preGameTopic = 'pre_game_svenska_cupen';
        title = `${sportEmoji} Svenska Cupen Starting Soon`;
        message = `${homeTeamName} vs ${awayTeamName}`;
        if (venue) {
            message += ` at ${venue}`;
        }
        message += ` - kicks off in ${minutesUntilStart} minutes!`;
    } else if (sport === 'europa-league-qual') {
        sportEmoji = '⚽';
        preGameTopic = 'pre_game_europa_qual';
        title = `${sportEmoji} Europa League Qualifier Starting Soon`;
        message = `${homeTeamName} vs ${awayTeamName}`;
        if (venue) {
            message += ` at ${venue}`;
        }
        message += ` - kicks off in ${minutesUntilStart} minutes!`;
    } else if (sport === 'conference-league-qual') {
        sportEmoji = '⚽';
        preGameTopic = 'pre_game_conference_qual';
        title = `${sportEmoji} Conference League Qualifier Starting Soon`;
        message = `${homeTeamName} vs ${awayTeamName}`;
        if (venue) {
            message += ` at ${venue}`;
        }
        message += ` - kicks off in ${minutesUntilStart} minutes!`;
    } else if (sport === 'biathlon') {
        sportEmoji = '🎯';
        preGameTopic = 'pre_game_biathlon';
        title = `${sportEmoji} Biathlon Starting Soon`;
        message = eventName || 'Race';
        if (venue) {
            message += ` in ${venue}`;
        }
        message += ` - starts in ${minutesUntilStart} minutes!`;
    } else {
        console.warn(`[FCM] Unknown sport for pre-game notification: ${sport}`);
        return { success: false, error: 'Unknown sport' };
    }

    const deepLinkUrl = buildGameDeepLink(sport, gameId, 'summary');

    const data = {
        type: 'pre_game',
        sport,
        gameId,
        homeTeam: homeTeamCode || '',
        awayTeam: awayTeamCode || '',
        tab: 'summary',
        url: deepLinkUrl
    };

    // For team sports, send to users following either team with pre-game enabled.
    // Biathlon has no team codes, so it targets the pre-game topic directly.
    const TEAM_SPORTS = ['shl', 'hockeyallsvenskan', 'allsvenskan', 'svenska-cupen', 'europa-league-qual', 'conference-league-qual'];
    if (TEAM_SPORTS.includes(sport) && homeTeamCode && awayTeamCode) {
        // Condition: pre_game AND (either team, unless muted, OR opted in)
        console.log(`[FCM] Sending pre-game notification for ${sport}: ${message}`);
        return sendGameAlert({
            typeTopic: preGameTopic,
            teamCodes: [homeTeamCode, awayTeamCode],
            sport,
            gameId,
            title,
            body: message,
            data
        });
    } else {
        // For biathlon (or any sport without team codes), just use the pre-game topic
        console.log(`[FCM] Sending pre-game notification for ${sport}: ${message}`);
        return sendToTopic({ topic: preGameTopic, title, body: message, data });
    }
}

/**
 * Send a test notification
 * @param {Object} options - Options
 * @param {string} options.message - Custom message
 * @param {string} options.token - Optional device token
 */
async function sendTestNotification(options = {}) {
    const { message = 'This is a test notification from GamePulse!', token = null } = 
        typeof options === 'string' ? { message: options } : options;

    const title = '🔔 GamePulse Test';
    const data = { type: 'test' };

    if (token) {
        return sendToDevice({ token, title, body: message, data });
    }

    // Send to goal_notifications topic
    return sendToTopic({ topic: 'goal_notifications', title, body: message, data });
}

/**
 * Get notification stats
 */
function getStats() {
    return {
        configured: isConfigured(),
        notificationsSent: stats.notificationsSent,
        errors: stats.errors,
        lastSent: stats.lastSent
    };
}

/**
 * Get subscriber stats for admin dashboard
 * Note: This is session-only tracking. FCM does not provide an API to query
 * topic subscribers, so we can only track devices that register during this session.
 */
function getSubscriberStats() {
    const subscribers = Object.entries(subscribersData.subscribers).map(([token, data]) => ({
        tokenPreview: `...${token.slice(-12)}`,
        topics: data.topics || [],
        topicCount: (data.topics || []).length,
        platform: data.platform || 'unknown',
        registeredAt: data.registeredAt,
        lastSeen: data.lastSeen
    }));

    const topicList = Object.entries(subscribersData.topicStats)
        .map(([topic, stats]) => ({
            topic,
            subscriberCount: stats.subscriberCount,
            lastUpdated: stats.lastUpdated
        }))
        .sort((a, b) => b.subscriberCount - a.subscriberCount);

    return {
        totalSubscribers: Object.keys(subscribersData.subscribers).length,
        totalTopicSubscriptions: subscribersData.stats.totalTopicSubscriptions,
        lastUpdated: subscribersData.stats.lastUpdated,
        sessionStart: subscribersData.sessionStart,
        subscribers,
        topics: topicList,
        isSessionOnly: true,
        trackingNote: 'FCM does not provide an API to query topic subscribers. This shows devices that registered during this server session only. Actual FCM topic subscribers are managed by Firebase and notifications will reach all subscribed devices.'
    };
}

/**
 * Get topic details
 * @param {string} topicName - Topic name
 */
function getTopicDetails(topicName) {
    const subscribers = Object.entries(subscribersData.subscribers)
        .filter(([_, data]) => (data.topics || []).includes(topicName))
        .map(([token, data]) => ({
            tokenPreview: `...${token.slice(-12)}`,
            platform: data.platform || 'unknown',
            registeredAt: data.registeredAt,
            lastSeen: data.lastSeen
        }));

    return {
        topic: topicName,
        subscriberCount: subscribers.length,
        subscribers
    };
}

module.exports = {
    isConfigured,
    registerDevice,
    unregisterDevice,
    sendToTopic,
    sendToTopics,
    sendToDevice,
    sendWithCondition,
    sendGoalNotification,
    sendHighlightNotification,
    sendPreGameNotification,
    sendTestNotification,
    getStats,
    getSubscriberStats,
    getTopicDetails,
    getErrorLog,
    clearErrorLog,
    __test: {
        buildGoalNotificationMessage,
        buildGoalNotificationTitle,
        buildGameDeepLink,
        buildGameTopic,
        buildGameCondition
    }
};
