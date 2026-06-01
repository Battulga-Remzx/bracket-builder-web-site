const firebaseConfig = {
  apiKey: "AIzaSyBEZeoqYcJi-UnktqZDdsdPjhbv05MLOMQ",
  authDomain: "bracket-builder-nba2k24.firebaseapp.com",
  databaseURL: "https://bracket-builder-nba2k24-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "bracket-builder-nba2k24",
  storageBucket: "bracket-builder-nba2k24.firebasestorage.app",
  messagingSenderId: "272957018370",
  appId: "1:272957018370:web:abf4c3e634f682221df21b",
  measurementId: "G-V68MJTV7H4"
};

firebase.initializeApp(firebaseConfig);
const auth = firebase.auth();
const db = firebase.firestore();
db.enablePersistence().catch(err => console.log('Persistence error:', err));

// ============================================
// GLOBAL STATE
// ============================================
let state = {
    teams: [],
    tournaments: [],
    unassignedPlayers: [],
    currentUser: null,
    currentView: 'dashboard',  // dashboard | teams | leaderboard | stats
    currentTournament: null
};

let listeners = [];

function setState(updater) {
    const newState = typeof updater === 'function' ? updater(state) : updater;
    Object.assign(state, newState);
    listeners.forEach(fn => fn(state));
}

function subscribe(listener) {
    listeners.push(listener);
    return () => { listeners = listeners.filter(l => l !== listener); };
}

function showToast(message, type = 'info') {
    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.style.background = type === 'error' ? 'rgba(255,59,59,0.9)' : type === 'success' ? 'rgba(16,185,129,0.9)' : 'rgba(0,0,0,0.9)';
    toast.innerHTML = message;
    document.body.appendChild(toast);
    setTimeout(() => toast.remove(), 3500);
}

// ============================================
// HELPER: Clean undefined values for Firestore
// ============================================
function cleanForFirestore(obj) {
    if (Array.isArray(obj)) return obj.map(cleanForFirestore);
    if (obj !== null && typeof obj === 'object') {
        const cleaned = {};
        for (const [key, value] of Object.entries(obj)) {
            if (value !== undefined) cleaned[key] = cleanForFirestore(value);
        }
        return cleaned;
    }
    return obj;
}

// ============================================
// ELO CALCULATIONS
// ============================================
function calculateTeamElo(players) {
    if (!players || players.length === 0) return 1000;
    return Math.round(players.reduce((sum, p) => sum + (p.elo || 1000), 0) / players.length);
}

function calculateExpectedScore(ratingA, ratingB) {
    return 1 / (1 + Math.pow(10, (ratingB - ratingA) / 400));
}

function computeNewElos(winnerElo, loserElo, kFactor = 32) {
    const expectedWinner = calculateExpectedScore(winnerElo, loserElo);
    const expectedLoser  = calculateExpectedScore(loserElo, winnerElo);
    return {
        newWinnerElo: Math.round(winnerElo + kFactor * (1 - expectedWinner)),
        newLoserElo:  Math.round(loserElo  + kFactor * (0 - expectedLoser))
    };
}

// ============================================
// RANDOM SCORE GENERATION
// ============================================
function generateRandomScores(teamA, teamB) {
    const playersA = teamA.players || [];
    const playersB = teamB.players || [];
    const count = Math.max(playersA.length, playersB.length, 1);

    const scoresA = {};
    const scoresB = {};
    for (let i = 0; i < count; i++) {
        scoresA[`player${i+1}`] = Math.floor(Math.random() * 31) + 10;
        scoresB[`player${i+1}`] = Math.floor(Math.random() * 31) + 10;
    }

    const eloDiff = (teamA.teamElo || 1000) - (teamB.teamElo || 1000);
    if (Math.abs(eloDiff) > 100) {
        const adv = Math.min(15, Math.floor(Math.abs(eloDiff) / 50));
        const target = eloDiff > 0 ? scoresA : scoresB;
        for (const k of Object.keys(target)) target[k] += adv;
    }

    // Ensure no tie
    const tA = Object.values(scoresA).reduce((s,v) => s+v, 0);
    const tB = Object.values(scoresB).reduce((s,v) => s+v, 0);
    if (tA === tB) scoresA['player1'] = (scoresA['player1'] || 10) + 1;

    return { teamA: scoresA, teamB: scoresB };
}

// ============================================
// BRACKET GENERATION
// ============================================
function cleanTeamSnapshot(team) {
    return {
        id: team.id,
        name: team.name,
        logo: team.logo || '🏀',
        teamElo: team.teamElo || 1000,
        players: (team.players || []).map(p => ({
            id: p.id, name: p.name,
            position: p.position || '', elo: p.elo || 1000
        }))
    };
}

function generateBracket(teamsArray) {
    const sorted = [...teamsArray].sort((a, b) => b.teamElo - a.teamElo);
    let size = 1;
    while (size < sorted.length) size <<= 1;

    let seeds = new Array(size).fill(null);
    let low = 0, high = size - 1;
    for (let i = 0; i < sorted.length; i++) {
        if (i % 2 === 0) seeds[low++] = sorted[i];
        else seeds[high--] = sorted[i];
    }

    let matches = [];
    for (let i = 0; i < size; i += 2) {
        matches.push({
            id: `r0_${i/2}`, round: 0, slot: Math.floor(i/2),
            teamA: seeds[i]   ? cleanTeamSnapshot(seeds[i])   : null,
            teamB: seeds[i+1] ? cleanTeamSnapshot(seeds[i+1]) : null,
            scoreA: 0, scoreB: 0, winner: null, completed: false, playerScores: null
        });
    }

    const totalRounds = Math.log2(size);
    for (let r = 1; r < totalRounds; r++) {
        const matchesInRound = Math.pow(2, totalRounds - r - 1);
        for (let i = 0; i < matchesInRound; i++) {
            matches.push({
                id: `r${r}_${i}`, round: r, slot: i,
                teamA: null, teamB: null, scoreA: 0, scoreB: 0,
                winner: null, completed: false, playerScores: null
            });
        }
    }
    return { rounds: totalRounds, matches };
}

function advanceWinner(matches, currentMatch) {
    const nextRound = currentMatch.round + 1;
    const nextSlot  = Math.floor(currentMatch.slot / 2);
    const nextMatch = matches.find(m => m.round === nextRound && m.slot === nextSlot);
    if (nextMatch) {
        if      (!nextMatch.teamA) nextMatch.teamA = currentMatch.winner;
        else if (!nextMatch.teamB) nextMatch.teamB = currentMatch.winner;
    }
    return matches;
}

// ============================================
// FIRESTORE SUBSCRIPTIONS
// ============================================
function subscribeToTeams() {
    if (!state.currentUser) return;
    db.collection('teams').where('userId', '==', state.currentUser.uid).onSnapshot(snapshot => {
        const teams = [];
        snapshot.forEach(doc => {
            const t = { id: doc.id, ...doc.data() };
            t.teamElo = calculateTeamElo(t.players);
            teams.push(t);
        });
        setState({ teams });
    });
}

function subscribeToUnassignedPlayers() {
    if (!state.currentUser) return;
    db.collection('unassignedPlayers').where('userId', '==', state.currentUser.uid).onSnapshot(snapshot => {
        const players = [];
        snapshot.forEach(doc => players.push({ id: doc.id, ...doc.data() }));
        setState({ unassignedPlayers: players });
    });
}

function subscribeToTournaments() {
    if (!state.currentUser) return;
    db.collection('tournaments').where('userId', '==', state.currentUser.uid).orderBy('createdAt', 'desc').onSnapshot(snapshot => {
        const tournaments = [];
        snapshot.forEach(doc => tournaments.push({ id: doc.id, ...doc.data() }));
        setState({ tournaments });
    });
}

// ============================================
// PLAYER MANAGEMENT
// ============================================
async function removePlayerToUnassigned(teamId, player) {
    if (!confirm(`Move ${player.name} to Unassigned Pool?`)) return;
    try {
        const teamDoc = await db.collection('teams').doc(teamId).get();
        const team = teamDoc.data();
        team.players = team.players.filter(p => p.id !== player.id);
        await db.collection('teams').doc(teamId).update({ players: team.players });
        await db.collection('unassignedPlayers').add(cleanForFirestore({
            originalId: player.id, name: player.name, position: player.position || '',
            elo: player.elo || 1000, wins: player.wins || 0, losses: player.losses || 0,
            userId: state.currentUser.uid, movedFromTeam: team.name,
            movedAt: firebase.firestore.FieldValue.serverTimestamp()
        }));
        showToast(`${player.name} moved to Unassigned Pool`, 'info');
    } catch (e) { showToast(e.message, 'error'); }
}

async function addUnassignedPlayerToTeam(playerId, teamId) {
    if (!teamId) { showToast('Please select a team', 'error'); return; }
    try {
        const playerDoc = await db.collection('unassignedPlayers').doc(playerId).get();
        const player = playerDoc.data();
        const teamDoc = await db.collection('teams').doc(teamId).get();
        const team = teamDoc.data();
        team.players.push(cleanForFirestore({
            id: player.originalId || Date.now().toString(),
            name: player.name, position: player.position || '',
            elo: player.elo || 1000, wins: player.wins || 0, losses: player.losses || 0
        }));
        await db.collection('teams').doc(teamId).update({ players: team.players });
        await db.collection('unassignedPlayers').doc(playerId).delete();
        showToast(`${player.name} added to ${team.name}!`, 'success');
    } catch (e) { showToast(e.message, 'error'); }
}

async function addNewPlayerToUnassigned(playerName, position) {
    if (!playerName?.trim()) { showToast('Player name required', 'error'); return; }
    try {
        await db.collection('unassignedPlayers').add(cleanForFirestore({
            originalId: Date.now().toString(), name: playerName.trim(),
            position: position || 'PG/SG', elo: 1000, wins: 0, losses: 0,
            userId: state.currentUser.uid,
            createdAt: firebase.firestore.FieldValue.serverTimestamp()
        }));
        showToast(`${playerName} added to Unassigned Pool with 1000 ELO!`, 'success');
    } catch (e) { showToast(e.message, 'error'); }
}

