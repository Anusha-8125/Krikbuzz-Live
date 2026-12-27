import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { io } from 'socket.io-client';
import './style.css';

const API = (import.meta.env.VITE_API_URL || 'http://localhost:4000').replace(/\/+$/, '');
const socket = io(API, { autoConnect: true, reconnection: true });

function readStoredUser() {
  try {
    return JSON.parse(localStorage.getItem('user') || 'null');
  } catch {
    localStorage.removeItem('user');
    return null;
  }
}

function mergeBalls(existing, incoming, limit = 40) {
  const bySeq = new Map();
  for (const ball of existing) {
    bySeq.set(Number(ball.seq ?? ball.id), ball);
  }
  for (const ball of incoming) {
    const key = Number(ball.seq ?? ball.id);
    const prev = bySeq.get(key);
    bySeq.set(key, prev ? { ...prev, ...ball } : ball);
  }
  return [...bySeq.values()]
    .sort((a, b) => Number(a.seq ?? a.id) - Number(b.seq ?? b.id))
    .slice(-limit);
}

function mergeMessages(existing, incoming, limit = 30) {
  const byId = new Map();
  for (const msg of existing) byId.set(String(msg.id), msg);
  for (const msg of incoming) byId.set(String(msg.id), msg);
  return [...byId.values()]
    .sort((a, b) => Number(a.id) - Number(b.id))
    .slice(-limit);
}

function formatRunRate(runs, legalBalls) {
  if (!legalBalls) return '0.00';
  return (runs / (legalBalls / 6)).toFixed(2);
}

