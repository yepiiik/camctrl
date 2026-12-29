import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  MAX_LOBBY_CARS,
  type CrewRole,
  type MpCarPose,
  type MpChatMessage,
  type MpLobbyState,
  type MpLobbySummary,
  type MpMapPin,
} from '../shared/protocol.ts';
import { LobbyPaddockViewport } from './LobbyPaddockViewport.tsx';
import { RaceMpClient } from './mpClient.ts';
import { RaceHostView } from './RaceHostView.tsx';
import { RALLY_LIVERIES } from './raceScene.ts';
import { generateRandomRaceSeed, normalizeRaceSeed } from './raceTrack.ts';
import { SupportMapView } from './SupportMapView.tsx';

interface RaceMultiplayerRootProps {
  onNavigate: (path: string) => void;
}

const NICK_STORAGE_KEY = 'camctrl_race_nickname';

function getStoredNickname(): string {
  try {
    return localStorage.getItem(NICK_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

export function RaceMultiplayerRoot({ onNavigate }: RaceMultiplayerRootProps) {
  const clientRef = useRef<RaceMpClient | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  const [connected, setConnected] = useState(false);
  const [nicknameInput, setNicknameInput] = useState(getStoredNickname);
  const [nickname, setNickname] = useState<string | null>(null);
  const [selfPlayerId, setSelfPlayerId] = useState<string | null>(null);

  const [lobbies, setLobbies] = useState<MpLobbySummary[]>([]);
  const [lobby, setLobby] = useState<MpLobbyState | null>(null);
  const [rivalPoses, setRivalPoses] = useState<MpCarPose[]>([]);
  const [pins, setPins] = useState<MpMapPin[]>([]);
  const [notice, setNotice] = useState<string | null>(null);

  const [createName, setCreateName] = useState('Alpine Rally Stage');
  const [createSeed, setCreateSeed] = useState(() =>
    normalizeRaceSeed(new URLSearchParams(window.location.search).get('seed'))
  );
  const [chatDraft, setChatDraft] = useState('');
  const [nowTs, setNowTs] = useState(() => Date.now());
  const [soloMode, setSoloMode] = useState(false);

  useEffect(() => {
    const client = new RaceMpClient({
      onConnection: (ok) => setConnected(ok),
      onWelcome: (id, cleanNick) => {
        setSelfPlayerId(id);
        setNickname(cleanNick);
      },
      onLobbiesList: (list) => setLobbies(list),
      onLobbyState: (next) => {
        setLobby(next);
        if (!next || next.phase !== 'racing') {
          setRivalPoses([]);
        }
      },
      onChatMessage: (msg: MpChatMessage) => {
        setLobby((prev) => {
          if (!prev) return prev;
          if (prev.chat.some((c) => c.id === msg.id)) return prev;
          return { ...prev, chat: [...prev.chat.slice(-59), msg] };
        });
      },
      onCarPoses: (poses) => setRivalPoses(poses),
      onPinsState: (_carIndex, nextPins) => setPins(nextPins),
      onNotice: (text) => {
        setNotice(text);
        window.setTimeout(() => {
          setNotice((cur) => (cur === text ? null : cur));
        }, 3800);
      },
    });
    clientRef.current = client;
    return () => {
      client.dispose();
      clientRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (lobby?.phase !== 'countdown') return;
    const t = window.setInterval(() => setNowTs(Date.now()), 200);
    return () => window.clearInterval(t);
  }, [lobby?.phase]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [lobby?.chat.length]);

  const selfPlayer = useMemo(
    () => lobby?.players.find((p) => p.id === selfPlayerId) ?? null,
    [lobby, selfPlayerId]
  );

  const handleEnterNickname = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = nicknameInput.trim().slice(0, 18);
    if (clean.length < 2) {
      setNotice('Please enter a nickname (at least 2 characters).');
      return;
    }
    try {
      localStorage.setItem(NICK_STORAGE_KEY, clean);
    } catch {
      // ignore storage failure
    }
    setNickname(clean);
    clientRef.current?.send({ type: 'mp-hello', nickname: clean });
  };

  const handleCreateLobby = (e: React.FormEvent) => {
    e.preventDefault();
    clientRef.current?.send({
      type: 'mp-create-lobby',
      name: createName.trim() || 'Rally Stage',
      seed: normalizeRaceSeed(createSeed),
    });
  };

  const handleSelectSlot = useCallback((carIndex: number, role: CrewRole) => {
    clientRef.current?.send({ type: 'mp-select-slot', carIndex, role });
  }, []);

  const handleSendChat = useCallback((text: string) => {
    clientRef.current?.send({ type: 'mp-chat', text });
  }, []);

  const handleLocalPose = useCallback((pose: MpCarPose) => {
    clientRef.current?.send({ type: 'mp-car-pose', pose });
  }, []);

  // Offline / instant Solo Practice fallback
  if (soloMode) {
    return <RaceHostView onNavigate={onNavigate} />;
  }

  // ===== 1. NICKNAME GATE =====
  if (!nickname) {
    return (
      <main className="mp-gate-root">
        <div className="mp-gate-card">
          <div className="mp-gate-top">
            <button type="button" className="race-chip-btn" onClick={() => onNavigate('/')}>
              ← Menu
            </button>
            <span className={`pill ${connected ? 'ok' : 'warn'}`}>
              {connected ? 'WSS Connected' : 'Connecting…'}
            </span>
          </div>
          <h1>Rally Multiplayer</h1>
          <p className="hint-text">
            Enter your driver / co-driver callsign to browse rally lobbies, pick a crew seat, or
            matchmake randomly.
          </p>
          <form className="mp-nick-form" onSubmit={handleEnterNickname}>
            <input
              type="text"
              className="ui-input mp-nick-input"
              maxLength={18}
              placeholder="Your nickname…"
              value={nicknameInput}
              onChange={(e) => setNicknameInput(e.target.value)}
              autoFocus
            />
            <button type="submit" className="ui-btn primary big-btn" disabled={!connected}>
              Enter Paddock →
            </button>
          </form>
          {notice && <div className="mp-notice">{notice}</div>}
          <button
            type="button"
            className="ui-btn mp-solo-link"
            onClick={() => setSoloMode(true)}
          >
            Solo Practice (Offline)
          </button>
        </div>
      </main>
    );
  }

  // ===== 2. MULTI-ROOM LOBBY BROWSER (1.B) =====
  if (!lobby) {
    return (
      <main className="mp-browser-root">
        <div className="mp-browser-inner">
          <header className="mp-browser-header">
            <div className="mp-browser-title">
              <button type="button" className="race-chip-btn" onClick={() => onNavigate('/')}>
                ← Menu
              </button>
              <div>
                <h1>Rally Lobbies</h1>
                <span className="scene-meta">Signed in as <strong>{nickname}</strong></span>
              </div>
            </div>
            <div className="mp-browser-actions">
              <button
                type="button"
                className="ui-btn"
                onClick={() => clientRef.current?.send({ type: 'mp-list-lobbies' })}
              >
                Refresh
              </button>
              <button
                type="button"
                className="ui-btn"
                onClick={() => setSoloMode(true)}
              >
                Solo Practice
              </button>
            </div>
          </header>

          {notice && <div className="mp-notice">{notice}</div>}

          <div className="mp-browser-grid">
            <section className="mp-card">
              <h2>Create Lobby</h2>
              <form className="mp-create-form" onSubmit={handleCreateLobby}>
                <label className="field-label">
                  Lobby Name
                  <input
                    type="text"
                    className="ui-input"
                    maxLength={28}
                    value={createName}
                    onChange={(e) => setCreateName(e.target.value)}
                  />
                </label>
                <label className="field-label">
                  Stage Seed (Synced to All Players)
                  <div className="race-seed-row">
                    <input
                      type="text"
                      className="ui-input"
                      maxLength={24}
                      value={createSeed}
                      onChange={(e) => setCreateSeed(e.target.value.toUpperCase())}
                    />
                    <button
                      type="button"
                      className="ui-btn"
                      onClick={() => setCreateSeed(generateRandomRaceSeed())}
                    >
                      Roll
                    </button>
                  </div>
                </label>
                <button type="submit" className="ui-btn primary big-btn">
                  Create &amp; Host Lobby
                </button>
              </form>
            </section>

            <section className="mp-card">
              <h2>Open Lobbies ({lobbies.length})</h2>
              {lobbies.length === 0 ? (
                <p className="hint-text">No active lobbies yet — create one to start a crew!</p>
              ) : (
                <ul className="mp-lobby-list">
                  {lobbies.map((l) => (
                    <li key={l.lobbyId} className="mp-lobby-row">
                      <div className="mp-lobby-info">
                        <strong>{l.name}</strong>
                        <span>
                          Host: {l.hostNickname} · Seed: <code>{l.seed}</code> · {l.playerCount}/
                          {l.maxPlayers}
                        </span>
                      </div>
                      <div className="mp-lobby-row-right">
                        <span className={`pill ${l.phase === 'racing' ? 'warn' : 'ok'}`}>
                          {l.phase}
                        </span>
                        <button
                          type="button"
                          className="ui-btn primary"
                          onClick={() =>
                            clientRef.current?.send({
                              type: 'mp-join-lobby',
                              lobbyId: l.lobbyId,
                            })
                          }
                        >
                          Join
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </div>
      </main>
    );
  }

  // ===== 4. ACTIVE RACE (DRIVER vs SUPPORT CO-DRIVER) =====
  if (lobby.phase === 'racing') {
    if (selfPlayer?.role === 'driver' && selfPlayer.carIndex !== null) {
      return (
        <RaceHostView
          onNavigate={onNavigate}
          multiplayer={{
            lobby,
            selfPlayerId,
            carIndex: selfPlayer.carIndex,
            rivalPoses,
            onLocalPose: handleLocalPose,
            onSendChat: handleSendChat,
            onLeaveLobby: () => clientRef.current?.send({ type: 'mp-leave-lobby' }),
            onReturnToLobby: () => clientRef.current?.send({ type: 'mp-return-to-lobby' }),
          }}
        />
      );
    }

    return (
      <SupportMapView
        lobby={lobby}
        selfPlayerId={selfPlayerId}
        carPoses={rivalPoses}
        pins={pins}
        onAddPin={(position) => clientRef.current?.send({ type: 'mp-pin-add', position })}
        onRemovePin={(pinId) => clientRef.current?.send({ type: 'mp-pin-remove', pinId })}
        onClearPins={() => clientRef.current?.send({ type: 'mp-pin-clear' })}
        onSendChat={handleSendChat}
        onLeaveLobby={() => clientRef.current?.send({ type: 'mp-leave-lobby' })}
        onReturnToLobby={() => clientRef.current?.send({ type: 'mp-return-to-lobby' })}
      />
    );
  }

  // ===== 3. 3D PRE-RACE STAGING LOBBY (CoD/Warface/GTA-V Style) =====
  const isHost = lobby.hostPlayerId === selfPlayerId;
  const countdownSec =
    lobby.phase === 'countdown' && lobby.countdownEndsAt
      ? Math.max(0, Math.ceil((lobby.countdownEndsAt - nowTs) / 1000))
      : null;

  return (
    <div className="mp-staging-root">
      {/* 3D Paddock Car Lineup + Crew Avatars */}
      <LobbyPaddockViewport
        players={lobby.players}
        selfPlayerId={selfPlayerId}
        selectedCarIndex={selfPlayer?.carIndex ?? null}
      />

      <header className="mp-staging-topbar">
        <div className="race-top-left">
          <button
            type="button"
            className="race-chip-btn"
            onClick={() => clientRef.current?.send({ type: 'mp-leave-lobby' })}
          >
            ← Lobbies
          </button>
          <div className="race-lap-pill">
            <strong>{lobby.name}</strong>
            <span>SEED: {lobby.seed}</span>
            <span>
              {lobby.players.length}/{MAX_LOBBY_CARS * 2}
            </span>
          </div>
        </div>
        <div className="race-top-right">
          {isHost && (
            <button
              type="button"
              className="race-chip-btn"
              onClick={() =>
                clientRef.current?.send({
                  type: 'mp-set-seed',
                  seed: generateRandomRaceSeed(),
                })
              }
            >
              Random Seed
            </button>
          )}
          <button
            type="button"
            className="race-chip-btn active-gyro"
            onClick={() => clientRef.current?.send({ type: 'mp-random-slot' })}
          >
            Random Match
          </button>
          <button
            type="button"
            className={`race-chip-btn ${selfPlayer?.ready ? 'active-peer' : ''}`}
            disabled={!selfPlayer || selfPlayer.carIndex === null}
            onClick={() =>
              clientRef.current?.send({
                type: 'mp-set-ready',
                ready: !selfPlayer?.ready,
              })
            }
          >
            {selfPlayer?.ready ? 'Unready' : 'Ready Up'}
          </button>
          {isHost && (
            <button
              type="button"
              className="ui-btn primary"
              onClick={() => clientRef.current?.send({ type: 'mp-force-start' })}
            >
              Start Stage
            </button>
          )}
        </div>
      </header>

      {countdownSec !== null && (
        <div className="mp-countdown-banner">LAUNCHING IN {countdownSec}…</div>
      )}
      {notice && <div className="mp-staging-notice">{notice}</div>}

      {/* Bottom Dock: 4 Car Crew Cards + Live Chat */}
      <footer className="mp-staging-dock">
        <div className="mp-cars-grid">
          {Array.from({ length: MAX_LOBBY_CARS }).map((_, carIndex) => {
            const livery = RALLY_LIVERIES[carIndex];
            const driver = lobby.players.find((p) => p.carIndex === carIndex && p.role === 'driver');
            const support = lobby.players.find((p) => p.carIndex === carIndex && p.role === 'support');
            return (
              <div
                key={carIndex}
                className="mp-car-card"
                style={{ borderTopColor: livery.body }}
              >
                <div className="mp-car-card-title">
                  <span style={{ color: livery.accent }}>Car #{carIndex + 1}</span>
                  <span className="mp-livery-name">{livery.name}</span>
                </div>
                <button
                  type="button"
                  className={`mp-seat-btn ${driver?.id === selfPlayerId ? 'mine' : ''}`}
                  disabled={Boolean(driver && driver.id !== selfPlayerId)}
                  onClick={() => handleSelectSlot(carIndex, 'driver')}
                >
                  <span className="mp-seat-role">DRIVER</span>
                  <span className="mp-seat-name">
                    {driver ? `${driver.nickname}${driver.ready ? ' ✓' : ''}` : 'Join Seat'}
                  </span>
                </button>
                <button
                  type="button"
                  className={`mp-seat-btn support ${support?.id === selfPlayerId ? 'mine' : ''}`}
                  disabled={Boolean(support && support.id !== selfPlayerId)}
                  onClick={() => handleSelectSlot(carIndex, 'support')}
                >
                  <span className="mp-seat-role">SUPPORT</span>
                  <span className="mp-seat-name">
                    {support ? `${support.nickname}${support.ready ? ' ✓' : ''}` : 'Join Seat'}
                  </span>
                </button>
              </div>
            );
          })}
        </div>

        <aside className="mp-dock-chat">
          <div className="mp-chat-log">
            {lobby.chat.map((m) => (
              <div key={m.id} className={`mp-chat-line ${m.system ? 'system' : ''}`}>
                <strong>{m.nickname}:</strong> <span>{m.text}</span>
              </div>
            ))}
            <div ref={chatEndRef} />
          </div>
          <form
            className="mp-chat-form"
            onSubmit={(e) => {
              e.preventDefault();
              const text = chatDraft.trim();
              if (!text) return;
              handleSendChat(text);
              setChatDraft('');
            }}
          >
            <input
              type="text"
              className="ui-input"
              maxLength={200}
              value={chatDraft}
              placeholder="Lobby chat…"
              onChange={(e) => setChatDraft(e.target.value)}
            />
            <button type="submit" className="ui-btn primary">
              Send
            </button>
          </form>
        </aside>
      </footer>
    </div>
  );
}