async function updateUnassignedPlayerElo(playerId, newElo) {
    if (!newElo) return;
    try {
        await db.collection('unassignedPlayers').doc(playerId).update({ elo: Math.min(3000, Math.max(1, parseInt(newElo))) });
        showToast('Player ELO updated!', 'success');
    } catch (e) { showToast(e.message, 'error'); }
}

async function deleteUnassignedPlayer(playerId) {
    if (!confirm('Remove this player from unassigned pool?')) return;
    try {
        await db.collection('unassignedPlayers').doc(playerId).delete();
        showToast('Player removed', 'info');
    } catch (e) { showToast(e.message, 'error'); }
}

// ============================================
// TEAM MANAGEMENT
// ============================================
async function editTeamName(teamId, newName) {
    if (!newName?.trim()) { showToast('Team name cannot be empty', 'error'); return; }
    try {
        await db.collection('teams').doc(teamId).update({ name: newName.trim() });
    } catch (e) { showToast(e.message, 'error'); }
}

async function updatePlayerElo(teamId, playerId, newElo) {
    try {
        const teamDoc = await db.collection('teams').doc(teamId).get();
        const team = teamDoc.data();
        const idx = team.players.findIndex(p => p.id === playerId);
        if (idx !== -1) {
            team.players[idx].elo = Math.min(3000, Math.max(1, parseInt(newElo)));
            await db.collection('teams').doc(teamId).update({ players: team.players });
            showToast(`ELO updated!`, 'success');
        }
    } catch (e) { showToast(e.message, 'error'); }
}

async function updatePlayerName(teamId, playerId, newName) {
    if (!newName?.trim()) { showToast('Player name cannot be empty', 'error'); return; }
    try {
        const teamDoc = await db.collection('teams').doc(teamId).get();
        const team = teamDoc.data();
        const idx = team.players.findIndex(p => p.id === playerId);
        if (idx !== -1) {
            team.players[idx].name = newName.trim();
            await db.collection('teams').doc(teamId).update({ players: team.players });
        }
    } catch (e) { showToast(e.message, 'error'); }
}

async function deleteTeam(teamId) {
    if (!confirm('Delete this team? All players will become unassigned.')) return;
    try {
        const teamDoc = await db.collection('teams').doc(teamId).get();
        const team = teamDoc.data();
        for (const p of (team.players || [])) {
            await db.collection('unassignedPlayers').add(cleanForFirestore({
                originalId: p.id, name: p.name, position: p.position || '',
                elo: p.elo || 1000, wins: p.wins || 0, losses: p.losses || 0,
                userId: state.currentUser.uid, movedFromTeam: team.name,
                movedAt: firebase.firestore.FieldValue.serverTimestamp()
            }));
        }
        await db.collection('teams').doc(teamId).delete();
        showToast(`Team ${team.name} deleted. Players moved to pool.`, 'info');
    } catch (e) { showToast(e.message, 'error'); }
}

async function addNewTeam(teamName, logo) {
    if (!teamName?.trim()) { showToast('Team name required', 'error'); return; }
    try {
        await db.collection('teams').add(cleanForFirestore({
            name: teamName.trim(), logo: logo || '🏀', players: [],
            wins: 0, losses: 0, streak: 0,
            userId: state.currentUser.uid,
            createdAt: firebase.firestore.FieldValue.serverTimestamp()
        }));
        showToast(`Team ${teamName} created!`, 'success');
    } catch (e) { showToast(e.message, 'error'); }
}

// ============================================
// RESET FUNCTIONS — NEW
// ============================================

// Reset stats of a single team (wins, losses, streak, each player's wins/losses)
// Player ELO хадгалагдана (тийм биш бол resetting ELO too option-той)
async function resetTeamStats(teamId, resetElo = false) {
    const team = state.teams.find(t => t.id === teamId);
    if (!team) return;
    const label = resetElo ? 'stats AND ELO (back to 1000)' : 'stats (W/L/streak only)';
    if (!confirm(`Reset ${team.name} ${label}?`)) return;
    try {
        const updatedPlayers = (team.players || []).map(p => cleanForFirestore({
            ...p, wins: 0, losses: 0,
            elo: resetElo ? 1000 : p.elo
        }));
        await db.collection('teams').doc(teamId).update(cleanForFirestore({
            wins: 0, losses: 0, streak: 0, players: updatedPlayers
        }));
        showToast(`${team.name} stats reset!`, 'success');
    } catch (e) { showToast(e.message, 'error'); }
}

// Reset a single player's stats inside a team
async function resetSinglePlayerStats(teamId, playerId, resetElo = false) {
    try {
        const teamDoc = await db.collection('teams').doc(teamId).get();
        const team = teamDoc.data();
        const idx = team.players.findIndex(p => p.id === playerId);
        if (idx === -1) return;
        const p = team.players[idx];
        if (!confirm(`Reset ${p.name} stats${resetElo ? ' + ELO' : ''}?`)) return;
        team.players[idx] = cleanForFirestore({
            ...p, wins: 0, losses: 0,
            elo: resetElo ? 1000 : p.elo
        });
        await db.collection('teams').doc(teamId).update({ players: team.players });
        showToast(`${p.name} stats reset!`, 'success');
    } catch (e) { showToast(e.message, 'error'); }
}

// Reset all teams' stats at once
async function resetAllTeamStats(resetElo = false) {
    const label = resetElo ? 'ALL teams stats AND ELO' : 'ALL teams stats (W/L only)';
    if (!confirm(`Reset ${label}? This cannot be undone.`)) return;
    try {
        const batch = db.batch();
        for (const team of state.teams) {
            const updatedPlayers = (team.players || []).map(p => cleanForFirestore({
                ...p, wins: 0, losses: 0, elo: resetElo ? 1000 : p.elo
            }));
            batch.update(db.collection('teams').doc(team.id), cleanForFirestore({
                wins: 0, losses: 0, streak: 0, players: updatedPlayers
            }));
        }
        await batch.commit();
        showToast('All team stats reset!', 'success');
    } catch (e) { showToast(e.message, 'error'); }
}

// Reset tournament bracket (regenerate bracket, keep same teams)
async function resetTournament(tournamentId) {
    if (!confirm('Reset this tournament bracket? All match results will be cleared.')) return;
    try {
        const tDoc = await db.collection('tournaments').doc(tournamentId).get();
        const tournament = tDoc.data();
        const teamsData = (tournament.teamIds || []).map(id => {
            const t = state.teams.find(t => t.id === id);
            return t ? cleanTeamSnapshot(t) : null;
        }).filter(Boolean);

        if (teamsData.length < 2) { showToast('Not enough teams found', 'error'); return; }

        const newBracket = generateBracket(teamsData);
        await db.collection('tournaments').doc(tournamentId).update(cleanForFirestore({
            bracket: newBracket, status: 'active', winner: null,
            startedAt: null, completedAt: null
        }));
        showToast('Tournament bracket reset!', 'success');
        viewTournament(tournamentId);
    } catch (e) { showToast(e.message, 'error'); }
}

// Randomize matchups — new random bracket seeding
async function randomizeTournamentMatchups(tournamentId) {
    if (!confirm('Randomize tournament matchups? Teams will be randomly seeded (ignoring ELO).')) return;
    try {
        const tDoc = await db.collection('tournaments').doc(tournamentId).get();
        const tournament = tDoc.data();
        const teamsData = (tournament.teamIds || []).map(id => {
            const t = state.teams.find(t => t.id === id);
            return t ? cleanTeamSnapshot(t) : null;
        }).filter(Boolean);

        if (teamsData.length < 2) { showToast('Not enough teams found', 'error'); return; }

        // Shuffle teams randomly, give them all equal ELO so bracket ignores ranking
        const shuffled = teamsData
            .map(t => ({ ...t, teamElo: 1000 + Math.random() * 0.001 }))
            .sort(() => Math.random() - 0.5);

        const newBracket = generateBracket(shuffled);
        await db.collection('tournaments').doc(tournamentId).update(cleanForFirestore({
            bracket: newBracket, status: 'active', winner: null,
            startedAt: null, completedAt: null
        }));
        showToast('Tournament matchups randomized!', 'success');
        viewTournament(tournamentId);
    } catch (e) { showToast(e.message, 'error'); }
}

// ============================================
// TOURNAMENT OPERATIONS
// ============================================
async function createTournament(name, type, teamIds) {
    if (!name) { showToast('Tournament name required', 'error'); return; }
    if (teamIds.length < 2) { showToast('Select at least 2 teams', 'error'); return; }
    try {
        const teamsData = teamIds.map(id => cleanTeamSnapshot(state.teams.find(t => t.id === id)));
        const bracket = generateBracket(teamsData);
        await db.collection('tournaments').add(cleanForFirestore({
            name, type, teamIds, status: 'active', bracket,
            userId: state.currentUser.uid,
            createdAt: firebase.firestore.FieldValue.serverTimestamp()
        }));
        showToast(`Tournament "${name}" created!`, 'success');
    } catch (e) { showToast(e.message, 'error'); }
}

async function startTournament(tournamentId) {
    try {
        await db.collection('tournaments').doc(tournamentId).update({
            status: 'in_progress',
            startedAt: firebase.firestore.FieldValue.serverTimestamp()
        });
        showToast('Tournament started!', 'success');
        viewTournament(tournamentId);
    } catch (e) { showToast(e.message, 'error'); }
}