function App() {
  const [token, setToken] = useState(() => localStorage.getItem('token') || '');
  const [user, setUser] = useState(readStoredUser);
  const [match, setMatch] = useState(null);
  const [balls, setBalls] = useState([]);
  const [chat, setChat] = useState([]);
  const [leader, setLeader] = useState([]);
  const [connected, setConnected] = useState(() => socket.connected);

  const [message, setMessage] = useState('');
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState('');
  const [notice, setNotice] = useState(null); // { text, type: 'info' | 'error' }

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [signup, setSignup] = useState(false);

  const [authBusy, setAuthBusy] = useState(false);
  const [askBusy, setAskBusy] = useState(false);
  const [chatBusy, setChatBusy] = useState(false);
  const [predictBusy, setPredictBusy] = useState(false);
  const [simBusy, setSimBusy] = useState(false);

  const tokenRef = useRef(token);
  const lastSeqRef = useRef(0);
  const matchIdRef = useRef(null);

  useEffect(() => {
    tokenRef.current = token;
  }, [token]);

  useEffect(() => {
    const latest = balls[balls.length - 1];
    lastSeqRef.current = latest ? Number(latest.seq ?? 0) : 0;
  }, [balls]);

  useEffect(() => {
    matchIdRef.current = match?.id || null;
  }, [match?.id]);

  const showNotice = useCallback((text, type = 'info') => {
    setNotice({ text, type });
  }, []);

  const clearSession = useCallback(reason => {
    localStorage.removeItem('token');
    localStorage.removeItem('user');
    tokenRef.current = '';
    setToken('');
    setUser(null);
    if (reason) showNotice(reason, 'error');
  }, [showNotice]);

  const request = useCallback(async (path, options = {}) => {
    const authToken = tokenRef.current;
    const response = await fetch(`${API}${path}`, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        ...(options.headers || {})
      }
    });
    const data = await response.json().catch(() => ({}));
    if (response.status === 401 && authToken && !path.startsWith('/api/auth/')) {
      clearSession('Your session expired. Please log in again.');
      throw new Error(data.error || 'Session expired.');
    }
    if (!response.ok) {
      throw new Error(data.error || `Request failed (${response.status})`);
    }
    return data;
  }, [clearSession]);

  const backfillBalls = useCallback(async matchId => {
    const since = lastSeqRef.current;
    const rows = await request(`/api/matches/${matchId}/balls${since > 0 ? `?since=${since}` : ''}`);
    if (Array.isArray(rows) && rows.length) {
      setBalls(old => mergeBalls(old, rows));
    }
  }, [request]);

  const load = useCallback(async () => {
    try {
      const matches = await request('/api/matches');
      const current = matches[0] || null;
      setMatch(current);
      if (!current) return;

      const since = current.id === matchIdRef.current ? lastSeqRef.current : 0;
      const [ballRows, leaderboard, messages] = await Promise.all([
        request(`/api/matches/${current.id}/balls${since > 0 ? `?since=${since}` : ''}`),
        request(`/api/matches/${current.id}/leaderboard`),
        request(`/api/matches/${current.id}/chat`)
      ]);

      setBalls(old => (current.id === matchIdRef.current ? mergeBalls(old, ballRows) : mergeBalls([], ballRows)));
      setLeader(leaderboard);
      setChat(old => (current.id === matchIdRef.current ? mergeMessages(old, messages) : mergeMessages([], messages)));
    } catch (error) {
      showNotice(`${error.message}. Check the API and refresh.`, 'error');
    }
  }, [request, showNotice]);

  // Initial fetch + adaptive polling fallback (slower when Socket.IO is healthy).
  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    const intervalMs = connected ? 15000 : 4000;
    const poll = window.setInterval(load, intervalMs);
    return () => window.clearInterval(poll);
  }, [connected, load]);

  useEffect(() => {
    const onConnect = () => {
      setConnected(true);
      if (matchIdRef.current) {
        socket.emit('match:join', matchIdRef.current);
        backfillBalls(matchIdRef.current).catch(() => {});
      }
    };
    const onDisconnect = () => setConnected(false);

    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    return () => {
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
    };
  }, [backfillBalls]);

  useEffect(() => {
    if (!match?.id) return undefined;
    const matchId = match.id;

    const onUpdate = payload => {
      setMatch(payload.match);
      setBalls(old => mergeBalls(old, [payload.ball]));
      if (payload.match.legal_balls % 6 === 0) {
        request(`/api/matches/${matchId}/leaderboard`).then(setLeader).catch(() => {});
      }
    };

    const onCommentary = payload => {
      setBalls(old =>
        old.map(ball =>
          String(ball.id) === String(payload.id) ? { ...ball, commentary: payload.commentary } : ball
        )
      );
    };

    const onChat = item => setChat(old => mergeMessages(old, [item]));

    const onSimStatus = payload => {
      if (payload.matchId === matchId) {
        setMatch(old => (old ? { ...old, simulating: Boolean(payload.running) } : old));
      }
    };

    socket.emit('match:join', matchId);
    socket.on('match:update', onUpdate);
    socket.on('ball:commentary', onCommentary);
    socket.on('chat:new', onChat);
    socket.on('simulator:status', onSimStatus);

    return () => {
      socket.off('match:update', onUpdate);
      socket.off('ball:commentary', onCommentary);
      socket.off('chat:new', onChat);
      socket.off('simulator:status', onSimStatus);
      socket.emit('match:leave', matchId);
    };
  }, [match?.id, request]);

  async function account(event) {
    event.preventDefault();
    setAuthBusy(true);
    try {
      const data = await request(`/api/auth/${signup ? 'signup' : 'login'}`, {
        method: 'POST',
        body: JSON.stringify({ name: name.trim(), email: email.trim(), password })
      });
      setToken(data.token);
      setUser(data.user);
      localStorage.setItem('token', data.token);
      localStorage.setItem('user', JSON.stringify(data.user));
      showNotice(`Welcome, ${data.user.name}!`);
      setPassword('');
    } catch (error) {
      showNotice(error.message, 'error');
    } finally {
      setAuthBusy(false);
    }
  }

  async function predict(bucket) {
    if (!match?.id || predictBusy) return;
    setPredictBusy(true);
    try {
      await request(`/api/matches/${match.id}/predictions`, {
        method: 'POST',
        body: JSON.stringify({ bucket })
      });
      showNotice(`Prediction locked in: ${bucket} runs.`);
    } catch (error) {
      showNotice(error.message, 'error');
    } finally {
      setPredictBusy(false);
    }
  }

  async function sendChat(event) {
    event.preventDefault();
    if (!match?.id || !message.trim() || chatBusy) return;
    setChatBusy(true);
    try {
      await request(`/api/matches/${match.id}/chat`, {
        method: 'POST',
        body: JSON.stringify({ message: message.trim() })
      });
      setMessage('');
    } catch (error) {
      showNotice(error.message, 'error');
    } finally {
      setChatBusy(false);
    }
  }

  async function ask(event) {
    event.preventDefault();
    if (!match?.id || !question.trim() || askBusy) return;
    setAskBusy(true);
    setAnswer('Thinking…');
    try {
      const data = await request(`/api/matches/${match.id}/ask`, {
        method: 'POST',
        body: JSON.stringify({ question: question.trim() })
      });
      setAnswer(data.answer);
    } catch (error) {
      setAnswer(error.message);
    } finally {
      setAskBusy(false);
    }
  }

  async function toggleSimulator() {
    if (!match?.id || simBusy) return;
    setSimBusy(true);
    try {
      const isRunning = Boolean(match.simulating);
      const data = await request(`/api/matches/${match.id}/simulate${isRunning ? '/stop' : ''}`, {
        method: 'POST'
      });
      setMatch(old => (old ? { ...old, simulating: Boolean(data.running) } : old));
      showNotice(data.message);
    } catch (error) {
      showNotice(error.message, 'error');
    } finally {
      setSimBusy(false);
    }
  }

  function logout() {
    clearSession();
    showNotice('You have been logged out.');
  }

  const overs = match ? `${Math.floor(match.legal_balls / 6)}.${match.legal_balls % 6}` : '0.0';
  const crr = match ? formatRunRate(match.runs, match.legal_balls) : '0.00';
  const predictionsOpen = Boolean(match && match.status === 'LIVE' && match.legal_balls % 6 === 0);
  const currentOverNumber = match ? Math.floor(match.legal_balls / 6) : 0;

  const currentOverBalls = useMemo(() => {
    if (!match) return [];
    const targetOver = match.legal_balls > 0 && match.legal_balls % 6 === 0
      ? currentOverNumber - 1
      : currentOverNumber;
    return balls.filter(ball => ball.over_number === targetOver).slice(-6);
  }, [balls, match, currentOverNumber]);

  const simRunning = Boolean(match?.simulating);

  return (
    <div className="app">
      <header>
        <div className="brand">
          <span className="logo" aria-hidden="true">🏏</span>
          <div>
            <b>KRIKBUZZ <em>LIVE</em></b>
            <small>AI CRICKET MATCH CENTRE</small>
          </div>
        </div>
        <div className="user">
          {user ? (
            <>
              <span>{user.name} · {user.role}</span>
              <button className="ghost" onClick={logout}>Logout</button>
            </>
          ) : (
            <span className="conn-tag">{connected ? 'LIVE SYNC' : 'POLLING'}</span>
          )}
        </div>
      </header>

      <main>
        <section className="hero">
          <div className={`live ${match?.status === 'COMPLETED' ? 'completed' : !connected ? 'offline' : ''}`}>
            <i />
            {match
              ? match.status === 'COMPLETED'
                ? 'MATCH COMPLETED'
                : connected ? 'LIVE MATCH' : 'RECONNECTING…'
              : 'SCORE UNAVAILABLE'}
          </div>
          <h1>{match?.title || 'Waiting for match data…'}</h1>
          <p>Every ball. Every moment. Powered by AI.</p>

          <div className="score">
            <div>
              <small>{match?.team_a || 'HOME'}</small>
              <strong>{match ? `${match.runs}/${match.wickets}` : '—'}</strong>
              <span>{overs} overs · CRR {crr}</span>
            </div>
            <div className="vs">VS</div>
            <div>
              <small>{match?.team_b || 'AWAY'}</small>
              <strong>—</strong>
              <span>Yet to bat</span>
            </div>
          </div>

          {currentOverBalls.length > 0 && (
            <div className="this-over" aria-label="Current over deliveries">
              <small>This over</small>
              <div className="over-dots">
                {currentOverBalls.map(ball => (
                  <span
                    key={ball.id}
                    className={`ball-dot ${ball.wicket ? 'wicket' : ball.runs >= 4 ? 'boundary' : ''}`}
                    title={`Over ${ball.over_number}.${ball.ball_number}`}
                  >
                    {ball.wicket ? 'W' : ball.runs === 0 ? '•' : ball.runs}
                  </span>
                ))}
              </div>
            </div>
          )}

          <div className="hero-foot">
            {match ? 'Demo match · Ball-by-ball simulator' : 'Could not find a match. Check the API URL and database connection.'}
          </div>
        </section>

        {notice && (
          <div className={`notice ${notice.type === 'error' ? 'error' : ''}`} role="status">
            <span>{notice.text}</span>
            <button className="notice-close" aria-label="Dismiss notice" onClick={() => setNotice(null)}>×</button>
          </div>
        )}

        <div className="grid">
          <section className="panel">
            <div className="panel-head">
              <h2>Ball-by-ball</h2>
              <span className="pill">LIVE FEED</span>
            </div>
            {balls.length ? (
              <div className="balls">
                {[...balls].reverse().map(ball => (
                  <div className="ball" key={ball.id}>
                    <b>{ball.over_number}.{ball.ball_number}</b>
                    <span className={ball.wicket ? 'wicket' : ball.runs >= 4 ? 'boundary' : ''}>
                      {ball.wicket ? 'WICKET' : ball.runs === 0 ? '•' : ball.runs}
                    </span>
                    <p>{ball.commentary || `${ball.runs} runs`}</p>
                  </div>
                ))}
              </div>
            ) : (
              <p className="muted">No deliveries yet. An admin can start the simulator.</p>
            )}
          </section>

          <section className="panel">
            <div className="panel-head">
              <h2>Over prediction</h2>
              <span className={`pill ${predictionsOpen ? '' : 'closed'}`}>
                {predictionsOpen ? `OVER ${currentOverNumber + 1} OPEN` : 'LOCKED'}
              </span>
            </div>
            <p className="muted">
              {match?.status === 'COMPLETED'
                ? 'Match completed. Final standings below.'
                : predictionsOpen
                  ? `Predict total runs in over ${currentOverNumber + 1}. One prediction per over.`
                  : 'Predictions open at the start of the next over.'}
            </p>
            <div className="choices">
              {['0-5', '6-10', '11+'].map(bucket => (
                <button
                  key={bucket}
                  disabled={!user || !predictionsOpen || predictBusy}
                  onClick={() => predict(bucket)}
                >
                  {bucket} runs
                </button>
              ))}
            </div>
            <h3>Leaderboard</h3>
            {leader.length ? (
              leader.map((item, index) => (
                <div className="rank" key={item.id}>
                  <span>#{index + 1}　{item.name}</span>
                  <b>{item.points} pts</b>
                </div>
              ))
            ) : (
              <p className="muted">Predictions will appear here.</p>
            )}
            {user?.role === 'admin' && match?.status === 'LIVE' && (
              <div className="admin">
                <button disabled={simBusy} onClick={toggleSimulator}>
                  {simBusy ? 'Updating…' : simRunning ? '■ Stop ball simulator' : '▶ Start ball simulator'}
                </button>
              </div>
            )}
          </section>

          <section className="panel">
            <div className="panel-head">
              <h2>Ask the Match</h2>
              <span className="pill ai">AI ASSISTANT</span>
            </div>
            <form onSubmit={ask}>
              <input
                value={question}
                onChange={event => setQuestion(event.target.value)}
                placeholder="e.g. What is the current score?"
                maxLength={500}
                required
              />
              <button disabled={askBusy || !match || !question.trim()}>
                {askBusy ? 'Asking…' : 'Ask AI'}
              </button>
            </form>
            {answer && <div className="answer" aria-live="polite">{answer}</div>}
          </section>

          <section className="panel">
            <div className="panel-head">
              <h2>Fan chat</h2>
              <span className="pill">COMMUNITY</span>
            </div>
            <div className="chatlist">
              {chat.length ? (
                chat.map(item => (
                  <p key={item.id}><b>{item.name}:</b> {item.message}</p>
                ))
              ) : (
                <p className="muted">No messages yet. Start the conversation.</p>
              )}
            </div>
            <form onSubmit={sendChat}>
              <input
                value={message}
                onChange={event => setMessage(event.target.value)}
                placeholder={user ? 'Share your thoughts…' : 'Login to chat'}
                disabled={!user}
                maxLength={300}
                required
              />
              <button disabled={!user || !message.trim() || chatBusy}>
                {chatBusy ? 'Sending…' : 'Send'}
              </button>
            </form>
            <small className="muted">Maximum 5 messages per 10 seconds.</small>
          </section>
        </div>

        <section className="panel auth">
          <div>
            <h2>{user ? 'You are signed in' : 'Join the match'}</h2>
            <p className="muted">Sign in to predict and chat with other fans.</p>
          </div>
          {!user && (
            <>
              <form onSubmit={account}>
                {signup && (
                  <input
                    value={name}
                    onChange={event => setName(event.target.value)}
                    placeholder="Your name"
                    minLength={2}
                    maxLength={50}
                    required
                  />
                )}
                <input
                  type="email"
                  value={email}
                  onChange={event => setEmail(event.target.value)}
                  placeholder="Email"
                  required
                />
                <input
                  type="password"
                  value={password}
                  onChange={event => setPassword(event.target.value)}
                  placeholder="Password (8+ characters)"
                  minLength={8}
                  required
                />
                <button disabled={authBusy}>
                  {authBusy ? 'Please wait…' : signup ? 'Create account' : 'Login'}
                </button>
              </form>
              <button
                type="button"
                className="ghost"
                onClick={() => {
                  setSignup(!signup);
                  setPassword('');
                }}
              >
                {signup ? 'Have an account? Login' : 'New fan? Sign up'}
              </button>
            </>
          )}
        </section>
      </main>

      <footer>© 2026 Krikbuzz Live · Built for cricket fans</footer>
    </div>
  );
}

createRoot(document.getElementById('root')).render(<App />);
