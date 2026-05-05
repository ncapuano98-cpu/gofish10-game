const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

const rooms = {};
const SUITS = ['♠', '♥', '♦', '♣'];
const SUIT_COLORS = { '♠': 'black', '♥': 'red', '♦': 'red', '♣': 'black' };

function label(v) { return v === 1 ? 'A' : v; }
function partner(v) { return 10 - v; } // what pairs with v to make 10

function createDeck() {
  const deck = [];
  for (let s = 0; s < 4; s++)
    for (let v = 1; v <= 9; v++)
      deck.push({ value: v, suit: SUITS[s], color: SUIT_COLORS[SUITS[s]] });
  return shuffle(deck);
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Remove all pairs that make 10 from player's hand, add to pile, draw replacements
function collectPairs(player, lake) {
  let found = true, total = 0;
  while (found) {
    found = false;
    for (let i = 0; i < player.hand.length; i++) {
      const need = partner(player.hand[i].value);
      const j = player.hand.findIndex((c, k) => k !== i && c.value === need);
      if (j !== -1) {
        const hi = Math.max(i, j), lo = Math.min(i, j);
        player.pile.push(player.hand[hi], player.hand[lo]);
        player.hand.splice(hi, 1); player.hand.splice(lo, 1);
        total++; found = true; break;
      }
    }
  }
  // Replenish hand: 2 cards per pair
  for (let i = 0; i < total * 2 && lake.length > 0; i++)
    player.hand.push(lake.shift());
  return total;
}

// Check if drawn card makes any pair in hand (for go-fish draw)
function tryMakePair(player, drawnIdx) {
  const drawn = player.hand[drawnIdx];
  const need = partner(drawn.value);
  const partnerIdx = player.hand.findIndex((c, k) => k !== drawnIdx && c.value === need);
  if (partnerIdx === -1) return null;
  const hi = Math.max(drawnIdx, partnerIdx), lo = Math.min(drawnIdx, partnerIdx);
  const pair = [player.hand[hi], player.hand[lo]];
  player.hand.splice(hi, 1); player.hand.splice(lo, 1);
  player.pile.push(...pair);
  return pair;
}

function addLog(room, msg) {
  room.log.unshift(msg);
  if (room.log.length > 40) room.log.pop();
}

function broadcast(room) {
  room.players.forEach(p => {
    const sock = io.sockets.sockets.get(p.id);
    if (sock) sock.emit('stateUpdate', stateFor(room, p.id));
  });
}

function stateFor(room, pid) {
  return {
    phase: room.phase,
    turnPhase: room.turnPhase,
    currentPlayerIndex: room.currentPlayerIndex,
    selectedValue: room.selectedValue,
    drawResults: room.drawResults,
    lakeCount: room.lake.length,
    log: room.log,
    lastMatch: room.lastMatch,
    players: room.players.map(p => ({
      id: p.id, name: p.name, emoji: p.emoji,
      isHost: p.isHost,
      handCount: p.hand.length,
      pileCount: p.pile.length,
      hand: p.id === pid ? p.hand : []   // private hands!
    }))
  };
}

function checkEnd(room) {
  return room.players.some(p => p.hand.length === 0);
}

function endGame(room) {
  room.phase = 'ended';
  const max = Math.max(...room.players.map(p => p.pile.length));
  const winners = room.players.filter(p => p.pile.length === max);
  const msg = winners.length === 1
    ? `🏆 ${winners[0].emoji} ${winners[0].name} wins with ${winners[0].pile.length} cards!`
    : `🤝 Tie! ${winners.map(w => `${w.emoji} ${w.name}`).join(' & ')}`;
  addLog(room, msg);
  broadcast(room);
}

function nextTurn(room) {
  room.currentPlayerIndex = (room.currentPlayerIndex + 1) % room.players.length;
  room.turnPhase = 'ask';
  room.selectedValue = null;
  room.lastMatch = null;
  const next = room.players[room.currentPlayerIndex];
  // Skip players with empty hands
  let tries = 0;
  while (next.hand.length === 0 && tries < room.players.length) {
    room.currentPlayerIndex = (room.currentPlayerIndex + 1) % room.players.length;
    tries++;
  }
  addLog(room, `➡️ ${room.players[room.currentPlayerIndex].emoji} ${room.players[room.currentPlayerIndex].name}'s turn!`);
  if (checkEnd(room)) { endGame(room); return; }
  broadcast(room);
}

io.on('connection', socket => {
  console.log('connected:', socket.id);

  socket.on('createRoom', ({ playerName, emoji }) => {
    const roomId = Math.random().toString(36).substring(2, 8).toUpperCase();
    const room = {
      phase: 'lobby', turnPhase: 'ask', currentPlayerIndex: 0,
      selectedValue: null, drawResults: {}, lake: [], log: [], lastMatch: null,
      players: [{ id: socket.id, name: playerName?.trim() || 'Player 1', emoji: emoji || '😊', isHost: true, hand: [], pile: [] }]
    };
    rooms[roomId] = room;
    socket.roomId = roomId;
    socket.join(roomId);
    socket.emit('roomCreated', { roomId });
    broadcast(room);
  });

  socket.on('joinRoom', ({ roomId, playerName, emoji }) => {
    const rid = roomId.trim().toUpperCase();
    const room = rooms[rid];
    if (!room) { socket.emit('joinError', 'Room not found.'); return; }
    if (room.players.length >= 4) { socket.emit('joinError', 'Room is full (max 4 players).'); return; }
    if (room.phase !== 'lobby') { socket.emit('joinError', 'Game already started.'); return; }
    const num = room.players.length + 1;
    const player = { id: socket.id, name: playerName?.trim() || `Player ${num}`, emoji: emoji || '😊', isHost: false, hand: [], pile: [] };
    room.players.push(player);
    socket.roomId = rid; socket.join(rid);
    socket.emit('roomJoined', { roomId: rid });
    addLog(room, `${player.emoji} ${player.name} joined!`);
    broadcast(room);
  });

  socket.on('chooseEmoji', ({ emoji }) => {
    const room = rooms[socket.roomId];
    if (!room || room.phase !== 'lobby') return;
    const p = room.players.find(p => p.id === socket.id);
    if (p) { p.emoji = emoji; broadcast(room); }
  });

  socket.on('startGame', () => {
    const room = rooms[socket.roomId];
    if (!room) return;
    const host = room.players.find(p => p.isHost);
    if (!host || host.id !== socket.id) return;
    if (room.players.length < 2) { socket.emit('gameError', 'Need at least 2 players!'); return; }
    room.phase = 'drawing'; room.drawResults = {};
    addLog(room, '🃏 Each player draw a card — highest goes first!');
    broadcast(room);
  });

  socket.on('drawCard', () => {
    const room = rooms[socket.roomId];
    if (!room || room.phase !== 'drawing') return;
    if (room.drawResults[socket.id]) return;
    const v = Math.floor(Math.random() * 9) + 1;
    const suit = SUITS[Math.floor(Math.random() * 4)];
    room.drawResults[socket.id] = { value: v, suit, color: SUIT_COLORS[suit] };
    const p = room.players.find(p => p.id === socket.id);
    addLog(room, `${p.emoji} ${p.name} drew ${label(v)}${suit}`);

    if (Object.keys(room.drawResults).length === room.players.length) {
      room.players.sort((a, b) => room.drawResults[b.id].value - room.drawResults[a.id].value);
      room.currentPlayerIndex = 0;
      addLog(room, `🎯 ${room.players[0].emoji} ${room.players[0].name} goes first!`);
      setTimeout(() => {
        const deck = createDeck();
        room.players.forEach(p => { p.hand = deck.splice(0, 5); });
        room.lake = deck;
        // Collect initial pairs
        room.players.forEach(p => {
          const pairs = collectPairs(p, room.lake);
          if (pairs > 0) addLog(room, `${p.emoji} ${p.name} had ${pairs} instant pair${pairs > 1 ? 's' : ''}! Drew replacements from the lake.`);
        });
        room.phase = 'playing'; room.turnPhase = 'ask';
        addLog(room, `🐟 Game on! ${room.players[0].emoji} ${room.players[0].name} goes first!`);
        broadcast(room);
      }, 2500);
    }
    broadcast(room);
  });

  // Player taps a card in their hand
  socket.on('selectCard', ({ value }) => {
    const room = rooms[socket.roomId];
    if (!room || room.phase !== 'playing' || room.turnPhase !== 'ask') return;
    const cur = room.players[room.currentPlayerIndex];
    if (!cur || cur.id !== socket.id) return;
    room.selectedValue = value;
    broadcast(room);
  });

  // Player asks another player for a card
  socket.on('askPlayer', ({ targetId }) => {
    const room = rooms[socket.roomId];
    if (!room || room.phase !== 'playing' || room.turnPhase !== 'ask') return;
    const cur = room.players[room.currentPlayerIndex];
    if (!cur || cur.id !== socket.id || room.selectedValue == null) return;
    const target = room.players.find(p => p.id === targetId);
    if (!target || target.id === socket.id) return;

    const haveValue = room.selectedValue;
    const needValue = partner(haveValue);

    addLog(room, `${cur.emoji} ${cur.name} asked ${target.emoji} ${target.name}: "Do you have a ${label(needValue)}?"`);

    const idx = target.hand.findIndex(c => c.value === needValue);
    if (idx !== -1) {
      // ✅ Target has it!
      const card = target.hand.splice(idx, 1)[0];
      cur.hand.push(card);
      addLog(room, `✅ ${target.emoji} ${target.name} had a ${label(needValue)}! Handed it over.`);

      const drawnIdx = cur.hand.length - 1;
      const pair = tryMakePair(cur, drawnIdx);
      if (pair) {
        room.lastMatch = { emoji: cur.emoji, name: cur.name, v1: haveValue, v2: needValue };
        addLog(room, `🎉 ${cur.emoji} ${cur.name} matched ${label(haveValue)}+${label(needValue)}=10! Goes again!`);
        room.selectedValue = null;
        room.turnPhase = 'ask';
        if (checkEnd(room)) { endGame(room); } else { broadcast(room); }
      } else {
        room.selectedValue = null; room.turnPhase = 'ask';
        broadcast(room);
      }
    } else {
      // 🐟 Go Fish!
      addLog(room, `🐟 Go Fish! ${target.emoji} ${target.name} doesn't have one!`);
      room.turnPhase = 'fish';
      broadcast(room);
    }
  });

  // Player draws from lake
  socket.on('goFish', () => {
    const room = rooms[socket.roomId];
    if (!room || room.phase !== 'playing' || room.turnPhase !== 'fish') return;
    const cur = room.players[room.currentPlayerIndex];
    if (!cur || cur.id !== socket.id) return;

    if (room.lake.length === 0) {
      addLog(room, `🏝️ The lake is empty! Turn passes.`);
      nextTurn(room); return;
    }

    const drawn = room.lake.shift();
    cur.hand.push(drawn);
    addLog(room, `🐟 ${cur.emoji} ${cur.name} drew from the lake: ${label(drawn.value)}${drawn.suit}`);

    const drawnIdx = cur.hand.length - 1;
    const pair = tryMakePair(cur, drawnIdx);
    if (pair) {
      room.lastMatch = { emoji: cur.emoji, name: cur.name, v1: pair[0].value, v2: pair[1].value };
      addLog(room, `🎉 Lucky! ${label(drawn.value)}${drawn.suit} made a pair! ${cur.emoji} ${cur.name} goes again!`);
      room.selectedValue = null; room.turnPhase = 'ask';
      if (checkEnd(room)) { endGame(room); } else { broadcast(room); }
    } else {
      addLog(room, `No match. Turn passes.`);
      room.selectedValue = null;
      nextTurn(room);
    }
  });

  socket.on('playAgain', () => {
    const room = rooms[socket.roomId];
    if (!room) return;
    const host = room.players.find(p => p.isHost);
    if (!host || host.id !== socket.id) return;
    const players = room.players.map(p => ({ ...p, hand: [], pile: [] }));
    rooms[socket.roomId] = {
      phase: 'lobby', turnPhase: 'ask', currentPlayerIndex: 0,
      selectedValue: null, drawResults: {}, lake: [], log: ['🔄 New game! Waiting to start...'], lastMatch: null,
      players
    };
    broadcast(rooms[socket.roomId]);
  });

  socket.on('disconnect', () => {
    const rid = socket.roomId;
    if (!rid || !rooms[rid]) return;
    const room = rooms[rid];
    const leaving = room.players.find(p => p.id === socket.id);
    room.players = room.players.filter(p => p.id !== socket.id);
    if (room.players.length === 0) { delete rooms[rid]; return; }
    if (leaving) addLog(room, `${leaving.emoji} ${leaving.name} left.`);
    if (leaving?.isHost) { room.players[0].isHost = true; }
    if (room.currentPlayerIndex >= room.players.length) room.currentPlayerIndex = 0;
    broadcast(room);
  });
});

app.use(express.static(path.join(__dirname, 'public')));
const PORT = process.env.PORT || 3001;
server.listen(PORT, () => console.log(`🐟 Go Fish 10 running at http://localhost:${PORT}`));