async function updateMatchResult(tournamentId, matchId, scores) {
    try {
        const tDoc = await db.collection('tournaments').doc(tournamentId).get();
        const tournament = tDoc.data();
        const bracket = tournament.bracket;

        const matchIndex = bracket.matches.findIndex(m => m.id === matchId);
        if (matchIndex === -1) { showToast('Match not found', 'error'); return; }
        const match = bracket.matches[matchIndex];

        const teamATotal = Object.values(scores.teamA || {}).reduce((s, v) => s + (parseInt(v) || 0), 0);
        const teamBTotal = Object.values(scores.teamB || {}).reduce((s, v) => s + (parseInt(v) || 0), 0);

        if (teamATotal === teamBTotal) { showToast('Tie scores not allowed!', 'error'); return; }

        bracket.matches[matchIndex].scoreA = teamATotal;
        bracket.matches[matchIndex].scoreB = teamBTotal;
        bracket.matches[matchIndex].playerScores = scores;

        const winnerSnap = teamATotal > teamBTotal ? match.teamA : match.teamB;
        const loserSnap  = teamATotal > teamBTotal ? match.teamB : match.teamA;

        bracket.matches[matchIndex].winner = winnerSnap;
        bracket.matches[matchIndex].completed = true;
        bracket.matches = advanceWinner([...bracket.matches], bracket.matches[matchIndex]);

        // Update ELO + stats
        const winnerTeam = state.teams.find(t => t.id === winnerSnap.id);
        const loserTeam  = state.teams.find(t => t.id === loserSnap.id);

        if (winnerTeam && loserTeam) {
            const wP = [...(winnerTeam.players || [])];
            const lP = [...(loserTeam.players || [])];
            const max = Math.min(wP.length, lP.length);
            for (let i = 0; i < max; i++) {
                const { newWinnerElo, newLoserElo } = computeNewElos(wP[i].elo || 1000, lP[i].elo || 1000);
                wP[i] = { ...wP[i], elo: newWinnerElo, wins: (wP[i].wins || 0) + 1 };
                lP[i] = { ...lP[i], elo: newLoserElo, losses: (lP[i].losses || 0) + 1 };
            }
            const wStreak = (winnerTeam.streak || 0) >= 0 ? (winnerTeam.streak || 0) + 1 : 1;
            const lStreak = (loserTeam.streak  || 0) <= 0 ? (loserTeam.streak  || 0) - 1 : -1;
            await db.collection('teams').doc(winnerTeam.id).update(cleanForFirestore({ players: wP, wins: (winnerTeam.wins || 0) + 1, streak: wStreak }));
            await db.collection('teams').doc(loserTeam.id).update(cleanForFirestore({ players: lP, losses: (loserTeam.losses || 0) + 1, streak: lStreak }));
        }

        await db.collection('tournaments').doc(tournamentId).update(cleanForFirestore({ bracket }));
        showToast(`${winnerSnap.name} wins ${teamATotal}-${teamBTotal}!`, 'success');

        const finalMatch = bracket.matches.find(m => m.round === bracket.rounds - 1);
        if (finalMatch?.completed) {
            await db.collection('tournaments').doc(tournamentId).update(cleanForFirestore({
                status: 'completed', winner: finalMatch.winner,
                completedAt: firebase.firestore.FieldValue.serverTimestamp()
            }));
            showToast(`🏆 Champion: ${finalMatch.winner.name}! 🏆`, 'success');
        }
        viewTournament(tournamentId);
    } catch (e) {
        console.error('updateMatchResult error:', e);
        showToast(e.message, 'error');
    }
}

async function randomizeSingleMatch(tournamentId, matchId, teamA, teamB) {
    const scores = generateRandomScores(teamA, teamB);
    await updateMatchResult(tournamentId, matchId, scores);
}

async function autoSimulateTournament(tournamentId) {
    if (!confirm('Auto-simulate all remaining matches with random scores?')) return;
    try {
        const tDoc = await db.collection('tournaments').doc(tournamentId).get();
        const tournament = tDoc.data();
        const bracket = tournament.bracket;

        if (tournament.status === 'active') {
            await db.collection('tournaments').doc(tournamentId).update({
                status: 'in_progress',
                startedAt: firebase.firestore.FieldValue.serverTimestamp()
            });
        }

        for (let round = 0; round < bracket.rounds; round++) {
            const roundMatches = bracket.matches.filter(m => m.round === round && !m.completed && m.teamA && m.teamB);
            for (const match of roundMatches) {
                const tA = state.teams.find(t => t.id === match.teamA.id) || match.teamA;
                const tB = state.teams.find(t => t.id === match.teamB.id) || match.teamB;
                const scores = generateRandomScores(tA, tB);
                const totA = Object.values(scores.teamA).reduce((s, v) => s + v, 0);
                const totB = Object.values(scores.teamB).reduce((s, v) => s + v, 0);
                const winner = totA > totB ? match.teamA : match.teamB;
                const loser  = totA > totB ? match.teamB : match.teamA;

                const idx = bracket.matches.findIndex(m => m.id === match.id);
                bracket.matches[idx] = { ...bracket.matches[idx], scoreA: totA, scoreB: totB, playerScores: scores, winner, completed: true };

                const nextRound = match.round + 1;
                const nextSlot  = Math.floor(match.slot / 2);
                const nextM = bracket.matches.find(m => m.round === nextRound && m.slot === nextSlot);
                if (nextM) {
                    if (!nextM.teamA) nextM.teamA = winner;
                    else if (!nextM.teamB) nextM.teamB = winner;
                }

                const wTeam = state.teams.find(t => t.id === winner.id);
                const lTeam = state.teams.find(t => t.id === loser.id);
                if (wTeam && lTeam) {
                    const wP = [...(wTeam.players || [])];
                    const lP = [...(lTeam.players || [])];
                    const max = Math.min(wP.length, lP.length);
                    for (let i = 0; i < max; i++) {
                        const { newWinnerElo, newLoserElo } = computeNewElos(wP[i].elo || 1000, lP[i].elo || 1000);
                        wP[i] = { ...wP[i], elo: newWinnerElo, wins: (wP[i].wins || 0) + 1 };
                        lP[i] = { ...lP[i], elo: newLoserElo, losses: (lP[i].losses || 0) + 1 };
                    }
                    const wStreak = (wTeam.streak || 0) >= 0 ? (wTeam.streak || 0) + 1 : 1;
                    const lStreak = (lTeam.streak  || 0) <= 0 ? (lTeam.streak  || 0) - 1 : -1;
                    await db.collection('teams').doc(wTeam.id).update(cleanForFirestore({ players: wP, wins: (wTeam.wins || 0) + 1, streak: wStreak }));
                    await db.collection('teams').doc(lTeam.id).update(cleanForFirestore({ players: lP, losses: (lTeam.losses || 0) + 1, streak: lStreak }));
                }
            }
        }

        const finalMatch = bracket.matches.find(m => m.round === bracket.rounds - 1);
        const upd = { bracket };
        if (finalMatch?.completed) {
            upd.status = 'completed';
            upd.winner = finalMatch.winner;
            upd.completedAt = firebase.firestore.FieldValue.serverTimestamp();
        }
        await db.collection('tournaments').doc(tournamentId).update(cleanForFirestore(upd));
        showToast(finalMatch?.completed ? `🏆 Champion: ${finalMatch.winner.name}!` : 'Simulation done!', 'success');
        viewTournament(tournamentId);
    } catch (e) {
        console.error(e);
        showToast(e.message, 'error');
    }
}

async function deleteTournament(tournamentId) {
    if (!confirm('Delete tournament?')) return;
    try {
        await db.collection('tournaments').doc(tournamentId).delete();
        showToast('Tournament deleted', 'info');
    } catch (e) { showToast(e.message, 'error'); }
}

// ============================================
// AUTHENTICATION
// ============================================
async function login(email, password) {
    try {
        await auth.signInWithEmailAndPassword(email, password);
        showToast('Login successful!', 'success');
        return true;
    } catch (e) { showToast(e.message, 'error'); return false; }
}

async function register(email, password, username) {
    try {
        const result = await auth.createUserWithEmailAndPassword(email, password);
        await result.user.updateProfile({ displayName: username });
        await db.collection('users').doc(result.user.uid).set(cleanForFirestore({
            username, email, role: 'admin',
            createdAt: firebase.firestore.FieldValue.serverTimestamp()
        }));
        showToast('Registration successful!', 'success');
        return true;
    } catch (e) { showToast(e.message, 'error'); return false; }
}

async function logout() {
    await auth.signOut();
    setState({ currentUser: null, teams: [], tournaments: [], unassignedPlayers: [] });
    showToast('Logged out', 'info');
}

// ============================================
// VIEW FUNCTIONS
// ============================================
function viewTournament(tournamentId) {
    state.currentTournament = tournamentId;
    state.currentView = 'tournament';
    renderApp();
}
function backToDashboard() {
    state.currentTournament = null;
    state.currentView = 'dashboard';
    renderApp();
}
function switchView(view) {
    state.currentView = view;
    renderApp();
}

// ============================================
// LEADERBOARD HELPERS
// ============================================
function getAllPlayers() {
    const players = [];
    for (const team of state.teams) {
        for (const p of (team.players || [])) {
            players.push({
                ...p,
                teamName: team.name,
                teamLogo: team.logo,
                teamId: team.id,
                winRate: (p.wins || 0) + (p.losses || 0) > 0
                    ? Math.round((p.wins || 0) / ((p.wins || 0) + (p.losses || 0)) * 100)
                    : 0
            });
        }
    }
    return players;
}

