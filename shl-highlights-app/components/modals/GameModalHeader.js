import { View, Text, Image, TouchableOpacity, StyleSheet, useWindowDimensions } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { formatSwedishDate, formatLiveClock } from '../../utils';
import { useTheme } from '../../contexts/ThemeContext';
import { resolveMediaUrl } from '../../api/shl';

/**
 * Shared header component for game modals (SHL, Football, etc.)
 *
 * @param {Object} props
 * @param {Object} props.homeTeam - { name: string, logo: string|null }
 * @param {Object} props.awayTeam - { name: string, logo: string|null }
 * @param {string|number} props.homeScore
 * @param {string|number} props.awayScore
 * @param {string} props.state - 'pre-game' | 'live' | 'post-game'
 * @param {string} props.startDateTime - ISO date string
 * @param {string} [props.leagueLabel] - league/competition name shown above the score
 * @param {function} props.onClose
 * @param {{on: boolean, onToggle: function}|null} [props.notificationBell] - the
 *        per-match alerts toggle; omitted where push is unavailable (web, or no
 *        permission)
 */
export const GameModalHeader = ({
    homeTeam,
    awayTeam,
    homeScore,
    awayScore,
    state,
    startDateTime,
    leagueLabel = null,
    statusText,
    decidedIn = null,
    onClose,
    onTeamPress,
    notificationBell = null
}) => {
    const { colors } = useTheme();
    const { width: windowWidth } = useWindowDimensions();
    const isLive = state === 'live';
    const isCompactHeader = windowWidth <= 430;
    const liveClock = isLive ? formatLiveClock(statusText) : null;
    const stateLabel = state === 'post-game'
        ? (decidedIn ? `Final/${decidedIn}` : 'Final')
        : state === 'pre-game'
            ? 'Pre-game'
            : isLive
                ? (liveClock ? `LIVE · ${liveClock}` : 'LIVE')
                : state || '-';

    const themedStyles = createStyles(colors);

    const HomeTeamContainer = onTeamPress ? TouchableOpacity : View;
    const homeTeamProps = onTeamPress ? { activeOpacity: 0.6, onPress: () => onTeamPress('home') } : {};
    const AwayTeamContainer = onTeamPress ? TouchableOpacity : View;
    const awayTeamProps = onTeamPress ? { activeOpacity: 0.6, onPress: () => onTeamPress('away') } : {};

    return (
        <View style={themedStyles.modalHeader}>
            {notificationBell && (
                <TouchableOpacity
                    onPress={notificationBell.onToggle}
                    style={themedStyles.bellButton}
                    accessibilityRole="switch"
                    accessibilityState={{ checked: notificationBell.on }}
                    accessibilityLabel="Notifications for this match"
                >
                    <Ionicons
                        name={notificationBell.on ? 'notifications' : 'notifications-off-outline'}
                        size={22}
                        color={notificationBell.on ? colors.accent : colors.textMuted}
                    />
                </TouchableOpacity>
            )}
            <TouchableOpacity onPress={onClose} style={themedStyles.closeButton}>
                <Ionicons name="close" size={24} color={colors.text} />
            </TouchableOpacity>
            {leagueLabel ? (
                <Text style={themedStyles.leagueLabel} numberOfLines={1}>{leagueLabel}</Text>
            ) : null}
            <View style={[themedStyles.scoreHeader, isCompactHeader && themedStyles.scoreHeaderCompact]}>
                <HomeTeamContainer {...homeTeamProps} style={[themedStyles.scoreTeam, isCompactHeader && themedStyles.scoreTeamCompact]}>
                    {homeTeam.logo ? (
                        <Image
                            source={{ uri: resolveMediaUrl(homeTeam.logo) }}
                            style={[themedStyles.scoreTeamLogo, isCompactHeader && themedStyles.scoreTeamLogoCompact]}
                            resizeMode="contain"
                        />
                    ) : (
                        <View style={[themedStyles.teamLogoPlaceholder, isCompactHeader && themedStyles.scoreTeamLogoCompact]} />
                    )}
                    <Text
                        numberOfLines={1}
                        ellipsizeMode="tail"
                        adjustsFontSizeToFit
                        minimumFontScale={0.85}
                        style={[themedStyles.scoreTeamName, isCompactHeader && themedStyles.scoreTeamNameCompact]}
                    >
                        {homeTeam.name}
                    </Text>
                </HomeTeamContainer>
                <View style={[themedStyles.scoreCenterBlock, isCompactHeader && themedStyles.scoreCenterBlockCompact]}>
                    <Text style={[themedStyles.scoreLarge, isCompactHeader && themedStyles.scoreLargeCompact]}>
                        {homeScore} - {awayScore}
                    </Text>
                    <View style={[themedStyles.statusBadge, isLive && themedStyles.statusBadgeLive]}>
                        <Text style={themedStyles.statusBadgeText}>{stateLabel}</Text>
                    </View>
                    {state === 'pre-game' && startDateTime && (
                        <Text style={themedStyles.gameDateText}>
                            {formatSwedishDate(startDateTime, 'd MMMM HH:mm')}
                        </Text>
                    )}
                </View>
                <AwayTeamContainer {...awayTeamProps} style={[themedStyles.scoreTeam, isCompactHeader && themedStyles.scoreTeamCompact]}>
                    {awayTeam.logo ? (
                        <Image
                            source={{ uri: resolveMediaUrl(awayTeam.logo) }}
                            style={[themedStyles.scoreTeamLogo, isCompactHeader && themedStyles.scoreTeamLogoCompact]}
                            resizeMode="contain"
                        />
                    ) : (
                        <View style={[themedStyles.teamLogoPlaceholder, isCompactHeader && themedStyles.scoreTeamLogoCompact]} />
                    )}
                    <Text
                        numberOfLines={1}
                        ellipsizeMode="tail"
                        adjustsFontSizeToFit
                        minimumFontScale={0.85}
                        style={[themedStyles.scoreTeamName, isCompactHeader && themedStyles.scoreTeamNameCompact]}
                    >
                        {awayTeam.name}
                    </Text>
                </AwayTeamContainer>
            </View>
        </View>
    );
};

