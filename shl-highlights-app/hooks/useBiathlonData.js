import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
    fetchBiathlonRaces,
    fetchBiathlonEvents,
    fetchBiathlonNations,
    fetchBiathlonRaceDetails,
    fetchBiathlonStandings
} from '../api/shl';

const AUTO_REFRESH_INTERVAL_MS = 20000;
const LIVE_MODAL_REFRESH_INTERVAL_MS = 10000;
const STARTING_SOON_WINDOW_MINUTES = 30;
const RECENT_START_WINDOW_MINUTES = 90;

/**
 * Hook for managing Biathlon data
 * @param {string} activeSport - Currently active sport tab
 * @param {string[]} selectedNations - Selected nation filters
 * @param {string[]} selectedGenders - Selected gender filters
 * @param {object} options - Additional options
 * @param {boolean} options.eagerLoad - Load data immediately on mount regardless of activeSport
 */
export function useBiathlonData(activeSport, selectedNations, selectedGenders, options = {}) {
    const { eagerLoad = false } = options;

    // View mode state (schedule or standings)
    const [viewMode, setViewMode] = useState('schedule');
    const [standingsType, setStandingsType] = useState('overall');
    const [standingsGender, setStandingsGender] = useState('men');

    // Races state
    const [races, setRaces] = useState([]);
    const [nations, setNations] = useState([]);
    const [loading, setLoading] = useState(true);
    const [refreshing, setRefreshing] = useState(false);
    const hasLoadedOnce = useRef(false);

    // Standings state
    const [standings, setStandings] = useState(null);
    const [loadingStandings, setLoadingStandings] = useState(false);
    const hasLoadedStandingsOnce = useRef(false);

    // Selected race modal state
    const [selectedRace, setSelectedRace] = useState(null);
    const [raceDetails, setRaceDetails] = useState(null);
    const [loadingDetails, setLoadingDetails] = useState(false);
    const [refreshingModal, setRefreshingModal] = useState(false);
    const detailsRequestIdRef = useRef(0);

    // List scroll ref
    const listRef = useRef(null);
    const lastFocusedRaceRef = useRef(null);

    // Scroll position persistence
    const savedScrollOffset = useRef(null);
    const hasUserScrolled = useRef(false);

    // Check if auto-refresh should be enabled
    const shouldAutoRefreshRaces = useCallback((racesList) => {
        const now = Date.now();
        return racesList.some(race => {
            if (race.state === 'live') return true;
            if (race.state === 'completed') return false;
            const startTime = new Date(race.startDateTime).getTime();
            if (Number.isNaN(startTime)) return false;
            const minutesFromStart = (startTime - now) / (1000 * 60);
            return minutesFromStart <= STARTING_SOON_WINDOW_MINUTES
                && minutesFromStart >= -RECENT_START_WINDOW_MINUTES;
        });
    }, []);

    // Load biathlon data
    const loadData = useCallback(async (silent = false) => {
        if (!silent) {
            setLoading(true);
        }
        try {
            const [racesResult, eventsResult, nationsResult] = await Promise.allSettled([
                fetchBiathlonRaces(),
                fetchBiathlonEvents(),
                fetchBiathlonNations()
            ]);

            if (racesResult.status === 'fulfilled') {
                setRaces(racesResult.value);
            } else {
                console.error('Failed to load biathlon races', racesResult.reason);
            }

            if (nationsResult.status === 'fulfilled') {
                setNations(nationsResult.value);
            } else {
                console.error('Failed to load biathlon nations', nationsResult.reason);
            }

            if (eventsResult.status === 'rejected') {
                console.warn('Failed to load biathlon events', eventsResult.reason);
            }
        } catch (e) {
            console.error("Failed to load biathlon data", e);
        } finally {
            if (!silent) {
                setLoading(false);
            }
            setRefreshing(false);
        }
    }, []);

    // Load standings data
    const loadStandings = useCallback(async (type = standingsType) => {
        setLoadingStandings(true);
        try {
            const standingsData = await fetchBiathlonStandings({ type });
            setStandings(standingsData);
        } catch (e) {
            console.error("Failed to load biathlon standings", e);
        } finally {
            setLoadingStandings(false);
        }
    }, [standingsType]);

    // Initial data load (eager load on mount if enabled, otherwise wait for active sport)
    useEffect(() => {
        if (!hasLoadedOnce.current && (eagerLoad || activeSport === 'biathlon')) {
            hasLoadedOnce.current = true;
            loadData();
        }
    }, [activeSport, loadData, eagerLoad]);

    // Auto-refresh for live races (also when viewing 'all' sports)
    useEffect(() => {
        if (activeSport !== 'biathlon' && activeSport !== 'all') return;
        const shouldAutoRefresh = shouldAutoRefreshRaces(races);
        if (!shouldAutoRefresh) return;

        const intervalId = setInterval(() => {
            console.log('[Biathlon] Auto-refreshing live or starting-soon races...');
            loadData(true);
        }, AUTO_REFRESH_INTERVAL_MS);

        return () => clearInterval(intervalId);
    }, [races, activeSport, shouldAutoRefreshRaces, loadData]);

    // Keep an open live race fresh (the live feed changes every few seconds)
    const selectedRaceId = selectedRace ? (selectedRace.ibuRaceId || selectedRace.uuid) : null;
    const selectedRaceIsLive = selectedRace?.state === 'live';
    useEffect(() => {
        if (!selectedRaceId || !selectedRaceIsLive) return;
        const intervalId = setInterval(async () => {
            const requestId = detailsRequestIdRef.current;
            try {
                const details = await fetchBiathlonRaceDetails(selectedRaceId);
                if (detailsRequestIdRef.current === requestId) {
                    setRaceDetails(details);
                }
            } catch (error) {
                console.error('Failed to auto-refresh live race details', error);
            }
        }, LIVE_MODAL_REFRESH_INTERVAL_MS);
        return () => clearInterval(intervalId);
    }, [selectedRaceId, selectedRaceIsLive]);

    // Load standings when switching to standings view
    useEffect(() => {
        if (activeSport === 'biathlon' && viewMode === 'standings' && !hasLoadedStandingsOnce.current) {
            hasLoadedStandingsOnce.current = true;
            loadStandings();
        }
    }, [activeSport, viewMode, loadStandings]);

    // Handle view mode change
    const handleViewChange = useCallback((newMode) => {
        setViewMode(newMode);
        if (newMode === 'standings' && !hasLoadedStandingsOnce.current) {
            hasLoadedStandingsOnce.current = true;
            loadStandings();
        }
    }, [loadStandings]);

    // Handle standings type change (overall, sprint, pursuit, etc.)
    const handleStandingsTypeChange = useCallback((newType) => {
        setStandingsType(newType);
        loadStandings(newType);
    }, [loadStandings]);

    // Handle standings gender change (men/women)
    const handleStandingsGenderChange = useCallback((gender) => {
        setStandingsGender(gender);
    }, []);

    // Restore scroll position when switching back to Biathlon
    useEffect(() => {
        if (activeSport === 'biathlon' && hasUserScrolled.current && savedScrollOffset.current !== null) {
            // Small delay to ensure FlatList is mounted
            const timeoutId = setTimeout(() => {
                listRef.current?.scrollToOffset({
                    offset: savedScrollOffset.current,
                    animated: false
                });
            }, 50);
            return () => clearTimeout(timeoutId);
        }
    }, [activeSport]);

    // Handle scroll event to save position
    const handleScroll = useCallback((event) => {
        const offset = event.nativeEvent.contentOffset.y;
        savedScrollOffset.current = offset;
        hasUserScrolled.current = true;
    }, []);

    // Filtered and sorted races
    const filteredRaces = useMemo(() => {
        return races.filter(race => {
            if (selectedGenders.length > 0 && !selectedGenders.includes(race.gender)) {
                return false;
            }
            if (selectedNations.length > 0 && !selectedNations.includes(race.country)) {
                return false;
            }
            return true;
        });
    }, [races, selectedNations, selectedGenders]);

    const sortedRaces = useMemo(() => {
        return [...filteredRaces].sort((a, b) => {
            const timeA = new Date(a.startDateTime).getTime();
            const timeB = new Date(b.startDateTime).getTime();
            return timeA - timeB;
        });
    }, [filteredRaces]);

    // Target race index for auto-scroll
    // States from API: 'live', 'starting-soon', 'upcoming', 'completed'
    const targetRaceIndex = useMemo(() => {
        if (!sortedRaces.length) return 0;

        // Priority 1: Find live races
        const liveIndex = sortedRaces.findIndex(race => race.state === 'live');
        if (liveIndex !== -1) return liveIndex;

        // Priority 2: Find races that are starting soon
        const startingSoonIndex = sortedRaces.findIndex(race => race.state === 'starting-soon');
        if (startingSoonIndex !== -1) return startingSoonIndex;

        // Priority 3: Find first race that isn't completed (upcoming or any other non-completed state)
        const upcomingIndex = sortedRaces.findIndex(race => race.state !== 'completed');
        if (upcomingIndex !== -1) return upcomingIndex;

        // Priority 4: All races completed - show the most recent one
        return sortedRaces.length - 1;
    }, [sortedRaces]);

    const targetRaceId = useMemo(() => {
        return sortedRaces[targetRaceIndex]?.uuid || null;
    }, [sortedRaces, targetRaceIndex]);

    // Refresh handler
    const onRefresh = useCallback(() => {
        setRefreshing(true);
        loadData();
    }, [loadData]);

    // Race press handler
    const handleRacePress = useCallback(async (race) => {
        if (!race) {
            return;
        }
        setSelectedRace(race);
        setRaceDetails(null);
        setLoadingDetails(true);

        const requestId = detailsRequestIdRef.current + 1;
        detailsRequestIdRef.current = requestId;
        const raceId = race.ibuRaceId || race.uuid;

        if (!raceId) {
            setLoadingDetails(false);
            return;
        }

        try {
            const details = await fetchBiathlonRaceDetails(raceId);
            if (detailsRequestIdRef.current === requestId) {
                setRaceDetails(details);
            }
        } catch (error) {
            if (detailsRequestIdRef.current === requestId) {
                console.error('Failed to load biathlon race details', error);
            }
        } finally {
            if (detailsRequestIdRef.current === requestId) {
                setLoadingDetails(false);
            }
        }
    }, []);

    // Close modal handler
    const closeModal = useCallback(() => {
        detailsRequestIdRef.current += 1;
        setSelectedRace(null);
        setRaceDetails(null);
        setLoadingDetails(false);
    }, []);

    // Refresh modal details handler (for pull-to-refresh in modal)
    const refreshModalDetails = useCallback(async () => {
        if (!selectedRace) {
            return;
        }
        const raceId = selectedRace.ibuRaceId || selectedRace.uuid;
        if (!raceId) {
            return;
        }
        setRefreshingModal(true);
        try {
            const details = await fetchBiathlonRaceDetails(raceId);
            setRaceDetails(details);
        } catch (error) {
            console.error('Failed to refresh biathlon race details', error);
        } finally {
            setRefreshingModal(false);
        }
    }, [selectedRace]);

    // Determine effective initial scroll index (skip if user has scrolled before)
    const effectiveInitialScrollIndex = hasUserScrolled.current ? undefined : (targetRaceIndex > 0 ? targetRaceIndex : undefined);

    // Card height constant for content offset calculation
    const BIATHLON_CARD_HEIGHT = 168;

    // Track if initial scroll has been performed
    const hasInitialScrolled = useRef(false);

    // Scroll to target position after data loads (without animation)
    // Only scroll when this sport is active to avoid scrolling before the list is visible
    useEffect(() => {
        if (
            activeSport === 'biathlon' &&
            !hasInitialScrolled.current &&
            !hasUserScrolled.current &&
            targetRaceIndex > 0 &&
            sortedRaces.length > 0
        ) {
            // Use setTimeout to ensure the FlatList is mounted after sport switch
            const timeoutId = setTimeout(() => {
                if (listRef.current && !hasInitialScrolled.current) {
                    hasInitialScrolled.current = true;
                    listRef.current.scrollToOffset({
                        offset: targetRaceIndex * BIATHLON_CARD_HEIGHT,
                        animated: false
                    });
                }
            }, 50);
            return () => clearTimeout(timeoutId);
        }
    }, [activeSport, targetRaceIndex, sortedRaces.length]);

    return {
        // State
        races: sortedRaces,
        nations,
        loading,
        refreshing,
        selectedRace,
        raceDetails,
        loadingDetails,
        refreshingModal,
        targetRaceIndex,
        targetRaceId,
        effectiveInitialScrollIndex,
        viewMode,
        standings,
        loadingStandings,
        standingsType,
        standingsGender,

        // Refs
        listRef,
        lastFocusedRaceRef,

        // Handlers
        loadData,
        onRefresh,
        handleRacePress,
        handleScroll,
        closeModal,
        refreshModalDetails,
        handleViewChange,
        handleStandingsTypeChange,
        handleStandingsGenderChange
    };
}