// ============================================
// RENDER: LEADERBOARD PAGE — NEW
// ============================================
function renderLeaderboard() {
    const allPlayers = getAllPlayers();
    const sortedByElo  = [...allPlayers].sort((a, b) => (b.elo || 1000) - (a.elo || 1000));
    const sortedByWins = [...allPlayers].sort((a, b) => (b.wins || 0) - (a.wins || 0));
    const sortedByWR   = [...allPlayers].filter(p => (p.wins||0)+(p.losses||0) >= 3)
                                        .sort((a, b) => b.winRate - a.winRate);

    const sortedTeams  = [...state.teams].sort((a, b) => (b.teamElo || 1000) - (a.teamElo || 1000));

    const posColor = { 'PG/SG': '#00d4ff', 'Wing': '#a855f7', 'Big': '#fbbf24' };

    const renderPlayerTable = (players, showRank = true) => {
        if (players.length === 0) return '<p style="color:#64748b;text-align:center;padding:20px;">No data yet</p>';
        return `<div class="table-container"><table class="data-table">
            <thead><tr>
                ${showRank ? '<th>Rank</th>' : ''}
                <th>Player</th><th>Team</th><th>ELO</th><th>W</th><th>L</th><th>Win%</th>
            </tr></thead>
            <tbody>${players.slice(0, 20).map((p, i) => `
                <tr>
                    ${showRank ? `<td class="${i===0?'rank-1':i===1?'rank-2':i===2?'rank-3':''}">#${i+1}</td>` : ''}
                    <td>
                        <span style="color:${posColor[p.position]||'#94a3b8'};font-size:10px;font-weight:bold;margin-right:6px;">${p.position||'-'}</span>
                        <strong>${p.name}</strong>
                    </td>
                    <td><span style="font-size:14px;">${p.teamLogo}</span> ${p.teamName}</td>
                    <td style="color:#00d4ff;font-weight:bold;">${p.elo || 1000}</td>
                    <td style="color:#10b981;">${p.wins || 0}</td>
                    <td style="color:#ef4444;">${p.losses || 0}</td>
                    <td>
                        <div style="display:flex;align-items:center;gap:6px;">
                            <div style="width:50px;height:6px;background:rgba(255,255,255,0.1);border-radius:3px;overflow:hidden;">
                                <div style="width:${p.winRate}%;height:100%;background:${p.winRate>=60?'#10b981':p.winRate>=40?'#fbbf24':'#ef4444'};border-radius:3px;"></div>
                            </div>
                            <span style="font-size:11px;">${p.winRate}%</span>
                        </div>
                    </td>
                </tr>`).join('')}
            </tbody>
        </table></div>`;
    };

    return `<div class="container">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:24px;flex-wrap:wrap;gap:15px;">
            <h1><i class="fas fa-medal" style="color:#fbbf24;"></i> Player Leaderboard</h1>
            <div style="display:flex;gap:10px;flex-wrap:wrap;">
                <button onclick="switchView('dashboard')" class="btn-secondary"><i class="fas fa-home"></i> Dashboard</button>
                <button onclick="showResetStatsModal()" class="btn-danger" style="background:rgba(239,68,68,0.2);border:1px solid #ef4444;">
                    <i class="fas fa-undo"></i> Reset Stats
                </button>
            </div>
        </div>

        <!-- Summary cards -->
        <div class="stats-grid" style="margin-bottom:24px;">
            <div class="stat-card">
                <div class="stat-icon">👑</div>
                <div class="stat-value" style="font-size:14px;">${sortedByElo[0]?.name || '-'}</div>
                <div class="stat-label">Top ELO Player</div>
                <div style="color:#00d4ff;font-weight:bold;">${sortedByElo[0]?.elo || '-'}</div>
            </div>
            <div class="stat-card">
                <div class="stat-icon">🏆</div>
                <div class="stat-value" style="font-size:14px;">${sortedByWins[0]?.name || '-'}</div>
                <div class="stat-label">Most Wins</div>
                <div style="color:#10b981;font-weight:bold;">${sortedByWins[0]?.wins || 0} wins</div>
            </div>
            <div class="stat-card">
                <div class="stat-icon">📊</div>
                <div class="stat-value" style="font-size:14px;">${sortedByWR[0]?.name || '-'}</div>
                <div class="stat-label">Best Win Rate</div>
                <div style="color:#a855f7;font-weight:bold;">${sortedByWR[0]?.winRate || 0}%</div>
            </div>
            <div class="stat-card">
                <div class="stat-icon">👥</div>
                <div class="stat-value">${allPlayers.length}</div>
                <div class="stat-label">Total Players</div>
            </div>
        </div>

        <!-- Tabs -->
        <div style="display:flex;gap:8px;margin-bottom:16px;border-bottom:1px solid rgba(255,255,255,0.1);padding-bottom:12px;flex-wrap:wrap;">
            <button onclick="setLBTab('elo')" id="lb-tab-elo" class="btn-primary" style="font-size:12px;padding:6px 14px;">
                <i class="fas fa-chart-line"></i> ELO Ranking
            </button>
            <button onclick="setLBTab('wins')" id="lb-tab-wins" class="btn-secondary" style="font-size:12px;padding:6px 14px;">
                <i class="fas fa-trophy"></i> Most Wins
            </button>
            <button onclick="setLBTab('wr')" id="lb-tab-wr" class="btn-secondary" style="font-size:12px;padding:6px 14px;">
                <i class="fas fa-percentage"></i> Win Rate
            </button>
            <button onclick="setLBTab('teams')" id="lb-tab-teams" class="btn-secondary" style="font-size:12px;padding:6px 14px;">
                <i class="fas fa-users"></i> Team Rankings
            </button>
            <button onclick="setLBTab('pos')" id="lb-tab-pos" class="btn-secondary" style="font-size:12px;padding:6px 14px;">
                <i class="fas fa-basketball-ball"></i> By Position
            </button>
        </div>

        <!-- ELO Tab -->
        <div id="lb-panel-elo">
            <div class="glass-card" style="padding:20px;">
                <h3 style="margin-bottom:15px;color:#00d4ff;"><i class="fas fa-chart-line"></i> ELO Rankings</h3>
                ${renderPlayerTable(sortedByElo)}
            </div>
        </div>

        <!-- Wins Tab -->
        <div id="lb-panel-wins" style="display:none;">
            <div class="glass-card" style="padding:20px;">
                <h3 style="margin-bottom:15px;color:#10b981;"><i class="fas fa-trophy"></i> Most Wins</h3>
                ${renderPlayerTable(sortedByWins)}
            </div>
        </div>

        <!-- Win Rate Tab -->
        <div id="lb-panel-wr" style="display:none;">
            <div class="glass-card" style="padding:20px;">
                <h3 style="margin-bottom:15px;color:#a855f7;"><i class="fas fa-percentage"></i> Win Rate (min 3 games)</h3>
                ${renderPlayerTable(sortedByWR)}
            </div>
        </div>

        <!-- Team Rankings Tab -->
        <div id="lb-panel-teams" style="display:none;">
            <div class="glass-card" style="padding:20px;">
                <h3 style="margin-bottom:15px;color:#fbbf24;"><i class="fas fa-users"></i> Team Rankings</h3>
                <div class="table-container"><table class="data-table">
                    <thead><tr><th>Rank</th><th>Team</th><th>ELO</th><th>W</th><th>L</th><th>Win%</th><th>Streak</th><th>Players</th><th>Reset</th></tr></thead>
                    <tbody>${sortedTeams.map((t, i) => {
                        const total = (t.wins || 0) + (t.losses || 0);
                        const wr = total > 0 ? Math.round((t.wins || 0) / total * 100) : 0;
                        const streak = t.streak || 0;
                        const streakStr = streak > 0 ? `<span style="color:#10b981;">W${streak}</span>` : streak < 0 ? `<span style="color:#ef4444;">L${Math.abs(streak)}</span>` : '-';
                        return `<tr>
                            <td class="${i===0?'rank-1':i===1?'rank-2':i===2?'rank-3':''}">#${i+1}</td>
                            <td><span style="font-size:20px;">${t.logo}</span> <strong>${t.name}</strong></td>
                            <td style="color:#00d4ff;font-weight:bold;">${t.teamElo || 1000}</td>
                            <td style="color:#10b981;">${t.wins || 0}</td>
                            <td style="color:#ef4444;">${t.losses || 0}</td>
                            <td>${wr}%</td>
                            <td>${streakStr}</td>
                            <td>${t.players?.length || 0}</td>
                            <td>
                                <button onclick="showTeamResetModal('${t.id}')" class="btn-danger" style="padding:3px 8px;font-size:11px;">
                                    <i class="fas fa-undo"></i>
                                </button>
                            </td>
                        </tr>`;
                    }).join('')}</tbody>
                </table></div>
            </div>
        </div>

        <!-- By Position Tab -->
        <div id="lb-panel-pos" style="display:none;">
            ${['PG/SG', 'Wing', 'Big'].map(pos => {
                const posPl = [...allPlayers].filter(p => p.position === pos).sort((a,b) => (b.elo||1000) - (a.elo||1000));
                return `<div class="glass-card" style="padding:20px;margin-bottom:16px;">
                    <h3 style="margin-bottom:15px;color:${posColor[pos]};"><i class="fas fa-user"></i> ${pos}</h3>
                    ${renderPlayerTable(posPl)}
                </div>`;
            }).join('')}
        </div>

    </div>`;
}

function setLBTab(tab) {
    const tabs = ['elo', 'wins', 'wr', 'teams', 'pos'];
    tabs.forEach(t => {
        const btn = document.getElementById(`lb-tab-${t}`);
        const panel = document.getElementById(`lb-panel-${t}`);
        if (btn)   { btn.className   = t === tab ? 'btn-primary' : 'btn-secondary'; btn.style.fontSize = '12px'; btn.style.padding = '6px 14px'; }
        if (panel) panel.style.display = t === tab ? 'block' : 'none';
    });
}