const createStyles = (colors) => StyleSheet.create({
    modalHeader: {
        paddingTop: 20,
        paddingBottom: 16,
        paddingHorizontal: 16,
        backgroundColor: colors.card,
        borderBottomWidth: 1,
        borderBottomColor: colors.cardBorder
    },
    closeButton: {
        position: 'absolute',
        top: 20,
        right: 16,
        zIndex: 10,
        padding: 8
    },
    // Mirrors the close button on the opposite corner.
    bellButton: {
        position: 'absolute',
        top: 20,
        left: 16,
        zIndex: 10,
        padding: 8
    },
    leagueLabel: {
        color: colors.textSecondary,
        fontSize: 12,
        fontWeight: '700',
        letterSpacing: 1,
        textAlign: 'center',
        textTransform: 'uppercase',
        paddingHorizontal: 56
    },
    scoreHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        paddingTop: 20
    },
    scoreHeaderCompact: {
        paddingTop: 16
    },
    scoreTeam: {
        alignItems: 'center',
        width: 88
    },
    scoreTeamCompact: {
        width: 82
    },
    scoreTeamLogo: {
        width: 50,
        height: 50,
        marginBottom: 4
    },
    scoreTeamLogoCompact: {
        width: 46,
        height: 46
    },
    teamLogoPlaceholder: {
        width: 50,
        height: 50,
        marginBottom: 4,
        borderRadius: 25,
        backgroundColor: colors.separator
    },
    scoreTeamName: {
        color: colors.text,
        fontSize: 12,
        fontWeight: '700',
        textAlign: 'center',
        width: '100%'
    },
    scoreTeamNameCompact: {
        fontSize: 11
    },
    scoreCenterBlock: {
        alignItems: 'center',
        marginHorizontal: 16
    },
    scoreCenterBlockCompact: {
        marginHorizontal: 10
    },
    scoreLarge: {
        color: colors.text,
        fontSize: 40,
        fontWeight: '800',
        fontVariant: ['tabular-nums']
    },
    scoreLargeCompact: {
        fontSize: 34
    },
    statusBadge: {
        marginTop: 8,
        paddingHorizontal: 12,
        paddingVertical: 4,
        borderRadius: 6,
        backgroundColor: colors.chip
    },
    statusBadgeLive: {
        backgroundColor: colors.accentRed
    },
    statusBadgeText: {
        color: colors.text,
        fontSize: 11,
        fontWeight: '700',
        textTransform: 'uppercase'
    },
    gameDateText: {
        color: colors.textSecondary,
        fontSize: 13,
        marginTop: 8
    }
});