// ============================================
// RENDER: STATS RESET MODAL — NEW
// ============================================
function showResetStatsModal() {
    const modal = document.createElement('div');
    modal.className = 'modal-overlay';
    modal.innerHTML = `
        <div class="modal-content" style="max-width:500px;">
            <h2><i class="fas fa-undo" style="color:#ef4444;"></i> Reset Stats</h2>
            <p style="color:#94a3b8;margin-bottom:20px;">Choose what to reset. ELO reset will return all values to 1000.</p>

            <div style="display:flex;flex-direction:column;gap:12px;">
                <div class="glass-card" style="padding:15px;">
                    <h4 style="color:#fbbf24;margin-bottom:8px;">🏆 All Teams</h4>
                    <p style="font-size:12px;color:#64748b;margin-bottom:10px;">Reset W/L/Streak for all teams and players</p>
                    <div style="display:flex;gap:8px;">
                        <button onclick="resetAllTeamStats(false);document.querySelector('.modal-overlay').remove();" class="btn-warning" style="flex:1;">
                            <i class="fas fa-undo"></i> Reset W/L Only
                        </button>
                        <button onclick="resetAllTeamStats(true);document.querySelector('.modal-overlay').remove();" class="btn-danger" style="flex:1;">
                            <i class="fas fa-fire"></i> Reset W/L + ELO
                        </button>
                    </div>
                </div>

                <div class="glass-card" style="padding:15px;">
                    <h4 style="color:#a855f7;margin-bottom:8px;">👤 Single Team</h4>
                    <p style="font-size:12px;color:#64748b;margin-bottom:10px;">Select a team to reset</p>
                    <select id="reset-team-select" class="select-modern" style="margin-bottom:10px;">
                        <option value="">Select team...</option>
                        ${state.teams.map(t => `<option value="${t.id}">${t.logo} ${t.name}</option>`).join('')}
                    </select>
                    <div style="display:flex;gap:8px;">
                        <button onclick="const id=document.getElementById('reset-team-select').value;if(id){resetTeamStats(id,false);document.querySelector('.modal-overlay').remove();}" class="btn-warning" style="flex:1;">
                            <i class="fas fa-undo"></i> W/L Only
                        </button>
                        <button onclick="const id=document.getElementById('reset-team-select').value;if(id){resetTeamStats(id,true);document.querySelector('.modal-overlay').remove();}" class="btn-danger" style="flex:1;">
                            <i class="fas fa-fire"></i> W/L + ELO
                        </button>
                    </div>
                </div>
            </div>

            <button onclick="document.querySelector('.modal-overlay').remove()" class="btn-secondary" style="margin-top:15px;width:100%;">Cancel</button>
        </div>`;
    document.body.appendChild(modal);
}

function showTeamResetModal(teamId) {
    const team = state.teams.find(t => t.id === teamId);
    if (!team) return;
    const modal = document.createElement('div');
    modal.className = 'modal-overlay';
    modal.innerHTML = `
        <div class="modal-content" style="max-width:480px;">
            <h2><i class="fas fa-undo" style="color:#ef4444;"></i> Reset: ${team.logo} ${team.name}</h2>

            <div style="display:flex;flex-direction:column;gap:12px;margin:20px 0;">
                <div class="glass-card" style="padding:15px;">
                    <h4 style="color:#fbbf24;margin-bottom:8px;">Team Stats</h4>
                    <div style="display:flex;gap:8px;">
                        <button onclick="resetTeamStats('${team.id}',false);document.querySelector('.modal-overlay').remove();" class="btn-warning" style="flex:1;">
                            Reset W/L Only
                        </button>
                        <button onclick="resetTeamStats('${team.id}',true);document.querySelector('.modal-overlay').remove();" class="btn-danger" style="flex:1;">
                            Reset W/L + ELO
                        </button>
                    </div>
                </div>

                <div class="glass-card" style="padding:15px;">
                    <h4 style="color:#a855f7;margin-bottom:8px;">Individual Player</h4>
                    ${(team.players || []).map(p => `
                        <div style="display:flex;align-items:center;justify-content:space-between;padding:8px;border-bottom:1px solid rgba(255,255,255,0.05);">
                            <div>
                                <strong>${p.name}</strong>
                                <span style="font-size:11px;color:#64748b;margin-left:8px;">ELO:${p.elo} W:${p.wins||0} L:${p.losses||0}</span>
                            </div>
                            <div style="display:flex;gap:4px;">
                                <button onclick="resetSinglePlayerStats('${team.id}','${p.id}',false);document.querySelector('.modal-overlay').remove();" class="btn-warning" style="padding:3px 8px;font-size:11px;">W/L</button>
                                <button onclick="resetSinglePlayerStats('${team.id}','${p.id}',true);document.querySelector('.modal-overlay').remove();" class="btn-danger" style="padding:3px 8px;font-size:11px;">+ELO</button>
                            </div>
                        </div>`).join('')}
                </div>
            </div>

            <button onclick="document.querySelector('.modal-overlay').remove()" class="btn-secondary" style="width:100%;">Cancel</button>
        </div>`;
    document.body.appendChild(modal);
}

// ============================================
// RENDER: UNASSIGNED POOL
// ============================================
function renderUnassignedPool() {
    if (state.unassignedPlayers.length === 0) {
        return `<div class="glass-card unassigned-pool" style="padding:20px;margin-bottom:30px;">
            <div class="pool-header">
                <div class="pool-title"><i class="fas fa-user-graduate"></i> Unassigned Players Pool</div>
                <div class="pool-count">0 players</div>
            </div>
            <p style="text-align:center;padding:30px;color:#64748b;">No free agents yet.</p>
            <button onclick="showAddUnassignedPlayerModal()" class="btn-secondary" style="margin-top:0;width:100%;">
                <i class="fas fa-plus"></i> Add First Player (1000 ELO)
            </button>
        </div>`;
    }
    return `<div class="glass-card unassigned-pool" style="padding:20px;margin-bottom:30px;">
        <div class="pool-header">
            <div class="pool-title"><i class="fas fa-user-graduate"></i> Unassigned Players Pool</div>
            <div class="pool-count">${state.unassignedPlayers.length} players</div>
        </div>
        <div class="unassigned-players-list">
            ${state.unassignedPlayers.map(player => `
                <div class="unassigned-player">
                    <div class="unassigned-player-info">
                        <span class="unassigned-player-name">${player.name}</span>
                        <span class="unassigned-player-elo">ELO: ${player.elo}</span>
                        <span class="unassigned-player-position position-${player.position==='PG/SG'?'pg':player.position==='Wing'?'wing':'big'}">${player.position}</span>
                        <span style="font-size:11px;color:#64748b;">W:${player.wins||0} L:${player.losses||0}</span>
                    </div>
                    <div class="unassigned-player-actions">
                        <select id="team-select-${player.id}" class="select-team-dropdown" style="padding:4px 8px;">
                            <option value="">Select Team...</option>
                            ${state.teams.map(t => `<option value="${t.id}">${t.logo} ${t.name}</option>`).join('')}
                        </select>
                        <button onclick="addUnassignedPlayerToTeam('${player.id}',document.getElementById('team-select-${player.id}').value)" class="btn-gold" style="padding:4px 12px;">
                            <i class="fas fa-user-plus"></i> Add
                        </button>
                        <button onclick="updateUnassignedPlayerElo('${player.id}',prompt('New ELO for ${player.name}:',${player.elo}))" class="btn-secondary" style="padding:4px 8px;">
                            <i class="fas fa-edit"></i>
                        </button>
                        <button onclick="deleteUnassignedPlayer('${player.id}')" class="btn-danger" style="padding:4px 8px;">
                            <i class="fas fa-trash"></i>
                        </button>
                    </div>
                </div>`).join('')}
        </div>
        <button onclick="showAddUnassignedPlayerModal()" class="btn-secondary" style="margin-top:15px;width:100%;">
            <i class="fas fa-plus"></i> Add New Player to Pool (1000 ELO)
        </button>
    </div>`;
}

// ============================================
// RENDER: TEAM MANAGER
// ============================================
function renderTeamManager() {
    const sortedTeams = [...state.teams].sort((a, b) => (b.teamElo||0) - (a.teamElo||0));
    return `<div class="container">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:20px;flex-wrap:wrap;gap:15px;">
            <h1><i class="fas fa-users" style="color:#00d4ff;"></i> Team & Player Manager</h1>
            <button onclick="showAddTeamModal()" class="btn-primary"><i class="fas fa-plus"></i> Add New Team</button>
        </div>
        <p style="color:#94a3b8;margin-bottom:20px;">Team ELO = Average of all players' ELO</p>
        ${renderUnassignedPool()}
        ${sortedTeams.length === 0 ? `
            <div class="glass-card" style="padding:40px;text-align:center;">
                <h3>No Teams Yet</h3>
                <p style="color:#94a3b8;margin-bottom:20px;">Create your first team, then add players!</p>
                <button onclick="showAddTeamModal()" class="btn-primary"><i class="fas fa-plus"></i> Create Team</button>
            </div>` :
            sortedTeams.map(team => `
            <div class="team-card">
                <div class="team-header">
                    <div style="display:flex;align-items:center;gap:15px;">
                        <span style="font-size:32px;">${team.logo||'🏀'}</span>
                        <input type="text" value="${team.name}" class="team-name-input"
                            onblur="editTeamName('${team.id}',this.value)"
                            style="font-size:20px;font-weight:bold;background:rgba(0,0,0,0.3);border:1px solid #00d4ff;border-radius:8px;padding:5px 10px;color:white;">
                    </div>
                    <div style="display:flex;align-items:center;gap:10px;">
                        <div class="team-elo">ELO: ${team.teamElo||1000}</div>
                        <button onclick="showTeamResetModal('${team.id}')" class="btn-danger" style="padding:4px 10px;font-size:11px;">
                            <i class="fas fa-undo"></i> Reset
                        </button>
                    </div>
                </div>
                <div class="players-list">
                    <h4 style="margin-bottom:10px;color:#a855f7;"><i class="fas fa-basketball-ball"></i> Players (${team.players?.length||0})</h4>
                    ${(team.players||[]).map(player => `
                        <div class="player-row">
                            <div class="player-info">
                                <input type="text" value="${player.name}" class="player-name-input"
                                    style="background:rgba(0,0,0,0.3);border:1px solid #64748b;border-radius:6px;padding:5px 10px;color:white;min-width:150px;"
                                    onblur="updatePlayerName('${team.id}','${player.id}',this.value)">
                                <span class="position-badge position-${player.position==='PG/SG'?'pg':player.position==='Wing'?'wing':'big'}">${player.position}</span>
                                <input type="number" value="${player.elo}" class="player-elo-input"
                                    onchange="updatePlayerElo('${team.id}','${player.id}',this.value)"
                                    style="width:80px;background:rgba(0,0,0,0.5);border:1px solid #00d4ff;border-radius:6px;padding:4px 8px;color:white;text-align:center;">
                                <span class="player-stats">W:${player.wins||0} L:${player.losses||0}</span>
                            </div>
                            <div class="player-actions" style="display:flex;gap:4px;">
                                <button onclick="resetSinglePlayerStats('${team.id}','${player.id}',false)" class="btn-warning" style="padding:3px 6px;font-size:11px;" title="Reset W/L">
                                    <i class="fas fa-undo"></i>
                                </button>
                                <button onclick="removePlayerToUnassigned('${team.id}',${JSON.stringify(player).replace(/"/g,'&quot;')})" class="btn-warning" style="padding:4px 8px;">
                                    <i class="fas fa-user-minus"></i> Remove
                                </button>
                            </div>
                        </div>`).join('')}
                    <button onclick="showAddPlayerToTeamModal('${team.id}')" class="btn-secondary" style="margin-top:10px;width:100%;">
                        <i class="fas fa-plus"></i> Add Player from Free Agent Pool
                    </button>
                </div>
                <div style="margin-top:15px;padding-top:15px;border-top:1px solid rgba(255,255,255,0.1);display:flex;justify-content:flex-end;">
                    <button onclick="deleteTeam('${team.id}')" class="btn-danger"><i class="fas fa-trash"></i> Delete Team</button>
                </div>
            </div>`).join('')
        }
        <button onclick="switchView('dashboard')" class="btn-secondary" style="margin-top:20px;"><i class="fas fa-arrow-left"></i> Back</button>
    </div>`;
}

// ============================================
// RENDER: DASHBOARD
// ============================================
function renderDashboard() {
    const sortedTeams = [...state.teams].sort((a, b) => (b.teamElo||0) - (a.teamElo||0));
    const topTeams = sortedTeams.slice(0, 5);
    const totalPlayers = state.teams.reduce((s, t) => s + (t.players?.length||0), 0);
    const activeTournaments = state.tournaments.filter(t => t.status !== 'completed');
    const allPlayers = getAllPlayers();
    const topPlayer = allPlayers.sort((a,b) => (b.elo||1000) - (a.elo||1000))[0];

    return `<div class="online-status"><i class="fas fa-cloud-upload-alt"></i> Cloud Sync</div>
    <div class="container">
        <div class="stats-grid">
            <div class="stat-card"><div class="stat-icon">🏀</div><div class="stat-value">${state.teams.length}</div><div class="stat-label">Teams</div></div>
            <div class="stat-card"><div class="stat-icon">👥</div><div class="stat-value">${totalPlayers}</div><div class="stat-label">Players</div></div>
            <div class="stat-card"><div class="stat-icon">📦</div><div class="stat-value">${state.unassignedPlayers.length}</div><div class="stat-label">Free Agents</div></div>
            <div class="stat-card"><div class="stat-icon">🏆</div><div class="stat-value">${state.tournaments.length}</div><div class="stat-label">Tournaments</div></div>
        </div>

        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(450px,1fr));gap:24px;margin-bottom:24px;">
            <div class="glass-card" style="padding:20px;">
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:15px;">
                    <h2><i class="fas fa-chart-line" style="color:#00d4ff;"></i> Top ELO Teams</h2>
                    <button onclick="switchView('leaderboard')" class="btn-secondary" style="padding:5px 12px;font-size:12px;">
                        <i class="fas fa-medal"></i> Full Leaderboard
                    </button>
                </div>
                ${topTeams.length === 0 ?
                    '<p style="text-align:center;padding:40px;color:#64748b;">No teams yet.</p>' :
                    `<div class="table-container"><table class="data-table">
                        <thead><tr><th>Rank</th><th>Team</th><th>ELO</th><th>W/L</th><th>Top Player</th></tr></thead>
                        <tbody>${topTeams.map((t, i) => {
                            const best = (t.players||[]).reduce((m,p) => p.elo>(m?.elo||0)?p:m, null);
                            return `<tr>
                                <td class="${i===0?'rank-1':i===1?'rank-2':i===2?'rank-3':''}">#${i+1}</td>
                                <td><span style="font-size:18px;">${t.logo}</span> ${t.name}</td>
                                <td style="color:#00d4ff;font-weight:bold;">${t.teamElo||1000}</td>
                                <td>${t.wins||0}-${t.losses||0}</td>
                                <td>${best?.name||'-'} (${best?.elo||1000})</td>
                            </tr>`;
                        }).join('')}</tbody>
                    </table></div>`
                }
                ${topPlayer ? `<div style="margin-top:12px;padding:10px;background:rgba(0,212,255,0.08);border-radius:8px;border-left:3px solid #00d4ff;">
                    <span style="font-size:11px;color:#64748b;">TOP PLAYER</span><br>
                    <strong>${topPlayer.name}</strong>
                    <span style="color:#00d4ff;margin-left:8px;">${topPlayer.elo} ELO</span>
                    <span style="color:#64748b;font-size:11px;margin-left:8px;">${topPlayer.teamLogo} ${topPlayer.teamName}</span>
                </div>` : ''}
            </div>

            <div class="glass-card" style="padding:20px;">
                <h2><i class="fas fa-trophy" style="color:#fbbf24;"></i> Tournaments</h2>
                ${activeTournaments.length === 0 ?
                    '<p style="text-align:center;padding:40px;color:#64748b;">No active tournaments.</p>' :
                    activeTournaments.map(t => `
                        <div style="margin-bottom:12px;display:flex;justify-content:space-between;align-items:center;padding:12px;background:rgba(0,0,0,0.3);border-radius:12px;">
                            <div>
                                <strong>${t.name}</strong><br>
                                <small style="color:#64748b;">${t.type} | ${t.teamIds?.length||0} teams | ${t.status==='completed'?'✅ Done':t.status==='in_progress'?'🟢 Live':'⚪ Ready'}</small>
                            </div>
                            <div style="display:flex;gap:6px;">
                                <button onclick="viewTournament('${t.id}')" class="btn-primary" style="padding:5px 12px;">View</button>
                                <button onclick="deleteTournament('${t.id}')" class="btn-danger" style="padding:5px 12px;">Del</button>
                            </div>
                        </div>`).join('')
                }
                ${state.teams.length >= 2 ?
                    `<button onclick="showCreateTournamentModal()" class="btn-primary" style="margin-top:20px;width:100%;"><i class="fas fa-plus"></i> Create Tournament</button>` :
                    `<button disabled class="btn-secondary" style="margin-top:20px;width:100%;opacity:0.5;">Need at least 2 teams</button>`
                }
            </div>
        </div>

        <div class="glass-card" style="padding:20px;">
            <h2><i class="fas fa-bolt" style="color:#a855f7;"></i> Quick Actions</h2>
            <div style="display:flex;gap:12px;flex-wrap:wrap;margin-top:15px;">
                <button onclick="switchView('teams')" class="btn-primary"><i class="fas fa-edit"></i> Manage Teams</button>
                <button onclick="switchView('leaderboard')" class="btn-primary" style="background:linear-gradient(135deg,#fbbf24,#d97706);"><i class="fas fa-medal"></i> Leaderboard</button>
                <button onclick="showCreateTournamentModal()" class="btn-secondary" ${state.teams.length<2?'disabled style="opacity:0.5;"':''}><i class="fas fa-trophy"></i> Create Tournament</button>
                <button onclick="showAddTeamModal()" class="btn-secondary"><i class="fas fa-plus"></i> Add Team</button>
                <button onclick="showAddUnassignedPlayerModal()" class="btn-secondary"><i class="fas fa-user-plus"></i> Add Free Agent</button>
                <button onclick="showResetStatsModal()" class="btn-danger" style="background:rgba(239,68,68,0.2);border:1px solid rgba(239,68,68,0.4);"><i class="fas fa-undo"></i> Reset Stats</button>
            </div>
        </div>
    </div>`;
}

// ============================================
// RENDER: TOURNAMENT BRACKET
// ============================================
function renderTournamentBracket() {
    const tournament = state.tournaments.find(t => t.id === state.currentTournament);
    if (!tournament) return '<div class="container"><p>Tournament not found</p></div>';
    const bracket = tournament.bracket;
    if (!bracket) return '<div class="container"><p>Loading...</p></div>';

    const roundNames = ['Round 1','Quarter Finals','Semi Finals','Finals','Grand Final'];
    const matchesByRound = {};
    for (let r = 0; r < bracket.rounds; r++) {
        matchesByRound[r] = bracket.matches.filter(m => m.round === r);
    }

    let bracketHtml = '<div class="bracket-container">';
    for (let r = 0; r < bracket.rounds; r++) {
        bracketHtml += `<div class="round-column"><div class="round-title">${roundNames[r]||`Round ${r+1}`}</div>`;
        for (const match of matchesByRound[r]) {
            const ps = match.playerScores;
            const safeA = JSON.stringify(cleanTeamSnapshot(match.teamA||{id:'',name:'TBD',logo:'❓',teamElo:1000,players:[]})).replace(/"/g,'&quot;');
            const safeB = JSON.stringify(cleanTeamSnapshot(match.teamB||{id:'',name:'TBD',logo:'❓',teamElo:1000,players:[]})).replace(/"/g,'&quot;');

            bracketHtml += `<div class="match-card">
                <div class="match-row">
                    <div class="team-name">
                        <span class="team-logo">${match.teamA?.logo||'❓'}</span>
                        <span ${match.winner?.id===match.teamA?.id?'class="winner-highlight"':''}>${match.teamA?.name||'TBD'}</span>
                    </div>
                    <span class="match-score-small">${match.scoreA}</span>
                </div>`;
            if (match.teamA?.players?.length > 0) {
                bracketHtml += `<div class="player-scores" style="font-size:10px;color:${ps?'#00d4ff':'#64748b'};margin-left:28px;margin-bottom:4px;">`;
                match.teamA.players.forEach((p,i) => { bracketHtml += `<span style="display:inline-block;margin-right:8px;">${p.name}: ${ps?.teamA?.[`player${i+1}`]??'--'}</span>`; });
                bracketHtml += `</div>`;
            }
            bracketHtml += `<div class="match-row">
                    <div class="team-name">
                        <span class="team-logo">${match.teamB?.logo||'❓'}</span>
                        <span ${match.winner?.id===match.teamB?.id?'class="winner-highlight"':''}>${match.teamB?.name||'TBD'}</span>
                    </div>
                    <span class="match-score-small">${match.scoreB}</span>
                </div>`;
            if (match.teamB?.players?.length > 0) {
                bracketHtml += `<div class="player-scores" style="font-size:10px;color:${ps?'#a855f7':'#64748b'};margin-left:28px;margin-bottom:4px;">`;
                match.teamB.players.forEach((p,i) => { bracketHtml += `<span style="display:inline-block;margin-right:8px;">${p.name}: ${ps?.teamB?.[`player${i+1}`]??'--'}</span>`; });
                bracketHtml += `</div>`;
            }
            if (!match.completed && match.teamA && match.teamB) {
                bracketHtml += `<div style="display:flex;gap:8px;margin-top:10px;">
                    <button onclick="showSetScoreModal('${state.currentTournament}','${match.id}',${safeA},${safeB})"
                        style="flex:1;background:linear-gradient(135deg,#00d4ff,#7c3aed);border:none;padding:6px;border-radius:8px;color:white;cursor:pointer;">Set Scores</button>
                    <button onclick="randomizeSingleMatch('${state.currentTournament}','${match.id}',${safeA},${safeB})"
                        style="flex:1;background:linear-gradient(135deg,#fbbf24,#d97706);border:none;padding:6px;border-radius:8px;color:white;cursor:pointer;">🎲 Random</button>
                </div>`;
            }
            if (match.completed) bracketHtml += `<div style="text-align:center;margin-top:8px;color:#10b981;font-size:12px;">✓ ${match.winner?.name}</div>`;
            bracketHtml += `</div>`;
        }
        bracketHtml += `</div>`;
    }
    bracketHtml += `</div>`;

    const hasIncomplete = bracket.matches.some(m => !m.completed && m.teamA && m.teamB);

    return `<div class="container">
        <div style="margin-bottom:20px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:15px;">
            <div>
                <button onclick="backToDashboard()" class="btn-secondary"><i class="fas fa-arrow-left"></i> Back</button>
                <h1 style="margin-top:15px;">🏆 ${tournament.name}</h1>
                <p style="color:#64748b;">${tournament.type} | ${
                    tournament.status==='completed'?'✅ Completed':tournament.status==='in_progress'?'🟢 In Progress':'⚪ Not Started'
                }</p>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
                ${tournament.status==='active'?
                    `<button onclick="startTournament('${state.currentTournament}')" class="btn-primary"><i class="fas fa-play"></i> Start</button>` : ''}
                ${tournament.status==='in_progress'&&hasIncomplete?
                    `<button onclick="autoSimulateTournament('${state.currentTournament}')" style="background:linear-gradient(135deg,#fbbf24,#d97706);border:none;padding:8px 16px;border-radius:10px;color:white;cursor:pointer;font-weight:bold;">
                        <i class="fas fa-dice-d6"></i> Auto-Simulate All
                    </button>` : ''}
                <button onclick="randomizeTournamentMatchups('${state.currentTournament}')"
                    style="background:linear-gradient(135deg,#a855f7,#7c3aed);border:none;padding:8px 16px;border-radius:10px;color:white;cursor:pointer;font-weight:bold;">
                    <i class="fas fa-random"></i> Randomize Matchups
                </button>
                <button onclick="resetTournament('${state.currentTournament}')"
                    style="background:rgba(239,68,68,0.2);border:1px solid #ef4444;padding:8px 16px;border-radius:10px;color:#ef4444;cursor:pointer;font-weight:bold;">
                    <i class="fas fa-undo"></i> Reset Bracket
                </button>
                ${tournament.status==='completed'?
                    `<div class="stat-card" style="padding:10px 15px;"><span style="font-size:20px;">🏆</span> ${tournament.winner?.name||'?'}</div>` : ''}
            </div>
        </div>
        <div class="glass-card" style="padding:20px;overflow-x:auto;">
            <h2 style="margin-bottom:20px;">Tournament Bracket</h2>
            ${bracketHtml}
        </div>
    </div>`;
}

// ============================================
// RENDER: AUTH
// ============================================
function renderAuth() {
    return `<div class="auth-container">
        <div class="auth-card">
            <div class="auth-icon"><i class="fas fa-basketball"></i></div>
            <h1 class="text-gradient" style="font-family:'Orbitron';font-size:28px;">NBA ESPORTS ARENA</h1>
            <p style="color:#94a3b8;margin:10px 0 30px;">Create Teams | Free Agent Pool | Tournaments</p>
            <div class="auth-tabs">
                <button class="auth-tab active" onclick="switchAuthTab('login')">Login</button>
                <button class="auth-tab" onclick="switchAuthTab('register')">Register</button>
            </div>
            <div id="auth-form">
                <input type="email" id="login-email" placeholder="Email" class="input-modern" value="demo@demo.com">
                <input type="password" id="login-password" placeholder="Password" class="input-modern" value="demo123">
                <button onclick="login(document.getElementById('login-email').value, document.getElementById('login-password').value)" class="btn-primary">Sign In</button>
            </div>
            <p style="color:#64748b;font-size:12px;margin-top:20px;">Demo: demo@demo.com / demo123</p>
        </div>
    </div>`;
}

// ============================================
// MODALS
// ============================================
function showAddTeamModal() {
    const modal = document.createElement('div');
    modal.className = 'modal-overlay';
    modal.innerHTML = `<div class="modal-content">
        <h2><i class="fas fa-plus-circle"></i> Create New Team</h2>
        <input type="text" id="new-team-name" placeholder="Team Name" class="input-modern">
        <select id="new-team-logo" class="select-modern">
            <option value="🏀">🏀 Basketball</option><option value="🔥">🔥 Fire</option>
            <option value="⚡">⚡ Thunder</option><option value="❄️">❄️ Frost</option>
            <option value="🛡️">🛡️ Shield</option><option value="🌊">🌊 Wave</option>
            <option value="💎">💎 Crystal</option><option value="🌑">🌑 Shadow</option>
        </select>
        <button onclick="addNewTeam(document.getElementById('new-team-name').value,document.getElementById('new-team-logo').value);document.querySelector('.modal-overlay').remove();" class="btn-primary">Create Team</button>
        <button onclick="document.querySelector('.modal-overlay').remove()" class="btn-secondary" style="margin-top:10px;">Cancel</button>
    </div>`;
    document.body.appendChild(modal);
}

function showAddUnassignedPlayerModal() {
    const modal = document.createElement('div');
    modal.className = 'modal-overlay';
    modal.innerHTML = `<div class="modal-content">
        <h2><i class="fas fa-user-plus"></i> Add Free Agent</h2>
        <p style="color:#94a3b8;margin-bottom:15px;">New players start at 1000 ELO</p>
        <input type="text" id="new-player-name" placeholder="Player Name" class="input-modern">
        <select id="new-player-position" class="select-modern">
            <option value="PG/SG">PG/SG - Point Guard / Shooting Guard</option>
            <option value="Wing">Wing - Small Forward</option>
            <option value="Big">Big - Power Forward / Center</option>
        </select>
        <button onclick="addNewPlayerToUnassigned(document.getElementById('new-player-name').value,document.getElementById('new-player-position').value);document.querySelector('.modal-overlay').remove();" class="btn-primary">Add to Pool</button>
        <button onclick="document.querySelector('.modal-overlay').remove()" class="btn-secondary" style="margin-top:10px;">Cancel</button>
    </div>`;
    document.body.appendChild(modal);
}

function showAddPlayerToTeamModal(teamId) {
    if (state.unassignedPlayers.length === 0) { showToast('No free agents available!', 'error'); return; }
    const modal = document.createElement('div');
    modal.className = 'modal-overlay';
    modal.innerHTML = `<div class="modal-content">
        <h2><i class="fas fa-user-plus"></i> Add Player from Pool</h2>
        <select id="select-player" class="select-modern">
            <option value="">Select Player...</option>
            ${state.unassignedPlayers.map(p => `<option value="${p.id}">${p.name} - ${p.position} (${p.elo} ELO)</option>`).join('')}
        </select>
        <button onclick="const pid=document.getElementById('select-player').value;if(pid){addUnassignedPlayerToTeam(pid,'${teamId}');document.querySelector('.modal-overlay').remove();}else{alert('Select a player');}" class="btn-primary">Add to Team</button>
        <button onclick="document.querySelector('.modal-overlay').remove()" class="btn-secondary" style="margin-top:10px;">Cancel</button>
    </div>`;
    document.body.appendChild(modal);
}

function showCreateTournamentModal() {
    if (state.teams.length < 2) { showToast('Need at least 2 teams!', 'error'); return; }
    const modal = document.createElement('div');
    modal.className = 'modal-overlay';
    modal.innerHTML = `<div class="modal-content">
        <h2><i class="fas fa-plus-circle"></i> Create Tournament</h2>
        <input type="text" id="tourney-name" placeholder="Tournament Name" class="input-modern">
        <select id="tourney-type" class="select-modern">
            <option>Single Elimination</option><option>Double Elimination</option>
        </select>
        <h3 style="margin:15px 0 8px;">Select Teams (${state.teams.length} available)</h3>
        <div style="max-height:200px;overflow-y:auto;background:rgba(0,0,0,0.3);border-radius:12px;padding:10px;">
            ${state.teams.map(t => `
                <label style="display:flex;align-items:center;padding:8px;gap:10px;cursor:pointer;">
                    <input type="checkbox" value="${t.id}" class="team-checkbox">
                    <span>${t.logo} ${t.name} (${t.teamElo||1000} ELO)</span>
                </label>`).join('')}
        </div>
        <button onclick="const sel=Array.from(document.querySelectorAll('.team-checkbox:checked')).map(c=>c.value);createTournament(document.getElementById('tourney-name').value,document.getElementById('tourney-type').value,sel);document.querySelector('.modal-overlay').remove();" class="btn-primary" style="margin-top:20px;">Create Tournament</button>
        <button onclick="document.querySelector('.modal-overlay').remove()" class="btn-secondary" style="margin-top:10px;">Cancel</button>
    </div>`;
    document.body.appendChild(modal);
}

function showSetScoreModal(tournamentId, matchId, teamA, teamB) {
    const pA = teamA.players || [];
    const pB = teamB.players || [];
    const renderInputs = (team, players) => players.map((p, i) => `
        <div style="margin-bottom:12px;">
            <label style="display:block;font-size:12px;color:#94a3b8;margin-bottom:4px;">${p.name} (${p.position||'-'})</label>
            <input type="number" id="score_${team.id}_${i}" class="input-modern" value="0" min="0" style="width:100%;">
        </div>`).join('');

    const modal = document.createElement('div');
    modal.className = 'modal-overlay';
    modal.innerHTML = `<div class="modal-content" style="max-width:600px;">
        <h2><i class="fas fa-basketball-ball"></i> Set Player Scores</h2>
        <p style="color:#94a3b8;margin-bottom:20px;">Team Score = Sum of all player scores</p>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:20px;">
            <div style="background:rgba(0,212,255,0.1);border-radius:12px;padding:15px;">
                <h3 style="color:#00d4ff;text-align:center;margin-bottom:15px;">${teamA.logo} ${teamA.name}</h3>
                ${renderInputs(teamA, pA)}
                <div style="margin-top:10px;padding-top:10px;border-top:1px solid rgba(255,255,255,0.1);">
                    <strong>Total: <span id="tA_total" style="color:#00d4ff;">0</span></strong>
                </div>
            </div>
            <div style="background:rgba(168,85,247,0.1);border-radius:12px;padding:15px;">
                <h3 style="color:#a855f7;text-align:center;margin-bottom:15px;">${teamB.logo} ${teamB.name}</h3>
                ${renderInputs(teamB, pB)}
                <div style="margin-top:10px;padding-top:10px;border-top:1px solid rgba(255,255,255,0.1);">
                    <strong>Total: <span id="tB_total" style="color:#a855f7;">0</span></strong>
                </div>
            </div>
        </div>
        <div style="margin-top:20px;display:flex;gap:10px;">
            <button id="saveMatchBtn" class="btn-primary" style="flex:1;">Save Match Result</button>
            <button onclick="document.querySelector('.modal-overlay').remove()" class="btn-secondary">Cancel</button>
        </div>
    </div>`;
    document.body.appendChild(modal);

    const inpA = pA.map((_, i) => document.getElementById(`score_${teamA.id}_${i}`));
    const inpB = pB.map((_, i) => document.getElementById(`score_${teamB.id}_${i}`));
    const spA = document.getElementById('tA_total');
    const spB = document.getElementById('tB_total');

    function updateTotals() {
        const tA = inpA.reduce((s, el) => s + (parseInt(el?.value)||0), 0);
        const tB = inpB.reduce((s, el) => s + (parseInt(el?.value)||0), 0);
        spA.textContent = tA; spB.textContent = tB;
        spA.style.color = tA > tB ? '#00d4ff' : '#94a3b8';
        spB.style.color = tB > tA ? '#a855f7' : '#94a3b8';
    }
    [...inpA, ...inpB].forEach(el => el?.addEventListener('input', updateTotals));

    document.getElementById('saveMatchBtn').onclick = () => {
        const sA = {}, sB = {};
        pA.forEach((_, i) => { sA[`player${i+1}`] = parseInt(document.getElementById(`score_${teamA.id}_${i}`)?.value)||0; });
        pB.forEach((_, i) => { sB[`player${i+1}`] = parseInt(document.getElementById(`score_${teamB.id}_${i}`)?.value)||0; });
        const tA = Object.values(sA).reduce((s,v)=>s+v,0);
        const tB = Object.values(sB).reduce((s,v)=>s+v,0);
        if (tA === tB) { showToast('Scores cannot be tied!', 'error'); return; }
        updateMatchResult(tournamentId, matchId, { teamA: sA, teamB: sB });
        document.querySelector('.modal-overlay').remove();
    };
}

function switchAuthTab(tab) {
    const f = document.getElementById('auth-form');
    if (tab === 'login') {
        f.innerHTML = `<input type="email" id="login-email" placeholder="Email" class="input-modern" value="demo@demo.com">
            <input type="password" id="login-password" placeholder="Password" class="input-modern" value="demo123">
            <button onclick="login(document.getElementById('login-email').value, document.getElementById('login-password').value)" class="btn-primary">Sign In</button>`;
    } else {
        f.innerHTML = `<input type="text" id="reg-username" placeholder="Username" class="input-modern">
            <input type="email" id="reg-email" placeholder="Email" class="input-modern">
            <input type="password" id="reg-password" placeholder="Password (min 6 chars)" class="input-modern">
            <button onclick="register(document.getElementById('reg-email').value,document.getElementById('reg-password').value,document.getElementById('reg-username').value)" class="btn-primary">Create Account</button>`;
    }
}

// ============================================
// CSS
// ============================================
const style = document.createElement('style');
style.textContent = `
    .player-scores{font-size:10px;padding-left:28px;margin:4px 0;line-height:1.4;}
    .match-card{background:rgba(0,0,0,0.4);border-radius:8px;padding:10px;margin-bottom:15px;border:1px solid rgba(255,255,255,0.1);}
    .match-row{display:flex;justify-content:space-between;align-items:center;padding:6px 8px;}
    .team-name{display:flex;align-items:center;gap:8px;font-size:13px;}
    .team-logo{font-size:18px;}
    .match-score-small{font-weight:bold;font-size:14px;background:rgba(0,0,0,0.5);padding:2px 8px;border-radius:6px;}
    .winner-highlight{color:#fbbf24;font-weight:bold;}
`;
document.head.appendChild(style);

// ============================================
// MAIN RENDER
// ============================================
function renderApp() {
    const app = document.getElementById('app');
    if (!state.currentUser) { app.innerHTML = renderAuth(); return; }
    if (state.currentTournament) { app.innerHTML = renderTournamentBracket(); return; }

    let content = '';
    switch (state.currentView) {
        case 'dashboard':    content = renderDashboard(); break;
        case 'teams':        content = renderTeamManager(); break;
        case 'leaderboard':  content = renderLeaderboard(); break;
        default:             content = renderDashboard();
    }

    app.innerHTML = `
        <div class="navbar">
            <div class="nav-container">
                <div class="logo"><i class="fas fa-basketball"></i> NBA ESPORTS ARENA</div>
                <div class="nav-links">
                    <button class="nav-btn ${state.currentView==='dashboard'?'active':''}" onclick="switchView('dashboard')"><i class="fas fa-home"></i> Dashboard</button>
                    <button class="nav-btn ${state.currentView==='teams'?'active':''}" onclick="switchView('teams')"><i class="fas fa-edit"></i> Teams</button>
                    <button class="nav-btn ${state.currentView==='leaderboard'?'active':''}" onclick="switchView('leaderboard')" style="color:#fbbf24;"><i class="fas fa-medal"></i> Leaderboard</button>
                </div>
                <div class="user-info">
                    <div class="user-avatar">${(state.currentUser.displayName||state.currentUser.email?.[0]||'U').toUpperCase()}</div>
                    <span>${state.currentUser.displayName||state.currentUser.email?.split('@')[0]}</span>
                    <button onclick="showCreateTournamentModal()" class="btn-primary" style="padding:5px 12px;font-size:12px;" ${state.teams.length<2?'disabled':''}><i class="fas fa-trophy"></i> Tournament</button>
                    <button onclick="showAddUnassignedPlayerModal()" class="btn-secondary" style="padding:5px 12px;font-size:12px;"><i class="fas fa-user-plus"></i> Free Agent</button>
                    <button onclick="logout()" class="logout-btn"><i class="fas fa-sign-out-alt"></i></button>
                </div>
            </div>
        </div>
        ${content}`;
}

// ============================================
// INITIALIZE
// ============================================
function init() {
    auth.onAuthStateChanged(user => {
        setState({ currentUser: user });
        if (user) { subscribeToTeams(); subscribeToUnassignedPlayers(); subscribeToTournaments(); }
        renderApp();
    });
}

// Expose globals
window.login = login; window.register = register; window.logout = logout;
window.switchView = switchView; window.switchAuthTab = switchAuthTab;
window.editTeamName = editTeamName; window.removePlayerToUnassigned = removePlayerToUnassigned;
window.addUnassignedPlayerToTeam = addUnassignedPlayerToTeam;
window.addNewPlayerToUnassigned = addNewPlayerToUnassigned;
window.updateUnassignedPlayerElo = updateUnassignedPlayerElo;
window.deleteUnassignedPlayer = deleteUnassignedPlayer;
window.updatePlayerElo = updatePlayerElo; window.updatePlayerName = updatePlayerName;
window.deleteTeam = deleteTeam; window.addNewTeam = addNewTeam;
window.createTournament = createTournament; window.deleteTournament = deleteTournament;
window.viewTournament = viewTournament; window.startTournament = startTournament;
window.updateMatchResult = updateMatchResult; window.randomizeSingleMatch = randomizeSingleMatch;
window.autoSimulateTournament = autoSimulateTournament;
window.showSetScoreModal = showSetScoreModal; window.backToDashboard = backToDashboard;
window.showCreateTournamentModal = showCreateTournamentModal;
window.showAddTeamModal = showAddTeamModal;
window.showAddUnassignedPlayerModal = showAddUnassignedPlayerModal;
window.showAddPlayerToTeamModal = showAddPlayerToTeamModal;
window.resetTeamStats = resetTeamStats; window.resetSinglePlayerStats = resetSinglePlayerStats;
window.resetAllTeamStats = resetAllTeamStats; window.resetTournament = resetTournament;
window.randomizeTournamentMatchups = randomizeTournamentMatchups;
window.showResetStatsModal = showResetStatsModal; window.showTeamResetModal = showTeamResetModal;
window.setLBTab = setLBTab;

subscribe(() => renderApp());
init();
console.log('NBA Tournament App v2 — All features loaded!');